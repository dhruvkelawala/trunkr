// The command check for the Pi engine's bash tool. It parses the command as the shell would
// read its quotes, rather than matching text, and allows only a pipeline of read-only commands
// whose literal arguments it has checked. The OS sandbox the command then runs in is the
// boundary; this check keeps the tool to reading. Ported from Lakitu's readonly-shell.mjs
// (Argent Labs, with permission; see NOTICE), with the holes #23 lists closed.

const gitSubcommands = new Set(["diff", "show", "grep", "log", "blame", "status", "rev-parse", "rev-list", "ls-tree", "ls-files", "merge-base", "cat-file", "describe"]);

/**
 * Global flags git may take before its subcommand; anything else there is refused. Not -C,
 * --git-dir or --work-tree: a change could commit a folder that looks like a repository whose
 * config runs a program (diff.external, core.fsmonitor), and the sandbox already names the
 * repository in GIT_DIR.
 */
const gitGlobals = new Set(["-P", "--no-pager", "--no-optional-locks", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs"]);

/** Flags that make git run a program, write a file or read config from elsewhere, refused anywhere. */
const gitBlocked = ["--ext-diff", "--textconv", "--output", "--open-files-in-pager", "--exec-path", "--upload-pack", "--config-env", "--exec", "--show-signature"];

const simpleCommands = new Set(["rg", "grep", "egrep", "fgrep", "cat", "head", "tail", "wc", "ls", "stat", "file", "sort", "uniq", "cut", "tr", "nl", "jq", "printf", "echo", "diff", "basename", "dirname"]);

const findActions = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]);

/** A sed script that only prints one line or one range of lines. */
const printScript = /^(?:[1-9]\d*|\$)(?:,(?:[1-9]\d*|\$))?p$/;

/** Real flags that are also abbreviations of a refused one, such as git diff's --text. */
const exactFlags = new Set(["--text"]);

/** A long flag or one of its abbreviations, which git and GNU tools accept, down to one letter. */
const isFlag = (arg: string, flag: string) => {
  const name = arg.split("=")[0] ?? "";
  return name.length >= 3 && name.startsWith("--") && !exactFlags.has(name) && flag.startsWith(name);
};

/** A group of short flags, such as -nz, that holds `letter`. */
const hasShort = (arg: string, letter: string) => /^-[^-]/.test(arg) && arg.slice(1).includes(letter);

/** The operands of a command whose flags in `withValue` take the next word. */
function operands(args: string[], withValue: string[]): string[] {
  const found: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--") return [...found, ...args.slice(index + 1)];
    if (withValue.includes(arg)) index += 1;
    else if (!arg.startsWith("-") || arg === "-") found.push(arg);
  }
  return found;
}

class Refused extends Error {}

const refuse = (reason: string): never => {
  throw new Refused(reason);
};

function checkGit(args: string[]): void {
  for (const arg of args) {
    if (/^-c/.test(arg)) refuse(`git flag ${arg.split("=")[0]} is not allowed`);
    const flag = gitBlocked.find((blocked) => isFlag(arg, blocked));
    if (flag) refuse(`git flag ${flag} is not allowed`);
  }
  let index = 0;
  while (args[index]?.startsWith("-")) {
    const arg = args[index] as string;
    if (!gitGlobals.has(arg)) refuse(`git flag ${arg.split("=")[0]} before the subcommand is not allowed`);
    index += 1;
  }
  const subcommand = args[index] ?? "";
  if (!gitSubcommands.has(subcommand)) refuse(`git ${subcommand || "with no subcommand"} is not allowed`);
  if (subcommand === "grep") {
    for (const arg of args.slice(index + 1)) {
      if (arg === "--") break;
      // -O, alone or in a group of short flags, opens matches in a pager it names.
      if (/^-[^-]*O/.test(arg)) refuse(`git grep ${arg} is not allowed`);
    }
  }
}

function checkCommand(name: string, args: string[]): void {
  if (name === "git") return checkGit(args);
  if (name === "find") {
    const action = args.find((arg) => findActions.has(arg));
    if (action) refuse(`find ${action} is not allowed`);
    return;
  }
  if (name === "sed") {
    const [flag, script, ...rest] = args;
    const files = rest[0] === "--" ? rest.slice(1) : rest;
    if (flag !== "-n" || !printScript.test(script ?? "") || (rest[0] !== "--" && files.some((arg) => arg.startsWith("-")))) {
      refuse("sed is allowed only as sed -n with one print address, such as sed -n '1,20p'");
    }
    return;
  }
  // rg runs a program for --pre and --hostname-bin, and decompressors for --search-zip.
  if (name === "rg" && args.some((arg) => ["--pre", "--pre-glob", "--hostname-bin", "--hyperlink-format", "--search-zip"].some((flag) => isFlag(arg, flag)) || hasShort(arg, "z"))) {
    refuse("rg may not run another program");
  }
  if (name === "sort" && args.some((arg) => isFlag(arg, "--compress-program") || isFlag(arg, "--output") || hasShort(arg, "o"))) {
    refuse("sort may not write a file or run a program");
  }
  // uniq writes its second operand.
  if (name === "uniq" && operands(args, ["-f", "-s", "-w"]).length > 1) refuse("uniq may not write a file");
  if (name === "file" && args.some((arg) => isFlag(arg, "--compile") || hasShort(arg, "C"))) refuse("file may not write a file");
  if (!simpleCommands.has(name)) refuse(`${name} is not a command this review may run`);
}

/** The commands of a pipeline, each as its words with quotes and escapes resolved, as the shell would read them. */
function parse(command: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  let separator = "";
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i] as string;
    const next = command[i + 1];
    if (char === "\0") refuse("a NUL byte is not allowed");
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word += char;
      continue;
    }
    if (char === "\\") {
      if (next === undefined || next === "\n" || next === "\r") refuse("line continuations are not allowed");
      // Outside quotes a backslash makes the next character literal; inside double quotes only these.
      if (!quote || ['"', "\\", "$", "`"].includes(next as string)) word = (word ?? "") + next;
      else word = (word ?? "") + char + next;
      i += 1;
      continue;
    }
    if (char === "$" || char === "`") refuse("variables and command substitution are not allowed");
    if (quote === '"') {
      if (char === '"') quote = undefined;
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
      continue;
    }
    if (char === " " || char === "\t") {
      endWord();
      continue;
    }
    // Only stderr to /dev/null, as its own word.
    if (word === undefined && command.startsWith("2>/dev/null", i) && [undefined, " ", "\t", "|", ";", "&"].includes(command[i + 11])) {
      i += 10;
      continue;
    }
    if (char === ";" || char === "|" || (char === "&" && next === "&")) {
      endWord();
      if (words.length === 0) refuse("a separator with no command before it is not allowed");
      commands.push(words);
      words = [];
      separator = char;
      if (char !== ";" && next === char) i += 1;
      continue;
    }
    // bash expands ~ at the start of a word and after = or : (echo a=~), as in HEAD~1 it doesn't.
    const tilde = char === "~" && (word === undefined || word.endsWith("=") || word.endsWith(":"));
    if ("\n\r&<>()*?[]{}".includes(char) || tilde || (word === undefined && (char === "#" || char === "!"))) {
      refuse(`${JSON.stringify(char)} is not allowed outside quotes`);
    }
    word = (word ?? "") + char;
  }
  if (quote) refuse("an unclosed quote is not allowed");
  endWord();
  if (words.length > 0) commands.push(words);
  else if (commands.length === 0 || separator !== ";") refuse("a command is missing");
  return commands;
}

/** Why the bash tool refuses `command`, or null when it may run. */
export function shellRefusal(command: string): string | null {
  try {
    for (const [name, ...args] of parse(command)) {
      if (name?.includes("=")) refuse("a variable assignment before a command is not allowed");
      checkCommand(name as string, args);
    }
    return null;
  } catch (error) {
    if (error instanceof Refused) return error.message;
    throw error;
  }
}

// trunkr's extension for Pi, loaded into the Pi process with `-e`. It registers the only tools a
// review may use, blocks every other tool call, takes the structured output through
// `submit_output` checked against the strict schema, and reminds a model that stops without it.
// Pi has no sandbox of its own, and its process holds the model key. So `read` and `ls`, which
// run in that process, take only paths whose real path is in the checkout and not hidden,
// checked when Pi accepts the call and again just before they read; `grep`, `find` and `bash`
// run in the OS sandbox after the restricted shell check for bash. Its settings come from the
// JSON file named by TRUNKR_PI_CONFIG, written by the engine.
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { strictError, strictSchema } from "../report.ts";
import { checkPath, type PathRules } from "./paths.ts";
import { runSandboxed, type Sandbox } from "./sandbox.ts";
import { shellRefusal } from "./shell.ts";
import { OutputTail } from "./tail.ts";

export type ExtensionConfig = {
  /** The pass's output schema, as the pipeline gave it. */
  schema: object;
  /** Where a valid submission is written. */
  outputFile: string;
  /** Written with `nonce` once the tools are registered and active, so the engine knows this extension loaded. */
  readyFile: string;
  nonce: string;
  /** How many times a model that stops without a valid submission is told to submit. */
  reminders: number;
  /** How many refused submissions end the session. */
  refusedSubmissions: number;
  /** The folder the session's tools work in: the checkout, or an empty folder. */
  cwd: string;
  sandbox: Sandbox;
  /** How much of a command's output reaches the model, from its end. */
  outputBytes: number;
  outputLines: number;
  /** How much one read call returns, at most. */
  readBytes: number;
  readLines: number;
  /** How long a command may run, by default and at most. */
  commandSeconds: number;
  maxCommandSeconds: number;
};

/** The tools a review may use. Any other tool call is blocked here and stops the session in the engine. */
export const reviewTools = ["read", "ls", "grep", "find", "bash", "submit_output"] as const;

const pathTools = new Set(["read", "ls", "grep", "find"]);

/** Files larger than this are refused by read; bash with sed -n reads a range of them. */
const maxReadFile = 16 * 1024 * 1024;

/** The first `maxBytes` bytes of `line`, ending on a whole UTF-8 character. */
function cutLine(line: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(line).subarray(0, maxBytes);
  let end = bytes.length;
  // Step back over a character the cut split: its continuation bytes, then its lead byte.
  if (end < new TextEncoder().encode(line).length) {
    while (end > 0 && ((bytes[end - 1] as number) & 0xc0) === 0x80) end -= 1;
    if (end > 0 && (bytes[end - 1] as number) >= 0xc0) end -= 1;
  }
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/** Lines `offset`.. of a text file, up to `limit` lines and `maxBytes`, with a note on how to read on. */
function readText(path: string, offset: number, limit: number, maxBytes: number): string {
  // Only a regular file: opening a named pipe would block Pi until something wrote to it.
  if (!statSync(path).isFile()) throw new Error("read takes a regular file; use ls for a folder");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Uint8Array;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("read takes a regular file; use ls for a folder");
    if (stat.size > maxReadFile) throw new Error(`the file has ${stat.size} bytes, more than read takes; read a range with bash: sed -n '1,200p' <path>`);
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  if (bytes.subarray(0, 8192).includes(0)) return "[binary file, not shown]";
  const lines = new TextDecoder().decode(bytes).split("\n");
  if (lines.at(-1) === "") lines.pop();
  const first = Math.max(1, Math.floor(offset));
  if (first > lines.length) return `[offset ${first} is past the end: the file has ${lines.length} lines]`;
  const shown: string[] = [];
  let size = 0;
  for (let index = first - 1; index < lines.length && shown.length < limit; index += 1) {
    const line = lines[index] as string;
    const cost = new TextEncoder().encode(line).length + 1;
    if (size + cost > maxBytes) {
      // A single line longer than the cap, such as a minified bundle, is cut rather than returned whole.
      if (shown.length === 0) {
        return `${cutLine(line, maxBytes)}\n[line ${first} cut to ${maxBytes} of its ${cost - 1} bytes; read a part of it with bash, such as: sed -n '${first}p' <path> | cut -c ${maxBytes + 1}-${2 * maxBytes}]`;
      }
      break;
    }
    shown.push(line);
    size += cost;
  }
  const last = first - 1 + shown.length;
  const text = shown.join("\n");
  if (first === 1 && last === lines.length) return text;
  if (last >= lines.length) return `${text}\n[read lines ${first}-${last} of ${lines.length}]`;
  return `${text}\n[read lines ${first}-${last} of ${lines.length}; call read with offset=${last + 1} to continue]`;
}

type ToolResult = { content: { type: "text"; text: string }[]; details: unknown; terminate?: boolean };

/** The part of Pi's ExtensionAPI this extension uses. */
type PiApi = {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: object;
    constrainedSampling?: { type: "json_schema"; strict: "prefer" };
    executionMode?: "sequential";
    execute(id: string, params: any, signal?: AbortSignal): Promise<ToolResult>;
  }): void;
  on(event: "tool_call", handler: (event: { toolName: string; input: unknown }) => { block: true; reason: string } | undefined): void;
  on(event: "tool_execution_end", handler: (event: { toolName: string; isError: boolean }, ctx: { abort(): void }) => void): void;
  on(event: "agent_before_settle", handler: (event: { outcome: string; entries: unknown[] }) => { entries: unknown[]; continue: true } | undefined): void;
  on(event: "session_start", handler: () => void): void;
  setActiveTools(names: string[]): void;
  getActiveTools(): string[];
  getAllTools(): { name: string; sourceInfo?: { source?: string } }[];
};

export default function trunkrExtension(pi: PiApi): void {
  const config = JSON.parse(readFileSync(process.env.TRUNKR_PI_CONFIG ?? "", "utf8")) as ExtensionConfig;
  const allowed = new Set<string>(reviewTools);
  let submitted = false;
  let reminded = 0;
  let refused = 0;

  pi.registerTool({
    name: "submit_output",
    label: "Submit output",
    description: "Submit the final structured JSON output. Call it once, as your last action, with the complete object the schema describes.",
    promptSnippet: "Submit the final structured output and finish.",
    promptGuidelines: ["When the work is done, call submit_output once with the complete JSON object; pass null for an optional field you leave out."],
    parameters: strictSchema(config.schema),
    // Strict function calling where the model's API allows it; Pi leaves it off for Claude.
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    executionMode: "sequential",
    async execute(_id, params) {
      // Pi has already checked `params` against the strict schema, coercing loose types; this
      // check is trunkr's own, against the pipeline's schema, so nothing else reaches the output.
      const error = strictError(params, config.schema);
      if (error) throw new Error(`${error}. Fix it and call submit_output again with the whole object.`);
      writeFileSync(config.outputFile, JSON.stringify(params));
      submitted = true;
      return { content: [{ type: "text", text: "Output recorded." }], details: undefined, terminate: true };
    },
  });

  const rules: PathRules = { root: config.cwd, denied: config.sandbox.denied };
  /** The real path of a tool's `path`, checked again where it is used, or an error the model sees. */
  const checked = (target: unknown): string => {
    const result = checkPath(target ?? ".", rules);
    if ("refused" in result) throw new Error(`refused: ${result.refused}`);
    return result.path;
  };
  const inSandbox = async (argv: string[], signal: AbortSignal | undefined, okCodes: number[]): Promise<string> => {
    const tail = new OutputTail(config.outputBytes, config.outputLines);
    const ran = await runSandboxed(config.sandbox, config.cwd, argv, { tail, timeoutMs: config.commandSeconds * 1000, ...(signal ? { signal } : {}) });
    const output = tail.text();
    if (ran.timedOut) throw new Error(`${output}\n[stopped after ${config.commandSeconds} s]`);
    if (!okCodes.includes(ran.code)) throw new Error(`${output}\n[exit code ${ran.code}]`);
    return output;
  };
  // Always starting with ./, so a folder the change names -L or -fprint is never read as an option.
  const inRoot = (path: string) => `./${relative(config.cwd, path)}`;

  pi.registerTool({
    name: "read",
    label: "read",
    description: `Read a text file in the checkout. Returns at most ${config.readLines} lines or ${config.readBytes / 1024} KiB per call; use offset and limit to read on.`,
    promptSnippet: "Read a file in the checkout.",
    parameters: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "The file, relative to the checkout." },
        offset: { type: "number", description: "The first line to read, from 1." },
        limit: { type: "number", description: "How many lines to read." },
      },
      additionalProperties: false,
    },
    async execute(_id, params: { path: string; offset?: number; limit?: number }) {
      const path = checked(params.path);
      const limit = Math.min(Math.max(1, Math.floor(params.limit ?? config.readLines)), config.readLines);
      return { content: [{ type: "text", text: readText(path, params.offset ?? 1, limit, config.readBytes) }], details: undefined };
    },
  });

  pi.registerTool({
    name: "ls",
    label: "ls",
    description: "List a folder in the checkout. Folders end with /.",
    promptSnippet: "List a folder in the checkout.",
    parameters: { type: "object", properties: { path: { type: "string", description: "The folder, relative to the checkout; default the checkout." } }, additionalProperties: false },
    async execute(_id, params: { path?: string }) {
      const path = checked(params.path);
      const names = readdirSync(path, { withFileTypes: true })
        .map((entry) => `${entry.name}${entry.isDirectory() ? "/" : ""}`)
        .sort();
      const shown = names.slice(0, 500);
      const more = names.length > shown.length ? `\n[${names.length - shown.length} more entries not shown]` : "";
      return { content: [{ type: "text", text: (shown.join("\n") || "(empty folder)") + more }], details: undefined };
    },
  });

  pi.registerTool({
    name: "grep",
    label: "grep",
    description: "Search file contents in the checkout for a regular expression (extended syntax), skipping binary files and .git. Prints path:line:text.",
    promptSnippet: "Search file contents in the checkout.",
    parameters: {
      type: "object",
      required: ["pattern"],
      properties: {
        pattern: { type: "string", description: "An extended regular expression, or text with literal set." },
        path: { type: "string", description: "A file or folder, relative to the checkout; default the checkout." },
        glob: { type: "string", description: "Only files whose name matches this glob, such as *.ts." },
        ignoreCase: { type: "boolean" },
        literal: { type: "boolean", description: "Match the pattern as plain text." },
        context: { type: "number", description: "Lines of context around each match." },
      },
      additionalProperties: false,
    },
    async execute(_id, params: { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; literal?: boolean; context?: number }, signal) {
      const path = inRoot(checked(params.path));
      const argv = ["grep", "-rnHI", "--color=never", "--exclude-dir=.git", params.literal ? "-F" : "-E"];
      if (params.ignoreCase) argv.push("-i");
      if (params.glob) argv.push(`--include=${params.glob}`);
      if (params.context) argv.push("-C", String(Math.min(Math.max(0, Math.floor(params.context)), 20)));
      argv.push("-e", params.pattern, "--", path);
      const output = await inSandbox(argv, signal, [0, 1]);
      return { content: [{ type: "text", text: output || "No matches." }], details: undefined };
    },
  });

  pi.registerTool({
    name: "find",
    label: "find",
    description: "Find files and folders in the checkout whose name matches a glob, such as *.ts, or whose path does, for a glob with a /, such as src/*/index.ts. Skips .git.",
    promptSnippet: "Find files in the checkout by name.",
    parameters: {
      type: "object",
      required: ["pattern"],
      properties: { pattern: { type: "string" }, path: { type: "string", description: "The folder to search, relative to the checkout; default the checkout." } },
      additionalProperties: false,
    },
    async execute(_id, params: { pattern: string; path?: string }, signal) {
      const path = inRoot(checked(params.path));
      const byPath = params.pattern.includes("/");
      const pattern = byPath && !/^[*.]/.test(params.pattern) ? `*/${params.pattern}` : params.pattern;
      const output = await inSandbox(["find", path, "-name", ".git", "-prune", "-o", byPath ? "-path" : "-name", pattern, "-print"], signal, [0]);
      return { content: [{ type: "text", text: output || "No files found." }], details: undefined };
    },
  });

  pi.registerTool({
    name: "bash",
    label: "bash",
    description:
      "Run a read-only command in a sandbox with no network and a read-only filesystem. Allowed: git diff, show, log, grep, blame, status, " +
      "ls-files, ls-tree, cat-file, rev-parse, merge-base; rg, grep, cat, head, tail, sed -n 'N,Mp', wc, sort, uniq, cut, tr, nl, jq, ls, stat, " +
      "file, diff and echo, joined with |, ;, && or ||. No variables, globs, redirections other than 2>/dev/null, or subshells. " +
      `Output is cut to its last ${config.outputLines} lines or ${config.outputBytes / 1024} KiB.`,
    promptSnippet: "Run read-only commands such as git diff, git show, git log and rg in a sandbox.",
    parameters: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string", description: "The read-only command to run." },
        timeout: { type: "number", description: `Seconds before the command is stopped; default ${config.commandSeconds}, at most ${config.maxCommandSeconds}.` },
      },
      additionalProperties: false,
    },
    async execute(_id, params: { command: string; timeout?: number }, signal) {
      // Checked again where it runs, whatever happened to the call since it was accepted.
      const refusal = shellRefusal(params.command);
      if (refusal) throw new Error(`refused: ${refusal}`);
      const seconds = Math.min(Math.max(1, params.timeout ?? config.commandSeconds), config.maxCommandSeconds);
      const tail = new OutputTail(config.outputBytes, config.outputLines);
      const ran = await runSandboxed(config.sandbox, config.cwd, ["/bin/bash", "-c", params.command], { tail, timeoutMs: seconds * 1000, ...(signal ? { signal } : {}) });
      const output = tail.text() || "(no output)";
      if (ran.timedOut) throw new Error(`${output}\n[stopped after ${seconds} s]`);
      if (ran.code !== 0) throw new Error(`${output}\n[exit code ${ran.code}]`);
      return { content: [{ type: "text", text: output }], details: undefined };
    },
  });

  pi.on("tool_call", (event) => {
    if (!allowed.has(event.toolName)) return { block: true, reason: `${event.toolName} is not a tool this review may use` };
    if (pathTools.has(event.toolName)) {
      const result = checkPath((event.input as { path?: unknown }).path ?? ".", rules);
      if ("refused" in result) return { block: true, reason: `refused: ${result.refused}` };
    }
    if (event.toolName === "bash") {
      const command = (event.input as { command?: unknown }).command;
      const refusal = typeof command === "string" ? shellRefusal(command) : "the command is not text";
      if (refusal) return { block: true, reason: `refused: ${refusal}` };
    }
    return undefined;
  });

  // Pi can start another request before the supervisor reads the refusal over RPC.
  // This hook also sees invalid arguments that Pi rejects before execute runs.
  pi.on("tool_execution_end", (event, ctx) => {
    if (event.toolName === "submit_output" && event.isError && ++refused === config.refusedSubmissions) ctx.abort();
  });

  pi.on("agent_before_settle", (event) => {
    if (submitted || event.outcome !== "completed" || reminded >= config.reminders) return undefined;
    reminded += 1;
    const reminder = {
      type: "custom_message",
      customType: "trunkr-submit-output",
      content: "You stopped without a valid submission. Call submit_output now with the complete JSON object the schema describes.",
      display: false,
    };
    return { entries: [...event.entries, reminder], continue: true };
  });

  pi.on("session_start", () => {
    const ours = new Set(pi.getAllTools().filter((tool) => tool.sourceInfo?.source !== "builtin").map((tool) => tool.name));
    const missing = reviewTools.filter((name) => !ours.has(name));
    if (missing.length > 0) throw new Error(`trunkr's tools did not register: ${missing.join(", ")}`);
    pi.setActiveTools([...reviewTools]);
    const active = pi.getActiveTools();
    if (active.length !== reviewTools.length || !active.every((name) => allowed.has(name))) {
      throw new Error(`Pi activated ${active.join(", ")} instead of trunkr's tools`);
    }
    writeFileSync(config.readyFile, config.nonce, { flag: "wx" });
  });
}

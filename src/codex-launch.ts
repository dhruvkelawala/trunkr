// Starts Codex so that nothing the change adds, and nothing from this machine's own
// Codex or home setup, reaches the model as instructions, tools or credentials.
// Ported from Lakitu's scripts/codex-launch.mjs (Argent Labs, with permission; see NOTICE).
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Change } from "./change.ts";
import type { PassUsage } from "./engine.ts";
import { filesystemPolicy, gitBinDir, refuseCredentialConfig, type PassWorkspace, type Runner } from "./sandbox-policy.ts";

export type { Runner } from "./sandbox-policy.ts";

export type LaunchOptions = {
  /** `bin/codex` of a codex-package install, with `codex-resources/bwrap` and `codex-path/rg` beside it. */
  codex: string;
  runDir: string;
  workspace?: PassWorkspace;
  runner: Runner;
  baseUrl: string;
  model: string;
  key: string;
  /** Paths, relative to the repo, the sandbox must not read. */
  secretPaths: readonly string[];
  /** The environment trunkr runs in, for HOME and the runner's directories. */
  hostEnv: Record<string, string | undefined>;
};

type Ran = { code: number; stdout: string; stderr: string; aborted: boolean };

export type Usage = Omit<PassUsage, "pass">;

export type Exec = {
  code: number;
  /** The session's final message, or null when it left none. */
  lastMessage: string | null;
  usage: Usage[];
  /** The last error Codex reported in its events or on stderr. */
  error: string | null;
  /** Disallowed event items the session produced; the first one stopped it. */
  stoppedFor: string[];
  /** Whether the signal stopped it. */
  aborted: boolean;
};

/** One Codex launch: fresh HOME and CODEX_HOME under the run directory, removed by close(). */
export type Session = {
  /** One `codex exec` session whose final message follows `schema`. */
  exec(input: { prompt: string; schema: object; effort: string }, signal: AbortSignal): Promise<Exec>;
  close(): Promise<void>;
};

const keyEnv = "TRUNKR_ENGINE_KEY";

/** Event items a review or verify session may produce. Anything else stops it. */
const allowedItems = new Set(["agent_message", "command_execution", "reasoning", "error"]);

const featuresOff = [
  "apps", "browser_use", "browser_use_external", "computer_use", "goals", "hooks",
  "image_generation", "multi_agent", "plugin_sharing", "plugins", "remote_plugin",
  "shell_snapshot", "skill_mcp_dependency_install", "skill_search", "sleep_tool",
  "tool_suggest", "workspace_dependencies", "worktrees",
];

const toml = (value: unknown) => JSON.stringify(value);
const tomlTable = (entries: Record<string, string>) =>
  `{${Object.entries(entries)
    .map(([name, value]) => `${toml(name)}=${toml(value)}`)
    .join(",")}}`;

/** Every SKILL.md under the checkout's skill directories, so each can be switched off by path. */
async function checkoutSkills(repo: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (entry.name === "SKILL.md") found.push(path);
    }
  };
  for (const root of [".agents/skills", ".codex/skills", ".claude/skills"]) await walk(`${repo}/${root}`, 0);
  return found;
}

/** Linux caps one command-line argument at 128 KiB; leave room for the rest. */
const maxArgumentBytes = 120 * 1024;

export async function openSession(options: LaunchOptions, change: Change): Promise<Session> {
  await refuseCredentialConfig(change, "Codex");
  const codex = await realpath(options.codex);
  const launch = { ...options, codex };
  const dir = await mkdtemp(`${options.workspace?.root ?? options.runDir}/codex-`);
  const home = `${dir}/home`;
  const codexHome = `${dir}/codex-home`;
  await mkdir(home, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  // A change with no checkout (a replay) runs in an empty folder of the run, never in a path named after its repo.
  const workDir = change.checkout ?? `${dir}/work`;
  if (change.checkout === null) await mkdir(workDir, { recursive: true });

  const filesystem = await filesystemPolicy({ ...launch, checkout: change.checkout, readable: [dirname(dirname(codex))], engineHome: codexHome });
  // `inherit="core"` drops every GIT_* variable, so git's own setup is passed through `set`.
  const gitEnv = {
    GIT_NO_LAZY_FETCH: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...change.git,
  };
  const skills = (change.checkout === null ? [] : await checkoutSkills(change.checkout)).map((path) => `{path=${toml(path)},enabled=false}`);
  const settings = (effort: string) => [
    `model=${toml(options.model)}`,
    "model_provider=trunkr",
    "model_providers.trunkr.name=trunkr",
    `model_providers.trunkr.base_url=${toml(options.baseUrl)}`,
    `model_providers.trunkr.env_key=${toml(keyEnv)}`,
    "model_providers.trunkr.wire_api=responses",
    `model_reasoning_effort=${toml(effort)}`,
    "project_doc_max_bytes=0",
    "project_root_markers=[]",
    "skills.include_instructions=false",
    "skills.bundled.enabled=false",
    `skills.config=[${skills.join(",")}]`,
    "agents.enabled=false",
    'web_search="disabled"',
    'approval_policy="never"',
    'approvals_reviewer="user"',
    'cli_auth_credentials_store="ephemeral"',
    'shell_environment_policy.inherit="core"',
    "shell_environment_policy.ignore_default_excludes=false",
    `shell_environment_policy.exclude=[${toml(keyEnv)}]`,
    `shell_environment_policy.set=${tomlTable(gitEnv)}`,
    "allow_login_shell=false",
    'default_permissions="review"',
    permissions,
  ];
  const permissions = `permissions.review={filesystem=${tomlTable(filesystem)},network={enabled=false}}`;
  if (permissions.length > maxArgumentBytes) {
    throw new Error(`the sandbox's deny list is too long to pass to Codex (${Object.keys(filesystem).length} paths): the checkout or the run directory sits among too many other entries in a folder the sandbox denies, such as /tmp; move it elsewhere`);
  }
  const env = {
    PATH: [...(await gitBinDir()), dirname(codex), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    HOME: home,
    CODEX_HOME: codexHome,
    [keyEnv]: options.key,
  };

  return {
    async exec({ prompt, schema, effort }, signal) {
      const schemaFile = `${dir}/schema.json`;
      const lastMessageFile = `${dir}/last-message.json`;
      await writeFile(schemaFile, JSON.stringify(schema));
      const args = [
        "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--strict-config", "--skip-git-repo-check",
        ...settings(effort).flatMap((setting) => ["-c", setting]),
        ...featuresOff.flatMap((feature) => ["--disable", feature]),
        "--output-schema", schemaFile, "-o", lastMessageFile,
        "-",
      ];
      const stoppedFor: string[] = [];
      // On stdin, because one command-line argument is capped at 128 KiB on Linux.
      signal.throwIfAborted();
      const ran = await run(codex, args, { cwd: workDir, env, signal, input: prompt }, (line, stop) => {
        const item = parseEvents(line)[0]?.item;
        if (!item?.type || allowedItems.has(item.type)) return;
        stoppedFor.push(item.type === "mcp_tool_call" ? `mcp_tool_call(${item.server}/${item.tool})` : item.type);
        stop();
      });
      const events = parseEvents(ran.stdout);
      const lastMessage = await readFile(lastMessageFile)
        .then((bytes) => new TextDecoder().decode(bytes))
        .catch(() => null);
      return {
        code: ran.code,
        lastMessage,
        usage: events.flatMap((event) => (event.type === "turn.completed" && event.usage ? [usageOf(event.usage)] : [])),
        error: lastError(events) ?? (ran.code === 0 ? null : ran.stderr.trim().split("\n").at(-1) ?? null),
        stoppedFor,
        aborted: ran.aborted,
      };
    },
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

type Event = {
  type?: string;
  usage?: Partial<Usage>;
  message?: string;
  error?: { message?: string };
  item?: { type?: string; server?: string; tool?: string };
};

function parseEvents(stdout: string): Event[] {
  return stdout.split("\n").flatMap((line) => {
    try {
      const event = JSON.parse(line);
      return typeof event === "object" && event !== null ? [event as Event] : [];
    } catch {
      return [];
    }
  });
}

function usageOf(usage: Partial<Usage>): Usage {
  return {
    input_tokens: usage.input_tokens ?? 0,
    cached_input_tokens: usage.cached_input_tokens ?? 0,
    output_tokens: usage.output_tokens ?? 0,
    reasoning_output_tokens: usage.reasoning_output_tokens ?? 0,
  };
}

function lastError(events: Event[]): string | null {
  const failed = events.findLast((event) => event.type === "turn.failed" || event.type === "error");
  return failed?.error?.message ?? failed?.message ?? null;
}

/**
 * Runs a command to its end in its own process group, calling `onLine` with each complete
 * stdout line and a way to kill it. When `signal` aborts, the whole group is killed at once:
 * trunkr may exit right after, so there is no later moment to escalate from SIGTERM.
 */
function run(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; signal?: AbortSignal; input: string },
  onLine?: (line: string, stop: () => void) => void,
): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
    const signalGroup = (signal: string) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    const stop = () => signalGroup("SIGKILL");
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    let stdout = "";
    let stderr = "";
    let pending = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) onLine?.(line, stop);
    });
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const finish = (code: number, extra = "") => {
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr: `${stderr}${extra}`, aborted });
    };
    child.on("error", (error) => finish(1, error.message));
    child.on("close", (code) => finish(code ?? 1));
  });
}

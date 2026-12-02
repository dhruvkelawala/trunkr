// Starts Codex so that nothing the change adds, and nothing from this machine's own
// Codex or home setup, reaches the model as instructions, tools or credentials.
// Ported from Lakitu's scripts/codex-launch.mjs (Argent Labs, with permission; see NOTICE).
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Change } from "./change.ts";
import type { PassUsage } from "./engine.ts";
import { git } from "./git.ts";

export type Runner = "ci" | "local";

export type LaunchOptions = {
  /** `bin/codex` of a codex-package install, with `codex-resources/bwrap` and `codex-path/rg` beside it. */
  codex: string;
  runDir: string;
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

/** Sockets that reach Docker or tailscaled, wherever they exist on this machine. */
const daemonPaths = ["/var/run/docker.sock", "/run/docker.sock", "/var/run/tailscale", "/run/tailscale", "/var/lib/tailscale"];

type Access = "read" | "none";

const real = (path: string) => realpath(path).catch(() => null);
const within = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/**
 * Denies `root` except the paths in `keep` inside it. Codex can't re-allow a path under a
 * denied one, so every entry beside the way down to a kept path is denied instead. Symlinks
 * are left alone: bubblewrap can't mount over one, and its target is denied where it lives.
 */
async function denyAround(root: string, keep: string[], policy: Record<string, Access>): Promise<void> {
  const inside = keep.filter((path) => within(path, root));
  if (inside.length === 0) {
    policy[root] = "none";
    return;
  }
  if (inside.includes(root)) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isSymbolicLink()) await denyAround(`${root}/${entry.name}`, inside, policy);
  }
}

/**
 * What the review's shell may read: everything, except the user's home, the runner's root and temp
 * whenever GitHub Actions names them, the user's real git directory (local), daemon sockets, the
 * checkout's secret paths and CODEX_HOME. The checkout, the run directory and Codex's own install
 * stay readable.
 */
async function filesystemPolicy(options: LaunchOptions, change: Change, codexHome: string): Promise<Record<string, Access>> {
  const env = options.hostEnv;
  const parent = (path: string | undefined) => (path ? dirname(path) : undefined);
  const deniedRoots = [
    env.HOME,
    env.XDG_RUNTIME_DIR,
    ...daemonPaths,
    // Denied in local mode too: `trunkr review` run inside a GitHub Actions job is local mode.
    env.RUNNER_TEMP,
    parent(env.RUNNER_TEMP),
    parent(env.GITHUB_WORKSPACE),
    env.RUNNER_TOOL_CACHE,
  ];
  const { checkout } = change;
  const deniedPaths = [
    codexHome,
    ...(checkout === null ? [] : compactSecretPaths(options.secretPaths).map((path) => `${checkout}/${path}`)),
    ...(checkout !== null && options.runner === "local" ? await userGitDirs(checkout) : []),
  ];
  const readable = [...(checkout === null ? [] : [checkout]), options.runDir, dirname(dirname(options.codex))];

  const keep = (await Promise.all(readable.map(real))).filter((path) => path !== null);
  const policy: Record<string, Access> = { "/": "read" };
  const roots = [...new Set(await Promise.all(deniedRoots.filter((path) => path !== undefined).map(real)))].filter((root) => root !== null && root !== "/") as string[];
  // A root inside another is already handled by the outer one's walk; denying it again makes bubblewrap
  // mount inside a folder it has already replaced, which fails.
  // An inner root under a kept path is never reached by the outer walk, which stops at kept paths, so it keeps its own.
  const coveredByOuter = (root: string) => roots.some((other) => other !== root && within(root, other)) && !keep.some((path) => within(root, path));
  for (const root of roots.filter((root) => !coveredByOuter(root))) {
    await denyAround(root, keep, policy);
  }
  for (const path of await Promise.all(deniedPaths.map(real))) if (path) policy[path] = "none";
  return policy;
}

/**
 * The secret paths to deny, with every folder that holds many of them denied whole instead of
 * file by file. The whole policy travels in one command-line argument, which Linux caps at 128 KiB,
 * so a folder of thousands of test certificates would otherwise stop Codex from starting.
 * The checkout's top level is never collapsed.
 */
function compactSecretPaths(paths: readonly string[], perFolder = 8): string[] {
  const byFolder = new Map<string, number>();
  for (const path of paths) {
    const folder = dirname(path);
    if (folder !== ".") byFolder.set(folder, (byFolder.get(folder) ?? 0) + 1);
  }
  const crowded = [...byFolder].filter(([, count]) => count >= perFolder).map(([folder]) => folder);
  const inCrowded = (path: string) => crowded.some((folder) => within(path, folder));
  return [...crowded.filter((folder) => !crowded.some((other) => other !== folder && within(folder, other))), ...paths.filter((path) => !inCrowded(path))];
}

/** The user's real git directory and common directory, which local mode keeps from the model. */
async function userGitDirs(repo: string): Promise<string[]> {
  const out = await git(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { cwd: repo });
  return out.split("\n").filter(Boolean);
}

/**
 * The real git binary's directory first: on macOS /usr/bin/git is a shim that needs a writable
 * temp directory, which the read-only sandbox denies.
 */
async function gitBinDir(): Promise<string[]> {
  const execPath = (await git(["--exec-path"], { cwd: "/" }).catch(() => "")).trim();
  const bin = execPath ? `${dirname(dirname(execPath))}/bin` : "";
  return bin && (await Bun.file(`${bin}/git`).exists()) ? [bin] : [];
}

/** A URL whose user info can carry a credential; an ssh user name alone carries none. */
function urlWithCredential(value: string): boolean {
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/@]*)@/i.exec(value.trim());
  if (!match) return false;
  const [, scheme = "", userInfo = ""] = match;
  return !(/^(ssh|git\+ssh|ssh\+git)$/i.test(scheme) && !userInfo.includes(":"));
}

const credentialKey = (key: string) =>
  /^http\.(.+\.)?extraheader$/.test(key) || key.startsWith("credential.") || key === "include.path" || key.startsWith("includeif.");

/**
 * The sandbox can read the reviewed repository's git config, because git can't run without
 * it. So trunkr refuses to start Codex when that config could hold a credential, parsing it
 * with `git config --list` rather than searching its text.
 */
async function refuseCredentialConfig(change: Change): Promise<void> {
  const gitDir = change.git.GIT_DIR;
  const cwd = change.checkout ?? gitDir;
  const commonDir = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, env: { GIT_DIR: gitDir } })).trim();
  for (const file of new Set([`${commonDir}/config`, `${commonDir}/config.worktree`, `${gitDir}/config.worktree`])) {
    if (!(await Bun.file(file).exists())) continue;
    const entries = (await git(["config", "--list", "--null", "--file", file], { cwd })).split("\0").filter(Boolean);
    for (const entry of entries) {
      const newline = entry.indexOf("\n");
      const key = newline === -1 ? entry : entry.slice(0, newline);
      const value = newline === -1 ? "" : entry.slice(newline + 1);
      const subsection = key.slice(key.indexOf(".") + 1);
      if (credentialKey(key) || urlWithCredential(value) || urlWithCredential(subsection)) {
        throw new Error(`refusing to start Codex: the checkout's git config holds ${key.replace(/\/\/[^/@]*@/, "//***@")}`);
      }
    }
  }
}

/** Linux caps one command-line argument at 128 KiB; leave room for the rest. */
const maxArgumentBytes = 120 * 1024;

export async function openSession(options: LaunchOptions, change: Change): Promise<Session> {
  await refuseCredentialConfig(change);
  const codex = await realpath(options.codex);
  const launch = { ...options, codex };
  const dir = await mkdtemp(`${options.runDir}/codex-`);
  const home = `${dir}/home`;
  const codexHome = `${dir}/codex-home`;
  await mkdir(home, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  // A change with no checkout (a replay) runs in an empty folder of the run, never in a path named after its repo.
  const workDir = change.checkout ?? `${dir}/work`;
  if (change.checkout === null) await mkdir(workDir, { recursive: true });

  const filesystem = await filesystemPolicy(launch, change, codexHome);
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
    throw new Error(`the sandbox's deny list is too long to pass to Codex (${Object.keys(filesystem).length} paths)`);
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

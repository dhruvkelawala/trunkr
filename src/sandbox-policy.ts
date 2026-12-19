// What an engine's sandboxed shell may read, shared by the Codex and Pi engines, and the guard
// that refuses to start an engine on a checkout whose git config could hold a credential.
// Ported from Lakitu's scripts/codex-launch.mjs (Argent Labs, with permission; see NOTICE).
import { mkdir, readdir, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import type { Change } from "./change.ts";
import { git } from "./git.ts";

export type Runner = "ci" | "local";

/** Sockets that reach Docker or tailscaled, wherever they exist on this machine. */
const daemonPaths = ["/var/run/docker.sock", "/run/docker.sock", "/var/run/tailscale", "/run/tailscale", "/var/lib/tailscale"];

export type Access = "read" | "none";

const real = (path: string) => realpath(path).catch(() => null);
export const within = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/**
 * Denies `root` except the paths in `keep` inside it. Neither Codex nor bubblewrap can re-allow
 * a path under a denied one, so every entry beside the way down to a kept path is denied instead. Symlinks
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

/** Keep concurrent PR sessions from reading the other pass's prompts or output.
 * Both roots must exist before either deny list is resolved, even for later verify sessions. */
export type PassWorkspace = { root: string; hidden: string };

export async function passWorkspace(runDir: string, walkthrough: boolean): Promise<PassWorkspace> {
  const findings = `${runDir}/findings`;
  const narrative = `${runDir}/walkthrough`;
  await Promise.all([mkdir(findings, { recursive: true }), mkdir(narrative, { recursive: true })]);
  return walkthrough ? { root: narrative, hidden: findings } : { root: findings, hidden: narrative };
}

export type PolicyInput = {
  /** The working tree the engine reads, or null when the change has none. */
  checkout: string | null;
  runner: Runner;
  runDir: string;
  /** Paths, relative to the checkout, the sandbox must not read. */
  secretPaths: readonly string[];
  /** The environment trunkr runs in, for HOME and the runner's directories. */
  hostEnv: Record<string, string | undefined>;
  /** The engine's own install and anything else its commands need, which stay readable. */
  readable: string[];
  /** The engine's own state, such as CODEX_HOME or Pi's agent directory, which is denied. */
  engineHome: string;
  workspace?: PassWorkspace;
};

/**
 * What the review's shell may read, as real paths: everything, except the user's home and cache
 * folder, the runner's root and temp whenever GitHub Actions names them, the user's real git directory (local), daemon
 * sockets, the machine's temp and runtime folders, the checkout's secret paths and the engine's own
 * state. The checkout, the run directory and the engine's install stay readable.
 *
 * The temp and runtime folders hold other programs' sockets, and a read-only folder still lets a
 * socket in it be connected to. A kept path inside one makes the policy list every entry beside it,
 * so the run directory stays out of them (cli.ts).
 */
export async function filesystemPolicy(input: PolicyInput): Promise<Record<string, Access>> {
  const env = input.hostEnv;
  const parent = (path: string | undefined) => (path ? dirname(path) : undefined);
  const deniedRoots = [
    env.HOME,
    // Wherever it is, the user's cache holds trunkr's other runs and old reports (cli.ts). A relative one is ignored, as cli.ts does.
    env.XDG_CACHE_HOME?.startsWith("/") ? env.XDG_CACHE_HOME : undefined,
    env.XDG_RUNTIME_DIR,
    ...daemonPaths,
    // Denied in local mode too: `trunkr review` run inside a GitHub Actions job is local mode.
    env.RUNNER_TEMP,
    parent(env.RUNNER_TEMP),
    parent(env.GITHUB_WORKSPACE),
    env.RUNNER_TOOL_CACHE,
    "/tmp",
    "/var/tmp",
    "/run",
    "/var/run",
    env.TMPDIR,
  ];
  const { checkout } = input;
  const deniedPaths = [
    input.engineHome,
    ...(input.workspace ? [input.workspace.hidden] : []),
    ...(checkout === null ? [] : compactSecretPaths(input.secretPaths).map((path) => `${checkout}/${path}`)),
    ...(checkout !== null && input.runner === "local" ? await userGitDirs(checkout) : []),
  ];
  const readable = [...(checkout === null ? [] : [checkout]), input.runDir, ...input.readable];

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
export async function gitBinDir(): Promise<string[]> {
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
 * it. So trunkr refuses to start the engine (named `engine`) when that config could hold a
 * credential, parsing it with `git config --list` rather than searching its text.
 */
export async function refuseCredentialConfig(change: Change, engine: string): Promise<void> {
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
        throw new Error(`refusing to start ${engine}: the checkout's git config holds ${key.replace(/\/\/[^/@]*@/, "//***@")}`);
      }
    }
  }
}

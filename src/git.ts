import type { ChangedPath } from "./change.ts";

/** Runs git with the user's global and system config switched off and no inherited GIT_* variables. */
export class GitError extends Error {
  override name = "GitError";
}

const isolation = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

export type GitOptions = {
  cwd: string;
  env?: Record<string, string>;
  input?: string | Uint8Array;
  /** Exit codes other than 0 that mean success, such as 1 from check-ignore when nothing matched. */
  allowExit?: number[];
  /** Kills git and its process group when it aborts. */
  signal?: AbortSignal;
};

function environment(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_")) env[name] = value;
  }
  return { ...env, ...isolation, ...extra };
}

function gitStopped(command: string | undefined): GitError {
  return new GitError(`git ${command} was stopped`);
}

async function waitForGit(child: ReturnType<typeof Bun.spawn>, command: string | undefined, signal?: AbortSignal) {
  const finished = Promise.all([new Response(child.stdout).bytes(), new Response(child.stderr).text(), child.exited]);
  if (!signal) return finished;
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      reject(gitStopped(command));
    };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([finished, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export async function gitBytes(args: string[], options: GitOptions): Promise<Uint8Array> {
  const command = args[0];
  const { signal } = options;
  if (signal?.aborted) throw gitStopped(command);
  const child = Bun.spawn(["git", ...args], {
    cwd: options.cwd,
    env: environment(options.env),
    stdin: options.input === undefined ? "ignore" : new Blob([options.input]),
    stdout: "pipe",
    stderr: "pipe",
    detached: signal !== undefined,
  });
  const [stdout, stderr, code] = await waitForGit(child, command, signal);
  if (code !== 0 && !options.allowExit?.includes(code)) throw new GitError(`git ${command} failed (${code}): ${stderr.trim()}`);
  return stdout;
}

/** The first `limit` bytes git writes to stdout. git is stopped there, so a large blob is never read whole. */
export async function gitPrefix(args: string[], options: GitOptions, limit: number): Promise<Uint8Array> {
  const child = Bun.spawn(["git", ...args], { cwd: options.cwd, env: environment(options.env), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  const prefix = new Uint8Array(limit);
  let filled = 0;
  while (filled < limit) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    const take = value.subarray(0, limit - filled);
    prefix.set(take, filled);
    filled += take.length;
  }
  if (filled < limit) {
    const code = await child.exited;
    if (code !== 0) throw new GitError(`git ${args[0]} failed (${code}): ${(await stderr).trim()}`);
  } else {
    await reader.cancel();
    child.kill();
    await child.exited;
  }
  return prefix.subarray(0, filled);
}

export async function git(args: string[], options: GitOptions): Promise<string> {
  return new TextDecoder().decode(await gitBytes(args, options));
}

/**
 * Refuses a git that ignores `GIT_ATTR_SOURCE`, because the head's `.gitattributes` could then hide
 * files. Writes a probe commit whose `.gitattributes` marks `probe` binary into the repository at
 * `options`, and checks that git reads the attribute from it.
 */
export async function requireAttrSource(options: GitOptions): Promise<void> {
  const blob = (await git(["hash-object", "-w", "--stdin"], { ...options, input: "probe binary\n" })).trim();
  const tree = (await git(["mktree"], { ...options, input: `100644 blob ${blob}\t.gitattributes\n` })).trim();
  const commit = (await git(["commit-tree", tree, "-m", "trunkr attribute probe"], options)).trim();
  const answer = await git(["check-attr", "binary", "--", "probe"], { ...options, env: { ...options.env, GIT_ATTR_SOURCE: commit } });
  if (answer.trim() !== "probe: binary: set") {
    const version = (await git(["--version"], options)).trim();
    throw new GitError(`${version} ignores GIT_ATTR_SOURCE, so a change's own .gitattributes could hide its files; trunkr needs git 2.41 or newer`);
  }
}

export function nulSeparated(bytes: Uint8Array): string[] {
  return new TextDecoder().decode(bytes).split("\0").filter(Boolean);
}

/**
 * The paths that differ between two commits, with status, line counts (null for binary) and, for a
 * rename, the old path. Pass `GIT_ATTR_SOURCE` in `options.env` so the policy commit's attributes apply.
 */
export async function changedPaths(from: string, to: string, options: GitOptions): Promise<ChangedPath[]> {
  const diff = (format: string) => gitBytes(["diff-tree", "-r", "-z", "-M", format, from, to], options);
  const counts = new Map<string, [number | null, number | null]>();
  const numstat = nulSeparated(await diff("--numstat"));
  for (let index = 0; index < numstat.length; index++) {
    const [added = "-", removed = "-", path = ""] = (numstat[index] as string).split("\t");
    // A rename's line is "added<TAB>removed<TAB>", then its old and new paths.
    const key = path === "" ? (numstat[(index += 2)] as string) : path;
    counts.set(key, [added === "-" ? null : Number(added), removed === "-" ? null : Number(removed)]);
  }
  const statuses = nulSeparated(await diff("--name-status"));
  const paths: ChangedPath[] = [];
  for (let index = 0; index < statuses.length; ) {
    const status = (statuses[index++] as string)[0] as ChangedPath["status"];
    const renamedFrom = status === "R" ? (statuses[index++] as string) : undefined;
    const path = statuses[index++] as string;
    const [added, removed] = counts.get(path) ?? [null, null];
    paths.push({ path, status, added, removed, ...(renamedFrom === undefined ? {} : { from: renamedFrom }) });
  }
  return paths;
}

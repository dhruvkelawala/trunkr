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
  /** Kills git when it aborts. */
  signal?: AbortSignal;
};

function environment(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_")) env[name] = value;
  }
  return { ...env, ...isolation, ...extra };
}

/** `work`, or a GitError as soon as `signal` aborts, whichever comes first. */
async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined, args: string[]): Promise<T> {
  if (!signal) return work;
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(new GitError(`git ${args[0]} was stopped`));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export async function gitBytes(args: string[], options: GitOptions): Promise<Uint8Array> {
  const child = Bun.spawn(["git", ...args], {
    cwd: options.cwd,
    env: environment(options.env),
    stdin: options.input === undefined ? "ignore" : new Blob([options.input]),
    stdout: "pipe",
    stderr: "pipe",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const finished = Promise.all([new Response(child.stdout).bytes(), new Response(child.stderr).text(), child.exited]);
  // A killed git can leave a helper (git-remote-https, an ext:: command) holding its pipes open.
  const [stdout, stderr, code] = await unlessAborted(finished, options.signal, args);
  if (code !== 0) throw new GitError(`git ${args[0]} failed (${code}): ${stderr.trim()}`);
  return stdout;
}

export async function git(args: string[], options: GitOptions): Promise<string> {
  return new TextDecoder().decode(await gitBytes(args, options));
}

export function nulSeparated(bytes: Uint8Array): string[] {
  return new TextDecoder().decode(bytes).split("\0").filter(Boolean);
}

/** The paths that differ between two commits, with status and line counts (null for binary). */
export async function changedPaths(from: string, to: string, options: GitOptions): Promise<ChangedPath[]> {
  const diff = (format: string) => gitBytes(["diff-tree", "-r", "-z", "--no-renames", format, from, to], options);
  const statuses = nulSeparated(await diff("--name-status"));
  const counts = new Map<string, [number | null, number | null]>();
  for (const line of nulSeparated(await diff("--numstat"))) {
    const [added = "-", removed = "-", path = ""] = line.split("\t");
    counts.set(path, [added === "-" ? null : Number(added), removed === "-" ? null : Number(removed)]);
  }
  const paths: ChangedPath[] = [];
  for (let index = 0; index + 1 < statuses.length; index += 2) {
    const path = statuses[index + 1] as string;
    const [added, removed] = counts.get(path) ?? [null, null];
    paths.push({ path, status: statuses[index] as ChangedPath["status"], added, removed });
  }
  return paths;
}

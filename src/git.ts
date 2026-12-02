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
};

function environment(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_")) env[name] = value;
  }
  return { ...env, ...isolation, ...extra };
}

export async function gitBytes(args: string[], options: GitOptions): Promise<Uint8Array> {
  const child = Bun.spawn(["git", ...args], {
    cwd: options.cwd,
    env: environment(options.env),
    stdin: options.input === undefined ? "ignore" : new Blob([options.input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0 && !options.allowExit?.includes(code)) throw new GitError(`git ${args[0]} failed (${code}): ${stderr.trim()}`);
  return stdout;
}

export async function git(args: string[], options: GitOptions): Promise<string> {
  return new TextDecoder().decode(await gitBytes(args, options));
}

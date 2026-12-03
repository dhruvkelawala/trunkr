// Runs one command of a Pi review inside bubblewrap: no network, the whole filesystem read-only,
// the engine's denied paths hidden, a fresh /proc for its own process namespace, and an
// environment of only the variables trunkr names. Pi itself, which holds the model key, stays
// outside; nothing of its environment or memory is visible from in here.
import { lstatSync } from "node:fs";
import { within } from "../sandbox-policy.ts";
import type { OutputTail } from "./tail.ts";

export type Sandbox = {
  bwrap: string;
  /** Real paths hidden from the command, from the engine's filesystem policy. */
  denied: string[];
  /** The command's whole environment. */
  env: Record<string, string>;
};

/** bubblewrap's arguments for running `argv` in `cwd`. */
export function bwrapArgs(sandbox: Sandbox, cwd: string, argv: string[]): string[] {
  const args = ["--unshare-all", "--die-with-parent", "--new-session", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  const hidden: string[] = [];
  for (const path of [...sandbox.denied].sort()) {
    if (path === "/" || hidden.some((outer) => within(path, outer))) continue;
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      // Gone since the policy was made, so there is nothing left to hide, and nowhere to mount.
      continue;
    }
    // bubblewrap can't mount over a symlink; its target is denied where it lives.
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) args.push("--tmpfs", path, "--remount-ro", path);
    else args.push("--ro-bind", "/dev/null", path);
    hidden.push(path);
  }
  args.push("--clearenv");
  for (const [name, value] of Object.entries(sandbox.env)) args.push("--setenv", name, value);
  args.push("--chdir", cwd, "--", ...argv);
  return args;
}

export type Ran = { code: number; timedOut: boolean; aborted: boolean };

/**
 * Runs `argv` in the sandbox to its end, its stdout and stderr both into `tail`. It is killed
 * after `timeoutMs` or when `signal` aborts; bubblewrap's own process namespace takes every
 * process the command started with it.
 */
export async function runSandboxed(
  sandbox: Sandbox,
  cwd: string,
  argv: string[],
  options: { tail: OutputTail; timeoutMs: number; signal?: AbortSignal },
): Promise<Ran> {
  const child = Bun.spawn([sandbox.bwrap, ...bwrapArgs(sandbox, cwd, argv)], { cwd: "/", env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  let aborted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, options.timeoutMs);
  const onAbort = () => {
    aborted = true;
    child.kill("SIGKILL");
  };
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });
  const drain = async (stream: ReadableStream) => {
    const reader = stream.getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) if (read.value) options.tail.push(read.value);
  };
  try {
    const [code] = await Promise.all([child.exited, drain(child.stdout), drain(child.stderr)]);
    return { code, timedOut, aborted };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

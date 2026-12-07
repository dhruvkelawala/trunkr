import { lstatSync } from "node:fs";
import { within } from "../sandbox-policy.ts";
import { spawnSeatbelt } from "./seatbelt.ts";
import { OutputTail } from "./tail.ts";

const seatbelt = process.platform === "darwin";

export type Sandbox = {
  bwrap: string;
  /** Real paths hidden from the command, from the engine's filesystem policy. */
  denied: string[];
  /** The command's whole environment. */
  env: Record<string, string>;
};

function bwrapArgs(sandbox: Sandbox, cwd: string, argv: string[]): string[] {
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

function spawnSandbox(sandbox: Sandbox, cwd: string, argv: string[]) {
  if (seatbelt) return spawnSeatbelt(sandbox.denied, sandbox.env, cwd, argv);
  const child = Bun.spawn([sandbox.bwrap, ...bwrapArgs(sandbox, cwd, argv)], { cwd: "/", env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { child, kill: () => child.kill("SIGKILL") };
}

/** Runs a command in the platform's read-only, offline sandbox. Timeout and abort stop its processes. */
export async function runSandboxed(
  sandbox: Sandbox,
  cwd: string,
  argv: string[],
  options: { tail: OutputTail; timeoutMs: number; signal?: AbortSignal },
): Promise<Ran> {
  const { child, kill } = spawnSandbox(sandbox, cwd, argv);
  const readers = [child.stdout.getReader(), child.stderr.getReader()];
  let timedOut = false;
  let aborted = false;
  const stop = () => {
    kill();
    if (seatbelt) for (const reader of readers) void reader.cancel().catch(() => {});
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, options.timeoutMs);
  const onAbort = () => {
    aborted = true;
    stop();
  };
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });
  const drain = async (reader: ReturnType<ReadableStream["getReader"]>) => {
    for (let read = await reader.read(); !read.done; read = await reader.read()) if (read.value) options.tail.push(read.value);
  };
  try {
    const [code] = await Promise.all([child.exited, ...readers.map(drain)]);
    return { code, timedOut, aborted };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export async function sandboxProblem(bwrap: string): Promise<string | null> {
  const name = seatbelt ? "Seatbelt (/usr/bin/sandbox-exec)" : `bubblewrap at ${bwrap}`;
  const tail = new OutputTail(600, 3);
  try {
    const ran = await runSandboxed({ bwrap, denied: [], env: {} }, "/", [seatbelt ? "/usr/bin/true" : "/bin/true"], { tail, timeoutMs: 20_000 });
    if (ran.code === 0 && !ran.timedOut) return null;
    return `${name} can't start a sandbox: ${ran.timedOut ? "probe timed out" : tail.text().trim() || `exit ${ran.code}`}`;
  } catch (error) {
    return `${name} can't start a sandbox: ${error instanceof Error ? error.message : String(error)}`;
  }
}

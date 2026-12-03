// The Pi engine: each pass is one fresh Pi session in RPC mode, run under Bun, against the
// endpoint's Responses API (GPT models) or Anthropic Messages (Claude models). Pi has no sandbox
// of its own, so trunkr's extension owns every tool the model can call.
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import type { Change } from "./change.ts";
import type { Engine, PassUsage, Preflight } from "./engine.ts";
import { refusedSubmissions, runPi, type PiLaunchOptions } from "./pi-launch.ts";
import { parseReport, reportSchema } from "./report.ts";

/** The Pi release trunkr is tested with, as ci/install-pi.sh pins it. */
export const pinnedPi = "1.7.0";

export type PiEngineOptions = PiLaunchOptions & {
  model: string;
  /** The verify pass's model; null uses `model`. */
  verifyModel: string | null;
  effort: string;
  verifyEffort: string;
  /** How long preflight waits for each model's answer. Default two minutes. */
  preflightTimeoutMs?: number;
};

const hostNote = (what: string) =>
  [
    "",
    "",
    "## Host note",
    "",
    "Read files with the `read`, `ls`, `grep` and `find` tools, and run read-only commands such as `git diff`, `git show`, `git log`, `git grep` and `rg` with the `bash` tool.",
    `Do not modify any file. When you are done, call \`submit_output\` once with the structured ${what}.`,
  ].join("\n");

const preflightPrompt =
  "This is a connectivity check for a code reviewer. Call submit_output with the review report of an empty change: " +
  'change_model "empty change", no findings, and coverage status "nothing-selected" with every count 0.';

const lastLines = (text: string) => text.trim().split("\n").slice(-3).join(" ").slice(-600);

/** Why the session failed, in Pi's own words where it gave any, or null when it left valid output. */
function failure(ran: Awaited<ReturnType<typeof runPi>>, pass: string): string | null {
  if (ran.aborted) return `pi was stopped in the ${pass} pass`;
  if (ran.stoppedFor) return `pi stopped: the ${pass} pass ran ${ran.stoppedFor}, which a review may not use`;
  if (!ran.ready) {
    if (ran.timedOut) return `pi did not start in the ${pass} pass${ran.stderr.trim() ? `: ${lastLines(ran.stderr)}` : ""}`;
    if (ran.code === 0 || ran.code === null) return `pi did not load trunkr's extension in the ${pass} pass${ran.stderr.trim() ? `: ${lastLines(ran.stderr)}` : ""}`;
    return `pi exited ${ran.code} before it was ready in the ${pass} pass${ran.stderr.trim() ? `: ${lastLines(ran.stderr)}` : ""}`;
  }
  if (ran.output !== null) return null;
  if (ran.gaveUp) return `pi stopped: the ${pass} pass's submissions were refused ${refusedSubmissions} times; the last: ${ran.submitError}`;
  if (ran.modelError) return `pi failed in the ${pass} pass: ${ran.modelError}`;
  if (ran.code !== 0) return `pi exited ${ran.code} in the ${pass} pass${ran.stderr.trim() ? `: ${lastLines(ran.stderr)}` : ""}`;
  return `pi settled without submitting output in the ${pass} pass${ran.submitError ? `; the last submission was refused: ${ran.submitError}` : ""}`;
}

/** Where ci/install-pi.sh puts Pi's cli.js, unless TRUNKR_PI names another. */
export function piPath(env: Record<string, string | undefined>): string {
  const cache = env.XDG_CACHE_HOME || `${env.HOME}/.cache`;
  return env.TRUNKR_PI || `${cache}/trunkr/tools/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`;
}

/** The installed Pi's version, from the package.json two folders above cli.js. */
export async function piVersion(pi: string): Promise<string | null> {
  try {
    const manifest = (await Bun.file(`${dirname(dirname(dirname(pi)))}/package.json`).json()) as { name?: string; version?: string };
    return manifest.name === "@earendil-works/pi-coding-agent" ? (manifest.version ?? null) : null;
  } catch {
    return null;
  }
}

/** Why `bwrap` can't start the sandbox the session's commands run in, or null when it can. */
function bwrapProblem(bwrap: string): Promise<string | null> {
  return new Promise((resolve) => {
    const args = ["--unshare-all", "--die-with-parent", "--new-session", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/true"];
    const child = spawn(bwrap, args, { cwd: "/", env: {}, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stdin.end("");
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => resolve(`bubblewrap at ${bwrap} can't start a sandbox: ${error.message}`));
    child.on("close", (code) => resolve(code === 0 ? null : `bubblewrap at ${bwrap} can't start a sandbox: ${lastLines(stderr) || `exit ${code}`}`));
  });
}

export function piEngine(options: PiEngineOptions): Engine {
  const usage: PassUsage[] = [];
  const verifyModel = options.verifyModel ?? options.model;

  async function pass(
    name: PassUsage["pass"],
    input: { change: Change; prompt: string; schema: object; model: string; effort: string },
    signal: AbortSignal,
  ): Promise<string> {
    const ran = await runPi(options, input, signal);
    if (ran.usage) usage.push({ pass: name, ...ran.usage });
    const problem = failure(ran, name);
    if (problem) throw new Error(problem);
    return ran.output as string;
  }

  /** One session per model with the real report schema, so a wrong URL, key, model or tool handling fails before a review. */
  async function probe(model: string, signal: AbortSignal): Promise<Preflight> {
    const limit = options.preflightTimeoutMs ?? 120_000;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), limit);
    const onAbort = () => timeout.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const ran = await runPi(options, { change: null, prompt: preflightPrompt, schema: reportSchema, model, effort: "low" }, timeout.signal);
      if (ran.aborted && !signal.aborted) return { ok: false, reason: `${options.baseUrl} did not answer within ${limit / 1000} s for ${model}` };
      const problem = failure(ran, "preflight");
      if (problem) return { ok: false, reason: `${model}: ${problem}` };
      parseReport(ran.output as string);
      return { ok: true };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  return {
    name: "pi",
    async preflight(signal) {
      const version = await piVersion(options.pi);
      if (version === null) return { ok: false, reason: `Pi was not found at ${options.pi} (install it with ci/install-pi.sh)` };
      if (version !== pinnedPi) return { ok: false, reason: `${options.pi} is Pi ${version}, and trunkr needs the pinned ${pinnedPi} (install it with ci/install-pi.sh)` };
      const sandbox = await bwrapProblem(options.bwrap);
      if (sandbox) return { ok: false, reason: sandbox };
      for (const model of new Set([options.model, verifyModel])) {
        const result = await probe(model, signal);
        if (!result.ok) return result;
      }
      return { ok: true };
    },
    review: ({ prompt, schema, change }, signal) =>
      pass("review", { change, prompt: prompt + hostNote("report"), schema, model: options.model, effort: options.effort }, signal),
    verify: ({ prompt, schema, change }, signal) =>
      pass("verify", { change, prompt: prompt + hostNote("list of verdicts"), schema, model: verifyModel, effort: options.verifyEffort }, signal),
    usage: () => [...usage],
  };
}

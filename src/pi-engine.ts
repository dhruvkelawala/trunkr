// The Pi engine: each pass is one fresh Pi session in RPC mode, run under Bun, against the
// endpoint's Responses API (GPT models) or Anthropic Messages (Claude models). Pi has no sandbox
// of its own, so trunkr's extension owns every tool the model can call.
import { dirname } from "node:path";
import type { Change } from "./change.ts";
import type { Engine, PassUsage, Preflight } from "./engine.ts";
import { refusedSubmissions, runPi, type PiLaunchOptions } from "./pi-launch.ts";
import { sandboxProblem } from "./pi/sandbox.ts";
import { passWorkspace } from "./sandbox-policy.ts";
import { InvalidOutput, parseReport, reportSchema } from "./report.ts";

/** The Pi release trunkr is tested with, as ci/install-pi.sh pins it. */
export const pinnedPi = "1.7.0";

export type PiEngineOptions = PiLaunchOptions & {
  model: string;
  /** The verify pass's model; null uses `model`. */
  verifyModel: string | null;
  verifyFallbackModel?: string | null;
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

/** Pi prefixes HTTP errors with the status. Match only model errors, never stderr or a refused submission. */
function unavailable(error: string | null): string | null {
  if (!error) return null;
  const status = /^(?:HTTP\s+)?(\d{3})\b/i.exec(error)?.[1];
  if (status === "401" || status === "403") return null;
  const words = error.toLowerCase().replace(/[_-]/g, " ");
  // Some proxies wrap configuration errors in a retryable status.
  if (/\b(?:unauthorized|forbidden|authentication (?:error|failed)|invalid credentials)\b/.test(words)) return null;
  if (/\b(?:invalid|wrong|incorrect|missing|expired|revoked) (?:x )?(?:api )?key\b/.test(words)) return null;
  if (/\b(?:x )?(?:api )?key (?:is )?(?:invalid|wrong|incorrect|missing|expired|revoked)\b/.test(words)) return null;
  if (/\b(?:unknown|invalid|unsupported) model\b|\bmodel\b.{0,150}\b(?:not found|does not exist|not supported)\b|\bnot found error\b/.test(words)) return null;
  if (status === "429" || status === "503") return status;
  if (/\btarget_unavailable\b/i.test(error)) return "target_unavailable";
  const exhausted = /\b(quota|capacity)(?: limit)? (?:is |has been )?(?:exceeded|exhausted|depleted|reached|limit reached|unavailable)\b|\bout of (quota|capacity)\b/.exec(words);
  if (exhausted) return (exhausted[1] ?? exhausted[2])!;
  if (/\b(?:insufficient quota|(?:exceeded|exhausted|no) (?:your )?(?:current )?quota)\b/.test(words)) return "quota";
  if (/\b(?:(?:at|over|insufficient|no) (?:available )?capacity|overloaded)\b/.test(words)) return "capacity";
  return null;
}

export function piEngine(options: PiEngineOptions): Engine {
  const usage: PassUsage[] = [];
  const primary = options.verifyModel ?? options.model;
  let verifyModel = primary;

  async function pass(
    name: PassUsage["pass"],
    input: { change: Change; prompt: string; schema: object; model: string; effort: string },
    signal: AbortSignal,
  ): Promise<string> {
    const launch = name === "walkthrough" || options.runner === "ci" || input.change.snapshot?.pr.value
      ? { ...options, workspace: await passWorkspace(options.runDir, name === "walkthrough") } : options;
    signal.throwIfAborted();
    const ran = await runPi(launch, input, signal);
    if (ran.usage) usage.push({ pass: name, ...ran.usage });
    const problem = failure(ran, name);
    if (problem) throw ran.gaveUp ? new InvalidOutput(problem) : new Error(problem);
    return ran.output as string;
  }

  /** One session per model with the real report schema, so a wrong URL, key, model or tool handling fails before a review. */
  async function probe(model: string, signal: AbortSignal, schema: object): Promise<Preflight & { outage?: string | null }> {
    const limit = options.preflightTimeoutMs ?? 120_000;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), limit);
    const onAbort = () => timeout.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const ran = await runPi(options, { change: null, prompt: preflightPrompt, schema, model, effort: "low" }, timeout.signal);
      if (ran.aborted && !signal.aborted) return { ok: false, reason: `${options.baseUrl} did not answer within ${limit / 1000} s for ${model}` };
      const problem = failure(ran, "preflight");
      // A stopped session says nothing about the model, so it never counts as an outage.
      if (problem) return { ok: false, reason: `${model}: ${problem}`, outage: ran.aborted || signal.aborted ? null : unavailable(ran.modelError) };
      parseReport(ran.output as string);
      return { ok: true };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  return {
    name: "pi",
    async preflight(signal, schema = reportSchema) {
      const version = await piVersion(options.pi);
      if (version === null) return { ok: false, reason: `Pi was not found at ${options.pi} (install it with ci/install-pi.sh)` };
      if (version !== pinnedPi) return { ok: false, reason: `${options.pi} is Pi ${version}, and trunkr needs the pinned ${pinnedPi} (install it with ci/install-pi.sh)` };
      const sandbox = await sandboxProblem(options.bwrap);
      if (sandbox) return { ok: false, reason: sandbox };
      verifyModel = primary;
      const review = await probe(options.model, signal, schema);
      if (!review.ok) return review;
      const verify = primary === options.model ? review : await probe(primary, signal, schema);
      if (verify.ok) return { ok: true, verification: { verify_model: primary } };

      const fallback = options.verifyFallbackModel;
      if (!fallback || fallback === primary || !verify.outage || signal.aborted) return verify;
      // A healthy review model already passed the same strict probe.
      const backup = fallback === options.model ? review : await probe(fallback, signal, schema);
      if (!backup.ok) return backup;
      verifyModel = fallback;
      return { ok: true, verification: { verify_model: fallback, verify_fallback: { primary, status: verify.outage } } };
    },
    review: ({ prompt, schema, change }, signal) =>
      pass("review", { change, prompt: prompt + hostNote("report"), schema, model: options.model, effort: options.effort }, signal),
    walkthrough: ({ prompt, schema, change }, signal) =>
      pass("walkthrough", { change, prompt: prompt + hostNote("walkthrough"), schema, model: verifyModel, effort: options.verifyEffort }, signal),
    verify: ({ prompt, schema, change }, signal) =>
      pass("verify", { change, prompt: prompt + hostNote("list of verdicts"), schema, model: verifyModel, effort: options.verifyEffort }, signal),
    usage: () => [...usage],
  };
}

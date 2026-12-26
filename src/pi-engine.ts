// The Pi engine: each pass is one fresh Pi session in RPC mode, run under Bun, against the
// endpoint's Responses API (GPT models) or Anthropic Messages (Claude models). Pi has no sandbox
// of its own, so trunkr's extension owns every tool the model can call.
import { dirname } from "node:path";
import type { Change } from "./change.ts";
import type { Engine, PassUsage, Preflight, ReviewFallback } from "./engine.ts";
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
  /** Takes over the review pass when `model` is out at preflight or ends without a report. */
  reviewFallbackModel?: string | null;
  /** Null uses `effort`. */
  reviewFallbackEffort?: string | null;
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

/** Pi starts an Anthropic error with the status, and words a Responses one as `<provider> API error (503): …`. */
const httpStatus = (error: string) => /^(?:HTTP\s+|[\w.-]+ API error \()?(\d{3})\b/i.exec(error)?.[1];
const wordsOf = (error: string) => error.toLowerCase().replace(/[_-]/g, " ");

const badKey = (words: string) =>
  /\b(?:invalid|wrong|incorrect|missing|expired|revoked) (?:x )?(?:api )?key\b/.test(words) ||
  /\b(?:x )?(?:api )?key (?:is )?(?:invalid|wrong|incorrect|missing|expired|revoked)\b/.test(words);
const lockedAccount = (words: string) =>
  /\b(?:account|organization|project)\b.{0,60}\b(?:suspended|deactivated|disabled|terminated|banned)\b/.test(words);

/** A wrong key, permission, account or model name, which switching models would hide. */
function misconfigured(error: string): boolean {
  const status = httpStatus(error);
  if (status === "401" || status === "403") return true;
  const words = wordsOf(error);
  // Some proxies wrap configuration errors in a retryable status.
  return /\b(?:unauthorized|forbidden|authentication (?:error|failed)|invalid credentials)\b/.test(words) ||
    badKey(words) || lockedAccount(words) ||
    /\b(?:unknown|invalid|unsupported) model\b|\bmodel\b.{0,150}\b(?:not found|does not exist|not supported)\b|\bnot found error\b/.test(words);
}

/** Match only model errors, never stderr or a refused submission. */
function unavailable(error: string | null): string | null {
  if (!error || misconfigured(error)) return null;
  const status = httpStatus(error);
  const words = wordsOf(error);
  if (status === "429" || status === "503") return status;
  if (/\btarget_unavailable\b/i.test(error)) return "target_unavailable";
  const exhausted = /\b(quota|capacity)(?: limit)? (?:is |has been )?(?:exceeded|exhausted|depleted|reached|limit reached|unavailable)\b|\bout of (quota|capacity)\b/.exec(words);
  if (exhausted) return (exhausted[1] ?? exhausted[2])!;
  if (/\b(?:insufficient quota|(?:exceeded|exhausted|no) (?:your )?(?:current )?quota)\b/.test(words)) return "quota";
  if (/\b(?:(?:at|over|insufficient|no) (?:available )?capacity|overloaded)\b/.test(words)) return "capacity";
  return null;
}

/**
 * Why a review session that left no report may go to the fallback model, or null when it may not. A wrong
 * setting, a forbidden tool, malformed submissions and trunkr's own stop all stay visible failures.
 */
function reviewGap(ran: Awaited<ReturnType<typeof runPi>>): string | null {
  if (ran.output !== null || ran.aborted || ran.stoppedFor || !ran.ready || ran.gaveUp) return null;
  if (!ran.modelError) return ran.code === 0 || ran.code === null ? "no-report" : null;
  const words = wordsOf(ran.modelError);
  // A safety filter can answer with a 403, but an account banned over policy is not a refusal of this review.
  if (httpStatus(ran.modelError) !== "401" && !badKey(words) && !lockedAccount(words) && /\bcyber ?security\b|\bcyber policy\b|\bcontent (?:filter|policy)\b|\bflagged (?:for|as|by)\b|\bsafety (?:filter|policy|system)\b|\busage polic(?:y|ies)\b|\brefused to complete\b|\bfor safety reasons\b/.test(words)) return "refused";
  if (misconfigured(ran.modelError)) return null;
  return unavailable(ran.modelError) ?? "error";
}

export function piEngine(options: PiEngineOptions): Engine {
  const usage: PassUsage[] = [];
  const backup = options.reviewFallbackModel && options.reviewFallbackModel !== options.model ? options.reviewFallbackModel : null;
  // Once set, every later review session in this run uses the fallback, so a run switches at most once.
  let switched: ReviewFallback | null = null;
  /** Models that returned a valid report to a probe. */
  const proven = new Set<string>();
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
    const gap = name === "review" && backup && !switched && !signal.aborted ? reviewGap(ran) : null;
    if (gap) {
      // A backup that can't submit any report says nothing about this change, so find out before it reviews one.
      const ready = proven.has(backup!) ? { ok: true as const } : await probe(backup!, signal, input.schema);
      if (!ready.ok) throw new Error(`${failure(ran, name)}; the fallback also failed: ${ready.reason}`);
      switched = { model: backup!, primary: options.model, status: gap };
      return review(input, signal);
    }
    const problem = failure(ran, name);
    if (problem) throw ran.gaveUp ? new InvalidOutput(problem) : new Error(problem);
    return ran.output as string;
  }

  const review = (input: { change: Change; prompt: string; schema: object }, signal: AbortSignal) =>
    pass("review", {
      change: input.change, prompt: input.prompt, schema: input.schema, model: switched?.model ?? options.model,
      effort: switched ? options.reviewFallbackEffort || options.effort : options.effort,
    }, signal);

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
      proven.add(model);
      return { ok: true };
    } catch (error) {
      if (!(error instanceof InvalidOutput)) throw error;
      return { ok: false, reason: `${model}: ${error.message}` };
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
      switched = null;
      proven.clear();
      const probed = new Map<string, ReturnType<typeof probe>>();
      const check = (model: string) => {
        const known = probed.get(model) ?? probe(model, signal, schema);
        probed.set(model, known);
        return known;
      };
      let outage: ReviewFallback | null = null;
      const first = await check(options.model);
      if (!first.ok) {
        if (!backup || !first.outage || signal.aborted) return first;
        const second = await check(backup);
        if (!second.ok) return { ok: false, reason: `${first.reason}; the fallback also failed: ${second.reason}` };
        outage = { model: backup, primary: options.model, status: first.outage };
      }
      const verify = await check(primary);
      if (verify.ok) {
        switched = outage;
        return { ok: true, verification: { verify_model: primary } };
      }

      const fallback = options.verifyFallbackModel;
      if (!fallback || fallback === primary || !verify.outage || signal.aborted) return verify;
      const spare = await check(fallback);
      if (!spare.ok) return spare;
      verifyModel = fallback;
      switched = outage;
      return { ok: true, verification: { verify_model: fallback, verify_fallback: { primary, status: verify.outage } } };
    },
    review: ({ prompt, schema, change }, signal) =>
      review({ change, prompt: prompt + hostNote("report"), schema }, signal),
    walkthrough: ({ prompt, schema, change }, signal) =>
      pass("walkthrough", { change, prompt: prompt + hostNote("walkthrough"), schema, model: verifyModel, effort: options.verifyEffort }, signal),
    verify: ({ prompt, schema, change }, signal) =>
      pass("verify", { change, prompt: prompt + hostNote("list of verdicts"), schema, model: verifyModel, effort: options.verifyEffort }, signal),
    compare: ({ prompt, schema, change }, signal) =>
      pass("same-problem", { change, prompt: prompt + hostNote("list of verdicts"), schema, model: verifyModel, effort: options.verifyEffort }, signal),
    reviewFallback: () => switched,
    usage: () => [...usage],
  };
}

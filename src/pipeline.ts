import { StopReview, type Change, type ChangeSource } from "./change.ts";
import type { Engine, PassTiming, Verification } from "./engine.ts";
import { format, type Outcome } from "./format.ts";
import { loadPolicy } from "./policy.ts";
import { renderPrompt, renderRecheckPrompt, renderSamePrompt, renderVerifyPrompt, renderWalkthroughPrompt } from "./prompt.ts";
import { redact } from "./redact.ts";
import { actOn, advance, nearbyPairs, recheckFixed, score, trustedState, withoutTriage, type FindingsState, type StateFinding } from "./findings.ts";
import { applyVerdicts, confirmedIndexes, InvalidOutput, parseReport, parseVerdicts, parseWalkthrough, passSchemas, walkthroughSchema, type Walkthrough, type Finding, type Verdict } from "./report.ts";
import { assessRebase, carriedReview, type Interaction } from "./rebase-review.ts";
import { resolveRules, type Rules } from "./rules.ts";
import { select, type Selection } from "./select.ts";
import type { Sink } from "./terminal-sink.ts";

export interface Clock {
  now(): number;
  /** Resolves after `ms`, or never once `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    }),
};

export type PipelineConfig = {
  /** How long the whole run may take before it fails soft. */
  deadlineMs: number;
  /** Values that must never appear in a warning or a failed record. */
  secrets: readonly string[];
  model: string | null;
  frequencyChecks?: boolean;
  /** A push attempt needs the typed failure before it is reduced to a redacted warning. */
  onFailure?(cause: "deadline" | "invalid-output" | "infra", preflightPassed: boolean): void;
};

export type RunResult = {
  exitCode: 0;
  status: Outcome["status"];
  warning: string | null;
  findings: number;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class DeadlineReached extends Error {
  constructor(ms: number) {
    super(`the review passed its ${Math.round(ms / 60_000)}-minute deadline`);
  }
}

/** The earlier run's state, from the sink's records that trunkr itself wrote; null when the sink keeps none. */
async function readEarlier(sink: Sink, signal: AbortSignal): Promise<FindingsState | null> {
  if (!sink.earlier) return null;
  const { self, records } = await sink.earlier(signal);
  return trustedState(records, self);
}

type Stage = PassTiming["pass"] | "recheck";

/**
 * Records what the next rebase needs to know. A review that left selected files unread can't be reused, so it is
 * marked partial and leaves out the config digest. That keeps its state smaller than a complete review's, so the
 * mark never pushes a summary over GitHub's limit.
 */
function recordRebase({ state, coverage, selection }: Outcome, { config_digest, ...metadata }: Partial<FindingsState>) {
  const partial = !!coverage && !!selection &&
    (coverage.status === "incomplete" || coverage.reviewed_files < selection.selected.length);
  if (state) Object.assign(state, metadata, partial ? { partial } : config_digest && { config_digest });
}

/** A finding as its reviewer wrote it, without what trunkr added. No decision about it may reach a model. */
const reported = ({ key: _key, status: _status, fixed_in: _fixedIn, tier: _tier, answer: _answer, frequency: _frequency, ...finding }: Finding & Partial<StateFinding>): Finding =>
  finding;

async function review(
  change: Change,
  selection: Selection,
  rules: Rules,
  earlier: FindingsState | null,
  engine: Engine,
  config: PipelineConfig,
  schemas: ReturnType<typeof passSchemas>,
  signal: AbortSignal,
  { clock, deadline, walkthrough, triageState, raisedOn }:
    { clock: Clock; deadline: number; walkthrough: boolean; triageState: boolean; raisedOn?: Sink["raisedOn"] },
  timed: <T>(stage: Stage, work: () => Promise<T>) => Promise<T>,
  interaction?: Interaction,
): Promise<Outcome> {
  const prompt = interaction?.prompt ?? await renderPrompt(change, selection, rules, config.frequencyChecks);
  const verify = async (stage: "verify" | "recheck", items: Finding[]) => {
    const findings = items.map(reported);
    const prompt = stage === "verify"
      ? await renderVerifyPrompt(change, rules, findings, config.frequencyChecks)
      : await renderRecheckPrompt(change, rules, findings.map((finding, index) => {
          const raised = raisedOn?.((items[index] as StateFinding).key);
          return raised ? { ...finding, raised_on: raised } : finding;
        }), config.frequencyChecks);
    return parseVerdicts(findings, await timed(stage, () => engine.verify({ prompt, findings, schema: schemas.verify, change }, signal)));
  };
  // Coverage is self-reported. Retry only the review, using the selector's count
  // and the original deadline, before any candidates reach verify or state.
  const reviewOnce = () => timed("review", () => engine.review({ prompt, schema: schemas.review, change }, signal)).then(parseReport);
  const reviewing = reviewOnce().then(async (report) => {
    if (interaction) {
      const paths = new Set(selection.selected.map(item => item.path));
      if (report.findings.some(item => !paths.has(item.path))) throw new InvalidOutput("interaction outside the PR diff");
      // Without docs, the recheck set is exactly the shared and import-linked PR paths.
      if (!interaction.scope.triggers.includes("docs")) {
        report.findings = report.findings.filter(item => interaction.recheck.has(item.path));
      }
    }
    if (!selection.selected.length || report.coverage.reviewed_files > 0) return report;
    if (!interaction && report.coverage.reviewed_files === 0) {
      signal.throwIfAborted();
      if (clock.now() >= deadline) throw new DeadlineReached(config.deadlineMs);
      const retry = await reviewOnce();
      if (retry.coverage.reviewed_files > 0) return retry;
    }
    throw new InvalidOutput("the review read zero files despite a nonempty selection");
  });
  // A walkthrough may use only the time the findings already need. Never join its
  // promise, even if a runner ignores cancellation. The run signal stops both.
  let narrative: Walkthrough | null = null;
  if (walkthrough && !signal.aborted) {
    const limit = Math.min(5 * 60_000, Math.floor((deadline - clock.now()) / 2));
    if (limit > 0) {
      const stop = new AbortController();
      const optional = AbortSignal.any([signal, stop.signal]);
      void timed("walkthrough", async () => {
        void clock.sleep(limit, optional).then(() => stop.abort(), () => stop.abort());
        const prompt = renderWalkthroughPrompt(change, selection, rules);
        const text = await engine.walkthrough({ prompt, schema: walkthroughSchema, change }, optional);
        if (!optional.aborted) narrative = parseWalkthrough(text);
      }).catch(() => {}).finally(() => stop.abort());
    }
  }
  // Validate an interaction before starting any other passes. If it fails, the full
  // review can recheck the original state without a competing scoped session.
  if (interaction) await reviewing;
  // Only the original summary tells us which findings were open. Merge into
  // untriaged history below so the sink can apply today's commands afresh.
  const history = interaction?.previous ?? earlier;
  const recheckable = history && history.head !== change.head
    ? history.findings.filter(({ path, status, tier, answer }) =>
        status === "open" && (tier === "fix" || answer === undefined) && (!interaction || interaction.recheck.has(path)))
    : [];
  const [report, rechecked] = await Promise.all([
    reviewing,
    recheckable.length ? verify("recheck", recheckable.map(withoutTriage)) : Promise.resolve([]),
  ]);
  const fixedKeys = new Set(recheckable.filter((_, index) => recheckFixed(rechecked[index] as Verdict)).map(({ key }) => key));
  // An interaction keeps every earlier finding's key to itself, so it has no pairs to settle.
  const pairs = interaction ? [] : nearbyPairs(earlier, report.findings, fixedKeys, triageState);
  const compare = async () => {
    const findings = pairs.map(pair => reported(pair.finding));
    const prompt = await renderSamePrompt(change,
      pairs.map((pair, index) => ({ new: findings[index]!, earlier: reported(withoutTriage(pair.earlier as StateFinding)) })), config.frequencyChecks);
    const input = { prompt, findings, schema: schemas.verify, change };
    const confirmed = confirmedIndexes(await timed("same-problem", () => engine.compare?.(input, signal) ?? engine.verify(input, signal)));
    return pairs.filter((_, index) => confirmed.has(index));
  };
  const [checked, same] = await Promise.all([
    report.findings.length ? verify("verify", report.findings) : [],
    pairs.length ? compare() : [],
  ]);
  const { kept, dropped } = applyVerdicts(report.findings, checked, config.frequencyChecks);
  const { open, fixed, since, state } = advance(earlier, kept, fixedKeys, { head: change.head, base: change.base }, triageState, !!interaction, same);
  if (interaction) {
    state.review = "interaction";
    state.carried_from = interaction.previous.head;
    state.scope = interaction.scope;
  }
  return {
    status: "complete",
    reason: null,
    head: change.head,
    base: change.base,
    engine: engine.name,
    model: config.model,
    findings: open,
    fix_count: open.filter(actOn).length,
    fixed,
    since,
    score: score(open, report.coverage),
    state,
    ...(interaction && { recheck_ran: recheckable.length > 0 }),
    verify_ran: report.findings.length > 0,
    dropped: dropped.length,
    coverage: report.coverage,
    selection: {
      selected: selection.selected.map(({ path, status, from }) => ({ path, status, ...(from === undefined ? {} : { from }) })),
      leftOut: selection.leftOut,
    },
    snapshot: change.snapshot ?? null,
    ...(walkthrough ? { walkthrough: narrative } : {}),
    usage: engine.usage?.() ?? [],
    timings: [],
  };
}

/**
 * Preflight, snapshot, policy, select, rules, prompt, review, verify, format, sink. Every failure
 * becomes a redacted warning, a best-effort failed record in the sink, and exit code 0.
 */
async function run(source: ChangeSource, config: PipelineConfig, engine: Engine, sink: Sink, clock: Clock): Promise<RunResult> {
  const work = new AbortController();
  const schemas = passSchemas(config.frequencyChecks ?? false);
  let change: Change | null = null;
  let earlier: FindingsState | null = null;
  let preflightPassed = false;
  let verification: Verification | undefined;
  const timings: PassTiming[] = [];
  // Passes still running; when the run stops, each is timed up to the stop.
  const inFlight = new Set<{ pass: PassTiming["pass"]; started: number }>();
  let verifyRan = false;
  const timed = async <T>(stage: Stage, call: () => Promise<T>): Promise<T> => {
    // Rechecks use the same engine pass, but only new candidates count for the Verify row.
    if (stage === "verify") verifyRan = true;
    const pass = stage === "recheck" ? "verify" : stage;
    const entry = { pass, started: clock.now() };
    inFlight.add(entry);
    try {
      return await call();
    } finally {
      if (inFlight.delete(entry)) timings.push({ pass, ms: clock.now() - entry.started });
    }
  };
  const deadlineAt = clock.now() + config.deadlineMs;
  const checkEngine = async () => {
    const preflight = await engine.preflight(work.signal, schemas.review);
    if (!preflight.ok) throw new Error(`engine preflight refused: ${preflight.reason}`);
    preflightPassed = true;
    verification = preflight.verification;
  };
  const body = async (): Promise<Outcome> => {
    if (sink.localState) earlier = await sink.localState();
    // Only an opted-in PR can skip the engine, including its preflight.
    if (sink.prReview?.mode !== "scoped") await checkEngine();
    earlier ??= await readEarlier(sink, work.signal);
    change = await source.resolve(work.signal);
    const policy = await loadPolicy(change);
    const selection = await select(change, policy);
    const rules = await resolveRules(policy, selection);
    const triageState = !!sink.triageState;
    const decision = sink.prReview && await assessRebase(change, sink.prReview, {
      policy, selection, triageState, engine: engine.name, model: config.model, frequencyChecks: !!config.frequencyChecks,
    }, work.signal);
    if (decision?.carried) return carriedReview(decision.carried, engine.name, config.model);
    if (!preflightPassed) await checkEngine();
    if (decision?.interaction) {
      try {
        const outcome = await review(change, decision.interaction.selection, rules, earlier, engine, config, schemas, work.signal,
          { clock, deadline: deadlineAt, walkthrough: false, triageState }, timed, decision.interaction);
        const { rebase_triggers: _, ...metadata } = decision.metadata;
        recordRebase(outcome, metadata);
        return outcome;
      } catch {
        work.signal.throwIfAborted();
        if (clock.now() >= deadlineAt) throw new DeadlineReached(config.deadlineMs);
        // Fall through to an ordinary review with the same preflight and remaining budget.
        decision.metadata.rebase_fallback = "interaction-failed";
      }
    }
    const walkthrough = !!(sink.walkthrough || change.snapshot?.pr.value);
    const outcome = await review(change, selection, rules, earlier, engine, config, schemas, work.signal,
      { clock, deadline: deadlineAt, walkthrough, triageState, raisedOn: sink.raisedOn }, timed);
    if (decision) recordRebase(outcome, decision.metadata);
    return outcome;
  };
  const deadline = clock.sleep(config.deadlineMs, work.signal).then(() => {
    throw new DeadlineReached(config.deadlineMs);
  });

  const running = body();
  running.catch(() => {});

  let outcome: Outcome;
  let warning: string | null = null;
  const warn = (message: string) => {
    const clean = redact(message, config.secrets);
    warning = warning ? `${warning}; ${clean}` : clean;
  };
  try {
    outcome = await Promise.race([running, deadline]);
  } catch (error) {
    config.onFailure?.(error instanceof DeadlineReached ? "deadline" : error instanceof InvalidOutput ? "invalid-output" : "infra", preflightPassed);
    const stopped = error instanceof StopReview;
    const message = messageOf(error);
    const head = (change as Change | null)?.head ?? null;
    warning = redact(stopped ? message : `review failed${head ? ` at ${head.slice(0, 12)}` : ""}: ${message}`, config.secrets);
    outcome = {
      status: stopped ? "stopped" : "failed",
      reason: warning,
      head,
      base: (change as Change | null)?.base ?? null,
      engine: engine.name,
      model: config.model,
      findings: [],
      fix_count: null,
      fixed: [],
      since: null,
      score: null,
      state: earlier as FindingsState | null,
      verify_ran: verifyRan,
      dropped: 0,
      coverage: null,
      selection: null,
      snapshot: (change as Change | null)?.snapshot ?? null,
      usage: engine.usage?.() ?? [],
      timings: [],
    };
  } finally {
    work.abort();
  }
  if (verification) {
    Object.assign(outcome, verification);
    if (outcome.status === "complete" && outcome.state) outcome.state.verify_model = verification.verify_model;
  }
  const switched = engine.reviewFallback?.();
  if (switched) {
    Object.assign(outcome, { model: switched.model, review_fallback: switched });
    // A later rebase can carry this review without running a model, and must still say who reviewed.
    if (outcome.status === "complete" && outcome.state) outcome.state.review_fallback = switched;
  }
  const stoppedAt = clock.now();
  outcome.timings = [...timings, ...[...inFlight].map(({ pass, started }) => ({ pass, ms: stoppedAt - started }))];
  inFlight.clear();
  // PR replay needs its frozen git store until the sink has anchored inline comments.
  try {
    await sink.deliver(format(outcome), change);
  } catch (error) {
    warn(`could not write the review: ${messageOf(error)}`);
  }
  try {
    await source.dispose();
  } catch (error) {
    warn(`could not remove the private snapshot: ${messageOf(error)}`);
  }
  return { exitCode: 0, status: outcome.status, warning, findings: outcome.findings.length };
}

export const Pipeline = { run };

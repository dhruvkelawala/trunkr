import { writeFile } from "node:fs/promises";
import type { Change } from "./change.ts";
import { refusingEngine, type Engine } from "./engine.ts";
import type { FindingsState, StateFinding } from "./findings.ts";
import { modelNotices } from "./format.ts";
import { retryGitHub } from "./forge.ts";
import { git } from "./git.ts";
import { Pipeline, systemClock, type Clock, type PipelineConfig } from "./pipeline.ts";
import { tokenUsage } from "./pr-output.ts";
import type { PushForge } from "./push-forge.ts";
import { span } from "./push-output.ts";
import { chunkEnds, pushRange, type Cursor, type PushDecision, type PushOptions } from "./push-range.ts";
import { attemptOutcome, pushMarker, type Attempt, type Checkpoint, type PushFinding, type PushState } from "./push-record.ts";
import { pushWrites } from "./push-writes.ts";
import { redact } from "./redact.ts";
import type { Sink } from "./terminal-sink.ts";

export type PushRun = PushOptions & {
  forge: PushForge;
  /** GITHUB_RUN_ATTEMPT, since a workflow rerun retains its GITHUB_RUN_ID. */
  runAttempt: number;
  /** One engine per chunk so usage and preflight belong to that attempt. */
  engine: () => Engine | Promise<Engine>;
  config: Pick<PipelineConfig, "secrets" | "model" | "frequencyChecks">;
  clock?: Clock;
};

type Write = ReturnType<typeof pushWrites>;
type Chunk = Extract<PushDecision, { kind: "review" | "skip" | "deferred" }>;

/** Use the same ordered first-parent descendants as the splitter. Never infer a SHA from timestamps. */
async function attribute(change: Change, previous: PushState, findings: StateFinding[], signal: AbortSignal) {
  const { base, head } = change;
  const options = { cwd: change.git.GIT_DIR, env: { ...change.git, GIT_LITERAL_PATHSPECS: "1", GIT_NO_LAZY_FETCH: "1" }, signal };
  const prior = new Map(previous.findings.map(item => [item.key, item]));
  const order = (await chunkEnds(base, head, options)).reverse();
  // With a second-parent cursor, plain --first-parent follows the wrong side of the first merge.
  // Give blame the reviewed chain explicitly, ending at the cursor in the private, disposable store.
  const revisions = change.git.GIT_DIR + "/blame-revisions";
  const parents = order.map((sha, index) => sha + " " + (order[index + 1] ?? base));
  await writeFile(revisions, [...parents, base, ""].join("\n"));
  const cache = new Map<string, string | null>();
  const open: PushFinding[] = [];
  for (const item of findings) {
    if (item.status !== "open") continue;
    const earlier = prior.get(item.key);
    if (earlier) {
      open.push({ ...item, introduced: earlier.introduced, ...(earlier.range ? { range: earlier.range } : {}) });
      continue;
    }
    const { path, start_line: start, end_line: end } = item;
    let introduced: string | null = null;
    if (path && start && start > 0 && !path.includes("\0")) {
      const lines = `${start},${end && end >= start ? end : start}`;
      const key = lines + ":" + path;
      if (!cache.has(key)) {
        // Deleted paths and spans beyond EOF have no attributable lines at the reviewed head.
        const blame = await git(["blame", "-S", revisions, "--porcelain", "--no-textconv", "-L", lines, head, "--", path], {
          ...options, allowExit: [128],
        });
        const touched = new Set([...blame.matchAll(/^([0-9a-f]{40}) \d+ \d+/gm)].map(m => m[1]));
        cache.set(key, order.find(sha => touched.has(sha)) ?? null);
      }
      introduced = cache.get(key) ?? null;
    }
    open.push({ ...item, introduced, ...(!introduced ? { range: { base, head } } : {}) });
  }
  return { ...previous, findings: open };
}

function atCursor(cursor: Cursor, state: PushState): Checkpoint {
  const { checkpoint, enrollment, cursor: head } = cursor;
  return checkpoint ?? { kind: "checkpoint", outcome: "complete", base: head, head, enrollment, policy: head, plan: null, state };
}

function completed(chunk: Chunk, state: PushState): Checkpoint {
  const { cursor: base, head, plan, enrollment } = chunk;
  return {
    kind: "checkpoint", outcome: chunk.kind === "skip" ? "skipped" : "complete", base, head, enrollment,
    policy: plan.policy, plan: head === plan.end ? null : plan, state,
  };
}

/** Pipeline boundary for a single started chunk. The checkpoint is the only commit point. */
export function pushSink(chunk: Extract<Chunk, { kind: "review" }>, state: PushState, freshLoss: boolean,
  write: Write, attempt: Attempt, id: string, signal: AbortSignal) {
  let failure: Attempt["outcome"] = "failed:infra";
  let durable = false;
  let usage = "";
  const previous: FindingsState = {
    version: 1, base: chunk.checkpoint?.base ?? chunk.cursor, head: chunk.cursor,
    findings: state.findings.map(({ introduced: _sha, range: _range, ...finding }) => finding),
  };
  const finish = (outcome: Attempt["outcome"]) => write.attempt({ ...attempt, outcome }, id);
  const sink: Sink = {
    walkthrough: true,
    async localState() { return previous; },
    raisedOn(key) {
      const item = state.findings.find(finding => finding.key === key);
      return item?.introduced ?? (item?.range && `${item.range.base}..${item.range.head}`);
    },
    async deliver({ outcome }, change) {
      usage = [
        modelNotices(outcome),
        outcome.usage.length ? `Tokens for ${span(attempt)}\n\n${tokenUsage(outcome, previous, attempt.head)}` : "",
      ].filter(Boolean).join("\n\n");
      if (outcome.status !== "complete" || !change || !outcome.state) {
        await finish(failure);
        const notice = [`> [!CAUTION]\n> Review ${span(attempt)} · ${failure}`, modelNotices(outcome)].filter(Boolean).join("\n\n");
        await write.publish(atCursor(chunk, state), state, freshLoss, undefined, notice, chunk.tip);
        return;
      }
      try {
        const next = await attribute(change, state, outcome.state.findings, signal);
        const record = completed(chunk, next);
        if (outcome.verify_model) record.verify_model = outcome.verify_model;
        if (outcome.verify_fallback) {
          record.verify_fallback = outcome.verify_fallback;
          record.verify_ran = outcome.verify_ran;
        }
        if (outcome.review_fallback) record.review_fallback = outcome.review_fallback;
        const saved = await write.checkpoint(record, next);
        durable = true;
        await finish("succeeded");
        await write.publish(saved, next, freshLoss, { outcome, change, previous });
      } catch (error) {
        if (!durable) await finish("failed:infra").catch(() => {});
        throw error;
      }
    },
  };
  return {
    sink, get durable() { return durable; }, get usage() { return usage; },
    onFailure(cause: "deadline" | "invalid-output" | "infra", passed: boolean) {
      failure = attemptOutcome(cause, passed);
    },
  };
}

/** Drive one serialized push or dispatch, retaining the tip that PushRange fetched at start. */
export async function runPush(options: PushRun, signal: AbortSignal = new AbortController().signal) {
  const { runId, runAttempt } = options;
  const input = { ...options, runId: runAttempt === 1 ? runId : `${runId}.${runAttempt}` };
  const range = pushRange(input);
  const write = pushWrites(input, signal);
  const usage: string[] = [];
  const result = (status: PushDecision["kind"] | "failed", warning: string | null = null) => ({ status, warning, usage, exitCode: 0 as const });
  let chunk: Attempt["chunk"] = "first-chunk";
  let advanced: string | undefined;
  if (!/^[1-9]\d*$/.test(runId) || !Number.isSafeInteger(runAttempt) || runAttempt < 1) return result("failed", "invalid push execution ID");
  let freshLoss = false;
  let repairedIssue = false;
  try {
    for (;;) {
      const step = await retryGitHub(() => range.next(signal), signal);
      if (step.kind === "not-enrolled" || step.kind === "already-enrolled") return result(step.kind);
      const { tip } = step;
      if (step.kind === "baseline-lost") {
        const summary = `> [!CAUTION]\n> trunkr baseline lost at ${tip}. Re-enrol to resume reviews.`;
        await write.check({ sha: tip, externalId: "trunkr:v1:status:" + tip + ":" + input.runId, output: { title: "trunkr · baseline lost", summary } });
        await write.issue(tip, summary);
        return result(step.kind);
      }
      if (step.kind === "baseline") {
        const { findings = [], gaps = [] } = step.state ?? {};
        const state = { findings, gaps: step.gap ? [...gaps, step.gap] : gaps };
        const saved = await write.checkpoint({
          kind: "checkpoint", outcome: "baseline", base: step.gap?.base ?? tip, head: tip, enrollment: tip,
          policy: tip, plan: null, state,
        }, state, true);
        await write.publish(saved, state, false);
        return result(step.kind);
      }
      if (advanced && step.cursor !== advanced) throw Error("new push checkpoint is not visible");
      for (const { id, ...prior } of step.supersede) await write.attempt({ ...prior, outcome: "superseded" }, id);
      if (step.repairState && step.checkpoint) {
        const issue = await retryGitHub(() => input.forge.mirror(signal), signal);
        if (issue && issue.editor !== null && issue.editor !== input.forge.botId) {
          // Restore the trusted marker before judging the independently stamped comments.
          if (repairedIssue) throw Error("GitHub has not confirmed the issue repair");
          await write.issue(step.cursor, pushMarker(step.checkpoint));
          repairedIssue = true;
          continue;
        }
      }
      if (!step.state) freshLoss = true;
      const state = step.state ?? { findings: [], gaps: [], findings_lost: { at: step.cursor, on: new Date(input.now()).toISOString() } };
      if (!step.checkpoint || step.repairState || (step.kind === "current" && step.recover)) {
        step.checkpoint = await write.checkpoint({ ...atCursor(step, state), state }, state, true);
      }
      if (!advanced) await write.reconcile(step.checkpoint, state);
      if (step.kind === "current") {
        if (!advanced || step.repairState) await write.publish(atCursor(step, state), state, freshLoss);
        return result(step.kind);
      }
      if (step.kind === "skip") {
        const next = { ...state, gaps: [...state.gaps, step.gap] };
        const saved = await write.checkpoint(completed(step, next), next);
        await write.publish(saved, next, freshLoss);
      } else {
        const attempt: Attempt = {
          kind: "attempt", base: step.cursor, head: step.head, runId: input.runId, chunk, outcome: "in_progress",
        };
        const id = await write.attempt(attempt);
        if (step.kind === "deferred" || input.deadline - input.now() < input.budgetMs) {
          const notice = `pending ${span({ base: step.cursor, head: tip })}`;
          await write.attempt({ ...attempt, outcome: "deferred" }, id, notice);
          await write.publish(atCursor(step, state), state, freshLoss, undefined, notice, tip);
          return result("deferred");
        }
        let engine: Engine;
        try {
          engine = await input.engine();
        } catch (error) {
          engine = refusingEngine(error instanceof Error ? error.message : String(error));
        }
        const delivery = pushSink(step, state, freshLoss, write, attempt, id, signal);
        const run = await Pipeline.run(step.source, {
          ...input.config, deadlineMs: input.budgetMs, onFailure: delivery.onFailure,
        }, engine, delivery.sink, input.clock ?? systemClock);
        if (delivery.usage) usage.push(delivery.usage);
        if (run.warning || !delivery.durable) return result("failed", run.warning);
        chunk = "later-chunk";
      }
      advanced = step.head;
    }
  } catch (error) {
    return result("failed", redact(error instanceof Error ? error.message : String(error), input.config.secrets));
  }
}

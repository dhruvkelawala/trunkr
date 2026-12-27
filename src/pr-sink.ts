import { StopReview, type Change } from "./change.ts";
import { actOn, parseState, renderState, withoutCompactHistory, withoutTriage, type FindingsState, type StateFinding } from "./findings.ts";
import { modelNotices, type Formatted, type Outcome } from "./format.ts";
import { retryGitHub } from "./forge.ts";
import { markers } from "./markers.ts";
import { GitHubWriteError, type InlineComment, type PrComment, type PrForge, type PrThread } from "./pr-forge.ts";
import { inlineBody, inlineComments, interruptedReview, previewWithInline, prSummary, reviewLayout, summaryMarker } from "./pr-output.ts";
import { triageReview, withBucket } from "./pr-triage.ts";
import { currentPull, type PrTarget } from "./pull-request.ts";
import { redact } from "./redact.ts";
import type { Sink } from "./terminal-sink.ts";

type History = {
  self: number;
  threads: Map<string, PrThread>;
  state: FindingsState | null;
  stored: FindingsState | null;
  baseline: FindingsState | null;
};

export type DryRunResult =
  | { status: "skipped" | "stopped" | "failed" }
  | { status: "complete"; reviewed_files: number; fixes: number; notes: number; inline_comments: number };

type Options = {
  target: PrTarget;
  source: { readonly reviewed: Change | null };
  forge: PrForge;
  secrets: readonly string[];
  appendSummary: (text: string) => Promise<void>;
  reviewDrafts?: boolean;
  rebaseReview?: "full" | "scoped";
  trunkrVersion?: string;
  reviewSettings?: object;
  dryRun?: boolean;
  triageState?: boolean;
  resolveThreads?: boolean;
};

/** Reads trusted history and publishes one head-pinned summary and, if needed, one advisory review. */
export function prSink({
  target, source, forge, secrets, appendSummary, dryRun = false, triageState = false, resolveThreads = false, reviewDrafts = false,
  rebaseReview = "full", trunkrVersion = "", reviewSettings = {},
}: Options): Sink & { readonly dryRunResult: DryRunResult } {
  // Pipeline.run keeps the model outcome even if delivery throws. Only a written preview can succeed.
  let dryRunResult: DryRunResult = { status: "failed" };
  let previous: History | undefined;
  const scoped = rebaseReview === "scoped";

  const current = (signal: AbortSignal) => currentPull(forge, target, reviewDrafts, signal);

  async function save(body: string, signal: AbortSignal) {
    await retryGitHub(async () => {
      const self = await forge.identity(signal);
      const found = await ownSummary(forge, self, signal);
      if (found?.body === body) return;
      await current(signal);
      await forge.writeSummary(found?.id ?? null, body, signal);
    }, signal);
  }

  async function publish(outcome: Outcome, body: string, inline: Map<string, InlineComment>, history: History, base: string, notices: string[], signal: AbortSignal) {
    let placementRejected = false;
    if (inline.size) {
      await retryGitHub(async () => {
        const threads = ownThreads(await forge.threads(signal), history.self);
        const pending = [...inline].filter(([key]) => !threads.has(key)).map(([, comment]) => comment);
        if (!pending.length) return;
        await current(signal);
        try {
          await forge.createReview(target.head, pending, signal);
        } catch (error) {
          if (!(error instanceof GitHubWriteError) || error.status !== 422) throw error;
          placementRejected = true;
        }
      }, signal);
    }
    if (outcome.status === "complete" && outcome.state?.review !== "interaction") {
      for (const finding of outcome.state?.findings ?? []) {
        const thread = history.threads.get(finding.key);
        const root = thread?.root;
        if (!thread || !root) continue;
        const original = parseState(root.body);
        const prior = original?.findings[0];
        if (prior?.status !== finding.status || prior.fixed_in !== finding.fixed_in || prior.bucket !== finding.bucket ||
            (finding.status === "open"
              ? prior.severity !== finding.severity || actOn(prior) !== actOn(finding)
              : triageState && JSON.stringify(prior) !== JSON.stringify(finding))) {
          const patched = inlineBody(finding, target.head, base, original);
          await retryGitHub(async () => {
            await current(signal);
            await forge.editFinding(root.id, patched, signal);
          }, signal);
        }
        if (resolveThreads && finding.status === "fixed" && finding.fixed_in === target.head && !thread.resolved && !thread.replies) {
          await retryGitHub(async () => {
            await current(signal);
            await forge.resolveThread(thread.id, target.head, signal);
          }, signal);
        }
      }
    }
    const summary = placementRejected
      ? prSummary(outcome, { target, base, change: source.reviewed, previous: history.state, inlineKeys: new Set(history.threads.keys()), placementRejected: true, notices, triageState, scoped })
      : body;
    await save(summary, signal);
    return summary;
  }

  async function failed(outcome: Outcome, error: unknown, commandsRead: boolean, signal: AbortSignal) {
    const reason = redact(`could not publish the review: ${error instanceof Error ? error.message : String(error)}`, secrets);
    const pr = await retryGitHub(() => current(signal), signal);
    const earlier = previous?.stored ?? (await ownSummary(forge, await forge.identity(signal), signal).then((comment) => comment && parseState(comment.body))) ?? null;
    // A failed read can only report the prior snapshot, stamped with its original head.
    // Once comments were read, don't revive a deleted command on a subsequent write failure.
    const state = earlier && { ...earlier, findings: earlier.findings.map(item => {
      if (!triageState) return withoutTriage(item);
      return withBucket(commandsRead ? withoutTriage(item) : item);
    }) };
    const body = prSummary({ ...outcome, status: "failed", reason, score: null, fixed: [], findings: [], state }, {
      target, base: source.reviewed?.base ?? pr.baseRefOid, previous: earlier, change: source.reviewed, inlineKeys: new Set(), scoped,
    });
    if (!dryRun) await save(body, signal);
    await appendSummary(body);
  }

  function stopped(reason: string, outcome: Outcome) {
    dryRunResult = { status: "stopped" };
    return appendSummary([interruptedReview("stopped", redact(reason, secrets)), modelNotices(outcome)].filter(Boolean).join("\n\n") + "\n");
  }

  return {
    get dryRunResult() { return dryRunResult; },
    prReview: {
      mode: scoped && forge.appIdentity !== true ? "no-app" : rebaseReview,
      version: trunkrVersion, settings: reviewSettings,
      get baseline() { return previous?.baseline ?? (previous?.stored ? "incomplete-baseline" : "no-baseline"); },
      ...(forge.gitRemote && { remote: forge.gitRemote }),
    },
    walkthrough: true,
    triageState,
    async earlier(signal) {
      await retryGitHub(() => current(signal), signal);
      previous = await retryGitHub(() => readHistory(forge, target, signal, scoped), signal);
      const { self, state } = previous;
      return { self, records: state ? [{ body: renderState(state), author: self, editor: null }] : [] };
    },
    async deliver({ outcome }: Formatted) {
      if (outcome.status === "stopped") return stopped(outcome.reason ?? "the pull request is no longer eligible", outcome);
      const signal = AbortSignal.timeout(75_000);
      let stepSummary: string;
      let inlineCount = 0;
      let commandsRead = false;
      try {
        const pr = await retryGitHub(() => current(signal), signal);
        const base = source.reviewed?.base ?? pr.baseRefOid;
        const history = previous ?? await retryGitHub(() => readHistory(forge, target, signal, scoped), signal);
        let notices: string[] = [];
        const carried = outcome.status === "complete" && outcome.state?.review === "carried";
        const interaction = outcome.status === "complete" && outcome.state?.review === "interaction";
        if (triageState) {
          ({ outcome, notices } = await triageReview(outcome, history.state, forge, history.self, signal));
          commandsRead = true;
        }
        const state = outcome.state ?? history.state;
        const change = source.reviewed;
        const selected = new Set(outcome.selection?.selected.map(({ path }) => path));
        // A deleted resolution can reopen a finding that never had a thread.
        // Remember its placement while the reviewed diff is available, but only
        // submit comments for findings that are actually open.
        const carriedKeys = new Set(interaction ? history.baseline?.findings.map(item => item.key) : []);
        const candidates = outcome.status === "complete" ? (state?.findings ?? [])
          .filter(item => selected.has(item.path) && !history.threads.has(item.key) && !carriedKeys.has(item.key))
          .map(item => item.status === "declined" || item.status === "tracked" ? withBucket(withoutTriage(item)) : item)
          .filter(actOn) : [];
        const inline = change && candidates.length ? await inlineComments(change, candidates, signal) : new Map<string, InlineComment>();
        const inlineKeys = new Set([...history.threads.keys(), ...inline.keys()]);
        for (const item of state?.findings ?? []) if (!actOn(item)) inline.delete(item.key);
        const body = prSummary(outcome, {
          target, base, change, notices, triageState, previous: history.state, inlineKeys, scoped,
        });
        if (dryRun) {
          await retryGitHub(() => current(signal), signal);
          stepSummary = previewWithInline(body, inline);
          inlineCount = inline.size;
        } else if (carried) {
          await save(body, signal);
          stepSummary = body;
        } else {
          stepSummary = await publish(outcome, body, inline, history, base, notices, signal);
        }
      } catch (error) {
        if (error instanceof StopReview) await stopped(error.message, outcome).catch(() => {});
        else await failed(outcome, error, commandsRead, AbortSignal.timeout(30_000)).catch(() => {});
        throw error;
      }
      await appendSummary(stepSummary);
      if (dryRun && outcome.status === "complete") {
        const reviewed = reviewLayout.reviewCoverage(outcome, source.reviewed)?.reviewed_files;
        const notes = outcome.findings.filter(item => item.tier === "note").length;
        dryRunResult = reviewed ? {
          status: "complete", reviewed_files: reviewed, fixes: outcome.findings.length - notes, notes, inline_comments: inlineCount,
        } : { status: "skipped" };
      }
    },
  };
}

const own = (comment: PrComment, self: number) => comment.author === self && (comment.editor === null || comment.editor === self);

export async function ownSummary(forge: PrForge, self: number, signal: AbortSignal): Promise<PrComment | undefined> {
  return (await forge.summaries(signal)).findLast((comment) => own(comment, self) && comment.body.startsWith(`${summaryMarker}\n`));
}

const findingMarker = new RegExp(`^<!-- ${markers.finding} ([0-9a-f]{12}) -->\\n`);

function ownThreads(threads: PrThread[], self: number): Map<string, PrThread> {
  const byKey = new Map<string, PrThread>();
  for (const thread of threads) {
    const root = thread.root;
    if (!root || !own(root, self)) continue;
    const key = findingMarker.exec(root.body)?.[1];
    if (key) byKey.set(key, thread);
  }
  return byKey;
}

async function readHistory(forge: PrForge, target: PrTarget, signal: AbortSignal, scoped: boolean): Promise<History> {
  const self = await forge.identity(signal);
  const [summary, allThreads] = await Promise.all([ownSummary(forge, self, signal), forge.threads(signal)]);
  const threads = ownThreads(allThreads, self);
  const parsed = summary && parseState(summary.body);
  const stored = parsed && !scoped ? withoutCompactHistory(parsed) : parsed;
  const findings = new Map(stored ? stored.findings.map((finding) => [finding.key, finding] as const) : []);
  // A compact entry is authoritative even if a stale inline copy still says open.
  const compact = new Set(stored?.compact_fixed?.map(item => item.key));
  let stamp: FindingsState | null = stored || null;
  for (const [key, { root }] of threads) {
    const inline = root && parseState(root.body);
    const finding: StateFinding | undefined = inline?.findings[0];
    if (inline?.findings.length !== 1 || finding?.key !== key || findings.has(key) || compact.has(key)) continue;
    findings.set(key, finding);
    if (!stamp || (stamp.head === target.head && inline.head !== target.head)) stamp = inline;
  }
  // An older inline can supply the recheck head, but only the summary has fixed history.
  const snapshot = stamp ? {
    ...stamp, findings: [...findings.values()],
    ...(stored?.compact_fixed && { compact_fixed: stored.compact_fixed }),
    ...(stored?.incomplete_baseline && { incomplete_baseline: true as const }),
  } : null;
  const state = snapshot && { ...snapshot, findings: snapshot.findings.map(withoutTriage) };
  // Recovery from inline comments is useful for recheck, but only a complete trusted
  // summary can attest to the patch and statuses being carried.
  const baseline = stored && !stored.incomplete_baseline && stored.findings.length === findings.size ? stored : null;
  return { self, threads, state, stored: snapshot, baseline };
}

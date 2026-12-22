import { parseState, withoutTriage } from "./findings.ts";
import { retryGitHub } from "./forge.ts";
import type { Outcome } from "./format.ts";
import type { PrForge } from "./pr-forge.ts";
import { prSummary, readRefreshInputs, refreshTooLarge } from "./pr-output.ts";
import { ownSummary } from "./pr-sink.ts";
import { resolutionCommands, triageReview, trustedCommand } from "./pr-triage.ts";
import type { PrTarget } from "./pull-request.ts";

type Target = Pick<PrTarget, "repo" | "number">;
export type CommentEvent = {
  action?: string;
  repository?: { full_name?: string };
  issue?: { number?: number; pull_request?: object };
  comment?: { user?: { type?: string; id?: number; login?: string }; author_association?: string; body?: string };
};

async function liveHead({ repo, number }: Target, forge: PrForge, signal: AbortSignal) {
  const pull = await retryGitHub(() => forge.getLivePullRequest(repo, number, signal), signal);
  if (pull.headRepo?.toLowerCase() !== repo.toLowerCase() || pull.baseRepo?.toLowerCase() !== repo.toLowerCase()) return null;
  return pull.headRefOid;
}

/** issue_comment identifies the base, but only the live PR can rule out a fork. */
export async function eligibleComment(event: CommentEvent, repo: string, appSlug: string, forge: PrForge, signal: AbortSignal) {
  const { issue, comment, action } = event;
  const number = issue?.number;
  if (!issue?.pull_request || !number || !Number.isSafeInteger(number) || number < 1 ||
      event.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) return false;
  const kind = comment?.user?.type;
  const databaseId = comment?.user?.id;
  if (!databaseId || !Number.isSafeInteger(databaseId) || databaseId < 1 || (kind !== "User" && kind !== "Bot")) return false;
  const body = comment?.body ?? "";
  if (action !== "edited" && action !== "deleted" && (action !== "created" || resolutionCommands(body).next().done)) return false;
  const self = kind === "Bot" && appSlug && appSlug.toLowerCase() !== "github-actions" ? await forge.identity(signal) : null;
  const author = { databaseId, login: comment?.user?.login ?? "" };
  if (!trustedCommand({ kind, author, editor: null, association: comment?.author_association ?? "", body }, self)) return false;
  return !!await liveHead({ repo, number }, forge, signal);
}

export async function refreshTriage(target: Target, forge: PrForge, signal: AbortSignal) {
  const self = await forge.identity(signal);
  const summary = await ownSummary(forge, self, signal);
  if (!summary) return;
  const stored = parseState(summary.body);
  const saved = readRefreshInputs(summary.body);
  if (!saved) return stored?.refresh_unavailable === "state-too-large"
    ? refreshTooLarge : "Triage refresh skipped because the trunkr summary has no usable refresh inputs.";
  if (!stored || !stored.findings.every(item => item.bucket) || await liveHead(target, forge, signal) !== stored.head) return;

  // Reopen only command resolutions. Carry every finding, key and fixed verdict
  // forward unchanged, as a same-head review would, without running recheck.
  const state = { ...stored, findings: stored.findings.map(withoutTriage) };
  const { head, base } = state;
  const findings = state.findings.filter(item => item.status === "open" && (item.tier === "fix" || !item.answer));
  const review: Outcome = {
    ...saved.inputs, status: "complete", reason: null, head, base, state, findings, fixed: [],
    since: { head, new: 0, stillOpen: findings.length, fixed: 0 }, score: null, fix_count: null, snapshot: null, timings: [],
  };
  const { outcome, notices } = await triageReview(review, state, forge, self, signal);
  if (JSON.stringify(stored) === JSON.stringify(outcome.state) && JSON.stringify(notices) === JSON.stringify(saved.notices)) return;
  const body = prSummary(outcome, {
    target: { ...target, head }, base, change: null, previous: state, notices,
    // A refresh edits the existing review, so use the mode of the saved summary.
    scoped: !!(stored.review || stored.rebase_fallback),
    inlineKeys: new Set(saved.layout.inlineKeys), triageState: true, savedLayout: saved.layout,
  });
  if (body === summary.body) return;

  // Revalidate both identity and head immediately before every PATCH, including retries.
  await retryGitHub(async () => {
    const current = await ownSummary(forge, self, signal);
    if (current?.id !== summary.id || current.body !== summary.body || await liveHead(target, forge, signal) !== head) return;
    await forge.writeSummary(summary.id, body, signal);
  }, signal);
}

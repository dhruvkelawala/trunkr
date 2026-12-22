import { actOn, score, type FindingsState, type StateFinding } from "./findings.ts";
import type { Outcome } from "./format.ts";
import { retryGitHub } from "./forge.ts";
import { markers } from "./markers.ts";
import type { CommandComment, PrForge } from "./pr-forge.ts";

export function withBucket(item: StateFinding): StateFinding {
  return { ...item, bucket: actOn(item) ? "act" : "consider" };
}

export function trustedCommand(comment: Pick<CommandComment, "author" | "editor" | "kind" | "association" | "body">, self: number | null) {
  const { author, editor, kind, association } = comment;
  if (editor !== null && editor !== author.databaseId) return false;
  if (kind === "Bot") return author.databaseId === self && !comment.body.startsWith(`<!-- ${markers.summary} -->`);
  return kind === "User" && ["OWNER", "MEMBER", "COLLABORATOR"].includes(association);
}

const command = /^trunkr:[ \t]+(tracked|decline)[ \t]+([0-9a-f]{12})[ \t]+(.+)$/;

export function* resolutionCommands(body: string) {
  for (const line of body.split(/\r?\n/)) {
    const match = command.exec(line);
    if (!match) continue;
    const key = match[2]!;
    const value = match[3]!.trim();
    if (!value) continue;
    const issue = match[1] === "tracked" ? Number(value.slice(1)) : null;
    if (issue !== null && (!/^#[1-9]\d*$/.test(value) || !Number.isSafeInteger(issue))) continue;
    yield { key, value, issue };
  }
}

/** Read current comments at delivery. No command text or resolver identity reaches a model pass. */
export async function triageReview(
  outcome: Outcome, previous: FindingsState | null, forge: PrForge, self: number, signal: AbortSignal,
): Promise<{ outcome: Outcome; notices: string[] }> {
  const state = outcome.state ?? previous;
  if (!state) return { outcome, notices: [] };
  const byKey = new Map(state.findings.map(item => [item.key, item]));
  const compact = new Set(state.compact_fixed?.map(item => item.key));
  const resolved = new Map<string, StateFinding>();
  const notices = new Set<string>();
  const issues = new Map<number, boolean>();
  const comments = await retryGitHub(() => forge.commandComments(signal), signal);
  // Apply in ascending order so the last valid command for a key replaces earlier ones.
  const ordered = comments.filter(comment => trustedCommand(comment, self))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id - b.id);
  for (const comment of ordered) {
    for (const { key, value, issue } of resolutionCommands(comment.body)) {
      if (compact.has(key)) continue;
      const item = byKey.get(key);
      if (!item) {
        notices.add(`Ignored resolution for unknown finding \`${key}\`.`);
        continue;
      }
      if (item.status === "fixed") continue;
      if (issue !== null) {
        if (!issues.has(issue)) {
          const exists = await forge.issueExists(issue, signal).catch(() => false);
          signal.throwIfAborted();
          issues.set(issue, exists);
        }
        if (!issues.get(issue)) {
          notices.add(`Could not verify \`#${issue}\` for finding \`${key}\` in this repository.`);
          continue;
        }
      }
      resolved.set(key, {
        ...item, resolved_by: comment.author, resolved_at: comment.at, comment_url: comment.url,
        ...(issue === null ? { status: "declined", reason: value } : { status: "tracked", issue }),
      });
    }
  }
  const findings = state.findings.map(item => withBucket(resolved.get(item.key) ?? item));
  const open = outcome.findings.filter(item => !resolved.has(item.key));
  const known = new Set(previous?.findings.map(item => item.key));
  const stillOpen = open.filter(item => known.has(item.key)).length;
  return {
    outcome: {
      ...outcome, state: { ...state, findings }, findings: open,
      fix_count: outcome.status === "complete" ? open.filter(actOn).length : null,
      since: outcome.since && { ...outcome.since, new: open.length - stillOpen, stillOpen },
      score: outcome.coverage && score(open, outcome.coverage),
    },
    notices: [...notices],
  };
}

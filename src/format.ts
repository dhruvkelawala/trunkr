import { displayName } from "./brand.ts";
import type { ChangedPath, Snapshot, Sourced } from "./change.ts";
import type { PassTiming, PassUsage, ReviewFallback, Verification } from "./engine.ts";
import { actOn, renderState, type FindingsState, type KeyedFinding, type Since, type StateFinding } from "./findings.ts";
import { markers } from "./markers.ts";
import type { Finding, Report, Walkthrough } from "./report.ts";
import type { LeftOut } from "./select.ts";

export type Outcome = Partial<Verification> & {
  status: "complete" | "failed" | "stopped";
  reason: string | null;
  head: string | null;
  base: string | null;
  engine: string;
  /** The model that reviewed, or was last asked to. */
  model: string | null;
  review_fallback?: ReviewFallback;
  /** This review's verified findings and earlier ones still open, fixes before notes. */
  findings: KeyedFinding[];
  fix_count: number | null;
  /** Earlier findings that recheck found fixed in this run. */
  fixed: StateFinding[];
  /** What changed since the earlier state's head, or null when there was no earlier state. */
  since: Since | null;
  /** The 0-5 confidence score of a complete review. */
  score: { score: number; reason: string; scope: string } | null;
  /** The state the next run starts from. A failed run carries the earlier state forward. */
  state: FindingsState | null;
  /** Whether this review sent new candidates to verify, independent of rechecks. */
  verify_ran: boolean;
  /** An interaction review skips recheck even when there are earlier open findings. */
  recheck_ran?: boolean;
  dropped: number;
  coverage: Report["coverage"] | null;
  /** Which changed files were reviewed, and why each other one was left out. Null when no selection ran. */
  selection: { selected: Pick<ChangedPath, "path" | "status" | "from">[]; leftOut: LeftOut[] } | null;
  /** Where a replay's inputs came from; null for other sources. */
  snapshot: Snapshot | null;
  /** Absent outside PR reviews and replays, null if the optional pass was unavailable. */
  walkthrough?: Walkthrough | null;
  usage: PassUsage[];
  timings: PassTiming[];
};

/** What every sink receives: the outcome as data, and the summary people read. */
export type Formatted = { outcome: Outcome; summary: string };

/** A path as one safe token: JSON-quoted when it holds a control character, quote, backslash or backtick. */
export function quotePath(path: string): string {
  return /[\u0000-\u001f\u007f"\\`]/.test(path) ? JSON.stringify(path) : path;
}

export function location(finding: Finding): string {
  if (finding.start_line === undefined) return finding.path;
  const end = finding.end_line !== undefined && finding.end_line !== finding.start_line ? `-${finding.end_line}` : "";
  return `${finding.path}:${finding.start_line}${end}`;
}

export function openNotes(findings: readonly KeyedFinding[]): string {
  const count = findings.filter(({ tier }) => tier === "note").length;
  return `${count} open note${count === 1 ? "" : "s"}`;
}

export const toActOn = (count: number) => `${count} to act on`;

/** `- Base: `abc` (inferred: how)`, or `- Description: exact (how)` when the value isn't shown. */
function sourced<T>(label: string, field: Sourced<T>, show: (value: T) => string | null): string {
  const shown = field.value === null ? null : show(field.value);
  return shown === null
    ? `- ${label}: ${field.provenance} (${field.how})`
    : `- ${label}: ${shown} (${field.provenance}: ${field.how})`;
}

export function snapshotLines(snapshot: Snapshot): string[] {
  const commit = (sha: string) => `\`${sha.slice(0, 12)}\``;
  return [
    "## Snapshot",
    "",
    sourced("Repo", snapshot.repo, (repo) => repo),
    sourced("PR", snapshot.pr, (pr) => `#${pr}`),
    sourced("At", snapshot.at, (at) => at),
    sourced("Head", snapshot.head, commit),
    sourced("Base", snapshot.base, commit),
    sourced("Title", snapshot.title, () => null),
    sourced("Description", snapshot.body, () => null),
    "",
  ];
}

const short = (sha: string) => `\`${sha.slice(0, 12)}\``;

const plain = (name: string) => name.replace(/[\r\n]/g, " ").replace(/[^a-zA-Z0-9 ._:/+-]/gu, char => `&#${char.codePointAt(0)};`).replaceAll("&#64;", "@\u200b");

const reviewGaps: Record<string, string> = {
  refused: "refused the review", "no-report": "stopped without a report", error: "failed partway through the review",
};

/** One line per model switch, including when a configured model name contains Markdown. */
export function modelNotices({ verify_model, verify_fallback, verify_ran, review_fallback }:
  Partial<Verification> & { verify_ran?: boolean; review_fallback?: ReviewFallback }): string {
  const lines: string[] = [];
  if (review_fallback) {
    const { model, primary, status } = review_fallback;
    const why = Object.hasOwn(reviewGaps, status) ? reviewGaps[status] : `was unavailable (${plain(status)})`;
    lines.push(`Review switched to ${plain(model)} because ${plain(primary)} ${why}`);
  }
  if (verify_model && verify_fallback) {
    const model = plain(verify_model);
    const choice = verify_ran ? `Verify ran on ${model}` : `Selected ${model} for verify`;
    lines.push(`${choice} because ${plain(verify_fallback.primary)} was unavailable (${plain(verify_fallback.status)})`);
  }
  return lines.join("\n\n");
}

export function format(outcome: Outcome): Formatted {
  const lines = [`<!-- ${markers.summary} -->`];
  if (outcome.state) lines.push(renderState(outcome.state));
  lines.push(`# ${displayName} review`, "");
  if (outcome.status !== "complete") {
    lines.push(`**${outcome.status === "stopped" ? "Stopped" : "Failed"}:** ${outcome.reason ?? "unknown reason"}`, "");
  }
  if (outcome.score) {
    const { score, reason, scope } = outcome.score;
    lines.push(`**Confidence ${score}/5** · ${openNotes(outcome.findings)} · ${reason}. ${scope}`, "");
  }
  const notice = modelNotices(outcome);
  if (notice) lines.push(notice, "");
  if (outcome.since) {
    const { head, new: fresh, stillOpen, fixed } = outcome.since;
    lines.push(`${fresh} new · ${stillOpen} still open · ${fixed} fixed since ${short(head)}`, "");
  }
  if (outcome.head) lines.push(`- Reviewed: \`${outcome.head.slice(0, 12)}\` against \`${outcome.base?.slice(0, 12)}\``);
  lines.push(`- Engine: ${outcome.engine}${outcome.model ? `, model ${outcome.model}` : ""}`);
  if (outcome.coverage) {
    const { reviewed_files, selected_files, all_changed_files, status } = outcome.coverage;
    lines.push(`- Coverage: ${reviewed_files} of ${selected_files} selected files reviewed (${all_changed_files} changed), ${status}`);
  }
  for (const pass of outcome.usage) {
    lines.push(`- Tokens, ${pass.pass}: ${pass.input_tokens} in (${pass.cached_input_tokens} cached), ${pass.output_tokens} out (${pass.reasoning_output_tokens} reasoning)`);
  }
  if (outcome.status === "complete") {
    const consider = outcome.findings.filter((finding) => !actOn(finding));
    lines.push(`- Findings: ${toActOn(outcome.fix_count ?? 0)}, ${consider.length} to consider (${outcome.dropped} dropped by verify)`, "");
    const pushFinding = (finding: KeyedFinding) =>
      lines.push(
        `## ${finding.tier === "note" ? "Note · " : ""}${finding.severity}: ${finding.title}`,
        "",
        `\`${location(finding)}\` · ${finding.category} · confidence ${finding.confidence}`,
        "",
        `- Input: ${finding.input}`,
        `- Operation: ${finding.operation}`,
        `- Consequence: ${finding.consequence}`,
        ...(finding.suggestion ? [`- Suggestion: ${finding.suggestion}`] : []),
        "",
      );
    outcome.findings.filter(actOn).forEach(pushFinding);
    if (consider.length) lines.push("## To consider", "");
    consider.forEach(pushFinding);
    if (outcome.fixed.length) {
      lines.push("## Fixed", "");
      for (const finding of outcome.fixed) lines.push(`- \`${location(finding)}\` ${finding.title}: fixed in ${short(finding.fixed_in ?? "")}`);
      lines.push("");
    }
  }
  if (outcome.selection) {
    const { selected, leftOut } = outcome.selection;
    lines.push("## Files", "", `Selected (${selected.length}):`, "");
    for (const file of selected) lines.push(`- \`${quotePath(file.path)}\`${file.from === undefined ? "" : `, renamed from \`${quotePath(file.from)}\``}`);
    const { coverage } = outcome;
    if (coverage && (coverage.status === "incomplete" || coverage.reviewed_files < coverage.selected_files)) {
      const paths = new Set(selected.map(({ path }) => path));
      const skipped = coverage.skipped?.filter(({ path }) => paths.has(path)) ?? [];
      if (skipped.length) {
        lines.push("", `Not reviewed (${skipped.length}):`, "");
        for (const { path, reason } of skipped) lines.push(`- \`${quotePath(path)}\`: ${reason}`);
      }
      const missing = coverage.selected_files - coverage.reviewed_files - skipped.length;
      if (missing > 0) lines.push("", `The reviewer gave no reason for ${missing} file${missing === 1 ? "" : "s"}.`);
    }
    if (coverage?.context_limits?.length) {
      lines.push("", "Context limits:", "");
      for (const limit of coverage.context_limits) lines.push(`- ${limit}`);
    }
    if (leftOut.length) {
      lines.push("", `Left out (${leftOut.length}):`, "");
      for (const file of leftOut) lines.push(`- \`${quotePath(file.path)}\`: ${file.reason}${file.from === undefined ? "" : ` (renamed from \`${quotePath(file.from)}\`)`}`);
    }
  }
  if (outcome.snapshot) lines.push("", ...snapshotLines(outcome.snapshot));
  return { outcome, summary: `${lines.join("\n").trimEnd()}\n` };
}

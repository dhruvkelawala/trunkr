import { displayName } from "./brand.ts";
import type { ChangedPath } from "./change.ts";
import type { Finding, Report } from "./report.ts";
import type { LeftOut } from "./select.ts";

export type Outcome = {
  status: "complete" | "failed" | "stopped";
  reason: string | null;
  head: string | null;
  base: string | null;
  engine: string;
  model: string | null;
  findings: Finding[];
  dropped: number;
  coverage: Report["coverage"] | null;
  /** Which changed files were reviewed, and why each other one was left out. Null when no selection ran. */
  selection: { selected: Pick<ChangedPath, "path" | "status" | "from">[]; leftOut: LeftOut[] } | null;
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

export function format(outcome: Outcome): Formatted {
  const lines = [`# ${displayName} review`, ""];
  if (outcome.status !== "complete") {
    lines.push(`**${outcome.status === "stopped" ? "Stopped" : "Failed"}:** ${outcome.reason ?? "unknown reason"}`, "");
  }
  if (outcome.head) lines.push(`- Reviewed: \`${outcome.head.slice(0, 12)}\` against \`${outcome.base?.slice(0, 12)}\``);
  lines.push(`- Engine: ${outcome.engine}${outcome.model ? `, model ${outcome.model}` : ""}`);
  if (outcome.coverage) {
    const { reviewed_files, selected_files, all_changed_files, status } = outcome.coverage;
    lines.push(`- Coverage: ${reviewed_files} of ${selected_files} selected files reviewed (${all_changed_files} changed), ${status}`);
  }
  if (outcome.status === "complete") {
    lines.push(`- Findings: ${outcome.findings.length} (${outcome.dropped} dropped by verify)`, "");
    for (const finding of outcome.findings) {
      lines.push(
        `## ${finding.severity}: ${finding.title}`,
        "",
        `\`${location(finding)}\` · ${finding.category} · confidence ${finding.confidence}`,
        "",
        `- Input: ${finding.input}`,
        `- Operation: ${finding.operation}`,
        `- Consequence: ${finding.consequence}`,
        ...(finding.suggestion ? [`- Suggestion: ${finding.suggestion}`] : []),
        "",
      );
    }
  }
  if (outcome.selection) {
    const { selected, leftOut } = outcome.selection;
    lines.push("## Files", "", `Selected (${selected.length}):`, "");
    for (const file of selected) lines.push(`- \`${quotePath(file.path)}\`${file.from === undefined ? "" : `, renamed from \`${quotePath(file.from)}\``}`);
    if (leftOut.length) {
      lines.push("", `Left out (${leftOut.length}):`, "");
      for (const file of leftOut) lines.push(`- \`${quotePath(file.path)}\`: ${file.reason}${file.from === undefined ? "" : ` (renamed from \`${quotePath(file.from)}\`)`}`);
    }
  }
  return { outcome, summary: `${lines.join("\n").trimEnd()}\n` };
}

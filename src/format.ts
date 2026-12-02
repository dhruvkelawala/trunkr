import { displayName } from "./brand.ts";
import type { Finding, Report } from "./report.ts";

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
};

/** What every sink receives: the outcome as data, and the summary people read. */
export type Formatted = { outcome: Outcome; summary: string };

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
  return { outcome, summary: `${lines.join("\n").trimEnd()}\n` };
}

import type { Change } from "./change.ts";
import { renderState, score, type FindingsState, type StateFinding } from "./findings.ts";
import { format, location, quotePath, type Outcome } from "./format.ts";
import { git } from "./git.ts";
import { markers } from "./markers.ts";
import type { InlineComment } from "./pr-forge.ts";
import type { Finding } from "./report.ts";
import { isSetupPath } from "./rules.ts";

export const summaryMarker = `<!-- ${markers.summary} -->`;
const commentLimit = 65_536;
const safeMarkdown = (text: string) => text.replaceAll("<", "&lt;").replaceAll("@", "&#64;");

export function prSummary(outcome: Outcome, head: string, base: string, state: FindingsState | null, change: Change | null, notice = ""): string {
  const count = outcome.selection?.selected.length;
  const coverage = outcome.coverage && count !== undefined ? {
    ...outcome.coverage,
    all_changed_files: change?.paths.length ?? outcome.coverage.all_changed_files,
    selected_files: count,
    reviewed_files: Math.max(0, Math.min(count, outcome.coverage.reviewed_files)),
    status: count === 0 ? "nothing-selected" as const : outcome.coverage.reviewed_files < count ? "incomplete" as const : outcome.coverage.status,
  } : outcome.coverage;
  const formatted = format({ ...outcome, head, base, state: null, coverage, score: outcome.score && coverage ? score(outcome.findings, coverage) : null });
  const changedSetup = change?.paths.flatMap(({ path, from }) => [path, ...(from ? [from] : [])]).filter(isSetupPath) ?? [];
  const setup = changedSetup.length ? ["**Review setup changed**", "", ...[...new Set(changedSetup)].map((path) => `- \`${quotePath(path)}\``), ""].join("\n") : "";
  const stamp = `\nHead \`${head}\` · base \`${base}\`\n\n`;
  const mark = `${summaryMarker}\n`;
  const prompts = outcome.findings.filter(({ tier }) => tier === "fix").map((finding) => promptForAgent(finding, head, finding.title));
  const details = safeMarkdown(`${notice}${setup}${formatted.summary.slice(mark.length)}`) + (prompts.length ? `\n${prompts.join("\n\n")}\n` : "");
  const size = commentLimit - mark.length - stamp.length;
  let hidden = state ? `${renderState(state)}\n` : "";
  if (hidden.length > size - 1000 && state) {
    hidden = `${renderState({ ...state, findings: state.findings.filter(({ status }) => status === "open") })}\n`;
  }
  if (hidden.length > size - 1000) throw new Error("open findings exceed GitHub's summary comment limit");
  const available = size - hidden.length;
  const trimmed = details.length > available ? `${details.slice(0, available - 48)}\n\nSome review details exceed GitHub's limit.\n` : details;
  return mark + hidden + stamp + trimmed;
}

export function inlineBody(finding: StateFinding, head: string, base: string): string {
  const current = finding.status === "fixed" ? `**Fixed in \`${finding.fixed_in}\`**\n\n` : "";
  const details = safeMarkdown([
    `**${finding.severity}: ${finding.title}**`, "",
    `${finding.category} · confidence ${finding.confidence}`, "",
    `- Input: ${finding.input}`, `- Operation: ${finding.operation}`, `- Consequence: ${finding.consequence}`,
    ...(finding.suggestion ? [`- Suggestion: ${finding.suggestion}`] : []),
  ].join("\n"));
  return [
    `<!-- ${markers.finding} ${finding.key} -->`,
    renderState({ version: 1, head, base, findings: [finding] }),
    `${current}Reviewed at \`${head}\``, "", details, "",
    promptForAgent(finding, head),
  ].join("\n");
}

function promptForAgent(finding: Finding, head: string, title?: string): string {
  return [
    `<details><summary>Prompt for AI agents${title ? ` · ${safeMarkdown(title)}` : ""}</summary>`, "",
    safeMarkdown(`Check ${location(finding)} at ${head}. ${finding.input} ${finding.operation}. ${finding.consequence}${finding.suggestion ? ` ${finding.suggestion}` : ""}`),
    "", "</details>",
  ].join("\n");
}

/** Anchors within one changed hunk, or leaves the finding in the summary alone. */
export async function inlineComments(change: Change, findings: StateFinding[], signal: AbortSignal): Promise<Map<string, InlineComment>> {
  const diffByPath = new Map<string, string>();
  const paths = new Map(change.paths.map((path) => [path.path, path]));
  const comments = new Map<string, InlineComment>();
  for (const finding of findings) {
    const path = paths.get(finding.path);
    const start = finding.start_line;
    if (!path || start === undefined || !Number.isSafeInteger(start) || start < 1) continue;
    const end = finding.end_line ?? start;
    if (!Number.isSafeInteger(end) || end < start) continue;
    let diff = diffByPath.get(path.path);
    if (diff === undefined) {
      const range = path.from === undefined
        ? [change.mergeBase, change.head, "--", path.path]
        : [`${change.mergeBase}:${path.from}`, `${change.head}:${path.path}`, "--"];
      diff = await git(["diff", "--unified=0", "--inter-hunk-context=0", "--no-color", "--no-ext-diff", "--no-textconv", ...range], {
        cwd: change.checkout ?? change.git.GIT_DIR,
        env: { ...change.git, GIT_LITERAL_PATHSPECS: "1", GIT_NO_LAZY_FETCH: "1" },
        signal,
      });
      diffByPath.set(path.path, diff);
    }
    const side = path.status === "D" ? "LEFT" : "RIGHT";
    const span = changedSpan(diff, start, end, side);
    if (!span) continue;
    const [first, last] = span;
    const body = inlineBody(finding, change.head, change.base);
    if (body.length > commentLimit) continue;
    comments.set(finding.key, { path: path.path, line: last, side, body, ...(first < last ? { start_line: first, start_side: side } : {}) });
  }
  return comments;
}

function changedSpan(diff: string, start: number, end: number, side: InlineComment["side"]): [number, number] | null {
  let best: [number, number] | null = null;
  for (const match of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const index = side === "LEFT" ? 1 : 3;
    const line = Number(match[index]);
    const count = Number(match[index + 1] ?? 1);
    const first = Math.max(start, line);
    const last = Math.min(end, line + count - 1);
    if (last >= first && (!best || last - first > best[1] - best[0])) best = [first, last];
  }
  return best;
}

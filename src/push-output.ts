import type { Change } from "./change.ts";
import type { FindingsState } from "./findings.ts";
import { verifyNotice, type Outcome } from "./format.ts";
import { reviewLayout } from "./pr-output.ts";
import type { Annotation } from "./push-forge.ts";
import type { Checkpoint, PushState } from "./push-record.ts";

const { blocks, short, pathCode, headline, reviewCoverage, walkthroughSections, findingSections, promptForAgent, files, reviewDetails } = reviewLayout;
export const limit = 65_535;
export const span = ({ base, head }: { base: string; head: string }) => `\`${base.slice(0, 7)}..${head.slice(0, 7)}\``;

export function annotations(state: PushState): Annotation[] {
  const items: Annotation[] = [];
  for (const item of state.findings) {
    const { path, start_line: start, end_line: end } = item;
    if (!start || start < 1 || !path || (item.tier === "note" && item.answer)) continue;
    items.push({
      path, location: { startLine: start, endLine: end && end >= start ? end : start },
      annotationLevel: item.tier === "note" ? "NOTICE" : "WARNING",
      message: blocks(item.title, item.input, item.operation, item.consequence, item.suggestion ?? "").slice(0, limit),
    });
    if (items.length === 50) break;
  }
  return items;
}

export type Review = { outcome: Outcome; previous: FindingsState; change: Change };

/** Render the same sections on the check and the issue. Only the issue reserves room for the mirror. */
export function pushSummary(repo: string, record: Checkpoint, state: PushState, freshLoss: boolean,
  marker = "", notice = "", review?: Review): string {
  const { head, base } = record;
  const url = `https://github.com/${repo}`;
  const loss = state.findings_lost
    ? `Open findings from before ${short(state.findings_lost.at)} were lost; trunkr keeps reviewing new commits.` : "";
  const introduced = new Map(state.findings.map(item => [
    item.key, "introduced in " + (item.introduced ? `[${short(item.introduced)}](${url}/commit/${item.introduced})` : span(item.range ?? record)),
  ]));
  const context = {
    target: { repo, head, number: 0 }, base, previous: review?.previous ?? null, inlineKeys: new Set<string>(),
    change: review?.change ?? null, push: { introduced, details: freshLoss ? "" : loss },
  };
  const outcome: Outcome = review?.outcome ?? {
    status: "complete", reason: null, head, base, engine: "Stored checkpoint", model: null,
    findings: state.findings.filter(f => f.tier === "fix" || !f.answer),
    fixed: [], fix_count: null, since: null, score: null, state: null, verify_ran: false, dropped: 0,
    coverage: null, selection: null, snapshot: null, usage: [], timings: [],
  };
  const coverage = reviewCoverage(outcome, context.change);
  const { tables, details, fixed } = findingSections(outcome, context, url);
  const gaps = state.gaps.map(gap => {
    const policy = gap.policyFiles.map(pathCode).join(", ");
    return `- Skipped ${span(gap)}${policy ? " · policy changes " + policy : ""} · ${gap.commits.map(short).join(", ")}`;
  });
  const sections = {
    loss: freshLoss && loss ? "> [!CAUTION]\n> " + loss : "",
    notice, title: headline(outcome, coverage), verifier: review || notice ? "" : verifyNotice(record), gaps: gaps.join("\n"),
    ...walkthroughSections(outcome, url, head, context.change, "push"),
    tables, details, fixed, prompt: promptForAgent(outcome.findings, head, true),
    files: files(outcome, coverage), review: reviewDetails(outcome, coverage, context), omitted: "",
    footer: `<sub>Advisory only · ${short(head)} against ${short(base)}</sub>`, marker,
  };
  const render = () => blocks(...Object.values(sections));
  for (const key of ["walkthrough", "files", "prompt", "details", "fixed", "summary"] as const) {
    if (render().length <= limit) return render();
    if (sections[key]) {
      sections[key] = "";
      sections.omitted = `Some details omitted · ${outcome.findings.length} open findings.`;
    }
  }
  if (render().length > limit && gaps.length) sections.gaps = `Skipped ranges · ${gaps.length}`;
  if (render().length > limit) {
    // Keep as many complete, severity-ordered rows as will fit.
    let low = 0, high = outcome.findings.length;
    while (low < high) {
      const n = Math.ceil((low + high) / 2);
      sections.tables = findingSections({ ...outcome, findings: outcome.findings.slice(0, n) }, context, url).tables;
      sections.omitted = `${outcome.findings.length - n} open findings omitted.`;
      if (render().length > limit) high = n - 1;
      else low = n;
    }
    sections.tables = findingSections({ ...outcome, findings: outcome.findings.slice(0, low) }, context, url).tables;
    sections.omitted = `${outcome.findings.length - low} open findings omitted.`;
  }
  return render();
}

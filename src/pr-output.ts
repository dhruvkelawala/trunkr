import type { Change } from "./change.ts";
import { actOn, renderState, score, withoutCompactHistory, type FindingsState, type KeyedFinding, type StateFinding } from "./findings.ts";
import { plainFlowchart } from "./flowchart.ts";
import { location, quotePath, modelNotices, type Outcome } from "./format.ts";
import { git } from "./git.ts";
import { markers } from "./markers.ts";
import type { InlineComment } from "./pr-forge.ts";
import type { PrTarget } from "./pull-request.ts";
import type { Finding } from "./report.ts";
import { isSetupPath } from "./rules.ts";

export const summaryMarker = `<!-- ${markers.summary} -->`;
const commentLimit = 65_536;
const short = (sha: string) => `\`${sha.slice(0, 7)}\``;
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const blocks = (...parts: string[]) => parts.filter(Boolean).join("\n\n");
const fold = (label: string, body: string, open = false) =>
  `<details${open ? " open" : ""}><summary>${label}</summary>\n\n${body}\n\n</details>`;

// Keep untrusted text on one line. Encode Markdown punctuation in prose and table cells,
// but allow the renderer's own Markdown and HTML through unchanged.
// GitHub expands &#64; before it links mentions. Separate the name even after decoding.
const oneLine = (text: string) => text.replace(/[\r\n]+/g, " ");
const literal = (text: string) => oneLine(text).replaceAll("@", "@\u200b");
// Outside code, GitHub would link `#12` and `GH-12` style references too, which cross-links other repos' issues.
const unlinked = (text: string) => text.replaceAll("@", "@\u200b").replaceAll("#", "#\u200b");
const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replace(/[@\\`|*_~[\]]/g, (char) => `&#${char.charCodeAt(0)};`);
/** Model text as inert Markdown, except that each balanced `code` span shows as code. GitHub links nothing inside `<code>`. */
const prose = (text: string) => oneLine(text).split(/(`[^`]+`)/)
  .map((part, index) => index % 2 ? `<code>${escaped(part.slice(1, -1))}</code>` : escaped(unlinked(part))).join("");
const pathCode = (path: string) => /[`|<>@]/.test(path) ? `<code>${escaped(literal(quotePath(path)))}</code>` : `\`${quotePath(path)}\``;

const icons = { critical: "🔴", high: "🟠", medium: "🟡", low: "⚪", note: "💬" };
function mark(finding: KeyedFinding, html = false, gap = " ") {
  const kind = finding.tier === "note" ? "note" : finding.severity;
  const label = capitalize(kind);
  return `${icons[kind]}${gap}${html ? `<b>${label}</b>` : `**${label}**`}`;
}

function explanation(finding: Finding, tip = false) {
  const fix = finding.suggestion ? `**Suggested fix.** ${prose(finding.suggestion)}` : "";
  return blocks(
    `**When.** ${prose(finding.input)}`,
    `**What happens.** ${prose(finding.operation)}`,
    `**Why it matters.** ${prose(finding.consequence)}`,
    tip && fix ? `> [!TIP]\n> ${fix}` : fix,
  );
}

function promptForAgent(findings: Finding[], head: string, all = false) {
  if (!findings.length) return "";
  const sentence = (value: string) => value.trim().replace(/([^.!?])$/, "$1.");
  const entries = findings.map((finding, index) => {
    const sentences = [finding.input, finding.operation, finding.consequence, finding.suggestion ?? ""].filter(Boolean).map(sentence);
    // Fences preserve code literally. Keep marker and structural tag lookalikes out of
    // the raw comment without turning comparison operators into HTML entities.
    return literal(`${index + 1}. ${location(finding)} — ${sentences.join(" ")}`)
      .replace(/<(?=!--|\/?(?:script|details|summary|sub|b|i|code)(?: open)?>)/g, "<\u200b").replaceAll("-->", "--\u200b>");
  });
  const prompt = blocks(`Verify each finding against the current code at ${head.slice(0, 7)} and fix only those that still hold.`, ...entries);
  const fence = "`".repeat((prompt.match(/`{3,}/g) ?? []).reduce((size, run) => Math.max(size, run.length + 1), 3));
  return fold(`<b>Prompt for AI agents</b>${all ? " · all open findings" : ""}`, `${fence}text\n${prompt}\n${fence}`);
}

function resolution(item: StateFinding) {
  const action = item.status === "tracked" ? `tracked in #${item.issue}` : "declined";
  const reason = item.reason ? ` — ${prose(item.reason)}` : "";
  return `${action} by ${prose(item.resolved_by!.login)}${reason}`;
}

export function inlineBody(finding: StateFinding, head: string, base: string, original?: FindingsState | null): string {
  const fixed = finding.status === "fixed";
  const resolved = finding.status === "tracked" || finding.status === "declined";
  const prior = fixed && original?.findings.find(({ key }) => key === finding.key);
  const shown = prior || finding;
  const reviewed = prior ? original!.head : head;
  const marker = `<!-- ${markers.finding} ${finding.key} -->\n${renderState({ version: 1, head, base, findings: [finding] })}\n`;
  const title = prose(shown.title);
  const banner = `✅ **Fixed in ${short(finding.fixed_in ?? head)}** · was ${capitalize(shown.severity)}: `;
  const render = (prompt: string) => {
    const body = blocks(
      `${mark(shown)} · ${capitalize(shown.category)} · <sub>certainty ${shown.confidence}</sub>`,
      `### ${title}`, explanation(shown, !fixed), prompt, `<sub>trunkr · reviewed at ${short(reviewed)}</sub>`,
    );
    if (resolved) return marker + blocks(`**Resolved** · ${resolution(finding)}`, fold("Original finding", body));
    return marker + (fixed ? blocks(banner + title, fold("Original finding", body)) : body);
  };
  const full = render(actOn(shown) ? promptForAgent([shown], reviewed) : "");
  // New comments that do not fit stay in the summary. An existing thread still needs its banner.
  if (full.length <= commentLimit || (!fixed && original === undefined)) return full;
  const withoutPrompt = render("");
  if (withoutPrompt.length <= commentLimit) return withoutPrompt;
  const compact = marker + (fixed ? banner : mark(shown) + " · ") + "Finding details exceed GitHub's limit.";
  if (compact.length > commentLimit) throw new Error("finding state exceeds GitHub's comment limit");
  return compact;
}

type SummaryContext = {
  target: PrTarget;
  base: string;
  change: Change | null;
  previous: FindingsState | null;
  inlineKeys: ReadonlySet<string>;
  placementRejected?: boolean;
  scoped?: boolean;
  triageState?: boolean;
  savedLayout?: Layout;
  notices?: string[];
  push?: { introduced: ReadonlyMap<string, string>; details: string };
};

function reviewCoverage(outcome: Outcome, change: Change | null) {
  const count = outcome.selection?.selected.length;
  return outcome.coverage && count !== undefined ? {
    ...outcome.coverage,
    all_changed_files: change?.paths.length ?? outcome.coverage.all_changed_files,
    selected_files: count,
    reviewed_files: Math.max(0, Math.min(count, outcome.coverage.reviewed_files)),
    status: count === 0 ? "nothing-selected" as const : outcome.coverage.reviewed_files < count ? "incomplete" as const : outcome.coverage.status,
  } : outcome.coverage;
}

export function interruptedReview(status: "failed" | "stopped", reason: string) {
  return `## trunkr review\n\n> [!CAUTION]\n> **${capitalize(status)}:** ${prose(reason)}`;
}

function headline(outcome: Outcome, coverage: Outcome["coverage"], concise = false) {
  if (outcome.status !== "complete") return blocks(interruptedReview(outcome.status, outcome.reason ?? "unknown reason"), modelNotices(outcome));
  const result = coverage ? score(outcome.findings, coverage) : outcome.score;
  const heading = `## trunkr review${result ? ` · Confidence ${result.score}/5` : ""}`;
  const worst = outcome.findings[0]; // advance orders fixes before notes, worst first.
  const scope = concise ? "" : blocks(result?.scope ?? "", modelNotices(outcome));
  if (!worst) {
    const limit = coverage?.status === "nothing-selected" ? " No reviewable files selected." : "";
    return `${heading}\n\n> [!TIP]\n> No open findings.${limit} ${scope}`.trimEnd();
  }
  const note = worst.tier === "note";
  const alert = actOn(worst) ? "CAUTION" : !note && worst.severity === "medium" ? "WARNING" : "NOTE";
  const count = outcome.findings.filter((item) => note || (item.tier === "fix" && item.severity === worst.severity)).length;
  const what = note ? "note" : `${worst.severity} finding`;
  return `${heading}\n\n> [!${alert}]\n> **${count} ${what}${count === 1 ? "" : "s"} to ${alert === "NOTE" ? "consider" : "act on"}.** ${scope}`;
}

function fileLink(repo: string, head: string, path: string, label = path, lines = "") {
  const encoded = path.split("/").map((part) => encodeURIComponent(part.toWellFormed()).replaceAll("(", "%28").replaceAll(")", "%29")).join("/");
  return `[${pathCode(label)}](${repo}/blob/${head}/${encoded}${lines})`;
}

function where(finding: Finding, repo: string, head: string) {
  const { path, start_line: start, end_line: end } = finding;
  const label = path.split("/").slice(-2).join("/") + (start ? `:${start}` : "");
  const lines = start ? `#L${start}${end && end > start ? `-L${end}` : ""}` : "";
  return fileLink(repo, head, path, label, lines);
}

function walkthroughSections(outcome: Outcome, repo: string, head: string, change: Pick<Change, "mergeBase"> | null, subject = "PR") {
  const data = outcome.status === "complete" && outcome.walkthrough;
  if (!data) return { summary: "", walkthrough: "" };
  // Only git supplies link targets. A model path can otherwise traverse out of the repository.
  const commits = new Map(outcome.selection?.selected.map(({ path, status }) => [path, status === "D" ? change?.mergeBase : head]));
  const table = [
    "| Area | Files | What changed |", "| --- | --- | --- |",
    ...data.changes.map(({ area, files, what }) => {
      const paths = files.filter(path => commits.get(path));
      const links = paths.slice(0, 3).map(path => fileLink(repo, commits.get(path)!, path));
      if (paths.length > 3) links.push(`+${paths.length - 3} more`);
      return `| ${prose(area)} | ${links.join(", ")} | ${prose(what)} |`;
    }),
  ].join("\n");
  const count = data.changes.length;
  const flow = plainFlowchart(data.flow);
  const body = blocks(table, flow ? "```mermaid\n" + flow + "\n```" : "");
  return {
    summary: `**What this ${subject} does.** ${prose(data.summary)}`,
    walkthrough: fold(`<b>Walkthrough</b> · ${count} area${count === 1 ? "" : "s"}`, body),
  };
}

function findingSections(outcome: Outcome, context: SummaryContext, repo: string) {
  const { previous, target, inlineKeys } = context;
  const known = new Set(previous?.findings.map(({ key }) => key));
  const table = (items: KeyedFinding[]) => items.length ? [
    "| | Finding | Where |", "| --- | --- | --- |",
    ...items.map((item) => {
      const fresh = outcome.since && !known.has(item.key) ? "**new** " : "";
      const origin = context.push?.introduced.get(item.key);
      return `| ${mark(item, false, "&nbsp;")} | ${fresh}${prose(item.title)} <sub>${item.category}</sub> | ${where(item, repo, target.head)}${origin ? " · " + origin : ""} |`;
    }),
  ].join("\n") : "";
  const main = outcome.findings.filter((item) => item.tier === "fix" && item.severity !== "low");
  const other = outcome.findings.filter((item) => item.tier === "note" || item.severity === "low");
  const tables = blocks(table(main), other.length ? fold(`💬 Notes and low findings (${other.length})`, table(other)) : "");
  const outsideDetails: string[] = [];
  const details: string[] = [];
  for (const item of outcome.findings) {
    if (actOn(item) && inlineKeys.has(item.key)) continue;
    const outside = !context.push && actOn(item) ? " <i>(outside the diff)</i>" : "";
    const group = outside ? outsideDetails : details;
    group.push(fold(`${mark(item, true)} · ${prose(item.title)}${outside}`, explanation(item)));
  }
  const fixed = outcome.fixed.length ? fold(`✅ <b>Fixed since the last review</b> (${outcome.fixed.length})`,
    outcome.fixed.map((item) => `- ${prose(item.title)} · ${where(item, repo, target.head)} · fixed in ${short(item.fixed_in ?? target.head)}`).join("\n"),
    !outcome.findings.length) : "";
  return { tables, outsideDetails: outsideDetails.join("\n\n"), details: details.join("\n\n"), fixed };
}

function files(outcome: Outcome, coverage: Outcome["coverage"]) {
  if (outcome.status !== "complete" || !outcome.selection || !coverage) return "";
  const { selected, leftOut } = outcome.selection;
  const { reviewed_files: reviewed, selected_files: total } = coverage;
  const paths = new Set(selected.map(({ path }) => path));
  const skipped = coverage.skipped?.filter(({ path }) => paths.has(path)) ?? [];
  const byPath = new Map<string, KeyedFinding[]>();
  for (const finding of outcome.findings) {
    const group = byPath.get(finding.path) ?? [];
    group.push(finding);
    byPath.set(finding.path, group);
  }
  const lines = [...byPath].map(([path, group]) =>
    `- ${pathCode(path)} · ${group.length} finding${group.length === 1 ? "" : "s"} · ${mark(group[0]!)}`);
  const unreviewed = new Set(skipped.map(({ path }) => path));
  const more = reviewed - selected.filter(({ path }) => byPath.has(path) && !unreviewed.has(path)).length;
  if (more > 0) lines.push("", `${more}${byPath.size ? " more" : ""} reviewed, no findings`);
  if (leftOut.length) {
    lines.push("", `Left out (${leftOut.length}):`, "");
    for (const file of leftOut) lines.push(`- ${pathCode(file.path)}: ${file.reason}${file.from === undefined ? "" : ` (renamed from ${pathCode(file.from)})`}`);
  }
  if (coverage.status === "incomplete" || reviewed < total) {
    if (skipped.length) {
      lines.push("", `Not reviewed (${skipped.length}):`, "");
      for (const { path, reason } of skipped) lines.push(`- ${pathCode(path)}: ${prose(reason)}`);
    }
    const missing = total - reviewed - skipped.length;
    if (missing > 0) lines.push("", `The reviewer gave no reason for ${missing} file${missing === 1 ? "" : "s"}.`);
  }
  // A review can read every file and still say what it could not check.
  const limits = coverage.context_limits?.length ?? 0;
  if (limits) lines.push("", "Context limits:", "", ...coverage.context_limits!.map((limit) => `- ${prose(limit)}`));
  const exclusions = leftOut.length ? ` · ${leftOut.length} left out` : "";
  const limited = limits ? ` · ${limits} context limit${limits === 1 ? "" : "s"}` : "";
  return fold(`<b>Files</b> · ${reviewed} reviewed${exclusions}${limited}`, lines.join("\n").trim() || "No files selected.");
}

const compact = (n: number) => n < 1000 ? String(n) : `${Number((n / 1000).toFixed(1))}k`;

function ranRecheck(previous: FindingsState | null, head: string) {
  return !!previous && previous.head !== head && previous.findings.some(item => item.status === "open" && (item.tier === "fix" || !item.answer));
}

export function tokenUsage(outcome: Outcome, previous: FindingsState | null, head: string, recheck = ranRecheck(previous, head)) {
  // Review and recheck run concurrently, but the review's verify always starts after both.
  const rows = ["| Pass | Input | Cached | Output |", "| --- | ---: | ---: | ---: |"];
  for (const pass of outcome.usage) {
    const label = pass.pass === "verify" && recheck ? "Recheck" : capitalize(pass.pass);
    if (pass.pass === "verify") recheck = false;
    rows.push(`| ${label} | ${compact(pass.input_tokens)} | ${compact(pass.cached_input_tokens)} | ${compact(pass.output_tokens)} |`);
  }
  return rows.join("\n");
}

function reviewDetails(outcome: Outcome, coverage: Outcome["coverage"], context: SummaryContext) {
  const { target, base, previous } = context;
  const rows = [
    "| Review | Details |", "| --- | --- |",
    `| Reviewed | ${short(target.head)} against ${short(base)} |`,
    `| Engine | ${prose(outcome.engine)}${outcome.model ? `, model ${prose(outcome.model)}` : ""} |`,
  ];
  if (context.push?.details) rows.push(`| History | ${context.push.details} |`);
  if (coverage) {
    const { reviewed_files, selected_files, all_changed_files, status } = coverage;
    rows.push(`| Coverage | ${reviewed_files} of ${selected_files} selected files reviewed (${all_changed_files} changed), ${status} |`);
  }
  if (outcome.status === "complete" && (!context.push || coverage)) {
    const verify = outcome.verify_ran ? `${outcome.dropped} dropped by the verify pass` : "not run (no findings)";
    rows.push(`| Verify | ${verify} |`);
  }
  if (outcome.walkthrough === null) rows.push("| Walkthrough | Unavailable for this review. |");
  if (outcome.usage.length) rows.push("", tokenUsage(outcome, previous, target.head, context.savedLayout?.recheck ?? outcome.recheck_ran));
  return fold("<b>Review details</b>", rows.join("\n"));
}

export const reviewLayout = {
  blocks, short, pathCode, prose, unlinked, fold, headline, reviewCoverage, walkthroughSections, findingSections, promptForAgent, files, reviewDetails,
};

export class SummaryTooLarge extends Error {}

export const refreshTooLarge = "Triage refresh is unavailable on this PR: the review state is too large";

function summaryHeader(state: FindingsState | null, scoped: boolean, marker: string) {
  const mark = `${summaryMarker}\n`;
  if (!state) return { header: mark, refreshNotice: "" };
  const render = (snapshot: FindingsState) => mark + renderState(snapshot) + "\n";
  // This reason describes only the current rendering, even on a carried review.
  const { refresh_unavailable, ...current } = scoped ? state : withoutCompactHistory(state);
  /** The state that keeps the most fixed history within `limit`. With too many open findings it still exceeds it. */
  const fit = (limit: number): FindingsState => {
    if (render(current).length <= limit) return current;
    const { compact_fixed = [], ...rest } = current as FindingsState;
    const findings = rest.findings.filter(item => item.status !== "fixed");
    if (!scoped || (!compact_fixed.length && findings.length === rest.findings.length)) return { ...rest, findings };
    const fixed = rest.findings.filter(item => item.status === "fixed")
      .map(({ key, path }) => ({ key, path, status: "fixed" as const }));
    const compact = { ...rest, findings, compact_fixed: [...compact_fixed, ...fixed] };
    // Even summary-only fixes must leave evidence when their keys no longer fit.
    return render(compact).length <= limit ? compact : { ...rest, findings, incomplete_baseline: true };
  };
  const budget = commentLimit - 1000;
  const beside = render(fit(budget - marker.length));
  if (beside.length + marker.length <= budget) return { header: beside + marker, refreshNotice: "" };
  // Without the marker there is room for more history, so don't drop what only the marker pushed out.
  const alone = fit(budget);
  if (render(alone).length > budget) throw new SummaryTooLarge("open findings exceed GitHub's summary comment limit");
  // Spend part of the visible reserve on the reason, never the open finding budget.
  return { header: render({ ...alone, refresh_unavailable: "state-too-large" }), refreshNotice: refreshTooLarge };
}

// The state owns the findings. Save only the remaining display inputs, never the
// change (which includes the PR description, checkout and git environment).
type Layout = {
  mergeBase: string;
  setupPaths: string[];
  placementRejected: boolean;
  inlineKeys: string[];
  recheck: boolean;
  interactionCount?: number;
};
type SummaryInputs = Pick<Outcome, "engine" | "model" | "review_fallback" | "verify_model" | "verify_fallback" | "verify_ran" | "dropped" | "selection" | "coverage" | "usage" | "walkthrough">;

function refreshMarker(outcome: Outcome, coverage: Outcome["coverage"], layout: Layout, notices: string[]) {
  const { engine, model, verify_ran, dropped, selection, usage, walkthrough } = outcome;
  const selected = new Set(selection?.selected.map(item => item.path));
  // Keep only displayable fields. In particular, the model can report unrelated
  // paths or extra fields in coverage that never appear in the Files fold.
  const skipped = coverage?.skipped?.filter(item => selected.has(item.path)).map(({ path, reason }) => ({ path, reason }));
  const changes = walkthrough?.changes.map(row => ({ ...row, files: row.files.filter(path => selected.has(path)) }));
  const linked = new Set(changes?.flatMap(row => row.files));
  for (const item of outcome.state?.findings ?? []) linked.add(item.path);
  for (const item of skipped ?? []) linked.add(item.path);
  const inputs: SummaryInputs = {
    engine, model, verify_ran, dropped,
    ...(outcome.review_fallback && { review_fallback: outcome.review_fallback }),
    ...(outcome.verify_model && { verify_model: outcome.verify_model }),
    ...(outcome.verify_fallback && { verify_fallback: outcome.verify_fallback }),
    selection: selection && { selected: selection.selected.filter(item => linked.has(item.path)), leftOut: selection.leftOut },
    coverage: coverage && {
      status: coverage.status, all_changed_files: coverage.all_changed_files,
      selected_files: coverage.selected_files, reviewed_files: coverage.reviewed_files,
      ...(skipped && { skipped }), ...(coverage.context_limits && { context_limits: coverage.context_limits }),
    },
    usage, ...(walkthrough && changes ? { walkthrough: { ...walkthrough, changes } } : { walkthrough: null }),
  };
  const data = new TextEncoder().encode(JSON.stringify({ inputs, layout, notices })).toBase64();
  return `<!-- trunkr:refresh-v1 ${data} -->\n`;
}

/** Only read this from a verified summary, directly after its versioned state. */
export function readRefreshInputs(body: string) {
  const data = /^<!-- trunkr:refresh-v1 ([A-Za-z0-9+/=]+) -->$/.exec(body.split("\n", 3)[2] ?? "")?.[1];
  if (!data) return null;
  try {
    const { inputs, layout, notices } = JSON.parse(new TextDecoder().decode(Uint8Array.fromBase64(data))) as { inputs: SummaryInputs; layout: Layout; notices: string[] };
    if (!inputs || !Array.isArray(notices) || !Array.isArray(layout.setupPaths) || !Array.isArray(layout.inlineKeys) || !/^[0-9a-f]{40}$/.test(layout.mergeBase)) return null;
    return { inputs, layout, notices };
  } catch {
    return null;
  }
}

export function prSummary(outcome: Outcome, context: SummaryContext): string {
  const { target, base, previous, change } = context;
  const repo = `https://github.com/${target.repo}`;
  // Reserve space for the visible sentence even when state occupies all but 1,000 characters.
  // Treat an oversized sentence as invalid before it can crowd out any review sections.
  if (outcome.walkthrough && prose(outcome.walkthrough.summary).length > 512) outcome = { ...outcome, walkthrough: null };
  const coverage = context.savedLayout ? outcome.coverage : reviewCoverage(outcome, change);
  const carried = outcome.status === "complete" && outcome.state?.review === "carried" && outcome.state.carried_from;
  const interaction = outcome.status === "complete" && outcome.state?.review === "interaction" && outcome.state.scope;
  const count = context.savedLayout?.interactionCount ?? outcome.since?.new ?? 0;
  const title = carried
    ? blocks(headline(outcome, coverage), `Carried forward from ${short(carried)}: patch unchanged, nothing relevant landed on main`)
    : interaction
      ? blocks(headline(outcome, coverage), `Interaction review after rebase: ${interaction.triggers.join(", ")}; ${count} new finding${count === 1 ? "" : "s"}`)
      : headline(outcome, coverage);
  const layout = context.savedLayout ?? {
    mergeBase: change?.mergeBase ?? base,
    setupPaths: [...new Set(change?.paths.flatMap(({ path, from }) => [path, ...(from ? [from] : [])]).filter(isSetupPath))],
    placementRejected: context.placementRejected ?? false,
    inlineKeys: [...context.inlineKeys].sort(),
    ...(interaction && { interactionCount: count }),
    recheck: outcome.recheck_ran ?? (outcome.usage.length > 0 && ranRecheck(previous, target.head)),
  };
  const marker = context.triageState && outcome.status === "complete" && outcome.state
    ? refreshMarker(outcome, coverage, layout, context.notices ?? []) : "";
  const { header, refreshNotice } = summaryHeader(outcome.state ?? previous, !!context.scoped, marker);
  const paths = layout.setupPaths;
  const setup = paths.length ? `> [!IMPORTANT]\n> **Review setup changed**\n>\n${paths.map((path) => `> - ${pathCode(path)}`).join("\n")}` : "";
  const rejected = layout.placementRejected ? "**Warning:** GitHub rejected the inline locations. The verified findings are listed below." : "";
  const footer = `<sub>Advisory only: trunkr never approves or blocks. Reviewed ${short(target.head)} against ${short(base)}.</sub>`;
  const since = outcome.status === "complete" && outcome.since;
  const delta = since ? `**${since.new}** new · **${since.stillOpen}** still open · **${since.fixed}** fixed since [${short(since.head)}](${repo}/commit/${since.head})` : "";
  const { tables, outsideDetails, details, fixed } = findingSections(outcome, context, repo);
  const resolved = outcome.state?.findings.filter(item => item.status === "tracked" || item.status === "declined") ?? [];
  const resolutions = resolved.length ? fold(`<b>Resolved findings</b> (${resolved.length})`,
    resolved.map(item => `- ${prose(item.title)} · ${where(item, repo, target.head)} · ${resolution(item)}`).join("\n")) : "";
  const sections = {
    title, refreshNotice, setup, rejected, notices: context.notices?.join("\n\n") ?? "", delta, ...walkthroughSections(outcome, repo, target.head, layout), tables, outsideDetails, details, fixed, resolutions, prompt: promptForAgent(outcome.findings, target.head, true),
    files: files(outcome, coverage), review: carried ? "" : reviewDetails(outcome, coverage, context), notice: "", footer,
  };
  const render = () => header + blocks(...Object.values(sections)) + "\n";
  // Drop complete sections, never slice through Markdown, HTML or state.
  for (const key of ["walkthrough", "files", "prompt", "outsideDetails", "details", "fixed", "review", "tables", "delta", "resolutions", "notices"] as const) {
    const body = render();
    if (body.length <= commentLimit) return body;
    if (sections[key]) {
      sections[key] = "";
      sections.notice = "Some review details exceed GitHub's limit.";
    }
  }
  if (setup) sections.setup = "> [!IMPORTANT]\n> **Review setup changed**";
  if (render().length > commentLimit) {
    if (marker) {
      // Keep the score, alert and walkthrough sentence even at the open-state limit.
      if (rejected) sections.rejected = "**Warning:** GitHub rejected inline comments.";
      sections.title = headline(outcome, coverage, true);
    } else {
      sections.title = interruptedReview(outcome.status === "stopped" ? "stopped" : "failed", "The reason exceeds GitHub's limit.");
    }
  }
  return render();
}

/** Dry runs and replays show the inline comments alongside the summary without posting them. */
export function previewWithInline(summary: string, inline: ReadonlyMap<string, InlineComment>): string {
  return summary + [...inline.values()].map(({ path, line, body }) =>
    `\n### Would post inline at ${pathCode(`${path}:${line}`)}\n\n${body}\n`).join("");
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

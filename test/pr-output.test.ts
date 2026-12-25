import { expect, test } from "bun:test";
import { advance, parseState, renderState, score, type FindingsState, type StateFinding } from "../src/findings.ts";
import type { Outcome } from "../src/format.ts";
import { inlineBody, prSummary, readRefreshInputs, summaryMarker } from "../src/pr-output.ts";
import type { Finding } from "../src/report.ts";
import { finding } from "./support.ts";

const head = "a".repeat(40);
const base = "b".repeat(40);
const target = { repo: "invented/ledger", head, number: 3 };
const context = { target, base, previous: null, change: null, inlineKeys: new Set<string>() };

function complete(found: Finding[], previous: FindingsState | null = null, fixedKeys = new Set<string>()): Outcome {
  const { open, fixed, since, state } = advance(previous, found, fixedKeys, { head, base });
  const coverage = { status: "complete" as const, all_changed_files: 3, selected_files: 2, reviewed_files: 2 };
  return {
    status: "complete", reason: null, head, base, engine: "fake", model: "example",
    findings: open, fixed, since, state, fix_count: 0, verify_ran: true, dropped: 2, score: score(open, coverage), coverage,
    selection: { selected: [{ path: "src/app.ts", status: "M" }, { path: "src/lib.ts", status: "A" }],
      leftOut: [{ path: "assets/icon.png", reason: "binary" }] },
    snapshot: null, usage: [], timings: [],
  };
}

// Check nesting as well as counts, including the blank lines GFM needs inside details.
function structural(body: string) {
  const stack: string[] = [];
  for (const [tag, name] of body.matchAll(/<\/?(details|summary|sub|b|i)(?: open)?>/g)) {
    if (tag.startsWith("</")) expect(stack.pop()).toBe(name);
    else stack.push(name!);
  }
  expect(stack).toEqual([]);
  expect(body).not.toMatch(/<\/summary>(?!\n\n)/);
  expect(body.length).toBeLessThanOrEqual(65_536);
  return body.replace(/^<!-- .* -->\n/gm, "");
}

test("clean review has a single TIP, compact run details and short footer", () => {
  const body = structural(prSummary(complete([]), context));
  expect(body).toContain("## trunkr review · Confidence 5/5\n\n> [!TIP]\n> No open findings.");
  expect(body).not.toContain("Finding | Where");
  expect(body).not.toContain("Prompt for AI agents");
  expect(body).toContain("<details><summary><b>Files</b> · 2 reviewed · 1 left out</summary>");
  expect(body).toContain("2 reviewed, no findings");
  expect(body).toContain("- `assets/icon.png`: binary");
  expect(body).toContain("<details><summary><b>Review details</b></summary>\n\n|");
  expect(body).toContain("| Coverage | 2 of 2 selected files reviewed (3 changed), complete |");
  expect(body).toContain("| Verify | 2 dropped by the verify pass |");
  expect(body.trimEnd().endsWith("<sub>Advisory only: trunkr never approves or blocks. Reviewed `aaaaaaa` against `bbbbbbb`.</sub>")).toBe(true);
  expect(body).not.toContain(head);
});

test("a clean review with no exclusions or candidates omits empty counts and reports skipped verification", () => {
  const outcome = complete([]);
  outcome.selection!.leftOut = [];
  outcome.coverage!.all_changed_files = 2;
  outcome.verify_ran = false;
  outcome.dropped = 0;
  const body = structural(prSummary(outcome, context));
  expect(body).toContain("<summary><b>Files</b> · 2 reviewed</summary>\n\n2 reviewed, no findings");
  expect(body).toContain("| Verify | not run (no findings) |");
});

test("medium, low and notes have folds, linked tables and one numbered prompt", () => {
  const body = structural(prSummary(complete([
    finding({ tier: "note", title: "Rare case" }),
    finding({ severity: "low", title: "One extra count" }),
    finding({ severity: "medium", title: "Boundary", operation: "Adds one.", suggestion: "Clamp the sum." }),
    finding({ severity: "medium", title: "Missing guard", path: "lib/next/a #b(1).ts", start_line: 9, end_line: 12 }),
  ]), context));
  expect(body).toContain("> [!WARNING]\n> **2 medium findings to act on.** Tests not run.");
  expect(body).toContain("| | Finding | Where |");
  expect(body).toContain("| 🟡&nbsp;**Medium** | Boundary <sub>correctness</sub> |");
  expect(body).toContain("[`next/a #b(1).ts:9`](https://github.com/invented/ledger/blob/" + head + "/lib/next/a%20%23b%281%29.ts#L9-L12)");
  expect(body).toMatch(/💬 Notes and low findings \(2\)<\/summary>\n\n\| \| Finding \| Where \|[^]*⚪&nbsp;\*\*Low\*\*[^]*💬&nbsp;\*\*Note\*\*/);
  expect(body).toContain("<summary>🟡 <b>Medium</b> · Boundary</summary>\n\n**When.**");
  expect(body).not.toContain("outside the diff");
  expect(body.match(/\*\*When\.\*\*/g)?.length).toBe(4);
  expect(body).toContain("**Suggested fix.** Clamp the sum.");
  expect(body).toContain("<summary><b>Prompt for AI agents</b> · all open findings</summary>\n\n```text");
  expect(body).toContain("Verify each finding against the current code at aaaaaaa and fix only those that still hold.");
  expect(body).toContain("Adds one. the total is wrong. Clamp the sum.");
  expect(body).toContain("4. src/app.ts:1");
  expect(body).toContain("1 more reviewed, no findings");
  expect(body).toContain("3 findings · 🟡 **Medium**");
});

test("a high note and a low fix only merit NOTE", () => {
  const body = structural(prSummary(complete([finding({ tier: "note" }), finding({ severity: "low", title: "Low" })]), context));
  expect(body).toContain("> [!NOTE]");
  expect(body).not.toContain("🟠");
});

test("delta uses stable keys, separate verify passes and the previous commit", () => {
  const previous = { ...complete([finding()]).state!, head: "d".repeat(40) };
  const outcome = complete([finding(), finding({ title: "Race", category: "concurrency", severity: "critical" })], previous);
  const tokens = { input_tokens: 58423, cached_input_tokens: 20, output_tokens: 500, reasoning_output_tokens: 0 };
  outcome.usage = [{ pass: "review", ...tokens }, { pass: "verify", ...tokens }, { pass: "verify", ...tokens }];
  const body = structural(prSummary(outcome, { ...context, previous }));
  expect(body).toContain("**1** new · **1** still open · **0** fixed since [`ddddddd`](https://github.com/invented/ledger/commit/" + previous.head + ")");
  expect(body).toContain("🔴&nbsp;**Critical** | **new** Race");
  expect(body).toContain("🟠&nbsp;**High** | Off by one");
  expect(body).toContain("| Pass | Input | Cached | Output |");
  for (const pass of ["Review", "Recheck", "Verify"]) expect(body).toContain(`| ${pass} | 58.4k | 20 | 500 |`);
});

test("all fixed opens the fixed list with plain titles and no severity", () => {
  const previous = { ...complete([finding()]).state!, head: "d".repeat(40) };
  const outcome = complete([], previous, new Set([previous.findings[0]!.key]));
  const body = structural(prSummary(outcome, { ...context, previous }));
  expect(body).toContain("<details open><summary>✅ <b>Fixed since the last review</b> (1)</summary>");
  expect(body).toContain("- Off by one in the counter · [`src/app.ts:1`]");
  expect(body).toContain(" · fixed in `aaaaaaa`");
  expect(body).not.toContain("🟠");
  expect(body).toContain("No open findings.");
});

for (const status of ["failed", "stopped"] as const) {
  test(`${status} shows a CAUTION with the reason and no score`, () => {
    const body = structural(prSummary({ ...complete([]), status, reason: "Engine unavailable" }, context));
    expect(body).toContain("## trunkr review\n\n> [!CAUTION]");
    expect(body).toContain("Engine unavailable");
    expect(body).not.toContain("Confidence");
    expect(body).not.toContain("No open findings");
  });
}

test("inline uses certainty, optional TIP and a plain suggestion inside the fixed collapse", () => {
  const issue = complete([finding({ category: "concurrency", suggestion: "Lock first." })]).state!.findings[0]!;
  const open = structural(inlineBody(issue, head, base));
  expect(open).toContain("🟠 **High** · Concurrency · <sub>certainty high</sub>\n\n### Off by one");
  expect(open).toMatch(/\*\*When\.\*\*[^]*\*\*What happens\.\*\*[^]*\*\*Why it matters\.\*\*[^]*> \[!TIP\]\n> \*\*Suggested fix\.\*\* Lock first\./);
  expect(open).toContain("<sub>trunkr · reviewed at `aaaaaaa`</sub>");
  expect(structural(inlineBody({ ...issue, suggestion: "" }, head, base))).not.toContain("[!TIP]");
  const fixed: StateFinding = { ...issue, status: "fixed", fixed_in: head };
  const body = structural(inlineBody(fixed, head, base));
  expect(body).toContain("✅ **Fixed in `aaaaaaa`** · was High: Off by one in the counter\n\n<details><summary>Original finding</summary>");
  expect(body).toContain("\n\n**Suggested fix.** Lock first.");
  expect(body).not.toContain("[!TIP]");
});

test("model text cannot inject markers, mentions, tags, fences or table rows", () => {
  const text = "<script> </details> @user --> `name` |\n```\n<!-- trunkr:summary -->";
  const outcome = complete([finding({ title: text, input: text, operation: text, consequence: text, suggestion: text })]);
  for (const body of [prSummary(outcome, context), inlineBody(outcome.state!.findings[0]!, head, base)]) {
    expect(parseState(body)).toEqual(outcome.state);
    const visible = structural(body);
    expect(visible).not.toMatch(/<script>|@user|-->|<!--/);
    expect(visible).toContain("&lt;script");
    // GitHub decodes entities before linking mentions, even inside a summary tag.
    expect(visible.replaceAll("&#64;", "@")).not.toContain("@user");
    expect(visible.match(/^`{3,}/gm)?.length).toBe(2);
    expect(visible).not.toContain(" |\n```");
  }
});

test("balanced code spans in model text render as inert code", () => {
  const text = "Call `tokenInfo(a | b)` before `<script>@user` or `*a* [b](c)`, see #12, and keep a stray ` tick";
  const outcome = complete([finding({ title: text, input: text, operation: text, consequence: text, suggestion: text })]);
  for (const body of [prSummary(outcome, context), inlineBody(outcome.state!.findings[0]!, head, base)]) {
    const visible = structural(body);
    expect(visible).toContain("<code>tokenInfo(a &#124; b)</code>");
    expect(visible).toContain("<code>&lt;script&gt;&#64;user</code>");
    expect(visible).toContain("<code>&#42;a&#42; &#91;b&#93;(c)</code>");
    expect(visible).toContain("see #\u200b12,");
    expect(visible).toContain("keep a stray &#96; tick");
    expect(visible).not.toMatch(/<script>|@user/);
  }
});

test("a file name with backticks shows as one code element", () => {
  const body = structural(prSummary(complete([finding({ path: "src/`x`.ts" })]), context));
  expect(body).toContain("<code>\"src/&#96;x&#96;.ts\"</code>");
  expect(body).not.toMatch(/<code>[^<]*<code>/);
});

test("large reviews keep every finding, then shed Files, prompt and detail folds in order", () => {
  const many = complete(Array.from({ length: 35 }, (_, n) => finding({ title: `Finding ${n}`, start_line: n + 1, end_line: n + 1 })));
  expect(structural(prSummary(many, context)).match(/\| 🟠&nbsp;\*\*High\*\* \|/g)?.length).toBe(35);
  const bigFiles = complete([finding()]);
  bigFiles.selection!.leftOut.push({ path: "x".repeat(66_000), reason: "binary" });
  for (const [outcome, prompt, details] of [
    [bigFiles, true, true],
    [complete([finding({ input: "x".repeat(24_000) })]), false, true],
    [complete([finding({ input: "x".repeat(36_000) })]), false, false],
  ] as const) {
    const body = prSummary(outcome, context);
    expect(parseState(body)).toEqual(outcome.state);
    const visible = structural(body);
    expect(visible).not.toContain("<b>Files</b>");
    expect(visible.includes("Prompt for AI agents")).toBe(prompt);
    expect(visible.includes("(outside the diff)")).toBe(details);
    expect(visible).toContain("🟠&nbsp;**High**");
    expect(visible).toContain("Advisory only");
  }
});

test("shrinking outside-the-diff explanations keeps summary-only findings when they fit", () => {
  const outcome = complete([finding({ input: "x".repeat(35_000) }), finding({ severity: "medium", title: "Missed guard" })]);
  const body = structural(prSummary(outcome, context));
  expect(body).not.toContain("(outside the diff)");
  expect(body).toContain("<summary>🟡 <b>Medium</b> · Missed guard</summary>");
});

test("a failed full review omits scoped history even when it reuses a previous summary", () => {
  const previous = complete([]).state!;
  previous.compact_fixed = [{ key: "111111111111", status: "fixed", path: "src/app.ts" }];
  previous.incomplete_baseline = true;
  const failed = { ...complete([]), status: "failed" as const, state: null, reason: "Engine unavailable" };
  expect(parseState(prSummary(failed, { ...context, previous }))).toEqual(complete([]).state);
});

test("full mode without triage preserves the v0.0.12 summary bytes near the limit", () => {
  const outcome = complete([finding()]);
  outcome.state!.findings.push({ ...outcome.state!.findings[0]!, key: "111111111111", status: "fixed",
    fixed_in: head, input: "x".repeat(63_000) });
  const body = prSummary(outcome, { ...context, scoped: false, triageState: false });
  expect(parseState(body)?.findings.length).toBe(2);
  expect(new Bun.CryptoHasher("sha256").update(body).digest("hex")).toBe("d74bdeae0299987fb88ae3906d67442947ab6ad422906ed162566014a4481fa3");
});

test("scoped history yields to the marker before sacrificing refresh", () => {
  const outcome = complete([finding()]);
  const state = outcome.state!;
  state.findings[0]!.bucket = "act";
  state.compact_fixed = [{ key: "111111111111", status: "fixed", path: "x".repeat(63_700) }];
  outcome.selection!.leftOut.push({ path: "y".repeat(1_000), reason: "binary" });
  const body = prSummary(outcome, { ...context, scoped: true, triageState: true });
  structural(body);
  expect(!!readRefreshInputs(body)).toBe(true);
  expect(parseState(body)?.compact_fixed).toBe(undefined);
  expect(parseState(body)?.incomplete_baseline).toBe(true);
});

test("an oversized marker leaves the full open state budget and a visible reason", () => {
  const outcome = complete([finding()]);
  const state = outcome.state!;
  state.findings[0]!.bucket = "act";
  const header = summaryMarker + "\n" + renderState(state) + "\n";
  state.findings[0]!.input += "x".repeat(65_536 - 1000 - header.length);
  outcome.walkthrough = { summary: "w".repeat(512), changes: [] };
  outcome.verify_model = "backup";
  outcome.verify_fallback = { primary: "p".repeat(100), status: "503" };
  const body = prSummary(outcome, {
    ...context, triageState: true, notices: ["y".repeat(2_000)], placementRejected: true,
    savedLayout: { mergeBase: base, setupPaths: ["AGENTS.md"], placementRejected: true, inlineKeys: [], recheck: false },
  });
  const visible = structural(body);
  expect(readRefreshInputs(body)).toBe(null);
  expect(visible).toContain("Triage refresh is unavailable on this PR: the review state is too large");
  expect(visible).toContain(outcome.walkthrough.summary);
  expect(visible).not.toContain("Failed");
  expect(visible).toContain("GitHub rejected inline comments");
  expect(visible).toContain("## trunkr review · Confidence 2/5\n\n> [!CAUTION]");
  expect(parseState(body)).toEqual({ ...state, refresh_unavailable: "state-too-large" });
  outcome.state = parseState(body)!;
  outcome.state.findings[0]!.input = "small";
  const next = prSummary(outcome, { ...context, triageState: true });
  expect(!!readRefreshInputs(next)).toBe(true);
  expect(next).not.toContain("refresh_unavailable");
});

test("a refresh marker that can't fit does not cost the summary its fixed history", () => {
  const outcome = complete([finding()]);
  const state = outcome.state!;
  const [open] = state.findings as [typeof state.findings[number]];
  open.bucket = "act";
  const compact_fixed = ["a", "b", "c"].map(letter => ({ key: letter.repeat(12), status: "fixed" as const, path: "src/app.ts" }));
  outcome.state = { ...state, compact_fixed };
  // Room for the open finding and the fixed keys, but not for the marker too.
  open.input += "x".repeat(65_536 - 1000 - (summaryMarker + "\n" + renderState(outcome.state) + "\n").length);
  const body = prSummary(outcome, { ...context, triageState: true, scoped: true });
  expect(readRefreshInputs(body)).toBe(null);
  expect(parseState(body)).toEqual({ ...outcome.state, refresh_unavailable: "state-too-large" });
});

test("full review keeps the entire open finding budget when dropping fixed history", () => {
  const outcome = complete([finding({ input: "x" })]);
  const state = outcome.state!;
  const header = summaryMarker + "\n" + renderState(state) + "\n";
  state.findings[0]!.input += "x".repeat(65_536 - 1000 - header.length);
  const expected = prSummary(outcome, context);
  state.findings.push({ ...state.findings[0]!, key: "111111111111", status: "fixed", fixed_in: head });
  expect(prSummary(outcome, context)).toBe(expected);
});

test("a large original inline body can still be marked fixed within the limit", () => {
  const original = complete([finding({ input: "x".repeat(24_000) })]).state!;
  const item = { ...original.findings[0]!, status: "fixed" as const, fixed_in: head };
  const body = inlineBody(item, head, base, original);
  expect(parseState(body)?.findings[0]).toEqual(item);
  expect(structural(body)).toContain("✅ **Fixed in `aaaaaaa`**");
  expect(body).not.toContain("Prompt for AI agents");
});

test("the copyable text block preserves comparisons and generic types", () => {
  const outcome = complete([finding({ input: "n < 0", operation: "Returns List<T> if a<b.", suggestion: "Check n >= 0." })]);
  for (const body of [prSummary(outcome, context), inlineBody(outcome.state!.findings[0]!, head, base)]) {
    const prompt = structural(body).split("```text\n")[1]!;
    expect(prompt).toContain("n < 0. Returns List<T> if a<b.");
    expect(prompt).toContain("Check n >= 0.");
  }
});

const walkthrough = {
  summary: "Groups invoices by account.",
  changes: [{ area: "Billing", files: ["src/billing/a #1.ts", "b.ts", "c.ts", "d.ts", "e.ts"], what: "Groups the rows." }],
  flow: "flowchart LR\n  A[Read invoices] --> B[Group rows] --> C[Print]",
};

test("walkthrough follows the delta, precedes findings and labels its own tokens", () => {
  const previous = { ...complete([finding()]).state!, head: "c".repeat(40) };
  const outcome = complete([finding()], previous);
  const tokens = { input_tokens: 1300, cached_input_tokens: 50, output_tokens: 47, reasoning_output_tokens: 0 };
  outcome.usage = [{ pass: "walkthrough", ...tokens }, { pass: "verify", ...tokens }];
  outcome.walkthrough = walkthrough;
  for (const path of walkthrough.changes[0]!.files) outcome.selection!.selected.push({ path, status: "M" });
  const body = structural(prSummary(outcome, { ...context, previous }));
  expect(body).toMatch(/fixed since [^]*\*\*What this PR does\.\*\* Groups invoices by account\.[^]*<details><summary><b>Walkthrough<\/b> · 1 area<\/summary>\n\n\| Area \| Files \| What changed \|[^]*\| \| Finding \| Where \|/);
  expect(body).toContain("| Billing | [`src/billing/a #1.ts`](https://github.com/invented/ledger/blob/" + head + "/src/billing/a%20%231.ts)");
  expect(body).toContain("+2 more | Groups the rows. |");
  expect(body).not.toContain("d.ts");
  expect(body).toContain("```mermaid\n" + walkthrough.flow + "\n```\n\n</details>");
  for (const label of ["Walkthrough", "Recheck"]) expect(body).toContain(`| ${label} | 1.3k | 50 | 47 |`);
});

test("all walkthrough fields are literal and unsafe Mermaid cannot break out of the fold", () => {
  const text = "</details> @user |\n``` <script> [x](bad) <!-- trunkr:state -->";
  const outcome = complete([]);
  outcome.selection!.selected.push({ path: text, status: "A" });
  outcome.walkthrough = { summary: text, changes: [{ area: text, what: text, files: [text] }], flow: "flowchart TD\nA --> B\n```\n" + text };
  const body = prSummary(outcome, context);
  expect(parseState(body)).toEqual(outcome.state);
  const visible = structural(body);
  expect(visible.replaceAll("&#64;", "@")).not.toMatch(/@user|<script>|-->|<!--|\[x\]|\x60\x60\x60/);
  expect(visible).toContain("&lt;/details&gt;");
});

test("the walkthrough fold goes before Files and its visible sentence survives both cuts", () => {
  const outcome = complete([]);
  outcome.walkthrough = { ...walkthrough, changes: [{ area: "A", files: ["app.ts"], what: "a".repeat(66_000) }] };
  for (const bigFiles of [false, true]) {
    if (bigFiles) outcome.selection!.leftOut.push({ path: "x".repeat(66_000), reason: "binary" });
    const body = prSummary(outcome, context);
    const visible = structural(body);
    expect(parseState(body)).toEqual(outcome.state);
    expect(visible).toContain("**What this PR does.** " + walkthrough.summary);
    expect(visible).not.toContain("<b>Walkthrough</b>");
    expect(visible.includes("<b>Files</b>")).toBe(!bigFiles);
  }
});

test("an oversized walkthrough sentence cannot displace the review", () => {
  const outcome = complete([finding()]);
  outcome.walkthrough = { ...walkthrough, summary: "@".repeat(70_000) };
  const visible = structural(prSummary(outcome, context));
  expect(visible).toContain("| Walkthrough | Unavailable");
  expect(visible).toContain("Off by one");
  expect(visible).toContain("<b>Files</b>");
});

test("walkthrough links only selected files and pins deletions to the merge base", () => {
  const outcome = complete([]);
  const mergeBase = "c".repeat(40);
  const change = { repo: target.repo, checkout: null, head, base, mergeBase, policyCommit: base, paths: [],
    text: { body: "", origin: "unavailable" as const }, git: { GIT_DIR: "", GIT_ATTR_SOURCE: base } };
  outcome.selection!.selected.push({ path: "removed.ts", status: "D" });
  const row = { area: "Cleanup", what: "Drops obsolete code.", files: ["removed.ts", "src/app.ts"] };
  outcome.walkthrough = { ...walkthrough, changes: [row] };
  const visible = structural(prSummary(outcome, { ...context, change }));
  expect(visible).toContain(`/blob/${mergeBase}/removed.ts)`);
  expect(visible).toContain(`/blob/${head}/src/app.ts)`);
  for (const path of ["../../../../unrelated/project", "assets/icon.png", "invented.ts"]) {
    outcome.walkthrough = { ...walkthrough, changes: [{ ...row, files: [path] }] };
    expect(prSummary(outcome, { ...context, change })).not.toContain(`/blob/${head}/${path})`);
  }
});

test("resolved findings have a separate fold, escaped reasons and durable state even when fixed history must shrink", () => {
  const outcome = complete([]);
  const state = outcome.state!;
  const declined: StateFinding = {
    ...complete([finding()]).state!.findings[0]!, status: "declined", bucket: "consider",
    resolved_by: { login: "river", databaseId: 21 }, resolved_at: "2026-11-01T00:00:00Z",
    comment_url: "https://github.com/invented/ledger/pull/3#issuecomment-20",
    reason: "Not applicable --> </details> @octo #33",
  };
  const fixed: StateFinding = {
    ...complete([finding({ title: "Closed", input: "x".repeat(65_000) })]).state!.findings[0]!,
    status: "fixed", bucket: "consider", fixed_in: head,
  };
  state.findings = [declined, fixed];
  const body = prSummary(outcome, context);
  expect(parseState(body)?.findings).toEqual([declined]);
  const visible = structural(body);
  expect(visible).toContain("<details><summary><b>Resolved findings</b> (1)</summary>");
  expect(visible).toContain("declined by river");
  expect(visible).not.toMatch(/-->|@octo|#33|Prompt for AI agents|Finding \| Where/);
});

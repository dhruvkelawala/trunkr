import { expect, test } from "bun:test";
import { advance, parseState, score, type FindingsState, type StateFinding } from "../src/findings.ts";
import type { Outcome } from "../src/format.ts";
import { inlineBody, prSummary } from "../src/pr-output.ts";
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
    findings: open, fixed, since, state, fix_count: 0, dropped: 2, score: score(open, coverage), coverage,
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
  expect(body).toContain("2 more reviewed, no findings");
  expect(body).toContain("- `assets/icon.png`: binary");
  expect(body).toContain("<details><summary><b>Review details</b></summary>\n\n|");
  expect(body).toContain("| Coverage | 2 of 2 selected files reviewed (3 changed), complete |");
  expect(body).toContain("| Verify | 2 dropped by the verify pass |");
  expect(body.trimEnd().endsWith("<sub>Advisory only: trunkr never approves or blocks. Reviewed `aaaaaaa` against `bbbbbbb`.</sub>")).toBe(true);
  expect(body).not.toContain(head);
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

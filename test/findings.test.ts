import { describe, expect, test } from "bun:test";
import { advance, findingKey, matchFindings, pairsToCompare, parseState, renderState, score, trustedState, type FindingsState } from "../src/findings.ts";
import { finding } from "./support.ts";

const sha = (digit: string) => digit.repeat(40);
const keyed = (overrides: Parameters<typeof finding>[0] = {}) => {
  const value = finding(overrides);
  return { ...value, tier: value.tier ?? "fix", key: findingKey(value) };
};

describe("finding keys", () => {
  test("depend only on path, category and the title's words", () => {
    const key = findingKey(finding());
    expect(key).toMatch(/^[0-9a-f]{12}$/);
    expect(findingKey(finding({ title: "  off-by-one IN the counter! ", start_line: 40, severity: "low", consequence: "other" }))).toBe(
      findingKey(finding({ title: "off by one in the counter" })),
    );
    expect(findingKey(finding({ path: "src/other.ts" }))).not.toBe(key);
    expect(findingKey(finding({ category: "security" }))).not.toBe(key);
    expect(findingKey(finding({ title: "Counter overflows" }))).not.toBe(key);
  });
});

describe("matching new findings to earlier ones", () => {
  test("pairs by key first, then by the nearest line within 15 on the same path and category", () => {
    const earlier = [
      keyed({ title: "Same title", start_line: 100, end_line: 100 }),
      keyed({ title: "Renamed later", start_line: 10, end_line: 12 }),
      keyed({ title: "Too far", start_line: 200, end_line: 200 }),
      keyed({ title: "Other category", category: "security", start_line: 50, end_line: 50 }),
    ];
    const current = [
      finding({ title: "Same title", start_line: 5, end_line: 5 }),
      finding({ title: "A new wording", start_line: 27, end_line: 27 }),
      finding({ title: "Moved too far", start_line: 216, end_line: 216 }),
      finding({ title: "Near but other category", start_line: 50, end_line: 50 }),
    ];

    const { matched, fresh, unmatched } = matchFindings(current, earlier);

    expect(matched.map(({ finding: { title, key } }) => [title, key])).toEqual([
      ["Same title", earlier[0]!.key],
      ["A new wording", earlier[1]!.key],
    ]);
    expect(fresh.map(({ title }) => title)).toEqual(["Moved too far", "Near but other category"]);
    expect(unmatched.map(({ title }) => title)).toEqual(["Too far", "Other category"]);
  });

  test("takes a nearby key only from an earlier finding confirmed as the same problem", () => {
    const earlier = [keyed({ title: "Nearest", start_line: 20, end_line: 20 }), keyed({ title: "Next", start_line: 26, end_line: 26 })];
    const current = [finding({ title: "New", start_line: 21, end_line: 21 })];
    const { comparisons } = matchFindings(current, earlier);
    expect(comparisons.map(pair => pair.earlier.title)).toEqual(["Nearest", "Next"]);

    const keys = (same: typeof comparisons) => matchFindings(current, earlier, 15, undefined, undefined, same).matched.map(({ finding: { key } }) => key);
    expect(keys([])).toEqual([]);
    expect(keys([comparisons[1]!])).toEqual([earlier[1]!.key]);
    expect(keys(comparisons)).toEqual([earlier[0]!.key]);
  });

  test("a repeated key needs confirmation beyond the span, including when lines are unknown", () => {
    const old = keyed({ start_line: 30, end_line: 20 });
    const close = finding({ start_line: 50, end_line: 45, operation: "changed" });
    const far = { ...close, end_line: 46 };
    const { start_line: _start, end_line: _end, ...unlocated } = far;
    const earlier = { version: 1 as const, head: sha("a"), base: sha("b"), findings: [{ ...old, status: "open" as const }] };
    const pairs = pairsToCompare(earlier, [close, far, unlocated], new Set(), true);
    expect(pairs.map(pair => pair.finding)).toEqual([far, unlocated]);
    // Verify can drop the close repeat. Only the confirmed pair may then take its key.
    const at = { head: sha("c"), base: sha("b") };
    const next = advance(earlier, [unlocated, far], new Set(), at, true, false, [pairs[0]!]);
    expect(next.open.find(item => item.start_line === 50)?.key).toBe(old.key);
    expect(next.open.find(item => item.start_line === undefined)?.key).not.toBe(old.key);
    expect(advance(earlier, [far], new Set(), at).since?.new).toBe(1);
  });

  test("a confirmed rewording takes the key when verify drops the exact repeat", () => {
    const at = { head: sha("a"), base: sha("b") };
    const old = keyed({ title: "Labels are not checked", start_line: 20, end_line: 20 });
    const earlier = { version: 1 as const, ...at, findings: [{ ...old, status: "open" as const }] };
    const exact = finding({ title: old.title, start_line: 21, end_line: 21 });
    const reworded = finding({ title: "Unknown labels are accepted", start_line: 22, end_line: 22 });
    const same = pairsToCompare(earlier, [exact, reworded], new Set(), true);
    expect(same.map(pair => pair.finding.title)).toEqual([reworded.title]);

    const keys = (found: typeof exact[]) =>
      advance(earlier, found, new Set(), { ...at, head: sha("c") }, true, false, same).open.map(({ title, key }) => [title, key]);
    expect(keys([reworded])).toEqual([[reworded.title, old.key]]);
    expect(keys([exact, reworded])).toEqual([[exact.title, old.key], [reworded.title, findingKey(reworded)]]);
  });

  test("a confirmed finding does not vouch for a different one with the same title", () => {
    const at = { head: sha("a"), base: sha("b") };
    const declined = keyed({ title: "Labels are not checked", start_line: 20, end_line: 20 });
    const earlier = { version: 1 as const, ...at, findings: [{ ...declined, status: "open" as const }] };
    const repeat = finding({ title: "Missing null check", start_line: 12, end_line: 12 });
    const other = finding({ title: "Missing null check", start_line: 22, end_line: 22, input: "another caller" });
    const same = pairsToCompare(earlier, [repeat, other], new Set(), true).filter(pair => pair.finding === repeat);
    expect(same.length).toBe(1);

    const keyOf = (found: typeof repeat[], line: number) =>
      advance(earlier, found, new Set(), { ...at, head: sha("c") }, true, false, same).open.find(item => item.start_line === line)?.key;
    // Copies, as verify makes them.
    expect(keyOf([{ ...repeat }, { ...other }], 12)).toBe(declined.key);
    expect(keyOf([{ ...repeat }, { ...other }], 22)).not.toBe(declined.key);
    expect(keyOf([{ ...other }], 22)).not.toBe(declined.key);
  });

  test("gives each earlier finding to the nearest new one, and never matches a finding without lines by proximity", () => {
    const earlier = [keyed({ title: "Earlier", start_line: 20, end_line: 20 })];
    const { start_line: _start, end_line: _end, ...noLines } = finding({ title: "No lines" });
    const current = [
      finding({ title: "Farther", start_line: 30, end_line: 30 }),
      finding({ title: "Nearer", start_line: 22, end_line: 24 }),
      noLines,
    ];

    const { matched, fresh } = matchFindings(current, earlier);

    expect(matched.map(({ finding: { title } }) => title)).toEqual(["Nearer"]);
    expect(fresh.map(({ title }) => title)).toEqual(["Farther", "No lines"]);
  });
});

describe("advancing the state", () => {
  test("an exact compact key can reopen on full review without taking a nearby open key", () => {
    const at = { head: sha("a"), base: sha("b") };
    const old = finding();
    const nearby = finding({ title: "Different defect" });
    const earlier = advance(null, [nearby], new Set(), at).state;
    earlier.compact_fixed = [{ key: findingKey(old), path: old.path, status: "fixed" }];
    const next = advance(earlier, [old], new Set(), { ...at, head: sha("c") }, true);
    expect(next.state.compact_fixed).toBe(undefined);
    expect(next.open.map(item => item.key)).toEqual([findingKey(old), findingKey(nearby)]);
  });

  test("gives the same defect reported twice in one file two keys, and the next run matches both", () => {
    const at = { head: sha("a"), base: sha("b") };
    const twice = [finding({ start_line: 10, end_line: 10 }), finding({ start_line: 90, end_line: 90 })];

    const first = advance(null, twice, new Set(), at);
    const keys = first.open.map(({ key }) => key);
    expect(new Set(keys).size).toBe(2);
    expect(keys[0]).toBe(findingKey(twice[0]!));
    const parsed = parseState(renderState(first.state));
    expect(parsed).toEqual(first.state);

    const second = advance(parsed, twice, new Set(), { ...at, head: sha("c") });
    expect(second.open.map(({ key }) => key)).toEqual(keys);
    expect(second.since).toEqual({ head: sha("a"), new: 0, stillOpen: 2, fixed: 0 });
  });
});

describe("hidden state", () => {
  const state = (): FindingsState => ({
    version: 1,
    head: sha("a"),
    base: sha("b"),
    findings: [
      { ...keyed({ title: "Closes the comment --> early", consequence: "<!-- trunkr:state {} --> and --!> too" }), status: "open" },
      { ...keyed({ title: "Fixed one", suggestion: "x > y" }), status: "fixed", fixed_in: sha("c") },
    ],
  });

  test("round-trips through render and parse, with nothing in it able to end the comment", () => {
    const rendered = renderState(state());

    expect(rendered).toMatch(/^<!-- trunkr:state \{.*\} -->$/);
    expect(rendered.slice(0, -4)).not.toMatch(/-->|--!>|<!--.*<!--/);
    expect(parseState(`# Summary\n\n${rendered}\n\nmore text -->`)).toEqual(state());
  });

  test("interaction scope round-trips all triggers and rejects unknown ones", () => {
    const interaction: FindingsState = {
      ...state(), review: "interaction", carried_from: sha("c"), patch_id: "f".repeat(64),
      scope: { triggers: ["overlap", "docs", "trunkr"], files: ["AGENTS.md", "src/lib.ts"] },
    };
    const body = renderState(interaction);
    expect(parseState(body)).toEqual(interaction);
    expect(parseState(body.replace('"trunkr"', '"other"'))?.review).toBe(undefined);
  });

  test("accepts hidden state written before findings had tiers", () => {
    const legacy = renderState(state()).replaceAll('"tier":"fix",', "");
    const parsed = parseState(legacy);
    expect(parsed?.findings.map(({ tier }) => tier)).toEqual(["fix", "fix"]);
  });

  const broken: [string, (value: any) => void][] = [
    ["a short head", (value) => (value.head = "abc123")],
    ["a base that is not hex", (value) => (value.base = "g".repeat(40))],
    ["a fixed finding with a bad fixed_in", (value) => (value.findings[1].fixed_in = `${sha("c")} `)],
    ["a fixed finding without fixed_in", (value) => delete value.findings[1].fixed_in],
    ["an unrecognized bucket", (value) => (value.findings[0].bucket = "skip")],
    ["a fixed finding marked act", (value) => (value.findings[1].bucket = "act")],
    ["a tracked finding without a resolver", (value) => Object.assign(value.findings[0], {
      status: "tracked", bucket: "consider", issue: 42, resolved_at: "2026-11-01T00:00:00Z",
      comment_url: "https://github.com/invented/ledger/pull/3#issuecomment-20",
    })],
    ["an unknown status", (value) => (value.findings[0].status = "filed")],
    ["an open compact finding", value => value.compact_fixed = [{ key: "123456abcdef", status: "open", path: "x.ts" }]],
    ["a compact key also present in full", value => value.compact_fixed = [{ key: value.findings[0].key, status: "fixed", path: "x.ts" }]],
    ["a malformed key", (value) => (value.findings[0].key = "../etc")],
    ["the same key twice", (value) => (value.findings[1].key = value.findings[0].key)],
    ["a finding that breaks the report schema", (value) => (value.findings[0].severity = "urgent")],
    ["an unknown tier", (value) => (value.findings[0].tier = "urgent")],
    ["another version", (value) => (value.version = 2)],
  ];
  for (const [name, breakIt] of broken) {
    test(`is ignored with ${name}`, () => {
      const value = state();
      breakIt(value);
      expect(parseState(renderState(value))).toBe(null);
    });
  }

  test("is ignored when it isn't JSON or there is none", () => {
    expect(parseState("<!-- trunkr:state {not json} -->")).toBe(null);
    expect(parseState("no state here")).toBe(null);
  });

  test("is taken only from trunkr's own writes, never edited by anyone else", () => {
    const self = 41898282;
    const body = `<!-- trunkr:summary -->\n${renderState(state())}`;
    const other = `<!-- trunkr:summary -->\n${renderState({ ...state(), head: sha("d") })}`;

    expect(trustedState([{ body, author: self, editor: null }], self)).toEqual(state());
    expect(trustedState([{ body, author: self, editor: self }], self)).toEqual(state());
    expect(trustedState([{ body, author: 7, editor: null }], self)).toBe(null);
    expect(trustedState([{ body, author: self, editor: 7 }], self)).toBe(null);
    expect(trustedState([{ body, author: null, editor: null }], self)).toBe(null);
    expect(trustedState([{ body: other, author: 7, editor: null }, { body, author: self, editor: null }], self)).toEqual(state());
  });
});

describe("the 0-5 score", () => {
  const complete = { status: "complete" as const, all_changed_files: 3, selected_files: 2, reviewed_files: 2 };

  test("is set by the worst open finding, and capped at 3 when coverage is not complete", () => {
    expect(score([], complete)).toEqual({ score: 5, reason: "No open findings", scope: "Tests not run." });
    expect(score([finding({ severity: "low" }), finding({ severity: "low" })], complete).score).toBe(4);
    expect(score([finding({ severity: "low" }), finding({ severity: "medium" })], complete)).toEqual({
      score: 3,
      reason: "1 medium finding open (2 total)",
      scope: "Tests not run.",
    });
    expect(score([finding({ severity: "high" }), finding({ severity: "high" })], complete).reason).toBe("2 high findings open");
    expect(score([finding({ severity: "critical" }), finding({ severity: "high" })], complete).score).toBe(1);
    expect(score([], { ...complete, reviewed_files: 1 })).toEqual({
      score: 3,
      reason: "No open findings",
      scope: "1 of 2 selected files was not reviewed. Tests not run.",
    });
    expect(score([finding({ severity: "low" })], { ...complete, status: "incomplete" })).toEqual({
      score: 3,
      reason: "1 low finding open",
      scope: "Coverage is incomplete. Tests not run.",
    });
    expect(score([], { ...complete, status: "nothing-selected", selected_files: 0, reviewed_files: 0 })).toEqual({
      score: 3,
      reason: "No reviewable files selected",
      scope: "Tests not run.",
    });
  });

  test("reports full confidence when the only open finding is a note", () => {
    const note = finding({ tier: "note", severity: "high" });
    expect(score([note], complete)).toEqual({ score: 5, reason: "No open fixes", scope: "Tests not run." });
  });
});

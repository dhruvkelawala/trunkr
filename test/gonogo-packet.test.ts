import { describe, expect, test } from "bun:test";
import type { CodexFinding, GateSnapshot } from "../src/gonogo-corpus.ts";
import { buildPacket, pageState, renderPage, toAnswers, type PageAnswers } from "../src/gonogo-packet.ts";
import { score, type TrunkrFinding } from "../src/gonogo-score.ts";

const snap = (id: string, at: string, findings: CodexFinding[], cohort: GateSnapshot["cohort"] = "deciding"): GateSnapshot => ({
  id,
  repo: "owner/app",
  pr: 1,
  head: "a".repeat(40),
  at,
  cohort,
  inferredBecause: [],
  base: { sha: "b".repeat(40), provenance: "exact", how: "x" },
  text: { title: "t", body: "b", provenance: "exact", how: "x" },
  codex: { reviewIds: [1], posted: findings.length > 0, hasAnyFindings: findings.length > 0, findings },
});
const cx = (id: string, path: string, line: number): CodexFinding => ({ id, path, startLine: line, endLine: line, title: `title ${id}`, text: `text ${id}` });
const tk = (id: string, snapshot: string, run: 1 | 2, path: string, line: number): TrunkrFinding => ({
  id,
  snapshot,
  run,
  path,
  startLine: line,
  endLine: line,
  category: "correctness",
  key: id,
  title: `title ${id}`,
  text: `text ${id}`,
});

const s0 = snap("s0", "2026-11-01T00:00:00Z", [cx("c0", "z.ts", 1)], "inferred");
const s1 = snap("s1", "2026-11-02T00:00:00Z", [cx("c1", "a.ts", 10)]);
const trunkr = [tk("t1", "s1", 1, "a.ts", 11), tk("t2", "s1", 2, "a.ts", 12), tk("t3", "s1", 2, "q.ts", 1)];
let seed = 7;
const random = () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};
const { model, page } = buildPacket({ snapshots: [s0, s1], replayed: ["s1"], trunkr, failed: [], random });
const item = (id: string) => Object.entries(model.items).find(([, value]) => value.id === id)?.[0] as string;
const question = (a: string, b: string) => Object.entries(model.pairs).find(([, pair]) => pair === `${a}~${b}`)?.[0] as string;

describe("the labelling packet", () => {
  test("shows every finding once under an opaque id, with no tool name or internal id", () => {
    expect(page.items.map(({ id }) => id).sort()).toEqual(["F1", "F2", "F3", "F4", "F5"]);
    const shown = JSON.stringify(page);
    for (const hidden of ["codex", "Codex", "trunkr", "run", '"t1"', '"c1"', "s1"]) expect(shown.includes(hidden)).toBe(false);
  });

  test("labels findings at replayed snapshots only", () => {
    const labelled = page.items.filter(({ label }) => label).map(({ id }) => model.items[id]?.id);
    expect(labelled.sort()).toEqual(["c1", "t1", "t2", "t3"]);
  });

  test("asks every candidate pair, and offers the PR's earlier findings", () => {
    expect(Object.values(model.pairs).sort()).toEqual(["t1~c1", "t1~t2", "t2~c1"]);
    const earlier = page.earlier.map(({ item: id, options }) => [model.items[id]?.id, options.map((option) => model.items[option]?.id)]);
    expect(earlier.sort()).toEqual([
      ["t1", ["c0"]],
      ["t2", ["c0"]],
      ["t3", ["c0"]],
    ]);
  });
});

describe("a large packet", () => {
  test("names each label group the same way on the page and in the scorer, past ten items", () => {
    const many = Array.from({ length: 12 }, (_, index) => tk(`t${String(index).padStart(2, "0")}`, "s1", index % 2 === 0 ? 1 : 2, "a.ts", 11 + index));
    const big = buildPacket({ snapshots: [s1], replayed: ["s1"], trunkr: many, failed: [], random });
    const pairs = Object.fromEntries(big.page.pairs.map((pair) => [pair.id, "yes" as const]));
    const groups = pageState(big.page, { packetId: big.page.packetId, pairs, labels: {}, earlier: {} }).labelGroups;
    const labels = Object.fromEntries(groups.map((group) => [[...group].sort()[0] as string, "real" as const]));
    const answers = toAnswers(big.model, { packetId: big.page.packetId, pairs, labels, earlier: {} });
    const result = score({ snapshots: [s1], replayed: ["s1"], trunkr: many, failed: [], answers });
    expect(result.missing).toEqual({ pairs: 0, labels: 0, earlier: 0 });
  });
});

describe("the page's state", () => {
  test("merges confirmed shared findings into one label and hides earlier questions of matched groups", () => {
    const answers: PageAnswers = { packetId: page.packetId, pairs: { [question("t1", "t2")]: "yes", [question("t1", "c1")]: "yes" }, labels: {}, earlier: {} };
    const state = pageState(page, answers);
    expect(state.pairsLeft).toBe(1);
    const groups = state.labelGroups.map((members) => members.map((id) => model.items[id]?.id).sort());
    expect(groups.sort()).toEqual([["c1"], ["t1", "t2"], ["t3"]]);
    expect(state.earlierQuestions.map(({ group }) => group.map((id) => model.items[id]?.id))).toEqual([["t3"]]);
  });
});

describe("Dhruv's answers", () => {
  test("turn into scorer answers keyed by finding and group", () => {
    const pageAnswers: PageAnswers = {
      packetId: page.packetId,
      pairs: { [question("t1", "t2")]: "yes", [question("t1", "c1")]: "yes", [question("t2", "c1")]: "no" },
      labels: { [item("c1")]: "real", [[item("t1"), item("t2")].sort()[0] as string]: "real", [item("t3")]: "unsure" },
      earlier: { [item("t3")]: [item("c0")] },
    };
    const answers = toAnswers(model, pageAnswers);
    expect(answers.labels).toEqual({ c1: "real", t1: "real", t3: "unsure" });
    expect(answers.earlier).toEqual({ t3: ["c0"] });
    const result = score({ snapshots: [s0, s1], replayed: ["s1"], trunkr, failed: [], answers });
    expect(result.cohorts.deciding?.caught).toEqual({ perRun: [1, 1], realCodex: 1, mean: 1 });
  });

  test("from another packet are refused", () => {
    expect(() => toAnswers(model, { packetId: "other", pairs: {}, labels: {}, earlier: {} })).toThrow("another packet");
  });
});

describe("the page", () => {
  test("is one HTML file that saves a JSON file, with no tool name and its data unable to close the script", () => {
    const hostile = buildPacket({
      snapshots: [snap("s1", "2026-11-02T00:00:00Z", [{ ...cx("c1", "a.ts", 1), text: "</script><b>x" }])],
      replayed: ["s1"],
      trunkr: [],
      failed: [],
      random,
    });
    const html = renderPage(hostile.page);
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toContain("gonogo-answers.json");
    expect(html.includes("</script><b>")).toBe(false);
    expect(/codex|trunkr/i.test(html)).toBe(false);
  });

  test("has a script that parses", () => {
    const code = /<script>([\s\S]*?)<\/script>/.exec(renderPage(page))?.[1] ?? "";
    expect(code.length).toBeGreaterThan(100);
    expect(() => new Function(code)).not.toThrow();
  });
});

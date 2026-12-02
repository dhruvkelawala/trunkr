import { describe, expect, test } from "bun:test";
import type { CodexFinding, GateSnapshot } from "../src/gonogo-corpus.ts";
import { candidatePairs, earlierOptions, score, shareGroups, verdict, type Answers, type CohortScore, type TrunkrFinding } from "../src/gonogo-score.ts";

const snap = (id: string, pr: number, at: string, findings: CodexFinding[] | null = [], cohort: GateSnapshot["cohort"] = "deciding"): GateSnapshot => ({
  id,
  repo: "owner/app",
  pr,
  head: "a".repeat(40),
  at,
  cohort,
  inferredBecause: [],
  base: { sha: "b".repeat(40), provenance: "exact", how: "x" },
  text: { title: "t", body: "b", provenance: "exact", how: "x" },
  codex: findings === null ? null : { reviewIds: [1], posted: findings.length > 0, hasAnyFindings: findings.length > 0, findings },
});
const cx = (id: string, path: string, line: number | null): CodexFinding => ({ id, path, startLine: line, endLine: line, title: id, text: "" });
const tk = (id: string, snapshot: string, run: 1 | 2, path: string, line: number | null, more: Partial<TrunkrFinding> = {}): TrunkrFinding => ({
  id,
  snapshot,
  run,
  path,
  startLine: line,
  endLine: line,
  category: "correctness",
  key: id,
  title: id,
  text: "",
  ...more,
});

describe("candidate pairs", () => {
  const s1 = snap("s1", 1, "2026-11-01T00:00:00Z", [cx("c1", "a.ts", 10)]);
  const s2 = snap("s2", 1, "2026-11-02T00:00:00Z", [cx("c2", "a.ts", 100)]);
  const other = snap("s3", 2, "2026-11-01T00:00:00Z", [cx("c3", "a.ts", 10)]);

  test("pair a trunkr finding with a Codex finding on the same PR, in the same file within 15 lines, at any snapshot", () => {
    const trunkr = [tk("t1", "s1", 1, "a.ts", 25), tk("t2", "s1", 1, "a.ts", 26), tk("t3", "s2", 1, "a.ts", 90), tk("t4", "s1", 1, "b.ts", 10)];
    const pairs = candidatePairs([s1, s2, other], trunkr).filter(({ kind }) => kind === "match");
    expect(pairs.map(({ a, b }) => [a, b])).toEqual([
      ["t1", "c1"],
      ["t3", "c2"],
    ]);
  });

  test("pair a finding with no line with every finding in its file", () => {
    const pairs = candidatePairs([s1], [tk("t1", "s1", 1, "a.ts", null)]);
    expect(pairs.map(({ a, b }) => [a, b])).toEqual([["t1", "c1"]]);
  });

  test("pair findings of the two runs at one snapshot with the same key, or the same file and category within 15 lines", () => {
    const trunkr = [
      tk("r1a", "s1", 1, "x.ts", 1, { key: "k" }),
      tk("r2a", "s1", 2, "y.ts", 500, { key: "k" }),
      tk("r1b", "s1", 1, "x.ts", 40),
      tk("r2b", "s1", 2, "x.ts", 55),
      tk("r2c", "s1", 2, "x.ts", 55, { category: "security" }),
      tk("r2d", "s2", 2, "x.ts", 40),
      tk("r1e", "s1", 1, "x.ts", 41),
    ];
    const pairs = candidatePairs([s1, s2], trunkr).filter(({ kind }) => kind === "shared");
    expect(pairs.map(({ a, b }) => [a, b])).toEqual([
      ["r1a", "r2a"],
      ["r1b", "r2b"],
      ["r1e", "r2b"],
    ]);
  });
});

describe("shared groups", () => {
  test("join findings through confirmed pairs only, named by their smallest id", () => {
    const trunkr = [tk("a", "s", 1, "x", 1), tk("b", "s", 2, "x", 1), tk("c", "s", 1, "x", 2), tk("d", "s", 2, "x", 3)];
    const pairs = [
      { id: "p1", kind: "shared" as const, a: "a", b: "b" },
      { id: "p2", kind: "shared" as const, a: "c", b: "b" },
      { id: "p3", kind: "shared" as const, a: "c", b: "d" },
    ];
    const groups = shareGroups(trunkr, pairs, { p1: "yes", p2: "yes", p3: "no" });
    expect(Object.fromEntries(groups)).toEqual({ a: "a", b: "a", c: "a", d: "d" });
  });
});

describe("earlier Codex findings shown beside a trunkr finding", () => {
  test("are the Codex findings of the same PR at earlier snapshots, in any file", () => {
    const s1 = snap("s1", 1, "2026-11-01T00:00:00Z", [cx("c1", "a.ts", 10)]);
    const s2 = snap("s2", 1, "2026-11-02T00:00:00Z", [cx("c2", "z.ts", 1)]);
    const s3 = snap("s3", 1, "2026-11-03T00:00:00Z", [cx("c3", "a.ts", 1)]);
    expect(earlierOptions([s1, s2, s3], [tk("t", "s2", 1, "a.ts", 300), tk("u", "s1", 1, "a.ts", 1)])).toEqual({ t: ["c1"] });
  });
});

describe("the scores", () => {
  // PR 1: s1 then s2. Codex: c1 at s1 (real), c2 at s1 (not real), c3 at s2 (real).
  const s1 = snap("s1", 1, "2026-11-01T00:00:00Z", [cx("c1", "a.ts", 10), cx("c2", "a.ts", 200)]);
  const s2 = snap("s2", 1, "2026-11-02T00:00:00Z", [cx("c3", "b.ts", 5)]);
  const trunkr = [
    tk("t1", "s1", 1, "a.ts", 12), // run 1 catches c1
    tk("t2", "s1", 2, "a.ts", 11), // run 2's copy of t1
    tk("t3", "s1", 1, "b.ts", 6), // Codex reports it only at s2: earlier than Codex, not extra
    tk("t4", "s1", 2, "q.ts", 1), // real, unmatched: extra in run 2
    tk("t5", "s2", 1, "r.ts", 1), // not real
    tk("t6", "s1", 1, "r.ts", 2), // unsure
  ];
  const pairs = candidatePairs([s1, s2], trunkr);
  const id = (a: string, b: string) => pairs.find((pair) => pair.a === a && pair.b === b)?.id as string;
  const answers: Answers = {
    pairs: Object.fromEntries(pairs.map((pair) => [pair.id, "no"])),
    labels: { c1: "real", c2: "not-real", c3: "real", t1: "real", t3: "real", t4: "real", t5: "not-real", t6: "unsure" },
    earlier: { t5: [] },
  };
  answers.pairs[id("t1", "c1")] = "yes";
  answers.pairs[id("t1", "t2")] = "yes";
  answers.pairs[id("t3", "c3")] = "yes";

  const result = score({ snapshots: [s1, s2], trunkr, failed: [{ snapshot: "s2", run: 2 }], answers });
  const deciding = result.cohorts.deciding as CohortScore;

  test("caught is the mean over the runs of real Codex findings matched at the same snapshot", () => {
    expect(deciding.caught).toEqual({ perRun: [1, 1], realCodex: 2, mean: 0.5 });
  });

  test("extra counts real trunkr findings with no Codex match anywhere on the PR, per run", () => {
    expect(deciding.extra).toEqual({ perRun: [0, 1], mean: 0.5 });
  });

  test("noise pools both runs, counting a confirmed shared group once, with unsure as not real", () => {
    expect(deciding.trunkr).toEqual({ findingsPerRun: [4, 2], distinct: 5, real: 3, notReal: 1, unsure: 1, noise: 0.4 });
    expect(deciding.codex).toEqual({ findings: 3, real: 2, notReal: 1, unsure: 0, noise: 1 / 3 });
  });

  test("a finding Codex reports only at a later snapshot is earlier than Codex", () => {
    expect(deciding.earlierThanCodex).toEqual({ findings: 1, real: 1 });
  });

  test("a failed replay is listed and counts as a run with no findings", () => {
    expect(result.failed).toEqual([{ snapshot: "s2", run: 2 }]);
  });

  test("an earlier Codex finding marked the same defect stops a finding counting as extra", () => {
    const moved = trunkr.map((finding) => (finding.id === "t4" ? { ...finding, snapshot: "s2" } : finding));
    const run = (t4: string[]) => score({ snapshots: [s1, s2], trunkr: moved, failed: [], answers: { ...answers, earlier: { ...answers.earlier, t4 } } });
    expect(run([]).cohorts.deciding?.extra.perRun).toEqual([0, 1]);
    expect(run(["c2"]).cohorts.deciding?.extra.perRun).toEqual([0, 0]);
  });

  test("a Codex finding at a snapshot not replayed still stops a finding counting as extra, and needs no label", () => {
    const later = snap("s9", 1, "2026-11-09T00:00:00Z", [cx("c9", "q.ts", 3)], "inferred");
    const all = [s1, s2, later];
    const withLater = candidatePairs(all, trunkr);
    const pairAnswers = Object.fromEntries(withLater.map((pair) => [pair.id, answers.pairs[pair.id] ?? "no"]));
    pairAnswers["t4~c9"] = "yes";
    const result = score({ snapshots: all, replayed: ["s1", "s2"], trunkr, failed: [], answers: { ...answers, pairs: pairAnswers } });
    expect(result.missing).toEqual({ pairs: 0, labels: 0, earlier: 0 });
    expect(result.cohorts.deciding?.extra.perRun).toEqual([0, 0]);
    expect(result.cohorts.inferred).toBe(undefined);
  });

  test("a finding Codex also reports at its own snapshot is not earlier than Codex", () => {
    const both = { ...answers, pairs: { ...answers.pairs } };
    const extraPairs = candidatePairs([s1, s2], [...trunkr, tk("t7", "s1", 1, "a.ts", 199)]);
    for (const pair of extraPairs) both.pairs[pair.id] ??= "no";
    both.pairs["t7~c2"] = "yes";
    const result = score({ snapshots: [s1, s2], trunkr: [...trunkr, tk("t7", "s1", 1, "a.ts", 199)], failed: [], answers: { ...both, labels: { ...both.labels, t7: "real" } } });
    expect(result.cohorts.deciding?.earlierThanCodex).toEqual({ findings: 1, real: 1 });
  });

  test("scores each cohort on its own snapshots", () => {
    const inferred = snap("s5", 5, "2026-11-01T00:00:00Z", [cx("c5", "m.ts", 1)], "inferred");
    const fresh = snap("s6", 6, "2026-11-01T00:00:00Z", null, "not-reviewed");
    const more = [...trunkr, tk("t8", "s5", 1, "m.ts", 2), tk("t9", "s6", 2, "n.ts", 1)];
    const allPairs = candidatePairs([s1, s2, inferred, fresh], more);
    const pairAnswers = Object.fromEntries(allPairs.map((pair) => [pair.id, answers.pairs[pair.id] ?? "yes"]));
    const result = score({
      snapshots: [s1, s2, inferred, fresh],
      trunkr: more,
      failed: [],
      answers: { ...answers, pairs: pairAnswers, labels: { ...answers.labels, c5: "real", t8: "real", t9: "not-real" } },
    });
    expect(result.cohorts.deciding?.snapshots).toBe(2);
    expect(result.cohorts.inferred?.caught).toEqual({ perRun: [1, 0], realCodex: 1, mean: 0.5 });
    expect(result.cohorts["not-reviewed"]).toEqual({
      snapshots: 1,
      caught: null,
      extra: { perRun: [0, 0], mean: 0 },
      trunkr: { findingsPerRun: [0, 1], distinct: 1, real: 0, notReal: 1, unsure: 0, noise: 1 },
      codex: null,
      earlierThanCodex: null,
    });
  });

  test("findings with no key are shared candidates only by file, category and lines", () => {
    const keyless = [tk("k1", "s1", 1, "x.ts", 1, { key: null }), tk("k2", "s1", 2, "y.ts", 900, { key: null })];
    expect(candidatePairs([s1], keyless)).toEqual([]);
  });

  test("reports what is still unanswered instead of scoring", () => {
    const partial = score({ snapshots: [s1, s2], trunkr, failed: [], answers: { pairs: {}, labels: {}, earlier: {} } });
    expect(partial.missing).toEqual({ pairs: pairs.length, labels: 0, earlier: 0 });
    expect(partial.cohorts).toEqual({});
  });
});

describe("the verdict", () => {
  const cohort = (realCodex: number, caught: number, extra: number, trunkrNoise: number, codexNoise: number): CohortScore => ({
    snapshots: 1,
    caught: { perRun: [0, 0], realCodex, mean: caught },
    extra: { perRun: [extra, extra], mean: extra },
    trunkr: { findingsPerRun: [0, 0], distinct: 0, real: 0, notReal: 0, unsure: 0, noise: trunkrNoise },
    codex: { findings: 0, real: realCodex, notReal: 0, unsure: 0, noise: codexNoise },
    earlierThanCodex: { findings: 0, real: 0 },
  });

  test("passes at caught 0.80, extra 1 and noise no worse than Codex's", () => {
    expect(verdict(cohort(10, 0.8, 1, 0.2, 0.2))).toBe("pass");
  });

  test("fails when any of the three misses", () => {
    expect(verdict(cohort(10, 0.79, 1, 0.2, 0.2))).toBe("fail");
    expect(verdict(cohort(10, 0.8, 0.5, 0.2, 0.2))).toBe("fail");
    expect(verdict(cohort(10, 0.8, 1, 0.21, 0.2))).toBe("fail");
  });

  test("is inconclusive when the cohort has no Codex findings to catch", () => {
    expect(verdict({ ...cohort(0, 0, 3, 0, 0), caught: null, codex: null })).toBe("inconclusive");
  });

  test("is inconclusive with fewer than 10 real Codex findings", () => {
    expect(verdict(cohort(9, 1, 5, 0, 0.5))).toBe("inconclusive");
  });
});

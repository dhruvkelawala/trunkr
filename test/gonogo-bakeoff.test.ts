import { describe, expect, test } from "bun:test";
import {
  agreement,
  armAnswers,
  judgement,
  labelPrompt,
  labelSessions,
  passCosts,
  pooled,
  readLabels,
  readRubric,
  rubricByArm,
  rubricPrompt,
  rubricSessions,
  tagArm,
  type ArmRuns,
} from "../src/gonogo-bakeoff.ts";
import type { CodexFinding, GateSnapshot } from "../src/gonogo-corpus.ts";
import { score, type TrunkrFinding } from "../src/gonogo-score.ts";

const snap = (id: string, pr: number, at: string, findings: CodexFinding[] | null = [], cohort: GateSnapshot["cohort"] = "deciding"): GateSnapshot => ({
  id,
  repo: "owner/app",
  pr,
  head: "a".repeat(40),
  at,
  cohort,
  inferredBecause: [],
  base: { sha: "b".repeat(40), provenance: "exact", how: "x" },
  text: { title: "Fix the counter", body: "It overflowed.", provenance: "exact", how: "x" },
  codex: findings === null ? null : { reviewIds: [1], posted: findings.length > 0, hasAnyFindings: findings.length > 0, findings },
});
const cx = (id: string, path: string, line: number | null): CodexFinding => ({ id, path, startLine: line, endLine: line, title: `codex ${id}`, text: `codex says ${id}` });
const tk = (id: string, snapshot: string, run: 1 | 2, path: string, line: number | null): TrunkrFinding => ({
  id,
  snapshot,
  run,
  path,
  startLine: line,
  endLine: line,
  category: "correctness",
  key: null,
  title: `title ${id}`,
  text: `text ${id}`,
});

// PR 1 has an earlier snapshot s0 (not replayed) and the replayed s1; PR 2 has the replayed s2.
const s0 = snap("s0", 1, "2026-11-01T00:00:00Z", [cx("c0", "a.ts", 50)], "inferred");
const s1 = snap("s1", 1, "2026-11-02T00:00:00Z", [cx("c1", "a.ts", 10)]);
const s3 = snap("s3", 1, "2026-11-03T00:00:00Z", [cx("c3", "a.ts", 12)], "inferred");
const s2 = snap("s2", 2, "2026-11-02T00:00:00Z", []);
const unrelated = snap("s9", 1, "2026-11-04T00:00:00Z", [cx("c9", "z.ts", 1)], "inferred");
const snapshots = [s0, s1, s2, s3, unrelated];
const replayed = ["s1", "s2"];

const armA: ArmRuns = {
  arm: "A",
  trunkr: tagArm("A", [tk("s1-r1-0", "s1", 1, "a.ts", 11), tk("s1-r2-0", "s1", 2, "a.ts", 11), tk("s1-r1-1", "s1", 1, "a.ts", 52), tk("s2-r1-0", "s2", 1, "b.ts", 3)]),
  failed: [{ snapshot: "s2", run: 2 }],
};
const armC: ArmRuns = { arm: "C", trunkr: tagArm("C", [tk("s1-r1-0", "s1", 1, "a.ts", 30)]), failed: [] };

describe("the blind labelling sessions", () => {
  const sessions = labelSessions({ snapshots, replayed, arms: [armA, armC], seed: "seed" });
  const s1Session = sessions.find(({ snapshot }) => snapshot === "s1")!;

  test("show every arm's findings and Codex's at a snapshot, under opaque ids, with the tool hidden", () => {
    expect(Object.values(s1Session.sources).sort()).toEqual(["A:s1-r1-0", "A:s1-r1-1", "A:s1-r2-0", "C:s1-r1-0", "c1", "c0", "c3"].sort());
    expect(s1Session.findings.map(({ id }) => id)).toEqual(["F1", "F2", "F3", "F4", "F5"]);
    for (const shown of [...s1Session.findings, ...s1Session.elsewhere]) {
      expect(shown.id).toMatch(/^[FE][0-9]+$/);
      expect(Object.keys(shown).sort()).toEqual(["endLine", "id", "path", "startLine", "text", "title", ...("when" in shown ? ["when"] : [])].sort());
    }
  });

  test("list Codex findings from other commits of the PR that a match or an earlier question could name, and no others", () => {
    expect(s1Session.elsewhere.map(({ id, when }) => [s1Session.sources[id], when]).sort()).toEqual([
      ["c0", "earlier"],
      ["c3", "later"],
    ]);
  });

  test("shuffle the same way for the same seed, and another way for another", () => {
    const again = labelSessions({ snapshots, replayed, arms: [armA, armC], seed: "seed" });
    expect(again).toEqual(sessions);
    const orders = ["a", "b", "c", "d", "e"].map((seed) => labelSessions({ snapshots, replayed, arms: [armA, armC], seed })[0]!.sources.F1);
    expect(new Set(orders).size).toBeGreaterThan(1);
  });

  test("the prompt fences the findings as data and names the checkout and the change", () => {
    const prompt = labelPrompt(s1Session, { checkout: "/work/s1", base: "b".repeat(40), tools: "Use the tools." });
    expect(prompt).toContain(`git -C /work/s1 diff ${"b".repeat(40)} HEAD`);
    expect(prompt).toContain("Use the tools.");
    const data = prompt.slice(prompt.indexOf("<data>"));
    for (const finding of s1Session.findings) expect(data).toContain(`${finding.id}. a.ts:`);
    expect(data).toContain("E1.");
  });
});

/** A judge's answer at s1, written against the session's shown ids. */
function answerAt(session: ReturnType<typeof labelSessions>[number], groups: { sources: string[]; label: string; elsewhere?: string[] }[]) {
  const shown = (source: string) => Object.entries(session.sources).find(([, id]) => id === source)![0];
  return {
    defects: groups.map((group) => ({ findings: group.sources.map(shown), label: group.label, same_as_elsewhere: (group.elsewhere ?? []).map(shown), reason: "checked" })),
  };
}

describe("reading a judge's labels", () => {
  const [s1Session] = labelSessions({ snapshots, replayed: ["s1"], arms: [armA, armC], seed: "seed" });

  test("maps the groups back to the findings they name", () => {
    const groups = readLabels(s1Session!, answerAt(s1Session!, [
      { sources: ["A:s1-r1-0", "A:s1-r2-0", "c1"], label: "real", elsewhere: ["c3"] },
      { sources: ["A:s1-r1-1"], label: "not-real", elsewhere: ["c0"] },
      { sources: ["C:s1-r1-0"], label: "unsure" },
    ]));
    expect(groups).toEqual([
      { members: ["A:s1-r1-0", "A:s1-r2-0", "c1"], label: "real", elsewhere: ["c3"] },
      { members: ["A:s1-r1-1"], label: "not-real", elsewhere: ["c0"] },
      { members: ["C:s1-r1-0"], label: "unsure", elsewhere: [] },
    ]);
  });

  test("refuses an answer that leaves a finding out, names one twice, or names an id it wasn't shown", () => {
    const all = ["A:s1-r1-0", "A:s1-r2-0", "c1", "A:s1-r1-1"];
    expect(() => readLabels(s1Session!, answerAt(s1Session!, [{ sources: all, label: "real" }]))).toThrow("left out");
    const twice = answerAt(s1Session!, [{ sources: [...all, "C:s1-r1-0"], label: "real" }, { sources: ["C:s1-r1-0"], label: "real" }]);
    expect(() => readLabels(s1Session!, twice)).toThrow("more than once");
    const unknown = answerAt(s1Session!, [{ sources: [...all, "C:s1-r1-0"], label: "real" }]);
    unknown.defects[0]!.findings.push("F99");
    expect(() => readLabels(s1Session!, unknown)).toThrow("F99");
    const badLabel = answerAt(s1Session!, [{ sources: [...all, "C:s1-r1-0"], label: "maybe" }]);
    expect(() => readLabels(s1Session!, badLabel)).toThrow("maybe");
  });
});

describe("an arm's answers from the judges", () => {
  const sessions = labelSessions({ snapshots, replayed, arms: [armA, armC], seed: "seed" });
  const at = (id: string) => sessions.find(({ snapshot }) => snapshot === id)!;
  const judge = (s1Groups: Parameters<typeof answerAt>[1]) =>
    judgement([
      { snapshot: "s1", groups: readLabels(at("s1"), answerAt(at("s1"), s1Groups)) },
      { snapshot: "s2", groups: readLabels(at("s2"), answerAt(at("s2"), [{ sources: ["A:s2-r1-0"], label: "real" }])) },
    ]);
  const first = judge([
    { sources: ["A:s1-r1-0", "A:s1-r2-0", "c1"], label: "real" },
    { sources: ["A:s1-r1-1"], label: "real", elsewhere: ["c0"] },
    { sources: ["C:s1-r1-0"], label: "not-real" },
  ]);
  const second = judge([
    { sources: ["A:s1-r1-0", "c1"], label: "real" },
    { sources: ["A:s1-r2-0"], label: "real" },
    { sources: ["A:s1-r1-1"], label: "unsure", elsewhere: ["c0"] },
    { sources: ["C:s1-r1-0"], label: "not-real" },
  ]);

  test("from one judge, answer every candidate pair, label and earlier question the gate's score needs", () => {
    const answers = armAnswers(snapshots, replayed, armA, [first]);
    const result = score({ snapshots, replayed, trunkr: armA.trunkr, failed: armA.failed, answers });
    expect(result.missing).toEqual({ pairs: 0, labels: 0, earlier: 0 });
    const deciding = result.cohorts.deciding!;
    expect(deciding.caught).toEqual({ perRun: [1, 1], realCodex: 1, mean: 1 });
    // A:s1-r1-1 is real and matches Codex only at the earlier s0, so it isn't extra; A:s2-r1-0 is.
    expect(deciding.extra.perRun).toEqual([1, 0]);
    expect(deciding.trunkr).toMatchObject({ distinct: 3, real: 3, notReal: 0, unsure: 0 });
  });

  test("from two judges, a same-defect answer needs both, and a label they split on is unsure", () => {
    const answers = armAnswers(snapshots, replayed, armA, [first, second]);
    const result = score({ snapshots, replayed, trunkr: armA.trunkr, failed: armA.failed, answers });
    const deciding = result.cohorts.deciding!;
    // The second judge split run 1's and run 2's findings, so they are two findings, and only run 1's matched c1.
    expect(deciding.caught).toEqual({ perRun: [1, 0], realCodex: 1, mean: 0.5 });
    expect(deciding.trunkr).toMatchObject({ distinct: 4, real: 3, unsure: 1 });
    expect(agreement(snapshots, replayed, [armA, armC], [first, second])).toEqual({
      pairs: { agreed: 4, asked: 6 },
      labels: { agreed: 5, asked: 6 },
      earlier: { agreed: 2, asked: 2 },
    });
  });
});

describe("the rubric", () => {
  const sessions = rubricSessions({ snapshots, replayed, arms: [armA, armC], seed: "seed" });
  const s1Session = sessions.find(({ snapshot }) => snapshot === "s1")!;
  const s2Session = sessions.find(({ snapshot }) => snapshot === "s2")!;

  test("shows each run that didn't fail as an unlabelled review, with its own findings", () => {
    expect(Object.values(s1Session.sources).length).toBe(4);
    expect(Object.values(s2Session.sources).map(({ arm, run }) => `${arm}${run}`).sort()).toEqual(["A1", "C1", "C2"]);
    const reviewOf = (arm: string, run: number) => s1Session.reviews.find(({ id }) => s1Session.sources[id]!.arm === arm && s1Session.sources[id]!.run === run)!;
    expect(reviewOf("A", 1).findings.map(({ title }) => title)).toEqual(["title s1-r1-0", "title s1-r1-1"]);
    expect(reviewOf("C", 2).findings).toEqual([]);
    const prompt = rubricPrompt(s1Session, { checkout: "/work/s1", base: null, tools: "Use the tools.", title: "Fix the counter", body: "It overflowed." });
    expect(prompt).toContain("Fix the counter");
    expect(prompt).not.toMatch(/\bA:|\bC:|codex|trunkr|\bPi\b/i);
  });

  const rate = (session: typeof s1Session, scores: Record<string, number>) => ({
    defects_in_change: [],
    reviews: session.reviews.map(({ id }) => {
      const { arm, run } = session.sources[id]!;
      const value = scores[`${arm}${run}`]!;
      return { review: id, correctness: value, coverage: value, depth: value, actionability: value, signal: value, note: "n" };
    }),
  });

  test("reads each review's five measures into Lakitu's weighted score, by arm and run", () => {
    const rated = readRubric(s2Session, rate(s2Session, { A1: 8, C1: 6, C2: 4 }));
    expect(rated.map(({ arm, run, score }) => [arm, run, score]).sort()).toEqual([
      ["A", 1, 8],
      ["C", 1, 6],
      ["C", 2, 4],
    ]);
    const missing = rate(s2Session, { A1: 8, C1: 6, C2: 4 });
    missing.reviews.pop();
    expect(() => readRubric(s2Session, missing)).toThrow("no rating");
  });

  test("averages an arm's runs at each snapshot, a failed run as 0, then the judges, then the snapshots", () => {
    const opus = [
      { snapshot: "s1", rated: readRubric(s1Session, rate(s1Session, { A1: 8, A2: 6, C1: 5, C2: 5 })) },
      { snapshot: "s2", rated: readRubric(s2Session, rate(s2Session, { A1: 10, C1: 3, C2: 3 })) },
    ];
    const astra = [
      { snapshot: "s1", rated: readRubric(s1Session, rate(s1Session, { A1: 6, A2: 4, C1: 7, C2: 7 })) },
      { snapshot: "s2", rated: readRubric(s2Session, rate(s2Session, { A1: 8, C1: 5, C2: 5 })) },
    ];
    // Arm A's run 2 failed at s2, so it scores 0 there rather than leaving run 1 to stand alone.
    expect(rubricByArm([opus, astra], [armA, armC])).toEqual({
      A: { snapshots: 2, perJudge: [6, 4.5], mean: 5.25 },
      C: { snapshots: 2, perJudge: [4, 6], mean: 5 },
    });
    // A snapshot one judge hasn't rated counts for no arm, so every arm is averaged over the same snapshots.
    expect(rubricByArm([opus, astra.slice(0, 1)], [armA, armC]).C).toEqual({ snapshots: 1, perJudge: [5, 7], mean: 6 });
  });
});

describe("each arm's cost", () => {
  test("is the mean wall time and tokens of each pass over the runs that completed", () => {
    const tokens = (input: number) => ({ input_tokens: input, cached_input_tokens: input / 2, output_tokens: 10, reasoning_output_tokens: 4 });
    const runs = [
      { status: "complete", seconds: 400, timings: [{ pass: "review", ms: 300_000 }, { pass: "verify", ms: 60_000 }], usage: [{ pass: "review", ...tokens(1000) }, { pass: "verify", ...tokens(200) }] },
      { status: "complete", seconds: 200, timings: [{ pass: "review", ms: 100_000 }], usage: [{ pass: "review", ...tokens(600) }, { pass: "review", ...tokens(400) }] },
      { status: "failed", seconds: 3300, timings: [{ pass: "review", ms: 3_300_000 }], usage: [] },
    ] as const;
    expect(passCosts(runs)).toEqual({
      runs: 3,
      complete: 2,
      seconds: { mean: 300 },
      review: { runs: 2, ms: 200_000, input_tokens: 1000, cached_input_tokens: 500, output_tokens: 15, reasoning_output_tokens: 6 },
      verify: { runs: 1, ms: 60_000, input_tokens: 200, cached_input_tokens: 100, output_tokens: 10, reasoning_output_tokens: 4 },
    });
  });
});

describe("the pooled reviewed cohorts", () => {
  test("add the deciding and inferred cohorts' counts and work the rates out again", () => {
    const cohort = (caught: [number, number], realCodex: number, extra: [number, number], trunkr: [number, number, number, number], codex: [number, number, number, number]) => ({
      snapshots: 1,
      caught: { perRun: caught, realCodex, mean: null },
      extra: { perRun: extra, mean: 0 },
      trunkr: { findingsPerRun: [0, 0] as [number, number], distinct: trunkr[0], real: trunkr[1], notReal: trunkr[2], unsure: trunkr[3], noise: 0 },
      codex: { findings: codex[0], real: codex[1], notReal: codex[2], unsure: codex[3], noise: 0 },
      earlierThanCodex: null,
    });
    const result = pooled({
      deciding: cohort([1, 0], 1, [10, 12], [20, 10, 2, 8], [5, 1, 2, 2]),
      inferred: cohort([3, 4], 8, [30, 28], [40, 20, 4, 16], [13, 8, 0, 5]),
      "not-reviewed": cohort([0, 0], 0, [5, 5], [9, 9, 0, 0], [0, 0, 0, 0]),
    });
    expect(result).toEqual({
      caught: { perRun: [4, 4], realCodex: 9, mean: 4 / 9 },
      extra: { perRun: [40, 40], mean: 40 },
      trunkr: { distinct: 60, real: 30, notReal: 6, unsure: 24, noise: 0.5 },
      codex: { findings: 18, real: 9, notReal: 2, unsure: 7, noise: 0.5 },
    });
  });
});

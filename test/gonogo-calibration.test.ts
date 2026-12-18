import { expect, test } from "bun:test";
import { wrongRates, calibrationSession, calibrationScore, confirmedDefects, severeGuardrail, readCalibration, type CalibrationFinding } from "../src/gonogo-calibration.ts";

const finding = (id: string, tier: CalibrationFinding["tier"] = "fix", run: 1 | 2 = 1): CalibrationFinding => ({
  id, snapshot: "snapshot", run, tier, severity: "medium", path: "src/app.ts",
  key: null, category: "correctness",
  startLine: 3, endLine: 3, title: `Defect ${id}`, text: "An ordinary input misses the check.",
});

function answers(
  session: ReturnType<typeof calibrationSession>,
  groups: { ids: string[]; label: string; worth: string }[],
) {
  return readCalibration(session, {
    defects: groups.map(({ ids, label, worth }) => ({
      findings: ids.map((id) => Object.entries(session.sources).find(([, source]) => source === id)![0]),
      label, worth_fixing: worth, reason: "Checked the code.",
    })),
  });
}

test("precision uses each fix finding, while caught counts distinct real defects per replay", () => {
  const findings = [finding("first"), finding("duplicate"), finding("note", "note"), finding("second", "fix", 2)];
  const session = calibrationSession("snapshot", findings, "seed");
  const groups = [
    { ids: ["first", "duplicate", "second"], label: "real", worth: "yes" },
    { ids: ["note"], label: "real", worth: "later" },
  ];
  const opus = answers(session, groups);
  const neon = answers(session, [groups[0]!, { ...groups[1]!, label: "unsure", worth: "not-applicable" }]);
  const score = calibrationScore(findings, [1, 2], { opus, neon, fable: opus }, "confirm");

  expect(score.both.fixTier).toEqual({ findings: 3, worthFixing: 3, precision: 1 });
  expect(score.both.noteTier).toEqual({ findings: 1, real: 0 });
  expect(score.both.confirmedDefects).toEqual({ perRun: [1, 1], mean: 1 });
  expect(score.opus.noteTier.real).toBe(1);
  expect(score.opus.confirmedDefects.perRun).toEqual([2, 1]);
  expect(score.agreement.label).toEqual({ agreed: 3, asked: 4 });
  expect(score.agreement.worthFixing).toEqual({ agreed: 3, asked: 3 });
});

test("Opus and Fable decide fix-tier precision while Opus and Neon confirm real defects", () => {
  const findings = [finding("first"), finding("second"), finding("note", "note")];
  const session = calibrationSession("snapshot", findings, "seed");
  const label = (id: string, worth: string) => ({ ids: [id], label: "real", worth });
  const opus = answers(session, [label("first", "yes"), label("second", "yes"), label("note", "later")]);
  const neon = answers(session, [label("first", "no"), label("second", "no"), label("note", "later")]);
  const fable = answers(session, [label("first", "yes"), label("second", "later"), { ids: ["note"], label: "unsure", worth: "not-applicable" }]);
  const jury = { opus, neon, fable };
  const screen = calibrationScore(findings, [1], { opus, neon, fable: {} }, "screen");
  expect(screen.both.fixTier).toEqual({ findings: 2, worthFixing: 2, precision: 1 });
  const score = calibrationScore(findings, [1], jury, "confirm");
  expect(screen.both.confirmedDefects).toEqual(score.both.confirmedDefects);
  expect(() => calibrationScore(findings, [1], { opus, neon, fable: {} }, "confirm")).toThrow("no judgement");
  expect(score.both.fixTier).toEqual({ findings: 2, worthFixing: 1, precision: 0.5 });
  expect(score.both.noteTier).toEqual({ findings: 1, real: 1 });
  expect(score.both.confirmedDefects.perRun).toEqual([3]);
  expect(score.opus.fixTier.precision).toBe(1);
  expect(score.neon.fixTier.precision).toBe(0);
});

test("two findings from one baseline run do not protect a severe defect", () => {
  const baseline = ["baseline", "duplicate"].map((id) => ({ ...finding(id), severity: "critical" as const }));
  const session = calibrationSession("snapshot", baseline, "seed");
  const judged = answers(session, [{ ids: ["baseline", "duplicate"], label: "real", worth: "yes" }]);
  const both = { opus: judged, neon: judged };

  expect(severeGuardrail([], confirmedDefects(baseline, both), both)).toEqual({
    passed: true, protected: 0, missing: 0, movedToNote: 0,
  });
});

for (const { outcome, current, missing, movedToNote } of [
  { outcome: "missing", current: [], missing: 1, movedToNote: 0 },
  { outcome: "moved to a note", current: [finding("reworded", "note")], missing: 0, movedToNote: 1 },
]) test(`a severe defect found in both baseline runs fails retention when ${outcome}`, () => {
  const baseline = [
    { ...finding("first-run"), severity: "high" as const },
    finding("second-run", "fix", 2),
    { ...finding("one-off", "fix", 2), severity: "high" as const },
  ];
  const session = calibrationSession("snapshot", [...baseline, ...current], "seed");
  const judged = answers(session, [
    { ids: ["first-run", "second-run", ...current.map(({ id }) => id)], label: "real", worth: "yes" },
    { ids: ["one-off"], label: "real", worth: "yes" },
  ]);
  const both = { opus: judged, neon: judged };
  const reference = confirmedDefects(baseline, both);

  expect(severeGuardrail(current, reference, both)).toEqual({ passed: false, protected: 1, missing, movedToNote });
});

test("wrong rates count findings, including notes and unsure, with the 10% boundary per judge", () => {
  const findings = Array.from({ length: 10 }, (_, i) => finding(String(i), i ? "fix" : "note"));
  const session = calibrationSession("snapshot", findings, "seed");
  const votes = (wrong: string[]) => answers(session, [
    { ids: wrong, label: "not-real", worth: "not-applicable" },
    { ids: ["9"], label: "unsure", worth: "not-applicable" },
    { ids: findings.map(({ id }) => id).filter(id => id !== "9" && !wrong.includes(id)), label: "real", worth: "yes" },
  ]);
  const jury = { opus: votes(["0"]), neon: votes(["0", "1"]) };
  expect(wrongRates(findings, jury)).toEqual({
    opus: { judged: 10, wrong: 1, unsure: 1, wrongRate: 0.1, passed: true },
    neon: { judged: 10, wrong: 2, unsure: 1, wrongRate: 0.2, passed: false },
    both: { judged: 10, wrong: 2, unsure: 1, wrongRate: 0.2 },
  });
  expect(wrongRates([], jury).opus).toEqual({ judged: 0, wrong: 0, unsure: 0, wrongRate: null, passed: null });
});

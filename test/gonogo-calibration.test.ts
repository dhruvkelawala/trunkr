import { expect, test } from "bun:test";
import { calibrationSession, calibrationScore, confirmedDefects, guardrail, readCalibration, type CalibrationFinding } from "../src/gonogo-calibration.ts";

const finding = (id: string, tier: CalibrationFinding["tier"] = "fix", run = 1): CalibrationFinding => ({
  id, snapshot: "snapshot", run, tier, severity: "medium", path: "src/app.ts",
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
  const score = calibrationScore(findings, [1, 2], { opus, neon });

  expect(score.both.fixTier).toEqual({ findings: 3, worthFixing: 3, precision: 1 });
  expect(score.both.noteTier).toEqual({ findings: 1, real: 0 });
  expect(score.both.confirmedDefects).toEqual({ perRun: [1, 1], mean: 1 });
  expect(score.opus.noteTier.real).toBe(1);
  expect(score.opus.confirmedDefects.perRun).toEqual([2, 1]);
  expect(score.agreement.label).toEqual({ agreed: 3, asked: 4 });
  expect(score.agreement.worthFixing).toEqual({ agreed: 3, asked: 3 });
});

test("a severe defect demoted to a note fails retention even when it still counts as caught", () => {
  const baseline = [{ ...finding("baseline"), severity: "high" as const }, finding("other")];
  const current = [finding("reworded", "note"), finding("new"), finding("another-new")];
  const session = calibrationSession("snapshot", [...baseline, ...current], "seed");
  const judged = answers(session, [
    { ids: ["baseline", "reworded"], label: "real", worth: "yes" },
    ...["other", "new", "another-new"].map((id) => ({ ids: [id], label: "real", worth: "yes" })),
  ]);
  const both = { opus: judged, neon: judged };
  const reference = confirmedDefects(baseline, both);

  expect(guardrail(current, [1], reference, [1], both)).toEqual({
    severe: { passed: false, protected: 1, missing: 0, movedToNote: 1 },
    caught: { passed: true, baseline: [2], baselineMean: 2, current: [1], currentMean: 1 },
    passed: false,
  });
  const withoutTheNote = current.filter(({ tier }) => tier === "fix");
  expect(guardrail(withoutTheNote, [1], reference, [1], both)).toEqual({
    severe: { passed: false, protected: 1, missing: 1, movedToNote: 0 },
    caught: { passed: false, baseline: [2], baselineMean: 2, current: [0], currentMean: 0 },
    passed: false,
  });
});

test("caught credits a current defect only once, even when both judges group it with several baseline defects", () => {
  const baseline = ["old1", "old2", "old3", "old4", "old5"].map((id) => finding(id));
  const reference = baseline.map((member) => [member]);
  const current = [finding("new", "fix"), finding("again", "fix", 2)];
  const session = calibrationSession("snapshot", [...baseline, ...current], "seed");
  const judged = answers(session, [{ ids: [...baseline, ...current].map(({ id }) => id), label: "real", worth: "yes" }]);
  const both = { opus: judged, neon: judged };
  const result = guardrail(current, [1, 2], reference, [1, 2], both);

  expect(result.caught).toEqual({ passed: false, baseline: [5, 0], baselineMean: 2.5, current: [1, 1], currentMean: 1 });
});

test("caught compares mean coverage, so both an improvement and a lopsided result within budget pass", () => {
  const baseline = Array.from({ length: 4 }, (_, index) => finding(`baseline-${index}`, "fix", 2));
  const current = baseline.flatMap(({ id }) => [finding(`first-${id}`), finding(`second-${id}`, "fix", 2)]);
  const session = calibrationSession("snapshot", [...baseline, ...current], "seed");
  const judged = answers(session, baseline.map(({ id }) => ({
    ids: [id, `first-${id}`, `second-${id}`], label: "real", worth: "yes",
  })));
  const both = { opus: judged, neon: judged };
  const reference = baseline.map((member) => [member]);
  const improved = guardrail(current, [1, 2], reference, [1, 2], both);
  const lopsided = guardrail(current.filter(({ run }) => run === 1), [1, 2], reference, [1, 2], both);
  expect(improved.caught).toEqual({ passed: true, baseline: [0, 4], baselineMean: 2, current: [4, 4], currentMean: 4 });
  expect(lopsided.caught).toEqual({ passed: true, baseline: [0, 4], baselineMean: 2, current: [4, 0], currentMean: 2 });
});

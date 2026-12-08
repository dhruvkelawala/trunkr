import { expect, test } from "bun:test";
import { calibrationSession, calibrationScore, confirmedDefects, severeGuardrail, readCalibration, type CalibrationFinding } from "../src/gonogo-calibration.ts";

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
  const score = calibrationScore(findings, [1, 2], { opus, neon, fable: opus });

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
  const score = calibrationScore(findings, [1], jury);
  expect(score.both.fixTier).toEqual({ findings: 2, worthFixing: 1, precision: 0.5 });
  expect(score.both.noteTier).toEqual({ findings: 1, real: 1 });
  expect(score.both.confirmedDefects.perRun).toEqual([3]);
  expect(score.opus.fixTier.precision).toBe(1);
  expect(score.neon.fixTier.precision).toBe(0);
});

test("a severe baseline defect fails retention when demoted to a note or missing", () => {
  const baseline = [{ ...finding("baseline"), severity: "high" as const }, finding("other")];
  const current = [finding("reworded", "note"), finding("new"), finding("another-new")];
  const session = calibrationSession("snapshot", [...baseline, ...current], "seed");
  const judged = answers(session, [
    { ids: ["baseline", "reworded"], label: "real", worth: "yes" },
    ...["other", "new", "another-new"].map((id) => ({ ids: [id], label: "real", worth: "yes" })),
  ]);
  const both = { opus: judged, neon: judged };
  const reference = confirmedDefects(baseline, both);

  expect(severeGuardrail(current, reference, both)).toEqual({ passed: false, protected: 1, missing: 0, movedToNote: 1 });
  const withoutTheNote = current.filter(({ tier }) => tier === "fix");
  expect(severeGuardrail(withoutTheNote, reference, both)).toEqual({ passed: false, protected: 1, missing: 1, movedToNote: 0 });
});

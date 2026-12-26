import { expect, test } from "bun:test";
import { applyVerdicts, parseReport, parseVerdicts } from "../src/report.ts";
import { finding, report, verdicts } from "./support.ts";

test("reads legacy findings as fixes and preserves explicit tiers", () => {
  const old = finding();
  const note = finding({ title: "Limit goes negative", tier: "note" });
  expect(parseReport(report([old, note])).findings).toEqual([{ ...old, tier: "fix" }, note]);
});

test("rejects a tier outside the report schema", () => {
  const invalid = { ...finding(), tier: "urgent" };
  const saved = JSON.parse(report([]));
  saved.findings.push(invalid);
  expect(() => parseReport(JSON.stringify(saved))).toThrow("tier is not one of fix, note");
});

test("calibration can apply old verdicts with no frequency", () => {
  const { findings } = parseReport(report([
    finding({ severity: "medium", title: "Rare limit", frequency: "rare" }),
    finding({ severity: "medium", title: "Unknown frequency" }),
  ]));
  const check = parseVerdicts(findings, verdicts([{}, {}]));
  expect(applyVerdicts(findings, check, true).kept.map(({ tier }) => tier)).toEqual(["note", "fix"]);
});

test("an unclear origin keeps a high finding in full mode but cannot establish an interaction", () => {
  const findings = [finding({ severity: "high" })];
  const check = parseVerdicts(findings, verdicts([{ new_in_change: "unclear" }]));
  expect(applyVerdicts(findings, check).kept).toEqual(findings);
  expect(applyVerdicts(findings, check, false, true).dropped).toEqual(findings);
});

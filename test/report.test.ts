import { expect, test } from "bun:test";
import { parseReport } from "../src/report.ts";
import { finding, report } from "./support.ts";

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

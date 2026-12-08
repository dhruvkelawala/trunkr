import { expect, test } from "bun:test";
import { type CalibrationFinding } from "../src/gonogo-calibration.ts";
import { caughtSession, gateCaught, readCaught } from "../src/gonogo-calibration-gate.ts";
import type { GateSnapshot } from "../src/gonogo-corpus.ts";

test("caught counts only jointly real Codex findings matched by both judges at the deciding snapshot", () => {
  const source = { path: "app.ts", startLine: 3, endLine: 3, title: "Missing input check", text: "The input goes unchecked." };
  const snapshot: GateSnapshot = {
    id: "deciding", repo: "example/review", pr: 1, head: "a".repeat(40), at: "2026-12-01T00:00:00Z",
    cohort: "deciding", inferredBecause: [], base: { sha: "b".repeat(40), how: "Synthetic base", provenance: "exact" },
    text: { title: null, body: null, how: "", provenance: "exact" },
    codex: { reviewIds: [], posted: true, hasAnyFindings: true, findings: [{ ...source, id: "codex" }, { ...source, id: "false-codex" }] },
  };
  const finding = (id: string, run: 1 | 2): CalibrationFinding => ({
    ...source, id, snapshot: snapshot.id, run, tier: "fix", severity: "high", category: "correctness", key: null,
  });
  const findings = [finding("first", 1), finding("second", 2), finding("extra", 2)];
  const session = caughtSession(snapshot, findings, "seed");
  const read = (groups: string[][]) => readCaught(session, { defects: groups.map((members) => ({
    findings: members.map((id) => Object.keys(session.sources).find((shown) => session.sources[shown] === id)),
    label: members.includes("false-codex") ? "not-real" : "real", same_as_elsewhere: [], reason: "Checked the code.",
  })) });
  const opus = read([["first", "codex", "second"], ["extra"], ["false-codex"]]);
  const neon = read([["first", "codex"], ["second"], ["extra", "false-codex"]]);

  expect(gateCaught(snapshot, findings, [1, 2], { opus, neon })).toMatchObject({ perRun: [1, 0], realCodex: 1 });
});

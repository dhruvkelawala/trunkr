import { agreement, armAnswers, blindFindings, labelSchema, readLabels, type Judgement, type LabelSession } from "./gonogo-bakeoff.ts";
import type { Assessments, CalibrationFinding } from "./gonogo-calibration.ts";
import type { GateSnapshot } from "./gonogo-corpus.ts";
import { score } from "./gonogo-score.ts";
import { strictError } from "./report.ts";

export function caughtSession(snapshot: GateSnapshot, findings: CalibrationFinding[], seed: string): LabelSession {
  const { id } = snapshot;
  return { snapshot: id, ...blindFindings(id, [...findings, ...(snapshot.codex?.findings ?? [])], seed), elsewhere: [] };
}

export function readCaught(session: LabelSession, answer: unknown): Assessments {
  const error = strictError(answer, labelSchema);
  if (error) throw new Error(`invalid caught answer: ${error}`);
  return Object.fromEntries(readLabels(session, answer).flatMap(({ members, label }, index) =>
    members.map((id) => [id, { group: `${session.snapshot}:${index}`, label, worthFixing: "not-applicable" }]),
  ));
}

/** The gate only credits matches to Codex on the replayed deciding snapshot. */
export function gateCaught(
  snapshot: GateSnapshot, findings: CalibrationFinding[], runs: (1 | 2)[], { opus, neon }: { opus: Assessments; neon: Assessments },
) {
  const snapshots = [snapshot];
  const replayed = [snapshot.id];
  const arm = { arm: "calibration", trunkr: findings, failed: [] };
  const toJudgement = (given: Assessments): Judgement => new Map(Object.entries(given).map(([id, { group, label }]) =>
    [id, { group, label, elsewhere: new Set() }],
  ));
  const judges: [Judgement, Judgement] = [toJudgement(opus), toJudgement(neon)];
  const answers = armAnswers(snapshots, replayed, arm, judges);
  const result = score({ snapshots, trunkr: findings, failed: [], answers }).cohorts.deciding?.caught;
  if (!result) throw new Error("the deciding snapshot has no gate-style caught count");
  return {
    perRun: runs.map((run) => run === 1 ? result.perRun[0] : result.perRun[1]),
    realCodex: result.realCodex,
    agreement: agreement(snapshots, replayed, [arm], judges),
  };
}

export type GateCaught = ReturnType<typeof gateCaught>;

export function caughtTotals(counts: GateCaught[], runs: (1 | 2)[]) {
  const perRun = runs.map((_, index) => counts.reduce((total, row) => total + (row.perRun[index] ?? 0), 0));
  const mean = perRun.reduce((total, count) => total + count, 0) / runs.length;
  const realCodex = counts.reduce((total, row) => total + row.realCodex, 0);
  const agreement = { pairs: { agreed: 0, asked: 0 }, labels: { agreed: 0, asked: 0 }, earlier: { agreed: 0, asked: 0 } };
  for (const row of counts) {
    for (const step of ["pairs", "labels", "earlier"] as const) {
      agreement[step].agreed += row.agreement[step].agreed;
      agreement[step].asked += row.agreement[step].asked;
    }
  }
  return { perRun, mean, realCodex, agreement };
}

export function caughtGuardrail(current: ReturnType<typeof caughtTotals>, baseline: ReturnType<typeof caughtTotals>) {
  return { current, baseline, passed: current.mean >= baseline.mean - 1 };
}

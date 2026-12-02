// The go/no-go gate's matching, metrics and pass rule, from Dhruv's blind labels and his
// "same defect" answers. See "Go/no-go gate (M1)" in docs/spec.md.
import type { Cohort, CodexFinding, GateSnapshot } from "./gonogo-corpus.ts";

/** One finding from one trunkr replay run of a snapshot. `key` is trunkr's finding key. */
export type TrunkrFinding = {
  id: string;
  snapshot: string;
  run: 1 | 2;
  path: string;
  startLine: number | null;
  endLine: number | null;
  category: string;
  /** Null when the report carried no key, so only file, category and lines can pair it. */
  key: string | null;
  title: string;
  text: string;
};

/**
 * A question for Dhruv: are `a` and `b` the same defect? A "match" pairs a trunkr finding (`a`)
 * with a Codex finding (`b`); "shared" pairs findings of the two trunkr runs at one snapshot.
 */
export type Pair = { id: string; kind: "match" | "shared"; a: string; b: string };

export type Label = "real" | "not-real" | "unsure";

export type Answers = {
  pairs: Record<string, "yes" | "no">;
  /** Keyed by Codex finding id, or by a trunkr shared group's name (its smallest finding id). */
  labels: Record<string, Label>;
  /** For a trunkr group: the earlier Codex findings on its PR that are the same defect (none: empty). */
  earlier: Record<string, string[]>;
};

/** Lines apart, or 0 when either side has no line, since then only the file can be compared. */
function gap(a: { startLine: number | null; endLine: number | null }, b: { startLine: number | null; endLine: number | null }): number {
  if (a.startLine === null || b.startLine === null) return 0;
  const [a0, a1] = [Math.min(a.startLine, a.endLine ?? a.startLine), Math.max(a.startLine, a.endLine ?? a.startLine)];
  const [b0, b1] = [Math.min(b.startLine, b.endLine ?? b.startLine), Math.max(b.startLine, b.endLine ?? b.startLine)];
  if (a0 <= b1 && b0 <= a1) return 0;
  return Math.min(Math.abs(a0 - b1), Math.abs(b0 - a1));
}

const window = 15;
const prOf = (snapshot: GateSnapshot) => `${snapshot.repo}#${snapshot.pr}`;

function index(snapshots: GateSnapshot[]) {
  const byId = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot]));
  const codex = new Map<string, { finding: CodexFinding; snapshot: GateSnapshot }>();
  for (const snapshot of snapshots) for (const finding of snapshot.codex?.findings ?? []) codex.set(finding.id, { finding, snapshot });
  const snapshotOf = (finding: TrunkrFinding) => {
    const snapshot = byId.get(finding.snapshot);
    if (!snapshot) throw new Error(`finding ${finding.id} names an unknown snapshot`);
    return snapshot;
  };
  return { codex, snapshotOf };
}

/**
 * Candidate "same defect" pairs: a trunkr finding and a Codex finding on the same PR (any snapshot)
 * in the same file within 15 lines; and findings of the two runs at one snapshot with the same key,
 * or the same file and category within 15 lines.
 */
export function candidatePairs(snapshots: GateSnapshot[], trunkr: TrunkrFinding[]): Pair[] {
  const { codex, snapshotOf } = index(snapshots);
  const pairs: Pair[] = [];
  for (const finding of trunkr) {
    const pr = prOf(snapshotOf(finding));
    for (const { finding: other, snapshot } of codex.values()) {
      if (prOf(snapshot) === pr && other.path === finding.path && gap(finding, other) <= window) {
        pairs.push({ id: `${finding.id}~${other.id}`, kind: "match", a: finding.id, b: other.id });
      }
    }
  }
  for (const a of trunkr.filter(({ run }) => run === 1)) {
    for (const b of trunkr.filter(({ run, snapshot }) => run === 2 && snapshot === a.snapshot)) {
      const near = a.path === b.path && a.category === b.category && gap(a, b) <= window;
      if ((a.key !== null && a.key === b.key) || near) pairs.push({ id: `${a.id}~${b.id}`, kind: "shared", a: a.id, b: b.id });
    }
  }
  return pairs;
}

/** Each trunkr finding's group name: confirmed shared pairs join findings, named by the smallest id. */
export function shareGroups(trunkr: TrunkrFinding[], pairs: Pair[], answers: Answers["pairs"]): Map<string, string> {
  const parent = new Map(trunkr.map(({ id }) => [id, id]));
  const root = (id: string): string => {
    const up = parent.get(id) ?? id;
    return up === id ? id : root(up);
  };
  for (const pair of pairs) {
    if (pair.kind !== "shared" || answers[pair.id] !== "yes") continue;
    const [a, b] = [root(pair.a), root(pair.b)];
    if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
  }
  return new Map(trunkr.map(({ id }) => [id, root(id)]));
}

/** For each trunkr finding, the Codex findings on its PR at earlier snapshots, in any file. */
export function earlierOptions(snapshots: GateSnapshot[], trunkr: TrunkrFinding[]): Record<string, string[]> {
  const { codex, snapshotOf } = index(snapshots);
  const options: Record<string, string[]> = {};
  for (const finding of trunkr) {
    const own = snapshotOf(finding);
    const earlier = [...codex.values()].filter(({ snapshot }) => prOf(snapshot) === prOf(own) && Date.parse(snapshot.at) < Date.parse(own.at));
    if (earlier.length) options[finding.id] = earlier.map(({ finding: other }) => other.id);
  }
  return options;
}

export type CohortScore = {
  snapshots: number;
  /** perRun: real Codex findings matched at the same snapshot; mean: the mean of each run's share. */
  caught: { perRun: [number, number]; realCodex: number; mean: number | null } | null;
  /** Real trunkr findings with no Codex match on their PR, per run. */
  extra: { perRun: [number, number]; mean: number };
  /** Both runs pooled; a confirmed shared group is one finding. Unsure counts as not real. */
  trunkr: { findingsPerRun: [number, number]; distinct: number; real: number; notReal: number; unsure: number; noise: number };
  codex: { findings: number; real: number; notReal: number; unsure: number; noise: number } | null;
  /** Trunkr findings Codex reported only at a later snapshot of the PR. Outside the pass rule. */
  earlierThanCodex: { findings: number; real: number } | null;
};

export type ScoreResult = {
  /** Answers still needed. Labels and earlier-finding answers are counted once every pair is answered. */
  missing: { pairs: number; labels: number; earlier: number };
  failed: { snapshot: string; run: 1 | 2 }[];
  cohorts: Partial<Record<Cohort, CohortScore>>;
};

const tally = (labels: (Label | undefined)[]) => {
  const real = labels.filter((label) => label === "real").length;
  const notReal = labels.filter((label) => label === "not-real").length;
  const unsure = labels.filter((label) => label === "unsure").length;
  return { real, notReal, unsure, noise: labels.length ? (notReal + unsure) / labels.length : 0 };
};

/**
 * Scores the replayed snapshots (default: all). Codex findings at every snapshot in `snapshots`
 * count as matches; only those at replayed snapshots are labelled and scored.
 */
export function score(input: {
  snapshots: GateSnapshot[];
  replayed?: string[];
  trunkr: TrunkrFinding[];
  failed: { snapshot: string; run: 1 | 2 }[];
  answers: Answers;
}): ScoreResult {
  const { snapshots, trunkr, failed, answers } = input;
  const replayed = new Set(input.replayed ?? snapshots.map(({ id }) => id));
  const { codex, snapshotOf } = index(snapshots);
  const pairs = candidatePairs(snapshots, trunkr);
  const unansweredPairs = pairs.filter(({ id }) => answers.pairs[id] === undefined).length;
  if (unansweredPairs) return { missing: { pairs: unansweredPairs, labels: 0, earlier: 0 }, failed, cohorts: {} };

  const groupOf = shareGroups(trunkr, pairs, answers.pairs);
  const groups = new Map<string, TrunkrFinding[]>();
  for (const finding of trunkr) groups.set(groupOf.get(finding.id) as string, [...(groups.get(groupOf.get(finding.id) as string) ?? []), finding]);

  const options = earlierOptions(snapshots, trunkr);
  const matches = new Map<string, Set<string>>([...groups.keys()].map((name) => [name, new Set<string>()]));
  for (const pair of pairs) if (pair.kind === "match" && answers.pairs[pair.id] === "yes") matches.get(groupOf.get(pair.a) as string)?.add(pair.b);
  let missingEarlier = 0;
  for (const [name, members] of groups) {
    const offered = new Set(members.flatMap(({ id }) => options[id] ?? []));
    const answer = answers.earlier[name];
    if (answer) for (const id of answer) if (offered.has(id)) matches.get(name)?.add(id);
    if (!answer && offered.size && !matches.get(name)?.size) missingEarlier += 1;
  }
  const labelled = [...codex.values()].filter(({ snapshot }) => replayed.has(snapshot.id)).map(({ finding }) => finding.id);
  const missingLabels = [...groups.keys(), ...labelled].filter((id) => answers.labels[id] === undefined).length;
  if (missingLabels || missingEarlier) return { missing: { pairs: 0, labels: missingLabels, earlier: missingEarlier }, failed, cohorts: {} };

  const cohorts: Partial<Record<Cohort, CohortScore>> = {};
  for (const cohort of ["deciding", "inferred", "not-reviewed"] as const) {
    const inCohort = snapshots.filter((snapshot) => snapshot.cohort === cohort && replayed.has(snapshot.id));
    if (!inCohort.length) continue;
    const ids = new Set(inCohort.map(({ id }) => id));
    const cohortGroups = [...groups].filter(([, members]) => ids.has((members[0] as TrunkrFinding).snapshot));
    const inRun = (members: TrunkrFinding[], run: 1 | 2) => members.some((member) => member.run === run);
    const codexHere = [...codex.values()].filter(({ snapshot }) => ids.has(snapshot.id));
    const realCodex = codexHere.filter(({ finding }) => answers.labels[finding.id] === "real");
    const hasCodex = inCohort.some((snapshot) => snapshot.codex !== null);

    const caughtIn = (run: 1 | 2) =>
      realCodex.filter(({ finding, snapshot }) =>
        cohortGroups.some(([name, members]) => members[0]?.snapshot === snapshot.id && inRun(members, run) && matches.get(name)?.has(finding.id)),
      ).length;
    const extraIn = (run: 1 | 2) =>
      cohortGroups.filter(([name, members]) => inRun(members, run) && answers.labels[name] === "real" && !matches.get(name)?.size).length;
    const caught: [number, number] = [caughtIn(1), caughtIn(2)];
    const extra: [number, number] = [extraIn(1), extraIn(2)];
    const later = cohortGroups.filter(([name, members]) => {
      const matched = [...(matches.get(name) ?? [])];
      const at = Date.parse(snapshotOf(members[0] as TrunkrFinding).at);
      return matched.length > 0 && matched.every((id) => Date.parse((codex.get(id) as { snapshot: GateSnapshot }).snapshot.at) > at);
    });
    const count = (run: 1 | 2) => trunkr.filter((finding) => finding.run === run && ids.has(finding.snapshot)).length;

    cohorts[cohort] = {
      snapshots: inCohort.length,
      caught: hasCodex
        ? { perRun: caught, realCodex: realCodex.length, mean: realCodex.length ? (caught[0] + caught[1]) / 2 / realCodex.length : null }
        : null,
      extra: { perRun: extra, mean: (extra[0] + extra[1]) / 2 },
      trunkr: { findingsPerRun: [count(1), count(2)], distinct: cohortGroups.length, ...tally(cohortGroups.map(([name]) => answers.labels[name])) },
      codex: hasCodex ? { findings: codexHere.length, ...tally(codexHere.map(({ finding }) => answers.labels[finding.id])) } : null,
      earlierThanCodex: hasCodex ? { findings: later.length, real: later.filter(([name]) => answers.labels[name] === "real").length } : null,
    };
  }
  return { missing: { pairs: 0, labels: 0, earlier: 0 }, failed, cohorts };
}

export type Verdict = "pass" | "fail" | "inconclusive";

/** The pass rule, applied to the deciding cohort only. */
export function verdict(deciding: CohortScore): Verdict {
  if (!deciding.caught || !deciding.codex || deciding.caught.realCodex < 10 || deciding.caught.mean === null) return "inconclusive";
  const pass = deciding.caught.mean >= 0.8 && deciding.extra.mean >= 1 && deciding.trunkr.noise <= deciding.codex.noise;
  return pass ? "pass" : "fail";
}

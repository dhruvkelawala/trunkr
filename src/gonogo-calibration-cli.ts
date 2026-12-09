import { mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { labelPrompt, labelSchema } from "./gonogo-bakeoff.ts";
import {
  calibrationMetrics, calibrationPrompt, calibrationSchema, calibrationScore, calibrationSession, confirmedDefects, isSevereFix, precisionOf, severeGuardrail, readCalibration,
  type Assessments, type CalibrationFinding,
} from "./gonogo-calibration.ts";
import { CalibrationError, json, judgingDirectory, loadCalibration, privateDirectory, writeCalibrationJson } from "./gonogo-calibration-data.ts";
import { caughtGuardrail, caughtSession, caughtTotals, gateCaught, readCaught, type GateCaught } from "./gonogo-calibration-gate.ts";
import { claudeJudge, JudgeModelMismatch, JudgeToolError, waitForJudgeRetry, type Judge, type JudgeDiagnostics, type JudgeFailureReason } from "./gonogo-judges.ts";
import { neonJudge } from "./gonogo-neon-judge.ts";
import { checkoutFor, makeStores } from "./gonogo-workplace.ts";
import { sha256 } from "./selector-gate.ts";

const endpoint = "http://127.0.0.1:8317";
const judges = {
  opus: { model: "claude-opus-5-5", effort: "high", route: "Claude CLI over Anthropic Messages" },
  neon: { model: "gemini-4-neon", effort: "high", route: "Gemini generateContent with thinkingLevel HIGH" },
  fable: { model: "claude-fable-5-2", effort: "medium", route: "Claude CLI over Anthropic Messages" },
};
type JudgeName = keyof typeof judges;
const caughtJudgeNames: JudgeName[] = ["opus", "neon"];
const judgeNames: JudgeName[] = [...caughtJudgeNames, "fable"];
const isJudgeName = (name: string): name is JudgeName => Object.hasOwn(judges, name);

type Corpus = Awaited<ReturnType<typeof loadCalibration>>;
type Session = ReturnType<typeof calibrationSession>;
type Stage = "calibration" | "caught";
const fableMismatch = "the requested Fable model was not served; scoring is held";
const protocols = {
  calibration: { schema: calibrationSchema, prompt: calibrationPrompt, read: readCalibration },
  caught: { schema: labelSchema, prompt: labelPrompt, read: readCaught },
};
type Saved = {
  sessionSha256: string;
  answer?: unknown;
  diagnostics?: JudgeDiagnostics;
  exhausted?: boolean;
  failureReason?: JudgeFailureReason;
};
type Range = Pick<Corpus["snapshots"][number], "id" | "repo" | "head" | "base" | "partition">;
type ReferenceRow = {
  range: Range;
  codexSha256: string | null;
  included: boolean;
  fixTier: { findings: number; worthFixing: number };
  caught: GateCaught | null;
};
type Reference = { version: 2; rows: ReferenceRow[]; runNumbers: (1 | 2)[]; defects: CalibrationFinding[][] };

function options(args: string[]) {
  const [command, directory, ...rest] = args;
  if (command === "--help") {
    process.stdout.write(usage);
    process.exit(0);
  }
  if (command === "advance") {
    const [flag, best] = rest;
    if (!directory || rest.length !== 2 || flag !== "--best" || !best?.startsWith("/")) throw new CalibrationError(usage);
    return { command, directory, best } as const;
  }
  if ((command !== "judge" && command !== "score") || !directory) throw new CalibrationError(usage);
  let jobs = 3;
  let repetitions: 1 | 2 = 2;
  let baseline: string | undefined;
  let judge: JudgeName | undefined;
  let stage: Stage = "calibration";
  let decidingOnly = false;
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]!;
    const value = rest[i + 1];
    if (!value || seen.has(flag)) throw new CalibrationError(usage);
    seen.add(flag);
    if (flag === "--baseline" && value.startsWith("/")) baseline = value;
    else if (flag === "--runs" && (value === "1" || value === "2")) repetitions = value === "1" ? 1 : 2;
    else if (flag === "--judge" && command === "judge" && isJudgeName(value)) judge = value;
    else if (flag === "--stage" && command === "judge" && value === "caught") stage = value;
    else if (flag === "--cohort" && value === "deciding") decidingOnly = true;
    else if (flag === "--jobs" && command === "judge" && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) jobs = Number(value);
    else throw new CalibrationError(usage);
  }
  const caught = stage === "caught";
  if (caught && judge === "fable") throw new CalibrationError("caught is judged by Opus and Neon");
  const names = judge ? [judge] : caught ? caughtJudgeNames : judgeNames;
  return { command, directory, baseline, repetitions, jobs, names, stage, decidingOnly } as const;
}

const usage = "usage: bun src/gonogo-calibration-cli.ts judge <dir> [--stage caught] [--judge opus|neon|fable] [--baseline <report.json>] [--cohort deciding] [--runs 1|2] [--jobs <n>]\n" +
  "       bun src/gonogo-calibration-cli.ts score <dir> [--baseline <report.json>] [--cohort deciding] [--runs 1|2]\n" +
  "       bun src/gonogo-calibration-cli.ts advance <tuning-dir> --best <report.json>\n";

const rangeOf = ({ id, repo, head, base, partition }: Range) => ({ id, repo, head, base, partition });
function codexHashes(corpus: Corpus) {
  return new Map(corpus.gate.map(({ id, codex }) => [id, sha256(JSON.stringify(codex?.findings ?? []))]));
}

function pooledPrecision(rows: ReferenceRow[]) {
  const findings = rows.reduce((sum, row) => sum + row.fixTier.findings, 0);
  const worthFixing = rows.reduce((sum, row) => sum + row.fixTier.worthFixing, 0);
  return { findings, worthFixing, precision: findings ? worthFixing / findings : null };
}

async function tuningRows(path: string) {
  const file = await realpath(path).catch(() => { throw new CalibrationError("finish scoring tuning before comparing attempts"); });
  await privateDirectory(dirname(file));
  const { reference } = await json<{ reference?: Reference }>(file);
  if (reference?.version !== 2 || !Array.isArray(reference.rows) || !reference.rows.length || reference.rows.some((row) =>
    row?.range?.partition !== "tuning" || typeof row.range.id !== "string" || typeof row.included !== "boolean" ||
    !Number.isSafeInteger(row.fixTier?.findings) || row.fixTier.findings < 0 ||
    !Number.isSafeInteger(row.fixTier?.worthFixing) || row.fixTier.worthFixing < 0 || row.fixTier.worthFixing > row.fixTier.findings)) {
    throw new CalibrationError("advance needs two scored tuning reports");
  }
  const rows = new Map(reference.rows.map((row) => [row.range.id, row]));
  if (rows.size !== reference.rows.length) throw new CalibrationError("a tuning report repeats a snapshot");
  return { file, rows };
}

async function advance(dir: string, best: string) {
  const [previousReport, trialReport] = await Promise.all([tuningRows(best), tuningRows(`${dir}/report.json`)]);
  if (previousReport.file === trialReport.file) throw new CalibrationError("use a separate best kept tuning report");
  const { rows: previous } = previousReport;
  const { rows: trial } = trialReport;
  if (previous.size !== trial.size || [...previous].some(([id, row]) => {
    const candidate = trial.get(id);
    return !candidate || JSON.stringify(rangeOf(row.range)) !== JSON.stringify(rangeOf(candidate.range));
  })) throw new CalibrationError("the tuning reports describe different frozen snapshot ranges");
  const shared = [...trial].filter(([id, row]) => row.included && previous.get(id)?.included);
  if (!shared.length) throw new CalibrationError("no shared eligible tuning snapshots; the attempt cannot be compared");
  const before = pooledPrecision(shared.map(([id]) => previous.get(id)!));
  const after = pooledPrecision(shared.map(([, row]) => row));
  const gained = before.findings > 0 && after.findings > 0 &&
    BigInt(after.worthFixing) * BigInt(before.findings) > BigInt(before.worthFixing) * BigInt(after.findings);
  return { comparedSnapshots: shared.length, before, after, next: gained ? "deciding" : "stop" };
}

async function baselineOf(path: string, dir: string, corpus: Corpus, decidingOnly: boolean) {
  const file = await realpath(path).catch(() => { throw new CalibrationError("the named baseline report does not exist"); });
  await privateDirectory(dirname(file));
  if (file === `${dir}/report.json`) throw new CalibrationError("use a different calibration directory from the named baseline");
  const { reference } = await json<{ reference?: Reference }>(file);
  if (reference?.version !== 2 || !Array.isArray(reference.rows) ||
      !Array.isArray(reference.defects) || !Array.isArray(reference.runNumbers) || !reference.runNumbers.length ||
      new Set(reference.runNumbers).size !== reference.runNumbers.length ||
      reference.runNumbers.some((run) => run !== 1 && run !== 2)) {
    throw new CalibrationError("score the frozen baseline with the current calibration judges first");
  }
  if (reference.runNumbers.length !== 2) throw new CalibrationError("severe retention requires two scored baseline runs");
  const expected = decidingOnly ? reference.rows.filter(({ range }) => range.partition === "deciding") : reference.rows;
  const rows = new Map(expected.map((row) => [row.range.id, row]));
  const hashes = codexHashes(corpus);
  if (rows.size !== corpus.snapshots.length || expected.length !== rows.size || corpus.replays.baseDisagreements ||
      corpus.snapshots.some((snapshot) => {
        const row = rows.get(snapshot.id);
        return !row || JSON.stringify(rangeOf(row.range)) !== JSON.stringify(rangeOf(snapshot)) || row.codexSha256 !== (hashes.get(snapshot.id) ?? null);
      })) throw new CalibrationError("the baseline report does not describe these frozen snapshot ranges");
  const snapshots = new Set(corpus.snapshots.map(({ id }) => id));
  const ids = new Set<string>();
  const defects = reference.defects.flatMap((defect) => {
    if (!Array.isArray(defect) || !defect.length) throw new CalibrationError("the baseline contains an empty defect");
    if (!snapshots.has(defect[0]!.snapshot)) return [];
    return [defect.map((finding) => {
      if (finding.snapshot !== defect[0]!.snapshot || ids.has(finding.id) ||
          !reference.runNumbers.includes(finding.run) || !["fix", "note"].includes(finding.tier)) {
        throw new CalibrationError("the baseline contains an invalid finding");
      }
      ids.add(finding.id);
      return { ...finding, id: `baseline:${finding.id}` };
    })];
  });
  return { file, runNumbers: reference.runNumbers, defects, rows };
}

function sessionsOf(corpus: Corpus, seed: string, findings: CalibrationFinding[]) {
  return corpus.snapshots.flatMap((snapshot) => {
    const here = findings.filter((finding) => finding.snapshot === snapshot.id);
    return here.length ? [{ snapshot, session: calibrationSession(snapshot.id, here, seed) }] : [];
  });
}

function fableSessions(corpus: Corpus, seed: string, opus: Assessments) {
  return sessionsOf(corpus, seed, corpus.findings.filter(({ id }) => opus[id]?.worthFixing === "yes"));
}

type SessionEntry = { snapshot: Corpus["snapshots"][number]; session: Session };
function caughtSessions(corpus: Corpus, seed: string, excluded: Set<string>): SessionEntry[] {
  const gate = new Map(corpus.gate.map((snapshot) => [snapshot.id, snapshot]));
  return corpus.snapshots.flatMap((snapshot) => {
    const original = gate.get(snapshot.id);
    if (!original?.codex?.findings.length || excluded.has(snapshot.id)) return [];
    const findings = corpus.findings.filter((finding) => finding.snapshot === snapshot.id);
    return [{ snapshot, session: caughtSession(original, findings, seed) }];
  });
}

const answerPath = (dir: string, name: JudgeName, id: string) => `${dir}/${name}-${id}.json`;
function sessionHash({ session, snapshot: { id, repo, head, partition, base } }: SessionEntry, name: JudgeName, stage: Stage) {
  const protocol = protocols[stage];
  return sha256(JSON.stringify({
    version: 1, session, snapshot: { id, repo, head, partition, base }, judge: judges[name], schema: protocol.schema,
    instructions: protocol.prompt(session, { base, checkout: "", tools: "" }),
  }));
}

async function savedEntry(dir: string, name: JudgeName, entry: SessionEntry, stage: Stage) {
  const path = answerPath(dir, name, entry.snapshot.id);
  if (!await Bun.file(path).exists()) return null;
  const saved = await json<Saved>(path);
  return saved.sessionSha256 === sessionHash(entry, name, stage) ? saved : null;
}

const emptyDiagnostics = () => ({ attempts: 0, multipleSubmitTurns: 0, unexpectedReadTurns: 0, infrastructureRetries: 0 });

function countAttempts(total: ReturnType<typeof emptyDiagnostics>, next: JudgeDiagnostics) {
  total.attempts += next.attempts;
  total.multipleSubmitTurns += next.multipleSubmitTurns;
  total.unexpectedReadTurns += next.unexpectedReadTurns;
  total.infrastructureRetries += next.infrastructureRetries ?? 0;
}

function failureOf(saved: Saved | null): JudgeFailureReason | undefined {
  if (!saved || saved.answer !== undefined) return undefined;
  if (saved.exhausted) return "finalization-exhausted";
  return saved.failureReason ?? (saved.diagnostics ? "previous-session-error" : undefined);
}

async function collectJudgements(dir: string, sessions: SessionEntry[], names: JudgeName[], stage: Stage) {
  const summary = () => ({
    ...emptyDiagnostics(), required: sessions.length, completed: 0, completionRate: null as number | null,
    failed: 0, exhausted: 0, savedWithoutDiagnostics: 0,
    failureReasons: {} as Partial<Record<JudgeFailureReason, number>>,
  });
  const judging = { opus: summary(), neon: summary(), fable: summary() };
  const judgements: Record<JudgeName, ReturnType<typeof readCalibration>> = { opus: {}, neon: {}, fable: {} };
  const failures: { judge: JudgeName; snapshot: string; reason: JudgeFailureReason; stage: Stage }[] = [];
  for (const name of names) {
    const track = judging[name];
    for (const entry of sessions) {
      const saved = await savedEntry(dir, name, entry, stage);
      if (saved?.diagnostics) countAttempts(track, saved.diagnostics);
      const reason = failureOf(saved);
      if (reason) {
        track.failed++;
        failures.push({ judge: name, snapshot: entry.snapshot.id, reason, stage });
        track.failureReasons[reason] = (track.failureReasons[reason] ?? 0) + 1;
        if (reason === "finalization-exhausted") track.exhausted++;
      }
      if (saved?.answer === undefined) continue;
      Object.assign(judgements[name], protocols[stage].read(entry.session, saved.answer));
      track.completed++;
      if (!saved.diagnostics) track.savedWithoutDiagnostics++;
    }
    if (track.required) track.completionRate = track.completed / track.required;
  }
  return { judgements, judging, failures };
}

function requireJudged(judging: Record<JudgeName, { completed: number; failed: number; required: number }>, names: JudgeName[], stage: Stage) {
  for (const name of names) {
    const { failed, completed, required } = judging[name];
    if (completed + failed !== required) throw new CalibrationError(`a ${name} judgement is missing or stale for ${stage}; finish judging before scoring`);
  }
}

function makeJudges(key: string, workRoot: string): Record<JudgeName, Judge> {
  const claude = (name: "opus" | "fable") => claudeJudge({
    ...judges[name], baseUrl: endpoint, key, workRoot, requireReportedModel: true,
    claude: process.env.TRUNKR_CLAUDE || Bun.which("claude") || "claude",
    bwrap: process.env.TRUNKR_BWRAP || Bun.which("bwrap") || "bwrap",
  });
  return {
    opus: claude("opus"),
    fable: claude("fable"),
    neon: neonJudge({ baseUrl: endpoint, key }),
  };
}

async function judgeAll(dir: string, sessions: SessionEntry[], jobs: number, names: JudgeName[], stage: Stage) {
  const key = process.env.TRUNKR_MODEL_KEY;
  if (!key) throw new CalibrationError("TRUNKR_MODEL_KEY is not set");
  const work = await mkdtemp(`${dir}/work-`);
  const stop = new AbortController();
  let failure: unknown;
  let processed = 0;
  let next = 0;
  let consecutiveFailures = 0;
  const judgeFailures = { opus: 0, neon: 0, fable: 0 };
  let probableOutage = false;
  function recordOutcome(name: JudgeName, outcome: "complete" | JudgeFailureReason | null) {
    if (outcome === null || stop.signal.aborted) return;
    if (name === "fable" && outcome === "model-mismatch") {
      failure = new CalibrationError(fableMismatch);
      stop.abort();
      return;
    }
    const completed = outcome === "complete";
    consecutiveFailures = completed ? 0 : consecutiveFailures + 1;
    judgeFailures[name] = completed ? 0 : judgeFailures[name] + 1;
    if (consecutiveFailures === 5 || judgeFailures[name] === 5) {
      probableOutage = true;
      failure = new CalibrationError("five consecutive judgements failed; probable outage");
      stop.abort();
    }
  }
  try {
    const jury = makeJudges(key, work);
    await makeStores(work, sessions.flatMap(({ snapshot }) => snapshot.source ? [] : [snapshot.repo]));
    async function worker() {
      while (!stop.signal.aborted && next < sessions.length) {
        const entry = sessions[next++]!;
        const { snapshot } = entry;
        let checkout: string | undefined;
        try {
          const pending: JudgeName[] = [];
          for (const name of names) {
            const saved = await savedEntry(dir, name, entry, stage);
            if (failureOf(saved)) continue;
            if (saved?.answer === undefined) pending.push(name);
            else protocols[stage].read(entry.session, saved.answer);
          }
          if (pending.length) {
            checkout = await checkoutFor(work, { ...snapshot, id: crypto.randomUUID() }, snapshot.base).catch(() => undefined);
            if (checkout) {
              const where = checkout;
              await Promise.all(pending.map(async (name) => {
                try {
                  recordOutcome(name, await judgeSnapshot(jury[name], name, entry, where, dir, stop.signal, stage));
                } catch (error) {
                  failure ??= error;
                  stop.abort();
                }
              }));
            } else {
              for (const name of pending) {
                if (stop.signal.aborted) break;
                await writeCalibrationJson(answerPath(dir, name, snapshot.id), {
                  sessionSha256: sessionHash(entry, name, stage), failureReason: "checkout-unavailable",
                } satisfies Saved);
                recordOutcome(name, "checkout-unavailable");
              }
            }
          }
          if (!stop.signal.aborted) {
            process.stderr.write(`\r${names.join("+")} ${++processed}/${sessions.length} snapshots processed`);
          }
        } catch (error) {
          failure ??= error;
          stop.abort();
        } finally {
          if (checkout) await rm(checkout, { recursive: true, force: true });
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(jobs, sessions.length) }, worker));
  } finally {
    await rm(work, { recursive: true, force: true });
    process.stderr.write("\n");
  }
  const { judging } = await collectJudgements(dir, sessions, names, stage);
  const progress = { snapshotsProcessed: processed, probableOutage, judging: Object.fromEntries(names.map((name) => [name, judging[name]])) };
  const progressFile = names.length === 1 ? `progress-${names[0]}.json` : "progress.json";
  await writeCalibrationJson(`${dir}/${progressFile}`, progress);
  if (failure) {
    print(progress);
    throw failure;
  }
  return progress;
}

async function judgeSnapshot(judge: Judge, name: JudgeName, entry: SessionEntry, checkout: string, dir: string, stop: AbortSignal, stage: Stage) {
  const path = answerPath(dir, name, entry.snapshot.id);
  const sessionSha256 = sessionHash(entry, name, stage);
  const diagnostics = emptyDiagnostics();
  const protocol = protocols[stage];
  const where = { checkout, base: entry.snapshot.base, tools: judge.tools(checkout) };
  const prompt = protocol.prompt(entry.session, where);
  const validate = (answer: unknown) => { protocol.read(entry.session, answer); };
  const attempts = name === "neon" ? 1 : 3;
  const oneAttempt = { ...emptyDiagnostics(), attempts: 1 };
  const fail = async (failureReason: JudgeFailureReason) => {
    await writeCalibrationJson(path, { sessionSha256, diagnostics, failureReason } satisfies Saved);
    return failureReason;
  };
  const input = { prompt, schema: protocol.schema, checkout, base: where.base, validate };
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (stop.aborted) return null;
    const signal = AbortSignal.any([stop, AbortSignal.timeout(45 * 60_000)]);
    let result;
    try {
      result = await judge.ask(input, signal).catch(async (error: unknown) => {
        if (name === "neon" || !(error instanceof JudgeToolError) || error.diagnostics.attempts !== 0 || signal.aborted) throw error;
        await waitForJudgeRetry(8_000, signal);
        if (signal.aborted) throw error;
        diagnostics.infrastructureRetries++;
        return judge.ask(input, signal);
      });
    } catch (error) {
      if (stop.aborted) return null;
      if (error instanceof JudgeToolError) {
        countAttempts(diagnostics, error.diagnostics);
        return fail(error.reason);
      }
      countAttempts(diagnostics, oneAttempt);
      return fail(error instanceof JudgeModelMismatch ? "model-mismatch" : "session-error");
    }
    countAttempts(diagnostics, result.diagnostics ?? oneAttempt);
    try {
      validate(result.answer);
    } catch {
      continue;
    }
    // Persist the choices without model commentary, which can quote private code or credentials.
    const answer = { defects: (result.answer as { defects: object[] }).defects.map((defect) => ({ ...defect, reason: "" })) };
    await writeCalibrationJson(path, { sessionSha256, answer, diagnostics });
    return "complete" as const;
  }
  return fail("invalid-answer");
}

const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

type Baseline = Awaited<ReturnType<typeof baselineOf>> | null;
type Collection = Awaited<ReturnType<typeof collectJudgements>>;

async function judgeCalibration(
  path: string, corpus: Corpus, seed: string, sessions: SessionEntry[], jobs: number, names: JudgeName[],
) {
  const first = names.filter((name) => name !== "fable");
  const ordinary = first.length ? await judgeAll(path, sessions, jobs, first, "calibration") : null;
  if (!names.includes("fable")) {
    print(ordinary);
    return;
  }
  const opus = await collectJudgements(path, sessions, ["opus"], "calibration");
  requireJudged(opus.judging, ["opus"], "calibration");
  const fable = await judgeAll(path, fableSessions(corpus, seed, opus.judgements.opus), jobs, ["fable"], "calibration");
  const progress = ordinary ? { ...ordinary, judging: { ...ordinary.judging, ...fable.judging } } : fable;
  if (ordinary) await writeCalibrationJson(`${path}/progress.json`, progress);
  print(progress);
}

async function collectCalibration(path: string, corpus: Corpus, seed: string, sessions: SessionEntry[]) {
  const primary = await collectJudgements(path, sessions, caughtJudgeNames, "calibration");
  const fable = await collectJudgements(path, fableSessions(corpus, seed, primary.judgements.opus), ["fable"], "calibration");
  return {
    judgements: { ...primary.judgements, fable: fable.judgements.fable },
    judging: { ...primary.judging, fable: fable.judging.fable },
    failures: [...primary.failures, ...fable.failures],
  };
}

function baselineExclusions(baseline: Baseline) {
  return [...(baseline?.rows ?? [])].filter(([, row]) => !row.included).map(([id]) => id);
}

function compareBaseline(
  baseline: NonNullable<Baseline>, findings: CalibrationFinding[], included: Set<string>,
  judgements: Collection["judgements"], current: ReturnType<typeof caughtTotals> | null,
) {
  const rows = [...baseline.rows].filter(([id]) => included.has(id)).map(([, row]) => row);
  const severe = severeGuardrail(findings, baseline.defects.filter((defect) => included.has(defect[0]!.snapshot)), judgements);
  const caught = current ? caughtGuardrail(current, caughtTotals(rows.flatMap(({ caught }) => caught ? [caught] : []), baseline.runNumbers)) : null;
  return {
    severe, caught, passed: caught ? severe.passed && caught.passed : null,
    baselineFixTier: pooledPrecision(rows),
  };
}

async function scoreAll(dir: string, corpus: Corpus, ordinary: Collection, baseline: Baseline) {
  if (ordinary.judging.fable.failureReasons["model-mismatch"]) throw new CalibrationError(fableMismatch);
  requireJudged(ordinary.judging, judgeNames, "calibration");
  const { judgements, judging } = ordinary;
  const excludedByBaseline = baselineExclusions(baseline);
  const excluded = new Set([...excludedByBaseline, ...ordinary.failures.map(({ snapshot }) => snapshot)]);
  const judgeDir = await judgingDirectory(dir, "caught");
  const gate = await collectJudgements(judgeDir.path, caughtSessions(corpus, judgeDir.seed, excluded), caughtJudgeNames, "caught");
  requireJudged(gate.judging, caughtJudgeNames, "caught");
  const failures = [...ordinary.failures, ...gate.failures];
  for (const { snapshot } of gate.failures) excluded.add(snapshot);
  const { runNumbers, replays, snapshots, manifestSha256, nothingToReview } = corpus;
  const included = new Set(snapshots.filter(({ id }) => !excluded.has(id)).map(({ id }) => id));
  const findings = corpus.findings.filter(({ snapshot }) => included.has(snapshot));
  const bySnapshot = new Map(corpus.gate.flatMap((snapshot) => {
    if (!snapshot.codex?.findings.length || !included.has(snapshot.id)) return [];
    const here = findings.filter((finding) => finding.snapshot === snapshot.id);
    return [[snapshot.id, gateCaught(snapshot, here, runNumbers, gate.judgements)] as const];
  }));
  const caught = corpus.gate.length ? caughtTotals([...bySnapshot.values()], runNumbers) : null;
  const score = calibrationScore(findings, runNumbers, judgements);
  const comparison = baseline ? compareBaseline(baseline, findings, included, judgements, caught) : null;
  const partitions = Object.fromEntries([...new Set(snapshots.map(({ partition }) => partition))].map((partition) => {
    const ids = new Set(snapshots.filter((snapshot) => snapshot.partition === partition && included.has(snapshot.id)).map(({ id }) => id));
    return [partition, { snapshots: ids.size, ...calibrationScore(findings.filter(({ snapshot }) => ids.has(snapshot)), runNumbers, judgements) }];
  }));
  const opusFailures = new Set(ordinary.failures.filter(({ judge }) => judge === "opus").map(({ snapshot }) => snapshot));
  const opusSideCheck = {
    snapshots: snapshots.length - opusFailures.size,
    totalSnapshots: snapshots.length,
    score: calibrationMetrics(corpus.findings.filter(({ snapshot }) => !opusFailures.has(snapshot)), runNumbers, [judgements.opus]),
  };
  const hashes = codexHashes(corpus);
  const rows = snapshots.map((snapshot) => {
    const id = snapshot.id;
    return {
      range: rangeOf(snapshot), codexSha256: hashes.get(id) ?? null, included: included.has(id),
      fixTier: precisionOf(findings.filter((finding) => finding.snapshot === id), judgements.opus, judgements.fable),
      caught: bySnapshot.get(id) ?? null,
    };
  });
  const defects = confirmedDefects(findings, judgements).filter((defect) => defect.some(isSevereFix));
  const reference: Reference = { version: 2, rows, runNumbers, defects };
  const excludedSnapshots = Object.fromEntries(judgeNames.map((judge) => [
    judge, failures.filter((failure) => failure.judge === judge).map(({ snapshot, reason, stage }) => ({ snapshot, reason, stage })),
  ]));
  const summary = {
    replays, judges, judging, caughtJudging: { opus: gate.judging.opus, neon: gate.judging.neon },
    rules: { fixTierPrecision: ["opus", "fable"], reality: caughtJudgeNames },
    baselineOnlyMetrics: ["score.fable.fixTier", "score.opusFableAgreement"],
    snapshots: { included: included.size, excluded: excluded.size },
    score, caught, guardrail: comparison, partitions, opusSideCheck,
  };
  await writeCalibrationJson(`${dir}/report.json`, {
    ...summary, manifestSha256, baseline: baseline?.file ?? null, reference, excludedSnapshots, excludedByBaseline, nothingToReview,
  });
  print(summary);
}

async function main() {
  process.umask(0o077);
  const args = options(process.argv.slice(2));
  const dir = await privateDirectory(args.directory);
  if (args.command === "advance") {
    print(await advance(dir, args.best));
    return;
  }
  const corpus = await loadCalibration(dir, args.repetitions, args.decidingOnly);
  const baseline = args.baseline ? await baselineOf(args.baseline, dir, corpus, args.decidingOnly) : null;
  const { path, seed } = await judgingDirectory(dir);
  const sessions = sessionsOf(corpus, seed, [...corpus.findings, ...(baseline?.defects.flat() ?? [])]);
  if (args.command === "judge" && args.stage === "calibration") {
    await judgeCalibration(path, corpus, seed, sessions, args.jobs, args.names);
    return;
  }
  const ordinary = await collectCalibration(path, corpus, seed, sessions);
  if (args.command === "judge") {
    const gate = await judgingDirectory(dir, "caught");
    const excluded = new Set([...baselineExclusions(baseline), ...ordinary.failures.map(({ snapshot }) => snapshot)]);
    print(await judgeAll(gate.path, caughtSessions(corpus, gate.seed, excluded), args.jobs, args.names, "caught"));
  } else await scoreAll(dir, corpus, ordinary, baseline);
}

await main().catch((error: unknown) => {
  process.stderr.write(error instanceof CalibrationError ? `${error.message.trimEnd()}\n` : "could not complete calibration; check the private corpus and replay files\n");
  process.exit(1);
});

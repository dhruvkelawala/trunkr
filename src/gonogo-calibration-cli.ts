import { mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { labelPrompt, labelSchema } from "./gonogo-bakeoff.ts";
import {
  calibrationMetrics, calibrationPrompt, calibrationSchema, calibrationScore, calibrationSession, confirmedDefects, isSevereFix, fixPrecision, severeGuardrail, readCalibration,
  type Assessments, type CalibrationFinding, type ScoringProtocol,
} from "./gonogo-calibration.ts";
import { checkFableBudget, reserveFable } from "./gonogo-calibration-budget.ts";
import { CalibrationError, json, judgingDirectory, loadCalibration, privateDirectory, requireFinalPrompts, writeCalibrationJson } from "./gonogo-calibration-data.ts";
import { caughtGuardrail, caughtSession, caughtTotals, gateCaught, readCaught, type GateCaught } from "./gonogo-calibration-gate.ts";
import { claudeJudge, JudgeModelMismatch, JudgeToolError, waitForJudgeRetry, type Judge, type JudgeDiagnostics, type JudgeFailureReason } from "./gonogo-judges.ts";
import { passMarkReport, replayHeldOut } from "./gonogo-held-out.ts";
import { neonJudge } from "./gonogo-neon-judge.ts";
import { pinnedPrompts, type PromptPin } from "./gonogo-replay.ts";
import { checkoutFor, makeStores } from "./gonogo-workplace.ts";
import { sha256 } from "./selector-gate.ts";

const endpoint = "http://127.0.0.1:8317";
const judges = {
  opus: { model: "claude-opus-5-5", effort: "high", route: "Claude CLI over Anthropic Messages" },
  neon: { model: "gemini-4-neon", effort: "high", route: "Gemini generateContent with thinkingLevel HIGH" },
  fable: { model: "claude-fable-5-2", effort: "medium", route: "Claude CLI over Anthropic Messages" },
};
type JudgeName = keyof typeof judges;
const primaryNames: JudgeName[] = ["opus", "neon"];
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
type Reference = { version: 3; rows: ReferenceRow[]; runNumbers: (1 | 2)[]; defects: CalibrationFinding[][] };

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
  if ((command !== "judge" && command !== "score" && command !== "replay") || !directory) throw new CalibrationError(usage);
  let protocol: ScoringProtocol = "screen";
  let jobs = 3;
  let repetitions: 1 | 2 = 2;
  let baseline: string | null = null;
  let decidingBaseline: string | null = null;
  let promptsRef: string | null = null;
  let judge: JudgeName | undefined;
  let stage: Stage = "calibration";
  let decidingOnly = false;
  const seen = new Set<string>();
  for (let i = 0; i < rest.length;) {
    const flag = rest[i++]!;
    if (seen.has(flag)) throw new CalibrationError(usage);
    seen.add(flag);
    if (flag === "--final-held-out") continue;
    const value = rest[i++];
    if (!value) throw new CalibrationError(usage);
    if (flag === "--baseline" && value.startsWith("/")) baseline = value;
    else if (flag === "--prompts-ref" && !value.startsWith("-")) promptsRef = value;
    else if (flag === "--deciding-baseline" && command === "score" && value.startsWith("/")) decidingBaseline = value;
    else if (flag === "--protocol" && (value === "screen" || value === "confirm")) protocol = value;
    else if (flag === "--runs" && (value === "1" || value === "2")) repetitions = value === "1" ? 1 : 2;
    else if (flag === "--judge" && command === "judge" && isJudgeName(value)) judge = value;
    else if (flag === "--stage" && command === "judge" && value === "caught") stage = value;
    else if (flag === "--cohort" && value === "deciding") decidingOnly = true;
    else if (flag === "--jobs" && command !== "score" && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) jobs = Number(value);
    else throw new CalibrationError(usage);
  }
  const finalHeldOut = seen.has("--final-held-out");
  if (finalHeldOut) {
    if (protocol !== "screen" || judge === "fable" || stage !== "calibration" || decidingOnly || baseline ||
        (seen.has("--runs") && repetitions !== 1)) {
      throw new CalibrationError("the final held-out measurement uses one screen run with Opus and Neon only");
    }
    repetitions = 1;
    if (!promptsRef) throw new CalibrationError("supply --prompts-ref <ref> for the final measurement");
    if (command === "score" && !decidingBaseline) throw new CalibrationError("supply --deciding-baseline <absolute report-screen.json>");
  } else if (decidingBaseline || promptsRef) throw new CalibrationError("--deciding-baseline and --prompts-ref require --final-held-out");
  if (command === "replay") {
    if (baseline || decidingOnly || seen.has("--protocol") || (seen.has("--runs") && repetitions !== 1)) throw new CalibrationError(usage);
    return { command, directory, finalHeldOut, jobs, promptsRef } as const;
  }
  const caught = stage === "caught";
  if (caught && judge === "fable") throw new CalibrationError("caught is judged by Opus and Neon");
  if (protocol === "screen" && judge === "fable") throw new CalibrationError("Fable requires --protocol confirm");
  const names: JudgeName[] = judge ? [judge] : protocol === "confirm" && !caught ? ["fable"] : primaryNames;
  return { command, directory, baseline, repetitions, jobs, names, stage, decidingOnly, protocol, finalHeldOut, promptsRef, decidingBaseline } as const;
}

const usage = "usage: bun src/gonogo-calibration-cli.ts replay <dir> --final-held-out --prompts-ref <ref> [--jobs <n>]\n" +
  "       bun src/gonogo-calibration-cli.ts judge <dir> [--final-held-out --prompts-ref <ref>] [--protocol screen|confirm] [--stage caught] [--judge opus|neon|fable] [--baseline <report.json>] [--cohort deciding] [--runs 1|2] [--jobs <n>]\n" +
  "       bun src/gonogo-calibration-cli.ts score <dir> [--final-held-out --prompts-ref <ref> --deciding-baseline <report-screen.json>] [--protocol screen|confirm] [--baseline <report.json>] [--cohort deciding] [--runs 1|2]\n" +
  "       bun src/gonogo-calibration-cli.ts advance <tuning-dir> --best <report-screen.json>\n" +
  "screen (default) uses Opus and Neon. judge --protocol confirm dispatches Fable after both stages are complete.\n";

const rangeOf = ({ id, repo, head, base, partition }: Range) => ({ id, repo, head, base, partition });
function codexHashes(corpus: Corpus) {
  return new Map(corpus.gate.map(({ id, codex }) => [id, sha256(JSON.stringify(codex?.findings ?? []))]));
}

function pooledPrecision(rows: ReferenceRow[]) {
  const findings = rows.reduce((sum, row) => sum + row.fixTier.findings, 0);
  const worthFixing = rows.reduce((sum, row) => sum + row.fixTier.worthFixing, 0);
  return { findings, worthFixing, precision: findings ? worthFixing / findings : null };
}

const reportPath = (dir: string, protocol: ScoringProtocol) => `${dir}/report-${protocol}.json`;

type ScoreRequest = { finalHeldOut?: boolean; promptsRef?: string | null; decidingBaseline?: string | null; repetitions: 1 | 2; decidingOnly: boolean; protocol: ScoringProtocol; baseline: string | null };
type Binding = { attempt: string; repetitions: 1 | 2; decidingOnly: boolean; inputsSha256: string };
const currentPath = (dir: string, protocol: ScoringProtocol) => `${dir}/current-${protocol}.json`;
const digest = (value: unknown) => sha256(JSON.stringify(value));

// Review and verify methods can vary between attempts. The Pi system prompt stays frozen.
const systemPromptHash = (replays: Corpus["replays"]) => replays.inputs?.prompts["pi-system.md"];

function requireSameSystemPrompt(previous: string | undefined, trial: string | undefined) {
  if (previous !== trial) throw new CalibrationError("comparison requires the same Pi system prompt in both sets of replays");
}

// Rebuild the report without writing seeds, reports or progress. This also
// checks each upstream baseline against its own current replays and answers.
async function referenceOf(file: string, protocol: ScoringProtocol, seen = new Set<string>()): Promise<{
  reference: Reference;
  baseline: string | null;
  hash: string;
  systemPrompt: string | undefined;
  prompts: Record<string, string> | undefined;
}> {
  const report = await json<{ protocol?: string; partitions?: Record<string, unknown>; scoring?: Binding; baseline?: string | null }>(file);
  if (report.partitions?.["held-out"]) throw new CalibrationError("held-out results cannot be used for tuning or baseline comparisons");
  if (report.protocol !== protocol) throw new CalibrationError(`comparison requires the ${protocol} scoring protocol on both reports`);
  const dir = dirname(file);
  const stale = new CalibrationError("stale calibration report; successfully rescore the current inputs before comparing");
  const { scoring, baseline } = report;
  if (seen.has(dir) || !scoring || typeof scoring.attempt !== "string" || typeof scoring.decidingOnly !== "boolean" ||
      ![1, 2].includes(scoring.repetitions) || !(baseline === null || typeof baseline === "string" && baseline.startsWith("/"))) throw stale;
  seen.add(dir);
  try {
    const { repetitions, decidingOnly, attempt } = scoring;
    const result = await evaluate(dir, { protocol, repetitions, decidingOnly, baseline, command: "verify", attempt, seen });
    const current = await json<{ attempt: string }>(currentPath(dir, protocol));
    const hash = digest(report);
    if (current.attempt !== attempt || !result || hash !== digest(result.report)) throw stale;
    const prompts = result.report.replays.inputs?.prompts;
    return { reference: result.report.reference, baseline, hash, systemPrompt: prompts?.["pi-system.md"], prompts };
  } catch {
    throw stale;
  }
}

async function decidingReference(path: string) {
  const file = await realpath(path).catch(() => { throw new CalibrationError("the deciding baseline does not exist"); });
  await privateDirectory(dirname(file));
  const { reference, hash, prompts, baseline } = await referenceOf(file, "screen");
  if (baseline || !reference.rows.some(({ range }) => range.partition === "deciding")) {
    throw new CalibrationError("use a deciding screen baseline for the caught reference");
  }
  return { file, hash, reference, prompts };
}

async function tuningRows(path: string) {
  const file = await realpath(path).catch(() => { throw new CalibrationError("finish scoring tuning before comparing attempts"); });
  await privateDirectory(dirname(file));
  const { reference, systemPrompt } = await referenceOf(file, "screen");
  if (reference?.version !== 3 || !Array.isArray(reference.rows) || !reference.rows.length || reference.rows.some((row) =>
    row?.range?.partition !== "tuning" || typeof row.range.id !== "string" || typeof row.included !== "boolean" ||
    !Number.isSafeInteger(row.fixTier?.findings) || row.fixTier.findings < 0 ||
    !Number.isSafeInteger(row.fixTier?.worthFixing) || row.fixTier.worthFixing < 0 || row.fixTier.worthFixing > row.fixTier.findings)) {
    throw new CalibrationError("advance needs two scored tuning reports");
  }
  const rows = new Map(reference.rows.map((row) => [row.range.id, row]));
  if (rows.size !== reference.rows.length) throw new CalibrationError("a tuning report repeats a snapshot");
  return { file, rows, systemPrompt };
}

async function advance(dir: string, best: string) {
  const [previousReport, trialReport] = await Promise.all([tuningRows(best), tuningRows(reportPath(dir, "screen"))]);
  if (previousReport.file === trialReport.file) throw new CalibrationError("use a separate best kept tuning report");
  requireSameSystemPrompt(previousReport.systemPrompt, trialReport.systemPrompt);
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
  return { protocol: "screen", comparedSnapshots: shared.length, before, after, next: gained ? "deciding" : "stop" };
}

async function baselineOf(path: string, dir: string, corpus: Corpus, decidingOnly: boolean, protocol: ScoringProtocol, seen: Set<string>) {
  const file = await realpath(path).catch(() => { throw new CalibrationError("the named baseline report does not exist"); });
  await privateDirectory(dirname(file));
  if (file === reportPath(dir, protocol)) throw new CalibrationError("use a different calibration directory from the named baseline");
  const { reference, hash, systemPrompt } = await referenceOf(file, protocol, seen);
  requireSameSystemPrompt(systemPrompt, systemPromptHash(corpus.replays));
  if (reference?.version !== 3 || !Array.isArray(reference.rows) ||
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
  return { file, hash, runNumbers: reference.runNumbers, defects, rows };
}

function sessionsOf(corpus: Corpus, seed: string, findings: CalibrationFinding[]) {
  return corpus.snapshots.flatMap((snapshot) => {
    const here = findings.filter((finding) => finding.snapshot === snapshot.id);
    return here.length ? [{ snapshot, session: calibrationSession(snapshot.id, here, seed) }] : [];
  });
}

function fableSessions(corpus: Corpus, seed: string, opus: Assessments, excluded: Set<string>) {
  return sessionsOf(corpus, seed, corpus.findings.filter(({ id, tier, snapshot }) =>
    tier === "fix" && !excluded.has(snapshot) && opus[id]?.worthFixing === "yes"));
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

const answerPath = (dir: string, hash: string) => `${dir}/session-${hash}.json`;
function sessionHash({ session, snapshot: { id, repo, head, partition, base } }: SessionEntry, name: JudgeName, stage: Stage) {
  const protocol = protocols[stage];
  return sha256(JSON.stringify({
    version: 1, session, snapshot: { id, repo, head, partition, base }, judge: judges[name], schema: protocol.schema,
    instructions: protocol.prompt(session, { base, checkout: "", tools: "" }),
  }));
}

async function savedEntry(dir: string, name: JudgeName, entry: SessionEntry, stage: Stage) {
  const hash = sessionHash(entry, name, stage);
  // Old runs stored a single answer per judge and snapshot. Keep them intact
  // when the second repetition or a changed baseline alters the blind session.
  for (const path of [answerPath(dir, hash), `${dir}/${name}-${entry.snapshot.id}.json`]) {
    if (!await Bun.file(path).exists()) continue;
    const saved = await json<Saved>(path);
    if (saved.sessionSha256 === hash) return saved;
  }
  return null;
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

const outage = "five consecutive judgements failed; probable outage";
const holdPath = (dir: string, names: JudgeName[]) => `${dir}/outage-${names.includes("fable") ? "fable" : "primary"}.json`;

async function checkHold(dir: string, names: JudgeName[]) {
  if (await Bun.file(holdPath(dir, names)).exists()) throw new CalibrationError(outage);
}

function failureStreak() {
  let consecutive = 0;
  const byJudge = { opus: 0, neon: 0, fable: 0 };
  return (name: JudgeName, failed: boolean) => {
    consecutive = failed ? consecutive + 1 : 0;
    byJudge[name] = failed ? byJudge[name] + 1 : 0;
    return consecutive >= 5 || byJudge[name] >= 5;
  };
}

async function collectJudgements(dir: string, sessions: SessionEntry[], names: JudgeName[], stage: Stage) {
  const hashes: string[] = [];
  const streak = failureStreak();
  let probableOutage = false;
  const summary = () => ({
    ...emptyDiagnostics(), required: 0, completed: 0, completionRate: null as number | null,
    failed: 0, exhausted: 0, savedWithoutDiagnostics: 0,
    failureReasons: {} as Partial<Record<JudgeFailureReason, number>>,
  });
  const judging = { opus: summary(), neon: summary(), fable: summary() };
  const judgements: Record<JudgeName, ReturnType<typeof readCalibration>> = { opus: {}, neon: {}, fable: {} };
  const failures: { judge: JudgeName; snapshot: string; reason: JudgeFailureReason; stage: Stage }[] = [];
  for (const entry of sessions) {
    for (const name of names) {
      const track = judging[name];
      track.required++;
      const saved = await savedEntry(dir, name, entry, stage);
      hashes.push(digest(saved));
      if (saved?.diagnostics) countAttempts(track, saved.diagnostics);
      const reason = failureOf(saved);
      if (saved && streak(name, !!reason)) probableOutage = true;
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
  }
  for (const track of Object.values(judging)) {
    if (track.required) track.completionRate = track.completed / track.required;
  }
  return { judgements, judging, failures, probableOutage, hashes };
}

function requireJudged({ judging, probableOutage }: Collection, names: JudgeName[], stage: Stage) {
  if (probableOutage) throw new CalibrationError(outage);
  for (const name of names) {
    const { failed, completed, required } = judging[name];
    if (name === "fable" && required && failed === required) throw new CalibrationError("all required Fable judgements failed; confirmation is held");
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

async function judgeAll(dir: string, sessions: SessionEntry[], jobs: number, names: JudgeName[], stage: Stage, protocol: ScoringProtocol, pin?: PromptPin) {
  const key = process.env.TRUNKR_MODEL_KEY;
  if (!key) throw new CalibrationError("TRUNKR_MODEL_KEY is not set");
  const work = await mkdtemp(`${dir}/work-`);
  const stop = new AbortController();
  let failure: unknown;
  let processed = 0;
  let next = 0;
  const streak = failureStreak();
  let probableOutage = false;
  function recordOutcome(name: JudgeName, outcome: "complete" | JudgeFailureReason | null) {
    if (outcome === null || stop.signal.aborted) return;
    if (name === "fable" && outcome === "model-mismatch") {
      failure = new CalibrationError(fableMismatch);
      stop.abort();
      return;
    }
    if (streak(name, outcome !== "complete")) {
      probableOutage = true;
      failure = new CalibrationError(outage);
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
            const reason = failureOf(saved);
            if (reason) recordOutcome(name, reason);
            else if (saved?.answer === undefined) pending.push(name);
            else {
              protocols[stage].read(entry.session, saved.answer);
              recordOutcome(name, "complete");
            }
            if (stop.signal.aborted) return;
          }
          if (pending.length) {
            if (pending.includes("fable")) await checkFableBudget();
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
                if (name === "fable") await checkFableBudget();
                const sessionSha256 = sessionHash(entry, name, stage);
                await writeCalibrationJson(answerPath(dir, sessionSha256), {
                  sessionSha256, failureReason: "checkout-unavailable",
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
  const collection = await collectJudgements(dir, sessions, names, stage);
  const { judging } = collection;
  if (probableOutage || collection.probableOutage) {
    probableOutage = true;
    // Concurrent completions can differ from snapshot order. Keep the stop
    // separate from progress, which another invocation can overwrite.
    await writeCalibrationJson(holdPath(dir, names), { stage, names });
    failure ??= new CalibrationError(outage);
  }
  const progress = { protocol, ...pin, snapshotsProcessed: processed, probableOutage, judging: Object.fromEntries(names.map((name) => [name, judging[name]])) };
  const progressFile = `progress-${protocol}${names.length === 1 ? `-${names[0]}` : ""}.json`;
  await writeCalibrationJson(`${dir}/${progressFile}`, progress);
  if (failure) {
    print(progress);
    throw failure;
  }
  if (names.includes("fable")) requireJudged(collection, names, stage);
  return progress;
}

async function judgeSnapshot(judge: Judge, name: JudgeName, entry: SessionEntry, checkout: string, dir: string, stop: AbortSignal, stage: Stage) {
  const sessionSha256 = sessionHash(entry, name, stage);
  const path = answerPath(dir, sessionSha256);
  const diagnostics = emptyDiagnostics();
  const protocol = protocols[stage];
  const where = { checkout, base: entry.snapshot.base, tools: judge.tools(checkout) };
  const prompt = protocol.prompt(entry.session, where);
  const validate = (answer: unknown) => { protocol.read(entry.session, answer); };
  const attempts = name === "neon" ? 1 : 3;
  const oneAttempt = { ...emptyDiagnostics(), attempts: 1 };
  const fail = async (failureReason: JudgeFailureReason) => {
    if (name === "fable" && failureReason !== "model-mismatch") await checkFableBudget();
    await writeCalibrationJson(path, { sessionSha256, diagnostics, failureReason } satisfies Saved);
    return failureReason;
  };
  const input = { prompt, schema: protocol.schema, checkout, base: where.base, validate };
  const dispatch = async (signal: AbortSignal) => {
    if (name === "fable") await reserveFable();
    signal.throwIfAborted();
    return judge.ask(input, signal);
  };
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (stop.aborted) return null;
    const signal = AbortSignal.any([stop, AbortSignal.timeout(45 * 60_000)]);
    let result;
    try {
      result = await dispatch(signal).catch(async (error: unknown) => {
        if (name === "neon" || !(error instanceof JudgeToolError) || error.diagnostics.attempts !== 0 || signal.aborted) throw error;
        await waitForJudgeRetry(8_000, signal);
        if (signal.aborted) throw error;
        diagnostics.infrastructureRetries++;
        return dispatch(signal);
      });
    } catch (error) {
      if (error instanceof CalibrationError) throw error;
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

function requireEvidence(corpus: Corpus, excluded: Set<string>) {
  const usable = (id: string) => !excluded.has(id) && corpus.completedSnapshots.has(id);
  const deciding = corpus.gate.filter(({ codex }) => codex?.findings.length);
  const gate = deciding.length ? deciding : corpus.gate;
  if (!corpus.snapshots.some(({ id }) => usable(id)) ||
      (corpus.findings.length && !corpus.findings.some(({ snapshot }) => usable(snapshot))) ||
      (gate.length && !gate.some(({ id }) => usable(id)))) {
    throw new CalibrationError("no usable snapshots remain; scoring is held");
  }
}

function scoreAll(
  corpus: Corpus, ordinary: Collection, baseline: Baseline, gate: Collection, protocol: ScoringProtocol, scoring: Binding,
) {
  const { judgements, judging } = ordinary;
  const excludedByBaseline = baselineExclusions(baseline);
  const failures = [...ordinary.failures, ...gate.failures];
  const excluded = new Set([...excludedByBaseline, ...failures.map(({ snapshot }) => snapshot)]);
  requireEvidence(corpus, excluded);
  const { runNumbers, replays, snapshots, manifestSha256, nothingToReview } = corpus;
  const included = new Set(snapshots.filter(({ id }) => !excluded.has(id)).map(({ id }) => id));
  const findings = corpus.findings.filter(({ snapshot }) => included.has(snapshot));
  const bySnapshot = new Map(corpus.gate.flatMap((snapshot) => {
    if (!snapshot.codex?.findings.length || !included.has(snapshot.id)) return [];
    const here = findings.filter((finding) => finding.snapshot === snapshot.id);
    return [[snapshot.id, gateCaught(snapshot, here, runNumbers, gate.judgements)] as const];
  }));
  const caught = corpus.gate.length ? caughtTotals([...bySnapshot.values()], runNumbers) : null;
  const score = calibrationScore(findings, runNumbers, judgements, protocol);
  const comparison = baseline ? compareBaseline(baseline, findings, included, judgements, caught) : null;
  const partitions = Object.fromEntries([...new Set(snapshots.map(({ partition }) => partition))].map((partition) => {
    const ids = new Set(snapshots.filter((snapshot) => snapshot.partition === partition && included.has(snapshot.id)).map(({ id }) => id));
    return [partition, { snapshots: ids.size, ...calibrationScore(findings.filter(({ snapshot }) => ids.has(snapshot)), runNumbers, judgements, protocol) }];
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
      fixTier: fixPrecision(findings.filter((finding) => finding.snapshot === id), judgements, protocol),
      caught: bySnapshot.get(id) ?? null,
    };
  });
  const defects = confirmedDefects(findings, judgements).filter((defect) => defect.some(isSevereFix));
  const reference: Reference = { version: 3, rows, runNumbers, defects };
  const excludedSnapshots = Object.fromEntries([...primaryNames, "fable"].map((judge) => [
    judge, failures.filter((failure) => failure.judge === judge).map(({ snapshot, reason, stage }) => ({ snapshot, reason, stage })),
  ]));
  const summary = {
    protocol, replays, judges, judging, caughtJudging: { opus: gate.judging.opus, neon: gate.judging.neon },
    rules: { fixTierPrecision: protocol === "screen" ? ["opus"] : ["opus", "fable"], reality: primaryNames },
    baselineOnlyMetrics: ["score.fable.fixTier", "score.opusFableAgreement"],
    snapshots: { included: included.size, excluded: excluded.size },
    score, caught, guardrail: comparison, partitions, opusSideCheck,
  };
  const report = {
    ...summary, scoring, manifestSha256, baseline: baseline?.file ?? null, reference, excludedSnapshots, excludedByBaseline, nothingToReview,
  };
  return { summary, report, excluded };
}

type Evaluation = ScoreRequest & (
  | { command: "verify"; attempt: string; seen: Set<string> }
  | { command: "score"; attempt: string }
  | { command: "judge"; stage: Stage; names: JudgeName[]; jobs: number }
);

async function evaluate(dir: string, args: Evaluation) {
  const { protocol, repetitions, decidingOnly } = args;
  const readOnly = args.command === "verify";
  const seen = readOnly ? args.seen : new Set([dir]);
  const corpus = await loadCalibration(dir, repetitions, decidingOnly, args.finalHeldOut);
  const pin = args.promptsRef ? await pinnedPrompts(args.promptsRef) : undefined;
  if (args.finalHeldOut) requireFinalPrompts(pin?.prompts, corpus.replays.inputs?.prompts);
  const deciding = args.decidingBaseline ? await decidingReference(args.decidingBaseline) : null;
  const baseline = args.baseline ? await baselineOf(args.baseline, dir, corpus, decidingOnly, protocol, seen) : null;
  const { path, seed } = await judgingDirectory(dir, "calibration", readOnly);
  await checkHold(path, primaryNames);
  const sessions = sessionsOf(corpus, seed, [...corpus.findings, ...(baseline?.defects.flat() ?? [])]);
  if (args.command === "judge" && args.stage === "calibration" && !args.names.includes("fable")) {
    print(await judgeAll(path, sessions, args.jobs, args.names, "calibration", protocol, pin));
    return;
  }

  const ordinary = await collectJudgements(path, sessions, primaryNames, "calibration");
  requireJudged(ordinary, primaryNames, "calibration");
  const excluded = new Set([...baselineExclusions(baseline), ...ordinary.failures.map(({ snapshot }) => snapshot)]);
  const caught = await judgingDirectory(dir, "caught", readOnly);
  await checkHold(caught.path, primaryNames);
  const matches = caughtSessions(corpus, caught.seed, excluded);
  if (args.command === "judge" && args.stage === "caught") {
    print(await judgeAll(caught.path, matches, args.jobs, args.names, "caught", protocol));
    return;
  }
  const gate = await collectJudgements(caught.path, matches, primaryNames, "caught");
  requireJudged(gate, primaryNames, "caught");

  if (protocol === "confirm") {
    await checkHold(path, ["fable"]);
    for (const { snapshot } of gate.failures) excluded.add(snapshot);
    if (args.command === "judge") requireEvidence(corpus, excluded);
    const eligible = fableSessions(corpus, seed, ordinary.judgements.opus, excluded);
    if (args.command === "judge") {
      print(await judgeAll(path, eligible, args.jobs, ["fable"], "calibration", protocol));
      return;
    }
    const fable = await collectJudgements(path, eligible, ["fable"], "calibration");
    if (fable.judging.fable.failureReasons["model-mismatch"]) throw new CalibrationError(fableMismatch);
    requireJudged(fable, ["fable"], "calibration");
    ordinary.judgements.fable = fable.judgements.fable;
    ordinary.judging.fable = fable.judging.fable;
    ordinary.failures.push(...fable.failures);
    ordinary.hashes.push(...fable.hashes);
  }
  if (args.command === "judge") throw new CalibrationError(usage);
  const inputsSha256 = digest([corpus.replayHashes, seed, caught.seed, ordinary.hashes, gate.hashes, baseline?.hash]);
  const result = scoreAll(corpus, ordinary, baseline, gate, protocol, { attempt: args.attempt, repetitions, decidingOnly, inputsSha256 });
  const passMark = deciding && pin
    ? passMarkReport(corpus, result.excluded, ordinary.judgements, deciding, pin)
    : null;
  return { ...result, passMark };
}

async function main() {
  process.umask(0o077);
  const args = options(process.argv.slice(2));
  const dir = await privateDirectory(args.directory);
  if (args.command === "replay") {
    print(await replayHeldOut(dir, args.finalHeldOut, args.jobs, args.promptsRef));
    return;
  }
  if (args.command === "advance") {
    print(await advance(dir, args.best));
    return;
  }
  if (args.command === "judge") {
    await evaluate(dir, { ...args, command: "judge" });
    return;
  }
  const passMarkPath = `${dir}/report-passmark.json`;
  const alreadyScored = new CalibrationError("report-passmark.json already exists; the final measurement cannot be overwritten");
  if (args.finalHeldOut && await Bun.file(passMarkPath).exists()) throw alreadyScored;

  // Invalidate comparisons before loading inputs, even if a rescore fails.
  // Final scores never enter comparisons. Only the process that exclusively
  // publishes the pass mark may update the accompanying screen files.
  const attempt = crypto.randomUUID();
  if (!args.finalHeldOut) await writeCalibrationJson(currentPath(dir, args.protocol), { attempt });
  const result = await evaluate(dir, { ...args, command: "score", attempt });
  if (result) {
    if (result.passMark) {
      try {
        await writeCalibrationJson(passMarkPath, { attempt, ...result.passMark }, "exclusive");
      } catch (error) {
        if ((error as { code?: string }).code === "EEXIST") throw alreadyScored;
        throw error;
      }
      await writeCalibrationJson(currentPath(dir, args.protocol), { attempt });
    }
    await writeCalibrationJson(reportPath(dir, args.protocol), result.report);
    print(result.summary);
  }
}

await main().catch((error: unknown) => {
  process.stderr.write(error instanceof CalibrationError ? `${error.message.trimEnd()}\n` : "could not complete calibration; check the private corpus and replay files\n");
  process.exit(1);
});

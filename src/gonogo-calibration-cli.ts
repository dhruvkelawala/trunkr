import { mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  calibrationPrompt, calibrationSchema, calibrationScore, calibrationSession, confirmedDefects, guardrail, readCalibration,
  type CalibrationFinding,
} from "./gonogo-calibration.ts";
import { CalibrationError, json, judgingDirectory, loadCalibration, privateDirectory, writeCalibrationJson } from "./gonogo-calibration-data.ts";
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
const judgeNames: JudgeName[] = ["opus", "neon"];
const isJudgeName = (name: string): name is JudgeName => Object.hasOwn(judges, name);

type Corpus = Awaited<ReturnType<typeof loadCalibration>>;
type Session = ReturnType<typeof calibrationSession>;
type Saved = {
  sessionSha256: string;
  answer?: unknown;
  diagnostics?: JudgeDiagnostics;
  exhausted?: boolean;
  failureReason?: JudgeFailureReason;
};
type Reference = { version: 1; corpusSha256: string; runNumbers: number[]; defects: CalibrationFinding[][] };

function options(args: string[]) {
  const [command, directory, ...rest] = args;
  if (command === "--help") {
    process.stdout.write(usage);
    process.exit(0);
  }
  if ((command !== "judge" && command !== "score") || !directory) throw new CalibrationError(usage);
  let jobs = 3;
  let repetitions: 1 | 2 = 2;
  let baseline: string | undefined;
  let names = judgeNames;
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]!;
    const value = rest[i + 1];
    if (!value || seen.has(flag)) throw new CalibrationError(usage);
    seen.add(flag);
    if (flag === "--baseline" && value.startsWith("/")) baseline = value;
    else if (flag === "--runs" && (value === "1" || value === "2")) repetitions = value === "1" ? 1 : 2;
    else if (flag === "--judge" && command === "judge" && isJudgeName(value)) names = [value];
    else if (flag === "--jobs" && command === "judge" && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) jobs = Number(value);
    else throw new CalibrationError(usage);
  }
  return { command, directory, baseline, repetitions, jobs, names };
}

const usage = "usage: bun src/gonogo-calibration-cli.ts judge <dir> [--baseline <report.json>] [--runs 1|2] [--jobs <n>]\n" +
  "       bun src/gonogo-calibration-cli.ts score <dir> [--baseline <report.json>] [--runs 1|2]\n";

async function baselineOf(path: string, dir: string, corpus: Corpus) {
  const file = await realpath(path).catch(() => { throw new CalibrationError("the named baseline report does not exist"); });
  await privateDirectory(dirname(file));
  if (file === `${dir}/report.json`) throw new CalibrationError("use a different calibration directory from the named baseline");
  const { reference } = await json<{ reference?: Reference }>(file);
  if (reference?.version !== 1 || reference.corpusSha256 !== corpus.corpusSha256 ||
      !Array.isArray(reference.defects) || !Array.isArray(reference.runNumbers) || !reference.runNumbers.length ||
      new Set(reference.runNumbers).size !== reference.runNumbers.length ||
      reference.runNumbers.some((run) => !Number.isSafeInteger(run) || run < 1)) {
    throw new CalibrationError("the baseline report does not describe this frozen snapshot set");
  }
  const snapshots = new Set(corpus.snapshots.map(({ id }) => id));
  const ids = new Set<string>();
  const defects = reference.defects.map((defect) => {
    if (!Array.isArray(defect) || !defect.length) throw new CalibrationError("the baseline contains an empty defect");
    return defect.map((finding) => {
      if (!snapshots.has(finding.snapshot) || finding.snapshot !== defect[0]!.snapshot || ids.has(finding.id) ||
          !reference.runNumbers.includes(finding.run) || !["fix", "note"].includes(finding.tier)) {
        throw new CalibrationError("the baseline contains an invalid finding");
      }
      ids.add(finding.id);
      return { ...finding, id: `baseline:${finding.id}` };
    });
  });
  return { file, runNumbers: reference.runNumbers, defects };
}

function sessionsOf(corpus: Corpus, seed: string, comparison: CalibrationFinding[]) {
  const findings = [...corpus.findings, ...comparison];
  return corpus.snapshots.flatMap((snapshot) => {
    const here = findings.filter((finding) => finding.snapshot === snapshot.id);
    return here.length ? [{ snapshot, session: calibrationSession(snapshot.id, here, seed) }] : [];
  });
}

type SessionEntry = ReturnType<typeof sessionsOf>[number];
const answerPath = (dir: string, name: JudgeName, id: string) => `${dir}/${name}-${id}.json`;
function sessionHash({ session, snapshot: { id, repo, head, partition, base } }: SessionEntry, name: JudgeName) {
  return sha256(JSON.stringify({
    version: 1, session, snapshot: { id, repo, head, partition, base }, judge: judges[name], schema: calibrationSchema,
    instructions: calibrationPrompt(session, { base, checkout: "", tools: "" }),
  }));
}

async function savedEntry(dir: string, name: JudgeName, entry: SessionEntry) {
  const path = answerPath(dir, name, entry.snapshot.id);
  if (!await Bun.file(path).exists()) return null;
  const saved = await json<Saved>(path);
  return saved.sessionSha256 === sessionHash(entry, name) ? saved : null;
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

async function collectJudgements(dir: string, sessions: SessionEntry[], names: JudgeName[]) {
  const summary = () => ({
    ...emptyDiagnostics(), required: sessions.length, completed: 0, completionRate: null as number | null,
    failed: 0, exhausted: 0, savedWithoutDiagnostics: 0,
    failureReasons: {} as Partial<Record<JudgeFailureReason, number>>,
  });
  const judging = { opus: summary(), neon: summary(), fable: summary() };
  const judgements: Record<JudgeName, ReturnType<typeof readCalibration>> = { opus: {}, neon: {}, fable: {} };
  for (const name of names) {
    const track = judging[name];
    for (const entry of sessions) {
      const saved = await savedEntry(dir, name, entry);
      if (saved?.diagnostics) countAttempts(track, saved.diagnostics);
      const reason = failureOf(saved);
      if (reason) {
        track.failed++;
        track.failureReasons[reason] = (track.failureReasons[reason] ?? 0) + 1;
        if (reason === "finalization-exhausted") track.exhausted++;
      }
      if (saved?.answer === undefined) continue;
      Object.assign(judgements[name], readCalibration(entry.session, saved.answer));
      track.completed++;
      if (!saved.diagnostics) track.savedWithoutDiagnostics++;
    }
    if (track.required) track.completionRate = track.completed / track.required;
  }
  return { judgements, judging };
}

function holdScoringOnFailure(judging: Record<JudgeName, { exhausted: number; failed: number }>, names: JudgeName[]) {
  for (const name of names) {
    const { failed, exhausted } = judging[name];
    if (!failed) continue;
    const count = `${name} has ${failed} judgement${failed === 1 ? "" : "s"}`;
    const detail = failed === exhausted ? "that exhausted finalization retries" : `that failed (${exhausted} exhausted finalization retries)`;
    throw new CalibrationError(`${count} ${detail}; scoring is held`);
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

async function judgeAll(dir: string, sessions: SessionEntry[], jobs: number, names: JudgeName[]) {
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
  function recordOutcome(name: JudgeName, completed: boolean | null) {
    if (completed === null || stop.signal.aborted) return;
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
            const saved = await savedEntry(dir, name, entry);
            if (failureOf(saved)) continue;
            if (saved?.answer === undefined) pending.push(name);
            else readCalibration(entry.session, saved.answer);
          }
          if (pending.length) {
            checkout = await checkoutFor(work, { ...snapshot, id: crypto.randomUUID() }, snapshot.base).catch(() => undefined);
            if (checkout) {
              const where = checkout;
              await Promise.all(pending.map(async (name) => {
                try {
                  recordOutcome(name, await judgeSnapshot(jury[name], name, entry, where, dir, stop.signal));
                } catch (error) {
                  failure ??= error;
                  stop.abort();
                }
              }));
            } else {
              for (const name of pending) {
                if (stop.signal.aborted) break;
                await writeCalibrationJson(answerPath(dir, name, snapshot.id), {
                  sessionSha256: sessionHash(entry, name), failureReason: "checkout-unavailable",
                } satisfies Saved);
                recordOutcome(name, false);
              }
            }
          }
          if (!stop.signal.aborted) {
            process.stderr.write(`\r${++processed}/${sessions.length} snapshots processed`);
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
  const { judging } = await collectJudgements(dir, sessions, names);
  const progress = { snapshotsProcessed: processed, probableOutage, judging: Object.fromEntries(names.map((name) => [name, judging[name]])) };
  const progressFile = names.length === 1 ? `progress-${names[0]}.json` : "progress.json";
  await writeCalibrationJson(`${dir}/${progressFile}`, progress);
  print(progress);
  if (failure) throw failure;
  holdScoringOnFailure(judging, names);
}

async function judgeSnapshot(judge: Judge, name: JudgeName, entry: SessionEntry, checkout: string, dir: string, stop: AbortSignal) {
  const path = answerPath(dir, name, entry.snapshot.id);
  const sessionSha256 = sessionHash(entry, name);
  const diagnostics = emptyDiagnostics();
  const where = { checkout, base: entry.snapshot.base, tools: judge.tools(checkout) };
  const prompt = calibrationPrompt(entry.session, where);
  const validate = (answer: unknown) => { readCalibration(entry.session, answer); };
  const attempts = name === "neon" ? 1 : 3;
  const oneAttempt = { ...emptyDiagnostics(), attempts: 1 };
  const fail = async (failureReason: JudgeFailureReason) => {
    await writeCalibrationJson(path, { sessionSha256, diagnostics, failureReason } satisfies Saved);
    return false;
  };
  const input = { prompt, schema: calibrationSchema, checkout, base: where.base, validate };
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
    return true;
  }
  return fail("invalid-answer");
}

const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

async function scoreAll(dir: string, path: string, corpus: Corpus, sessions: SessionEntry[], baseline: Awaited<ReturnType<typeof baselineOf>> | null) {
  const { judgements, judging } = await collectJudgements(path, sessions, judgeNames);
  holdScoringOnFailure(judging, judgeNames);
  for (const name of judgeNames) {
    if (judging[name].completed !== judging[name].required) throw new CalibrationError(`a ${name} judgement is missing or stale; finish judging before scoring`);
  }
  const { findings, runNumbers, replays, snapshots, corpusSha256, manifestSha256 } = corpus;
  const score = calibrationScore(findings, runNumbers, judgements);
  const comparison = baseline ? guardrail(findings, runNumbers, baseline.defects, baseline.runNumbers, judgements) : null;
  const partitions = Object.fromEntries([...new Set(snapshots.map(({ partition }) => partition))].map((partition) => {
    const ids = new Set(snapshots.filter((snapshot) => snapshot.partition === partition).map(({ id }) => id));
    return [partition, { snapshots: ids.size, ...calibrationScore(findings.filter(({ snapshot }) => ids.has(snapshot)), runNumbers, judgements) }];
  }));
  const reference: Reference = { version: 1, corpusSha256, runNumbers, defects: confirmedDefects(findings, judgements) };
  const summary = { replays, judges: { opus: judges.opus, neon: judges.neon }, judging: { opus: judging.opus, neon: judging.neon }, score, guardrail: comparison, partitions };
  await writeCalibrationJson(`${dir}/report.json`, { ...summary, manifestSha256, baseline: baseline?.file ?? null, reference });
  print(summary);
}

async function main() {
  process.umask(0o077);
  const args = options(process.argv.slice(2));
  const dir = await privateDirectory(args.directory);
  const corpus = await loadCalibration(dir, args.repetitions);
  const baseline = args.baseline ? await baselineOf(args.baseline, dir, corpus) : null;
  const { path, seed } = await judgingDirectory(dir);
  const sessions = sessionsOf(corpus, seed, baseline?.defects.flat() ?? []);
  if (args.command === "judge") await judgeAll(path, sessions, args.jobs, args.names);
  else await scoreAll(dir, path, corpus, sessions, baseline);
}

await main().catch((error: unknown) => {
  process.stderr.write(error instanceof CalibrationError ? `${error.message.trimEnd()}\n` : "could not complete calibration; check the private corpus and replay files\n");
  process.exit(1);
});

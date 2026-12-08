import { mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  calibrationPrompt, calibrationSchema, calibrationScore, calibrationSession, confirmedDefects, guardrail, readCalibration,
  type CalibrationFinding, type CalibrationJudgements,
} from "./gonogo-calibration.ts";
import { CalibrationError, json, judgingDirectory, loadCalibration, privateDirectory, writeCalibrationJson } from "./gonogo-calibration-data.ts";
import { claudeJudge, JudgeModelMismatch, JudgeToolError, type Judge, type JudgeDiagnostics } from "./gonogo-judges.ts";
import { neonJudge } from "./gonogo-neon-judge.ts";
import { checkoutFor, makeStores } from "./gonogo-workplace.ts";
import { sha256 } from "./selector-gate.ts";

const endpoint = "http://127.0.0.1:8317";
const judgeNames = ["opus", "neon"] as const;
type JudgeName = typeof judgeNames[number];
const judges = {
  opus: { model: "claude-opus-5-5", effort: "high", route: "Claude CLI over Anthropic Messages" },
  neon: { model: "gemini-4-neon", effort: "high", route: "Gemini generateContent with thinkingLevel HIGH" },
};

type Corpus = Awaited<ReturnType<typeof loadCalibration>>;
type Session = ReturnType<typeof calibrationSession>;
type Saved = { sessionSha256: string; answer?: unknown; diagnostics?: JudgeDiagnostics; exhausted?: boolean };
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
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]!;
    const value = rest[i + 1];
    if (!value || seen.has(flag)) throw new CalibrationError(usage);
    seen.add(flag);
    if (flag === "--baseline" && value.startsWith("/")) baseline = value;
    else if (flag === "--runs" && (value === "1" || value === "2")) repetitions = value === "1" ? 1 : 2;
    else if (flag === "--jobs" && command === "judge" && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) jobs = Number(value);
    else throw new CalibrationError(usage);
  }
  return { command, directory, baseline, repetitions, jobs };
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

const emptyDiagnostics = (): JudgeDiagnostics => ({ attempts: 0, multipleSubmitTurns: 0, unexpectedReadTurns: 0 });

function countAttempts(total: JudgeDiagnostics, next: JudgeDiagnostics) {
  total.attempts += next.attempts;
  total.multipleSubmitTurns += next.multipleSubmitTurns;
  total.unexpectedReadTurns += next.unexpectedReadTurns;
}

async function collectJudgements(dir: string, sessions: SessionEntry[]) {
  const summary = () => ({
    ...emptyDiagnostics(), required: sessions.length, completed: 0, completionRate: null as number | null,
    exhausted: 0, savedWithoutDiagnostics: 0,
  });
  const judging = { opus: summary(), neon: summary() };
  const judgements: CalibrationJudgements = { opus: {}, neon: {} };
  for (const name of judgeNames) {
    const track = judging[name];
    for (const entry of sessions) {
      const saved = await savedEntry(dir, name, entry);
      if (saved?.diagnostics) countAttempts(track, saved.diagnostics);
      if (saved?.exhausted) track.exhausted++;
      if (saved?.answer === undefined) continue;
      Object.assign(judgements[name], readCalibration(entry.session, saved.answer));
      track.completed++;
      if (!saved.diagnostics) track.savedWithoutDiagnostics++;
    }
    if (track.required) track.completionRate = track.completed / track.required;
  }
  return { judgements, judging };
}

function holdScoringOnExhaustion(judging: Record<JudgeName, { exhausted: number }>) {
  for (const name of judgeNames) {
    const { exhausted } = judging[name];
    if (exhausted) throw new CalibrationError(`${name} has ${exhausted} judgement${exhausted === 1 ? "" : "s"} that exhausted finalization retries; scoring is held`);
  }
}

function makeJudges(key: string, workRoot: string): Record<JudgeName, Judge> {
  return {
    opus: claudeJudge({
      ...judges.opus, baseUrl: endpoint, key, workRoot, requireReportedModel: true,
      claude: process.env.TRUNKR_CLAUDE || Bun.which("claude") || "claude",
      bwrap: process.env.TRUNKR_BWRAP || Bun.which("bwrap") || "bwrap",
    }),
    neon: neonJudge({ baseUrl: endpoint, key }),
  };
}

async function judgeAll(dir: string, sessions: SessionEntry[], jobs: number) {
  const key = process.env.TRUNKR_MODEL_KEY;
  if (!key) throw new CalibrationError("TRUNKR_MODEL_KEY is not set");
  const work = await mkdtemp(`${dir}/work-`);
  const stop = new AbortController();
  let failure: unknown;
  let processed = 0;
  let next = 0;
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
          for (const name of judgeNames) {
            const saved = await savedEntry(dir, name, entry);
            if (saved?.exhausted) continue;
            if (saved?.answer === undefined) pending.push(name);
            else readCalibration(entry.session, saved.answer);
          }
          if (pending.length) {
            checkout = await checkoutFor(work, { ...snapshot, id: crypto.randomUUID() }, snapshot.base)
              .catch(() => { throw new CalibrationError("could not prepare a read-only snapshot checkout"); });
            const where = checkout;
            await Promise.all(pending.map(async (name) => {
              try {
                await judgeSnapshot(jury[name], name, entry, where, dir, stop.signal);
              } catch (error) {
                failure ??= error;
                stop.abort();
              }
            }));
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
  const { judging } = await collectJudgements(dir, sessions);
  const progress = { snapshotsProcessed: processed, judging };
  await writeCalibrationJson(`${dir}/progress.json`, progress);
  print(progress);
  if (failure) throw failure;
  holdScoringOnExhaustion(judging);
}

async function judgeSnapshot(judge: Judge, name: JudgeName, entry: SessionEntry, checkout: string, dir: string, stop: AbortSignal) {
  const path = answerPath(dir, name, entry.snapshot.id);
  const sessionSha256 = sessionHash(entry, name);
  const diagnostics = (await savedEntry(dir, name, entry))?.diagnostics ?? emptyDiagnostics();
  const where = { checkout, base: entry.snapshot.base, tools: judge.tools(checkout) };
  const prompt = calibrationPrompt(entry.session, where);
  const validate = (answer: unknown) => { readCalibration(entry.session, answer); };
  const attempts = name === "neon" ? 1 : 3;
  const oneAttempt = { ...emptyDiagnostics(), attempts: 1 };
  for (let attempt = 0; attempt < attempts && !stop.aborted; attempt++) {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(45 * 60_000)]);
    const result = await judge.ask({ prompt, schema: calibrationSchema, checkout, base: where.base, validate }, signal).catch(async (error: unknown) => {
      const toolError = error instanceof JudgeToolError ? error : undefined;
      countAttempts(diagnostics, toolError?.diagnostics ?? oneAttempt);
      await writeCalibrationJson(path, { sessionSha256, diagnostics, ...(toolError?.exhausted ? { exhausted: true } : {}) });
      if (toolError?.exhausted) return null;
      if (error instanceof JudgeModelMismatch || error instanceof JudgeToolError) {
        throw new CalibrationError(`${name} ${judge.model} (${judge.effort}): ${error.message}`);
      }
      const status = String(error).match(/claude exited \d+/)?.[0];
      throw new CalibrationError(`${name} ${judge.model} (${judge.effort}) could not complete a session${status ? ` (${status})` : ""}`);
    });
    if (!result) return;
    countAttempts(diagnostics, result.diagnostics ?? oneAttempt);
    try {
      validate(result.answer);
    } catch {
      await writeCalibrationJson(path, { sessionSha256, diagnostics });
      continue;
    }
    // Persist the choices without model commentary, which can quote private code or credentials.
    const answer = { defects: (result.answer as { defects: object[] }).defects.map((defect) => ({ ...defect, reason: "" })) };
    await writeCalibrationJson(path, { sessionSha256, answer, diagnostics });
    return;
  }
  if (!stop.aborted) throw new CalibrationError(`${name} returned invalid calibration answers`);
}

const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

async function scoreAll(dir: string, path: string, corpus: Corpus, sessions: SessionEntry[], baseline: Awaited<ReturnType<typeof baselineOf>> | null) {
  const { judgements, judging } = await collectJudgements(path, sessions);
  holdScoringOnExhaustion(judging);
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
  const summary = { replays, judges, judging, score, guardrail: comparison, partitions };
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
  if (args.command === "judge") await judgeAll(path, sessions, args.jobs);
  else await scoreAll(dir, path, corpus, sessions, baseline);
}

await main().catch((error: unknown) => {
  process.stderr.write(error instanceof CalibrationError ? `${error.message.trimEnd()}\n` : "could not complete calibration; check the private corpus and replay files\n");
  process.exit(1);
});

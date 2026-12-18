import { lstat, mkdir } from "node:fs/promises";
import { precisionOf, wrongRates, type CalibrationJudgements } from "./gonogo-calibration.ts";
import { CalibrationError, frozenCalibration, json, requireFinalPrompts, type loadCalibration } from "./gonogo-calibration-data.ts";
import { caughtTotals, type GateCaught } from "./gonogo-calibration-gate.ts";
import { pinnedPrompts, replayOnce, runDir, runInputs, trunkrVersion, type LocalRange, type PromptPin } from "./gonogo-replay.ts";
import { sameInputs, type RunInputs } from "./gonogo-runs.ts";
import { frequencyChecksEnabled } from "./report.ts";

type Corpus = Awaited<ReturnType<typeof loadCalibration>>;

async function localFolder(path: string) {
  await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory()) throw new CalibrationError("replay folders must be local directories");
}

export async function replayHeldOut(dir: string, finalHeldOut: boolean, jobs: number, promptsRef: string | null) {
  const manifest = await frozenCalibration(dir, false, finalHeldOut);
  if (!finalHeldOut || !promptsRef) throw new CalibrationError("replay requires --final-held-out and --prompts-ref");
  const pin = await pinnedPrompts(promptsRef);
  if (frequencyChecksEnabled(process.env)) throw new CalibrationError("unset TRUNKR_TRY_FINDING_TIERS for the final measurement");
  if ([manifest.settings.model, process.env.TRUNKR_VERIFY_MODEL].some(model => model && /fable/i.test(model))) {
    throw new CalibrationError("the final measurement never uses Fable");
  }
  const key = process.env.TRUNKR_MODEL_KEY;
  if (!key) throw new CalibrationError("TRUNKR_MODEL_KEY is not set");
  if (!process.env.TRUNKR_CODEX) throw new CalibrationError("set TRUNKR_CODEX to the codex that ci/install-codex.sh installed");
  const inputs = await runInputs({ ...process.env, TRUNKR_MODEL: manifest.settings.model });
  requireFinalPrompts(pin.prompts, inputs.prompts);
  if (manifest.prompts) requireFinalPrompts(pin.prompts, manifest.prompts);
  const trunkr = await trunkrVersion();
  const pending: LocalRange[] = [];
  await localFolder(`${dir}/runs`);
  for (const { id, source, base, head } of manifest.snapshots) {
    if (!source || !base) throw new CalibrationError("held-out replay requires exact local ranges");
    await localFolder(`${dir}/runs/${id}`);
    const path = `${runDir(dir, { id }, 1)}/done.json`;
    if (await Bun.file(path).exists()) {
      const done = await json<{ inputs?: RunInputs; trunkr?: string; manifestSha256?: string }>(path);
      if (done.manifestSha256 !== manifest.manifestSha256 || done.trunkr !== trunkr || !sameInputs([done, { inputs }]).identical) {
        throw new CalibrationError("resume requires the same frozen manifest, trunkr revision and replay inputs");
      }
    } else pending.push({ id, source, base, head, pin });
  }

  let next = 0;
  let finished = 0;
  const statuses: Record<string, number> = {};
  const worker = async () => {
    while (next < pending.length) {
      const snapshot = pending[next++]!;
      const { status } = await replayOnce(dir, manifest, snapshot, 1, key, [key]);
      statuses[status] = (statuses[status] ?? 0) + 1;
      process.stderr.write(`\r${++finished}/${pending.length} replays`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, pending.length) }, worker));
  process.stderr.write("\n");
  return { replaysRun: finished, statuses, promptsRef, promptsCommit: pin.promptsCommit };
}

type DecidingBaseline = {
  file: string;
  hash: string;
  prompts: RunInputs["prompts"] | undefined;
  reference: {
    rows: { range: { repo: string; partition: string }; included: boolean; caught: GateCaught | null }[];
    runNumbers: (1 | 2)[];
  };
};

export function passMarkReport(corpus: Corpus, excluded: Set<string>, jury: CalibrationJudgements, baseline: DecidingBaseline, pin: PromptPin) {
  const { rows, runNumbers } = baseline.reference;
  const deciding = rows.filter(row => row.included && row.range.partition === "deciding");
  const empty = new Set(corpus.nothingToReview.map(row => row.snapshot));
  function figures(repo?: string) {
    const snapshots = corpus.snapshots.filter(row => !repo || row.repo === repo);
    const ids = new Set(snapshots.map(row => row.id));
    const findings = corpus.findings.filter(({ snapshot }) => ids.has(snapshot) && !excluded.has(snapshot));
    const prior = deciding.filter(row => !repo || row.range.repo === repo);
    const caught = prior.length ? caughtTotals(prior.flatMap(row => row.caught ? [row.caught] : []), runNumbers) : null;
    return {
      snapshots: {
        replayed: snapshots.length,
        failed: snapshots.filter(({ id }) => !corpus.completedSnapshots.has(id) && !empty.has(id)).length,
        nothingToReview: snapshots.filter(({ id }) => empty.has(id)).length,
        excluded: snapshots.filter(({ id }) => excluded.has(id)).length,
      },
      findingsJudged: findings.length,
      ...wrongRates(findings, jury),
      realFindingsAgainstCodex: {
        status: "not measurable on held-out", caught,
        caughtSource: "pre-v0.0.2 deciding baseline", baselinePrompts: baseline.prompts ?? null,
      },
      sideFigure: { opusWorthFixing: precisionOf(findings, jury.opus) },
    };
  }
  const repos = new Set(corpus.snapshots.map(row => row.repo));
  return {
    protocol: "screen", manifestSha256: corpus.manifestSha256, maximumWrongRate: 0.1,
    ...pin,
    decidingBaseline: { file: baseline.file, hash: baseline.hash },
    repositories: Object.fromEntries([...repos].map(repo => [repo, figures(repo)])),
    total: figures(),
  };
}

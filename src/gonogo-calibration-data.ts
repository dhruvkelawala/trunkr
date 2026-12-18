import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CalibrationFinding } from "./gonogo-calibration.ts";
import { parseManifest, toReplay, type Cohort, type GateSnapshot, type Manifest } from "./gonogo-corpus.ts";
import { runFindings, sameInputs, type RunInputs, type RunReport } from "./gonogo-runs.ts";
import { git } from "./git.ts";
import { sha256 } from "./selector-gate.ts";

export class CalibrationError extends Error {}

export type CalibrationSnapshot = Pick<GateSnapshot, "id" | "repo" | "head"> & {
  partition: Cohort | "tuning" | "held-out";
  base: string | null;
  source?: string;
};

const cohorts: Cohort[] = ["deciding", "inferred", "not-reviewed"];
const commit = /^[0-9a-f]{40}$/;
const plainId = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const repoName = /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/;
const text = async (path: string) => new TextDecoder().decode(await readFile(path));
const exists = (path: string) => lstat(path).then(() => true, () => false);

export const json = async <T>(path: string): Promise<T> => JSON.parse(await text(path)) as T;

export async function writeCalibrationJson(path: string, value: unknown, mode: "replace" | "exclusive" = "replace") {
  const scratch = await mkdtemp(`${dirname(path)}/.save-`);
  try {
    await writeFile(`${scratch}/data`, `${JSON.stringify(value, null, 2)}\n`);
    // Publish only complete JSON. A hard link also guarantees that two
    // concurrent final scorers cannot both claim the same destination.
    if (mode === "exclusive") await link(`${scratch}/data`, path);
    else await rename(`${scratch}/data`, path);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function privateDirectory(path: string) {
  if (!path.startsWith("/")) throw new CalibrationError("use an absolute calibration directory");
  const dir = await realpath(path).catch(() => { throw new CalibrationError("the calibration directory does not exist"); });
  const home = await realpath(process.env.HOME ?? "");
  const inGit = await git(["rev-parse", "--git-dir"], { cwd: dir }).then(() => true, () => false);
  if (!dir.startsWith(`${home}/`) || inGit) throw new CalibrationError("keep calibration data under your home and outside every Git repository");
  return dir;
}

export async function judgingDirectory(dir: string, stage: "calibration" | "caught" = "calibration", readOnly = false) {
  const path = `${dir}/judging${stage === "caught" ? "/caught" : ""}`;
  if (!readOnly) await mkdir(path, { recursive: true });
  const info = await lstat(path);
  if (!info.isDirectory() || await privateDirectory(path) !== path) throw new CalibrationError("the judging directory must be a local directory");
  const seedPath = `${path}/seed`;
  if (!readOnly && !await exists(seedPath)) {
    await writeFile(seedPath, crypto.randomUUID(), { flag: "wx" }).catch(async (error: unknown) => {
      if (!await exists(seedPath)) throw error;
    });
  }
  const seed = (await text(seedPath)).trim();
  if (!/^[a-f0-9-]{36}$/.test(seed)) throw new CalibrationError("invalid calibration seed");
  return { path, seed };
}

export function requireFinalPrompts(expected: RunInputs["prompts"] | undefined, actual: RunInputs["prompts"] | undefined) {
  if (!expected || !actual ||
      ["pi-system.md", "review.md", "verify.md"].some(name => !expected[name]) ||
      Object.keys(expected).length !== Object.keys(actual).length ||
      Object.entries(expected).some(([name, hash]) => !/^[0-9a-f]{64}$/.test(hash) || actual[name] !== hash)) {
    throw new CalibrationError("the final measurement requires all prompts to match the deciding baseline");
  }
}

type CompletedReplay = { manifestSha256?: string; status: string; trunkr?: string; inputs?: RunInputs };
type ReplayReport = RunReport & { base?: string; head?: string; reason?: string; findings: (RunReport["findings"][number] & { tier?: "fix" | "note" })[] };

function calibrationManifest(body: string, decidingOnly: boolean, finalHeldOut: boolean): {
  snapshots: CalibrationSnapshot[]; settings: Manifest["settings"]; prompts?: Manifest["prompts"]; gate: GateSnapshot[];
} {
  const raw = JSON.parse(body) as { kind?: string; version?: number; snapshots?: CalibrationSnapshot[]; settings?: Manifest["settings"]; prompts?: Manifest["prompts"] } | null;
  if (raw?.kind !== "calibration-ranges") {
    if (finalHeldOut) throw new CalibrationError("--final-held-out requires a held-out range manifest");
    const manifest = parseManifest(body);
    const replayed = toReplay(manifest, decidingOnly ? ["deciding"] : cohorts);
    const snapshots = replayed.map(({ id, repo, head, cohort: partition, base }) => ({ id, repo, head, partition, base: base.sha }));
    return { snapshots, settings: manifest.settings, gate: replayed.filter(({ cohort }) => cohort === "deciding") };
  }
  if (decidingOnly) throw new CalibrationError("the deciding cohort belongs to a go/no-go manifest");
  if (raw.version !== 1 || !Array.isArray(raw.snapshots) || !raw.settings ||
      ["model", "effort", "verifyEffort", "url"].some((key) => typeof (raw.settings as Record<string, unknown>)[key] !== "string")) {
    throw new CalibrationError("invalid calibration range manifest");
  }
  for (const snapshot of raw.snapshots) {
    if (!snapshot || (snapshot.partition !== "tuning" && snapshot.partition !== "held-out") ||
        typeof snapshot.source !== "string" || !snapshot.source.startsWith("/") ||
        typeof snapshot.base !== "string" || !commit.test(snapshot.base)) {
      throw new CalibrationError("a frozen range needs a local source, a base, and a tuning or held-out partition");
    }
  }
  if (new Set(raw.snapshots.map(({ partition }) => partition)).size > 1) {
    throw new CalibrationError("score tuning and held-out ranges in separate manifests");
  }
  const heldOut = raw.snapshots[0]?.partition === "held-out";
  if (finalHeldOut && !heldOut) throw new CalibrationError("--final-held-out requires a held-out range manifest");
  if (heldOut && !finalHeldOut) {
    throw new CalibrationError("held-out ranges stay sealed during initial calibration");
  }
  return { snapshots: raw.snapshots, settings: raw.settings, gate: [], ...(raw.prompts ? { prompts: raw.prompts } : {}) };
}

export async function frozenCalibration(dir: string, decidingOnly: boolean, finalHeldOut: boolean) {
  const body = await text(`${dir}/manifest.json`);
  const manifestSha256 = sha256(body);
  if (manifestSha256 !== (await text(`${dir}/manifest.json.sha256`)).split(/\s/)[0]) {
    throw new CalibrationError("the calibration manifest does not match its frozen checksum");
  }
  const manifest = calibrationManifest(body, decidingOnly, finalHeldOut);
  const ids = new Set<string>();
  for (const snapshot of manifest.snapshots) {
    if (typeof snapshot.id !== "string" || !plainId.test(snapshot.id) || typeof snapshot.repo !== "string" ||
        !repoName.test(snapshot.repo) || typeof snapshot.head !== "string" || !commit.test(snapshot.head) || ids.has(snapshot.id)) {
      throw new CalibrationError("the corpus contains an invalid or duplicate snapshot");
    }
    ids.add(snapshot.id);
  }
  return { ...manifest, manifestSha256 };
}

export async function loadCalibration(dir: string, repetitions: 1 | 2, decidingOnly = false, finalHeldOut = false) {
  const manifest = await frozenCalibration(dir, decidingOnly, finalHeldOut);
  const { manifestSha256 } = manifest;
  const snapshots: CalibrationSnapshot[] = [];
  const findings: CalibrationFinding[] = [];
  const runNumbers = repetitions === 1 ? [1] as const : [1, 2] as const;
  const finished: CompletedReplay[] = [];
  const replayHashes: string[] = [];
  const completedSnapshots = new Set<string>();
  let failed = 0;
  const nothingToReview: { snapshot: string; run: number }[] = [];
  let baseDisagreements = 0;
  for (const snapshot of manifest.snapshots) {
    const bases = new Set<string>();
    for (const run of runNumbers) {
      const path = `${dir}/runs/${snapshot.id}/run${run}`;
      if (!await exists(`${path}/done.json`)) throw new CalibrationError("finish replaying the frozen snapshots before calibrating");
      const done = await json<CompletedReplay>(`${path}/done.json`);
      if (finalHeldOut && (done.manifestSha256 !== manifestSha256 || done.inputs?.frequencyChecks)) {
        throw new CalibrationError("the final replay must use this frozen manifest and the default prompts");
      }
      finished.push(done);
      const reportPath = `${path}/out/report.json`;
      const report = await exists(reportPath) ? await json<ReplayReport>(reportPath) : null;
      replayHashes.push(sha256(JSON.stringify([snapshot.id, run, done, report])));
      if (report?.status === "complete") completedSnapshots.add(snapshot.id);
      if ((report?.status ?? "failed") !== done.status) throw new CalibrationError("a replay report disagrees with its completion record");
      if (report?.status === "complete" && ((report.head && report.head !== snapshot.head) ||
          (snapshot.source && (report.base !== snapshot.base || report.head !== snapshot.head)))) {
        throw new CalibrationError("a replay report disagrees with its frozen range");
      }
      const output = runFindings(snapshot.id, run, report);
      if (output.failed) {
        if (/^the (?:inferred )?base already contains the head, so there is nothing to review(?:;|$)/.test(report?.reason ?? "")) {
          nothingToReview.push({ snapshot: snapshot.id, run });
        } else {
          failed++;
        }
      }
      if (report?.status === "complete" && report.base) bases.add(report.base);
      for (const [index, finding] of output.findings.entries()) {
        const raw = report!.findings[index]!;
        if (raw.tier !== undefined && raw.tier !== "fix" && raw.tier !== "note") throw new CalibrationError("a replay has an invalid finding tier");
        findings.push({ ...finding, severity: raw.severity, tier: raw.tier ?? "fix" });
      }
    }
    if ([...bases].some((base) => !commit.test(base)) || (snapshot.base && !commit.test(snapshot.base))) {
      throw new CalibrationError("a replay or snapshot has an invalid base");
    }
    if (bases.size > 1) baseDisagreements++;
    const base = bases.size === 1 ? [...bases][0]! : snapshot.base;
    const { id, repo, head, partition, source } = snapshot;
    snapshots.push({ id, repo, head, partition, base, ...(source ? { source } : {}) });
  }
  const versions = sameInputs(finished);
  const commits = [...new Set(finished.map(({ trunkr }) => trunkr))];
  if (!versions.identical || commits.length !== 1 || !commits[0]) {
    throw new CalibrationError("calibration needs one recorded trunkr revision and identical inputs across its replays");
  }
  const corpusSha256 = sha256(JSON.stringify(snapshots.map(({ id, repo, head, partition, base, source }) => ({
    id, repo, head, partition, ...(source ? { base } : {}),
  }))));
  return {
    manifestSha256, corpusSha256, replayHashes, completedSnapshots, snapshots, findings, gate: manifest.gate, runNumbers: [...runNumbers], nothingToReview,
    replays: { runs: finished.length, failed, nothingToReview: nothingToReview.length, baseDisagreements, trunkr: commits[0], inputs: finished[0]!.inputs, settings: manifest.settings },
  };
}

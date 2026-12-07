import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CalibrationFinding } from "./gonogo-calibration.ts";
import { parseManifest, toReplay, type Cohort, type GateSnapshot } from "./gonogo-corpus.ts";
import { runFindings, sameInputs, type RunInputs, type RunReport } from "./gonogo-runs.ts";
import { git } from "./git.ts";
import { sha256 } from "./selector-gate.ts";

export class CalibrationError extends Error {}

export type CalibrationSnapshot = Pick<GateSnapshot, "id" | "repo" | "head"> & {
  partition: Cohort | "tuning" | "held-out";
  base: string | null;
};

const cohorts: Cohort[] = ["deciding", "inferred", "not-reviewed"];
const commit = /^[0-9a-f]{40}$/;
const plainId = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const repoName = /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/;
const text = async (path: string) => new TextDecoder().decode(await readFile(path));
const exists = (path: string) => lstat(path).then(() => true, () => false);

export const json = async <T>(path: string): Promise<T> => JSON.parse(await text(path)) as T;

export async function writeCalibrationJson(path: string, value: unknown) {
  const scratch = await mkdtemp(`${dirname(path)}/.save-`);
  try {
    await writeFile(`${scratch}/data`, `${JSON.stringify(value, null, 2)}\n`);
    await rename(`${scratch}/data`, path);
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

export async function judgingDirectory(dir: string) {
  const path = `${dir}/judging`;
  await mkdir(path, { recursive: true });
  const info = await lstat(path);
  if (!info.isDirectory() || await privateDirectory(path) !== path) throw new CalibrationError("the judging directory must be a local directory");
  const seedPath = `${path}/seed`;
  if (!await exists(seedPath)) {
    await writeFile(seedPath, crypto.randomUUID(), { flag: "wx" }).catch(async (error: unknown) => {
      if (!await exists(seedPath)) throw error;
    });
  }
  const seed = (await text(seedPath)).trim();
  if (!/^[a-f0-9-]{36}$/.test(seed)) throw new CalibrationError("invalid calibration seed");
  return { path, seed };
}

type CompletedReplay = { status: string; trunkr?: string; inputs?: RunInputs };
type ReplayReport = RunReport & { base?: string; findings: (RunReport["findings"][number] & { tier?: "fix" | "note" })[] };

export async function loadCalibration(dir: string, repetitions: 1 | 2) {
  const body = await text(`${dir}/manifest.json`);
  const manifestSha256 = sha256(body);
  if (manifestSha256 !== (await text(`${dir}/manifest.json.sha256`)).split(/\s/)[0]) {
    throw new CalibrationError("the calibration manifest does not match its frozen checksum");
  }
  const manifest = parseManifest(body);
  const snapshots: CalibrationSnapshot[] = [];
  const findings: CalibrationFinding[] = [];
  const runNumbers = repetitions === 1 ? [1] as const : [1, 2] as const;
  const finished: CompletedReplay[] = [];
  const ids = new Set<string>();
  let failed = 0;
  for (const snapshot of toReplay(manifest, cohorts)) {
    if (!plainId.test(snapshot.id) || !repoName.test(snapshot.repo) || !commit.test(snapshot.head) || ids.has(snapshot.id)) {
      throw new CalibrationError("the corpus contains an invalid or duplicate snapshot");
    }
    ids.add(snapshot.id);
    const bases = new Set<string>();
    for (const run of runNumbers) {
      const path = `${dir}/runs/${snapshot.id}/run${run}`;
      if (!await exists(`${path}/done.json`)) throw new CalibrationError("finish replaying the frozen snapshots before calibrating");
      const done = await json<CompletedReplay>(`${path}/done.json`);
      finished.push(done);
      const reportPath = `${path}/out/report.json`;
      const report = await exists(reportPath) ? await json<ReplayReport>(reportPath) : null;
      if ((report?.status ?? "failed") !== done.status) throw new CalibrationError("a replay report disagrees with its completion record");
      const output = runFindings(snapshot.id, run, report);
      if (output.failed) failed++;
      if (report?.status === "complete" && report.base) bases.add(report.base);
      for (const [index, finding] of output.findings.entries()) {
        const raw = report!.findings[index]!;
        if (raw.tier !== undefined && raw.tier !== "fix" && raw.tier !== "note") throw new CalibrationError("a replay has an invalid finding tier");
        findings.push({ ...finding, severity: raw.severity, tier: raw.tier ?? "fix" });
      }
    }
    const base = [...bases][0] ?? snapshot.base.sha;
    if (bases.size > 1 || (base && !commit.test(base))) throw new CalibrationError("a snapshot has inconsistent replay bases");
    snapshots.push({ id: snapshot.id, repo: snapshot.repo, head: snapshot.head, partition: snapshot.cohort, base });
  }
  const versions = sameInputs(finished);
  const commits = [...new Set(finished.map(({ trunkr }) => trunkr))];
  if (!versions.identical || commits.length !== 1 || !commits[0]) {
    throw new CalibrationError("calibration needs one recorded trunkr revision and identical inputs across its replays");
  }
  const corpusSha256 = sha256(JSON.stringify(snapshots.map(({ id, repo, head, partition }) => ({ id, repo, head, partition }))));
  return {
    manifestSha256, corpusSha256, snapshots, findings, runNumbers: [...runNumbers],
    replays: { runs: finished.length, failed, trunkr: commits[0], inputs: finished[0]!.inputs, settings: manifest.settings },
  };
}

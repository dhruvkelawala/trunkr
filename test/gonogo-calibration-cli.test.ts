import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { sha256 } from "../src/selector-gate.ts";
import { tempDir } from "./support.ts";

test("score requires every frozen replay and includes failed runs in a private baseline report", async () => {
  const home = await tempDir();
  const dir = `${home}/baseline`;
  const first = `${dir}/runs/snapshot/run1`;
  const second = `${dir}/runs/snapshot/run2`;
  await mkdir(`${first}/out`, { recursive: true });
  const manifest = JSON.stringify({
    version: 1, frozenAt: "", prompts: {}, sources: [], inferredSample: { size: 0, seed: 1, ids: [] },
    settings: { model: "review-model", effort: "high", verifyEffort: "high", url: "http://127.0.0.1:8317/v1" },
    snapshots: [{
      id: "snapshot", repo: "example/review", pr: 1, head: "a".repeat(40), at: "", cohort: "deciding", inferredBecause: [],
      base: { sha: "b".repeat(40), how: "", provenance: "exact" },
      text: { title: "Private synthetic title", body: null, provenance: "exact", how: "" },
      codex: null,
    }],
  });
  const done = { trunkr: "c".repeat(40), inputs: { prompts: {}, source: "source", codex: "codex" } };
  await writeFile(`${dir}/manifest.json`, manifest);
  await writeFile(`${dir}/manifest.json.sha256`, sha256(manifest));
  await writeFile(`${first}/done.json`, JSON.stringify({ ...done, status: "complete" }));
  await writeFile(`${first}/out/report.json`, JSON.stringify({ status: "complete", base: "b".repeat(40), findings: [] }));
  const score = async (input = dir, ...options: string[]) => {
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/../src/gonogo-calibration-cli.ts`, "score", input, ...options], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH! }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { exit, stdout, stderr };
  };

  const unfinished = await score();
  expect(unfinished.exit).toBe(1);
  expect(unfinished.stderr).toContain("finish replaying the frozen snapshots");
  await mkdir(second, { recursive: true });
  await writeFile(`${second}/done.json`, JSON.stringify({ ...done, status: "failed" }));

  const finished = await score();
  expect(finished.exit).toBe(0);
  expect(finished.stdout).not.toContain("Private synthetic title");
  const report = await Bun.file(`${dir}/report.json`).json();
  expect(report).toMatchObject({
    replays: { runs: 2, failed: 1 },
    score: { both: { fixTier: { findings: 0, worthFixing: 0, precision: null }, confirmedDefects: { perRun: [0, 0], mean: 0 } } },
    guardrail: null,
  });

  const trial = `${home}/trial`;
  await mkdir(`${trial}/runs/snapshot/run1/out`, { recursive: true });
  for (const path of ["manifest.json", "manifest.json.sha256", "runs/snapshot/run1/done.json", "runs/snapshot/run1/out/report.json"]) {
    await writeFile(`${trial}/${path}`, await readFile(`${dir}/${path}`));
  }
  const compared = await score(trial, "--runs", "1", "--baseline", `${dir}/report.json`);
  expect(compared.exit).toBe(0);
  const comparison = await Bun.file(`${trial}/report.json`).json();
  expect(comparison).toMatchObject({
    replays: { runs: 1, failed: 0 },
    guardrail: { passed: true, caught: { baseline: [0, 0], baselineMean: 0, current: [0], currentMean: 0 } },
  });
});

test("score uses the frozen local range and held-out partition from a calibration manifest", async () => {
  const home = await tempDir();
  const dir = `${home}/held-out`;
  const out = `${dir}/runs/round/run1`;
  const base = "b".repeat(40);
  const head = "a".repeat(40);
  await mkdir(`${out}/out`, { recursive: true });
  const manifest = JSON.stringify({
    version: 1, kind: "calibration-ranges",
    settings: { model: "review-model", effort: "high", verifyEffort: "high", url: "http://127.0.0.1:8317/v1" },
    snapshots: [{ id: "round", repo: "example/review", head, base, partition: "held-out", source: `${home}/source.git` }],
  });
  await writeFile(`${dir}/manifest.json`, manifest);
  await writeFile(`${dir}/manifest.json.sha256`, sha256(manifest));
  await writeFile(`${out}/done.json`, JSON.stringify({ status: "complete", trunkr: "revision", inputs: { prompts: {}, source: "source", codex: "codex" } }));
  const score = async (replayedBase: string) => {
    await writeFile(`${out}/out/report.json`, JSON.stringify({ status: "complete", head, base: replayedBase, findings: [] }));
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/../src/gonogo-calibration-cli.ts`, "score", dir, "--runs", "1"], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH! }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()]);
    return { exit, stderr };
  };
  expect(await score(base)).toEqual({ exit: 0, stderr: "" });
  expect(await Bun.file(`${dir}/report.json`).json()).toMatchObject({ partitions: { "held-out": { snapshots: 1 } } });
  expect(await score("c".repeat(40))).toEqual({ exit: 1, stderr: "a replay report disagrees with its frozen range\n" });
  const mixed = JSON.parse(manifest);
  mixed.snapshots.push({ ...mixed.snapshots[0], id: "tuning-round", partition: "tuning" });
  const mixedBody = JSON.stringify(mixed);
  await writeFile(`${dir}/manifest.json`, mixedBody);
  await writeFile(`${dir}/manifest.json.sha256`, sha256(mixedBody));
  expect(await score(base)).toEqual({ exit: 1, stderr: "score tuning and held-out ranges in separate manifests\n" });
});

import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { calibrationPrompt, calibrationSchema, calibrationSession } from "../src/gonogo-calibration.ts";
import { runFindings } from "../src/gonogo-runs.ts";
import { sha256 } from "../src/selector-gate.ts";
import { dummyKey, finding, makeRepo, tempDir } from "./support.ts";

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
    judging: {
      opus: { required: 0, completed: 0, completionRate: null, attempts: 0 },
      neon: { required: 0, completed: 0, completionRate: null, attempts: 0 },
    },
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

test("judge can collect only Fable at medium effort", async () => {
  const home = await tempDir();
  const dir = `${home}/tuning`;
  const out = `${dir}/runs/round/run1`;
  const repo = await makeRepo();
  const head = (await repo.git("rev-parse", "HEAD")).trim();
  await mkdir(`${out}/out`, { recursive: true });
  const manifest = JSON.stringify({
    version: 1, kind: "calibration-ranges",
    settings: { model: "review-model", effort: "high", verifyEffort: "high", url: "http://127.0.0.1:8317/v1" },
    snapshots: [{ id: "round", repo: "example/review", head, base: head, partition: "tuning", source: repo.dir }],
  });
  await writeFile(`${dir}/manifest.json`, manifest);
  await writeFile(`${dir}/manifest.json.sha256`, sha256(manifest));
  await writeFile(`${out}/done.json`, JSON.stringify({ status: "complete", trunkr: "revision", inputs: { prompts: {}, source: "source", codex: "codex" } }));
  await writeFile(`${out}/out/report.json`, JSON.stringify({ status: "complete", head, base: head, findings: [finding()] }));
  const claude = `${home}/claude-bin/claude`;
  await mkdir(`${home}/claude-bin`, { recursive: true });
  await writeFile(claude, `#!/bin/sh
case "$*" in
  *"--model claude-fable-5-2 --effort medium"*) ;;
  *) exit 1 ;;
esac
cat <<'ANSWER'
{"modelUsage":{"claude-fable-5-2":{}},"structured_output":{"defects":[{"findings":["F1"],"label":"real","worth_fixing":"yes","reason":"Checked."}]}}
ANSWER
`, { mode: 0o700 });
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/../src/gonogo-calibration-cli.ts`, "judge", dir, "--runs", "1", "--judge", "fable"], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH!, TRUNKR_CLAUDE: claude, TRUNKR_MODEL_KEY: dummyKey }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ exit, stderr }).toMatchObject({ exit: 0 });
  expect(JSON.parse(stdout)).toMatchObject({ judging: { fable: { required: 1, completed: 1 } } });
  expect(await Bun.file(`${dir}/judging/fable-round.json`).exists()).toBe(true);
  expect(await Bun.file(`${dir}/judging/opus-round.json`).exists()).toBe(false);
  expect(await Bun.file(`${dir}/judging/neon-round.json`).exists()).toBe(false);
});

test("calibration preserves cached answers and reports partial completion when a judgement exhausted its retries", async () => {
  const home = await tempDir();
  const dir = `${home}/tuning`;
  const out = `${dir}/runs/round/run1`;
  await mkdir(`${out}/out`, { recursive: true });
  await mkdir(`${dir}/judging`, { recursive: true });
  const snapshot = { id: "round", repo: "example/review", head: "a".repeat(40), partition: "tuning" as const, base: "b".repeat(40) };
  const seed = crypto.randomUUID();
  const manifest = JSON.stringify({
    version: 1, kind: "calibration-ranges",
    settings: { model: "review-model", effort: "high", verifyEffort: "high", url: "http://127.0.0.1:8317/v1" },
    snapshots: [{ ...snapshot, source: `${home}/source.git` }],
  });
  const report = { status: "complete", head: snapshot.head, base: snapshot.base, findings: [finding()] };
  await writeFile(`${dir}/manifest.json`, manifest);
  await writeFile(`${dir}/manifest.json.sha256`, sha256(manifest));
  await writeFile(`${out}/done.json`, JSON.stringify({ status: "complete", trunkr: "revision", inputs: { prompts: {}, source: "source", codex: "codex" } }));
  await writeFile(`${out}/out/report.json`, JSON.stringify(report));
  await writeFile(`${dir}/judging/seed`, seed);
  const presented = runFindings(snapshot.id, 1, report).findings.map((item) => ({
    ...item, tier: "fix" as const, severity: report.findings[0]!.severity,
  }));
  const session = calibrationSession(snapshot.id, presented, seed);
  const hash = (model: string, route: string) => sha256(JSON.stringify({
    version: 1, session, snapshot, judge: { model, effort: "high", route }, schema: calibrationSchema,
    instructions: calibrationPrompt(session, { base: snapshot.base, checkout: "", tools: "" }),
  }));
  const answer = { defects: [{ findings: ["F1"], label: "real", worth_fixing: "yes", reason: "" }] };
  const cached = JSON.stringify({ sessionSha256: hash("claude-opus-5-5", "Claude CLI over Anthropic Messages"), answer });
  const opus = `${dir}/judging/opus-round.json`;
  await writeFile(opus, cached);
  await writeFile(`${dir}/judging/neon-round.json`, JSON.stringify({
    sessionSha256: hash("gemini-4-neon", "Gemini generateContent with thinkingLevel HIGH"),
    diagnostics: { attempts: 3, multipleSubmitTurns: 2, unexpectedReadTurns: 1 },
    exhausted: true,
  }));
  const command = async (mode: "judge" | "score") => {
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/../src/gonogo-calibration-cli.ts`, mode, dir, "--runs", "1"], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH!, TRUNKR_MODEL_KEY: dummyKey }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()]);
    return { exit, stderr };
  };
  expect(await command("judge")).toMatchObject({ exit: 1 });
  expect(await Bun.file(opus).text()).toBe(cached);
  expect(await Bun.file(`${dir}/judging/progress.json`).json()).toMatchObject({
    snapshotsProcessed: 1,
    judging: {
      opus: { required: 1, completed: 1, completionRate: 1, savedWithoutDiagnostics: 1 },
      neon: { required: 1, completed: 0, completionRate: 0, exhausted: 1, attempts: 3, multipleSubmitTurns: 2, unexpectedReadTurns: 1 },
    },
  });
  expect(await command("score")).toEqual({ exit: 1, stderr: "neon has 1 judgement that exhausted finalization retries; scoring is held\n" });
  expect(await Bun.file(`${dir}/report.json`).exists()).toBe(false);
});

for (const scenario of [
  { checkoutUnavailable: true, snapshots: 4, opus: { completed: 0, failed: 3 }, neon: { completed: 0, failed: 2, failureReasons: { "checkout-unavailable": 2 } } },
  { checkoutUnavailable: false, snapshots: 6, opus: { failed: 0 }, neon: { completed: 0, failed: 5, attempts: 0, failureReasons: { "checkout-unavailable": 5 } } },
]) test(scenario.checkoutUnavailable ? "calibration stops after five judgement failures across judges" : "calibration stops after five failures on one judge route", async () => {
  const home = await tempDir();
  const dir = `${home}/held-out`;
  const bin = `${home}/bin`;
  await mkdir(bin, { recursive: true });
  await mkdir(dir, { recursive: true });
  const repo = await makeRepo({ "app.ts": "export const value = 1;\n" });
  const head = (await repo.git("rev-parse", "HEAD")).trim();
  const base = head;
  const source = scenario.checkoutUnavailable ? `${home}/unavailable.git` : repo.dir;
  // Unavailable Neon evidence prevents any model request, while the stand-in Claude can answer.
  await writeFile(`${bin}/git`, `#!/bin/sh
if [ "$3" = ls-files ] && [ "$4" = --stage ]; then exit 1; fi
exec "${Bun.which("git")}" "$@"
`, { mode: 0o700 });
  await writeFile(`${bin}/claude`, `#!/bin/sh
cat <<'ANSWER'
{"modelUsage":{"claude-opus-5-5":{}},"structured_output":{"defects":[{"findings":["F1"],"label":"real","worth_fixing":"yes","reason":"Checked."}]}}
ANSWER
`, { mode: 0o700 });
  const snapshots = Array.from({ length: scenario.snapshots }, (_, index) => ({
    id: `round-${index}`, repo: "example/review", head, base, partition: "held-out", source,
  }));
  const manifest = JSON.stringify({
    version: 1, kind: "calibration-ranges",
    settings: { model: "review-model", effort: "high", verifyEffort: "high", url: "http://127.0.0.1:8317/v1" },
    snapshots,
  });
  await writeFile(`${dir}/manifest.json`, manifest);
  await writeFile(`${dir}/manifest.json.sha256`, sha256(manifest));
  for (const { id } of snapshots) {
    const out = `${dir}/runs/${id}/run1`;
    await mkdir(`${out}/out`, { recursive: true });
    await writeFile(`${out}/done.json`, JSON.stringify({ status: "complete", trunkr: "revision", inputs: { prompts: {}, source: "source", codex: "codex" } }));
    await writeFile(`${out}/out/report.json`, JSON.stringify({ status: "complete", head, base, findings: [finding()] }));
  }
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/../src/gonogo-calibration-cli.ts`, "judge", dir, "--runs", "1", "--jobs", "1"], {
    cwd: home, env: { HOME: home, PATH: `${bin}:${process.env.PATH!}`, TRUNKR_CLAUDE: `${bin}/claude`, TRUNKR_MODEL_KEY: dummyKey },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()]);
  expect(code).toBe(1);
  expect(stderr).toContain("five consecutive judgements failed; probable outage");
  const progress = JSON.parse(await Bun.file(`${dir}/judging/progress.json`).text());
  expect(progress).toMatchObject({
    probableOutage: true,
    judging: { opus: scenario.opus, neon: scenario.neon },
  });
  if (!scenario.checkoutUnavailable) expect(progress.judging.opus.completed).toBeGreaterThan(3);
  expect(await Bun.file(`${dir}/report.json`).exists()).toBe(false);
});

import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { labelPrompt, labelSchema } from "../src/gonogo-bakeoff.ts";
import { caughtSession } from "../src/gonogo-calibration-gate.ts";
import { calibrationPrompt, calibrationSchema, calibrationSession } from "../src/gonogo-calibration.ts";
import type { GateSnapshot } from "../src/gonogo-corpus.ts";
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
    guardrail: { passed: true, caught: { baseline: { perRun: [0, 0], mean: 0 }, current: { perRun: [0], mean: 0 } } },
  });
});

for (const partition of ["tuning", "held-out"] as const) test(`score uses frozen local ranges and requires two baseline runs for ${partition} guardrails`, async () => {
  const home = await tempDir();
  const dir = `${home}/${partition}`;
  const out = `${dir}/runs/round/run1`;
  const base = "b".repeat(40);
  const head = "a".repeat(40);
  await mkdir(`${out}/out`, { recursive: true });
  const manifest = JSON.stringify({
    version: 1, kind: "calibration-ranges",
    settings: { model: "review-model", effort: "high", verifyEffort: "high", url: "http://127.0.0.1:8317/v1" },
    snapshots: [{ id: "round", repo: "example/review", head, base, partition, source: `${home}/source.git` }],
  });
  await writeFile(`${dir}/manifest.json`, manifest);
  await writeFile(`${dir}/manifest.json.sha256`, sha256(manifest));
  await writeFile(`${out}/done.json`, JSON.stringify({ status: "complete", trunkr: "revision", inputs: { prompts: {}, source: "source", codex: "codex" } }));
  const score = async (replayedBase: string, runs: 1 | 2 = 1, ...options: string[]) => {
    await writeFile(`${out}/out/report.json`, JSON.stringify({ status: "complete", head, base: replayedBase, findings: [] }));
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/../src/gonogo-calibration-cli.ts`, "score", dir, "--runs", String(runs), ...options], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH! }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()]);
    return { exit, stderr };
  };
  expect(await score(base)).toEqual({ exit: 0, stderr: "" });
  expect(await Bun.file(`${dir}/report.json`).json()).toMatchObject({ partitions: { [partition]: { snapshots: 1 } } });
  await writeFile(`${dir}/baseline.json`, await readFile(`${dir}/report.json`));
  expect(await score(base, 1, "--baseline", `${dir}/baseline.json`)).toEqual({
    exit: 1, stderr: "severe retention requires two scored baseline runs\n",
  });

  const second = `${dir}/runs/round/run2`;
  await mkdir(`${second}/out`, { recursive: true });
  await writeFile(`${second}/done.json`, await readFile(`${out}/done.json`));
  await writeFile(`${second}/out/report.json`, await readFile(`${out}/out/report.json`));
  expect(await score(base, 2)).toEqual({ exit: 0, stderr: "" });
  await writeFile(`${dir}/baseline.json`, await readFile(`${dir}/report.json`));
  expect(await score(base, 1, "--baseline", `${dir}/baseline.json`)).toEqual({ exit: 0, stderr: "" });
  expect(await Bun.file(`${dir}/report.json`).json()).toMatchObject({ guardrail: { caught: null, passed: null, severe: { passed: true } } });
  expect(await score("c".repeat(40))).toEqual({ exit: 1, stderr: "a replay report disagrees with its frozen range\n" });
  const mixed = JSON.parse(manifest);
  mixed.snapshots.push({ ...mixed.snapshots[0], id: "other-round", partition: partition === "tuning" ? "held-out" : "tuning" });
  const mixedBody = JSON.stringify(mixed);
  await writeFile(`${dir}/manifest.json`, mixedBody);
  await writeFile(`${dir}/manifest.json.sha256`, sha256(mixedBody));
  expect(await score(base)).toEqual({ exit: 1, stderr: "score tuning and held-out ranges in separate manifests\n" });
});

test("Fable waits for Opus, judges only Opus yes, and needs no session if Opus approves nothing", async () => {
  const home = await tempDir();
  const dir = `${home}/tuning`;
  const out = `${dir}/runs/round/run1`;
  const repo = await makeRepo();
  const head = (await repo.git("rev-parse", "HEAD")).trim();
  const snapshot = { id: "round", repo: "example/review", head, partition: "tuning" as const, base: head };
  const seed = crypto.randomUUID();
  await mkdir(`${out}/out`, { recursive: true });
  const manifest = JSON.stringify({
    version: 1, kind: "calibration-ranges",
    settings: { model: "review-model", effort: "high", verifyEffort: "high", url: "http://127.0.0.1:8317/v1" },
    snapshots: [{ ...snapshot, source: repo.dir }],
  });
  await writeFile(`${dir}/manifest.json`, manifest);
  await writeFile(`${dir}/manifest.json.sha256`, sha256(manifest));
  await writeFile(`${out}/done.json`, JSON.stringify({ status: "complete", trunkr: "revision", inputs: { prompts: {}, source: "source", codex: "codex" } }));
  const report = { status: "complete", head, base: head, findings: [
    finding({ title: "An approved synthetic finding" }), finding({ title: "A declined synthetic finding" }),
  ] };
  await writeFile(`${out}/out/report.json`, JSON.stringify(report));
  await mkdir(`${dir}/judging`, { recursive: true });
  await writeFile(`${dir}/judging/seed`, seed);
  const session = calibrationSession(snapshot.id, runFindings(snapshot.id, 1, report).findings.map((item) => ({
    ...item, tier: "fix" as const, severity: "high" as const,
  })), seed);
  const writeJudge = async (name: "opus" | "neon", approve: boolean) => {
    const judge = name === "opus"
      ? { model: "claude-opus-5-5", effort: "high", route: "Claude CLI over Anthropic Messages" }
      : { model: "gemini-4-neon", effort: "high", route: "Gemini generateContent with thinkingLevel HIGH" };
    const sessionSha256 = sha256(JSON.stringify({
      version: 1, session, snapshot, judge, schema: calibrationSchema,
      instructions: calibrationPrompt(session, { base: head, checkout: "", tools: "" }),
    }));
    const answer = { defects: session.findings.map(({ id, title }) => ({
      findings: [id], label: "real", worth_fixing: approve && title.startsWith("An approved") ? "yes" : "no", reason: "",
    })) };
    await writeFile(`${dir}/judging/${name}-round.json`, JSON.stringify({ sessionSha256, answer }));
  };
  const claude = `${home}/claude-bin/claude`;
  await mkdir(`${home}/claude-bin`, { recursive: true });
  await writeFile(claude, `#!/bin/sh
case "$*" in
  *"--model claude-fable-5-2 --effort medium"*) ;;
  *) exit 1 ;;
esac
prompt=$(cat)
case "$prompt" in
  *"A declined synthetic finding"*) exit 1 ;;
  *"An approved synthetic finding"*) ;;
  *) exit 1 ;;
esac
cat <<'ANSWER'
{"modelUsage":{"claude-fable-5-2":{}},"structured_output":{"defects":[{"findings":["F1"],"label":"real","worth_fixing":"yes","reason":"Checked."}]}}
ANSWER
`, { mode: 0o700 });
  const invoke = async (args: string[]) => {
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/../src/gonogo-calibration-cli.ts`, ...args], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH!, TRUNKR_CLAUDE: claude, TRUNKR_MODEL_KEY: dummyKey }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { exit, stdout, stderr };
  };
  const judge = () => invoke(["judge", dir, "--runs", "1", "--judge", "fable"]);
  expect(await judge()).toMatchObject({ exit: 1, stderr: "a opus judgement is missing or stale for calibration; finish judging before scoring\n" });
  expect(await Bun.file(`${dir}/judging/fable-round.json`).exists()).toBe(false);
  await writeJudge("opus", true);
  const result = await judge();
  expect(result).toMatchObject({ exit: 0 });
  expect(JSON.parse(result.stdout)).toMatchObject({ judging: { fable: { required: 1, completed: 1 } } });
  const fable = `${dir}/judging/fable-round.json`;
  const saved = await readFile(fable);
  await writeJudge("opus", false);
  await writeJudge("neon", true);
  const score = await invoke(["score", dir, "--runs", "1"]);
  expect(score).toMatchObject({ exit: 0 });
  const scored = JSON.parse(score.stdout);
  expect(scored).toMatchObject({
    snapshots: { included: 1, excluded: 0 }, judging: { fable: { required: 0, failed: 0 } },
    baselineOnlyMetrics: ["score.fable.fixTier", "score.opusFableAgreement"],
    score: { both: { fixTier: { findings: 2, worthFixing: 0 } } },
  });
  expect(Object.hasOwn(scored.score, "fable")).toBe(false);
  expect(Object.hasOwn(scored.score, "opusFableAgreement")).toBe(false);
  expect(await readFile(fable)).toEqual(saved);
});

test("calibration excludes a snapshot from every score when Neon exhausts retries and keeps the Opus side check", async () => {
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
  await writeFile(`${dir}/judging/fable-round.json`, JSON.stringify({
    sessionSha256: sha256(JSON.stringify({
      version: 1, session, snapshot, judge: { model: "claude-fable-5-2", effort: "medium", route: "Claude CLI over Anthropic Messages" },
      schema: calibrationSchema, instructions: calibrationPrompt(session, { base: snapshot.base, checkout: "", tools: "" }),
    })), answer,
  }));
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
  expect(await command("judge")).toMatchObject({ exit: 0 });
  expect(await Bun.file(opus).text()).toBe(cached);
  expect(await Bun.file(`${dir}/judging/progress.json`).json()).toMatchObject({
    snapshotsProcessed: 1,
    judging: {
      opus: { required: 1, completed: 1, completionRate: 1, savedWithoutDiagnostics: 1 },
      neon: { required: 1, completed: 0, completionRate: 0, exhausted: 1, attempts: 3, multipleSubmitTurns: 2, unexpectedReadTurns: 1 },
    },
  });
  expect(await command("score")).toEqual({ exit: 0, stderr: "" });
  expect(await Bun.file(`${dir}/report.json`).json()).toMatchObject({
    excludedSnapshots: { neon: [{ snapshot: "round", reason: "finalization-exhausted", stage: "calibration" }] },
    score: { both: { fixTier: { findings: 0 } }, opus: { fixTier: { findings: 0 } } },
    opusSideCheck: { snapshots: 1, score: { fixTier: { findings: 1, worthFixing: 1, precision: 1 } } },
  });
  const fable = `${dir}/judging/fable-round.json`;
  const saved = JSON.parse(await Bun.file(fable).text()) as { sessionSha256: string };
  await writeFile(fable, JSON.stringify({ sessionSha256: saved.sessionSha256, failureReason: "model-mismatch" }));
  expect(await command("score")).toEqual({ exit: 1, stderr: "the requested Fable model was not served; scoring is held\n" });
});

test("a deciding trial reapportions both baseline guardrails and precision after a new Fable failure", async () => {
  const home = await tempDir();
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const seed = crypto.randomUUID();
  const snapshots: GateSnapshot[] = ["kept", "dropped", "outside"].map((id) => ({
    id, repo: "example/review", pr: 1, head, at: "", cohort: id === "outside" ? "not-reviewed" : "deciding",
    inferredBecause: [], base: { sha: base, how: "", provenance: "exact" }, text: { title: null, body: null, how: "", provenance: "exact" },
    codex: id === "outside" ? null : { reviewIds: [], posted: true, hasAnyFindings: true, findings: [{
      id: `codex-${id}`, path: "src/app.ts", startLine: 1, endLine: 1, title: "The check is missing", text: "An ordinary input misses the check.",
    }] },
  }));
  const models = {
    opus: { model: "claude-opus-5-5", effort: "high", route: "Claude CLI over Anthropic Messages" },
    neon: { model: "gemini-4-neon", effort: "high", route: "Gemini generateContent with thinkingLevel HIGH" },
    fable: { model: "claude-fable-5-2", effort: "medium", route: "Claude CLI over Anthropic Messages" },
  };
  type Stage = "calibration" | "caught";
  async function prepare(dir: string, trial: boolean) {
    const runs = trial ? [1] as const : [1, 2] as const;
    await mkdir(`${dir}/judging/caught`, { recursive: true });
    await writeFile(`${dir}/judging/seed`, seed);
    await writeFile(`${dir}/judging/caught/seed`, seed);
    const manifest = JSON.stringify({
      version: 1, frozenAt: "", prompts: {}, sources: [], inferredSample: { size: 0, seed: 1, ids: [] },
      settings: { model: "review-model", effort: "high", verifyEffort: "high", url: "http://127.0.0.1:8317/v1" }, snapshots,
    });
    await writeFile(`${dir}/manifest.json`, manifest);
    await writeFile(`${dir}/manifest.json.sha256`, sha256(manifest));
    for (const original of snapshots) {
      const { id, cohort: partition, repo } = original;
      if (trial && partition !== "deciding") continue;
      const report = partition === "deciding"
        ? { head, base, status: "complete", findings: [finding()] }
        : { head, base, status: "failed", findings: [], reason: "the base already contains the head, so there is nothing to review" };
      for (const run of runs) {
        const folder = `${dir}/runs/${id}/run${run}`;
        await mkdir(`${folder}/out`, { recursive: true });
        await writeFile(`${folder}/done.json`, JSON.stringify({ status: report.status, trunkr: "revision", inputs: { prompts: {}, source: "source", codex: "codex" } }));
        await writeFile(`${folder}/out/report.json`, JSON.stringify(report));
      }
      if (partition !== "deciding") continue;
      const ofRun = (run: 1 | 2) => runFindings(id, run, report).findings.map((value) => ({ ...value, tier: "fix" as const, severity: "high" as const }));
      const own = runs.flatMap(ofRun);
      const references = trial ? [1 as const, 2 as const].flatMap(ofRun).map((value) => ({ ...value, id: `baseline:${value.id}` })) : [];
      const snapshot = { id, repo, head, partition, base };
      const save = async (stage: Stage, judge: keyof typeof models) => {
        const caught = stage === "caught";
        const session = caught ? caughtSession(original, own, seed) : calibrationSession(id, judge === "fable" ? own : [...own, ...references], seed);
        const schema = caught ? labelSchema : calibrationSchema;
        const prompt = caught ? labelPrompt : calibrationPrompt;
        const sessionSha256 = sha256(JSON.stringify({
          version: 1, session, snapshot, judge: models[judge], schema, instructions: prompt(session, { base, checkout: "", tools: "" }),
        }));
        const defect = { findings: session.findings.map((value) => value.id), label: "real", reason: "" };
        const answer = { defects: [{ ...defect, ...(caught ? { same_as_elsewhere: [] } : { worth_fixing: "yes" }) }] };
        const saved = trial && judge === "fable" && id === "dropped" ? { sessionSha256, failureReason: "invalid-answer" } : { sessionSha256, answer };
        const folder = caught ? `${dir}/judging/caught` : `${dir}/judging`;
        await writeFile(`${folder}/${judge}-${id}.json`, JSON.stringify(saved));
      };
      for (const judge of ["opus", "neon", "fable"] as const) await save("calibration", judge);
      if (!trial || id === "kept") for (const judge of ["opus", "neon"] as const) await save("caught", judge);
    }
  }
  async function score(dir: string, options: string[]) {
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/../src/gonogo-calibration-cli.ts`, "score", dir, ...options], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH! }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()]);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    return Bun.file(`${dir}/report.json`).json();
  }
  const baseline = `${home}/baseline`;
  await prepare(baseline, false);
  expect(await score(baseline, [])).toMatchObject({
    replays: { runs: 6, failed: 0, nothingToReview: 2 },
    caught: { perRun: [2, 2], realCodex: 2 },
  });
  const trial = `${home}/trial`;
  await prepare(trial, true);
  expect(await score(trial, ["--cohort", "deciding", "--runs", "1", "--baseline", `${baseline}/report.json`])).toMatchObject({
    snapshots: { included: 1, excluded: 1 },
    excludedSnapshots: { fable: [{ snapshot: "dropped", stage: "calibration", reason: "invalid-answer" }] },
    opusSideCheck: { snapshots: 2, score: { fixTier: { findings: 2 } } },
    guardrail: {
      passed: true, severe: { protected: 1, missing: 0 },
      baselineFixTier: { findings: 2, worthFixing: 2, precision: 1 },
      caught: { passed: true, baseline: { perRun: [1, 1], mean: 1 }, current: { perRun: [1], mean: 1 } },
    },
  });
});

test("advance skips deciding on a tuning tie and continues only on a gain over the shared snapshots", async () => {
  const home = await tempDir();
  const current = `${home}/current`;
  const best = `${home}/best`;
  await mkdir(current, { recursive: true });
  await mkdir(best, { recursive: true });
  const row = (id: string, included: boolean, findings: number, worthFixing: number) => ({
    range: { id, repo: "example/review", head: "a".repeat(40), base: "b".repeat(40), partition: "tuning" },
    included, fixTier: { findings, worthFixing },
  });
  const report = (rows: ReturnType<typeof row>[]) => JSON.stringify({ reference: { version: 2, rows } });
  await writeFile(`${best}/report.json`, report([row("shared", true, 2, 1), row("old-excluded", false, 0, 0), row("new-excluded", true, 1, 0)]));
  const advance = async (bestFile = `${best}/report.json`) => {
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/../src/gonogo-calibration-cli.ts`, "advance", current, "--best", bestFile], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH! }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { exit, stdout, stderr };
  };
  const tryAdvance = async (worthFixing: number) => {
    await writeFile(`${current}/report.json`, report([
      row("shared", true, 2, worthFixing), row("old-excluded", true, 1, 1), row("new-excluded", false, 0, 0),
    ]));
    const { exit, stdout, stderr } = await advance();
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    return JSON.parse(stdout);
  };
  expect(await tryAdvance(1)).toMatchObject({ comparedSnapshots: 1, next: "stop", before: { precision: 0.5 }, after: { precision: 0.5 } });
  expect(await tryAdvance(2)).toMatchObject({ comparedSnapshots: 1, next: "deciding", before: { precision: 0.5 }, after: { precision: 1 } });
  expect(await advance(`${current}/report.json`)).toMatchObject({ exit: 1, stderr: "use a separate best kept tuning report\n" });
  await writeFile(`${current}/report.json`, report([
    row("shared", false, 0, 0), row("old-excluded", true, 1, 1), row("new-excluded", false, 0, 0),
  ]));
  expect(await advance()).toMatchObject({ exit: 1, stderr: "no shared eligible tuning snapshots; the attempt cannot be compared\n" });
  await writeFile(`${current}/report.json`, report([row("different", true, 1, 1), row("old-excluded", true, 1, 1), row("new-excluded", true, 1, 1)]));
  expect(await advance()).toMatchObject({ exit: 1, stderr: "the tuning reports describe different frozen snapshot ranges\n" });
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
case "$*" in
  *"claude-fable-5-2"*) model=claude-fable-5-2 ;;
  *) model=claude-opus-5-5 ;;
esac
cat <<ANSWER
{"modelUsage":{"$model":{}},"structured_output":{"defects":[{"findings":["F1"],"label":"real","worth_fixing":"yes","reason":"Checked."}]}}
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

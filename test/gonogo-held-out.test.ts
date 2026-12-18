import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { labelPrompt, labelSchema } from "../src/gonogo-bakeoff.ts";
import { caughtSession } from "../src/gonogo-calibration-gate.ts";
import type { GateSnapshot } from "../src/gonogo-corpus.ts";
import { sha256 } from "../src/selector-gate.ts";
import { dummyKey, finding, makeRepo, run, savedReview, subprocessTimeout, tempDir, testEnv } from "./support.ts";

const settings = { model: "review-model", effort: "high", verifyEffort: "high", url: "http://127.0.0.1:1/v1" };
async function freeze(dir: string, manifest: object) {
  const body = JSON.stringify({ version: 1, settings, ...manifest });
  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/manifest.json`, body);
  await writeFile(`${dir}/manifest.json.sha256`, sha256(body));
}

// A current two-run screen baseline with a real Codex finding, missed in both replays.
async function deciding(dir: string, head: string, base: string, repo: string, prompts: Record<string, string>) {
  const snapshot: GateSnapshot = {
    id: "prior", repo, pr: 1, head, at: "", cohort: "deciding", inferredBecause: [],
    base: { sha: base, provenance: "exact", how: "" }, text: { title: null, body: null, how: "", provenance: "exact" },
    codex: { reviewIds: [], posted: true, hasAnyFindings: true, findings: [{
      id: "codex", path: "src/app.ts", title: "Overflow", startLine: 1, endLine: 1, text: "The counter wraps.",
    }] },
  };
  await freeze(dir, { frozenAt: "", prompts, sources: [], snapshots: [snapshot] });
  for (const run of [1, 2]) {
    const path = `${dir}/runs/prior/run${run}`;
    await mkdir(`${path}/out`, { recursive: true });
    await writeFile(`${path}/done.json`, JSON.stringify({ status: "complete", trunkr: "revision", inputs: { prompts, source: "src", codex: "test" } }));
    await writeFile(`${path}/out/report.json`, JSON.stringify({ status: "complete", head, base, findings: [] }));
  }
  const seed = crypto.randomUUID();
  await mkdir(`${dir}/judging/caught`, { recursive: true });
  await writeFile(`${dir}/judging/caught/seed`, seed);
  const session = caughtSession(snapshot, [], seed);
  for (const [name, model, route] of [
    ["opus", "claude-opus-5-5", "Claude CLI over Anthropic Messages"],
    ["neon", "gemini-4-neon", "Gemini generateContent with thinkingLevel HIGH"],
  ]) {
    const sessionSha256 = sha256(JSON.stringify({
      version: 1, session, snapshot: { id: "prior", repo, head, partition: "deciding", base },
      judge: { model, effort: "high", route }, schema: labelSchema, instructions: labelPrompt(session, { base, checkout: "", tools: "" }),
    }));
    const answer = { defects: [{ findings: ["F1"], label: "real", reason: "", same_as_elsewhere: [] }] };
    await writeFile(`${dir}/judging/caught/${name}-prior.json`, JSON.stringify({ sessionSha256, answer }));
  }
}

test("only an explicit final screen replays and scores held-out ranges, with no Fable calls", async () => {
  const home = await tempDir();
  const dir = `${home}/final`;
  const prior = `${home}/baseline`;
  const baseline = `${prior}/report-screen.json`;
  const source = await makeRepo();
  const base = (await source.git("rev-parse", "HEAD")).trim();
  const first = "sample/one", second = "sample/two";
  const snapshots = [];
  for (const id of ["first", "second", "excluded", "failed"]) {
    await source.write("src/app.ts", id);
    await source.git("commit", "-qam", id);
    const head = (await source.git("rev-parse", "HEAD")).trim();
    snapshots.push({ id, head, base, repo: id === "second" ? second : first, partition: "held-out", source: id === "failed" ? `${home}/absent.git` : source.dir });
  }
  const manifest = { kind: "calibration-ranges", snapshots };
  await freeze(dir, manifest);
  const saved = await savedReview([finding(), finding({ title: "Different risk", category: "data" })]);
  const cli = (...args: string[]) => run([process.execPath, "--preload", `${import.meta.dir}/fixtures/held-out-judges.js`,
    `${import.meta.dir}/../src/gonogo-calibration-cli.ts`, ...args], {
    cwd: home, allowFailure: true, env: {
      ...testEnv, HOME: home, SAVED: saved, TRUNKR_ENGINE: "codex", TRUNKR_CODEX: "/usr/bin/true", TRUNKR_MODEL_KEY: dummyKey,
    },
  });
  const final = "--final-held-out";
  for (const mode of ["replay", "judge", "score"]) {
    expect(await cli(mode, dir)).toMatchObject({ code: 1, stderr: "held-out ranges stay sealed during initial calibration\n" });
  }
  await freeze(dir, { ...manifest, prompts: { "pi-system.md": sha256("different") } });
  expect((await cli("replay", dir, final)).stderr).toContain("prompts");
  await freeze(dir, { ...manifest, settings: { ...settings, model: "claude-fable-5-2" } });
  expect((await cli("replay", dir, final)).stderr).toContain("Fable");
  await freeze(dir, manifest);
  const replay = await cli("replay", dir, final, "--jobs", "2");
  expect(replay.code).toBe(0);
  expect(JSON.parse(replay.stdout).replaysRun).toBe(4);
  expect(JSON.parse((await cli("replay", dir, final)).stdout).replaysRun).toBe(0);
  const done = JSON.parse(await Bun.file(`${dir}/runs/first/run1/done.json`).text());
  expect(done.inputs.prompts["pi-system.md"].length).toBe(64);
  await freeze(dir, { ...manifest, snapshots: [...snapshots].reverse() });
  expect((await cli("replay", dir, final)).stderr).toContain("resume");
  expect((await cli("judge", dir, final)).stderr).toContain("frozen manifest");
  await freeze(dir, manifest);
  expect(await cli("judge", dir, final, "--protocol", "screen")).toMatchObject({ code: 0 });
  for (const extra of [["--protocol", "confirm"], ["--judge", "fable"], ["--stage", "caught"], ["--runs", "2"], [final]]) {
    expect((await cli("judge", dir, final, ...extra)).code).toBe(1);
  }
  expect((await Bun.file(`${home}/calls`).text()).trim().split("\n").sort()).toEqual(["neon", "neon", "neon", "opus", "opus", "opus"]);
  await deciding(prior, snapshots[0]!.head, base, first, done.inputs.prompts);
  expect((await cli("score", prior, "--cohort", "deciding")).code).toBe(0);
  const original = await readFile(baseline);
  const flags = ["--deciding-baseline", baseline, final];
  expect((await cli("score", dir, ...flags, "--protocol", "confirm")).code).toBe(1);
  expect((await cli("score", dir, ...flags)).code).toBe(0);
  const report = JSON.parse(await Bun.file(`${dir}/report-passmark.json`).text());
  expect(report.total).toMatchObject({
    snapshots: { replayed: 4, failed: 1, excluded: 1 }, findingsJudged: 4,
    opus: { wrong: 1, unsure: 0, judged: 4, wrongRate: 0.25, passed: false },
    neon: { wrong: 1, unsure: 1, judged: 4, wrongRate: 0.25, passed: false },
    both: { wrong: 2, unsure: 1, judged: 4, wrongRate: 0.5 },
    sideFigure: { opusWorthFixing: { findings: 4, worthFixing: 3, precision: 0.75 } },
    realFindingsAgainstCodex: { status: "not measurable on held-out", caught: { perRun: [0, 0], realCodex: 1 } },
  });
  expect(report.repositories[first]).toMatchObject({
    snapshots: { replayed: 3, failed: 1, excluded: 1 }, findingsJudged: 2,
    opus: { wrongRate: 0.5 }, neon: { wrongRate: 0.5 }, both: { wrongRate: 1 },
    realFindingsAgainstCodex: { caught: { realCodex: 1 } },
  });
  expect(report.repositories[second]).toMatchObject({
    snapshots: { replayed: 1, failed: 0, excluded: 0 }, findingsJudged: 2,
    opus: { wrongRate: 0, passed: true }, neon: { wrongRate: 0, unsure: 1, passed: true }, both: { wrongRate: 0 },
    realFindingsAgainstCodex: { caught: null },
  });
  expect(await Bun.file(`${dir}/report-screen.json`).json()).toMatchObject({ scoring: { attempt: report.attempt }, judging: { fable: { required: 0 } } });
  expect((await cli("advance", dir, "--best", `${dir}/report-screen.json`)).stderr).toContain("tuning");
  expect(await readFile(baseline)).toEqual(original);
  expect(await Bun.file(`${prior}/report-passmark.json`).exists()).toBe(false);
  await writeFile(`${prior}/current-screen.json`, "{}");
  expect((await cli("score", dir, ...flags)).stderr).toContain("stale");
  await freeze(dir, { ...manifest, snapshots: snapshots.map(row => ({ ...row, partition: "tuning" })) });
  for (const input of [dir, prior]) {
    for (const mode of ["replay", "judge", "score"]) {
      expect((await cli(mode, input, ...mode === "score" ? flags : [final])).stderr).toContain("requires a held-out range manifest");
    }
  }
}, subprocessTimeout);

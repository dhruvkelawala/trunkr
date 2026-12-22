import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { calibrationPrompt, calibrationSchema, calibrationSession } from "../src/gonogo-calibration.ts";
import { runFindings } from "../src/gonogo-runs.ts";
import { sha256 } from "../src/selector-gate.ts";
import { dummyKey, finding, run, subprocessTimeout, tempDir } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

const models = {
  opus: { model: "claude-opus-5-5", effort: "high", route: "Claude CLI over Anthropic Messages" },
  neon: { model: "gemini-4-neon", effort: "high", route: "Gemini generateContent with thinkingLevel HIGH" },
  fable: { model: "claude-fable-5-2", effort: "medium", route: "Claude CLI over Anthropic Messages" },
};
const seed = "11111111-1111-1111-1111-111111111111";
const head = "a".repeat(40);
const base = "b".repeat(40);
const cli = (home: string, ...args: string[]) => run([process.execPath, `${import.meta.dir}/../src/gonogo-calibration-cli.ts`, ...args], {
  cwd: home, allowFailure: true,
  env: { HOME: home, PATH: process.env.PATH!, TRUNKR_CLAUDE: `${home}/absent`, TRUNKR_MODEL_KEY: dummyKey },
});

// Each row has two fixes per repetition. A null count means Neon failed.
// A deliberately absent local source makes uncached Fable sessions fail offline.
async function tuning(dir: string, approvals: Record<string, number | null>, repetitions: 1 | 2 = 1, prompts: Record<string, string> = {}) {
  const snapshots = Object.keys(approvals).map((id) => ({
    id, repo: "example/review", head, partition: "tuning", base, source: `${dir}/absent.git`,
  }));
  await mkdir(`${dir}/judging`, { recursive: true });
  await writeFile(`${dir}/judging/seed`, seed);
  const manifest = JSON.stringify({
    kind: "calibration-ranges", version: 1, snapshots,
    settings: { model: "test", effort: "high", verifyEffort: "high", url: "unused" },
  });
  await writeFile(`${dir}/manifest.json`, manifest);
  await writeFile(`${dir}/manifest.json.sha256`, sha256(manifest));
  for (const { id, repo, partition } of snapshots) {
    const report = { status: "complete", head, base, findings: ["First", "Second"].map((title) => finding({ title, severity: "medium" })) };
    const runs = repetitions === 1 ? [1] as const : [1, 2] as const;
    for (const n of runs) {
      const path = `${dir}/runs/${id}/run${n}`;
      await mkdir(`${path}/out`, { recursive: true });
      await writeFile(`${path}/done.json`, JSON.stringify({ status: "complete", trunkr: "revision", inputs: { prompts, source: "src", codex: "test" } }));
      await writeFile(`${path}/out/report.json`, JSON.stringify(report));
    }
    const findings = runs.flatMap((n) => runFindings(id, n, report).findings.map((value) => ({
      ...value, tier: "fix" as const, severity: "medium" as const,
    })));
    const session = calibrationSession(id, findings, seed);
    for (const judge of ["opus", "neon", "fable"] as const) {
      const sessionSha256 = sha256(JSON.stringify({
        version: 1, session, snapshot: { id, repo, head, partition, base }, judge: models[judge], schema: calibrationSchema,
        instructions: calibrationPrompt(session, { base, checkout: "", tools: "" }),
      }));
      const answer = { defects: session.findings.map(({ id: shown }, index) => ({
        findings: [shown], label: "real", worth_fixing: index < (approvals[id] ?? 0) * repetitions ? "yes" : "no", reason: "",
      })) };
      const saved = judge === "neon" && approvals[id] === null ? { sessionSha256, failureReason: "invalid-answer" } : { sessionSha256, answer };
      await writeFile(`${dir}/judging/${judge}-${id}.json`, JSON.stringify(saved));
    }
  }
}

for (const count of [1, 5]) test(`confirmation holds when all ${count} required Fable sessions fail, including on resume`, async () => {
  const home = await tempDir();
  const dir = `${home}/current`;
  const approvals = Object.fromEntries(Array.from({ length: count }, (_, i) => [`s${i}`, 2]));
  // With one failure there is also an included Opus-no row, but no Fable evidence.
  await tuning(dir, count === 1 ? { ...approvals, other: 0 } : approvals);
  for (const id in approvals) await rm(`${dir}/judging/fable-${id}.json`, { force: true });
  const args = [dir, "--runs", "1", "--protocol", "confirm"];
  const judge = () => cli(home, "judge", ...args, "--jobs", "1");
  const first = await judge();
  if (count === 5) {
    // An outage must survive a new process even if valid answers later
    // arrive for every session, and progress is replaced.
    for (const file of await readdir(`${dir}/judging`)) {
      if (file.startsWith("session-") || file.startsWith("progress-")) await rm(`${dir}/judging/${file}`, { force: true });
    }
    await tuning(dir, approvals);
  }
  const resumed = await judge();
  const score = await cli(home, "score", ...args);
  expect([first.code, resumed.code, score.code]).toEqual([1, 1, 1]);
  if (count === 5) {
    for (const result of [first, resumed, score]) expect(result.stderr).toContain("probable outage");
  }
  expect(score.stdout).toBe("");
  expect(await Bun.file(`${dir}/report-confirm.json`).exists()).toBe(false);
  expect((await cli(home, "score", dir, "--runs", "1")).code).toBe(0);
});

test("calibration keeps the old Pi default separate from a frozen reviewer system prompt", async () => {
  const home = await tempDir();
  const baseline = `${home}/baseline`;
  const trial = `${home}/trial`;
  await tuning(baseline, { shared: 1 }, 2);
  const prompts = { "pi-system.md": sha256("reviewer") };
  await tuning(trial, { shared: 2 }, 1, prompts);
  expect((await cli(home, "score", baseline)).code).toBe(0);
  const best = `${baseline}/report-screen.json`;
  const comparison = await cli(home, "score", trial, "--runs", "1", "--baseline", best);
  expect(comparison.stderr).toContain("system prompt");
  expect((await cli(home, "score", trial, "--runs", "1")).code).toBe(0);
  expect((await cli(home, "advance", trial, "--best", best)).stderr).toContain("system prompt");
  await tuning(baseline, { shared: 1 }, 2, { ...prompts, "review.md": sha256("baseline method") });
  expect((await cli(home, "score", baseline)).code).toBe(0);
  expect((await cli(home, "score", trial, "--runs", "1", "--baseline", best)).code).toBe(0);
  expect((await cli(home, "advance", trial, "--best", best)).code).toBe(0);
});

test("advance checks the live replay, exact answers, successful rescore and baseline dependencies", async () => {
  const home = await tempDir();
  const best = `${home}/best`;
  const current = `${home}/current`;
  const baseline = `${home}/baseline`;
  await tuning(best, { shared: 1 });
  await tuning(current, { shared: 2 });
  await tuning(baseline, { shared: 2 }, 2);
  const score = () => cli(home, "score", current, "--runs", "1", "--baseline", `${baseline}/report-screen.json`);
  const advance = () => cli(home, "advance", current, "--best", `${best}/report-screen.json`);
  expect((await cli(home, "score", best, "--runs", "1")).code).toBe(0);
  expect((await cli(home, "score", baseline)).code).toBe(0);
  expect((await score()).code).toBe(0);
  expect(JSON.parse((await advance()).stdout).next).toBe("deciding");
  const unrelated = `${current}/judging/fable-shared.json`;
  await writeFile(unrelated, "not a screen input");
  expect((await advance()).code).toBe(0);
  const path = `${current}/runs/shared/run1/out/report.json`;
  const original = await readFile(path);
  const replay = JSON.parse(original.toString());
  replay.findings[0].title = "Changed";
  await writeFile(path, JSON.stringify(replay));
  const before = await advance();
  expect((await score()).code).toBe(1);
  const after = await advance();
  await writeFile(path, original);
  const restored = await advance();
  expect([before.code, after.code, restored.code]).toEqual([1, 1, 1]);
  expect((await score()).code).toBe(0);
  expect((await advance()).code).toBe(0);
  for (const file of [`${best}/judging/opus-shared.json`, `${baseline}/judging/neon-shared.json`, `${current}/judging/opus-shared.json`]) {
    const saved = await Bun.file(file).text();
    const changed = JSON.parse(saved);
    changed.answer.defects[0].worth_fixing = "later";
    await writeFile(file, JSON.stringify(changed));
    expect((await advance()).code).toBe(1);
    await rm(file, { force: true });
    expect((await advance()).code).toBe(1);
    await writeFile(file, saved);
  }
  expect((await advance()).code).toBe(0);
  // A successful new baseline invalidates derived results even when
  // the candidate sessions themselves are unchanged.
  await tuning(baseline, { shared: 1 }, 2);
  expect((await cli(home, "score", baseline)).code).toBe(0);
  expect((await advance()).code).toBe(1);
  expect((await score()).code).toBe(0);
  replay.findings[0].title = "First";
  replay.findings[0].tier = "note";
  await writeFile(path, JSON.stringify(replay));
  expect((await advance()).code).toBe(1);
});

test("a stale or unsuccessfully rescored confirmation baseline cannot authorize comparison", async () => {
  const home = await tempDir();
  const baseline = `${home}/baseline`;
  const trial = `${home}/trial`;
  await tuning(baseline, { shared: 2 }, 2);
  await tuning(trial, { shared: 2 });
  const score = () => cli(home, "score", baseline, "--protocol", "confirm");
  const compare = () => cli(home, "score", trial, "--runs", "1", "--protocol", "confirm", "--baseline", `${baseline}/report-confirm.json`);
  expect((await score()).code).toBe(0);
  expect((await compare()).code).toBe(0);
  const file = `${baseline}/judging/fable-shared.json`;
  const saved = await readFile(file);
  await rm(file, { force: true });
  const stale = await compare();
  expect((await score()).code).toBe(1);
  await writeFile(file, saved);
  const failed = await compare();
  expect([stale.code, failed.code]).toEqual([1, 1]);
  expect((await score()).code).toBe(0);
  expect((await compare()).code).toBe(0);
});

test("advance compares only shared eligible snapshots using two current screening reports", async () => {
  const home = await tempDir();
  const best = `${home}/best`;
  const current = `${home}/current`;
  const file = `${current}/report-screen.json`;
  const advance = (path = `${best}/report-screen.json`) => cli(home, "advance", current, "--best", path);
  const score = async (dir: string, rows: Record<string, number | null>) => {
    await tuning(dir, rows);
    expect((await cli(home, "score", dir, "--runs", "1")).code).toBe(0);
  };
  await score(best, { shared: 1, old: null, recent: 0 });
  await mkdir(current, { recursive: true });
  for (const protocol of [undefined, "confirm"]) {
    await writeFile(file, JSON.stringify({ protocol }));
    expect((await advance()).stderr).toContain("protocol");
  }
  await score(current, { shared: 1, old: 2, recent: null });
  expect(JSON.parse((await advance()).stdout)).toMatchObject({ comparedSnapshots: 1, next: "stop", before: { precision: 0.5 }, after: { precision: 0.5 } });
  await score(current, { shared: 2, old: 2, recent: null });
  expect(JSON.parse((await advance()).stdout)).toMatchObject({ comparedSnapshots: 1, next: "deciding", after: { precision: 1 } });
  expect((await advance(file)).stderr).toContain("separate best");
  await score(current, { shared: null, old: 2, recent: null });
  expect((await advance()).stderr).toContain("no shared eligible");
  await score(current, { different: 1, old: 2, recent: null });
  expect((await advance()).stderr).toContain("different frozen snapshot ranges");
});

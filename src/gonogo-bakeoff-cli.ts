// The Pi-vs-Codex bake-off's command line (#23). Each arm's replays are made by `gonogo-cli.ts run`
// into <dir>/arm-a, arm-b and arm-c, each holding a copy of the frozen go/no-go manifest. Judging
// and its answers stay in <dir>/judging and the report in <dir>/report.json: private data, outside
// every git work tree. Only counts are printed.
//
//   bun src/gonogo-bakeoff-cli.ts judge <dir> [--judge opus|astra]... [--jobs <n>]
//   bun src/gonogo-bakeoff-cli.ts score <dir>
//
// `judge` reads the model key from TRUNKR_MODEL_KEY and reaches the judges only through the
// manifest's local endpoint. Re-running resumes: a session with a saved answer isn't asked again.
import { lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import {
  agreement,
  armAnswers,
  judgement,
  labelPrompt,
  labelSchema,
  labelSessions,
  passCosts,
  pooled,
  readLabels,
  readRubric,
  rubricByArm,
  rubricPrompt,
  rubricSchema,
  rubricSessions,
  tagArm,
  type ArmRuns,
  type JudgedGroup,
  type Judgement,
  type Rated,
  type RunCost,
} from "./gonogo-bakeoff.ts";
import { parseManifest, toReplay, type GateSnapshot, type Manifest } from "./gonogo-corpus.ts";
import { claudeJudge, codexJudge, type Judge, type JudgeUsage } from "./gonogo-judges.ts";
import { runFindings, sameInputs, type RunInputs } from "./gonogo-runs.ts";
import { score } from "./gonogo-score.ts";
import { git } from "./git.ts";
import { sha256 } from "./selector-gate.ts";

const arms = [
  { arm: "A", dir: "arm-a", name: "Pi engine, Codex (gpt-6.2-sol) review, Opus 5.5 verify" },
  { arm: "B", dir: "arm-b", name: "Pi engine, Codex (gpt-6.2-sol) for both passes" },
  { arm: "C", dir: "arm-c", name: "native Codex engine" },
] as const;

// Dhruv's judges for the bake-off (#23, 2026-12-03): Lakitu's final pair.
const judgeSpecs = {
  opus: { host: "claude", model: "claude-opus-5-5", effort: "high" },
  astra: { host: "codex", model: "gpt-6.2-astra", effort: "high" },
} as const;
type JudgeName = keyof typeof judgeSpecs;

const exists = (path: string) => lstat(path).then(() => true, () => false);
const text = async (path: string) => new TextDecoder().decode(await readFile(path));
const json = async <T>(path: string): Promise<T> => JSON.parse(await text(path)) as T;
const save = (path: string, value: unknown) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const cohorts = ["deciding", "inferred", "not-reviewed"] as const;

/** The arms' shared frozen manifest; refused when an arm's copy changed or differs from another's. */
async function manifestOf(dir: string): Promise<{ manifest: Manifest; sha: string }> {
  const shas = new Set<string>();
  let manifestText = "";
  for (const { dir: arm } of arms) {
    manifestText = await text(`${dir}/${arm}/manifest.json`);
    const frozen = (await text(`${dir}/${arm}/manifest.json.sha256`)).split(/\s/)[0];
    if (sha256(manifestText) !== frozen) throw new Error(`${arm}/manifest.json doesn't match its sha256`);
    shas.add(frozen as string);
  }
  if (shas.size !== 1) throw new Error("the arms' manifests differ");
  return { manifest: parseManifest(manifestText), sha: [...shas][0] as string };
}

type Run = { snapshot: GateSnapshot; run: 1 | 2; done: { status: string; seconds: number; trunkr?: string; inputs?: RunInputs }; report: Record<string, unknown> | null };

async function runsOf(dir: string, arm: string, replayed: GateSnapshot[]): Promise<Run[]> {
  const runs: Run[] = [];
  for (const snapshot of replayed) {
    for (const run of [1, 2] as const) {
      const out = `${dir}/${arm}/runs/${snapshot.id}/run${run}`;
      if (!(await exists(`${out}/done.json`))) throw new Error(`${arm} hasn't made run ${run} of a ${snapshot.cohort} snapshot; finish its replays first`);
      const report = (await exists(`${out}/out/report.json`)) ? await json<Record<string, unknown>>(`${out}/out/report.json`) : null;
      runs.push({ snapshot, run, done: await json(`${out}/done.json`), report });
    }
  }
  return runs;
}

function armRuns(arm: string, runs: Run[]): ArmRuns {
  const out: ArmRuns = { arm, trunkr: [], failed: [] };
  for (const { snapshot, run, report } of runs) {
    const result = runFindings(snapshot.id, run, report as never);
    if (result.failed) out.failed.push({ snapshot: snapshot.id, run });
    out.trunkr.push(...tagArm(arm, result.findings));
  }
  return out;
}

async function load(dir: string) {
  const { manifest, sha } = await manifestOf(dir);
  const replayed = toReplay(manifest, [...cohorts]);
  const loaded = [];
  for (const spec of arms) {
    const runs = await runsOf(dir, spec.dir, replayed);
    loaded.push({ ...spec, runs, armRuns: armRuns(spec.arm, runs) });
  }
  return { manifest, sha, replayed, arms: loaded };
}

/** The reviewed base of each snapshot, from the arms' complete reports, and how many snapshots' reports disagreed on it. */
function basesOf(loaded: Awaited<ReturnType<typeof load>>) {
  const bases = new Map<string, string | null>();
  let disagreed = 0;
  for (const snapshot of loaded.replayed) {
    const seen = new Set(loaded.arms.flatMap(({ runs }) => runs.filter((run) => run.snapshot.id === snapshot.id && run.report?.status === "complete").map((run) => run.report?.base as string)));
    if (seen.size > 1) disagreed += 1;
    bases.set(snapshot.id, [...seen][0] ?? snapshot.base.sha);
  }
  return { bases, disagreed };
}

const storeOf = (dir: string, repo: string) => `${dir}/judging/stores/${repo.replace("/", "__")}.git`;

/** Each repo's bare store of fetched commits, made before any worker runs so none race to make it. */
async function makeStores(dir: string, repos: string[]): Promise<void> {
  for (const repo of new Set(repos)) {
    const store = storeOf(dir, repo);
    if (await exists(store)) continue;
    await mkdir(`${dir}/judging/stores`, { recursive: true });
    await git(["init", "-q", "--bare", store], { cwd: dir });
    await git(["config", "uploadpack.allowAnySHA1InWant", "true"], { cwd: dir, env: { GIT_DIR: store } });
  }
}

/** A checkout of the snapshot's head with its base, in the judging folder, with no remote and its own objects. */
async function checkoutFor(dir: string, snapshot: GateSnapshot, base: string | null): Promise<string> {
  const store = storeOf(dir, snapshot.repo);
  const shas = [snapshot.head, ...(base ? [base] : [])];
  const auth = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
  for (const sha of shas) {
    const have = await git(["cat-file", "-e", `${sha}^{commit}`], { cwd: dir, env: { GIT_DIR: store } }).then(() => true, () => false);
    if (!have) await git([...auth, "fetch", "-q", "--no-tags", `https://github.com/${snapshot.repo}.git`, sha], { cwd: dir, env: { GIT_DIR: store } });
  }
  const checkout = `${dir}/judging/checkouts/${snapshot.id}`;
  await rm(checkout, { recursive: true, force: true });
  await mkdir(checkout, { recursive: true });
  await git(["init", "-q", checkout], { cwd: dir });
  await git(["fetch", "-q", "--no-tags", store, ...shas], { cwd: checkout });
  await git(["-c", "advice.detachedHead=false", "checkout", "-q", "--detach", snapshot.head], { cwd: checkout });
  return checkout;
}

const judgeFor = (name: JudgeName, url: string, key: string, workRoot: string): Judge => {
  const spec = judgeSpecs[name];
  const common = { baseUrl: url, key, model: spec.model, effort: spec.effort, workRoot };
  const home = process.env.HOME as string;
  if (spec.host === "claude") return claudeJudge({ ...common, claude: process.env.TRUNKR_CLAUDE || Bun.which("claude") || "claude", bwrap: process.env.TRUNKR_BWRAP || Bun.which("bwrap") || "bwrap" });
  return codexJudge({ ...common, codex: process.env.TRUNKR_CODEX || `${home}/.cache/trunkr/tools/codex/bin/codex`, hostEnv: process.env });
};

type Saved<T> = { model: string; effort: string; sessionSha256: string; ms: number; usage: JudgeUsage | null; attempts: number; answer: unknown; read: T };

/** How long one judge session may take before it is stopped and tried again. */
const sessionLimitMs = 45 * 60_000;

/**
 * Asks until the answer reads, up to three times, and saves it; false when none read. A saved
 * answer to the same session is kept, and then `place` (which makes the checkout and prompt) never runs.
 */
async function ask<T>(
  judge: Judge,
  path: string,
  session: object,
  place: () => Promise<{ prompt: string; checkout: string }>,
  schema: object,
  read: (answer: unknown) => T,
): Promise<boolean> {
  const sessionSha256 = sha256(JSON.stringify(session));
  if (await exists(path)) {
    const saved = await json<Saved<T>>(path);
    if (saved.sessionSha256 === sessionSha256) return true;
  }
  const { prompt, checkout } = await place();
  let last = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const limit = new AbortController();
      const timer = setTimeout(() => limit.abort(), sessionLimitMs);
      const { answer, ms, usage } = await judge.ask({ prompt, schema, checkout }, limit.signal).finally(() => clearTimeout(timer));
      const saved: Saved<T> = { model: judge.model, effort: judge.effort, sessionSha256, ms, usage, attempts: attempt, answer, read: read(answer) };
      await save(path, saved);
      await rm(`${path}.failed`, { force: true });
      return true;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
  }
  await writeFile(`${path}.failed`, `${last}\n`);
  return false;
}

async function judgeAll(dir: string, names: JudgeName[], jobs: number): Promise<void> {
  const key = process.env.TRUNKR_MODEL_KEY;
  if (!key) throw new Error("TRUNKR_MODEL_KEY is not set");
  const loaded = await load(dir);
  const url = loaded.manifest.settings.url;
  const host = new URL(url).hostname;
  if (host !== "127.0.0.1" && host !== "localhost") throw new Error("the judges must be reached through a local endpoint");
  const seedPath = `${dir}/judging/seed`;
  await mkdir(`${dir}/judging/work`, { recursive: true });
  if (!(await exists(seedPath))) await writeFile(seedPath, `${crypto.randomUUID()}\n`);
  const seed = (await text(seedPath)).trim();
  const ids = loaded.replayed.map(({ id }) => id);
  const armList = loaded.arms.map(({ armRuns: runs }) => runs);
  const labels = new Map(labelSessions({ snapshots: loaded.manifest.snapshots, replayed: ids, arms: armList, seed }).map((session) => [session.snapshot, session]));
  const rubrics = new Map(rubricSessions({ snapshots: loaded.manifest.snapshots, replayed: ids, arms: armList, seed }).map((session) => [session.snapshot, session]));
  const { bases } = basesOf(loaded);
  for (const name of names) for (const step of ["label", "rubric"]) await mkdir(`${dir}/judging/${name}/${step}`, { recursive: true });
  await makeStores(dir, loaded.replayed.map(({ repo }) => repo));
  const judges = names.map((name) => ({ name, judge: judgeFor(name, url, key, `${dir}/judging/work`) }));

  const tally = { snapshots: 0, sessions: 0, failed: 0, snapshotsFailed: 0 };
  let next = 0;
  const worker = async () => {
    while (next < loaded.replayed.length) {
      const snapshot = loaded.replayed[next++] as GateSnapshot;
      const label = labels.get(snapshot.id) as ReturnType<typeof labelSessions>[number];
      const rubric = rubrics.get(snapshot.id) as ReturnType<typeof rubricSessions>[number];
      const base = bases.get(snapshot.id) ?? null;
      // Made once, when the first session without a saved answer needs it, and shared by both judges.
      let checkout: Promise<string> | null = null;
      const made = () => (checkout ??= checkoutFor(dir, snapshot, base));
      try {
        await Promise.all(
          judges.map(async ({ name, judge }) => {
            const where = async () => ({ checkout: await made(), base, tools: judge.tools(await made()) });
            const asked = async (step: string, session: object, prompt: (workplace: Awaited<ReturnType<typeof where>>) => string, schema: object, read: (answer: unknown) => unknown) => {
              const place = async () => {
                const workplace = await where();
                return { prompt: prompt(workplace), checkout: workplace.checkout };
              };
              const ok = await ask(judge, `${dir}/judging/${name}/${step}/${snapshot.id}.json`, session, place, schema, read);
              tally.sessions += 1;
              if (!ok) tally.failed += 1;
            };
            if (label.findings.length) await asked("label", label, (workplace) => labelPrompt(label, workplace), labelSchema, (answer) => readLabels(label, answer));
            // With every run failed there is no review to rate; every arm scores 0 there.
            if (rubric.reviews.length) {
              const prompt = (workplace: Awaited<ReturnType<typeof where>>) => rubricPrompt(rubric, { ...workplace, title: snapshot.text.title, body: snapshot.text.body });
              await asked("rubric", rubric, prompt, rubricSchema(rubric), (answer) => readRubric(rubric, answer));
            }
          }),
        );
      } catch (error) {
        tally.snapshotsFailed += 1;
        await writeFile(`${dir}/judging/${snapshot.id}.failed`, `${error instanceof Error ? error.message : String(error)}\n`);
      } finally {
        if (checkout) await rm(await (checkout as Promise<string>).catch(() => `${dir}/judging/checkouts/${snapshot.id}`), { recursive: true, force: true });
      }
      tally.snapshots += 1;
      process.stderr.write(`\r${tally.snapshots}/${loaded.replayed.length} snapshots judged`);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  process.stderr.write("\n");
  print({ judges: names, ...tally });
}

async function savedOf<T>(path: string): Promise<Saved<T> | null> {
  return (await exists(path)) ? json<Saved<T>>(path) : null;
}

async function scoreAll(dir: string): Promise<void> {
  const loaded = await load(dir);
  const seed = (await text(`${dir}/judging/seed`)).trim();
  const snapshots = loaded.manifest.snapshots;
  const ids = loaded.replayed.map(({ id }) => id);
  const armList = loaded.arms.map(({ armRuns: runs }) => runs);
  const labels = labelSessions({ snapshots, replayed: ids, arms: armList, seed });
  const rubrics = rubricSessions({ snapshots, replayed: ids, arms: armList, seed });
  const names = Object.keys(judgeSpecs) as JudgeName[];

  const missing: Record<string, number> = {};
  const spent: Record<string, { sessions: number; ms: number; input_tokens: number; output_tokens: number }> = {};
  const judgements: Judgement[] = [];
  const rated: { snapshot: string; rated: Rated[] }[][] = [];
  for (const name of names) {
    const cost = (spent[name] = { sessions: 0, ms: 0, input_tokens: 0, output_tokens: 0 });
    const add = (saved: Saved<unknown>) => {
      cost.sessions += 1;
      cost.ms += saved.ms;
      cost.input_tokens += saved.usage?.input_tokens ?? 0;
      cost.output_tokens += saved.usage?.output_tokens ?? 0;
    };
    const groups: { snapshot: string; groups: JudgedGroup[] }[] = [];
    for (const session of labels.filter(({ findings }) => findings.length)) {
      const saved = await savedOf<JudgedGroup[]>(`${dir}/judging/${name}/label/${session.snapshot}.json`);
      if (!saved || saved.sessionSha256 !== sha256(JSON.stringify(session))) missing[`${name} label`] = (missing[`${name} label`] ?? 0) + 1;
      else {
        add(saved);
        groups.push({ snapshot: session.snapshot, groups: saved.read });
      }
    }
    const ratings: { snapshot: string; rated: Rated[] }[] = [];
    for (const session of rubrics) {
      if (!session.reviews.length) {
        ratings.push({ snapshot: session.snapshot, rated: [] });
        continue;
      }
      const saved = await savedOf<Rated[]>(`${dir}/judging/${name}/rubric/${session.snapshot}.json`);
      if (!saved || saved.sessionSha256 !== sha256(JSON.stringify(session))) missing[`${name} rubric`] = (missing[`${name} rubric`] ?? 0) + 1;
      else {
        add(saved);
        ratings.push({ snapshot: session.snapshot, rated: saved.read });
      }
    }
    judgements.push(judgement(groups));
    rated.push(ratings);
  }
  if (Object.keys(missing).length) {
    print({ missing });
    throw new Error("some judging sessions have no answer; run `judge` again first");
  }

  const scoreWith = (arm: ArmRuns, judges: Judgement[]) => {
    const result = score({ snapshots, replayed: ids, trunkr: arm.trunkr, failed: arm.failed, answers: armAnswers(snapshots, ids, arm, judges) });
    return { cohorts: result.cohorts, pooled: pooled(result.cohorts) };
  };
  const rubric = rubricByArm(rated, armList);
  const report = {
    scoredAt: new Date().toISOString(),
    manifestSha256: loaded.sha,
    snapshots: Object.fromEntries(cohorts.map((cohort) => [cohort, loaded.replayed.filter((snapshot) => snapshot.cohort === cohort).length])),
    reviewedBaseDisagreements: basesOf(loaded).disagreed,
    judges: Object.fromEntries(names.map((name) => [name, { ...judgeSpecs[name], ...spent[name] }])),
    agreement: agreement(snapshots, ids, armList, judgements as [Judgement, Judgement]),
    arms: Object.fromEntries(
      loaded.arms.map((arm) => {
        const versions = sameInputs(arm.runs.map(({ done }) => (done.inputs ? { inputs: done.inputs } : {})));
        const commits: Record<string, number> = {};
        for (const { done } of arm.runs) commits[done.trunkr ?? "unrecorded"] = (commits[done.trunkr ?? "unrecorded"] ?? 0) + 1;
        const costs = passCosts(arm.runs.map(({ done, report: out }): RunCost => ({ status: done.status, seconds: done.seconds, timings: (out?.timings as RunCost["timings"]) ?? [], usage: (out?.usage as RunCost["usage"]) ?? [] })));
        return [
          arm.arm,
          {
            name: arm.name,
            engine: arm.runs[0]?.done.inputs?.engine ?? null,
            replays: { runs: arm.runs.length, failed: arm.armRuns.failed.length, commits, sameInputs: versions },
            costs,
            both: scoreWith(arm.armRuns, judgements),
            ...Object.fromEntries(names.map((name, index) => [name, scoreWith(arm.armRuns, [judgements[index] as Judgement])])),
            rubric: rubric[arm.arm] ?? null,
          },
        ];
      }),
    ),
    notes: [
      "Every arm replayed the frozen go/no-go snapshots counted in `snapshots` twice; `replays.commits` gives the trunkr commit of each arm's runs. Arm C is a fresh run of the native Codex engine, not #10's runs.",
      "Judges: Opus 5.5 (high) through the Claude CLI and Astra (gpt-6.2-astra, high) in trunkr's Codex sandbox, each in the snapshot's checkout with read-only tools, blind to arm and tool, with every arm's findings and Codex's shuffled together.",
      "`both`: a same-defect answer needs both judges and a label they split on is unsure; `opus` and `astra` are each judge alone. Unsure counts as not real in noise.",
      "Caught counts Codex code review's real findings at the same snapshot; `pooled` adds the deciding and inferred cohorts.",
      "The rubric is Lakitu's 0-10 weighted score of each run's review, a failed run as 0, averaged over the arm's two runs, then the judges, then the snapshots every judge rated. No list of later-fixed defects exists for this corpus, so the judges rated coverage against the defects they confirmed themselves.",
      "Arm A's verify model, Opus 5.5, is also a judge; each judge's numbers are given alone.",
      "Label agreement is counted per finding, each arm's and Codex's, not per group.",
    ],
  };
  await save(`${dir}/report.json`, report);
  print(report);
}

const values = (args: string[], name: string) => args.flatMap((arg, index) => (arg === name && args[index + 1] !== undefined ? [args[index + 1] as string] : []));
function usage(message: string): never {
  process.stderr.write(`${message}\nusage: gonogo-bakeoff-cli.ts judge <dir> [--judge opus|astra]... [--jobs <n>]\n       gonogo-bakeoff-cli.ts score <dir>\n`);
  process.exit(2);
}

const [command, given, ...rest] = process.argv.slice(2);
if (command !== "judge" && command !== "score") usage(`unknown command ${command ?? ""}`);
if (!given?.startsWith("/")) usage("the bake-off directory must be an absolute path");
const dir = await realpath(given).catch(() => usage(`${given} doesn't exist`));
// The judges' sandboxes hide the home, so data there (the runs, the seed) stays out of their sight.
if (!dir.startsWith(`${await realpath(process.env.HOME as string)}/`)) usage("keep the bake-off directory under your home, which the judges can't see");
const insideRepo = await git(["rev-parse", "--is-inside-work-tree"], { cwd: dir }).then(() => true, () => false);
if (insideRepo) usage(`${dir} is inside a git work tree; keep the bake-off's data outside every repository`);
if (command === "judge") {
  const names = [...new Set(values(rest, "--judge"))];
  if (names.some((name) => !(name in judgeSpecs))) usage("--judge is opus or astra");
  const jobs = values(rest, "--jobs")[0] ?? "3";
  if (!/^[1-9][0-9]*$/.test(jobs)) usage("--jobs must be a positive whole number");
  await judgeAll(dir, (names.length ? names : Object.keys(judgeSpecs)) as JudgeName[], Number(jobs));
} else {
  await scoreAll(dir);
}

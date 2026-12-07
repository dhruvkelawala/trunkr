// The go/no-go gate's command line. The manifest, replay runs, packet and report are private data
// and stay in <dir>, which must be outside every git work tree; only counts are printed.
//
//   bun src/gonogo-cli.ts corpus <dir> --events <saved events dir> --repo <owner/name>...
//   bun src/gonogo-cli.ts sample <dir> --size <n> --seed <n>
//   bun src/gonogo-cli.ts run <dir> --cohort <deciding|inferred|not-reviewed>... [--jobs <n>]
//   bun src/gonogo-cli.ts packet <dir> --cohort <...>...
//   bun src/gonogo-cli.ts label <dir> [--jobs <n>]
//   bun src/gonogo-cli.ts score <dir> <answers.json>
//
// `run` needs TRUNKR_MODEL_KEY; the model, endpoint and efforts come from the frozen manifest.
// TRUNKR_ENGINE and TRUNKR_VERIFY_MODEL pick the engine as trunkr review does; each run records the engine it ran.
// `label` needs TRUNKR_LABEL_URL (a local endpoint) and TRUNKR_LABEL_KEY.
import { appendFile, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { git } from "./git.ts";
import { githubForge } from "./forge.ts";
import {
  completedReviews,
  corpusSnapshots,
  notReviewedSnapshot,
  nothingPostedTable,
  parseManifest,
  sampleInferred,
  toReplay,
  type Cohort,
  type CodexReview,
  type GateSnapshot,
  type Manifest,
  type Push,
  type Sourced,
} from "./gonogo-corpus.ts";
import { excerpt, labelTwice, locate, type Labeller } from "./gonogo-label.ts";
import { buildPacket, renderPage, toAnswers, type PacketModel, type PageAnswers, type PageItem } from "./gonogo-packet.ts";
import { engineInputs, linesChanged, mixedEngine, runFindings, sameInputs, type RunInputs } from "./gonogo-runs.ts";
import { score, shareGroups, candidatePairs, verdict, type TrunkrFinding } from "./gonogo-score.ts";
import { piPath, piVersion } from "./pi-engine.ts";
import { prTextAt } from "./replay.ts";
import { frequencyChecksEnabled } from "./report.ts";
import { sha256 } from "./selector-gate.ts";

const home = `${import.meta.dir}/..`;
const codexBot = "chatgpt-codex-connector";
const exists = (path: string) => lstat(path).then(() => true, () => false);
const text = async (path: string) => new TextDecoder().decode(await readFile(path));
const json = async <T>(path: string): Promise<T> => JSON.parse(await text(path)) as T;
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

function hostEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
  return env;
}

async function gh(args: string[], cwd: string): Promise<unknown> {
  const child = Bun.spawn(["gh", "api", ...args], { cwd, env: hostEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`gh api failed (${code}): ${stderr.trim().split("\n")[0]}`);
  return JSON.parse(stdout) as unknown;
}

type PullNode = {
  number: number;
  createdAt: string;
  mergedAt: string | null;
  headRefOid: string;
  reviews: { nodes: { author: { login: string } | null; databaseId: number; commit: { oid: string } | null; submittedAt: string }[] };
  comments: { nodes: { id: string; author: { login: string } | null; body: string; createdAt: string; lastEditedAt: string | null }[] };
};

const PULLS = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) { pullRequests(first: 50, after: $endCursor, orderBy: {field: CREATED_AT, direction: DESC}) {
    pageInfo { hasNextPage endCursor }
    nodes { number createdAt mergedAt headRefOid
      reviews(first: 100) { nodes { author { login } databaseId commit { oid } submittedAt } }
      comments(first: 100) { nodes { id author { login } body createdAt lastEditedAt } } }
  } }
}`;

const EDITS = `query($id: ID!, $endCursor: String) {
  node(id: $id) { ... on IssueComment { userContentEdits(first: 100, after: $endCursor) {
    pageInfo { hasNextPage endCursor } nodes { editedAt diff } } } }
}`;

const summaryMarker = "<!-- codex-pull-request-review-summary -->";

/** Every saved event file listed in SHA256SUMS, checked against its checksum. */
async function savedEvents(dir: string): Promise<Map<string, { type: string; created_at: string; payload: Record<string, unknown> }[]>> {
  const sums = (await text(`${dir}/SHA256SUMS`)).trim().split("\n");
  const byRepo = new Map<string, { type: string; created_at: string; payload: Record<string, unknown> }[]>();
  for (const line of sums) {
    const [sum, file] = line.split(/\s+\*?/);
    if (!sum || !file) continue;
    const bytes = await readFile(`${dir}/${file}`);
    if (sha256(bytes) !== sum) throw new Error(`saved event file ${file} doesn't match SHA256SUMS`);
    const repo = file.split("-events-")[0] as string;
    byRepo.set(repo, [...(byRepo.get(repo) ?? []), ...(JSON.parse(new TextDecoder().decode(bytes)) as never[])]);
  }
  return byRepo;
}

async function promptHashes(): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const name of (await readdir(`${home}/prompts`)).sort()) hashes[name] = sha256(await readFile(`${home}/prompts/${name}`));
  return hashes;
}

function gateText(title: { value: string | null; provenance: string; how: string }, body: { value: string | null; provenance: string; how: string }): Sourced {
  const exact = title.provenance === "exact" && body.provenance === "exact";
  return { title: title.value, body: body.value, provenance: exact ? "exact" : "unavailable", how: `title: ${title.how}; description: ${body.how}` };
}

async function buildCorpus(dir: string, eventsDir: string, repos: string[], notReviewedPerRepo: number): Promise<Manifest> {
  const settings = {
    model: process.env.TRUNKR_MODEL ?? "",
    url: process.env.TRUNKR_MODEL_URL ?? "",
    effort: process.env.TRUNKR_EFFORT || "xhigh",
    verifyEffort: process.env.TRUNKR_VERIFY_EFFORT || "medium",
  };
  if (!settings.model || !settings.url) throw new Error("set TRUNKR_MODEL and TRUNKR_MODEL_URL to the production settings");
  if (!repos.length) throw new Error("name each repository with --repo <owner/name>");
  const events = await savedEvents(eventsDir);
  const forge = githubForge({ token: await githubToken() });
  const snapshots: GateSnapshot[] = [];
  for (const repo of repos) {
    const [owner, name] = repo.split("/") as [string, string];
    const repoEvents = events.get(name) ?? [];
    const pushes: Push[] = repoEvents
      .filter((event) => event.type === "PushEvent" && event.payload.ref === "refs/heads/main")
      .map((event) => ({ at: event.created_at, before: event.payload.before as string, head: event.payload.head as string }));
    if (!pushes.length) throw new Error(`no saved pushes to main for ${repo}; the saved events are named <repo>-events-*.json`);
    const recordEnd = repoEvents.map((event) => event.created_at).sort().at(-1) as string;
    const pages = (await gh(["graphql", "--paginate", "--slurp", "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `query=${PULLS}`], dir)) as {
      data: { repository: { pullRequests: { nodes: PullNode[] } } };
    }[];
    const pulls = pages.flatMap((page) => page.data.repository.pullRequests.nodes);
    const notReviewed: PullNode[] = [];
    for (const pull of pulls) {
      const reviews = pull.reviews.nodes.filter((review) => review.author?.login === codexBot && review.commit);
      const summary = pull.comments.nodes.find((comment) => comment.author?.login === codexBot && comment.body.includes(summaryMarker));
      if (!reviews.length && !summary) {
        if (pull.mergedAt) notReviewed.push(pull);
        continue;
      }
      const comments = (await gh(["--paginate", "--slurp", `repos/${repo}/pulls/${pull.number}/comments?per_page=100`], dir)) as {
        user: { login: string } | null;
        pull_request_review_id: number | null;
        path: string;
        original_line: number | null;
        original_start_line: number | null;
        body: string;
      }[][];
      const codexReviews: CodexReview[] = reviews.map((review) => ({
        id: review.databaseId,
        commit: review.commit?.oid as string,
        at: review.submittedAt,
        comments: comments
          .flat()
          .filter((comment) => comment.user?.login === `${codexBot}[bot]` && comment.pull_request_review_id === review.databaseId)
          .map((comment) => ({ path: comment.path, line: comment.original_line, startLine: comment.original_start_line, body: comment.body })),
      }));
      const versions = summary ? [{ at: summary.lastEditedAt ?? summary.createdAt, body: summary.body }] : [];
      if (summary) {
        const edits = (await gh(["graphql", "--paginate", "--slurp", "-f", `id=${summary.id}`, "-f", `query=${EDITS}`], dir)) as {
          data: { node: { userContentEdits: { nodes: { editedAt: string; diff: string | null }[] } } };
        }[];
        for (const edit of edits.flatMap((page) => page.data.node.userContentEdits.nodes)) if (edit.diff) versions.push({ at: edit.editedAt, body: edit.diff });
      }
      const [pr, history] = await Promise.all([forge.getPullRequest(repo, pull.number), forge.pullRequestHistory(repo, pull.number)]);
      snapshots.push(
        ...corpusSnapshots({
          repo,
          pr: pull.number,
          reviews: codexReviews,
          completed: completedReviews(versions),
          pushes,
          recordEnd,
          textAt: (at) => {
            const { title, body } = prTextAt(pr, history, at);
            return gateText(title, body);
          },
        }),
      );
    }
    for (const pull of notReviewed.sort((a, b) => Date.parse(b.mergedAt as string) - Date.parse(a.mergedAt as string)).slice(0, notReviewedPerRepo)) {
      // Just before the merge, so the inferred base doesn't already hold the head.
      const at = new Date(Date.parse(pull.mergedAt as string) - 1000).toISOString();
      const [pr, history] = await Promise.all([forge.getPullRequest(repo, pull.number), forge.pullRequestHistory(repo, pull.number)]);
      const { title, body } = prTextAt(pr, history, at);
      snapshots.push(notReviewedSnapshot(repo, pull.number, pull.headRefOid, at, gateText(title, body)));
    }
  }
  return {
    version: 1,
    frozenAt: new Date().toISOString(),
    prompts: await promptHashes(),
    settings,
    sources: [
      `saved events: ${eventsDir} (checked against SHA256SUMS)`,
      ...repos.map((repo) => `${repo}: every commit Codex reviewed (posted reviews, and completed reviews in the summary comment's edit history), and the ${notReviewedPerRepo} newest merged PRs Codex didn't review`),
    ],
    snapshots,
  };
}

async function githubToken(): Promise<string | null> {
  const child = Bun.spawn(["gh", "auth", "token"], { cwd: home, env: hostEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return code === 0 && out.trim() ? out.trim() : null;
}

/** Counts that describe the corpus without naming anything in it. */
function corpusCounts(manifest: Manifest) {
  const count = (filter: (snapshot: GateSnapshot) => boolean) => manifest.snapshots.filter(filter).length;
  const reasons: Record<string, number> = {};
  for (const snapshot of manifest.snapshots) for (const reason of snapshot.inferredBecause) reasons[reason] = (reasons[reason] ?? 0) + 1;
  return {
    snapshots: manifest.snapshots.length,
    deciding: count((snapshot) => snapshot.cohort === "deciding"),
    decidingNothingPosted: count((snapshot) => snapshot.cohort === "deciding" && snapshot.codex?.posted === false),
    decidingNothingPostedFlaggedFindings: count((snapshot) => snapshot.cohort === "deciding" && snapshot.codex?.posted === false && snapshot.codex.hasAnyFindings !== false),
    inferred: count((snapshot) => snapshot.cohort === "inferred"),
    inferredNothingPosted: count((snapshot) => snapshot.cohort === "inferred" && snapshot.codex?.posted === false),
    notReviewed: count((snapshot) => snapshot.cohort === "not-reviewed"),
    inferredBecause: reasons,
    codexFindings: manifest.snapshots.reduce((sum, snapshot) => sum + (snapshot.codex?.findings.length ?? 0), 0),
    nothingPostedByFlag: nothingPostedTable(manifest.snapshots),
  };
}

/** The frozen manifest, refused when it or the production prompts changed since it was frozen. */
async function frozenManifest(dir: string): Promise<Manifest> {
  const manifestText = await text(`${dir}/manifest.json`);
  const frozen = (await text(`${dir}/manifest.json.sha256`)).split(/\s/)[0];
  if (sha256(manifestText) !== frozen) throw new Error("manifest.json doesn't match manifest.json.sha256; the corpus changed after it was frozen");
  const manifest = parseManifest(manifestText);
  if (JSON.stringify(await promptHashes()) !== JSON.stringify(manifest.prompts)) throw new Error("prompts/ changed since the corpus was frozen");
  return manifest;
}

/** The trunkr commit the replays run, with "+dirty" when its checkout has changes. */
async function trunkrVersion(): Promise<string> {
  try {
    const [head, status] = await Promise.all([git(["rev-parse", "HEAD"], { cwd: home }), git(["status", "--porcelain"], { cwd: home })]);
    return `${head.trim()}${status.trim() ? "+dirty" : ""}`;
  } catch {
    return "unknown";
  }
}

/** Every file under `path` in trunkr's checkout, relative to it. */
async function filesUnder(path: string): Promise<string[]> {
  const root = resolve(home);
  const entries = await readdir(`${root}/${path}`, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => `${resolve(entry.parentPath).slice(root.length + 1)}/${entry.name}`);
}

/**
 * What decides a replay's review besides its snapshot, read as the replay starts: the prompts'
 * hashes, one hash over trunkr's source, rules and lockfile (the gate's own files aside), Codex's
 * version, the engine and the frequency-check setting.
 */
async function runInputs(env: Record<string, string | undefined>): Promise<RunInputs> {
  const paths = [...(await filesUnder("src")), ...(await filesUnder("bin")), ...(await filesUnder("rules")), "package.json", "bun.lock"]
    .filter((path) => !/^src\/gonogo-/.test(path))
    .sort();
  const lines: string[] = [];
  for (const path of paths) lines.push(`${sha256(await readFile(`${home}/${path}`))}  ${path}`);
  const codex = Bun.spawn([process.env.TRUNKR_CODEX as string, "--version"], { cwd: home, env: hostEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [version] = await Promise.all([new Response(codex.stdout).text(), codex.exited]);
  const engine = engineInputs(env, await piVersion(piPath(env)));
  return { prompts: await promptHashes(), source: sha256(lines.join("\n")), codex: version.trim(), engine, frequencyChecks: frequencyChecksEnabled(env) };
}

const runDir = (dir: string, snapshot: GateSnapshot, run: 1 | 2) => `${dir}/runs/${snapshot.id}/run${run}`;

async function replayOnce(dir: string, manifest: Manifest, snapshot: GateSnapshot, run: 1 | 2, key: string, secrets: string[]): Promise<{ status: string }> {
  const out = runDir(dir, snapshot, run);
  await rm(out, { recursive: true, force: true });
  await mkdir(`${out}/tmp`, { recursive: true });
  const args = ["replay", snapshot.repo, String(snapshot.pr), "--head", snapshot.head, "--at", snapshot.at, "--out", `${out}/out`];
  if (snapshot.base.provenance === "exact" && snapshot.base.sha) args.push("--base", snapshot.base.sha);
  const env = {
    ...hostEnv(),
    TMPDIR: `${out}/tmp`,
    // trunkr's run folder goes in the cache; keep it here, so a killed replay's copy of the PR's history is removed with tmp.
    XDG_CACHE_HOME: `${out}/tmp`,
    // Pi's default install is found through the cache folder, so name it before the cache moves.
    TRUNKR_PI: piPath(process.env),
    TRUNKR_MODEL_KEY: key,
    TRUNKR_MODEL: manifest.settings.model,
    TRUNKR_MODEL_URL: manifest.settings.url,
    TRUNKR_EFFORT: manifest.settings.effort,
    TRUNKR_VERIFY_EFFORT: manifest.settings.verifyEffort,
  };
  const inputs = await runInputs(env);
  const started = Date.now();
  const child = Bun.spawn([`${home}/bin/trunkr`, ...args], { cwd: out, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  await writeFile(`${out}/replay.txt`, `${stdout}${stderr}`);
  await rm(`${out}/tmp`, { recursive: true, force: true });
  const report = (await exists(`${out}/out/report.json`)) ? await json<{ status: string }>(`${out}/out/report.json`) : null;
  for (const file of ["replay.txt", "out/report.json", "out/summary.md"]) {
    const written = (await exists(`${out}/${file}`)) ? await text(`${out}/${file}`) : "";
    if (secrets.some((secret) => written.includes(secret))) {
      await rm(out, { recursive: true, force: true });
      throw new Error("a replay output held the model key or the GitHub token; it was deleted and the run stopped");
    }
  }
  // The report decides, as it does when the runs are scored; the exit code is kept beside it.
  const status = report?.status ?? "failed";
  await writeFile(`${out}/done.json`, `${JSON.stringify({ status, exit: code, seconds: Math.round((Date.now() - started) / 1000), trunkr: await trunkrVersion(), inputs })}\n`);
  return { status };
}

async function runGate(dir: string, cohorts: Cohort[], jobs: number): Promise<void> {
  const key = process.env.TRUNKR_MODEL_KEY;
  if (!key) throw new Error("TRUNKR_MODEL_KEY is not set");
  // Without it, the replay would find whatever `codex` is on PATH, and every run would fail preflight.
  if (!process.env.TRUNKR_CODEX) throw new Error("set TRUNKR_CODEX to the codex that ci/install-codex.sh installed");
  const engine = engineInputs(process.env, await piVersion(piPath(process.env)));
  const manifest = await frozenManifest(dir);
  const secrets = [key, await githubToken()].filter((secret): secret is string => !!secret);
  const tasks: { snapshot: GateSnapshot; run: 1 | 2 }[] = [];
  const ranBefore: { inputs?: RunInputs }[] = [];
  const every: Cohort[] = manifest.inferredSample ? ["deciding", "inferred", "not-reviewed"] : ["deciding", "not-reviewed"];
  for (const snapshot of toReplay(manifest, every)) {
    const wanted = cohorts.includes(snapshot.cohort);
    for (const run of [1, 2] as const) {
      const done = `${runDir(dir, snapshot, run)}/done.json`;
      if (await exists(done)) ranBefore.push(await json(done));
      else if (wanted) tasks.push({ snapshot, run });
    }
  }
  // A verdict pools both runs of each snapshot, so a resumed gate must replay with the engine it started with.
  const mixed = mixedEngine(ranBefore, engine);
  if (mixed) throw new Error(`can't resume this gate: ${mixed}`);
  const frequencyChecks = frequencyChecksEnabled(process.env);
  if (ranBefore.some(({ inputs }) => (inputs?.frequencyChecks ?? false) !== frequencyChecks)) {
    throw new Error("can't resume this gate with a different frequency-check setting; restore TRUNKR_TRY_FINDING_TIERS or use a new gate folder");
  }
  let next = 0;
  let finished = 0;
  const statuses: Record<string, number> = {};
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next++] as (typeof tasks)[number];
      const { status } = await replayOnce(dir, manifest, task.snapshot, task.run, key, secrets);
      statuses[status] = (statuses[status] ?? 0) + 1;
      process.stderr.write(`\r${++finished}/${tasks.length} replays`);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  process.stderr.write("\n");
  print({ replaysRun: tasks.length, statuses });
}

async function collectRuns(dir: string, manifest: Manifest, cohorts: Cohort[]) {
  const replayed = toReplay(manifest, cohorts);
  const trunkr: TrunkrFinding[] = [];
  const failed: { snapshot: string; run: 1 | 2 }[] = [];
  for (const snapshot of replayed) {
    for (const run of [1, 2] as const) {
      const out = runDir(dir, snapshot, run);
      if (!(await exists(`${out}/done.json`))) throw new Error(`run ${run} of a ${snapshot.cohort} snapshot hasn't been made; finish \`run\` first`);
      const report = (await exists(`${out}/out/report.json`)) ? await json<never>(`${out}/out/report.json`) : null;
      const result = runFindings(snapshot.id, run, report);
      if (result.failed) failed.push({ snapshot: snapshot.id, run });
      trunkr.push(...result.findings);
    }
  }
  return { replayed: replayed.map(({ id }) => id), trunkr, failed };
}

async function makePacket(dir: string, cohorts: Cohort[]): Promise<void> {
  const packetDir = `${dir}/packet`;
  if (await exists(`${packetDir}/model.json`)) throw new Error(`${packetDir}/model.json exists; a new packet would orphan answers made on it. Move it away first`);
  const manifest = await frozenManifest(dir);
  const runs = await collectRuns(dir, manifest, cohorts);
  const { model, page } = buildPacket({ snapshots: manifest.snapshots, ...runs });
  await mkdir(packetDir, { recursive: true });
  await writeFile(`${packetDir}/model.json`, `${JSON.stringify(model, null, 2)}\n`);
  await writeFile(`${packetDir}/labelling.html`, renderPage(page));
  const tools = Object.values(model.items);
  print({
    replayedSnapshots: runs.replayed.length,
    failedReplays: runs.failed.length,
    trunkrFindings: runs.trunkr.length,
    codexFindingsLabelled: page.items.filter((item) => item.label && model.items[item.id]?.tool === "codex").length,
    codexFindingsShownForMatching: tools.filter((tool) => tool.tool === "codex").length,
    candidatePairs: Object.keys(model.pairs).length,
    sharedCandidates: page.pairs.filter((pair) => pair.merge).length,
    earlierQuestions: page.earlier.length,
    decidingBaseHoldsHead: await baseHoldsHead(dir, manifest).then(({ held, unknown }) => ({ held: held.length, unknown: unknown.length })),
    replayVersions: await runVersions(dir, toReplay(manifest, cohorts)),
  });
}

/** A bare store of `repo` in the gate directory holding `shas`, fetched from GitHub when missing. */
async function withCommits(dir: string, repo: string, shas: string[]): Promise<Record<string, string>> {
  const store = `${dir}/stores/${repo.replace("/", "__")}.git`;
  if (!(await exists(store))) await git(["init", "-q", "--bare", store], { cwd: dir });
  const env = { GIT_DIR: store };
  const auth = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
  for (const sha of shas) {
    const have = await git(["cat-file", "-e", `${sha}^{commit}`], { cwd: dir, env }).then(() => true, () => false);
    if (!have) await git([...auth, "fetch", "-q", "--no-tags", `https://github.com/${repo}.git`, sha], { cwd: dir, env }).catch(() => {});
  }
  return env;
}

/**
 * Deciding snapshots whose exact base already contains the head (a replay of one has nothing to
 * review), and those that couldn't be checked because a commit couldn't be fetched.
 */
async function baseHoldsHead(dir: string, manifest: Manifest): Promise<{ held: string[]; unknown: string[] }> {
  const held: string[] = [];
  const unknown: string[] = [];
  for (const snapshot of manifest.snapshots.filter(({ cohort, base }) => cohort === "deciding" && base.sha)) {
    const shas = [snapshot.head, snapshot.base.sha as string];
    const env = await withCommits(dir, snapshot.repo, shas);
    const present = await Promise.all(shas.map((sha) => git(["cat-file", "-e", `${sha}^{commit}`], { cwd: dir, env }).then(() => true, () => false)));
    if (present.includes(false)) {
      unknown.push(snapshot.id);
      continue;
    }
    if (await git(["merge-base", "--is-ancestor", ...shas], { cwd: dir, env }).then(() => true, () => false)) held.push(snapshot.id);
  }
  return { held, unknown };
}

/** The trunkr commits the replays ran on, and whether every run recorded the same inputs. */
async function runVersions(dir: string, replayed: GateSnapshot[]) {
  const runs: { trunkr?: string; inputs?: RunInputs }[] = [];
  for (const snapshot of replayed) for (const run of [1, 2] as const) runs.push(await json(`${runDir(dir, snapshot, run)}/done.json`));
  const commits: Record<string, number> = {};
  for (const { trunkr } of runs) commits[trunkr ?? "unrecorded"] = (commits[trunkr ?? "unrecorded"] ?? 0) + 1;
  const inputs = [...new Set(runs.flatMap(({ inputs: recorded }) => (recorded ? [JSON.stringify(recorded)] : [])))].map((recorded) => JSON.parse(recorded) as RunInputs);
  return { commits, inputs, ...sameInputs(runs) };
}

/** Whether each finding's lines changed by the PR's current head: context only. */
async function actedOn(dir: string, model: PacketModel, groups: Map<string, string>) {
  const byId = new Map(model.snapshots.map((snapshot) => [snapshot.id, snapshot]));
  const finalHead = new Map<string, string>();
  const changed = async (repo: string, pr: number, head: string, path: string, start: number | null, end: number | null): Promise<boolean | null> => {
    if (start === null) return null;
    const prKey = `${repo}#${pr}`;
    if (!finalHead.has(prKey)) finalHead.set(prKey, ((await gh([`repos/${repo}/pulls/${pr}`], dir)) as { head: { sha: string } }).head.sha);
    const last = finalHead.get(prKey) as string;
    const env = await withCommits(dir, repo, [head, last]);
    try {
      return linesChanged(await git(["diff", "-U0", head, last, "--", path], { cwd: dir, env }), start, end ?? start);
    } catch {
      return null;
    }
  };
  const tally = { trunkr: { checked: 0, actedOn: 0 }, codex: { checked: 0, actedOn: 0 } };
  // A shared group is acted on when any of its findings' lines changed.
  const byGroup = new Map<string, boolean>();
  for (const finding of model.trunkr) {
    const snapshot = byId.get(finding.snapshot) as GateSnapshot;
    const result = await changed(snapshot.repo, snapshot.pr, snapshot.head, finding.path, finding.startLine, finding.endLine);
    if (result === null) continue;
    const group = groups.get(finding.id) as string;
    byGroup.set(group, (byGroup.get(group) ?? false) || result);
  }
  tally.trunkr = { checked: byGroup.size, actedOn: [...byGroup.values()].filter(Boolean).length };
  const replayed = new Set(model.replayed);
  for (const snapshot of model.snapshots.filter(({ id }) => replayed.has(id))) {
    for (const finding of snapshot.codex?.findings ?? []) {
      const result = await changed(snapshot.repo, snapshot.pr, snapshot.head, finding.path, finding.startLine, finding.endLine);
      if (result === null) continue;
      tally.codex.checked += 1;
      if (result) tally.codex.actedOn += 1;
    }
  }
  return tally;
}

/** The cohorts a packet was built from. */
const cohortsOf = (model: PacketModel): Cohort[] => {
  const replayed = new Set(model.replayed);
  return [...new Set(model.snapshots.filter(({ id }) => replayed.has(id)).map(({ cohort }) => cohort))];
};

// The labellers the spec names: two families other than the tools being compared, at high effort.
const labellers = ["claude-opus-5-5", "gemini-4-neon"] as const;
const labelEffort = "high";

/** One labeller through an OpenAI-compatible endpoint. Replies that read are kept under <dir>/labels so a stopped run resumes. */
async function modelLabeller(dir: string, url: string, key: string, model: string): Promise<Labeller> {
  const cachePath = `${dir}/labels/cache-${model}.jsonl`;
  const cache = new Map<string, string>();
  if (await exists(cachePath)) {
    for (const line of (await text(cachePath)).split("\n")) {
      try {
        const entry = JSON.parse(line) as { id: string; reply: string };
        cache.set(entry.id, entry.reply);
      } catch {
        // A line cut short when a run was stopped; that prompt is asked again.
      }
    }
  }
  const idOf = (prompt: string) => sha256(`${labelEffort}\n${prompt}`);
  return {
    async ask(prompt, fresh) {
      const cached = cache.get(idOf(prompt));
      if (cached !== undefined && !fresh) return cached;
      let status = "no response";
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (attempt > 0) await Bun.sleep(5_000 * attempt);
        const response = await fetch(`${url.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ model, reasoning_effort: labelEffort, messages: [{ role: "user", content: prompt }] }),
        }).catch(() => undefined);
        if (response?.ok) {
          const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
          return body.choices?.[0]?.message?.content ?? "";
        }
        status = response ? `HTTP ${response.status}` : "no response";
      }
      throw new Error(`${model} failed: ${status}`);
    },
    async keep(prompt, reply) {
      const id = idOf(prompt);
      if (cache.get(id) === reply) return;
      cache.set(id, reply);
      await appendFile(cachePath, `${JSON.stringify({ id, reply })}\n`);
    },
  };
}

async function labelGate(dir: string, jobs: number): Promise<void> {
  const key = process.env.TRUNKR_LABEL_KEY;
  const url = process.env.TRUNKR_LABEL_URL;
  if (!key || !url) throw new Error("set TRUNKR_LABEL_URL and TRUNKR_LABEL_KEY");
  const host = new URL(url).hostname;
  if (host !== "127.0.0.1" && host !== "localhost") throw new Error("the labellers must be reached through a local endpoint");
  const packet = await json<PacketModel>(`${dir}/packet/model.json`);
  await mkdir(`${dir}/labels`, { recursive: true });

  const sources = new Map<string, Promise<string | null>>();
  let unavailable = 0;
  const codeFor = async (item: PageItem): Promise<string | null> => {
    const at = locate(item.url);
    const id = `${at.repo} ${at.head} ${at.path}`;
    if (!sources.has(id)) {
      const source = withCommits(dir, at.repo, [at.head]).then((env) => git(["show", `${at.head}:${at.path}`], { cwd: dir, env }));
      sources.set(id, source.catch(() => null));
    }
    const source = await sources.get(id);
    const shown = !source ? null : at.start === null ? excerpt(source, 1, 60, 0, false) : excerpt(source, at.start, at.end ?? at.start, 30);
    if (shown === null) unavailable += 1;
    return shown;
  };

  const started = new Date().toISOString();
  const models = [...labellers] as [string, string];
  const asks = (await Promise.all(models.map((model) => modelLabeller(dir, url, key, model)))) as [Labeller, Labeller];
  const result = await labelTwice(packet.page, asks, codeFor, jobs);
  const run = { models, effort: labelEffort, endpoint: url, started, finished: new Date().toISOString(), agreement: result.agreement, codeUnavailable: unavailable };
  const write = (name: string, value: unknown) => writeFile(`${dir}/labels/${name}`, `${JSON.stringify(value, null, 2)}\n`);
  // One labeller's labels sit on the groups the combined pair answers make, so it is a record, not a score input.
  for (const index of [0, 1] as const) await write(`answers-${models[index]}.json`, { ...result.each[index], labelledBy: { models: [models[index]], effort: labelEffort, oneOfTwo: true } });
  // The combined answers carry who made them, so a score of them can't be credited to Dhruv.
  await write("answers.json", { ...result.answers, labelledBy: { models, effort: labelEffort, agreement: result.agreement } });
  await write("run.json", run);
  print(run);
}

async function scoreGate(dir: string, answersPath: string): Promise<void> {
  const manifest = await frozenManifest(dir);
  const model = await json<PacketModel>(`${dir}/packet/model.json`);
  const answered = await json<PageAnswers & { labelledBy?: { models: string[]; effort: string; agreement: unknown } }>(answersPath);
  const answers = toAnswers(model, answered);
  const labelled = answered.labelledBy ?? null;
  const result = score({ snapshots: model.snapshots, replayed: model.replayed, trunkr: model.trunkr, failed: model.failed, answers });
  const deciding = result.cohorts.deciding;
  const groups = shareGroups(model.trunkr, candidatePairs(model.snapshots, model.trunkr), answers.pairs);
  const complete = !result.missing.pairs && !result.missing.labels && !result.missing.earlier;
  const report = {
    scoredAt: new Date().toISOString(),
    manifestSha256: sha256(await text(`${dir}/manifest.json`)),
    corpus: corpusCounts(manifest),
    missing: result.missing,
    verdict: !complete ? "incomplete" : deciding ? verdict(deciding) : "inconclusive",
    failedReplays: result.failed,
    replayVersions: await runVersions(dir, toReplay(manifest, cohortsOf(model))),
    prompts: manifest.prompts,
    decidingBaseHoldsHead: await baseHoldsHead(dir, manifest),
    labelledBy: labelled ?? "Dhruv",
    cohorts: result.cohorts,
    actedOn: complete ? await actedOn(dir, model, groups) : null,
    notes: [
      "The deciding cohort holds only snapshots whose base an unbroken chain of saved pushes proves and whose PR text is exact.",
      "Unsure labels count as not real in the noise rates and the pass rule.",
      ...(labelled
        ? ["Two models labelled the packet in place of Dhruv (his decision of 2026-12-03): a same-defect answer needs both, and a label they split on is unsure. Model labels are not ground truth."]
        : []),
      "Earlier than Codex and acted on are context only, outside the pass rule.",
    ],
  };
  await writeFile(`${dir}/report.json`, `${JSON.stringify(report, null, 2)}\n`);
  print(report);
}

/** Every value given for `--name` in `args`. */
const values = (args: string[], name: string) => args.flatMap((arg, index) => (arg === name && args[index + 1] !== undefined ? [args[index + 1] as string] : []));

function usage(message: string): never {
  process.stderr.write(
    `${message}\nusage: gonogo-cli.ts corpus <dir> --events <dir> --repo <owner/name>...\n       gonogo-cli.ts sample <dir> --size <n> --seed <n>\n       gonogo-cli.ts run <dir> --cohort <name>... [--jobs <n>]\n       gonogo-cli.ts packet <dir> --cohort <name>...\n       gonogo-cli.ts label <dir> [--jobs <n>]\n       gonogo-cli.ts score <dir> <answers.json>\n`,
  );
  process.exit(2);
}

const cohortsFrom = (args: string[]): Cohort[] => {
  const cohorts = values(args, "--cohort");
  if (!cohorts.length || cohorts.some((cohort) => !["deciding", "inferred", "not-reviewed"].includes(cohort))) usage("name each --cohort: deciding, inferred or not-reviewed");
  return cohorts as Cohort[];
};

const [command, dir, ...rest] = process.argv.slice(2);
if (!["corpus", "sample", "inputs", "run", "packet", "label", "score"].includes(command ?? "")) usage(`unknown command ${command ?? ""}`);
if (!dir?.startsWith("/")) usage("the gate directory must be an absolute path");
const insideRepo = await mkdir(dir, { recursive: true })
  .then(() => git(["rev-parse", "--is-inside-work-tree"], { cwd: dir }))
  .then(() => true, () => false);
if (insideRepo) usage(`${dir} is inside a git work tree; keep the gate's data outside every repository`);
if (command === "corpus") {
  if (await exists(`${dir}/manifest.json`)) usage(`${dir}/manifest.json is frozen; move it away to build a new corpus`);
  const [events] = values(rest, "--events");
  if (!events) usage("corpus needs --events <dir>");
  const manifest = await buildCorpus(dir, events, values(rest, "--repo"), 5);
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(`${dir}/manifest.json`, manifestText);
  await writeFile(`${dir}/manifest.json.sha256`, `${sha256(manifestText)}  manifest.json\n`);
  print({ ...corpusCounts(manifest), manifestSha256: sha256(manifestText) });
} else if (command === "sample") {
  const [size] = values(rest, "--size");
  const [seed] = values(rest, "--seed");
  if (!size || !/^[1-9][0-9]*$/.test(size) || !seed || !/^[0-9]{1,10}$/.test(seed) || Number(seed) > 0xffffffff) usage("sample needs --size <n> and --seed <0 to 4294967295>");
  if (await exists(`${dir}/packet/model.json`)) usage("a packet exists; the sample must be frozen before the packet and scoring");
  const manifest = await frozenManifest(dir);
  if (manifest.inferredSample) usage("the manifest already holds an inferred sample");
  const previous = await text(`${dir}/manifest.json`);
  await writeFile(`${dir}/manifest.${sha256(previous).slice(0, 12)}.json`, previous);
  const ids = sampleInferred(manifest.snapshots, Number(size), Number(seed));
  const sampled = { ...manifest, inferredSample: { seed: Number(seed), size: Number(size), ids } };
  const manifestText = `${JSON.stringify(sampled, null, 2)}\n`;
  await writeFile(`${dir}/manifest.json`, manifestText);
  await writeFile(`${dir}/manifest.json.sha256`, `${sha256(manifestText)}  manifest.json\n`);
  const perRepo: Record<string, number> = {};
  for (const snapshot of manifest.snapshots.filter(({ id }) => ids.includes(id))) perRepo[snapshot.repo] = (perRepo[snapshot.repo] ?? 0) + 1;
  print({ sampled: ids.length, perRepo, seed: Number(seed), manifestSha256: sha256(manifestText) });
} else if (command === "inputs") {
  // The inputs a replay started now would record: hashes, versions and the engine, with the manifest's model.
  if (!process.env.TRUNKR_CODEX) usage("set TRUNKR_CODEX");
  const manifest = await frozenManifest(dir);
  print(await runInputs({ ...process.env, TRUNKR_MODEL: manifest.settings.model }));
} else if (command === "run") {
  const jobs = values(rest, "--jobs")[0] ?? "2";
  if (!/^[1-9][0-9]*$/.test(jobs)) usage("--jobs must be a positive whole number");
  await runGate(dir, cohortsFrom(rest), Number(jobs));
} else if (command === "packet") {
  await makePacket(dir, cohortsFrom(rest));
} else if (command === "label") {
  const jobs = values(rest, "--jobs")[0] ?? "4";
  if (!/^[1-9][0-9]*$/.test(jobs)) usage("--jobs must be a positive whole number");
  await labelGate(dir, Number(jobs));
} else {
  const [answers] = rest;
  if (!answers) usage("score needs the answers file");
  await scoreGate(dir, answers);
}

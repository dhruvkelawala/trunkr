// Builds the selector gate's frozen corpus: SHAs of recent PRs and push ranges, and a bare store
// per repository holding their objects. The corpus is private data; it lives outside this repo.
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { git } from "./git.ts";
import { sha256, type GateSnapshot } from "./selector-gate.ts";

const exists = (path: string) => lstat(path).then(() => true, () => false);

export type Pull = { number: number; head: { sha: string }; base: { sha: string } };
export type PushActivity = { ref: string; before: string; after: string; activity_type: string; timestamp: string };

export type CorpusManifest = { version: 1; frozenAt: string; sources: string[]; snapshots: GateSnapshot[] };

const noCommit = /^0+$/;

/** The newest `limit` PRs by number, base and head as GitHub records them. */
export function prSnapshots(repo: string, pulls: Pull[], limit = 100): GateSnapshot[] {
  return [...pulls]
    .sort((a, b) => b.number - a.number)
    .slice(0, limit)
    .map((pull) => ({ id: `${repo.split("/")[1]}-pr-${pull.number}`, repo, kind: "pr", pr: pull.number, base: pull.base.sha, head: pull.head.sha }));
}

/** Push ranges to the default branch, newest first. A branch creation or deletion has no range. */
export function pushSnapshots(repo: string, activity: PushActivity[], branch = "main"): GateSnapshot[] {
  return activity
    .filter((entry) => entry.ref === `refs/heads/${branch}` && (entry.activity_type === "push" || entry.activity_type === "force_push"))
    .filter((entry) => !noCommit.test(entry.before) && !noCommit.test(entry.after))
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .map((entry) => ({ id: `${repo.split("/")[1]}-push-${entry.after.slice(0, 12)}`, repo, kind: "push", base: entry.before, head: entry.after }));
}

async function gh(path: string, dir: string): Promise<unknown[]> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
  const child = Bun.spawn(["gh", "api", "--paginate", "--slurp", path], { cwd: dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`gh api failed (${code}): ${stderr.trim()}`);
  return (JSON.parse(stdout) as unknown[][]).flat();
}

/** The bare store for `repo` under `dir`, cloned with every branch and every PR head. */
export function storeFor(dir: string, repo: string): string {
  return `${dir}/stores/${repo.replace("/", "__")}.git`;
}

const auth = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

async function fetchStore(dir: string, repo: string): Promise<string> {
  const store = storeFor(dir, repo);
  if (!(await exists(store))) {
    await mkdir(`${dir}/stores`, { recursive: true });
    await git([...auth, "clone", "-q", "--bare", `https://github.com/${repo}.git`, store], { cwd: dir });
  }
  await git([...auth, "fetch", "-q", "--no-tags", "origin", "+refs/heads/*:refs/heads/*", "+refs/pull/*/head:refs/pull/*/head"], {
    cwd: dir,
    env: { GIT_DIR: store },
  });
  return store;
}

async function fetchCommits(dir: string, repo: string, shas: string[]): Promise<void> {
  const env = { GIT_DIR: storeFor(dir, repo) };
  const listing = await git(["cat-file", "--batch-check=%(objecttype)"], { cwd: dir, env, input: shas.map((sha) => `${sha}^{commit}\n`).join("") });
  const missing = shas.filter((_, index) => listing.split("\n")[index] !== "commit");
  if (missing.length) await git([...auth, "fetch", "-q", "--no-tags", "origin", ...missing], { cwd: dir, env });
}

/** Keeps every snapshot's commits on a ref of their own, so no later fetch or gc can drop them. */
async function pinCommits(dir: string, snapshots: GateSnapshot[]): Promise<void> {
  for (const { id, repo, base, head } of snapshots) {
    const env = { GIT_DIR: storeFor(dir, repo) };
    await git(["update-ref", `refs/gate/${id}/base`, base], { cwd: dir, env });
    await git(["update-ref", `refs/gate/${id}/head`, head], { cwd: dir, env });
  }
}

/**
 * Freezes the corpus into `<dir>/manifest.json`: the last `limit` PRs of each PR repo and the
 * recent push ranges of each push repo. Refuses to overwrite a frozen manifest.
 */
export async function buildCorpus(options: { dir: string; prRepos: string[]; pushRepos: string[]; limit?: number }): Promise<CorpusManifest> {
  const manifestPath = `${options.dir}/manifest.json`;
  if (await exists(manifestPath)) throw new Error(`${manifestPath} is frozen; move it away to build a new corpus`);
  await mkdir(options.dir, { recursive: true });
  const snapshots: GateSnapshot[] = [];
  for (const repo of options.prRepos) {
    const pulls = (await gh(`repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=100`, options.dir)) as Pull[];
    snapshots.push(...prSnapshots(repo, pulls, options.limit));
  }
  for (const repo of options.pushRepos) {
    snapshots.push(...pushSnapshots(repo, (await gh(`repos/${repo}/activity?per_page=100`, options.dir)) as PushActivity[]));
  }
  for (const repo of new Set(snapshots.map((snapshot) => snapshot.repo))) {
    await fetchStore(options.dir, repo);
    // A base whose branch was deleted, such as a stacked PR's, is on no ref, so it's fetched by SHA.
    const shas = [...new Set(snapshots.filter((snapshot) => snapshot.repo === repo).flatMap(({ base, head }) => [base, head]))];
    await fetchCommits(options.dir, repo, shas);
  }
  await pinCommits(options.dir, snapshots);
  const manifest: CorpusManifest = {
    version: 1,
    frozenAt: new Date().toISOString(),
    sources: [
      ...options.prRepos.map((repo) => `${repo}: the last ${options.limit ?? 100} PRs by number`),
      ...options.pushRepos.map((repo) => `${repo}: push ranges to main from the repository activity API`),
    ],
    snapshots,
  };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(manifestPath, text);
  await writeFile(`${manifestPath}.sha256`, `${sha256(text)}  manifest.json\n`);
  return manifest;
}

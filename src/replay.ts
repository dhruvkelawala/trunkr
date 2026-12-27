import { mkdir, rm } from "node:fs/promises";
import { StopReview, type Change, type ChangeSource, type Snapshot, type Sourced, type SourcedValue } from "./change.ts";
import type { CommitRevision, Edit, Forge, PullRequest, PullRequestHistory, Rename } from "./forge.ts";
import { changedPaths, git } from "./git.ts";

export type ReplayOptions = {
  forge: Forge;
  repo: string;
  pr: number;
  /** The reviewed commit. Without it, the PR's current head. */
  head?: string;
  /** The review time. Needs `head`. */
  at?: string;
  /** A base the caller has a record of, such as a saved review event. */
  base?: string;
  runDir: string;
};

const commitId = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
type BranchAtTime = { status: "found"; sha: string } | { status: "missing" | "too-new" };

/** Why these replay inputs can't be used, or null when they can. */
export function replayInputError({ head, at, base }: { head?: string | undefined; at?: string | undefined; base?: string | undefined }): string | null {
  if (at !== undefined && head === undefined) return "--at needs --head";
  if (at !== undefined && Number.isNaN(Date.parse(at))) return `--at ${at} is not a time`;
  for (const sha of [head, base]) {
    if (sha !== undefined && !commitId.test(sha)) return `${sha} is not a full commit id`;
  }
  return null;
}
const time = (iso: string) => Date.parse(iso);

/** The value of a renamed field at `at`. Ported from Lakitu's replay-context. */
function valueAt(changes: Rename[], at: string, current: string): string {
  const sorted = [...changes].sort((a, b) => time(a.at) - time(b.at));
  const applied = sorted.filter((change) => time(change.at) <= time(at));
  return applied.at(-1)?.after ?? sorted[0]?.before ?? current;
}

function titleAt(pr: PullRequest, history: PullRequestHistory, at: string, opened: boolean): Sourced<string> {
  if (!opened) return { value: null, provenance: "unavailable", how: `the PR was opened at ${pr.createdAt}, after the replay time` };
  if (!history.renames.length) return { value: pr.title, provenance: "exact", how: "never renamed" };
  return { value: valueAt(history.renames, at, pr.title), provenance: "exact", how: "title rename history" };
}

/** GitHub keeps every version of the description, the one it was opened with being the oldest. */
function bodyAt(pr: PullRequest, edits: Edit[], at: string, opened: boolean): Sourced<string> {
  if (!opened) return { value: null, provenance: "unavailable", how: `the PR was opened at ${pr.createdAt}, after the replay time` };
  if (!edits.length) return { value: pr.body, provenance: "exact", how: "never edited" };
  const sorted = [...edits].sort((a, b) => time(a.at) - time(b.at));
  const version = sorted.findLast((edit) => time(edit.at) <= time(at)) ?? sorted[0];
  if (version?.text == null || edits.some((edit) => edit.deleted || edit.text === null)) {
    return { value: null, provenance: "unavailable", how: "the description's edit history has deleted entries" };
  }
  return { value: version.text, provenance: "exact", how: "description edit history" };
}

/** The PR's title and description as they were at `at`, each with where it came from. */
export function prTextAt(pr: PullRequest, history: PullRequestHistory, at: string): { title: Sourced<string>; body: Sourced<string> } {
  const opened = time(pr.createdAt) <= time(at);
  return { title: titleAt(pr, history, at, opened), body: bodyAt(pr, history.edits, at, opened) };
}

function promptText(title: Sourced<string>, body: Sourced<string>): Change["text"] {
  const parts = [
    ...(title.value !== null ? [`Title: ${title.value}`] : []),
    ...(body.value !== null ? [`Description:\n${body.value}`] : []),
  ];
  return { body: parts.join("\n\n"), origin: parts.length ? "exact" : "unavailable" };
}

/**
 * A past PR as it was at a given time. GitHub's history is fetched into a scratch repository
 * that is deleted before review; the review reads a fresh store holding only the base and
 * head commits and their ancestors, so later commits can't be read.
 */
export function replay(options: ReplayOptions): ChangeSource {
  const { forge, repo, pr, runDir } = options;
  const historyDir = `${runDir}/history`;
  const storeDir = `${runDir}/git`;
  let abandoned = false;
  let building: Promise<Change> | null = null;
  let signal: AbortSignal | undefined;
  const remote = () => forge.gitRemote(repo);
  const stillWanted = () => {
    if (abandoned) throw new Error("the replay was abandoned");
  };
  const inRepo = (dir: string, args: string[], extra: Record<string, string> = {}, allowExit?: number[]) => {
    stillWanted();
    return git(args, {
      cwd: runDir, env: { GIT_DIR: dir, ...extra }, ...(signal ? { signal } : {}), ...(allowExit ? { allowExit } : {}),
    }).then((text) => text.trim());
  };
  const inHistory = (args: string[]) => inRepo(historyDir, args);
  const fetchHistory = (refspecs: string[]) => {
    const { url, env } = remote();
    return inRepo(historyDir, ["fetch", "-q", "--no-tags", "--no-auto-maintenance", url, ...refspecs], env);
  };
  const initBare = async (dir: string) => {
    stillWanted();
    await git(["init", "-q", "--bare", "--initial-branch=trunkr", dir], { cwd: runDir });
    await inRepo(dir, ["config", "core.hooksPath", "/dev/null"]);
  };

  async function fetchHead(sha: string): Promise<string> {
    try {
      await fetchHistory([`+${sha}:refs/trunkr/head`]);
      return await inHistory(["rev-parse", "--verify", "refs/trunkr/head^{commit}"]);
    } catch (error) {
      throw new Error(`head ${sha} could not be fetched from ${repo}: ${(error as Error).message}`);
    }
  }

  async function fetchBase(sha: string): Promise<void> {
    try {
      await fetchHistory([`+${sha}:refs/trunkr/base`]);
    } catch (error) {
      throw new Error(`base ${sha} could not be fetched from ${repo}: ${(error as Error).message}`);
    }
  }

  async function branchAtTime(ref: string, at: string): Promise<BranchAtTime> {
    const history = (revision: CommitRevision) => {
      stillWanted();
      return forge.commitHistory(repo, revision, signal);
    };
    const branch = await history({ ref });
    if (!branch) return { status: "missing" };

    let commits = new Map(branch.commits.map((commit) => [commit.sha, commit]));
    const visited = new Set<string>();
    const cutoff = time(at);
    let sha: string | null = branch.tip;
    while (sha !== null) {
      if (visited.has(sha)) throw new Error(`a first-parent cycle was returned for ${repo} at ${sha}`);
      let commit = commits.get(sha);
      if (!commit) {
        const next = await history({ sha });
        commits = new Map(next?.commits.map((entry) => [entry.sha, entry]));
        commit = commits.get(sha);
        if (!commit) throw new Error(`no commit metadata was returned for ${repo} at ${sha}`);
      }
      const committed = time(commit.committedAt);
      if (!Number.isFinite(committed)) throw new Error(`no commit date was returned for ${repo} at ${sha}`);
      if (committed <= cutoff) return { status: "found", sha };
      visited.add(sha);
      sha = commit.firstParent;
    }
    return { status: "too-new" };
  }

  async function stackBase(ref: string, head: string, at: string): Promise<string | undefined> {
    const candidates = new Set<string>();
    for (const sha of await forge.stackHeads(repo, ref, at, signal)) {
      if (!commitId.test(sha)) throw new Error("GitHub returned an invalid stack head");
      const have = await inHistory(["cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false);
      if (!have) {
        try {
          await fetchHistory([sha]);
        } catch (error) {
          if (/not our ref|unadvertised object/i.test(String(error))) continue;
          throw error;
        }
      }
      const bases = await inRepo(historyDir, ["merge-base", "--all", head, sha], {}, [1]);
      for (const base of bases.split("\n")) {
        if (base && base !== head) candidates.add(base);
      }
    }
    if (!candidates.size) return undefined;
    // Discard ancestors of other candidates. Only a single remaining tip identifies the layer.
    const tips = (await inHistory(["merge-base", "--independent", ...candidates])).split("\n");
    if (tips.length > 1) throw new StopReview(`the deleted branch ${ref} has multiple possible stack bases; pass --base`);
    return tips[0];
  }

  async function inferBase(pull: PullRequest, history: PullRequestHistory, head: string, at: string): Promise<SourcedValue<string>> {
    const ref = valueAt(history.baseChanges, at, pull.baseRefName);
    const historical = await branchAtTime(ref, at);
    if (historical.status === "found") {
      if (!commitId.test(historical.sha)) throw new Error(`the historical base of ${ref} is not a full commit id`);
      await fetchBase(historical.sha);
      return {
        value: historical.sha,
        provenance: "inferred",
        how: `branch-at-time: the last first-parent commit on ${ref} committed at or before ${at}`,
      };
    }
    if (historical.status === "missing") {
      const stacked = await stackBase(ref, head, at);
      if (stacked) return { value: stacked, provenance: "inferred", how: `stack-merge-base: closest ancestor shared with the lower PR from ${ref}` };
    }
    const why = historical.status === "missing" ? `${ref} no longer exists` : `${ref} has no commit at or before ${at}`;
    try {
      await fetchHistory([`+${pull.baseRefOid}:refs/trunkr/current-base`]);
      const mergeBase = await inHistory(["merge-base", head, "refs/trunkr/current-base"]);
      return {
        value: mergeBase,
        provenance: "inferred",
        how: `merge-base: ${why}, so the merge base of the head and the PR's current base ${pull.baseRefOid.slice(0, 12)}, computed at replay time`,
      };
    } catch (error) {
      throw new StopReview(`the base can't be resolved (${why}): ${(error as Error).message}`);
    }
  }

  async function build(): Promise<Change> {
    const invalid = replayInputError(options);
    if (invalid) throw new Error(invalid);
    const pull = await forge.getPullRequest(repo, pr, signal);
    const history = await forge.pullRequestHistory(repo, pr, signal);

    stillWanted();
    await mkdir(runDir, { recursive: true });
    await initBare(historyDir);
    const head = await fetchHead(options.head ?? pull.headRefOid);

    let at: SourcedValue<string>;
    if (options.at !== undefined) {
      at = { value: new Date(options.at).toISOString(), provenance: "exact", how: "--at" };
    } else {
      const committed = await inHistory(["show", "-s", "--format=%cI", head]);
      at = {
        value: new Date(Math.max(time(committed), time(pull.createdAt))).toISOString(),
        provenance: "inferred",
        how: "the later of the head's commit time and the PR's creation",
      };
    }
    const when = at.value;

    let base: SourcedValue<string>;
    if (options.base !== undefined) {
      await fetchBase(options.base);
      base = { value: options.base, provenance: "exact", how: "--base" };
    } else {
      base = await inferBase(pull, history, head, when);
    }
    const baseSha = base.value;
    // A base that already holds the head (a merged PR replayed too late, or such a --base) would review nothing.
    if (await inHistory(["merge-base", "--is-ancestor", head, baseSha]).then(() => true, () => false)) {
      throw new StopReview(
        options.base === undefined
          ? `the inferred base already contains the head, so there is nothing to review; pass --base, or --head with --at (${base.how})`
          : "the base already contains the head, so there is nothing to review",
      );
    }
    await inHistory(["update-ref", "refs/trunkr/base", baseSha]);

    await initBare(storeDir);
    await inRepo(storeDir, ["fetch", "-q", "--no-tags", "--no-auto-maintenance", historyDir, "+refs/trunkr/head:refs/trunkr/head", "+refs/trunkr/base:refs/trunkr/base"]);
    await rm(historyDir, { recursive: true, force: true });

    const mergeBase = await inRepo(storeDir, ["merge-base", baseSha, head]);
    const { title, body } = prTextAt(pull, history, when);
    const caller = "named by the caller";
    const snapshot: Snapshot = {
      repo: { value: repo, provenance: "exact", how: caller },
      pr: { value: pr, provenance: "exact", how: caller },
      at,
      head: { value: head, provenance: "exact", how: options.head === undefined ? "the PR's current head" : "--head" },
      base,
      title,
      body,
    };
    return {
      repo,
      checkout: null,
      policyCommit: baseSha,
      base: baseSha,
      head,
      mergeBase,
      paths: await changedPaths(mergeBase, head, { cwd: runDir, env: { GIT_DIR: storeDir, GIT_ATTR_SOURCE: baseSha } }),
      text: promptText(title, body),
      git: { GIT_DIR: storeDir, GIT_ATTR_SOURCE: baseSha },
      snapshot,
    };
  }

  return {
    resolve(abort) {
      signal = abort;
      building = build();
      return building;
    },
    async dispose() {
      abandoned = true;
      await building?.catch(() => {});
      await rm(historyDir, { recursive: true, force: true });
      await rm(storeDir, { recursive: true, force: true });
    },
  };
}

import { StopReview, type Change, type ChangeSource } from "./change.ts";
import type { LivePullReader } from "./forge.ts";
import { changedPaths, git } from "./git.ts";

export type PrTarget = { repo: string; number: number; head: string };

export const isGitHubSha = (sha: unknown): sha is string => typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha);

/** Refuses a queued run when the live PR no longer matches its event or eligibility. */
export async function currentPull(forge: LivePullReader, target: PrTarget, reviewDrafts: boolean, signal?: AbortSignal) {
  const pr = await forge.getLivePullRequest(target.repo, target.number, signal);
  const repo = target.repo.toLowerCase();
  if (pr.state !== "open") throw new StopReview("the pull request is no longer open");
  if (pr.headRepo?.toLowerCase() !== repo || pr.baseRepo?.toLowerCase() !== repo) {
    throw new StopReview("the head and base must be in the same repository");
  }
  if (pr.authorType === "Bot" || !pr.authorType) throw new StopReview("the PR author is a bot or unavailable");
  if (pr.draft && !reviewDrafts) throw new StopReview("the pull request is a draft");
  if (!isGitHubSha(pr.headRefOid) || !isGitHubSha(pr.baseRefOid)) throw new Error("GitHub returned an invalid PR commit SHA");
  if (pr.headRefOid !== target.head) throw new StopReview("the pull request head has moved");
  return pr;
}

/** Reads the live PR from a full checkout pinned to the event's head. */
export function pullRequest({ target, checkout, forge, reviewDrafts = false }: {
  target: PrTarget;
  checkout: string;
  forge: LivePullReader;
  reviewDrafts?: boolean;
}): ChangeSource & { readonly reviewed: Change | null } {
  let reviewed: Change | null = null;
  return {
    get reviewed() {
      return reviewed;
    },
    async resolve(signal) {
      const pr = await currentPull(forge, target, reviewDrafts, signal);
      const base = pr.baseRefOid;
      const head = target.head;
      const options = { cwd: checkout, env: { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" }, ...(signal ? { signal } : {}) };
      const [checkedOut, gitDir, shallow, partial] = await Promise.all([
        git(["rev-parse", "HEAD"], options),
        git(["rev-parse", "--absolute-git-dir"], options),
        git(["rev-parse", "--is-shallow-repository"], options),
        git(["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"], { ...options, allowExit: [1] }),
      ]);
      if (checkedOut.trim() !== head) throw new Error("the checkout is at a different commit from the pull request head");
      if (shallow.trim() !== "false") throw new Error("PR review needs a full checkout (fetch-depth: 0)");
      if (partial.trim()) throw new Error("PR review needs a full checkout without a partial clone filter");
      const prGit = { GIT_DIR: gitDir.trim(), GIT_ATTR_SOURCE: base };
      const atBase = { ...options, env: { ...options.env, ...prGit } };
      const mergeBase = (await git(["merge-base", base, head], atBase)).trim();
      const paths = await changedPaths(mergeBase, head, atBase);
      reviewed = {
        repo: target.repo, checkout, head, base, mergeBase, policyCommit: base, git: prGit, paths,
        ...(paths.length && paths.every(({ status }) => status === "D") ? { reviewDeletedFiles: true } : {}),
        text: { body: [pr.title, pr.body].filter(Boolean).join("\n\n"), origin: "exact" },
      };
      return reviewed;
    },
    async dispose() {},
  };
}

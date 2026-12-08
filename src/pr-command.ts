import { appendFile } from "node:fs/promises";
import { StopReview } from "./change.ts";
import { isGitHubSha, type PrTarget } from "./pull-request.ts";

type Env = Record<string, string | undefined>;

type PullEvent = {
  number?: number;
  sender?: { type?: string } | null;
  pull_request?: {
    draft?: boolean;
    user?: { type?: string } | null;
    head?: { repo?: { full_name?: string } | null; sha?: string };
    base?: { repo?: { full_name?: string } | null };
  };
};

/** The workflow's event pins the head and identifies its sender. GitHub supplies the live PR separately. */
export async function prEvent(env: Env): Promise<PrTarget> {
  if (env.GITHUB_EVENT_NAME !== "pull_request" || env.TRUNKR_ENABLED?.toLowerCase() === "false") throw new StopReview("PR review is disabled for this event");
  const repo = env.GITHUB_REPOSITORY;
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath || !repo) throw new Error("GitHub Actions did not supply the PR event");
  const { number, sender, pull_request: pull } = await Bun.file(eventPath).json() as PullEvent;
  const head = pull?.head?.sha;
  if (!isGitHubSha(head) || number === undefined || !Number.isSafeInteger(number) || number < 1) throw new Error("invalid pull request event");
  if (pull?.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() || pull.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    throw new StopReview("the head and base must be in the same repository");
  }
  if (!sender?.type || sender.type === "Bot" || !pull.user?.type || pull.user.type === "Bot") throw new StopReview("the PR author or sender is a bot or unavailable");
  if (pull.draft && env.TRUNKR_REVIEW_DRAFTS !== "true") throw new StopReview("the pull request is a draft");
  return { repo, number, head };
}

/** Leaves time for publishing or reporting failure before Actions kills the job. */
export function prDeadline(value: string | undefined, jobStartedAt: string | undefined): number {
  const minutes = value === undefined ? 60 : Number(value);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new Error("timeout-minutes must be a whole number from 1 to 60");
  const started = Number(jobStartedAt);
  const elapsed = Number.isSafeInteger(started) && started > 0 ? Math.max(0, Date.now() - started * 1_000) : 0;
  return Math.max(0, (minutes - Math.min(5, minutes / 2)) * 60_000 - elapsed);
}

export async function appendPrSummary(env: Env, text: string): Promise<void> {
  if (!env.GITHUB_STEP_SUMMARY) throw new Error("GITHUB_STEP_SUMMARY is unavailable");
  await appendFile(env.GITHUB_STEP_SUMMARY, text.endsWith("\n") ? text : `${text}\n`);
}

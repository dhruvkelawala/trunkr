import { StopReview } from "./change.ts";
import { GitHubRequestError, retryGitHub } from "./forge.ts";

type Env = Record<string, string | undefined>;
type Event = {
  sender?: { type?: string };
  repository?: { full_name?: string; default_branch?: string };
  deleted?: boolean;
};

export async function pushEvent(env: Env) {
  const repo = env.GITHUB_REPOSITORY;
  if (!repo || !env.GITHUB_EVENT_PATH) throw Error("GitHub Actions did not supply the push event");
  const event = await Bun.file(env.GITHUB_EVENT_PATH).json() as Event;
  const branch = event.repository?.default_branch;
  const dispatch = env.GITHUB_EVENT_NAME === "workflow_dispatch";
  if ((!dispatch && (env.GITHUB_EVENT_NAME !== "push" || event.deleted !== false)) ||
      env.TRUNKR_ENABLED?.toLowerCase() === "false" || !event.sender?.type || event.sender.type === "Bot" ||
      event.repository?.full_name?.toLowerCase() !== repo.toLowerCase() || !branch || env.GITHUB_REF !== `refs/heads/${branch}`) {
    throw new StopReview("push review is disabled for this event");
  }
  const enroll = dispatch && env.TRUNKR_ENROLL === "true";
  return { repo, branch, enrolled: env.TRUNKR_ENROLLED === "true", enroll, reset: enroll && env.TRUNKR_RESET === "true" };
}

/** Check suites belong to the App. Issues and comments belong to its distinct Bot account. */
export async function pushIdentity(api: string, token: string, slug: string, signal: AbortSignal) {
  const get = (path: string) => retryGitHub(async () => {
    const response = await fetch(`${api}/${path}`, {
      signal, redirect: "error", headers: { Authorization: `Bearer ${token}`, "User-Agent": "trunkr" },
    });
    if (!response.ok) throw new GitHubRequestError(`GitHub push identity lookup failed (${response.status})`, response.status);
    return response.json() as Promise<{ id: number; slug?: string; login?: string; type?: string }>;
  }, signal);
  const login = `${slug}[bot]`;
  const [app, bot] = await Promise.all([get("apps/" + encodeURIComponent(slug)), get("users/" + encodeURIComponent(login))]);
  if (app.slug !== slug || bot.type !== "Bot" || bot.login !== login) throw Error("GitHub did not verify trunkr's push identity");
  return { appId: app.id, botId: bot.id, login };
}

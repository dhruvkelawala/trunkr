import { githubForge, GitHubRequestError, retryGitHub } from "./forge.ts";
import { githubPrForge } from "./pr-forge.ts";
import { zipLimit, type Artifact } from "./verdict-evidence.ts";

export type Job = { conclusion: string | null; labels: string[]; steps?: { name: string; conclusion: string | null }[] };
export type WorkflowRun = {
  run_attempt: number;
  referenced_workflows?: { path: string; sha: string; ref?: string }[];
};
type Branch = { repo: { full_name: string } | null };
type Pull = { number: number; state: string; head: Branch & { sha: string }; base: Branch };
type Context = {
  repo: string; apiUrl: string; gitUrl: string; appSlug: string;
  token: string; appToken: string; checkName: string; fetch?: typeof fetch;
};

async function boundedZip(response: Response) {
  if (response.status === 410) return null;
  if (!response.ok || !response.body) throw new GitHubRequestError("artifact download failed", response.status);
  const reader = response.body.getReader();
  const zip = new Uint8Array(zipLimit);
  let used = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || !value) return zip.subarray(0, used);
    if (used + value.length > zipLimit) {
      await reader.cancel();
      return null;
    }
    zip.set(value, used);
    used += value.length;
  }
}

/** The Actions token only reads run data and git. PRs and checks belong to the App. */
export function verdictForge({ repo, apiUrl, gitUrl, appSlug, token, appToken, checkName, fetch = globalThis.fetch }: Context, signal: AbortSignal) {
  const root = `${apiUrl}/repos/${repo}`;
  const headers = (key: string) => ({ Authorization: `Bearer ${key}`, "User-Agent": "trunkr", "Accept": "application/vnd.github+json" });
  const reader = githubForge({ token: appToken, apiUrl, fetch });
  async function get<T>(path: string, key: string): Promise<T> {
    return retryGitHub(async () => {
      const response = await fetch(root + path, { headers: headers(key), signal, redirect: "error" });
      if (!response.ok) throw new GitHubRequestError(`GitHub GET ${path} failed (${response.status})`, response.status);
      return await response.json() as T;
    }, signal);
  }
  async function artifacts(id: number) {
    const items: Artifact[] = [];
    for (let page = 1; ; page++) {
      const result = await get<{ artifacts: Artifact[]; total_count: number }>(
        `/actions/runs/${id}/artifacts?per_page=100&page=${page}`, token);
      items.push(...result.artifacts);
      if (items.length === result.total_count) return items;
      if (!result.artifacts.length || !(items.length < result.total_count)) throw new Error("incomplete GitHub artifacts list");
    }
  }
  return {
    remote: githubForge({ token, gitUrl }).gitRemote(repo),
    runAttempt: (id: number, attempt: number) => get<WorkflowRun>(`/actions/runs/${id}/attempts/${attempt}`, token),
    async defaultBranch() {
      const info = await get<{ default_branch: string }>("", token);
      if (!info.default_branch) throw new Error("missing default branch");
      return info.default_branch;
    },
    async tip(branch: string) {
      const path = branch.split("/").map(encodeURIComponent).join("/");
      const ref = await get<{ ref: string; object: { type: string; sha: string } }>(`/git/ref/heads/${path}`, token);
      if (ref.ref !== "refs/heads/" + branch || ref.object.type !== "commit") throw new Error("invalid base ref");
      return ref.object.sha;
    },
    async associated(head: string) {
      const numbers: number[] = [];
      for (let page = 1; ; page++) {
        const pulls = await get<Pull[]>(`/commits/${head}/pulls?per_page=100&page=${page}`, appToken);
        for (const pull of pulls) {
          if (pull.state === "open" && pull.head.sha === head &&
              pull.head.repo?.full_name === repo && pull.base.repo?.full_name === repo) numbers.push(pull.number);
        }
        if (pulls.length < 100) return numbers;
      }
    },
    async live(number: number) {
      const pull = await retryGitHub(() => reader.getLivePullRequest(repo, number, signal), signal);
      return pull.state === "open" && pull.headRepo === repo && pull.baseRepo === repo ? pull : null;
    },
    pr: (number: number) => githubPrForge({ target: { number, repo }, token: appToken, apiUrl, appSlug, fetch }),
    async verificationJob(id: number, attempt: number) {
      const jobs = (n: number) => get<{ total_count: number; jobs: Job[] }>(
        `/actions/runs/${id}/attempts/${n}/jobs?per_page=1`, token);
      const current = await jobs(attempt);
      if (current.total_count !== 1 || current.jobs.length !== 1) return null;
      // Re-running only failed jobs can leave the original workflow's other jobs out of this attempt.
      if (attempt > 1 && (await jobs(1)).total_count !== 1) return null;
      return current.jobs[0] ?? null;
    },
    artifacts,
    download: (id: number) => retryGitHub(async () => {
      const response = await fetch(`${root}/actions/artifacts/${id}/zip`, { headers: headers(token), signal, redirect: "manual" });
      if (response.status !== 302) return boundedZip(response);
      // The signed storage URL is a different origin. Never send it either token.
      const location = response.headers.get("location");
      if (!location?.startsWith("https://")) throw new Error("invalid artifact redirect");
      try {
        return await boundedZip(await fetch(location, { signal, redirect: "error" }));
      } catch (error) {
        if (error instanceof GitHubRequestError) throw error;
        // Transport errors may include the signed URL.
        throw new Error("artifact download failed");
      }
    }, signal),
    async check(head: string, success: boolean, title: string, summary: string, id?: number) {
      const response = await fetch(root + "/check-runs" + (id ? "/" + id : ""), {
        method: id ? "PATCH" : "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { ...headers(appToken), "Content-Type": "application/json" },
        body: JSON.stringify({
          name: checkName, ...(!id && { head_sha: head }), status: "completed", conclusion: success ? "success" : "failure",
          output: { title, summary },
        }),
      });
      if (!response.ok) throw new GitHubRequestError("GitHub check write failed", response.status);
      return (await response.json() as { id: number }).id;
    },
  };
}

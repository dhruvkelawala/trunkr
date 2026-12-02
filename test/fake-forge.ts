import type { Forge, GitRemote, PullRequest, PullRequestHistory } from "../src/forge.ts";

type Request = { method: string; path: string; authorization: string | null; query: string | null };

/**
 * A fake api.github.com for the real client: one pull request over REST, and its edit and
 * timeline history over GraphQL, served one page per entry. `status` fails every request.
 */
export function fakeGitHub(script: {
  status?: number;
  pull?: object;
  edits?: object[][];
  timeline?: object[][];
}): { fetch: typeof fetch; requests: Request[] } {
  const requests: Request[] = [];
  const page = (pages: object[][] | undefined, cursor: string | null) => {
    const index = cursor === null ? 0 : Number(cursor);
    const hasNextPage = index + 1 < (pages?.length ?? 0);
    return { pageInfo: { hasNextPage, endCursor: hasNextPage ? String(index + 1) : null }, nodes: pages?.[index] ?? [] };
  };
  const fake = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const { pathname } = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(init.body) as { query: string; variables: { cursor: string | null } }) : null;
    requests.push({ method, path: pathname, authorization: init.headers?.Authorization ?? null, query: body?.query ?? null });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (script.status) return json(script.status, { message: "upstream failed" });
    if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(pathname)) return json(200, script.pull);
    if (method === "POST" && pathname === "/graphql" && body) {
      const cursor = body.variables.cursor ?? null;
      const pullRequest = body.query.includes("userContentEdits")
        ? { userContentEdits: page(script.edits, cursor) }
        : { timelineItems: page(script.timeline, cursor) };
      return json(200, { data: { repository: { pullRequest } } });
    }
    return json(404, { message: "Not Found" });
  };
  return { fetch: fake as unknown as typeof fetch, requests };
}

export type FakeForge = Forge & { calls: string[] };

/** An in-memory forge. `remote` is a local git repository standing in for github.com. */
export function fakeForge(script: {
  remote: string;
  pull: PullRequest;
  history?: Partial<PullRequestHistory>;
  env?: Record<string, string>;
  fail?: { getPullRequest?: Error; pullRequestHistory?: Error };
}): FakeForge {
  const calls: string[] = [];
  return {
    calls,
    async getPullRequest(repo, number) {
      calls.push(`getPullRequest ${repo}#${number}`);
      if (script.fail?.getPullRequest) throw script.fail.getPullRequest;
      return { ...script.pull };
    },
    async pullRequestHistory(repo, number) {
      calls.push(`pullRequestHistory ${repo}#${number}`);
      if (script.fail?.pullRequestHistory) throw script.fail.pullRequestHistory;
      return { edits: [], renames: [], baseChanges: [], ...script.history };
    },
    gitRemote(repo): GitRemote {
      calls.push(`gitRemote ${repo}`);
      return { url: script.remote, env: { ...script.env } };
    },
  };
}

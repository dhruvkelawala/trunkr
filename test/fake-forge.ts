import { mkdir } from "node:fs/promises";
import type { Forge, PullRequest, PullRequestHistory } from "../src/forge.ts";
import { run, tempDir, testEnv } from "./support.ts";

type Request = { method: string; url: string; path: string; authorization: string | null; query: string | null };

/**
 * A fake api.github.com for the real client with REST pull requests and GraphQL history.
 * `status` fails every request.
 */
export function fakeGitHub(script: {
  status?: number;
  pull?: object;
  graphqlPath?: string;
  graphqlError?: string;
  edits?: object[][];
  timeline?: object[][];
  branches?: Record<string, object>;
  commits?: Record<string, object>;
  stackedPulls?: Record<string, object[]>;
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
    const body = init.body ? (JSON.parse(init.body) as { query: string; variables: { cursor?: string | null; ref?: string; sha?: string; branch?: string } }) : null;
    requests.push({ method, url, path: pathname, authorization: init.headers?.Authorization ?? null, query: body?.query ?? null });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (script.status) return json(script.status, { message: "upstream failed" });
    if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(pathname)) return json(200, script.pull);
    if (method === "POST" && pathname === (script.graphqlPath ?? "/graphql") && body) {
      if (script.graphqlError) return json(200, { errors: [{ message: script.graphqlError }] });
      const { ref, sha, branch } = body.variables;
      if (branch !== undefined) return json(200, { data: { repository: { pullRequests: { nodes: script.stackedPulls?.[branch] ?? [] } } } });
      if (ref !== undefined) {
        const target = script.branches?.[ref];
        return json(200, { data: { repository: { ref: target ? { target } : null } } });
      }
      if (sha !== undefined) return json(200, { data: { repository: { object: script.commits?.[sha] ?? null } } });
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

export function commitLink(oid: string, committedDate: string, firstParent?: string) {
  return { oid, committedDate, parents: { nodes: firstParent === undefined ? [] : [{ oid: firstParent }] } };
}

/** An in-memory forge. `remote` is a local git repository standing in for github.com. */
export function fakeForge(script: {
  remote: string;
  pull: PullRequest;
  history?: Partial<PullRequestHistory>;
  env?: Record<string, string>;
  historyError?: Error;
}): Forge {
  return {
    async getPullRequest() {
      return { ...script.pull };
    },
    async pullRequestHistory() {
      if (script.historyError) throw script.historyError;
      return { edits: [], renames: [], baseChanges: [], ...script.history };
    },
    async commitHistory(_repo, revision) {
      const options = { cwd: script.remote, env: testEnv };
      const branch = "ref" in revision;
      const start = branch ? `refs/heads/${revision.ref}` : revision.sha;
      const { code, stdout } = await run(["git", "log", "-100", "--format=%H%x09%cI%x09%P", start], { ...options, allowFailure: branch });
      if (code !== 0) return null;
      const commits = stdout.trimEnd().split("\n").map((line) => {
        const [sha = "", committedAt = "", parents = ""] = line.split("\t");
        return { sha, committedAt, firstParent: parents.split(" ", 1)[0] || null };
      });
      return { tip: commits[0]!.sha, commits };
    },
    async stackHeads() {
      return [];
    },
    gitRemote() {
      return { url: script.remote, env: { ...script.env } };
    },
  };
}

/**
 * A stand-in for github.com: `main` and a PR branch `feature`, each of which moves on after
 * the review time 2026-11-12. It serves any commit by SHA, as GitHub does.
 */
export async function pastPullRequest(dir?: string) {
  dir ??= `${await tempDir()}/remote`;
  const at = (date: string) => ({ ...testEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  const sh = async (args: string[], date = "2026-11-10T10:00:00Z") => (await run(["git", ...args], { cwd: dir as string, env: at(date) })).stdout.trim();
  const commit = async (file: string, date: string) => {
    await Bun.write(`${dir}/${file}`, `${file}\n`);
    await sh(["add", file], date);
    await sh(["commit", "-q", "-m", file], date);
    return sh(["rev-parse", "HEAD"], date);
  };
  await mkdir(dir, { recursive: true });
  await run(["git", "init", "-q", "--initial-branch=main", dir], { cwd: "/", env: testEnv });
  await sh(["config", "uploadpack.allowAnySHA1InWant", "true"]);
  const base = await commit("base.txt", "2026-11-10T10:00:00Z");
  await sh(["checkout", "-q", "-b", "feature"]);
  const head = await commit("feature.txt", "2026-11-11T10:00:00Z");
  const laterHead = await commit("later-feature.txt", "2026-11-14T10:00:00Z");
  await sh(["checkout", "-q", "main"]);
  const laterBase = await commit("later-base.txt", "2026-11-13T10:00:00Z");
  const pull: PullRequest = {
    title: "Current title",
    body: "current body",
    createdAt: "2026-11-11T09:00:00Z",
    baseRefName: "main",
    baseRefOid: laterBase,
    headRefOid: laterHead,
  };
  const history: PullRequestHistory = {
    edits: [
      { at: "2026-11-13T10:00:00Z", text: "current body", deleted: false },
      { at: "2026-11-11T09:00:00Z", text: "as opened", deleted: false },
    ],
    renames: [{ at: "2026-11-13T10:00:00Z", before: "First title", after: "Current title" }],
    baseChanges: [],
  };
  return { dir, sh, commit, base, head, laterBase, laterHead, pull, history };
}

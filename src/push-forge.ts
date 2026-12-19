import type { StateRecord } from "./findings.ts";
import { githubForge, GitHubRequestError, type GitRemote } from "./forge.ts";
import { isGitHubSha } from "./pull-request.ts";

export type PushCheck = {
  id: string;
  sha: string;
  appId: number;
  externalId: string | null;
  text: string | null;
  startedAt: string | null;
};
export type PushIssue = StateRecord & { comments: (StateRecord & { id: number })[] };

/** Read-only and scoped to one repository. The authenticated remote is only used outside the sandbox. */
export interface PushForge {
  appId: number;
  botId: number;
  remote: GitRemote;
  checks(shas: string[], signal?: AbortSignal): Promise<PushCheck[]>;
  mirror(signal?: AbortSignal): Promise<PushIssue | null>;
}

type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
type Run = Omit<PushCheck, "appId" | "sha"> & { name: string };
type Suite = { id: string; app: { databaseId: number } | null; checkRuns: Page<Run> };
type Commit = { oid: string; checkSuites: Page<Suite> };
type Actor = { __typename: string; databaseId?: number | null };
type Post = { body: string; author: Actor | null; editor: Actor | null; lastEditedAt: string | null };

const pagination = "pageInfo { hasNextPage endCursor }";
const actor = "__typename ... on Bot { databaseId }";
const fields = `body author { ${actor} } editor { ${actor} } lastEditedAt`;
const issues = `query($owner: String!, $name: String!, $label: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issues(first: 100, after: $cursor, labels: [$label], states: [OPEN, CLOSED], orderBy: {field: CREATED_AT, direction: DESC}) {
      ${pagination} nodes { id ${fields} }
    }
  }
}`;
const comments = `query($id: ID!, $cursor: String) {
  node(id: $id) { ... on Issue {
    comments(first: 100, after: $cursor) { ${pagination} nodes { fullDatabaseId ${fields} } }
  } }
}`;
const runs = (args: string) => `checkRuns(${args}, filterBy: {checkType: ALL, checkName: $check}) {
  ${pagination} nodes { id name startedAt externalId text }
}`;
const moreRuns = `query($id: ID!, $check: String!, $cursor: String) {
  node(id: $id) { ... on CheckSuite { ${runs("first: 100, after: $cursor")} } }
}`;

function suites(shas: string[]) {
  if (!shas.length || shas.length > 100 || !shas.every(isGitHubSha)) throw new Error("invalid push check batch");
  return `query($owner: String!, $name: String!, $app: Int!, $check: String!, $cursor: String) {
    repository(owner: $owner, name: $name) {
      ${shas.map((sha, i) => `c${i}: object(oid: "${sha}") { ... on Commit {
        oid checkSuites(first: 5, after: $cursor, filterBy: {appId: $app}) {
          ${pagination} nodes { id app { databaseId } ${runs("first: 10")} }
        }
      } }`).join("\n")}
    }
  }`;
}

function next(page: Page<unknown>, previous: string | null) {
  const { hasNextPage, endCursor } = page.pageInfo;
  if (!hasNextPage) return null;
  if (!endCursor || previous === endCursor) throw new Error("GitHub did not advance push pagination");
  return endCursor;
}

function identity(actor: Actor | null) {
  return actor?.__typename === "Bot" ? actor.databaseId ?? null : null;
}

function post(item: Post): StateRecord {
  return {
    body: item.body, author: identity(item.author),
    editor: item.editor === null && item.lastEditedAt === null ? null : identity(item.editor) ?? -1,
  };
}

export function githubPushForge({ repo, appId, botId, token, checkName, label, fetch: fetchImpl = fetch }: {
  repo: string;
  appId: number;
  botId: number;
  token: string;
  checkName: string;
  label: string;
  fetch?: typeof fetch;
}): PushForge {
  if (![appId, botId].every((id) => Number.isSafeInteger(id) && id > 0)) throw new Error("invalid push identity");
  const remote = githubForge({ token }).gitRemote(repo);
  const [owner, name] = repo.split("/");
  async function graph<T>(query: string, variables: object, signal?: AbortSignal): Promise<T> {
    const response = await fetchImpl("https://api.github.com/graphql", {
      method: "POST", redirect: "error", ...(signal ? { signal } : {}),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "trunkr" },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw new GitHubRequestError("GitHub push query failed", response.status);
    const result = await response.json() as { data?: T; errors?: unknown[] };
    if (result.errors?.length || !result.data) throw new Error("GitHub push GraphQL returned errors");
    return result.data;
  }
  async function batch(shas: string[], cursor: string | null, signal?: AbortSignal) {
    const result = await graph<{ repository: Record<string, Commit> }>(suites(shas), { owner, name, app: appId, check: checkName, cursor }, signal);
    return shas.map((sha, i) => {
      const commit = result.repository?.[`c${i}`];
      if (commit?.oid !== sha) throw new Error("GitHub returned no matching push commit");
      return commit.checkSuites;
    });
  }

  return {
    remote, appId, botId,
    async checks(shas, signal) {
      const result: PushCheck[] = [];
      const first = await batch(shas, null, signal);
      for (const [index, sha] of shas.entries()) {
        let page = first[index]!;
        let cursor: string | null = null;
        for (;;) {
          for (const suite of page.nodes) {
            if (suite.app?.databaseId !== appId) continue;
            let checks = suite.checkRuns;
            let after: string | null = null;
            for (;;) {
              for (const check of checks.nodes) {
                if (check.name === checkName) result.push({ ...check, sha, appId });
              }
              after = next(checks, after);
              if (!after) break;
              const variables = { id: suite.id, check: checkName, cursor: after };
              checks = (await graph<{ node: { checkRuns: Page<Run> } }>(moreRuns, variables, signal)).node.checkRuns;
            }
          }
          cursor = next(page, cursor);
          if (!cursor) break;
          page = (await batch([sha], cursor, signal))[0]!;
        }
      }
      return result;
    },
    async mirror(signal) {
      let cursor: string | null = null;
      let issue: (Post & { id: string }) | undefined;
      do {
        const result = await graph<{ repository: { issues: Page<Post & { id: string }> } }>(issues, { owner, name, label, cursor }, signal);
        const page = result.repository.issues;
        issue = page.nodes.find((item) => identity(item.author) === botId);
        cursor = next(page, cursor);
      } while (!issue && cursor);
      if (!issue) return null;
      const mirror: PushIssue = { ...post(issue), comments: [] };
      cursor = null;
      do {
        const result = await graph<{ node: { comments: Page<Post & { fullDatabaseId: string }> } }>(comments, { id: issue.id, cursor }, signal);
        const page = result.node.comments;
        for (const comment of page.nodes) {
          const id = Number(comment.fullDatabaseId);
          if (Number.isSafeInteger(id) && id > 0) mirror.comments.push({ ...post(comment), id });
        }
        cursor = next(page, cursor);
      } while (cursor);
      return mirror;
    },
  };
}

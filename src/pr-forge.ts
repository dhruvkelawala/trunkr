import { GitHubRequestError, githubForge, type GitRemote, type LivePullReader } from "./forge.ts";
import type { StateRecord } from "./findings.ts";
import type { PrTarget } from "./pull-request.ts";

export type PrComment = StateRecord & { id: number };
export type CommandComment = {
  id: number;
  body: string;
  author: { login: string; databaseId: number };
  kind: "User" | "Bot";
  association: string;
  editor: number | null;
  at: string;
  url: string;
};
export type PrThread = { id: string; resolved: boolean; replies: boolean; root: PrComment | null };
export type InlineComment = {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  start_line?: number;
  start_side?: "LEFT" | "RIGHT";
  body: string;
};

export interface PrForge extends LivePullReader {
  /** Only a dedicated App can attest to a review that will skip model work. */
  readonly appIdentity?: boolean;
  gitRemote?(): GitRemote;
  identity(signal: AbortSignal): Promise<number>;
  summaries(signal: AbortSignal): Promise<PrComment[]>;
  commandComments(signal: AbortSignal): Promise<CommandComment[]>;
  issueExists(number: number, signal: AbortSignal): Promise<boolean>;
  threads(signal: AbortSignal): Promise<PrThread[]>;
  createReview(head: string, comments: InlineComment[], signal: AbortSignal): Promise<void>;
  writeSummary(id: number | null, body: string, signal: AbortSignal): Promise<void>;
  editFinding(id: number, body: string, signal: AbortSignal): Promise<void>;
  resolveThread(id: string, head: string, signal: AbortSignal): Promise<void>;
}

export class GitHubWriteError extends GitHubRequestError {
  constructor(status: number, operation: string) {
    super(`GitHub ${operation} failed (HTTP ${status})`, status);
  }
}

type Actor = { __typename: string; login: string; databaseId?: number | null };
type CommentNode = {
  fullDatabaseId: string | number | null;
  body: string;
  author: Actor | null;
  editor: Actor | null;
  lastEditedAt: string | null;
};
type ThreadNode = {
  id: string;
  isResolved: boolean;
  comments: { totalCount: number; nodes: CommentNode[] };
};
type Page<T> = { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: T[] };

const actorFields = `login __typename ... on Bot { databaseId }`;
const commentFields = `fullDatabaseId body lastEditedAt author { ${actorFields} } editor { ${actorFields} }`;
const pagination = `pageInfo { hasNextPage endCursor }`;
const query = (field: string, contents: string) => `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    ${field}(first: 100, after: $cursor) { ${pagination} nodes { ${contents} } }
  } }
}`;
const issueComments = query("comments", commentFields);
const commandActor = `${actorFields} ... on User { databaseId }`;
const commands = query("comments", `fullDatabaseId body url authorAssociation createdAt lastEditedAt
  author { ${commandActor} } editor { ${commandActor} }`);
type CommandNode = CommentNode & { authorAssociation: string; createdAt: string; url: string };
const reviewThreads = query("reviewThreads", `id isResolved comments(first: 1) { totalCount nodes { ${commentFields} } }`);
const resolveMutation = `mutation($thread: ID!, $head: String!) {
  resolveReviewThread(input: { threadId: $thread, clientMutationId: $head }) { thread { isResolved } }
}`;

/** The GitHub reads and writes this PR can make. The replay forge remains read-only. */
export function githubPrForge({ target, token, appSlug, gitUrl = "https://github.com", apiUrl = "https://api.github.com", graphqlUrl, fetch: fetchImpl = fetch }: {
  target: Pick<PrTarget, "repo" | "number">;
  token: string;
  appSlug?: string;
  apiUrl?: string;
  gitUrl?: string;
  graphqlUrl?: string;
  fetch?: typeof fetch;
}): PrForge {
  if (!/^[\w.-]+\/[\w.-]+$/.test(target.repo) || target.repo.includes("..")) throw new Error("invalid GitHub repository name");
  if (!Number.isSafeInteger(target.number) || target.number < 1) throw new Error("invalid pull request number");
  const [owner, name] = target.repo.split("/");
  const repository = `/repos/${target.repo}`;
  const pull = `${repository}/pulls/${target.number}`;
  const graphUrl = graphqlUrl ?? (/\/api\/v3\/?$/.test(apiUrl) ? apiUrl.replace(/\/api\/v3\/?$/, "/api/graphql") : `${apiUrl}/graphql`);
  if (new URL(graphUrl).origin !== new URL(apiUrl).origin) throw new Error("GitHub REST and GraphQL URLs name different origins");
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "trunkr",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const slug = appSlug ?? "github-actions";
  const login = `${slug}[bot]`;
  const reader = githubForge({ token, apiUrl, gitUrl, fetch: fetchImpl });
  let botId: number | undefined;

  async function request<T>(url: string, label: string, signal: AbortSignal, method: string, body?: unknown, write = false): Promise<T> {
    const response = await fetchImpl(url, {
      method, signal, redirect: "error",
      headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      if (write) throw new GitHubWriteError(response.status, label);
      throw new GitHubRequestError(`GitHub ${label} failed (HTTP ${response.status})`, response.status);
    }
    return response.json() as Promise<T>;
  }

  async function graph<T>(document: string, variables: object, signal: AbortSignal, write = false): Promise<T> {
    const result = await request<{ data?: T; errors?: unknown[] }>(graphUrl, write ? "thread resolve" : "GraphQL read", signal, "POST", { query: document, variables }, write);
    if (result.errors?.length || !result.data) throw new Error(`GitHub GraphQL ${write ? "could not resolve the thread" : "returned errors"}`);
    return result.data;
  }

  async function pages<T>(field: string, document: string, signal: AbortSignal): Promise<T[]> {
    const nodes: T[] = [];
    let cursor: string | null = null;
    for (;;) {
      const result: { repository: { pullRequest: Record<string, Page<T>> | null } | null } =
        await graph(document, { owner, name, number: target.number, cursor }, signal);
      const page = result.repository?.pullRequest?.[field];
      if (!page) throw new Error(`GitHub returned no PR ${field}`);
      nodes.push(...page.nodes);
      if (!page.pageInfo.hasNextPage) return nodes;
      const next = page.pageInfo.endCursor;
      if (!next || next === cursor) throw new Error(`GitHub did not advance PR ${field} pagination`);
      cursor = next;
    }
  }

  function actorId(actor: Actor | null): number | null {
    if (actor?.__typename !== "Bot" || (actor.login !== login && actor.login !== slug)) return null;
    return actor.databaseId ?? null;
  }

  function comment(node: CommentNode): PrComment | null {
    const id = Number(node.fullDatabaseId);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    return {
      id, body: node.body, author: actorId(node.author),
      editor: node.editor === null && node.lastEditedAt === null ? null : (actorId(node.editor) ?? -1),
    };
  }

  return {
    appIdentity: !!appSlug && slug.toLowerCase() !== "github-actions",
    getLivePullRequest: reader.getLivePullRequest,
    gitRemote: () => reader.gitRemote(target.repo),
    async identity(signal) {
      if (botId !== undefined) return botId;
      const bot = await request<{ id: number; type: string; login: string }>(`${apiUrl}/users/${encodeURIComponent(login)}`, "bot lookup", signal, "GET");
      if (bot.type !== "Bot" || bot.login !== login || !Number.isSafeInteger(bot.id) || bot.id < 1) {
        throw new Error("GitHub did not verify trunkr's posting identity");
      }
      botId = bot.id;
      return botId;
    },
    async summaries(signal) {
      return (await pages<CommentNode>("comments", issueComments, signal)).flatMap((node) => comment(node) ?? []);
    },
    async commandComments(signal) {
      const result: CommandComment[] = [];
      for (const node of await pages<CommandNode>("comments", commands, signal)) {
        const { author, editor, lastEditedAt, createdAt, body, url } = node;
        const id = Number(node.fullDatabaseId);
        if (!Number.isSafeInteger(id) || id < 1 || !author?.login || !author.databaseId ||
            !Number.isSafeInteger(author.databaseId) || author.databaseId < 1) continue;
        const kind = author.__typename;
        // The shared github-actions bot is not a configured trunkr App.
        if (kind !== "User" && !(kind === "Bot" && slug.toLowerCase() !== "github-actions" && actorId(author))) continue;
        if (editor ? editor.__typename !== kind || editor.databaseId !== author.databaseId : lastEditedAt !== null) continue;
        result.push({
          id, body, kind, url, association: node.authorAssociation, at: lastEditedAt ?? createdAt,
          author: { login: author.login, databaseId: author.databaseId }, editor: editor?.databaseId ?? null,
        });
      }
      return result;
    },
    async issueExists(number, signal) {
      // Transferred issues redirect to another repository. PRs also use the issues endpoint.
      try {
        const issue = await request<{ number: number; pull_request?: unknown }>(
          `${apiUrl}${repository}/issues/${number}`, "issue lookup", signal, "GET",
        );
        return issue.number === number && !("pull_request" in issue);
      } catch {
        signal.throwIfAborted();
        return false;
      }
    },
    async threads(signal) {
      return (await pages<ThreadNode>("reviewThreads", reviewThreads, signal)).map(({ id, isResolved, comments }) => ({
        id, resolved: isResolved, replies: comments.totalCount > 1, root: comments.nodes[0] ? comment(comments.nodes[0]) : null,
      }));
    },
    async createReview(head, comments, signal) {
      await request(`${apiUrl}${pull}/reviews`, "review create", signal, "POST", { event: "COMMENT", commit_id: head, comments }, true);
    },
    async writeSummary(id, body, signal) {
      const path = id === null ? `${repository}/issues/${target.number}/comments` : `${repository}/issues/comments/${id}`;
      await request(`${apiUrl}${path}`, "summary write", signal, id === null ? "POST" : "PATCH", { body }, true);
    },
    async editFinding(id, body, signal) {
      await request(`${apiUrl}${repository}/pulls/comments/${id}`, "finding edit", signal, "PATCH", { body }, true);
    },
    async resolveThread(id, head, signal) {
      const result = await graph<{ resolveReviewThread?: { thread?: { isResolved?: boolean } } }>(resolveMutation, { thread: id, head }, signal, true);
      if (!result.resolveReviewThread?.thread?.isResolved) throw new Error("GitHub did not resolve the thread");
    },
  };
}

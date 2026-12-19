export type PullRequest = {
  title: string;
  body: string;
  createdAt: string;
  baseRefName: string;
  baseRefOid: string;
  headRefOid: string;
};

export type LivePullRequest = PullRequest & {
  headRepo: string | null;
  baseRepo: string | null;
  authorType: string | null;
  state: string;
  draft: boolean;
};

export interface LivePullReader {
  getLivePullRequest(repo: string, number: number, signal?: AbortSignal): Promise<LivePullRequest>;
}

export class GitHubRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function retryGitHub<T>(request: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw new Error("GitHub request timed out");
    try {
      return await request();
    } catch (error) {
      if (attempt === 2 || !(error instanceof GitHubRequestError) || error.status < 500 || error.status > 599) throw error;
      await Bun.sleep(1_000 * (attempt + 1));
    }
  }
}

/** One version of the PR description. `text` is null when GitHub no longer holds it. */
export type Edit = { at: string; text: string | null; deleted: boolean };
export type Rename = { at: string; before: string; after: string };
export type PullRequestHistory = { edits: Edit[]; renames: Rename[]; baseChanges: Rename[] };

/** Where git fetches a repo's commits from, and the environment that authenticates the fetch. */
export type GitRemote = { url: string; env: Record<string, string> };

export type CommitRevision = { ref: string } | { sha: string };
export type CommitHistory = {
  tip: string;
  commits: { sha: string; committedAt: string; firstParent: string | null }[];
};

/** Reads from the hosting API. It has no method that writes. */
export interface Forge {
  getPullRequest(repo: string, number: number, signal?: AbortSignal): Promise<PullRequest>;
  pullRequestHistory(repo: string, number: number, signal?: AbortSignal): Promise<PullRequestHistory>;
  /** One batch of commit metadata from a branch or SHA. Null means the branch is missing. */
  commitHistory(repo: string, revision: CommitRevision, signal?: AbortSignal): Promise<CommitHistory | null>;
  stackHeads(repo: string, branch: string, at: string, signal?: AbortSignal): Promise<string[]>;
  gitRemote(repo: string): GitRemote;
}

const EDITS = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    userContentEdits(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { editedAt deletedAt diff }
    }
  } }
}`;

const TIMELINE = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    timelineItems(first: 100, after: $cursor, itemTypes: [RENAMED_TITLE_EVENT, BASE_REF_CHANGED_EVENT]) {
      pageInfo { hasNextPage endCursor }
      nodes {
        __typename
        ... on RenamedTitleEvent { createdAt previousTitle currentTitle }
        ... on BaseRefChangedEvent { createdAt previousRefName currentRefName }
      }
    }
  } }
}`;

const HISTORY_FIELDS = `fragment CommitBatch on Commit {
  oid
  history(first: 100) {
    nodes { oid committedDate parents(first: 1) { nodes { oid } } }
  }
}`;

const BRANCH_HISTORY = `query($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { target { ... on Commit { ...CommitBatch } } }
  }
}
${HISTORY_FIELDS}`;

const COMMIT_HISTORY = `query($owner: String!, $name: String!, $sha: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $sha) { ... on Commit { ...CommitBatch } }
  }
}
${HISTORY_FIELDS}`;

const STACK_HEADS = `query($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(headRefName: $branch, first: 10, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        createdAt headRefOid
        commits(last: 100) { nodes { commit { oid } } }
        timelineItems(first: 100, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
          nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } afterCommit { oid } } }
        }
      }
    }
  }
}`;
type StackPull = {
  createdAt: string;
  headRefOid: string;
  commits: { nodes: { commit: { oid: string } }[] };
  timelineItems: { nodes: { beforeCommit?: { oid: string } | null; afterCommit?: { oid: string } | null }[] };
};

type CommitLink = { oid: string; committedDate: string; parents: { nodes: { oid: string }[] } };
type CommitBatch = { oid: string; history: { nodes: CommitLink[] } };
type CommitLookup = { repository: { ref?: { target: CommitBatch } | null; object?: CommitBatch | null } | null };
type Page<T> = { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: T[] };
type EditNode = { editedAt: string; deletedAt: string | null; diff: string | null };
type TimelineNode =
  | { __typename: "RenamedTitleEvent"; createdAt: string; previousTitle: string; currentTitle: string }
  | { __typename: "BaseRefChangedEvent"; createdAt: string; previousRefName: string; currentRefName: string };

function splitRepo(repo: string): { owner: string; name: string } {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repo);
  if (!match || repo.includes("..")) throw new Error(`repo must be owner/name, got ${JSON.stringify(repo)}`);
  return { owner: match[1] as string, name: match[2] as string };
}

/**
 * Git config passed through the environment, so the token authenticates a fetch from
 * `gitUrl` without being written to any repository's config or appearing on a command line.
 */
function gitAuthEnv(token: string | null | undefined, gitUrl = "https://github.com"): Record<string, string> {
  if (!token) return {};
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${gitUrl}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa(`x-access-token:${token}`)}`,
  };
}

/** GitHub Enterprise Server serves REST at /api/v3 and GraphQL at /api/graphql; github.com at / and /graphql. */
function graphqlBeside(apiUrl: string): string {
  return /\/api\/v3\/?$/.test(apiUrl) ? apiUrl.replace(/\/api\/v3\/?$/, "/api/graphql") : `${apiUrl}/graphql`;
}

/**
 * GitHub over REST and GraphQL, read-only: REST calls are GETs and GraphQL documents are
 * queries. Ported from Lakitu's github-client (argentlabs/ready-reviewer), with permission.
 */
export function githubForge({
  token = null,
  fetch: fetchImpl = fetch,
  apiUrl = "https://api.github.com",
  gitUrl = "https://github.com",
  graphqlUrl = graphqlBeside(apiUrl),
}: { token?: string | null; fetch?: typeof fetch; apiUrl?: string; gitUrl?: string; graphqlUrl?: string } = {}): Forge & LivePullReader {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "trunkr",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  async function read(path: string, signal?: AbortSignal, query?: { document: string; variables: object }): Promise<unknown> {
    const url = query ? graphqlUrl : `${apiUrl}${path}`;
    if (query && !/^\s*query\b/.test(query.document)) throw new Error("the forge client only reads");
    const init = query
      ? { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ query: query.document, variables: query.variables }) }
      : { method: "GET", headers };
    const response = await fetchImpl(url, signal ? { ...init, signal } : init);
    if (!response.ok) throw new GitHubRequestError(`GitHub ${init.method} ${path} failed (${response.status})`, response.status);
    return response.json();
  }

  async function graph<T>(document: string, variables: object, signal?: AbortSignal): Promise<T | undefined> {
    const result = (await read("/graphql", signal, { document, variables })) as {
      data?: T;
      errors?: { message: string }[];
    };
    if (result.errors?.length) throw new Error(`GitHub GraphQL error: ${result.errors.map((e) => e.message).join("; ")}`);
    return result.data;
  }

  async function pages<T>(repo: string, number: number, document: string, field: string, signal?: AbortSignal): Promise<T[]> {
    const { owner, name } = splitRepo(repo);
    const nodes: T[] = [];
    const variables = { owner, name, number, cursor: null as string | null };
    for (;;) {
      const result = await graph<{ repository?: { pullRequest?: Record<string, Page<T>> } }>(document, variables, signal);
      const page = result?.repository?.pullRequest?.[field];
      if (!page) throw new Error(`GitHub returned no ${field} for ${repo}#${number}`);
      nodes.push(...page.nodes);
      if (!page.pageInfo.hasNextPage) return nodes;
      variables.cursor = page.pageInfo.endCursor;
    }
  }

  async function pullRequest(repo: string, number: number, signal?: AbortSignal) {
    const { owner, name } = splitRepo(repo);
    const pull = (await read(`/repos/${owner}/${name}/pulls/${number}`, signal)) as {
      title: string;
      body: string | null;
      created_at: string;
      base: { ref: string; sha: string; repo?: { full_name: string } | null };
      head: { sha: string; repo?: { full_name: string } | null };
      user?: { type: string } | null;
      state: string;
      draft: boolean;
    };
    const summary: PullRequest = {
      title: pull.title,
      body: pull.body ?? "",
      createdAt: pull.created_at,
      baseRefName: pull.base.ref,
      baseRefOid: pull.base.sha,
      headRefOid: pull.head.sha,
    };
    return { pull, summary };
  }

  return {
    async getPullRequest(repo, number, signal) {
      return (await pullRequest(repo, number, signal)).summary;
    },

    async getLivePullRequest(repo, number, signal) {
      const { pull, summary } = await pullRequest(repo, number, signal);
      return {
        ...summary,
        headRepo: pull.head.repo?.full_name ?? null,
        baseRepo: pull.base.repo?.full_name ?? null,
        authorType: pull.user?.type ?? null,
        state: pull.state,
        draft: pull.draft,
      };
    },

    async pullRequestHistory(repo, number, signal) {
      const edits = await pages<EditNode>(repo, number, EDITS, "userContentEdits", signal);
      const timeline = await pages<TimelineNode>(repo, number, TIMELINE, "timelineItems", signal);
      return {
        edits: edits.map((edit) => ({ at: edit.editedAt, text: edit.diff, deleted: edit.deletedAt !== null || edit.diff === null })),
        renames: timeline.flatMap((event) =>
          event.__typename === "RenamedTitleEvent" ? [{ at: event.createdAt, before: event.previousTitle, after: event.currentTitle }] : [],
        ),
        baseChanges: timeline.flatMap((event) =>
          event.__typename === "BaseRefChangedEvent" ? [{ at: event.createdAt, before: event.previousRefName, after: event.currentRefName }] : [],
        ),
      };
    },

    async commitHistory(repo, revision, signal) {
      const { owner, name } = splitRepo(repo);
      const branch = "ref" in revision;
      const result = branch
        ? await graph<CommitLookup>(BRANCH_HISTORY, { owner, name, ref: `refs/heads/${revision.ref}` }, signal)
        : await graph<CommitLookup>(COMMIT_HISTORY, { owner, name, sha: revision.sha }, signal);
      const lookup = result?.repository;
      if (branch && lookup?.ref === null) return null;
      const batch = branch ? lookup?.ref?.target : lookup?.object;
      if (!batch?.history) throw new Error(`GitHub returned no commit history for ${repo} at ${branch ? revision.ref : revision.sha}`);
      return {
        tip: batch.oid,
        commits: batch.history.nodes.map(({ oid, committedDate, parents }) => ({
          sha: oid, committedAt: committedDate, firstParent: parents.nodes[0]?.oid ?? null,
        })),
      };
    },

    async stackHeads(repo, branch, at, signal) {
      const { owner, name } = splitRepo(repo);
      const result = await graph<{ repository?: { pullRequests?: { nodes: StackPull[] } } }>(STACK_HEADS, { owner, name, branch }, signal);
      const pulls = result?.repository?.pullRequests?.nodes;
      if (!pulls) throw new Error("GitHub returned no history for the deleted stack branch");
      return [...new Set(pulls.filter(({ createdAt }) => Date.parse(createdAt) <= Date.parse(at)).flatMap((pull) => [
        pull.headRefOid,
        ...pull.commits.nodes.map(({ commit }) => commit.oid),
        ...pull.timelineItems.nodes.flatMap(({ beforeCommit, afterCommit }) => [beforeCommit?.oid, afterCommit?.oid]),
      ]).filter((sha): sha is string => !!sha))];
    },

    gitRemote(repo) {
      const { owner, name } = splitRepo(repo);
      return { url: `${gitUrl}/${owner}/${name}.git`, env: gitAuthEnv(token, gitUrl) };
    },
  };
}

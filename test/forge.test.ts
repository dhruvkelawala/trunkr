import { describe, expect, test } from "bun:test";
import { githubForge } from "../src/forge.ts";
import { fakeGitHub } from "./fake-forge.ts";

const token = "ghp_test0123456789abcdef";

describe("the GitHub forge client", () => {
  test("reads a pull request over REST and its whole edit and timeline history over GraphQL, page by page", async () => {
    const github = fakeGitHub({
      pull: {
        title: "Current title",
        body: "current body",
        created_at: "2026-11-01T10:00:00Z",
        base: { ref: "main", sha: "b".repeat(40) },
        head: { sha: "h".repeat(40) },
      },
      edits: [
        [
          { editedAt: "2026-11-03T10:00:00Z", deletedAt: null, diff: "current body" },
          { editedAt: "2026-11-02T10:00:00Z", deletedAt: "2026-11-04T10:00:00Z", diff: null },
        ],
        [{ editedAt: "2026-11-01T10:00:00Z", deletedAt: null, diff: "as opened" }],
      ],
      timeline: [
        [{ __typename: "RenamedTitleEvent", createdAt: "2026-11-02T00:00:00Z", previousTitle: "First title", currentTitle: "Current title" }],
        [{ __typename: "BaseRefChangedEvent", createdAt: "2026-11-02T12:00:00Z", previousRefName: "develop", currentRefName: "main" }],
      ],
    });
    const forge = githubForge({ token, fetch: github.fetch });

    const pr = await forge.getPullRequest("octo/app", 7);
    const history = await forge.pullRequestHistory("octo/app", 7);

    expect(pr).toEqual({
      title: "Current title",
      body: "current body",
      createdAt: "2026-11-01T10:00:00Z",
      baseRefName: "main",
      baseRefOid: "b".repeat(40),
      headRefOid: "h".repeat(40),
    });
    expect(history).toEqual({
      edits: [
        { at: "2026-11-03T10:00:00Z", text: "current body", deleted: false },
        { at: "2026-11-02T10:00:00Z", text: null, deleted: true },
        { at: "2026-11-01T10:00:00Z", text: "as opened", deleted: false },
      ],
      renames: [{ at: "2026-11-02T00:00:00Z", before: "First title", after: "Current title" }],
      baseChanges: [{ at: "2026-11-02T12:00:00Z", before: "develop", after: "main" }],
    });
    expect(github.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "GET /repos/octo/app/pulls/7",
      "POST /graphql",
      "POST /graphql",
      "POST /graphql",
      "POST /graphql",
    ]);
    for (const request of github.requests) expect(request.authorization).toBe(`Bearer ${token}`);
    for (const request of github.requests.filter(({ method }) => method === "POST")) expect(request.query).toMatch(/^\s*query\b/);
  });

  test("surfaces a GraphQL rate limit returned with HTTP 200", async () => {
    const github = fakeGitHub({ graphqlError: "API rate limit exceeded" });
    const forge = githubForge({ token, fetch: github.fetch });

    const error = await forge.pullRequestHistory("octo/app", 7).then(
      () => null,
      (caught: Error) => caught.message,
    );

    expect(error).toBe("GitHub GraphQL error: API rate limit exceeded");
  });

  test("distinguishes a missing branch from a branch with missing commit history", async () => {
    const github = fakeGitHub({ branches: { "refs/heads/main": { oid: "b".repeat(40) } } });
    const forge = githubForge({ fetch: github.fetch });

    expect(await forge.commitHistory("octo/app", { ref: "deleted" })).toBe(null);
    const error = await forge.commitHistory("octo/app", { ref: "main" }).then(
      () => null,
      (caught: Error) => caught.message,
    );
    expect(error).toContain("GitHub returned no commit history");
  });

  test("refuses a repo name that isn't owner/name", async () => {
    const github = fakeGitHub({});
    const forge = githubForge({ token, fetch: github.fetch });

    const error = await forge.getPullRequest("octo/app/../../user", 7).then(
      () => null,
      (caught: Error) => caught.message,
    );

    expect(error).toContain("owner/name");
    expect(github.requests).toEqual([]);
  });

  test("supplies GitHub Basic auth only through host-scoped git config in the environment", () => {
    const remote = githubForge({ token }).gitRemote("octo/app");

    expect(remote).toEqual({
      url: "https://github.com/octo/app.git",
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: "AUTHORIZATION: basic eC1hY2Nlc3MtdG9rZW46Z2hwX3Rlc3QwMTIzNDU2Nzg5YWJjZGVm",
      },
    });
  });

  test("omits git auth config when no token is supplied", () => {
    expect(githubForge({}).gitRemote("octo/app").env).toEqual({});
  });

  test("on GitHub Enterprise Server, GraphQL goes to /api/graphql beside the /api/v3 REST base", async () => {
    const github = fakeGitHub({ graphqlPath: "/api/graphql" });
    const forge = githubForge({ token, fetch: github.fetch, apiUrl: "https://ghe.example/api/v3" });

    const history = await forge.pullRequestHistory("octo/app", 7).catch((error: Error) => error.message);

    expect(history).toEqual({ edits: [], renames: [], baseChanges: [] });
    expect(new Set(github.requests.map(({ url }) => url))).toEqual(new Set(["https://ghe.example/api/graphql"]));
  });
});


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

  test("an API error names the status and never the token", async () => {
    const github = fakeGitHub({ status: 502 });
    const forge = githubForge({ token, fetch: github.fetch });

    const error = await forge.getPullRequest("octo/app", 7).then(
      () => null,
      (caught: Error) => caught.message,
    );

    expect(error).toContain("502");
    expect(error).not.toContain(token);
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

  test("fetches commits from github.com with the token only in the environment", () => {
    const remote = githubForge({ token }).gitRemote("octo/app");

    expect(remote.url).toBe("https://github.com/octo/app.git");
    expect(remote.url).not.toContain(token);
    expect(remote.env).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa(`x-access-token:${token}`)}`,
    });
    expect(githubForge({}).gitRemote("octo/app").env).toEqual({});
  });

  test("on GitHub Enterprise Server, GraphQL goes to /api/graphql beside the /api/v3 REST base", async () => {
    const github = fakeGitHub({ edits: [[]], timeline: [[]] });
    const urls: string[] = [];
    const recording = ((url: string, init?: object) => {
      urls.push(url);
      return github.fetch(url.replace("/api/graphql", "/graphql"), init);
    }) as unknown as typeof fetch;
    const forge = githubForge({ token, fetch: recording, apiUrl: "https://ghe.example/api/v3" });

    const history = await forge.pullRequestHistory("octo/app", 7).catch(() => null);

    expect(history).toEqual({ edits: [], renames: [], baseChanges: [] });
    expect(urls).toEqual(["https://ghe.example/api/graphql", "https://ghe.example/api/graphql"]);
  });
});


import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { commitLink, fakeGitHub, pastPullRequest } from "./fake-forge.ts";
import { makeRepo, run, savedReview, subprocessTimeout, tempDir, testEnv, trunkrHome } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

const token = "ghp_cli0123456789abcdef";

/** A fake GitHub on localhost for `bin/trunkr`: its API over HTTP and its git remotes on disk. */
async function localGitHub() {
  const gitRoot = await tempDir();
  const remote = await pastPullRequest(`${gitRoot}/octo/app.git`);
  const tip = commitLink(remote.laterBase, "2026-11-13T10:00:00Z", remote.base);
  const github = fakeGitHub({
    pull: {
      title: remote.pull.title,
      body: remote.pull.body,
      created_at: remote.pull.createdAt,
      base: { ref: remote.pull.baseRefName, sha: remote.pull.baseRefOid },
      head: { sha: remote.pull.headRefOid },
    },
    edits: [remote.history.edits.map((edit) => ({ editedAt: edit.at, deletedAt: null, diff: edit.text }))],
    branches: { "refs/heads/main": { oid: tip.oid, history: { nodes: [tip, commitLink(remote.base, "2026-11-10T10:00:00Z")] } } },
    timeline: [
      remote.history.renames.map((rename) => ({
        __typename: "RenamedTitleEvent",
        createdAt: rename.at,
        previousTitle: rename.before,
        currentTitle: rename.after,
      })),
    ],
  });
  const server = Bun.serve({
    port: 0,
    fetch: async (request) =>
      github.fetch(request.url, {
        method: request.method,
        headers: { Authorization: request.headers.get("Authorization") ?? "" },
        ...(request.method === "GET" ? {} : { body: await request.text() }),
      }),
  });
  const env = {
    ...testEnv,
    GITHUB_API_URL: `http://localhost:${server.port}`,
    GITHUB_SERVER_URL: gitRoot,
    GITHUB_TOKEN: token,
  };
  return { remote, requests: github.requests, env, stop: () => server.stop() };
}

describe("trunkr replay", () => {
  test("replays an exact local range without a PR or GitHub, including a reviewed head with no ref", async () => {
    const source = await makeRepo({ "src/app.ts": "export const counter = 0;\n" });
    const base = (await run(["git", "rev-parse", "HEAD"], { cwd: source.dir })).stdout.trim();
    await Bun.write(`${source.dir}/src/app.ts`, "export const counter = 1;\n");
    await run(["git", "commit", "-qam", "Reviewed change"], { cwd: source.dir });
    const head = (await run(["git", "rev-parse", "HEAD"], { cwd: source.dir })).stdout.trim();
    await run(["git", "reset", "--hard", base], { cwd: source.dir });
    await Bun.write(`${source.dir}/later.ts`, "export const after = true;\n");
    await run(["git", "add", "later.ts"], { cwd: source.dir });
    await run(["git", "commit", "-qm", "A different tip"], { cwd: source.dir });
    const refs = (await run(["git", "show-ref"], { cwd: source.dir })).stdout;
    const caller = await tempDir();
    const out = await tempDir();

    const { code, stderr } = await run(
      [`${trunkrHome}/bin/trunkr`, "replay", "--repo", source.dir, "--head", head, "--base", base,
        "--saved-report", await savedReview(), "--out", out],
      { cwd: caller, env: { ...testEnv, GITHUB_API_URL: "https://example.invalid", GITHUB_SERVER_URL: "https://different.invalid" }, allowFailure: true },
    );

    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(await Bun.file(`${out}/report.json`).json()).toMatchObject({
      status: "complete", head, base,
      selection: { selected: [{ path: "src/app.ts", status: "M" }], leftOut: [] },
      snapshot: { pr: { value: null, provenance: "unavailable" } },
    });
    expect((await run(["git", "show-ref"], { cwd: source.dir })).stdout).toBe(refs);
  });

  test("writes report.json and summary.md for a past PR, and only reads from GitHub", async () => {
    const github = await localGitHub();
    const out = await tempDir();
    const caller = await makeRepo();
    const saved = await savedReview();
    await Bun.write(`${saved}/walkthrough.json`, JSON.stringify({
      summary: "Changes the counter.", changes: [{ area: "Counter", files: ["src/app.ts"], what: "Updates the default." }],
    }));
    try {
      const { code, stdout } = await run(
        [`${trunkrHome}/bin/trunkr`, "replay", "octo/app", "7", "--head", github.remote.head, "--at", "2026-11-12T00:00:00Z", "--saved-report", saved, "--out", out],
        { cwd: caller.dir, env: github.env, allowFailure: true },
      );

      expect(code).toBe(0);
      expect(stdout).toContain("HIGH src/app.ts:1 Counter overflows");
      const written = JSON.parse(await Bun.file(`${out}/report.json`).text());
      expect(written.status).toBe("complete");
      expect(written.head).toBe(github.remote.head);
      expect(written.snapshot.base).toEqual({
        value: github.remote.base,
        provenance: "inferred",
        how: "branch-at-time: the last first-parent commit on main committed at or before 2026-11-12T00:00:00.000Z",
      });
      const summary = await Bun.file(`${out}/summary.md`).text();
      expect(summary).toContain("## Snapshot");
      expect(summary).toContain("**What this PR does.** Changes the counter.");
      expect(summary).toContain("<b>Walkthrough</b>");
      expect(written.walkthrough.summary).toBe("Changes the counter.");
      expect(github.requests.length).toBeGreaterThan(0);
      for (const request of github.requests) {
        expect(request.method === "GET" || (request.path === "/graphql" && /^\s*query\b/.test(request.query ?? ""))).toBe(true);
        expect(request.authorization).toBe(`Bearer ${token}`);
      }
      expect(JSON.stringify(written)).not.toContain(token);
    } finally {
      github.stop();
    }
  });

  test("runs outside any git repository and never runs git in the caller's directory", async () => {
    const github = await localGitHub();
    const caller = await tempDir();
    const tools = await tempDir();
    const log = `${tools}/git-cwd.log`;
    const realGit = (await run(["sh", "-c", "command -v git"], { cwd: caller })).stdout.trim();
    await Bun.write(`${tools}/git`, `#!/bin/sh\npwd >> ${JSON.stringify(log)}\nexec ${JSON.stringify(realGit)} "$@"\n`);
    await run(["chmod", "+x", `${tools}/git`], { cwd: tools });
    const out = await tempDir();
    try {
      const { code, stderr } = await run(
        [`${trunkrHome}/bin/trunkr`, "replay", "octo/app", "7", "--head", github.remote.head, "--saved-report", await savedReview(), "--out", out],
        { cwd: caller, env: { ...github.env, PATH: `${tools}:${testEnv.PATH}` }, allowFailure: true },
      );

      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(JSON.parse(await Bun.file(`${out}/report.json`).text()).status).toBe("complete");
      const dirs = (await Bun.file(log).text()).trim().split("\n");
      expect(dirs.length).toBeGreaterThan(0);
      expect(dirs).not.toContain(caller);
    } finally {
      github.stop();
    }
  });

  test("asks the gh CLI for the token of the host the API calls go to, and refuses a server on another host", async () => {
    const github = await localGitHub();
    const tools = await tempDir();
    const ghLog = `${tools}/gh.log`;
    await Bun.write(
      `${tools}/gh`,
      `#!/bin/sh\necho "$*" >> ${JSON.stringify(ghLog)}\nif [ "$*" = "auth token --hostname localhost" ]; then echo ${token}; else echo ghp_other_host; fi\n`,
    );
    await run(["chmod", "+x", `${tools}/gh`], { cwd: tools });
    const { GITHUB_TOKEN: _unused, ...env } = github.env;
    const replayWith = async (extra: Record<string, string>) => {
      const out = await tempDir();
      return run(
        [`${trunkrHome}/bin/trunkr`, "replay", "octo/app", "7", "--head", github.remote.head, "--saved-report", await savedReview(), "--out", out],
        { cwd: out, env: { ...env, GH_HOST: "ghe.example", PATH: `${tools}:${testEnv.PATH}`, ...extra }, allowFailure: true },
      );
    };
    try {
      const sameHost = await replayWith({});
      expect(sameHost.code).toBe(0);
      expect(github.requests.map((request) => request.authorization)).toContain(`Bearer ${token}`);
      expect(github.requests.map((request) => request.authorization)).not.toContain("Bearer ghp_other_host");

      const seen = github.requests.length;
      const split = await replayWith({ GITHUB_SERVER_URL: "https://ghe.example" });
      expect(split.code).toBe(2);
      expect(split.stderr).toContain("GITHUB_API_URL and GITHUB_SERVER_URL name different hosts");
      expect(github.requests.length).toBe(seen);
      expect((await Bun.file(ghLog).text()).trim().split("\n")).toEqual(["auth token --hostname localhost"]);
    } finally {
      github.stop();
    }
  });
});

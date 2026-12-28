import { expect, test } from "bun:test";
import { parseState } from "../src/findings.ts";
import { githubPrForge } from "../src/pr-forge.ts";
import { finding, makeRepo, report, run, savedReview, subprocessTimeout, tempDir, testEnv, trunkrHome } from "./support.ts";

const target = { repo: "octo/app", number: 7, head: "a".repeat(40) };
const identity = { id: 17, login: "trunkr-octo[bot]", type: "Bot" };
const bot = { databaseId: 17, login: "trunkr-octo", __typename: "Bot" };
const page = (nodes: unknown[], endCursor: string | null = null) => ({ nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } });

test("GitHub identity matches the exact REST bot login and the suffixless GraphQL bot by database ID", async () => {
  const requests: string[] = [];
  const comment = (id: number, author: unknown, editor: unknown = null, lastEditedAt: string | null = null) =>
    ({ fullDatabaseId: String(id), body: "fixture", author, editor, lastEditedAt });
  const fake = async (url: string, init: { body?: string; method: string }) => {
    requests.push(`${init.method} ${new URL(url).pathname}`);
    if (init.method === "GET") return Response.json(identity);
    const { variables } = JSON.parse(init.body ?? "{}");
    const comments = variables.cursor === null ? page([
      comment(5_000_000_001, bot),
      comment(5_000_000_002, { ...bot, __typename: "User" }),
      comment(5_000_000_003, { ...bot, login: "trunkr-octo-lookalike" }),
    ], "next") : page([
      comment(5_000_000_004, null),
      comment(5_000_000_005, bot, { ...bot, login: "other-app" }),
      comment(5_000_000_006, bot, { ...bot, login: identity.login }, "2026-11-03T00:00:00Z"),
      comment(5_000_000_007, bot, null, "2026-11-03T00:00:00Z"),
    ]);
    return Response.json({ data: { repository: { pullRequest: { comments } } } });
  };
  const signal = new AbortController().signal;
  const forge = githubPrForge({ target, token: "inert-token", appSlug: "trunkr-octo", fetch: fake as unknown as typeof fetch });
  const self = await forge.identity(signal);
  const owned = (await forge.summaries(signal)).filter(({ author, editor }) => author === self && (editor === null || editor === self));
  expect(owned.map(({ id }) => id)).toEqual([5_000_000_001, 5_000_000_006]);
  expect(requests).toEqual(["GET /users/trunkr-octo%5Bbot%5D", "POST /graphql", "POST /graphql"]);

  for (const wrong of [{ ...identity, type: "User" }, { ...identity, login: "trunkr-octo" }]) {
    const forge = githubPrForge({ target, token: "inert-token", appSlug: "trunkr-octo", fetch: (() => Response.json(wrong)) as unknown as typeof fetch });
    expect(await forge.identity(signal).catch(String)).toMatch(/posting identity/);
  }
});

test("the GitHub transport submits a COMMENT review pinned to the reviewed commit", async () => {
  const requests: unknown[] = [];
  const fake = async (url: string, init: { body?: string; method: string }) => {
    requests.push({ path: new URL(url).pathname, method: init.method, body: JSON.parse(init.body ?? "{}") as unknown });
    return Response.json({ id: 11 });
  };
  const forge = githubPrForge({ target, token: "inert-token", fetch: fake as unknown as typeof fetch });
  await forge.createReview(target.head, [{ path: "lib.ts", line: 4, side: "RIGHT", body: "fixture" }], new AbortController().signal);
  expect(requests).toEqual([{
    path: "/repos/octo/app/pulls/7/reviews", method: "POST",
    body: { event: "COMMENT", commit_id: target.head, comments: [{ path: "lib.ts", line: 4, side: "RIGHT", body: "fixture" }] },
  }]);
});

type SummaryComment = {
  fullDatabaseId: string;
  author: typeof bot;
  editor: null;
  lastEditedAt: null;
  body: string | undefined;
};

/** Sets up a PR repo, saved report and read-only fake GitHub server for dry-run CLI scenarios. */
async function dryRunFixture(moveHeadOnRead?: number) {
  let reads = 0;
  const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n" });
  const base = (await repo.git("rev-parse", "HEAD")).trim();
  await repo.write("src/app.ts", "export const a = 2;\n");
  await repo.git("-c", "commit.gpgsign=false", "commit", "-qam", "change the counter");
  const head = (await repo.git("rev-parse", "HEAD")).trim();
  const event = {
    action: "review_requested", number: 7, sender: { type: "User" },
    pull_request: {
      draft: false, user: { type: "User" }, state: "open", title: "Change the counter", created_at: "2026-11-01T00:00:00Z",
      head: { sha: head, repo: { full_name: target.repo } }, base: { sha: base, ref: "main", repo: { full_name: target.repo } },
    },
  };
  const runDir = await tempDir();
  const eventFile = `${runDir}/event.json`;
  const summaryFile = `${runDir}/summary.md`;
  await Bun.write(eventFile, JSON.stringify(event));
  const saved = await savedReview();
  const writes: string[] = [];
  const comments: SummaryComment[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/repos/octo/app/pulls/7") {
      if (++reads === moveHeadOnRead) event.pull_request.head.sha = "b".repeat(40);
      return Response.json(event.pull_request);
    }
    if (request.method === "GET" && path === "/users/trunkr-octo%5Bbot%5D") return Response.json(identity);
    if (request.method === "GET" && path === "/users/github-actions%5Bbot%5D") return Response.json({ ...identity, login: "github-actions[bot]" });
    if (request.method === "POST" && path === "/graphql") {
      const { query } = await request.json() as { query: string };
      if (query.startsWith("query(")) return Response.json({ data: { repository: { pullRequest: { comments: page(comments), reviewThreads: page([]) } } } });
    }
    writes.push(`${request.method} ${path}`);
    return new Response("unexpected request", { status: 405 });
  } });

  const dryRun = (report: string, settings: Record<string, string> = {}, home = trunkrHome) =>
    run([`${home}/bin/trunkr`, "review-pr", "--dry-run", "--saved-report", report], {
      cwd: repo.dir,
      env: {
        ...testEnv, HOME: runDir, GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: target.repo, GITHUB_EVENT_PATH: eventFile,
        GITHUB_STEP_SUMMARY: summaryFile, GITHUB_TOKEN: "inert-token", GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
        ...settings,
      },
    });

  const scoped = (report: string, settings: Record<string, string> = {}, home = trunkrHome) =>
    dryRun(report, { TRUNKR_TRIAGE_STATE: "true", TRUNKR_REBASE_REVIEW: "scoped", TRUNKR_APP_SLUG: bot.login, ...settings }, home);

  async function rebaseMain(file: string, content: string, message: string) {
    await repo.git("checkout", "-q", "main");
    await repo.write(file, content);
    await repo.git("add", file);
    await repo.git("commit", "-qm", message);
    event.pull_request.base.sha = (await repo.git("rev-parse", "HEAD")).trim();
    await repo.git("rebase", "-q", "main", "work");
    event.pull_request.head.sha = (await repo.git("rev-parse", "HEAD")).trim();
    event.action = "synchronize";
    await Bun.write(eventFile, JSON.stringify(event));
  }

  /** Runs an initial dry-run, stores its summary as a prior comment and rebases onto an unrelated main commit. */
  async function rebaseFromBaseline(author = bot) {
    const initial = await dryRun(saved, { TRUNKR_TRIAGE_STATE: "true" });
    expect(initial.code).toBe(0);
    expect(initial.stderr).toBe("");
    const summary = await Bun.file(summaryFile).text();
    comments.push({
      fullDatabaseId: "23", author, editor: null, lastEditedAt: null,
      body: summary.split("### Would post inline")[0],
    });
    await rebaseMain("other.ts", "export const other = true;", "advance main");
    return summary;
  }

  return {
    repo, head, event, runDir, summaryFile, saved, writes, comments,
    dryRun, scoped, rebaseMain, rebaseFromBaseline,
    stop: () => server.stop(true),
  };
}

// Match all stdout so extra lines, paths, PR text, review prose, raw reports and secrets fail the test.
function expectResult(stdout: string, head: string | null, status: string, counts?: Record<string, number>) {
  const values = counts ?? { reviewed_files: null, fixes: null, notes: null, inline_comments: null };
  expect(stdout).toBe(`trunkr: dry-run ${JSON.stringify({ head, status, ...values })}\n`);
}

test("the CLI writes the dry-run output to GITHUB_STEP_SUMMARY and sends only GitHub reads", async () => {
  const f = await dryRunFixture();
  try {
    const findings = [
      finding(), finding({ title: "Private suggestion", tier: "note", severity: "low" }),
      finding({ title: "Private concern", severity: "medium" }),
    ];
    const saved = await savedReview(findings);
    await Bun.write(`${saved}/report.json`, report(findings, 12));
    const { code, stdout, stderr } = await f.dryRun(saved, { TRUNKR_TRIAGE_STATE: "true", TRUNKR_MODEL_KEY: "dummy-secret" });
    expectResult(stdout, f.head, "complete", { reviewed_files: 1, fixes: 2, notes: 1, inline_comments: 1 });
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(f.writes).toEqual([]);
    const summary = await Bun.file(f.summaryFile).text();
    expect(summary).toContain("Would post inline at `src/app.ts:1`");
    expect(parseState(summary)?.head).toBe(f.head);
    expect(parseState(summary)?.findings[0]?.bucket).toBe("act");

    const failures: [Record<string, string>, string][] = [
      [{ TRUNKR_TIMEOUT_MINUTES: "5", TRUNKR_JOB_STARTED_AT: String(Math.floor(Date.now() / 1_000) - 600) }, "deadline"],
      [{ TRUNKR_TIMEOUT_MINUTES: "invalid" }, "timeout-minutes must be a whole number"],
      [{ TRUNKR_SETUP_ERROR: "the Tailscale join failed" }, "the Tailscale join failed"],
      [{ TRUNKR_SETUP_ERROR: "no route to model.example.invalid", TRUNKR_MODEL_URL: "https://model.example.invalid:8445/v1", TRUNKR_HIDE_MODEL_URL: "true" }, "no route to [redacted]"],
    ];
    for (const [settings, reason] of failures) {
      await Bun.write(f.summaryFile, "");
      const failed = await f.dryRun(f.saved, settings);
      expect(failed.code).toBe(0);
      expectResult(failed.stdout, f.head, "failed");
      expect(failed.stderr).toContain(reason);
      const failedSummary = await Bun.file(f.summaryFile).text();
      expect(failedSummary).toContain("**Failed:**");
      expect(failedSummary).toContain(f.head.slice(0, 7));
      expect(failedSummary).not.toContain("model.example.invalid");
    }
    expect(f.writes).toEqual([]);
  } finally {
    f.stop();
  }
}, subprocessTimeout);

test("a clean dry run only reports complete after writing the preview", async () => {
  const f = await dryRunFixture();
  try {
    const clean = await savedReview([]);
    const ok = await f.dryRun(clean);
    expectResult(ok.stdout, f.head, "complete", { reviewed_files: 1, fixes: 0, notes: 0, inline_comments: 0 });
    const failed = await f.dryRun(clean, { GITHUB_STEP_SUMMARY: f.runDir });
    expect(failed.stderr).toContain("could not write the review");
    expectResult(failed.stdout, f.head, "failed");
    const preflight = await f.dryRun(`${f.runDir}/private-missing-report`);
    expect(preflight.stderr).toContain("preflight refused");
    expectResult(preflight.stdout, f.head, "failed");
    expect(f.writes).toEqual([]);
  } finally {
    f.stop();
  }
}, subprocessTimeout);

test("a head change at the last preview check stops a dry run even after the model succeeds", async () => {
  const f = await dryRunFixture(4);
  try {
    const stopped = await f.dryRun(f.saved);
    expect(stopped.stderr).toContain("head has moved");
    expectResult(stopped.stdout, f.head, "stopped");
    expect(await Bun.file(f.summaryFile).text()).toContain("**Stopped:**");
    expect(f.writes).toEqual([]);
  } finally {
    f.stop();
  }
}, subprocessTimeout);

test("scoped dry-run requires an App identity to carry an unchanged rebase and runs an interaction review for docs", async () => {
  const f = await dryRunFixture();
  try {
    // Simulate the trusted summary and a fresh synchronize event. The saved report no longer
    // exists at the carried path, so even preflight would fail if the CLI ignored the opt-in.
    await f.rebaseFromBaseline({ ...bot, login: "github-actions[bot]" });
    // The shared Actions identity can write reviews but cannot attest to a scoped baseline.
    for (const slug of ["", "github-actions"]) {
      await Bun.write(f.summaryFile, "");
      expect((await f.scoped(f.saved, { TRUNKR_APP_SLUG: slug })).stderr).toBe("");
      const state = parseState(await Bun.file(f.summaryFile).text())!;
      expect(state.head).toBe(f.event.pull_request.head.sha);
      expect(state.review).toBe(undefined);
      expect(state.rebase_fallback).toBe("no-app");
    }
    f.comments[0]!.author = bot;
    await Bun.write(f.summaryFile, "");
    const carried = await f.scoped(`${f.runDir}/missing`);
    expect(carried.stderr).toBe("");
    expectResult(carried.stdout, f.event.pull_request.head.sha, "skipped");
    const preview = await Bun.file(f.summaryFile).text();
    expect(parseState(preview)).toMatchObject({ head: f.event.pull_request.head.sha, carried_from: f.head, review: "carried" });
    expect(preview).not.toContain("Would post inline");

    // This time the PR patch is still identical, but a docs change requires a model pass.
    const previousHead = f.event.pull_request.head.sha;
    f.comments.push({
      fullDatabaseId: "24", author: bot, editor: null, lastEditedAt: null, body: preview,
    });
    await f.rebaseMain("guide.md", "The counter starts at one.", "document the counter");
    await Bun.write(f.summaryFile, "");
    expect((await f.scoped(f.saved)).stderr).toBe("");
    const interaction = await Bun.file(f.summaryFile).text();
    expect(parseState(interaction)).toMatchObject({
      review: "interaction", carried_from: previousHead, scope: { triggers: ["docs"], files: ["guide.md"] },
    });
    expect(interaction).toContain("Interaction review after rebase: docs; 0 new findings");
    expect(interaction).not.toContain("Would post inline");
    expect(f.writes).toEqual([]);
  } finally {
    f.stop();
  }
}, subprocessTimeout);

test("each effective review setting independently triggers an interaction review", async () => {
  const f = await dryRunFixture();
  try {
    await f.rebaseFromBaseline();
    const changes: Record<string, string>[] = [
      { TRUNKR_MODEL_URL: "https://model.example.invalid/v1" }, { TRUNKR_MODEL: "another-model" },
      { TRUNKR_EFFORT: "low" }, { TRUNKR_VERIFY_EFFORT: "high" }, { TRUNKR_ENGINE: "codex" },
      { TRUNKR_VERIFY_MODEL: "other-verifier" }, { TRUNKR_VERIFY_FALLBACK_MODEL: "backup" },
      { TRUNKR_REVIEW_FALLBACK_MODEL: "backup" }, { TRUNKR_REVIEW_FALLBACK_EFFORT: "high" },
    ];
    // Run independent read-only CLI checks in small bounded batches with separate summaries and homes.
    for (let i = 0; i < changes.length; i += 3) {
      await Promise.all(changes.slice(i, i + 3).map(async (settings, offset) => {
        const idx = i + offset;
        const caseSummary = `${f.runDir}/summary-setting-${idx}.md`;
        const caseHome = `${f.runDir}/home-setting-${idx}`;
        const result = await f.scoped(f.saved, { ...settings, HOME: caseHome, GITHUB_STEP_SUMMARY: caseSummary });
        expect(result.stderr).toBe("");
        expect(parseState(await Bun.file(caseSummary).text())).toMatchObject({
          review: "interaction", carried_from: f.head, scope: { triggers: ["trunkr"], files: ["other.ts"] },
        });
      }));
    }
    expect(f.writes).toEqual([]);
  } finally {
    f.stop();
  }
}, subprocessTimeout);

test("changing any prompt file independently triggers an interaction review", async () => {
  const f = await dryRunFixture();
  try {
    await f.rebaseFromBaseline();
    // Change real prompt bytes in a private copy. The calibrated checkout stays untouched.
    const copy = await tempDir();
    await run(["cp", "-R", "bin", "src", "prompts", "rules", "package.json", copy], { cwd: trunkrHome });
    for (const name of ["interaction", "interaction-verify", "review", "verify", "recheck", "same", "walkthrough", "pi-system"]) {
      const file = `${copy}/prompts/${name}.md`;
      const original = await Bun.file(file).text();
      await Bun.write(file, original + "\nSynthetic change.\n");
      await Bun.write(f.summaryFile, "");
      expect((await f.scoped(f.saved, {}, copy)).stderr).toBe("");
      expect(parseState(await Bun.file(f.summaryFile).text())).toMatchObject({
        review: "interaction", carried_from: f.head, scope: { triggers: ["trunkr"], files: ["other.ts"] },
      });
      await Bun.write(file, original);
    }
    expect(f.writes).toEqual([]);
  } finally {
    f.stop();
  }
}, subprocessTimeout);

test("the CLI refuses fork, bot, draft and disabled events before opening a checkout or requesting a GitHub token", async () => {
  const dir = await tempDir();
  const eventFile = `${dir}/event.json`;
  const summaryFile = `${dir}/summary.md`;
  const repo = { full_name: target.repo };
  const pull = { draft: false, user: { type: "User" }, head: { sha: target.head, repo }, base: { repo } };
  const event = { action: "review_requested", number: target.number, sender: { type: "User" }, pull_request: pull };
  const cases = [
    { event: { ...event, pull_request: { ...pull, head: { ...pull.head, repo: { full_name: "fork/app" } } } }, reason: "same repository" },
    { event: { ...event, sender: { type: "Bot" } }, reason: "author or sender is a bot" },
    { event: { ...event, pull_request: { ...pull, draft: true } }, reason: "is a draft" },
    { event, enabled: "false", reason: "disabled for this event" },
  ];
  for (const entry of cases) {
    await Bun.write(eventFile, JSON.stringify(entry.event));
    const { code, stdout, stderr } = await run(["bun", "--no-env-file", "--config=/dev/null", "src/cli.ts", "review-pr", "--repo", `${dir}/missing`, "--dry-run"], {
      cwd: trunkrHome,
      env: {
        ...testEnv, HOME: dir, GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: target.repo, GITHUB_EVENT_PATH: eventFile,
        GITHUB_STEP_SUMMARY: summaryFile, TRUNKR_ENABLED: entry.enabled ?? "true",
      },
    });
    expect(code).toBe(0);
    expect(stderr).toContain(entry.reason);
    expectResult(stdout, null, "skipped");
  }
  expect((await Bun.file(summaryFile).text()).split("\n").filter((line) => line.startsWith("> **Stopped:**")).length).toBe(cases.length);
}, subprocessTimeout);

test("command reads require real users or the configured App, and track only repository issues", async () => {
  const author = { __typename: "User", databaseId: 26, login: "sky" };
  const createdAt = "2026-12-10T10:00:00Z";
  const editedAt = "2026-12-10T10:10:00Z";
  const node = { body: "fixture", author, editor: null, createdAt, lastEditedAt: null, authorAssociation: "OWNER" };
  const nodes = [
    node, { ...node, author: bot }, { ...node, author: { ...bot, login: "other" } },
    { ...node, author: null }, { ...node, author: { ...author, databaseId: null } },
    { ...node, editor: author, lastEditedAt: editedAt }, { ...node, lastEditedAt: editedAt },
    { ...node, editor: { ...author, databaseId: 30 }, lastEditedAt: editedAt },
    { ...node, author: { ...bot, login: "github-actions" } },
  ].map((item, index) => ({ ...item, fullDatabaseId: String(index + 1), url: `https://github.com/octo/app/pull/7#issuecomment-${index + 1}` }));
  const fake = async (url: string, init: { body?: string; redirect?: string }) => {
    if (url.endsWith("/graphql")) {
      const { query } = JSON.parse(String(init.body));
      expect(query).toContain("authorAssociation");
      expect(query).toContain("... on User { databaseId }");
      return Response.json({ data: { repository: { pullRequest: { comments: page(nodes) } } } });
    }
    const number = Number(url.split("/").at(-1));
    expect(url).toBe(`https://api.github.com/repos/octo/app/issues/${number}`);
    expect(init.redirect).toBe("error");
    if (number > 100) return new Response("", { status: number });
    return Response.json({ number, ...(number === 7 ? { pull_request: {} } : {}) });
  };
  const options = { target, token: "inert-token", fetch: fake as unknown as typeof fetch };
  const forge = githubPrForge({ ...options, appSlug: "trunkr-octo" });
  const signal = new AbortController().signal;
  const commands = await forge.commandComments(signal);
  expect(commands.map(c => c.id)).toEqual([1, 2, 6]);
  expect(commands[2]).toMatchObject({ at: editedAt, editor: 26, author: { login: "sky", databaseId: 26 } });
  expect((await githubPrForge(options).commandComments(signal)).map(c => c.id)).toEqual([1, 6]);
  const shared = githubPrForge({ ...options, appSlug: "github-actions" });
  expect((await shared.commandComments(signal)).map(c => c.id)).toEqual([1, 6]);
  expect(await forge.issueExists(42, signal)).toBe(true);
  for (const number of [7, 301, 403, 404, 410]) expect(await forge.issueExists(number, signal)).toBe(false);
});

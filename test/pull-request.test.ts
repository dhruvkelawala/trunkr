import { describe, expect, test } from "bun:test";
import { githubForge, type LivePullRequest } from "../src/forge.ts";
import { Pipeline } from "../src/pipeline.ts";
import { pullRequest } from "../src/pull-request.ts";
import { fakeGitHub } from "./fake-forge.ts";
import { config, fakeClock, fakeEngine, makeRepo, recordingSink, report, subprocessTimeout, type Repo } from "./support.ts";

const target = { repo: "octo/app", number: 7, head: "a".repeat(40) };

const livePull = (overrides: Partial<LivePullRequest> = {}): LivePullRequest => ({
  title: "Remove the counter",
  body: "The counter moved to the API.",
  createdAt: "2026-11-01T10:00:00Z",
  baseRefName: "main",
  baseRefOid: "b".repeat(40),
  headRefOid: target.head,
  headRepo: target.repo,
  baseRepo: target.repo,
  authorType: "User",
  state: "open",
  draft: false,
  ...overrides,
});

async function commit(repo: Repo, subject: string): Promise<string> {
  await repo.git("add", "-A");
  await repo.git("-c", "commit.gpgsign=false", "commit", "-qm", subject);
  return (await repo.git("rev-parse", "HEAD")).trim();
}

describe("GitHub pull request changes", () => {
  test("the live PR lookup reads both repository names and the author and draft fields from REST", async () => {
    const github = fakeGitHub({ pull: {
      title: "Remove the counter",
      body: "The counter moved to the API.",
      created_at: "2026-11-01T10:00:00Z",
      head: { sha: target.head, repo: { full_name: "fork/app" } },
      base: { sha: "b".repeat(40), ref: "main", repo: { full_name: target.repo } },
      user: { type: "Bot" },
      state: "open",
      draft: true,
    } });
    expect(await githubForge({ fetch: github.fetch }).getLivePullRequest(target.repo, target.number)).toEqual(
      livePull({ headRepo: "fork/app", authorType: "Bot", draft: true }),
    );
  });

  const ineligible = [
    ["forks", livePull({ headRepo: "elsewhere/app" }), /same repository/],
    ["deleted head repos", livePull({ headRepo: null }), /same repository/],
    ["bot authors", livePull({ authorType: "Bot" }), /bot/],
    ["drafts", livePull({ draft: true }), /draft/],
    ["closed PRs", livePull({ state: "closed" }), /open/],
    ["stale events", livePull({ headRefOid: "c".repeat(40) }), /head has moved/],
  ] as const;
  for (const [label, pull, reason] of ineligible) {
    test(`refuses ${label} before looking at the checkout`, async () => {
      const forge = { getLivePullRequest: async () => pull };
      const source = pullRequest({ target, checkout: "/nonexistent", forge });
      const error = await source.resolve().catch(String);
      expect(error).toMatch(reason);
    });
  }

  test("uses the base tip as policy even when the merge base differs and the PR replaces the policy", async () => {
    const repo = await makeRepo();
    const mergeBase = (await repo.git("rev-parse", "HEAD")).trim();
    await repo.git("switch", "-qc", "base");
    await repo.write(".trunkr/context.md", "Trusted base guidance.");
    const base = await commit(repo, "base policy");
    await repo.git("switch", "-q", "work");
    await repo.write(".trunkr/context.md", "Untrusted head guidance.");
    await repo.write(".github/workflows/review.yml", "name: Changed caller\n");
    const head = await commit(repo, "head changes");
    const forge = { getLivePullRequest: async () => livePull({ baseRefOid: base, headRefOid: head, draft: true }) };
    const source = pullRequest({ target: { ...target, head }, checkout: repo.dir, forge, reviewDrafts: true });
    const engine = fakeEngine({ review: report([], 2) });
    const sink = recordingSink();

    expect((await Pipeline.run(source, config(), engine, sink, fakeClock())).status).toBe("complete");
    const prompt = engine.prompts[0];
    expect(prompt).toContain(`- The change is \`git diff ${mergeBase} ${head}\`.`);
    expect(prompt).toContain(`Policy commit: ${base}`);
    expect(prompt).toContain("Trusted base guidance.");
    expect(prompt).not.toContain("Untrusted head guidance.");
    expect(prompt).toContain(".github/workflows/review.yml [rule: base/agent-instructions]");
    expect(prompt).toContain(".trunkr/context.md [rule: base/agent-instructions]");
    expect(prompt).toContain("The counter moved to the API.");
  }, subprocessTimeout);

  test("reviews a deletion-only PR using the deleted source and still excludes secrets, binaries and ignored files", async () => {
    const repo = await makeRepo({
      "src/app.ts": "export const a = 1;\n",
      "src/binary.ts": "\u0000\n",
      ".gitignore": "src/ignored.ts\n",
      ".env": "INERT=fixture\n",
    });
    await repo.git("config", "commit.gpgsign", "true");
    await repo.git("config", "gpg.program", "/nonexistent-trunkr-test-signer");
    await repo.write("src/ignored.ts", "tracked and ignored\n");
    await repo.git("add", "-f", "src/ignored.ts");
    const policy = await commit(repo, "track the ignored example");
    await repo.git("rm", "-q", "src/app.ts", "src/binary.ts", "src/ignored.ts", ".env");
    const head = await commit(repo, "delete four files");
    const forge = { getLivePullRequest: async () => livePull({ baseRefOid: policy, headRefOid: head }) };
    const source = pullRequest({ target: { ...target, head }, checkout: repo.dir, forge });
    const engine = fakeEngine({ review: report([]) });
    const sink = recordingSink();

    expect((await Pipeline.run(source, config(), engine, sink, fakeClock())).status).toBe("complete");
    expect(sink.delivered[0]?.outcome.selection).toEqual({
      selected: [{ path: "src/app.ts", status: "D" }],
      leftOut: [
        { path: ".env", reason: "secret path" },
        { path: "src/binary.ts", reason: "binary" },
        { path: "src/ignored.ts", reason: "gitignore" },
      ],
    });
    expect(engine.prompts[0]).toContain("src/app.ts [rule:");
  }, subprocessTimeout);

  test("refuses a checkout whose HEAD differs from the event and GitHub head", async () => {
    const repo = await makeRepo();
    const forge = { getLivePullRequest: async () => livePull() };
    const source = pullRequest({ target, checkout: repo.dir, forge });
    const error = await source.resolve().catch(String);
    expect(error).toMatch(/checkout is at a different commit/);
  }, subprocessTimeout);

  test("refuses a blobless checkout even when the PR's current commits happen to be present", async () => {
    const repo = await makeRepo();
    const head = (await repo.git("rev-parse", "HEAD")).trim();
    await repo.git("config", "remote.origin.promisor", "true");
    const forge = { getLivePullRequest: async () => livePull({ baseRefOid: head, headRefOid: head }) };
    const source = pullRequest({ target: { ...target, head }, checkout: repo.dir, forge });
    const error = await source.resolve().catch(String);
    expect(error).toMatch(/partial clone/);
  }, subprocessTimeout);
});

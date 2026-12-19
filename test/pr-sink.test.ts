import { describe, expect, test } from "bun:test";
import { parseState, renderState } from "../src/findings.ts";
import { GitHubRequestError, type LivePullRequest } from "../src/forge.ts";
import { Pipeline } from "../src/pipeline.ts";
import { GitHubWriteError, type InlineComment, type PrComment, type PrThread } from "../src/pr-forge.ts";
import { prSink } from "../src/pr-sink.ts";
import { pullRequest } from "../src/pull-request.ts";
import { config, fakeClock, fakeEngine, finding, makeRepo, report, subprocessTimeout, verdicts } from "./support.ts";

const self = 17;
const repoName = "octo/app";
const sourceCode = (value: number) => `export const a = ${value};\nexport const unchanged = 1;\n`;
const key = "inert-model-secret-012345";

async function fixture() {
  const repo = await makeRepo({ "src/app.ts": sourceCode(1) });
  async function commit(value: number) {
    await repo.write("src/app.ts", sourceCode(value));
    await repo.git("-c", "commit.gpgsign=false", "commit", "-qam", "change the counter");
    return (await repo.git("rev-parse", "HEAD")).trim();
  }
  const base = (await repo.git("rev-parse", "HEAD")).trim();
  const head = await commit(2);
  const pull: LivePullRequest = {
    title: "Change the counter", body: "", createdAt: "2026-11-01T00:00:00Z", baseRefName: "main", baseRefOid: base,
    headRefOid: head, state: "open", authorType: "User", baseRepo: repoName, headRepo: repoName, draft: false,
  };
  const summaries: PrComment[] = [];
  const threads: PrThread[] = [];
  const reviews: { head: string; comments: InlineComment[] }[] = [];
  const writes: string[] = [];
  let afterWrite = (_name: string) => {};
  let beforeWrite = (_name: string) => {};
  let beforeThreads = () => {};
  function write(name: string, change: () => void) {
    writes.push(name);
    beforeWrite(name);
    change();
    afterWrite(name);
  }
  const forge = {
    async getLivePullRequest() { return { ...pull }; },
    async identity() { return self; },
    async summaries() { return summaries.map((comment) => ({ ...comment })); },
    async threads() {
      beforeThreads();
      return threads.map((thread) => ({ ...thread, root: thread.root && { ...thread.root } }));
    },
    async createReview(head: string, comments: InlineComment[]) {
      write("review", () => {
        reviews.push({ head, comments });
        for (const comment of comments) {
          const id = threads.length + 1;
          threads.push({ id: `thread-${id}`, resolved: false, replies: false, root: { id, body: comment.body, author: self, editor: null } });
        }
      });
    },
    async writeSummary(id: number | null, body: string) {
      write(id === null ? "create summary" : "edit summary", () => {
        const existing = summaries.find((comment) => comment.id === id);
        if (existing) Object.assign(existing, { body, editor: self });
        else summaries.push({ id: summaries.length + 1, body, author: self, editor: null });
      });
    },
    async editFinding(id: number, body: string) {
      write("edit finding", () => Object.assign(threads.find((thread) => thread.root?.id === id)!.root!, { body, editor: self }));
    },
    async resolveThread(id: string) {
      write("resolve thread", () => { threads.find((thread) => thread.id === id)!.resolved = true; });
    },
  };
  const previews: string[] = [];
  return {
    repo, pull, head, base, summaries, threads, reviews, writes, previews, commit,
    before(hook: typeof beforeWrite) { beforeWrite = hook; },
    after(hook: typeof afterWrite) { afterWrite = hook; },
    readThreads(hook: () => void) { beforeThreads = hook; },
    run(engine = fakeEngine({ review: report([finding()]) }), options: { dryRun?: boolean; resolveThreads?: boolean } = {}) {
      const target = { repo: repoName, number: 7, head: pull.headRefOid };
      const source = pullRequest({ target, checkout: repo.dir, forge });
      const sink = prSink({ target, source, forge, secrets: [key], appendSummary: async (body) => { previews.push(body); }, ...options });
      return Pipeline.run(source, config({ secrets: [key] }), engine, sink, fakeClock());
    },
  };
}

describe("PR review delivery", () => {
  test("posts skipped files and context limits even when the report miscounts the selection", async () => {
    const f = await fixture();
    await f.repo.write("src/helper.ts", "export const limit = 5;\n");
    await f.repo.git("add", "src/helper.ts");
    f.pull.headRefOid = await f.commit(3);
    const review = JSON.parse(report([]));
    review.coverage.skipped = [{ path: "src/helper.ts", reason: "Diff unavailable" }, { path: "other.ts", reason: "Unrelated" }];
    review.coverage.context_limits = ["Missing schema"];

    expect((await f.run(fakeEngine({ review: JSON.stringify(review) }))).status).toBe("complete");
    const body = f.summaries[0]!.body;
    expect(body).toContain("Not reviewed (1):\n\n- `src/helper.ts`: Diff unavailable");
    expect(body).toContain("Context limits:\n\n- Missing schema");
    expect(body).not.toContain("other.ts");
  }, subprocessTimeout);

  test("posts one advisory review on changed lines, keeps notes in state and edits one summary on rerun", async () => {
    const f = await fixture();
    await f.repo.write(".github/workflows/review.yml", "name: Review\n");
    await f.repo.git("add", ".github/workflows/review.yml");
    await f.repo.git("-c", "commit.gpgsign=false", "commit", "-qm", "change the workflow");
    f.pull.headRefOid = (await f.repo.git("rev-parse", "HEAD")).trim();
    const engine = () => fakeEngine({ review: report([
      finding(),
      finding({ start_line: 2, end_line: 2, category: "data", title: "Unchanged location" }),
      finding({ tier: "note", category: "performance", title: "Rare note" }),
    ], 2) });

    expect((await f.run(engine())).status).toBe("complete");
    expect(f.reviews.map(({ head, comments }) => ({ head, sites: comments.map(({ path, line, side }) => ({ path, line, side })) }))).toEqual([
      { head: f.pull.headRefOid, sites: [{ path: "src/app.ts", line: 1, side: "RIGHT" }] },
    ]);
    expect(f.threads[0]?.root?.body).toContain("Prompt for AI agents");
    expect(f.threads[0]?.root?.body).toContain(f.pull.headRefOid);
    expect(f.summaries[0]?.body).toContain("2 of 2 selected files reviewed");
    expect(f.summaries[0]?.body).toContain("Confidence 2/5");
    expect(f.summaries[0]?.body).toContain(".github/workflows/review.yml");
    expect(f.summaries[0]?.body).toMatch(/> \[!CAUTION\][^]*\n\n> \[!IMPORTANT\]\n> \*\*Review setup changed/);
    expect(f.summaries[0]?.body).toContain("Unchanged location <i>(outside the diff)</i>");
    expect(f.summaries[0]?.body).toContain(`https://github.com/${repoName}/blob/${f.pull.headRefOid}/src/app.ts#L1`);
    expect(f.summaries[0]?.body).toContain("Unchanged location");
    expect(parseState(f.summaries[0]!.body)?.findings.map(({ tier }) => tier)).toEqual(["fix", "fix", "note"]);
    await f.run(engine());
    expect(f.writes).toEqual(["review", "create summary", "edit summary"]);
    expect(f.summaries.length).toBe(1);
  }, subprocessTimeout);

  const bySeverity = () => [
    finding({ severity: "low", title: "Low fix" }),
    finding({ severity: "medium", title: "Medium fix" }),
    finding({ severity: "high", title: "High fix" }),
    finding({ severity: "critical", title: "Critical fix" }),
    finding({ severity: "high", tier: "note", title: "High note" }),
  ];
  const titles = ["Critical fix", "High fix", "Medium fix", "Low fix", "High note"];

  test("posts only critical and high fixes inline, and groups all five in the summary prompt", async () => {
    const f = await fixture();
    expect((await f.run(fakeEngine({ review: report(bySeverity()) }))).status).toBe("complete");

    const posted = f.reviews.flatMap(({ comments }) => comments.map(({ body }) => body));
    expect(posted.map((body) => /^### (.+)$/m.exec(body)?.[1])).toEqual(["Critical fix", "High fix"]);
    expect(posted.every((body) => body.includes("Prompt for AI agents"))).toBe(true);
    const summary = f.summaries[0]!.body;
    for (const title of titles) expect(summary).toContain(title);
    expect(summary.match(/Prompt for AI agents/g)?.length).toBe(1);
    expect(summary).toContain("5. src/app.ts:1");
    expect(summary).toMatch(/🔴&nbsp;\*\*Critical\*\*[^]*🟠&nbsp;\*\*High\*\*[^]*🟡&nbsp;\*\*Medium\*\*[^]*Notes and low findings[^]*⚪&nbsp;\*\*Low\*\*[^]*💬&nbsp;\*\*Note\*\*/);
    expect(summary.match(/\*\*When\.\*\*/g)?.length).toBe(3);
    expect(parseState(summary)?.findings.map(({ title }) => title)).toEqual(titles);
  }, subprocessTimeout);

  test("does not repeat the body of an inline finding on the first run or rerun", async () => {
    const f = await fixture();
    await f.run();
    expect(f.summaries[0]?.body).toContain("> [!CAUTION]");
    expect(f.summaries[0]?.body).not.toContain("**When.**");
    await f.run();
    expect(f.summaries[0]?.body).not.toContain("**When.**");
    expect(f.summaries[0]?.body).toContain("**1** still open");
  }, subprocessTimeout);

  test("dry run previews only the critical and high fixes as inline comments", async () => {
    const f = await fixture();
    await f.run(fakeEngine({ review: report(bySeverity()) }), { dryRun: true });
    expect(f.writes).toEqual([]);
    expect([...f.previews[0]!.matchAll(/### Would post inline at [^\n]*\n\n[^]*?\n### (.+)/g)].map((match) => match[1])).toEqual(["Critical fix", "High fix"]);
  }, subprocessTimeout);

  test("an inline thread for a finding that is now medium is matched while it stays and gets its fixed banner when it goes", async () => {
    const f = await fixture();
    await f.run(fakeEngine({ review: report([finding({ severity: "high" })]) }));
    expect(f.threads.length).toBe(1);

    f.pull.headRefOid = await f.commit(3);
    await f.run(fakeEngine({ review: report([finding({ severity: "medium", operation: "Skips the last count." })]) }));
    expect(f.summaries[0]?.body).toContain("**What happens.** Skips the last count.");
    expect(f.reviews.length).toBe(1);
    expect(f.threads.length).toBe(1);
    expect(parseState(f.summaries[0]!.body)?.findings.map(({ severity, status }) => [severity, status])).toEqual([["medium", "open"]]);

    f.pull.headRefOid = await f.commit(1);
    await f.run(fakeEngine({ review: report([]), verify: verdicts([{}]).replace('"premise":"holds"', '"premise":"fails"') }));
    expect(f.reviews.length).toBe(1);
    expect(f.threads[0]?.root?.body).toContain(`Fixed in \`${f.pull.headRefOid.slice(0, 7)}\``);
    expect(parseState(f.summaries[0]!.body)?.findings[0]?.status).toBe("fixed");
    expect(f.summaries[0]?.body).toContain("| Verify | not run (no findings) |");
  }, subprocessTimeout);

  test("dry run renders the would-be review to the step summary and makes zero forge writes", async () => {
    const f = await fixture();
    expect((await f.run(undefined, { dryRun: true })).exitCode).toBe(0);
    expect(f.writes).toEqual([]);
    expect(f.previews[0]).toContain("Would post inline");
    expect(f.previews[0]).toContain("src/app.ts:1");
    expect(f.previews[0]).toContain("Off by one in the counter");
    expect(parseState(f.previews[0]!)?.head).toBe(f.head);
  }, subprocessTimeout);

  test("a finding on deleted source is placed on the left side of the PR diff", async () => {
    const f = await fixture();
    await f.repo.git("rm", "-q", "src/app.ts");
    await f.repo.git("-c", "commit.gpgsign=false", "commit", "-qm", "remove the counter");
    f.pull.headRefOid = (await f.repo.git("rev-parse", "HEAD")).trim();
    await f.run();
    expect(f.reviews.flatMap(({ comments }) => comments.map(({ line, side }) => ({ line, side })))).toEqual([{ line: 1, side: "LEFT" }]);
  }, subprocessTimeout);

  test("rechecks earlier findings at a new head and applies a fixed banner by default without resolving the thread", async () => {
    const f = await fixture();
    await f.run();
    // Simulate the old visible layout, retaining its real marker and state format.
    const old = parseState(f.summaries[0]!.body)!;
    f.summaries[0]!.body = `<!-- trunkr:summary -->\n${renderState(old)}\nHead ${f.head}\n# trunkr review`;
    f.threads[0]!.root!.body = `<!-- trunkr:finding ${old.findings[0]!.key} -->\n${renderState(old)}\nReviewed at ${f.head}`;
    f.pull.headRefOid = await f.commit(1);
    const engine = fakeEngine({ review: report([]), verify: verdicts([{}]).replace('"premise":"holds"', '"premise":"fails"') });

    await f.run(engine);
    expect(f.writes).toEqual(["review", "create summary", "edit finding", "edit summary"]);
    expect(f.threads[0]?.root?.body).toContain(`Fixed in \`${f.pull.headRefOid.slice(0, 7)}\``);
    expect(f.threads[0]?.root?.body).toContain("<details><summary>Original finding</summary>");
    expect(f.threads[0]?.root?.body).toContain(`reviewed at \`${f.head.slice(0, 7)}\``);
    expect(f.threads[0]?.resolved).toBe(false);
    expect(parseState(f.summaries[0]!.body)?.findings[0]?.status).toBe("fixed");
  }, subprocessTimeout);

  test("a reopened thread drops a large prompt before editing the original comment", async () => {
    const f = await fixture();
    await f.run();
    f.pull.headRefOid = await f.commit(1);
    await f.run(fakeEngine({ review: report([]), verify: verdicts([{}]).replace('"premise":"holds"', '"premise":"fails"') }));
    f.pull.headRefOid = await f.commit(3);
    const input = "x".repeat(24_000);
    await f.run(fakeEngine({ review: report([finding({ input })]) }));
    const body = f.threads[0]!.root!.body;
    expect(body.length).toBeLessThanOrEqual(65_536);
    expect(body).not.toContain("Prompt for AI agents");
    expect(body).toContain(`**When.** ${input}`);
    expect(parseState(body)?.findings[0]?.status).toBe("open");
    expect(f.reviews.length).toBe(1);
  }, subprocessTimeout);

  test("a human-edited summary is ignored and its state is rebuilt from trunkr's inline comments", async () => {
    const f = await fixture();
    await f.run();
    const old = parseState(f.summaries[0]!.body)!;
    f.summaries[0]!.editor = 99;
    f.summaries[0]!.body = `<!-- trunkr:summary -->\n${renderState({ ...old, findings: [] })}`;
    f.pull.headRefOid = await f.commit(3);
    const engine = fakeEngine({ review: report([]), verify: verdicts([{}]).replace('"premise":"holds"', '"premise":"fails"') });

    await f.run(engine, { resolveThreads: true });
    expect(f.summaries.length).toBe(2);
    expect(f.threads[0]?.resolved).toBe(true);
    expect(f.threads[0]?.root?.body).toContain(`Fixed in \`${f.pull.headRefOid.slice(0, 7)}\``);
  }, subprocessTimeout);

  test("retries a 503 and checks for an already accepted review before retrying a create", async () => {
    const f = await fixture();
    let summaryAttempts = 0;
    f.before((name) => {
      if (name === "create summary" && summaryAttempts++ === 0) throw new GitHubWriteError(503, "create summary");
    });
    f.after((name) => {
      if (name !== "review") return;
      f.readThreads(() => {
        f.readThreads(() => {});
        throw new GitHubRequestError("GitHub threads read failed (HTTP 502)", 502);
      });
      throw new GitHubWriteError(502, "create review");
    });

    const result = await f.run();
    expect(result.warning).toBe(null);
    expect(f.writes).toEqual(["review", "create summary", "create summary"]);
    expect(f.reviews.length).toBe(1);
    expect(f.summaries[0]?.body).toContain("Confidence 2/5");
  }, subprocessTimeout);

  test("checks the head again after posting inline, before editing the PR summary", async () => {
    const f = await fixture();
    f.after((name) => { if (name === "review") f.pull.headRefOid = "c".repeat(40); });

    const result = await f.run();
    expect(result.exitCode).toBe(0);
    expect(result.warning).toContain("head has moved");
    expect(f.writes).toEqual(["review"]);
    expect(f.previews[0]).toContain("> [!CAUTION]\n> **Stopped:** the pull request head has moved");
  }, subprocessTimeout);

  test("keeps verified findings in the completed summary when GitHub rejects inline placement", async () => {
    const f = await fixture();
    f.before((name) => { if (name === "review") throw new GitHubWriteError(422, "create review"); });
    const result = await f.run();
    expect(result.status).toBe("complete");
    expect(f.reviews).toEqual([]);
    expect(f.summaries[0]?.body).toContain("GitHub rejected the inline locations");
    expect(f.summaries[0]?.body).toContain("Off by one in the counter <i>(outside the diff)</i>");
    expect(f.summaries[0]?.body).toContain("**When.**");
    expect(f.summaries[0]?.body).toContain("Confidence 2/5");
    expect(parseState(f.summaries[0]!.body)?.findings[0]?.title).toBe("Off by one in the counter");
  }, subprocessTimeout);

  test("keeps the reviewed base stamp when the base branch advances at the same PR head", async () => {
    const f = await fixture();
    await f.repo.git("switch", "-qc", "base", f.base);
    await f.repo.write("base.md", "Later base change\n");
    await f.repo.git("add", "base.md");
    await f.repo.git("-c", "commit.gpgsign=false", "commit", "-qm", "advance the base");
    const newBase = (await f.repo.git("rev-parse", "HEAD")).trim();
    await f.repo.git("switch", "-q", "work");
    f.after((name) => { if (name === "review") f.pull.baseRefOid = newBase; });
    const result = await f.run();
    expect(result.warning).toBe(null);
    expect(f.writes).toEqual(["review", "create summary"]);
    expect(parseState(f.summaries[0]!.body)?.base).toBe(f.base);
    expect(f.summaries[0]?.body).toContain(`Reviewed \`${f.head.slice(0, 7)}\` against \`${f.base.slice(0, 7)}\``);
  }, subprocessTimeout);

  test("a permanent write failure attempts a failed summary and redacts raw and encoded secrets", async () => {
    const f = await fixture();
    f.before((name) => { if (name === "review") throw new Error(`refused ${key} ${btoa(key)}`); });

    const result = await f.run();
    expect(result.exitCode).toBe(0);
    expect(result.warning).toContain("[redacted] [redacted]");
    expect(f.writes).toEqual(["review", "create summary"]);
    expect(f.summaries[0]?.body).toContain("**Failed:**");
    expect(f.summaries[0]?.body).toContain(f.head.slice(0, 7));
    expect(f.summaries[0]?.body).not.toContain("no findings");
    expect(f.summaries[0]?.body).not.toContain(key);
    expect(f.summaries[0]?.body).not.toContain(btoa(key));
  }, subprocessTimeout);

  test("only the fresh review's findings are verified and posted after zero coverage", async () => {
    const f = await fixture();
    let attempts = 0;
    const engine = fakeEngine({ review: () => ++attempts === 1
      ? report([finding({ title: "Discarded" })], 0)
      : report([finding({ title: "Confirmed" })]) });
    const result = await f.run(engine);
    expect(result.status).toBe("complete");
    expect(engine.calls).toEqual(["preflight", "review", "walkthrough", "review", "verify"]);
    expect(engine.prompts[1]).toBe(engine.prompts[0]!);
    expect(f.writes).toEqual(["review", "create summary"]);
    expect(f.summaries[0]?.body).toContain("Confirmed");
    expect(f.summaries[0]?.body).not.toContain("Discarded");
    expect(f.summaries[0]?.body).toContain("| Verify | 0 dropped by the verify pass |");
  }, subprocessTimeout);

  test("a retry does not repeat recheck or mistake a carried finding for a new candidate", async () => {
    const f = await fixture();
    await f.run();
    f.pull.headRefOid = await f.commit(3);
    let attempts = 0;
    const engine = fakeEngine({ review: () => report([], attempts++) });
    const result = await f.run(engine);
    expect(result.status).toBe("complete");
    expect(result.findings).toBe(1);
    expect(engine.calls.filter(call => call === "verify").length).toBe(1);
    expect(f.summaries[0]?.body).toContain("| Verify | not run (no findings) |");
  }, subprocessTimeout);

  test("zero files read twice fails even when the report claims nothing was selected", async () => {
    const f = await fixture();
    const engine = fakeEngine({ review: report([], 0) });
    const result = await f.run(engine);
    expect(engine.calls).toEqual(["preflight", "review", "walkthrough", "review"]);
    expect(result.status).toBe("failed");
    expect(result.warning).toContain("zero files");
    expect(f.summaries[0]?.body).toContain("**Failed:**");
    expect(f.reviews).toEqual([]);
  }, subprocessTimeout);
});

test("the parallel walkthrough gets the same change and policy but no findings", async () => {
  const f = await fixture();
  f.pull.body = "Adjust the initial value.";
  const started = Promise.withResolvers<void>();
  const engine = fakeEngine({ review: async () => {
    await started.promise;
    return report([finding({ title: "Private finding" })]);
  } });
  let seen = "";
  engine.walkthrough = async (input) => {
    started.resolve();
    seen = JSON.stringify(input);
    return JSON.stringify({ summary: "Starts at two.", changes: [{ area: "Counter", files: ["src/app.ts"], what: "Sets the default." }] });
  };
  const result = await f.run(engine);
  expect(result.status).toBe("complete");
  expect(seen).toContain(f.head);
  expect(seen).toContain("Adjust the initial value.");
  expect(seen).toContain("src/app.ts");
  expect(seen).not.toMatch(/Private finding|"findings":/);
  expect(f.summaries[0]?.body).toContain("**What this PR does.** Starts at two.");
  expect(f.reviews[0]?.comments[0]?.body).toContain("Private finding");
  expect(f.reviews[0]?.comments[0]?.body).not.toContain("Starts at two.");
}, subprocessTimeout);

test("walkthrough failures, invalid output and an engine that ignores abort never hold up the review", async () => {
  const f = await fixture();
  for (const mode of ["throw", "invalid", "pending"]) {
    const engine = fakeEngine({ review: report([finding()]) });
    let aborted = false;
    engine.walkthrough = async (_, signal) => {
      if (mode === "throw") throw new Error(key);
      if (mode === "invalid") return '{"summary":"Wrong shape","changes":[],"findings":[]}';
      signal.addEventListener("abort", () => { aborted = true; });
      return new Promise(() => {});
    };
    expect(await f.run(engine)).toEqual({ exitCode: 0, status: "complete", warning: null, findings: 1 });
    const body = f.summaries[0]!.body;
    expect(body).toMatch(/<b>Review details<\/b>[^]*\| Walkthrough \| Unavailable/);
    expect(body).toContain("Off by one");
    expect(body).not.toMatch(/What this PR does|inert-model-secret/);
    if (mode === "pending") expect(aborted).toBe(true);
  }
}, subprocessTimeout);

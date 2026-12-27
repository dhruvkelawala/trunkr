import { describe, expect, test } from "bun:test";
import { findingKey, parseState, renderState } from "../src/findings.ts";
import { GitHubRequestError, type LivePullRequest } from "../src/forge.ts";
import type { Engine } from "../src/engine.ts";
import { piEngine } from "../src/pi-engine.ts";
import { modelEndpoint, piOptions, piTimeout, submit, submitEmpty } from "./pi-support.ts";
import { verdictPatch } from "../src/verdict-patch.ts";
import { Pipeline } from "../src/pipeline.ts";
import { GitHubWriteError, type CommandComment, type InlineComment, type PrComment, type PrThread } from "../src/pr-forge.ts";
import { readRefreshInputs, summaryMarker } from "../src/pr-output.ts";
import { prSink } from "../src/pr-sink.ts";
import { eligibleComment, refreshTriage } from "../src/refresh-triage.ts";
import { pullRequest } from "../src/pull-request.ts";
import { comparesPairs, config, fakeClock, fakeEngine, finding, makeRepo, report, run, subprocessTimeout, tempDir, testEnv, trunkrHome, verdicts } from "./support.ts";

const self = 17;
const repoName = "octo/app";
const sourceCode = (value: number) => `export const a = ${value};\nexport const unchanged = 1;\n`;
const key = "inert-model-secret-012345";

async function fixture(padding = "") {
  const repo = await makeRepo({ "src/app.ts": sourceCode(1) + padding });
  async function commit(value: number) {
    await repo.write("src/app.ts", sourceCode(value) + padding);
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
  const commands: CommandComment[] = [];
  const issues = new Set<number>();
  const lookups: number[] = [];
  const threads: PrThread[] = [];
  const reviews: { head: string; comments: InlineComment[] }[] = [];
  const writes: string[] = [];
  let afterWrite = (_name: string) => {};
  let beforeWrite = (_name: string) => {};
  let beforeThreads = () => {};
  let beforeCommands = () => {};
  function write(name: string, change: () => void) {
    writes.push(name);
    beforeWrite(name);
    change();
    afterWrite(name);
  }
  const remoteReads: string[] = [];
  const forge = {
    appIdentity: true,
    gitRemote() {
      remoteReads.push(repo.dir);
      return { url: repo.dir, env: {} };
    },
    async getLivePullRequest() { return { ...pull }; },
    async identity() { return self; },
    async summaries() { return summaries.map((comment) => ({ ...comment })); },
    async commandComments() { beforeCommands(); return commands; },
    async issueExists(number: number) { lookups.push(number); return issues.has(number); },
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
    forge, remoteReads, repo, pull, head, base, summaries, commands, issues, lookups, threads, reviews, writes, previews, commit,
    before(hook: typeof beforeWrite) { beforeWrite = hook; },
    after(hook: typeof afterWrite) { afterWrite = hook; },
    readCommands(hook: typeof beforeCommands) { beforeCommands = hook; },
    readThreads(hook: () => void) { beforeThreads = hook; },
    async run(engine: Engine = fakeEngine({ review: report([finding()]) }), options: { rebaseReview?: "full" | "scoped"; trunkrVersion?: string; reviewSettings?: object; dryRun?: boolean; resolveThreads?: boolean; triageState?: boolean } = {}, checkout = repo.dir) {
      const target = { repo: repoName, number: 7, head: pull.headRefOid };
      const source = pullRequest({ target, checkout, forge });
      const sink = prSink({ target, source, forge, secrets: [key], appendSummary: async (body) => { previews.push(body); }, ...options });
      const result = await Pipeline.run(source, config({ secrets: [key] }), engine, sink, fakeClock());
      if (result.status === "complete" && options.rebaseReview === "scoped") {
        const state = parseState(previews.at(-1)!)!;
        expect(state.head).toBe(pull.headRefOid);
        expect(!!state.rebase_fallback).toBe(!state.review);
      }
      return result;
    },
  };
}

describe("PR review delivery", () => {
  test("discloses the verifier selection on clean and failed runs without claiming a verify pass", async () => {
    const f = await fixture();
    const verification = { verify_model: "backup", verify_fallback: { primary: "primary", status: "429" } };
    for (const review of [report([]), "invalid"]) {
      await f.run(fakeEngine({ preflight: { ok: true, verification }, review }));
      for (const text of [f.previews.at(-1)!, f.summaries[0]!.body]) {
        expect(text).toContain("Selected backup for verify because primary was unavailable (429)");
        expect(text).not.toContain("Verify ran on");
      }
    }
  }, subprocessTimeout);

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

  test("shows what a review could not check even when it read every file", async () => {
    const f = await fixture();
    const review = JSON.parse(report([]));
    review.coverage.context_limits = ["Did not assess how the check could be bypassed"];
    await f.run(fakeEngine({ review: JSON.stringify(review) }));
    const body = f.summaries[0]!.body;
    expect(body).toMatch(/<b>Files<\/b> · \d+ reviewed.* · 1 context limit</);
    expect(body).toContain("Context limits:\n\n- Did not assess how the check could be bypassed");
    expect(body).not.toContain("Not reviewed");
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

  test("a downgrade edits the open thread to medium without a prompt and a later fix adds its banner", async () => {
    const f = await fixture();
    await f.run(fakeEngine({ review: report([finding({ severity: "high" })]) }));
    expect(f.threads.length).toBe(1);
    const root = f.threads[0]!.root!;
    expect(root.body).toContain("🟠 **High**");
    expect(root.body).toContain("Prompt for AI agents");

    f.pull.headRefOid = await f.commit(3);
    await f.run(fakeEngine({ review: report([finding({ severity: "medium", operation: "Skips the last count." })]) }));
    expect(f.summaries[0]?.body).toContain("**What happens.** Skips the last count.");
    expect(f.writes).toEqual(["review", "create summary", "edit finding", "edit summary"]);
    expect(root.body).toContain("🟡 **Medium**");
    expect(root.body).not.toContain("Prompt for AI agents");
    expect(parseState(root.body)?.findings).toEqual(parseState(f.summaries[0]!.body)?.findings);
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

  test("a high fix becoming a note drops its prompt and becoming a fix again restores it in place", async () => {
    const f = await fixture();
    await f.run();
    const root = f.threads[0]!.root!;
    f.pull.headRefOid = await f.commit(3);
    await f.run(fakeEngine({ review: report([finding({ tier: "note" })]) }));
    expect(root.body).toContain("💬 **Note**");
    expect(root.body).not.toContain("Prompt for AI agents");

    f.pull.headRefOid = await f.commit(4);
    await f.run();
    expect(root.body).toContain("🟠 **High**");
    expect(root.body).toContain("Prompt for AI agents");
    expect(root.body).toContain(`current code at ${f.pull.headRefOid.slice(0, 7)}`);
    expect(f.writes).toEqual(["review", "create summary", "edit finding", "edit summary", "edit finding", "edit summary"]);
  }, subprocessTimeout);

  test("a severity change within act-on updates the prompt once across successive heads", async () => {
    const f = await fixture();
    await f.run();
    const critical = () => fakeEngine({ review: report([finding({ severity: "critical" })]) });
    f.pull.headRefOid = await f.commit(3);
    await f.run(critical());
    const body = f.threads[0]!.root!.body;
    expect(body).toContain("🔴 **Critical**");
    expect(body).toContain(`current code at ${f.pull.headRefOid.slice(0, 7)}`);

    f.pull.headRefOid = await f.commit(4);
    await f.run(critical());
    expect(f.threads[0]!.root!.body).toBe(body);
    expect(f.writes).toEqual(["review", "create summary", "edit finding", "edit summary", "edit summary"]);
  }, subprocessTimeout);

  for (const triageState of [false, true]) {
    test(`unchanged severity and eligibility leave the open thread untouched with triage=${triageState}`, async () => {
      const f = await fixture();
      await f.run(undefined, { triageState });
      f.pull.headRefOid = await f.commit(3);
      await f.run(fakeEngine({ review: report([finding({ operation: "Skips the last count." })]) }), { triageState });
      expect(f.writes).toEqual(["review", "create summary", "edit summary"]);
    }, subprocessTimeout);
  }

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

const triage = { triageState: true };
const counterKey = findingKey(finding());
const resolver = { login: "river", databaseId: 21 };
const at = "2026-11-05T12:00:00Z";
function command(body: string, changes: Partial<CommandComment> = {}): CommandComment {
  return {
    id: 90, body, author: resolver, kind: "User", association: "MEMBER", editor: null, at,
    url: "https://github.com/octo/app/pull/7#issuecomment-90", ...changes,
  };
}

describe("opt-in PR triage", () => {
  test("default and explicit false preserve the original summary, inline and hidden state bytes", async () => {
    const f = await fixture();
    f.commands.push(command(`trunkr: tracked ${counterKey} #42`));
    f.issues.add(42);
    await f.run(undefined, { dryRun: true });
    await f.run(undefined, { dryRun: true, triageState: false });
    expect(f.lookups).toEqual([]);
    expect(f.previews[1]).toBe(f.previews[0]);
    await f.run(undefined, { dryRun: true, rebaseReview: "full" });
    expect(f.previews[2]).toBe(f.previews[0]);
    const baseline = f.previews[0]!.replace(/,"patch_id":"[a-f0-9]{64}","trunkr_version":"[^"]+","config_digest":"[a-f0-9]{64}"/, "");
    const stable = baseline.replaceAll(f.head, "HEAD").replaceAll(f.base, "BASE")
      .replaceAll(f.head.slice(0, 7), "head").replaceAll(f.base.slice(0, 7), "base");
    // Digest captured before introducing triage, including both hidden comments.
    expect(new Bun.CryptoHasher("sha256").update(stable).digest("hex")).toBe("d757f712c5f01ed288f10d4a836bd4ce722158f332ef9b75d684222b3d750fbc");
  }, subprocessTimeout);

  test("only open high and critical fixes act, across all tier and severity pairs", async () => {
    const f = await fixture();
    const findings = (["fix", "note"] as const).flatMap(tier => (["critical", "high", "medium", "low"] as const)
      .map(severity => finding({ tier, severity, title: `${severity} ${tier}` })));
    await f.run(fakeEngine({ review: report(findings) }), triage);
    const state = parseState(f.summaries[0]!.body)!;
    expect(state.findings.map(item => item.bucket)).toEqual(["act", "act", ...Array(6).fill("consider")]);
    expect(f.threads.map(t => parseState(t.root!.body)?.findings[0]?.bucket)).toEqual(["act", "act"]);
  }, subprocessTimeout);

  test("only trusted users and the posting App can resolve, with attributable edits", async () => {
    const f = await fixture();
    const actors: Partial<CommandComment>[] = [
      { association: "OWNER" }, { association: "MEMBER" }, { association: "COLLABORATOR", editor: 21 },
      { kind: "Bot", author: { login: "trunkr", databaseId: self }, association: "NONE" },
      { association: "NONE" }, { association: "CONTRIBUTOR" }, { association: "FIRST_TIMER" },
      { association: "FIRST_TIME_CONTRIBUTOR" }, { association: "MANNEQUIN" },
      { kind: "Bot", author: { login: "other", databaseId: 30 }, association: "OWNER" },
      { editor: 22 }, { editor: -1 },
    ];
    const findings = actors.map((_, index) => finding({ title: `Counter ${index}` }));
    f.commands.push(...actors.map((actor, index) => command(`trunkr: decline ${findingKey(findings[index]!)} unnecessary`, actor)));
    await f.run(fakeEngine({ review: report(findings) }), triage);
    const items = parseState(f.summaries[0]!.body)!.findings;
    expect(items.map(f => f.status)).toEqual([...Array(4).fill("declined"), ...Array(8).fill("open")]);
    expect(items[3]?.resolved_by).toEqual({ login: "trunkr", databaseId: self });
    expect(f.threads.length).toBe(8);
  }, subprocessTimeout);

  test("rereads edited and deleted commands at the same head and updates the existing thread", async () => {
    const f = await fixture();
    await f.run();
    const state = () => parseState(f.summaries[0]!.body)!.findings[0]!;
    const comment = command(`Some context\r\ntrunkr: tracked ${counterKey} #42\r\ntrunkr: decline 111111111111 stale`);
    f.commands.push(comment);
    f.issues.add(42);
    await f.run(undefined, triage);
    expect(state()).toMatchObject({ status: "tracked", issue: 42, bucket: "consider", resolved_by: resolver, resolved_at: at, comment_url: comment.url });
    expect(f.summaries[0]!.body).toContain("unknown finding `111111111111`");
    expect(f.summaries[0]!.body).toMatch(/<summary>.*Resolved findings.*<\/summary>[^]*tracked[^]*river/);
    expect(f.summaries[0]!.body).not.toContain("Prompt for AI agents");
    expect(f.summaries[0]!.body).toContain("No open findings.");
    expect(f.threads[0]!.root!.body).not.toContain("Prompt for AI agents");
    comment.at = "2026-11-06T12:00:00Z";
    comment.editor = resolver.databaseId;
    comment.body = `trunkr: decline ${counterKey} intentional @octo -->`;
    await f.run(undefined, triage);
    expect(state()).toMatchObject({ status: "declined", reason: "intentional @octo -->", resolved_at: comment.at, resolved_by: resolver });
    expect(state().issue).toBe(undefined);
    expect(parseState(f.threads[0]!.root!.body)?.findings[0]).toEqual(state());
    expect(f.summaries[0]!.body.split("## trunkr review")[1]).not.toContain("@octo");
    comment.body = `trunkr: decline ${counterKey} different reason`;
    await f.run(undefined, triage);
    expect(parseState(f.threads[0]!.root!.body)?.findings[0]?.reason).toBe("different reason");
    f.commands.pop();
    await f.run(undefined, triage);
    expect(state()).toMatchObject({ status: "open", bucket: "act" });
    expect(state().resolved_by).toBe(undefined);
    expect(f.threads[0]!.root!.body).toContain("Prompt for AI agents");
    expect(f.reviews.length).toBe(1);
    await f.run();
    expect(state().bucket).toBe(undefined);
    expect(f.threads[0]!.root!.body).not.toContain('"bucket"');
  }, subprocessTimeout);

  test("ignores missing issues, foreign references, quoted examples, blank reasons and unknown keys", async () => {
    const f = await fixture();
    f.commands.push(command([
      `trunkr: tracked ${counterKey} #404`, `trunkr: tracked ${counterKey} other/repo#42`,
      `trunkr: tracked ${counterKey} #42 trailing`, `> trunkr: decline ${counterKey} quoted`,
      `trunkr: decline ${counterKey}   `, "trunkr: tracked 111111111111 #4",
    ].join("\n")));
    await f.run(undefined, triage);
    expect(f.lookups).toEqual([404]);
    expect(parseState(f.summaries[0]!.body)!.findings[0]).toMatchObject({ status: "open", bucket: "act" });
    expect(f.summaries[0]!.body).toContain("Could not verify `#404`");
    expect(f.summaries[0]!.body).toContain("unknown finding `111111111111`");
  }, subprocessTimeout);

  for (const [answer, inherits] of [["holds", true], ["fails", false], ["unclear", false], ["nothing", false]] as const) {
    test(`a nearby finding ${inherits ? "takes over" : "does not take over"} a decline when the same-problem check says ${answer}`, async () => {
      const f = await fixture();
      const old = finding({ severity: "low", title: "Empty labels become null" });
      f.commands.push(command(`trunkr: decline ${findingKey(old)} DISMISSAL-REASON`));
      await f.run(fakeEngine({ review: report([old]) }), triage);
      f.pull.headRefOid = await f.commit(3);
      const fresh = finding({ severity: "medium", title: "A zero limit returns every row", start_line: 2, end_line: 2 });
      const asked: string[] = [];
      await f.run(fakeEngine({ review: report([fresh]), verify: ({ prompt, findings }) => {
        if (!comparesPairs(prompt)) return verdicts(findings.map(() => ({})));
        asked.push(prompt);
        return answer === "nothing" ? verdicts([]) : verdicts([{}]).replace("holds", answer);
      } }), triage);

      expect(asked.length).toBe(1);
      const [pair] = JSON.parse(asked[0]!.slice(asked[0]!.lastIndexOf("<findings>") + 10, asked[0]!.lastIndexOf("</findings>")));
      expect([pair.new.title, pair.earlier.title]).toEqual([fresh.title, old.title]);
      // The model must judge the problems, not the decision about them.
      expect(asked[0]).not.toMatch(/DISMISSAL-REASON|declined|resolved_by|"key"/);
      const items = parseState(f.summaries[0]!.body)!.findings;
      expect(items.map(item => [item.title, item.key, item.status])).toEqual(inherits
        ? [[fresh.title, findingKey(old), "declined"]]
        : [[fresh.title, findingKey(fresh), "open"], [old.title, findingKey(old), "declined"]]);
    }, subprocessTimeout);
  }

  for (const [decision, status, answer] of [
    ["decline", "declined", "fails"], ["tracked", "tracked", "fails"],
    ["decline", "declined", "holds"], ["tracked", "tracked", "holds"],
    ["decline", "declined", "missing"], ["tracked", "tracked", "error"],
  ] as const) {
    test(`a distant repeated title with changed text checks before inheriting ${decision} (${answer})`, async () => {
      const f = await fixture("// padding\n".repeat(100));
      const old = finding({
        title: "Missing null check", start_line: 90, end_line: 91,
        input: "an absent user", operation: "reads user.id", consequence: "login throws",
      });
      const fresh = finding({ title: old.title, input: "an empty cart", operation: "reads item.price", consequence: "checkout throws" });
      const key = findingKey(old);
      f.issues.add(42);
      f.commands.push(command(`trunkr: ${decision} ${key} ${decision === "tracked" ? "#42" : "intentional"}`));
      await f.run(fakeEngine({ review: report([old]) }), triage);
      const before = parseState(f.summaries[0]!.body)!;
      expect(before.findings[0]?.status).toBe(status);
      f.pull.headRefOid = await f.commit(3);
      const asked: string[] = [];
      const engine = fakeEngine({ review: report([fresh]) });
      engine.compare = async ({ prompt }) => {
        asked.push(prompt);
        if (answer === "error") throw new Error("comparison unavailable");
        return answer === "missing" ? verdicts([]) : verdicts([{}]).replace("holds", answer);
      };
      const result = await f.run(engine, triage);
      expect(asked.length).toBe(1);
      expect(asked[0]).toContain(old.input);
      expect(asked[0]).toContain(fresh.input);
      expect(asked[0]).not.toMatch(/"key"|"issue"|"reason": "intentional"|resolved_by/);
      const after = parseState(f.summaries[0]!.body)!;
      if (answer === "error") {
        expect(result.status).toBe("failed");
        expect(after).toEqual(before);
        return;
      }
      expect(result.status).toBe("complete");
      if (answer === "holds") {
        expect(after.findings.length).toBe(1);
        expect(after.findings[0]).toMatchObject({ key, status, input: fresh.input });
      } else {
        expect(after.findings.length).toBe(2);
        expect(after.findings[0]).toMatchObject({ status: "open", bucket: "act", input: fresh.input });
        expect(after.findings[0]?.key).not.toBe(key);
        expect(after.findings[1]).toMatchObject({ key, status, input: old.input });
        expect(f.reviews[0]?.comments[0]?.body).toContain(fresh.input);
      }
    }, subprocessTimeout);
  }

  for (const [reason, changes] of [
    ["identical text", { start_line: 90, end_line: 90 }],
    ["a gap of 15 lines", { start_line: 16, end_line: 19, consequence: "a different total" }],
  ] as const) {
    test(`a repeated title with ${reason} keeps its decline without a same-problem check`, async () => {
      const f = await fixture();
      f.commands.push(command(`trunkr: decline ${counterKey} intentional`));
      await f.run(undefined, triage);
      f.pull.headRefOid = await f.commit(3);
      const engine = fakeEngine({ review: report([finding(changes)]) });
      await f.run(engine, triage);
      expect(engine.calls.filter(call => call === "verify").length).toBe(2);
      expect(parseState(f.summaries[0]!.body)!.findings.map(item => [item.key, item.status])).toEqual([[counterKey, "declined"]]);
    }, subprocessTimeout);
  }

  test("a nearby new critical finding cannot inherit a decline from a rechecked fix", async () => {
    const f = await fixture();
    const old = finding({ severity: "low", title: "Extra count", start_line: 3, end_line: 3 });
    f.commands.push(command(`trunkr: decline ${findingKey(old)} intentional`));
    await f.run(fakeEngine({ review: report([old]) }), triage);
    f.pull.headRefOid = await f.commit(3);
    const fresh = finding({ severity: "critical", title: "Count lost" });
    const engine = fakeEngine({ review: report([fresh]), verify: ({ findings }) =>
      findings[0]?.title === old.title ? verdicts([{}]).replace('"premise":"holds"', '"premise":"fails"') : verdicts([{}]) });
    await f.run(engine, triage);
    const items = parseState(f.summaries[0]!.body)!.findings;
    expect(items.map(item => [item.key, item.status, item.bucket])).toEqual([
      [findingKey(fresh), "open", "act"], [findingKey(old), "fixed", "consider"],
    ]);
    expect(f.reviews[0]?.comments[0]?.body).toContain("Count lost");
    expect(f.summaries[0]!.body).toContain("**1** new · **0** still open · **1** fixed");
  }, subprocessTimeout);

  test("a failed command read preserves the trusted prior snapshot with a failure notice", async () => {
    const f = await fixture();
    f.commands.push(command(`trunkr: decline ${counterKey} intentional`));
    await f.run(undefined, triage);
    const before = parseState(f.summaries[0]!.body)!;
    expect(before.findings[0]?.status).toBe("declined");
    f.pull.headRefOid = await f.commit(3);
    f.readCommands(() => { throw new GitHubRequestError("comments unavailable", 403); });
    await f.run(undefined, triage);
    expect(f.summaries[0]!.body).toContain("**Failed:**");
    expect(parseState(f.summaries[0]!.body)).toEqual(before);
  }, subprocessTimeout);

  test("a previously verified issue must still exist on the next run", async () => {
    const f = await fixture();
    f.commands.push(command(`trunkr: tracked ${counterKey} #42`));
    f.issues.add(42);
    await f.run(undefined, triage);
    f.issues.delete(42);
    await f.run(undefined, triage);
    expect(f.lookups).toEqual([42, 42]);
    expect(f.summaries[0]!.body).toContain("Could not verify `#42`");
    expect(parseState(f.summaries[0]!.body)?.findings[0]).toMatchObject({ status: "open", bucket: "act" });
  }, subprocessTimeout);

  test("a failed publication keeps prior buckets without reviving a deleted command", async () => {
    const f = await fixture();
    f.commands.push(command(`trunkr: decline ${counterKey} intentional`));
    await f.run(undefined, triage);
    f.commands.pop();
    f.before(name => { if (name === "review") throw new GitHubWriteError(403, "create review"); });
    await f.run(undefined, triage);
    expect(f.summaries[0]!.body).toContain("**Failed:**");
    expect(parseState(f.summaries[0]!.body)?.findings[0]).toMatchObject({ status: "open", bucket: "act" });
  }, subprocessTimeout);

  test("orders valid commands by last edit, comment ID, then line", async () => {
    const f = await fixture();
    const decline = `trunkr: decline ${counterKey}`;
    f.commands.push(command(`${decline} first\n${decline} last`, { id: 91 }),
      command(`${decline} earlier`), command(`${decline} oldest`, { id: 92, at: "2026-11-01T12:00:00Z" }));
    await f.run(undefined, triage);
    expect(parseState(f.summaries[0]!.body)!.findings[0]?.reason).toBe("last");
    f.commands[1]!.at = "2026-11-07T12:00:00Z";
    await f.run(undefined, triage);
    expect(parseState(f.summaries[0]!.body)!.findings[0]?.reason).toBe("earlier");
  }, subprocessTimeout);

  test("rechecks both resolution types without showing any triage fields to verify and fixed wins", async () => {
    const f = await fixture();
    const other = finding({ title: "Second counter" });
    f.commands.push(command(`trunkr: tracked ${counterKey} #42\ntrunkr: decline ${findingKey(other)} intentional`));
    f.issues.add(42);
    await f.run(fakeEngine({ review: report([finding(), other]) }), triage);
    expect(parseState(f.summaries[0]!.body)!.findings.map(f => f.status)).toEqual(["tracked", "declined"]);
    f.pull.headRefOid = await f.commit(3);
    let checked: unknown;
    const engine = fakeEngine({ review: report([]), verify: ({ findings }) => {
      checked = findings;
      return verdicts([{}, {}]).replaceAll('"premise":"holds"', '"premise":"fails"');
    } });
    await f.run(engine, triage);
    expect(checked).toEqual([finding(), other]);
    expect(parseState(f.summaries[0]!.body)!.findings.map(f => [f.status, f.bucket, f.resolved_by]))
      .toEqual([["fixed", "consider", undefined], ["fixed", "consider", undefined]]);
    expect(f.summaries[0]!.body).not.toContain("Resolved findings");
  }, subprocessTimeout);
});

describe("comment-triggered triage refresh", () => {
  const body = `Context\r\ntrunkr:\ttracked ${counterKey} #42\r\n`;
  const user = { type: "User", id: 21 };
  const comment = { user, author_association: "MEMBER", body };
  const issue = { number: 7, pull_request: {} };
  const event = { action: "created", repository: { full_name: repoName }, issue, comment };
  const target = { repo: repoName, number: 7 };
  const signal = () => AbortSignal.timeout(10_000);

  test("preflight requires a same-repository PR, trusted author and exact command or edit/delete", async () => {
    const f = await fixture();
    const check = (overrides = {}, app = "trunkr-octo") =>
      eligibleComment({ ...event, ...overrides }, repoName, app, f.forge, signal());
    for (const author_association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      expect(await check({ comment: { ...comment, author_association } })).toBe(true);
    }
    for (const author_association of ["NONE", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN", ""]) {
      expect(await check({ action: "deleted", comment: { ...comment, author_association } })).toBe(false);
    }
    const bot = { ...comment, user: { type: "Bot", id: self }, author_association: "NONE" };
    expect(await check({ comment: bot })).toBe(true);
    expect(await check({ comment: bot }, "")).toBe(false);
    expect(await check({ comment: bot }, "github-actions")).toBe(false);
    expect(await check({ comment: { ...comment, user: { type: "Bot", id: 99 } } })).toBe(false);
    expect(await check({ action: "edited", comment: { ...bot, body: "<!-- trunkr:summary -->\n" } })).toBe(false);
    for (const body of ["", "trunkr: decline bad reason", `trunkr: decline ${counterKey}   `,
      `> trunkr: tracked ${counterKey} #42`, `trunkr: tracked ${counterKey} #042`, `trunkr: tracked ${counterKey} #1 text`]) {
      expect(await check({ comment: { ...comment, body } })).toBe(false);
    }
    expect(await check({ comment: { ...comment, body: `trunkr: decline ${counterKey} by design` } })).toBe(true);
    for (const action of ["edited", "deleted"]) expect(await check({ action, comment: { ...comment, body: "" } })).toBe(true);
    expect(await check({ action: "other" })).toBe(false);
    expect(await check({ issue: { number: 7 } })).toBe(false);
    expect(await check({ repository: { full_name: "other/app" } })).toBe(false);
    for (const headRepo of ["fork/app", null]) {
      f.pull.headRepo = headRepo;
      expect(await check()).toBe(false);
    }
    f.pull.headRepo = repoName;
    f.pull.baseRepo = "other/app";
    expect(await check()).toBe(false);
    expect(f.writes).toEqual([]);
  }, subprocessTimeout);

  for (const mode of ["full", "scoped"] as const) {
    test(`long fixed history makes room for tracked replies in ${mode} mode`, async () => {
      const f = await fixture();
      const options = { ...triage, rebaseReview: mode };
      await f.run(undefined, options);
      const summary = f.summaries[0]!;
      const state = parseState(summary.body)!;
      const fixed = Array.from({ length: 42 }, (_, i) => ({
        ...state.findings[0]!, key: i.toString(16).padStart(12, "0"), status: "fixed" as const,
        bucket: "consider" as const, fixed_in: f.head, input: "x".repeat(950),
      }));
      state.findings.push(...fixed);
      const header = () => `${summaryMarker}\n${renderState(state)}\n`;
      fixed[0]!.input += "x".repeat(59_432 - header().length);
      summary.body = header();
      const review = JSON.parse(report([finding()]));
      review.coverage.context_limits = ["y".repeat(5_000)];
      await f.run(fakeEngine({ review: JSON.stringify(review) }), options);
      expect(summary.body.length).toBeLessThanOrEqual(65_536);
      expect(!!readRefreshInputs(summary.body)).toBe(true);
      const saved = parseState(summary.body)!;
      expect(saved.findings.map(item => item.key)).toEqual([counterKey]);
      expect(saved.compact_fixed?.length).toBe(mode === "scoped" ? 42 : undefined);
      f.commands.push(command(`trunkr: tracked ${counterKey} #42`));
      f.issues.add(42);
      await refreshTriage(target, f.forge, signal());
      expect(parseState(summary.body)?.findings[0]).toMatchObject({ status: "tracked", issue: 42 });
      expect(summary.body.length).toBeLessThanOrEqual(65_536);
    }, subprocessTimeout);
  }

  test("the PR, job summary and triage refresh keep the reviewer switch", async () => {
    const f = await fixture();
    const switched = { model: "gpt-backup", primary: "gpt-astra", status: "refused" };
    await f.run({ ...fakeEngine({ review: report([finding()]) }), reviewFallback: () => switched }, triage);
    f.commands.push(command(body));
    f.issues.add(42);
    await refreshTriage(target, f.forge, signal());
    expect(f.writes).toContain("edit summary");
    for (const text of [f.previews[0]!, f.summaries[0]!.body]) {
      expect(text).toContain("Review switched to gpt-backup because gpt-astra refused the review");
      expect(text).toContain("model gpt-backup");
    }
  }, subprocessTimeout);

  test("the PR, job summary and triage refresh keep the verifier switch and model", async () => {
    const f = await fixture();
    const verification = { verify_model: "gpt-backup", verify_fallback: { primary: "claude-primary", status: "503" } };
    await f.run(fakeEngine({ preflight: { ok: true, verification }, review: report([finding()]) }), triage);
    f.commands.push(command(body));
    f.issues.add(42);
    await refreshTriage(target, f.forge, signal());
    expect(f.writes).toContain("edit summary");
    for (const text of [f.previews[0]!, f.summaries[0]!.body]) {
      expect(text).toContain("Tests not run.\n\nVerify ran on gpt-backup because claude-primary was unavailable (503)");
      expect(parseState(text)?.verify_model).toBe("gpt-backup");
    }
  }, subprocessTimeout);

  test("edits only the summary and matches the next same-head review byte for byte, including edits and deletion", async () => {
    const f = await fixture();
    const review = () => f.run(fakeEngine({ review: report([finding(), finding({ severity: "low", title: "Other" })]) }), triage);
    await review();
    const live = command(body);
    f.commands.push(live);
    f.issues.add(42);
    const summary = () => f.summaries[0]!.body;
    for (const status of ["tracked", "declined", "open"]) {
      if (status === "declined") Object.assign(live, { body: `trunkr: decline ${counterKey} intended`, editor: 21 });
      if (status === "open") f.commands.pop();
      f.writes.length = 0;
      const threads = JSON.stringify(f.threads);
      await refreshTriage(target, f.forge, signal());
      expect(f.writes).toEqual(["edit summary"]);
      expect(JSON.stringify(f.threads)).toBe(threads);
      const refreshed = summary();
      expect(parseState(refreshed)?.findings[0]?.status).toBe(status);
      await refreshTriage(target, f.forge, signal());
      expect(f.writes).toEqual(["edit summary"]);
      expect((await review()).status).toBe("complete");
      expect(summary()).toBe(refreshed);
    }
  }, subprocessTimeout);

  test("refuses missing, untrusted, disabled or stale state, including a move during command reads", async () => {
    const f = await fixture();
    const refresh = () => refreshTriage(target, f.forge, signal());
    f.commands.push(command(body));
    await refresh();
    expect(f.writes).toEqual([]);
    await f.run();
    f.writes.length = 0;
    await refresh();
    expect(f.writes).toEqual([]);
    f.commands.length = 0;
    await f.run(undefined, triage);
    f.commands.push(command(`trunkr: decline ${counterKey} intended`));
    f.writes.length = 0;
    const summary = f.summaries[0]!;
    const trusted = { ...summary };
    for (const override of [{ author: 31 }, { editor: 31 }, { body: "<!-- trunkr:summary -->\ninvalid" }]) {
      Object.assign(summary, trusted, override);
      await refresh();
    }
    Object.assign(summary, trusted);
    f.pull.headRefOid = "f".repeat(40);
    await refresh();
    f.pull.headRefOid = f.head;
    f.readCommands(() => { f.pull.headRefOid = "d".repeat(40); });
    await refresh();
    expect(f.writes).toEqual([]);
    expect(summary).toEqual(trusted);
  }, subprocessTimeout);
});

test("refresh ignores unrelated edits, rechecks tracked issues and never overwrites a newly edited summary", async () => {
  const f = await fixture();
  const target = { repo: repoName, number: 7 };
  const refresh = () => refreshTriage(target, f.forge, AbortSignal.timeout(10_000));
  await f.run(undefined, triage);
  f.writes.length = 0;
  f.commands.push(command("ordinary edit"));
  await refresh();
  expect(f.writes).toEqual([]);
  f.commands.push(command(`trunkr: tracked ${counterKey} #42`));
  f.issues.add(42);
  await refresh();
  f.issues.clear();
  await refresh();
  expect(parseState(f.summaries[0]!.body)?.findings[0]?.status).toBe("open");
  expect(f.summaries[0]!.body).toContain("Could not verify `#42`");
  f.commands.pop();
  await refresh();
  expect(f.summaries[0]!.body).not.toContain("Could not verify");
  f.commands.push(command(`trunkr: decline ${counterKey} intended`));
  f.readCommands(() => { f.summaries[0]!.editor = 23; });
  await refresh();
  expect(f.writes).toEqual(["edit summary", "edit summary", "edit summary"]);
}, subprocessTimeout);

test("an opted-in review with no findings still reports and clears unknown key notices", async () => {
  const f = await fixture();
  await f.run(fakeEngine({ review: report([]) }), triage);
  const refresh = () => refreshTriage({ repo: repoName, number: 7 }, f.forge, AbortSignal.timeout(10_000));
  f.commands.push(command(`trunkr: decline ${counterKey} intended`));
  await refresh();
  expect(f.summaries[0]!.body).toContain("unknown finding");
  f.commands.pop();
  await refresh();
  expect(f.summaries[0]!.body).not.toContain("unknown finding");
}, subprocessTimeout);

test("the Actions entry point reads the event for eligibility and patches only the live summary", async () => {
  const f = await fixture();
  await f.run(undefined, triage);
  const cwd = await tempDir();
  const bot = { __typename: "Bot", login: "trunkr-octo", databaseId: self };
  const author = { __typename: "User", ...resolver };
  const page = (nodes: object[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
  const writes: string[] = [];
  let summary = f.summaries[0]!.body;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/repos/octo/app/pulls/7") return Response.json({
      head: { repo: { full_name: repoName }, sha: f.head }, base: { repo: { full_name: repoName }, sha: f.base },
    });
    if (request.method === "GET" && path === "/users/trunkr-octo%5Bbot%5D") {
      return Response.json({ type: "Bot", login: "trunkr-octo[bot]", id: self });
    }
    if (request.method === "POST" && path === "/graphql" && (await request.json()).query.startsWith("query(")) {
      const comments = page([
        { fullDatabaseId: "88", body: summary, author: bot, editor: null, lastEditedAt: null },
        { fullDatabaseId: "90", body: `trunkr: decline ${counterKey} edited`, author, editor: author,
          authorAssociation: "MEMBER", lastEditedAt: at, url: command("").url },
      ]);
      return Response.json({ data: { repository: { pullRequest: { comments, reviewThreads: page([]) } } } });
    }
    writes.push(`${request.method} ${path}`);
    if (request.method === "PATCH") summary = (await request.json()).body;
    return Response.json({});
  } });
  try {
    const event = { action: "created", repository: { full_name: repoName }, issue: { number: 7, pull_request: {} },
      comment: { user: { type: "User", id: 21 }, author_association: "MEMBER", body: `trunkr: tracked ${counterKey} #42` } };
    const invoke = async (mode: string) => {
      await Bun.write(`${cwd}/event`, JSON.stringify(event));
      return run([process.execPath, "--no-env-file", "--config=/dev/null", `${trunkrHome}/src/refresh-triage-action.ts`], {
        cwd, env: {
          ...testEnv, TRUNKR_MODE: mode, TRUNKR_APP_SLUG: "trunkr-octo", GITHUB_TOKEN: "inert-token",
          GITHUB_EVENT_NAME: "issue_comment", GITHUB_REPOSITORY: repoName, GITHUB_EVENT_PATH: `${cwd}/event`,
          GITHUB_STEP_SUMMARY: `${cwd}/step`, GITHUB_OUTPUT: `${cwd}/output`, GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
        },
      });
    };
    await invoke("check");
    expect(await Bun.file(`${cwd}/output`).text()).toBe("eligible=true\n");
    expect(writes).toEqual([]);
    await invoke("refresh");
    expect(writes).toEqual(["PATCH /repos/octo/app/issues/comments/88"]);
    expect(parseState(summary)?.findings[0]).toMatchObject({ status: "declined", reason: "edited" });
    summary = "";
    expect((await invoke("refresh")).stdout).toBe("");
    expect(await Bun.file(`${cwd}/step`).exists()).toBe(false);

    // Older summaries have no recorded reason for missing inputs.
    summary = f.summaries[0]!.body.replace(/^<!-- trunkr:refresh-v1 .* -->\n/m, "");
    const missing = "Triage refresh skipped because the trunkr summary has no usable refresh inputs.";
    expect((await invoke("refresh")).stdout).toContain(`::warning::${missing}`);
    expect(await Bun.file(`${cwd}/step`).text()).toBe(missing + "\n");

    const large = await fixture();
    await large.run(fakeEngine({ review: report([finding({ input: "x".repeat(63_500) })]) }), triage);
    summary = large.summaries[0]!.body;
    const unavailable = "Triage refresh is unavailable on this PR: the review state is too large";
    expect(summary.length).toBeLessThanOrEqual(65_536);
    expect(readRefreshInputs(summary)).toBe(null);
    expect(summary.split("\n").includes(unavailable)).toBe(true);
    expect(parseState(summary)).toMatchObject({ refresh_unavailable: "state-too-large" });
    expect((await invoke("refresh")).stdout).toContain(`::warning::${unavailable}`);
    expect(await Bun.file(`${cwd}/step`).text()).toBe(`${missing}\n${unavailable}\n`);
    expect(writes).toEqual(["PATCH /repos/octo/app/issues/comments/88"]);
    event.comment.author_association = "NONE";
    await invoke("check");
    expect(await Bun.file(`${cwd}/output`).text()).toBe("eligible=true\neligible=false\n");
  } finally {
    server.stop(true);
  }
}, subprocessTimeout);

test("refresh reopens a promoted finding at its reviewed inline location without posting a thread", async () => {
  const f = await fixture();
  f.commands.push(command(`trunkr: decline ${counterKey} intended`));
  await f.run(fakeEngine({ review: report([finding({ severity: "low" })]) }), triage);
  f.pull.headRefOid = await f.commit(3);
  await f.run(undefined, triage);
  expect(f.threads).toEqual([]);
  f.commands.pop();
  f.writes.length = 0;
  await refreshTriage({ repo: repoName, number: 7 }, f.forge, AbortSignal.timeout(10_000));
  const refreshed = f.summaries[0]!.body;
  expect(f.writes).toEqual(["edit summary"]);
  expect(f.threads).toEqual([]);
  expect(refreshed).not.toContain("outside the diff");
  await f.run(undefined, triage);
  expect(f.threads.length).toBe(1);
  expect(f.summaries[0]!.body).toBe(refreshed);
}, subprocessTimeout);

test("refresh retains the original recheck usage when there was no new verify pass", async () => {
  const f = await fixture();
  await f.run(undefined, triage);
  f.pull.headRefOid = await f.commit(3);
  const engine = fakeEngine({ review: report([]) });
  engine.usage = () => [{ pass: "verify", input_tokens: 123, cached_input_tokens: 45, output_tokens: 6, reasoning_output_tokens: 0 }];
  await f.run(engine, triage);
  const row = "| Recheck | 123 | 45 | 6 |";
  expect(f.summaries[0]!.body).toContain(row);
  f.commands.push(command(`trunkr: decline ${counterKey} intended`));
  await refreshTriage({ repo: repoName, number: 7 }, f.forge, AbortSignal.timeout(10_000));
  expect(f.summaries[0]!.body).toContain("Resolved findings");
  expect(f.summaries[0]!.body).toContain(row);
}, subprocessTimeout);

describe("opt-in rebase review", () => {
  const scoped = { rebaseReview: "scoped" as const, trunkrVersion: "v1" };
  async function rebase(f: Awaited<ReturnType<typeof fixture>>, changes: Record<string, string>) {
    await f.repo.git("checkout", "-q", "main");
    for (const [path, contents] of Object.entries(changes)) await f.repo.write(path, contents);
    await f.repo.git("add", "-A");
    await f.repo.git("commit", "-qm", "advance main");
    f.pull.baseRefOid = (await f.repo.git("rev-parse", "HEAD")).trim();
    await f.repo.git("rebase", "-q", "main", "work");
    f.pull.headRefOid = (await f.repo.git("rev-parse", "HEAD")).trim();
  }

  test("an unreadable configuration digest never reuses a previous review", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    await rebase(f, { "other.ts": "" });
    await f.run(undefined, { ...scoped, reviewSettings: { unserializable: 1n } });
    expect(parseState(f.summaries[0]!.body)?.rebase_fallback).toBe("config-unavailable");
  }, subprocessTimeout);

  test("a non-UTF-8 path in the main delta records a comparison failure", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    // APFS cannot check out this path. Build both sides of the rebase in the index.
    const cwd = f.repo.dir;
    const blob = (await run(["git", "hash-object", "-w", "--stdin"], { cwd, input: "export {};" })).stdout.trim();
    async function withBadPath(tree: string, parent: string) {
      await f.repo.git("read-tree", tree);
      await run(["sh", "-c", 'git update-index --add --cacheinfo 100644 "$1" "$(printf "bad\\377.ts")"', "sh", blob], { cwd });
      const next = (await f.repo.git("write-tree")).trim();
      return (await f.repo.git("commit-tree", next, "-p", parent, "-m", "add non-UTF-8 path")).trim();
    }
    f.pull.baseRefOid = await withBadPath(f.base, f.base);
    f.pull.headRefOid = await withBadPath(f.head, f.pull.baseRefOid);
    await f.repo.git("update-ref", "HEAD", f.pull.headRefOid);
    expect(await f.repo.git("ls-tree", "--name-only", "HEAD")).toContain('"bad\\377.ts"');
    await f.run(undefined, scoped);
    expect(parseState(f.summaries[0]!.body)?.rebase_fallback).toBe("comparison-failed");
  }, subprocessTimeout);

  test("a BOM before a shebang still allows carry", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    await rebase(f, { "tool.ts": "\uFEFF#!/usr/bin/env node\nconsole.log(1);" });
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    expect(parseState(f.summaries[0]!.body)?.review).toBe("carried");
    expect(engine.calls).toEqual([]);
  }, subprocessTimeout);

  test("a carried review still says which model reviewed and why trunkr switched", async () => {
    const f = await fixture();
    const switched = { model: "gpt-backup", primary: "gpt-astra", status: "refused" };
    await f.run({ ...fakeEngine({}), reviewFallback: () => switched }, scoped);
    for (const name of ["one.ts", "two.ts"]) {
      await rebase(f, { [name]: "export const n = 1;\n" });
      const engine = fakeEngine({});
      await f.run(engine, scoped);
      const body = f.summaries[0]!.body;
      expect(engine.calls).toEqual([]);
      expect(parseState(body)).toMatchObject({ review: "carried", review_fallback: switched });
      expect(body).toContain("Review switched to gpt-backup because gpt-astra refused the review");
    }
  }, subprocessTimeout);

  test("a shebang on either side preserves carry and imports on the following lines", async () => {
    const f = await fixture();
    const shebang = "#!/usr/bin/env node\r\n";
    await f.repo.write("cli.ts", shebang + "export const cli = true;");
    await f.repo.git("add", "cli.ts");
    f.pull.headRefOid = await f.commit(2);
    await f.run(fakeEngine({ review: report([finding()], 2) }), scoped);
    await rebase(f, { "tool.js": shebang + "console.log(1);" });
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    expect(engine.calls).toEqual([]);
    expect(parseState(f.summaries[0]!.body)?.review).toBe("carried");
    await rebase(f, { "tool.js": shebang + 'import "./cli";' });
    await f.run(engine, scoped);
    expect(parseState(f.summaries[0]!.body)?.scope?.triggers).toEqual(["overlap"]);
  }, subprocessTimeout);

  test("an unparsable script after the shebang records an import scan failure", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    await rebase(f, { "broken.ts": "#!/usr/bin/env node\nimport {" });
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    expect(engine.prompts[0]).toContain("## The change");
    expect(parseState(f.summaries[0]!.body)?.rebase_fallback).toBe("import-scan-failed");
  }, subprocessTimeout);

  test("a failed import scan keeps known path, docs and configuration triggers", async () => {
    const padding = "\n".repeat(8);
    const f = await fixture(padding);
    await f.run(undefined, scoped);
    await rebase(f, {
      "src/app.ts": sourceCode(1) + padding + "export const z = 1;\n",
      "AGENTS.md": "Check bounds",
      "broken.ts": "#!/usr/bin/env node\nimport {",
    });
    await f.run(undefined, scoped);
    const state = parseState(f.summaries[0]!.body)!;
    expect(state.rebase_fallback).toBe("import-scan-failed");
    expect(state.rebase_triggers).toEqual(["overlap", "docs", "trunkr"]);
  }, subprocessTimeout);

  test("same-head recovery from an older inline does not lose compact fixes", async () => {
    const f = await fixture();
    const missing = finding({ title: "Missing from summary" });
    await f.run(fakeEngine({ review: report([finding(), missing]) }), scoped);
    await rebase(f, { "other.ts": "" });
    await f.run(fakeEngine({}), scoped);
    const summary = f.summaries[0]!;
    const state = parseState(summary.body)!;
    const compact = [{ key: counterKey, status: "fixed" as const, path: finding().path }];
    summary.body = summary.body.replace(/<!-- trunkr:state .* -->/, renderState({ ...state, findings: [], compact_fixed: compact }));
    const verified: string[] = [];
    const engine = fakeEngine({
      verify({ findings }) {
        verified.push(...findings.map(item => item.title));
        return verdicts(findings.map(() => ({})));
      },
    });
    await f.run(engine, scoped);
    expect(parseState(summary.body)?.compact_fixed).toEqual(compact);
    await rebase(f, { "guide.md": "Check bounds" });
    await f.run(engine, scoped);
    expect(verified).toEqual([missing.title]);
    expect(parseState(summary.body)?.review).toBe("interaction");
  }, subprocessTimeout);

  async function overBudget(options: { rebaseReview?: "full" | "scoped" }) {
    const f = await fixture();
    const old = ["First", "Second"].map(title => finding({ title, input: "x".repeat(17_000) }));
    await f.run(fakeEngine({ review: report(old) }), options);
    expect(f.threads.length).toBe(2);
    const stale = f.threads[0]!.root!.body;
    f.pull.headRefOid = await f.commit(3);
    const open = finding({ severity: "medium", category: "data", input: "y".repeat(32_000) });
    await f.run(fakeEngine({
      review: report([open]),
      verify: ({ findings }) => findings.length === 2 ? verdicts([{}, {}]).replaceAll("holds", "fails") : verdicts([{}]),
    }), options);
    const summary = f.summaries[0]!;
    const compact = old.map(item => ({ key: findingKey(item), status: "fixed", path: item.path }));
    return { f, old, stale, open, summary, compact };
  }

  for (const mode of ["unset", "full", "scoped"] as const) {
    test(`over budget with ${mode}, the next full review reopens a reworded finding on its original thread`, async () => {
      const { f, open, summary, compact } = await overBudget(mode === "unset" ? {} : { rebaseReview: mode });
      const before = parseState(summary.body)!;
      expect(before.findings.map(item => item.key)).toEqual([findingKey(open)]);
      expect(before.compact_fixed).toEqual(mode === "scoped" ? compact : undefined);
      expect(before.incomplete_baseline).toBe(undefined);
      const root = f.threads[0]!.root!;
      expect(parseState(root.body)?.findings[0]?.status).toBe("fixed");
      f.pull.headRefOid = await f.commit(4);
      const reworded = finding({ title: "First, reworded" });
      await f.run(fakeEngine({ review: report([reworded]) }), mode === "unset" ? {} : { rebaseReview: "full" });
      const after = parseState(summary.body)!;
      expect(after.compact_fixed).toBe(undefined);
      expect(after.findings.find(item => item.title === reworded.title)?.key).toBe(compact[0]!.key);
      expect(parseState(root.body)?.findings[0]?.status).toBe("open");
      expect(f.threads.length).toBe(2);
    }, subprocessTimeout);
  }

  function compactCounter(f: Awaited<ReturnType<typeof fixture>>) {
    const summary = f.summaries[0]!;
    const before = parseState(summary.body)!;
    const compact_fixed = [{ key: counterKey, status: "fixed" as const, path: finding().path }];
    summary.body = summary.body.replace(/<!-- trunkr:state .* -->/, renderState({ ...before, findings: [], compact_fixed }));
    return { summary, before, compact_fixed };
  }

  test("a changed compact finding path forces full review when overlap fires", async () => {
    const padding = "\n".repeat(8);
    const f = await fixture(padding);
    await f.run(undefined, scoped);
    const { summary, before } = compactCounter(f);
    await rebase(f, { "src/app.ts": sourceCode(1) + padding + "export const z = 1;\n" });
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    const after = parseState(summary.body)!;
    expect(after.patch_id).toBe(before.patch_id);
    expect(after.rebase_triggers).toEqual(["overlap"]);
    expect(after.rebase_fallback).toBe("finding-file-changed");
    expect(engine.prompts[0]).toContain("## The change");
  }, subprocessTimeout);

  test("triage skips an old decline for a compact key but reports a genuinely unknown key", async () => {
    const f = await fixture();
    await f.run(undefined, { ...scoped, ...triage });
    const { summary, compact_fixed } = compactCounter(f);
    f.commands.push(command(`trunkr: decline ${counterKey} old\ntrunkr: decline 111111111111 unknown`));
    await refreshTriage({ repo: repoName, number: 7 }, f.forge, AbortSignal.timeout(5000));
    expect(summary.body).toContain("Ignored resolution for unknown finding `111111111111`");
    expect(summary.body).not.toContain(`Ignored resolution for unknown finding \`${counterKey}\``);
    expect(parseState(summary.body)?.compact_fixed).toEqual(compact_fixed);
  }, subprocessTimeout);

  test("compacted fixed keys survive carry and interaction without rechecking or reopening", async () => {
    const { f, old, stale, open, summary, compact } = await overBudget(scoped);
    const checkKeys = () => {
      expect(summary.body.length).toBeLessThanOrEqual(65_536);
      const state = parseState(summary.body)!;
      expect(state.compact_fixed).toEqual(compact);
      expect(state.findings.map(({ key, status }) => [key, status])).toEqual([[findingKey(open), "open"]]);
    };
    checkKeys();
    // The trusted summary owns the fixed status even if an older thread still says open.
    f.threads[0]!.root!.body = stale;
    await rebase(f, { "other.ts": "" });
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    expect(engine.calls).toEqual([]);
    expect(parseState(summary.body)?.review).toBe("carried");
    checkKeys();
    await rebase(f, { "guide.md": "New guidance" });
    const verified: string[] = [];
    await f.run(fakeEngine({
      review: report([old[0]!]),
      verify({ findings }) {
        verified.push(...findings.map(item => item.title));
        return verdicts(findings.map(() => ({})));
      },
    }), scoped);
    expect(parseState(summary.body)?.review).toBe("interaction");
    expect(verified).toEqual([]);
    checkKeys();
    await rebase(f, { "another.ts": "" });
    const full = fakeEngine({
      verify({ findings }) {
        verified.push(...findings.map(item => item.title));
        return verdicts(findings.map(() => ({})));
      },
    });
    f.pull.headRefOid = await f.commit(4);
    await f.run(full, scoped);
    expect(parseState(summary.body)?.rebase_fallback).toBe("patch-changed");
    expect(verified).toEqual([open.title]);
    checkKeys();
  }, subprocessTimeout);

  test("when even compact history cannot fit, the next rebase rejects the summary without needing inline clues", async () => {
    const f = await fixture();
    const old = Array.from({ length: 48 }, (_, i) => finding({ severity: "medium", title: `Old ${i}` }));
    await f.run(fakeEngine({ review: report(old) }), scoped);
    f.pull.headRefOid = await f.commit(3);
    const open = finding({ category: "data", severity: "medium", input: "x".repeat(62_000) });
    await f.run(fakeEngine({
      review: report([open]),
      verify: ({ findings }) => findings.length === 1 ? verdicts([{}]) : verdicts(old.map(() => ({}))).replaceAll("holds", "fails"),
    }), scoped);
    const summary = f.summaries[0]!;
    expect(summary.body.length).toBeLessThanOrEqual(65_536);
    expect(f.threads).toEqual([]);
    expect(parseState(summary.body)?.findings.map(item => item.key)).toEqual([findingKey(open)]);
    await rebase(f, { "other.ts": "" });
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    expect(engine.prompts[0]).toContain("## The change");
    expect(parseState(summary.body)?.rebase_fallback).toBe("incomplete-baseline");
  }, subprocessTimeout);

  test("a full baseline carries triage across a pure rebase without preflight, models or inline writes", async () => {
    const f = await fixture();
    f.commands.push(command(`trunkr: decline ${counterKey} unsupported`));
    await f.run(undefined, { ...triage, trunkrVersion: "v1" });
    const before = parseState(f.summaries[0]!.body)!;
    expect(before.patch_id).toMatch(/^[a-f0-9]{64}$/);
    expect(before.config_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(before.findings[0]?.status).toBe("declined");
    await rebase(f, { "other.ts": "export const x = 3;" });
    const engine = fakeEngine({});
    expect((await f.run(engine, { ...scoped, ...triage })).status).toBe("complete");
    expect(engine.calls).toEqual([]);
    expect(f.writes).toEqual(["create summary", "edit summary"]);
    const body = f.summaries[0]!.body;
    expect(body).toContain("Carried forward from `" + f.head.slice(0, 7) + "`: patch unchanged, nothing relevant landed on main");
    expect(parseState(body)).toEqual({ ...before, head: f.pull.headRefOid, base: f.pull.baseRefOid, review: "carried", carried_from: f.head });
    f.commands.length = 0;
    await refreshTriage({ repo: repoName, number: 7 }, f.forge, AbortSignal.timeout(5000));
    expect(parseState(f.summaries[0]!.body)?.findings[0]?.status).toBe("open");
    expect(f.reviews).toEqual([]);
  }, subprocessTimeout);

  for (const field of ["body", "title"] as const) {
    test(`a pure rebase carries findings after a PR ${field} edit`, async () => {
      const f = await fixture();
      await f.run(undefined, scoped);
      const before = parseState(f.summaries[0]!.body)!;
      await rebase(f, { "other.ts": "export const x = 3;" });
      f.pull[field] = "Updated counter description";
      const engine = fakeEngine({});
      await f.run(engine, scoped);
      const after = parseState(f.summaries[0]!.body)!;
      expect(after.patch_id).toBe(before.patch_id);
      expect(after.review).toBe("carried");
      expect(after.carried_from).toBe(before.head);
      expect(after.config_digest).toBe(before.config_digest);
      expect(after.findings).toEqual(before.findings);
      expect(engine.calls).toEqual([]);
    }, subprocessTimeout);
  }

  test("the config digest is independent of the PR's selected and excluded files", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    const before = parseState(f.summaries[0]!.body)!;
    await f.repo.write("src/helper.ts", "export const value = 1;");
    await f.repo.write("data.xyz", "unsupported");
    await f.repo.git("add", "-A");
    f.pull.headRefOid = await f.commit(3);
    await f.run(fakeEngine({ review: report([], 2) }), scoped);
    const after = parseState(f.summaries[0]!.body)!;
    expect(after.rebase_fallback).toBe("patch-changed");
    expect(after.config_digest).toBe(before.config_digest);
  }, subprocessTimeout);

  test("editing or moving a nested .gitignore on main changes the review policy", async () => {
    const f = await fixture();
    await f.repo.write("src/helper.ts", "export const value = 1;");
    await f.repo.git("add", "-A");
    f.pull.headRefOid = await f.commit(2);
    await rebase(f, { "src/.gitignore": "helper.ts\n" });
    const ignoring = fakeEngine({});
    await f.run(ignoring, scoped);
    const before = parseState(f.summaries[0]!.body)!;

    // The newly eligible helper needs review even though the PR patch is unchanged.
    await rebase(f, { "src/.gitignore": "generated/\n" });
    const engine = fakeEngine({ review: report([], 2) });
    await f.run(engine, scoped);
    const edited = parseState(f.summaries[0]!.body)!;
    expect(edited.patch_id).toBe(before.patch_id);
    expect(edited.scope).toEqual({ triggers: ["trunkr"], files: ["src/.gitignore"] });
    const listed = (prompt: string) => prompt.slice(prompt.indexOf("Selected files"), prompt.indexOf("## Rules")).split("Left out of this review");
    expect(listed(ignoring.prompts[0]!)[1]).toContain("src/helper.ts");
    expect(engine.prompts[0]).toContain("+++ b/src/helper.ts");

    await f.repo.git("checkout", "-q", "main");
    await f.repo.git("rm", "-q", "src/.gitignore");
    await rebase(f, { "other/.gitignore": "generated/\n" });
    await f.run(fakeEngine({ review: report([], 2) }), scoped);
    const moved = parseState(f.summaries[0]!.body)!;
    expect(moved.patch_id).toBe(edited.patch_id);
    expect(moved.scope).toEqual({ triggers: ["trunkr"], files: ["other/.gitignore", "src/.gitignore"] });
  }, subprocessTimeout);

  test("an open finding carries without reposting even if its thread disappeared, and docs/spec.md is exempt", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    const before = parseState(f.summaries[0]!.body)!;
    f.threads.length = 0;
    await rebase(f, { "docs/spec.md": "Updated spec" });
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    expect(engine.calls).toEqual([]);
    expect(f.writes).toEqual(["review", "create summary", "edit summary"]);
    expect(parseState(f.summaries[0]!.body)?.findings).toEqual(before.findings);
    expect(f.summaries[0]!.body).toContain(finding().title);
    expect(f.summaries[0]!.body).toContain("## trunkr review");
    expect(f.summaries[0]!.body).toContain("> [!CAUTION]");
    expect(f.summaries[0]!.body).toContain("Advisory only: trunkr never approves or blocks.");
  }, subprocessTimeout);

  for (const mode of ["carried", "interaction"]) {
    test(`${mode} applies new resolution comments and reopens deleted resolutions`, async () => {
      const f = await fixture();
      const options = { ...scoped, ...triage };
      await f.run(undefined, options);
      for (const n of [1, 2]) {
        if (n === 1) f.commands.push(command(`trunkr: decline ${counterKey} already handled`));
        else f.commands.length = 0;
        await rebase(f, { [mode === "carried" ? "other.ts" : "guide.md"]: String(n) });
        const engine = fakeEngine({});
        await f.run(engine, options);
        const body = f.summaries[0]!.body;
        const state = parseState(body)!;
        expect(state.review).toBe(mode);
        expect(state.findings[0]?.status).toBe(n === 1 ? "declined" : "open");
        expect(body.includes("Resolved findings")).toBe(n === 1);
        if (mode === "carried") expect(engine.calls).toEqual([]);
      }
      expect(f.reviews.length).toBe(1);
    }, subprocessTimeout);
  }

  test("a rerun at the same head performs a full review even with matching metadata", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    expect(parseState(f.summaries[0]!.body)?.rebase_fallback).toBe("no-baseline");
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    expect(engine.prompts[0]).toContain("## The change");
    expect(parseState(f.summaries[0]!.body)?.review).toBe(undefined);
    expect(parseState(f.summaries[0]!.body)?.rebase_fallback).toBe("same-head");
  }, subprocessTimeout);

  test("an inline finding missing from the summary prevents carry and gets rechecked", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    const summary = f.summaries[0]!;
    const state = parseState(summary.body)!;
    summary.body = summary.body.replace(/<!-- trunkr:state .* -->/, renderState({ ...state, findings: [] }));
    await rebase(f, { "other.ts": "" });
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    expect(engine.prompts[0]).toContain("## The change");
    expect(engine.calls).toContain("verify");
    expect(parseState(summary.body)?.rebase_fallback).toBe("incomplete-baseline");
    expect(parseState(summary.body)?.findings[0]?.key).toBe(counterKey);
  }, subprocessTimeout);

  test("PR patch_id matches ship-verdict:v1 without checkout attributes or local diff settings", async () => {
    const f = await fixture();
    await f.repo.git("checkout", "-q", "main");
    await f.repo.write(".gitattributes", "*.py diff=python\n");
    const lines = "class Counter:\n    def current(self):\n        limit = 10\n        a = 1\n        b = 2\n        c = 3\n        return a\n";
    await f.repo.write("counter.py", lines);
    await f.repo.git("add", "-A");
    await f.repo.git("commit", "-qm", "base with diff driver");
    f.pull.baseRefOid = (await f.repo.git("rev-parse", "HEAD")).trim();
    await f.repo.git("checkout", "-qb", "python");
    await f.repo.write("counter.py", lines.replace("return a", "return b"));
    await f.repo.git("commit", "-qam", "change result");
    f.pull.headRefOid = (await f.repo.git("rev-parse", "HEAD")).trim();
    const isolated = await tempDir();
    await f.repo.git("init", "--bare", "-q", isolated);
    const expected = await verdictPatch(isolated, { url: f.repo.dir, env: {} }, f.pull.baseRefOid, f.pull.headRefOid, AbortSignal.timeout(5000));
    // Neither a checkout override nor local diff config should change the base's Python headers.
    await f.repo.write(".git/info/attributes", "*.py -diff\n");
    await f.repo.git("config", "diff.context", "7");
    await f.run(undefined, scoped);
    expect(parseState(f.summaries[0]!.body)?.patch_id).toBe(expected.patchId);
    await f.repo.git("config", "diff.context", "invalid");
    await f.run(undefined, scoped);
    expect(parseState(f.summaries[0]!.body)?.patch_id).toBe(expected.patchId);
  }, subprocessTimeout);

  test("main moving a carried finding from line 39 to 64 requires a full review", async () => {
    const f = await fixture();
    const path = "src/big.ts";
    const lines = Array.from({ length: 50 }, (_, i) => `export const value${i + 1} = ${i + 1};\n`);
    await f.repo.git("checkout", "-q", "main");
    await f.repo.write(path, lines.join(""));
    await f.repo.git("add", path);
    await f.repo.git("commit", "-qm", "add big file");
    f.pull.baseRefOid = (await f.repo.git("rev-parse", "HEAD")).trim();
    await f.repo.git("checkout", "-qB", "work");
    await f.repo.write(path, lines.join("").replace("value31 = 31", "value31 = 0"));
    await f.repo.git("commit", "-qam", "change line 31");
    f.pull.headRefOid = (await f.repo.git("rev-parse", "HEAD")).trim();
    const at = (line: number) => finding({ path, start_line: line, end_line: line });
    await f.run(fakeEngine({ review: report([at(39)]) }), scoped);
    const before = parseState(f.summaries[0]!.body)!;
    expect(before.findings[0]?.start_line).toBe(39);
    lines.splice(37, 0, ...Array(25).fill("// inserted on main\n"));
    await rebase(f, { [path]: lines.join("") });
    expect((await f.repo.git("show", "HEAD:" + path)).split("\n")[63]).toContain("value39");
    const engine = fakeEngine({ review: report([at(64)]) });
    await f.run(engine, scoped);
    const after = parseState(f.summaries[0]!.body)!;
    expect(after.patch_id).toBe(before.patch_id);
    expect(engine.prompts[0]).toContain("## The change");
    expect(after.review).toBe(undefined);
    expect(after.rebase_triggers).toEqual(["overlap"]);
    expect(after.rebase_fallback).toBe("finding-file-changed");
    expect(after.findings[0]?.start_line).toBe(64);
  }, subprocessTimeout);

  test("a review that left a file unread is never carried or narrowed by a rebase", async () => {
    for (const change of [{ "other.ts": "" }, { "src/caller.ts": 'import "./app";' }]) {
      const f = await fixture();
      await f.repo.write("second.ts", "export const b = 1;\n");
      await f.repo.git("add", "-A");
      f.pull.headRefOid = await f.commit(2);
      await f.run(fakeEngine({ review: report([], 1) }), scoped);
      const partial = parseState(f.summaries[0]!.body)!;
      expect(partial.partial).toBe(true);
      await rebase(f, change as Record<string, string>);
      const engine = fakeEngine({ review: report([], 2) });
      await f.run(engine, scoped);
      expect(engine.prompts[0]).toContain("## The change");
      const after = parseState(f.summaries[0]!.body)!;
      expect(after.rebase_fallback).toBe("no-baseline");
      expect(after.partial).toBe(undefined);
      // The mark must not cost a summary near GitHub's limit any room.
      const { rebase_fallback: _, ...unmarked } = after;
      const { rebase_fallback: _reason, ...marked } = partial;
      expect(renderState(marked).length).toBeLessThan(renderState(unmarked).length);
    }
  }, subprocessTimeout);

  test("a changed patch after a partly read review still says so", async () => {
    const f = await fixture();
    await f.repo.write("second.ts", "export const b = 1;\n");
    await f.repo.git("add", "-A");
    f.pull.headRefOid = await f.commit(2);
    await f.run(fakeEngine({ review: report([], 1) }), scoped);
    expect(parseState(f.summaries[0]!.body)?.partial).toBe(true);
    f.pull.headRefOid = await f.commit(3);
    await f.run(fakeEngine({ review: report([], 2) }), scoped);
    expect(parseState(f.summaries[0]!.body)?.rebase_fallback).toBe("patch-changed");
  }, subprocessTimeout);

  test("an interaction keeps a finding on a renamed file whose old name main still imports", async () => {
    const f = await fixture();
    await f.repo.git("mv", "src/app.ts", "src/counter.ts");
    await f.repo.write("src/counter.ts", await f.repo.git("show", `${f.base}:src/app.ts`));
    await f.repo.git("add", "-A");
    await f.repo.git("commit", "-qm", "rename");
    f.pull.headRefOid = (await f.repo.git("rev-parse", "HEAD")).trim();
    await f.run(fakeEngine({}), scoped);
    await rebase(f, { "src/caller.ts": 'import "./app";' });
    const broken = finding({ title: "The new caller imports the old name", path: "src/counter.ts" });
    await f.run(fakeEngine({ review: report([broken, finding({ title: "Elsewhere", path: "src/counter.ts", start_line: 90, end_line: 90 })]) }), scoped);
    const state = parseState(f.summaries[0]!.body)!;
    expect(state.review).toBe("interaction");
    expect(state.findings.map(({ title }) => title)).toContain(broken.title);
  }, subprocessTimeout);

  test("an interaction summary shows confidence and caution for a high fix", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    await rebase(f, { "src/caller.ts": 'import "./app";' });
    await f.run(fakeEngine({}), scoped);
    const body = f.summaries[0]!.body;
    expect(body).toContain("Interaction review after rebase: overlap; 0 new findings");
    expect(body).toContain("## trunkr review · Confidence 2/5");
    expect(body).toContain("> [!CAUTION]");
  }, subprocessTimeout);

  test("a combined docs and import interaction leaves earlier findings untouched", async () => {
    const f = await fixture();
    await f.repo.write("unlinked.ts", "export const separate = true;\n");
    await f.repo.git("add", "-A");
    f.pull.headRefOid = await f.commit(2);
    await f.run(fakeEngine({ review: report([finding({ path: "unlinked.ts" })], 2) }), scoped);
    await rebase(f, { "guide.md": "Separate by default.", "src/caller.ts": 'import "./app";' });
    const prior = parseState(f.summaries[0]!.body)!.findings;
    const engine = fakeEngine({ review: report([], 2) });
    await f.run(engine, scoped);
    const state = parseState(f.summaries[0]!.body)!;
    expect(state.scope?.triggers).toEqual(["overlap", "docs"]);
    expect(state.findings).toEqual(prior);
    expect(engine.calls).toEqual(["preflight", "review"]);
  }, subprocessTimeout);

  test("repeated interaction keys neither reopen fixed findings nor replace open ones", async () => {
    const f = await fixture();
    const fixed = finding({ title: "Old issue" });
    const open = finding();
    await f.run(fakeEngine({ review: report([fixed, open]) }), scoped);
    f.pull.headRefOid = await f.commit(3); // Full review establishes a fixed finding.
    await f.run(fakeEngine({ verify: verdicts([{}, {}]).replace("holds", "fails") }), scoped);
    const prior = parseState(f.summaries[0]!.body)!.findings;
    expect(prior.find(item => item.key === findingKey(fixed))?.status).toBe("fixed");
    expect(prior.find(item => item.key === findingKey(open))?.status).toBe("open");
    await rebase(f, { "guide.md": "Second update" });
    const repeats = [fixed, open].map(item => ({ ...item, consequence: "Replacement text" }));
    await f.run(fakeEngine({ review: report(repeats) }), scoped);
    const after = parseState(f.summaries[0]!.body)!;
    expect(after.review).toBe("interaction");
    expect(after.findings).toEqual(prior);
  }, subprocessTimeout);

  for (const docs of [false, true]) {
    test(`an interaction ${docs ? "with docs allows" : "with overlap alone drops"} findings on unrelated PR files`, async () => {
      const f = await fixture();
      await f.repo.write("unlinked.ts", "export const separate = true;\n");
      if (docs) await f.repo.write("guide.md", "Both values must agree.\n");
      await f.repo.git("add", "-A");
      f.pull.headRefOid = await f.commit(2);
      await f.run(fakeEngine({ review: report([], docs ? 3 : 2) }), scoped);
      await rebase(f, { "src/caller.ts": 'import "./app";' });
      const verified: string[] = [];
      await f.run(fakeEngine({
        review: report([finding(), finding({ path: "unlinked.ts" })], docs ? 3 : 2),
        verify({ findings }) {
          verified.push(...findings.map(item => item.path));
          return verdicts(findings.map(() => ({})));
        },
      }), scoped);
      const state = parseState(f.summaries[0]!.body)!;
      expect(state.scope?.triggers).toEqual(docs ? ["overlap", "docs"] : ["overlap"]);
      const expected = docs ? ["src/app.ts", "unlinked.ts"] : ["src/app.ts"];
      expect(verified).toEqual(expected);
      expect(state.findings.map(item => item.path)).toEqual(expected);
    }, subprocessTimeout);
  }

  for (const [name, pr, delta, triggers] of [
    ["overlap outside the hunk", {}, { "src/app.ts": sourceCode(1) + "\n".repeat(8) + "export const z = 1;\n" }, ["overlap"]],
    ["PR imports main", { "src/new.ts": 'import { y } from "../lib";' }, { "lib/index.ts": "export const y = 1;" }, ["overlap"]],
    ["main re-exports PR", {}, { "src/api.js": 'export { a } from "./app.js";' }, ["overlap"]],
    ["main requires PR", {}, { "api.cjs": 'require("./src/app")' }, ["overlap"]],
    ["main imports a type", {}, { "src/api.ts": 'import type { A } from "./app";' }, ["overlap"]],
    ["main documentation", {}, { "guide.md": "Update" }, ["docs"]],
    ["PR documentation", { "notes.md": "Note" }, { "src/lib.ts": "" }, ["docs"]],
    ["agent instructions", {}, { "AGENTS.md": "Check bounds" }, ["docs", "trunkr"]],
    ["Claude instructions", {}, { "CLAUDE.md": "Check bounds" }, ["docs", "trunkr"]],
    ["policy", {}, { ".trunkr/context.md": "New instructions" }, ["docs", "trunkr"]],
    ["other policy", {}, { ".trunkr/notes.txt": "Policy" }, ["docs"]],
    ["rules", {}, { ".trunkr/config.json": '{"rules":[{"path":"**","rule":"Check bounds"}]}' }, ["docs", "trunkr"]],
    ["version", {}, { "lib.ts": "" }, ["trunkr"]],
    ["root ignore policy", {}, { ".gitignore": "generated/" }, ["trunkr"]],
  ] as const) {
    test(`${name} selects the expected scope on an identical patch`, async () => {
      const f = await fixture("src/app.ts" in delta ? "\n".repeat(8) : "");
      for (const [path, text] of Object.entries(pr)) await f.repo.write(path, text);
      if (Object.keys(pr).length) {
        await f.repo.git("add", "-A");
        f.pull.headRefOid = await f.commit(2);
      }
      await f.run(fakeEngine({ review: report([], 1 + Object.keys(pr).length) }), scoped);
      const before = parseState(f.summaries[0]!.body)!;
      await rebase(f, delta);
      const engine = fakeEngine({ review: report([], 1 + Object.keys(pr).length) });
      await f.run(engine, { ...scoped, trunkrVersion: name === "version" ? "v2" : "v1" });
      const after = parseState(f.summaries[0]!.body)!;
      expect(after.patch_id).toBe(before.patch_id);
      expect(after.review).toBe("interaction");
      expect(after.scope).toEqual({ triggers, files: Object.keys(delta) });
      expect(after.carried_from).toBe(before.head);
      expect(after.rebase_triggers).toBe(undefined);
      expect(engine.prompts[0]).toContain("Triggers: " + triggers.join(", "));
      expect(engine.prompts[0]).toContain("## Main delta");
      expect(engine.prompts[0]).toContain("diff --git a/" + Object.keys(delta)[0]);
      expect(engine.prompts[0]).not.toContain("## The change");
      expect(engine.calls).toContain("preflight");
      expect(engine.calls).toContain("review");
    }, subprocessTimeout);
  }

  test("a changed review standard checks the eligible delta once, then carries the merged state", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    const before = parseState(f.summaries[0]!.body)!;
    const options = { ...scoped, trunkrVersion: "v2", reviewSettings: { effort: "high" } };
    await rebase(f, { "limit.ts": "export const limit = 1;", ".env": "PRIVATE", "docs/spec.md": "SPEC" });
    const fresh = finding({ title: "The new limit rejects the counter" });
    const engine = fakeEngine({ review: report([finding(), fresh]) });
    await f.run(engine, options);
    const body = f.summaries[0]!.body;
    const after = parseState(body)!;
    expect(after).toMatchObject({
      head: f.pull.headRefOid, base: f.pull.baseRefOid, review: "interaction", carried_from: before.head,
      patch_id: before.patch_id, trunkr_version: "v2", scope: { triggers: ["trunkr"], files: ["limit.ts"] },
    });
    expect(after.config_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(after.config_digest).not.toBe(before.config_digest);
    expect(engine.prompts[0]).toContain("+export const limit = 1;");
    expect(engine.prompts[0]).not.toMatch(/PRIVATE|SPEC/);
    expect(engine.calls).toEqual(["preflight", "review", "verify"]);
    expect(after.findings.length).toBe(2);
    expect(after.findings.find(item => item.key === counterKey)).toEqual(before.findings[0]);
    expect(after.findings.find(item => item.key === findingKey(fresh))).toEqual({
      ...fresh, key: findingKey(fresh), tier: "fix", status: "open",
    });
    expect(body.split("\n")).toContain("Interaction review after rebase: trunkr; 1 new finding");
    await rebase(f, { "another.ts": "" });
    const next = fakeEngine({});
    await f.run(next, options);
    expect(next.calls).toEqual([]);
    const carried = parseState(f.summaries[0]!.body)!;
    expect(carried).toMatchObject({ review: "carried", carried_from: after.head, patch_id: before.patch_id });
    expect(carried.scope).toBe(undefined);
    expect(carried.findings).toEqual(after.findings);
  }, subprocessTimeout);

  test("a version change with no eligible main delta cannot add an unchanged-code finding", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    const before = parseState(f.summaries[0]!.body)!;
    await rebase(f, { ".env": "PRIVATE" });
    const engine = fakeEngine({ review: report([finding({ title: "Old bug" })]) });
    await f.run(engine, { ...scoped, trunkrVersion: "v2" });
    expect(engine.calls).toEqual(["preflight", "review"]);
    expect(engine.prompts[0]).not.toContain("PRIVATE");
    const after = parseState(f.summaries[0]!.body)!;
    expect(after.scope).toEqual({ triggers: ["trunkr"], files: [] });
    expect(after.findings).toEqual(before.findings);
  }, subprocessTimeout);

  test("Pi verifies only new interactions against the main delta and preserves linked findings", async () => {
    const f = await fixture();
    f.pull.body = "DESCRIPTION-MARKER";
    await f.repo.write("unlinked.ts", "export const separate = true;\n");
    await f.repo.write(".env", "PR-SECRET-MARKER");
    await f.repo.git("add", "-A");
    f.pull.headRefOid = await f.commit(2);
    const options = { ...scoped, ...triage };
    const unrelated = finding({ title: "Unlinked issue", path: "unlinked.ts" });
    const declined = finding({ title: "Already declined" });
    f.commands.push(command(`trunkr: decline ${findingKey(declined)} unsupported`));
    const fresh = finding({ title: "New caller expects the old counter value" });
    const dropped = finding({ title: "Disproved interaction" });
    const prompts: string[] = [];
    const endpoint = modelEndpoint(({ body }) => {
      const prompt = JSON.stringify(body.input);
      prompts.push(prompt);
      if (prompt.includes("## PR diff")) return submit(report([finding(), fresh, dropped], 2));
      if (prompt.includes("## Findings")) return submit(verdicts([{}, { new_in_change: "unclear" }]));
      return submitEmpty;
    });
    try {
      const engine = piEngine(piOptions({ runDir: await tempDir(), baseUrl: endpoint.url }));
      await f.run({ ...fakeEngine({ review: report([finding(), unrelated, declined], 2) }), name: engine.name }, options);
      const before = parseState(f.summaries[0]!.body)!;
      f.threads.length = 0;
      await rebase(f, {
        "src/caller.ts": 'import { a } from "./app";\nexport const ok = a === 1;\n',
        "src/second.ts": 'export { a } from "./app";\n',
        "other.ts": "export const unrelated = 'UNRELATED-MARKER';",
      });
      const result = await f.run(engine, options);
      expect(result.warning).toBe(null);
      const prompt = prompts.find(text => text.includes("## PR diff"))!;
      expect(prompt).toContain("overlap");
      expect(prompt).toContain("+export const a = 2;");
      expect(prompt).toContain("+export const separate = true;");
      expect(prompt).toContain("+export const ok = a === 1;");
      expect(prompt).toContain("src/second.ts");
      expect(prompt).not.toMatch(/DESCRIPTION-MARKER|UNRELATED-MARKER|PR-SECRET-MARKER|## Rules|Off by one|Already declined|## The change/);
      const checks = prompts.filter(text => text.includes("## Findings"));
      expect(checks.length).toBe(1);
      expect(checks[0]).toContain("+export const ok = a === 1;");
      expect(checks[0]).toContain("Triggers: overlap");
      expect(checks[0]).not.toMatch(/Off by one|Already declined|Unlinked issue|bucket|UNRELATED-MARKER/);
      expect(checks[0]).toContain(fresh.title);
      const body = f.summaries[0]!.body;
      const state = parseState(body)!;
      expect(state).toMatchObject({ review: "interaction", carried_from: before.head, patch_id: before.patch_id,
        scope: { triggers: ["overlap"], files: ["src/caller.ts", "src/second.ts"] } });
      expect(state.findings.length).toBe(4);
      for (const prior of before.findings) {
        const next = state.findings.find(item => item.key === prior.key);
        expect(next).toEqual(prior);
      }
      expect(body).toContain("Interaction review after rebase: overlap; 1 new finding");
      expect(body).not.toContain(dropped.title);
      expect(f.reviews.at(-1)?.comments.length).toBe(1);
      expect(f.reviews.at(-1)?.comments[0]?.body).toContain(fresh.title);
      await rebase(f, { "elsewhere.ts": "" });
      await f.run({ ...fakeEngine({}), name: engine.name }, options);
      const carried = parseState(f.summaries[0]!.body)!;
      expect(carried.review).toBe("carried");
      expect(carried.scope).toBe(undefined);
      expect(carried.findings).toEqual(state.findings);
    } finally {
      endpoint.stop();
    }
  }, piTimeout);

  for (const mode of ["invalid", "failed", "full"] as const) {
    test(`Pi runs a full review for ${mode} on a docs trigger`, async () => {
      const f = await fixture();
      const endpoint = modelEndpoint(({ body }) => {
        const prompt = JSON.stringify(body.input);
        if (prompt.includes("## PR diff")) return mode === "failed"
          ? Response.json({ error: { message: "synthetic failure" } }, { status: 400 })
          : { calls: [["submit_output", {}]] };
        if (prompt.includes("## The change") && prompt.includes("Selected files")) return submit(report([finding()]));
        if (prompt.includes("## Findings")) return submit(verdicts([{}]));
        return submitEmpty;
      });
      try {
        const engine = piEngine(piOptions({ runDir: await tempDir(), baseUrl: endpoint.url }));
        await f.run({ ...fakeEngine({}), name: engine.name }, scoped);
        await rebase(f, { "guide.md": "Counter must start at 1" });
        const result = await f.run(engine, mode === "full" ? { ...scoped, rebaseReview: "full" } : scoped);
        expect(result.warning).toBe(null);
        const prompts = endpoint.requests.map(request => JSON.stringify(request.body.input));
        expect(prompts.some(text => text.includes("## PR diff"))).toBe(mode !== "full");
        expect(prompts.some(text => text.includes("## The change"))).toBe(true);
        const state = parseState(f.summaries[0]!.body)!;
        expect(state.review).toBe(undefined);
        expect(state.rebase_triggers).toEqual(mode === "full" ? undefined : ["docs"]);
        expect(state.rebase_fallback).toBe(mode === "full" ? undefined : "interaction-failed");
        expect(state.findings[0]?.key).toBe(counterKey);
      } finally {
        endpoint.stop();
      }
    }, piTimeout);
  }

  test("PR docs see eligible main code and preserve nearby findings without rechecking them", async () => {
    const f = await fixture();
    await f.repo.write("guide.md", "A starts at 2.\n");
    await f.repo.git("add", "-A");
    f.pull.headRefOid = await f.commit(2);
    const doc = finding({ path: "guide.md" });
    await f.run(fakeEngine({ review: report([finding(), doc], 2) }), scoped);
    await rebase(f, { "api.ts": "export const start = 1;", "api.test.ts": "const excluded = true;", "docs/spec.md": "SPEC-MARKER", ".env": "MAIN-SECRET" });
    const checks: string[][] = [];
    const engine = fakeEngine({
      review: report([finding({ ...doc, title: "Wrong documented start" })]),
      verify({ findings }) {
        checks.push(findings.map(item => item.path));
        return verdicts(findings.map(() => ({})));
      },
    });
    await f.run(engine, scoped);
    expect(engine.prompts[0]).toContain("+A starts at 2.");
    expect(engine.prompts[0]).toContain("+export const start = 1;");
    expect(engine.prompts[0]).not.toMatch(/api.test.ts|MAIN-SECRET|SPEC-MARKER/);
    expect(checks).toEqual([["guide.md"]]);
    const after = parseState(f.summaries[0]!.body)!;
    expect(after.scope).toEqual({ triggers: ["docs"], files: ["api.ts"] });
    expect(after.findings.length).toBe(3);
  }, subprocessTimeout);

  test("docs directories can hold plain text on either side of a rebase", async () => {
    const f = await fixture();
    await f.repo.write("docs/contract.txt", "PR-CONTRACT");
    await f.repo.git("add", "-A");
    f.pull.headRefOid = await f.commit(2);
    await f.run(undefined, scoped);
    await rebase(f, { "docs/example.txt": "MAIN-EXAMPLE", "api.ts": "export const start = 1;" });
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    expect(engine.prompts[0]).toContain("+PR-CONTRACT");
    expect(engine.prompts[0]).toContain("+MAIN-EXAMPLE");
    expect(engine.prompts[0]).toContain("+export const start = 1;");
  }, subprocessTimeout);

  test("main docs and import links combine, with no unrelated main code or old findings in the prompt", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    await rebase(f, { "readme.md": "Use four ticks: ````", "extra.ts": "export const ignored = 100;",
      "src/api.ts": 'import "./app";', "docs/.env": "MAIN-SECRET" });
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    expect(engine.prompts[0]).toContain("Use four ticks");
    expect(engine.prompts[0]).toContain("`````text");
    expect(engine.prompts[0]).not.toMatch(/extra.ts|MAIN-SECRET|Off by one/);
    expect(engine.calls).not.toContain("verify");
    expect(f.summaries[0]!.body).toContain("Interaction review after rebase: overlap, docs; 0 new findings");
    expect(parseState(f.summaries[0]!.body)?.scope?.files).toEqual(["readme.md", "src/api.ts"]);
  }, subprocessTimeout);

  for (const contents of ["x".repeat(50 * 1024), "line\n".repeat(2000)]) {
    test(`oversized delta (${contents.length} characters) falls back without truncating`, async () => {
      const f = await fixture();
      await f.run(undefined, scoped);
      await rebase(f, { "guide.md": contents });
      const engine = fakeEngine({});
      await f.run(engine, scoped);
      expect(engine.prompts.length).toBe(1);
      expect(engine.prompts[0]).toContain("## The change");
      expect(parseState(f.summaries[0]!.body)?.rebase_triggers).toEqual(["docs"]);
      expect(parseState(f.summaries[0]!.body)?.rebase_fallback).toBe("delta-too-large");
    }, subprocessTimeout);
  }

  test("unchanged triage and open threads stay untouched and a refresh keeps the interaction count", async () => {
    const f = await fixture();
    const options = { ...scoped, ...triage };
    await f.run(undefined, options);
    await rebase(f, { "guide.md": "A starts at 1." });
    const fresh = finding({ title: "The example and code disagree" });
    await f.run(fakeEngine({ review: report([finding(), fresh]) }), options);
    const body = f.summaries[0]!.body;
    expect(f.writes).toEqual(["review", "create summary", "review", "edit summary"]);
    expect(f.reviews[1]?.comments.length).toBe(1);
    expect(parseState(body)?.findings.length).toBe(2);
    f.commands.push(command(`trunkr: decline ${counterKey} unsupported`));
    await refreshTriage({ repo: repoName, number: 7 }, f.forge, AbortSignal.timeout(5000));
    expect(f.summaries[0]!.body).toContain("Interaction review after rebase: docs; 1 new finding");
    expect(parseState(f.summaries[0]!.body)?.findings.find(item => item.key === counterKey)?.status).toBe("declined");
  }, subprocessTimeout);

  for (const problem of ["zero coverage", "invalid verification", "invalid report", "non-PR anchor"]) {
    test(`${problem} discards the interaction and uses the full review`, async () => {
      const f = await fixture();
      await f.run(fakeEngine({}), scoped);
      await rebase(f, { "guide.md": "A starts at 1." });
      const engine = fakeEngine({
        review({ prompt }) {
          if (prompt.includes("## The change")) return report([finding()]);
          if (problem === "invalid report") return "invalid";
          if (problem === "non-PR anchor") return report([finding({ path: "guide.md" })]);
          if (problem === "zero coverage") return report([finding({ title: "Valid but unread" })], 0);
          return report([finding({ title: "Discard me" })]);
        },
        verify({ findings }) { return findings[0]?.title === "Discard me" ? "invalid" : verdicts([{}]); },
      });
      await f.run(engine, scoped);
      expect(engine.prompts.length).toBe(2);
      expect(engine.prompts[1]).toContain("## The change");
      const state = parseState(f.summaries[0]!.body)!;
      expect(state.review).toBe(undefined);
      expect(state.rebase_triggers).toEqual(["docs"]);
      expect(state.rebase_fallback).toBe("interaction-failed");
      expect(state.findings.map(item => item.key)).toEqual([counterKey]);
    }, subprocessTimeout);
  }

  test("a fresh checkout fetches the previous SHA without moving HEAD", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    await rebase(f, { "other.ts": "" });
    const checkout = await tempDir();
    await f.repo.git("clone", "-q", "--no-local", f.repo.dir, checkout);
    const engine = fakeEngine({});
    await f.run(engine, scoped, checkout);
    expect(f.remoteReads).toEqual([f.repo.dir]);
    expect(engine.calls).toEqual([]);
    expect((await f.repo.git("-C", checkout, "rev-parse", "HEAD")).trim()).toBe(f.pull.headRefOid);
    expect(parseState(f.summaries[0]!.body)?.carried_from).toBe(f.head);
  }, subprocessTimeout);

  test("an unusable object directory for the isolated fingerprint forces a full review", async () => {
    const f = await fixture();
    await f.run(undefined, scoped);
    await rebase(f, { "other.ts": "" });
    // Git can read this checkout but an alternates file cannot represent its path on one line.
    const checkout = `${await tempDir()}/line\nbreak`;
    await f.repo.git("clone", "-q", "--no-local", f.repo.dir, checkout);
    const engine = fakeEngine({});
    await f.run(engine, scoped, checkout);
    expect(engine.prompts[0]).toContain("## The change");
    const state = parseState(f.summaries[0]!.body)!;
    expect(state.head).toBe(f.pull.headRefOid);
    expect(state.patch_id).toBe(undefined);
    expect(state.rebase_fallback).toBe("patch-unavailable");
    expect(state.review).toBe(undefined);
  }, subprocessTimeout);

  test("different blob bytes that have the same UTF-8 patch fingerprint force full review", async () => {
    const f = await fixture();
    async function commitBytes(byte: number) {
      await f.repo.write("latin1.txt", Uint8Array.of(65, byte, 10));
      await f.repo.git("add", "latin1.txt");
      f.pull.headRefOid = await f.commit(2);
    }
    await commitBytes(255);
    await f.run(undefined, scoped);
    const before = parseState(f.summaries[0]!.body)!;
    await rebase(f, { "other.ts": "" });
    await commitBytes(254);
    const engine = fakeEngine({});
    await f.run(engine, scoped);
    const after = parseState(f.summaries[0]!.body)!;
    expect(after.patch_id).toBe(before.patch_id);
    expect(after.config_digest).toBe(before.config_digest);
    expect(after.rebase_triggers).toBe(undefined);
    expect(after.rebase_fallback).toBe("blob-mismatch");
    expect(engine.calls).toContain("review");
  }, subprocessTimeout);

  for (const [reason, expected] of [
    ["changed patch", "patch-changed"], ["legacy state", "incomplete-baseline"],
    ["missing previous head", "fetch-failed"], ["invalid fingerprint", "incomplete-baseline"],
    ["full", undefined], ["unset", undefined],
  ] as const) {
    test(`${reason} uses a full review`, async () => {
      const f = await fixture();
      await f.run(undefined, scoped);
      const summary = f.summaries[0]!;
      const before = parseState(summary.body)!;
      await rebase(f, { "other.ts": "" });
      if (reason === "changed patch") f.pull.headRefOid = await f.commit(3);
      if (reason === "legacy state") delete before.patch_id;
      if (reason === "missing previous head") before.head = "c".repeat(40);
      if (reason === "invalid fingerprint") before.patch_id = "invalid";
      summary.body = summary.body.replace(/<!-- trunkr:state .* -->/, renderState(before));
      const engine = fakeEngine({});
      await f.run(engine, reason === "full" ? { ...scoped, rebaseReview: "full" } : reason === "unset" ? { trunkrVersion: "v1" } : scoped);
      const state = parseState(summary.body)!;
      expect(state.head).toBe(f.pull.headRefOid);
      expect(state.review).toBe(undefined);
      expect(state.rebase_triggers).toBe(undefined);
      expect(state.rebase_fallback).toBe(expected);
      expect(state.findings[0]?.key).toBe(counterKey);
      expect(engine.calls).toContain("review");
      expect(f.remoteReads.length).toBe(reason === "missing previous head" ? 1 : 0);
    }, subprocessTimeout);
  }
});

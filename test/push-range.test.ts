import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Pipeline } from "../src/pipeline.ts";
import { pushRange, type PushOptions } from "../src/push-range.ts";
import type { PushCheck, PushReader, PushIssue } from "../src/push-forge.ts";
import { attemptOutcome, externalId, pushMarker, type Attempt, type Checkpoint, type PushState } from "../src/push-record.ts";
import { config, fakeClock, fakeEngine, finding, makeRepo, recordingSink, run, shellInReview, subprocessTimeout, tempDir } from "./support.ts";

const botId = 17;
const appId = 21;
const empty: PushState = { findings: [], gaps: [] };
const author = { author: botId, editor: null };

async function history() {
  const repo = await makeRepo();
  const base = (await repo.git("rev-parse", "HEAD")).trim();
  const batches: string[][] = [];
  const checks: PushCheck[] = [];
  let issue: PushIssue | null = null;
  let now = 0;
  const forge: PushReader = {
    appId, botId, remote: { url: repo.dir, env: {} },
    async mirror() { return issue; },
    async checks(shas) {
      batches.push(shas);
      return checks.filter((check) => shas.includes(check.sha));
    },
  };
  const options: PushOptions = {
    repo: "example/project", branch: "work", runDir: await tempDir(), checkout: repo.dir + "/../origin", forge, enrolled: true,
    runId: "999", now: () => now, deadline: 100, budgetMs: 50,
  };
  const checkpoint = (head: string, extra: Partial<Checkpoint> = {}): Checkpoint => ({
    kind: "checkpoint", enrollment: base, base, head, policy: base, plan: null,
    outcome: head === base ? "baseline" : "complete", state: empty, ...extra,
  });
  function check(record: Checkpoint | Attempt) {
    const item = {
      id: String(checks.length + 1), appId, sha: record.kind === "checkpoint" ? record.head : record.base,
      externalId: externalId(record), text: pushMarker(record), startedAt: new Date(checks.length).toISOString(),
    };
    checks.push(item);
    return item;
  }
  function attempt(start: string, head: string, outcome: Attempt["outcome"], chunk: Attempt["chunk"] = "first-chunk") {
    return check({ kind: "attempt", base: start, head, outcome, chunk, runId: String(checks.length + 1) });
  }
  async function commit(name: string) {
    await repo.git("add", "-A");
    await repo.git("commit", "-qm", name, "--allow-empty");
    return (await repo.git("rev-parse", "HEAD")).trim();
  }
  async function many(count: number) {
    const commands = Array.from({ length: count }, (_, i) =>
      `commit refs/heads/work\ncommitter Test <test@example.org> ${1000000000 + i} +0000\ndata ${String(i).length}\n${i}\n${i === 0 ? "from refs/heads/work^0\n" : ""}\n`);
    await run(["git", "fast-import", "--quiet"], { cwd: repo.dir, input: commands.join("") });
    return (await repo.git("rev-parse", "HEAD")).trim();
  }
  return {
    repo, base, batches, checks, options, check, checkpoint, attempt, commit, many,
    setTime(value: number) { now = value; },
    next: (extra: Partial<PushOptions> = {}) => pushRange({ ...options, ...extra }).next(),
    mirror(record: Checkpoint) {
      issue = { ...author, number: 1, body: pushMarker(record), comments: [] };
      return issue;
    },
  };
}

describe("push range", () => {
  test("enrolment, loss, healthy enrolment and an explicit reset gap", async () => {
    const h = await history();
    expect(await h.next({ enrolled: false })).toEqual({ kind: "not-enrolled" });
    expect(h.batches).toEqual([]);
    expect(await h.next()).toMatchObject({ kind: "baseline-lost", tip: h.base });
    expect(await h.next({ enroll: true })).toMatchObject({ kind: "baseline", tip: h.base, gap: null });
    h.check(h.checkpoint(h.base));
    const tip = await h.commit("later");
    expect(await h.next({ enroll: true })).toMatchObject({ kind: "already-enrolled", cursor: h.base });
    expect(await h.next({ enroll: true, reset: true })).toMatchObject({ kind: "baseline", tip, gap: { base: h.base, head: tip } });
    h.checks.length = 0;
    expect(await h.next()).toMatchObject({ kind: "baseline-lost", tip });
  }, subprocessTimeout);

  test("queued runs fetch their own tip once, with the policy diff and a pipeline source pinned to the chunk", async () => {
    const h = await history();
    h.check(h.checkpoint(h.base));
    const queued = pushRange(h.options);
    await h.repo.write(".gitattributes", "*.ts binary\n");
    await h.repo.write("src/app.ts", "export const a = 2;\n");
    const head = await h.commit("change");
    const decision = await queued.next();
    if (decision.kind !== "review") throw new Error(decision.kind);
    const newer = await h.commit("later push");
    const change = await decision.source.resolve();
    expect(change).toMatchObject({
      base: h.base, head, mergeBase: h.base, policyCommit: h.base, git: { GIT_ATTR_SOURCE: h.base },
      text: { body: "", origin: "unavailable" },
    });
    expect(change.paths.find(({ path }) => path === "src/app.ts")).toEqual({ path: "src/app.ts", status: "M", added: 1, removed: 1 });
    const result = await Pipeline.run(decision.source, config(), fakeEngine({}), recordingSink(), fakeClock());
    expect(result.status).toBe("complete");
    h.check(h.checkpoint(head));
    expect(await queued.next()).toMatchObject({ kind: "current", tip: head, recover: false });
    expect(await h.next()).toMatchObject({ kind: "review", cursor: head, head: newer });
  }, subprocessTimeout);

  test("the CI sandbox can diff the chunk without seeing later commits and dispose removes the store", async () => {
    const h = await history();
    h.check(h.checkpoint(h.base));
    await h.repo.write("test.ts", "new file");
    const head = await h.commit("chunk");
    const tip = await h.commit("later");
    h.attempt(h.base, tip, "failed:deadline");
    const decision = await h.next();
    if (decision.kind !== "review") throw new Error(decision.kind);
    const change = await decision.source.resolve();
    const { runDir, checkout } = h.options;
    const result = await shellInReview(
      `git diff --name-only ${h.base} ${head} && ! git cat-file -e ${tip} && echo CHUNK-ONLY`,
      { runner: "ci", runDir, hostEnv: { ...process.env, GITHUB_WORKSPACE: checkout } }, change,
    );
    expect(result.output).toContain("test.ts");
    expect(result.output).toContain("CHUNK-ONLY");
    await decision.source.dispose();
    expect((await readdir(runDir)).some((path) => change.git.GIT_DIR === `${runDir}/${path}`)).toBe(false);
  }, subprocessTimeout);

  test("a never-edited or self-edited mirror restores an expired record with findings and requests repair", async () => {
    const h = await history();
    const findings = [{ ...finding(), key: "123456789abc", tier: "fix" as const, status: "open" as const, introduced: h.base }];
    const record = h.checkpoint(h.base, { state: { findings, gaps: [] } });
    const issue = h.mirror(record);
    expect(await h.next()).toMatchObject({ kind: "current", recover: true, state: { findings } });
    issue.editor = botId;
    expect(await h.next()).toMatchObject({ kind: "current", recover: true });
    issue.editor = 44;
    expect(await h.next()).toMatchObject({ kind: "baseline-lost" });
    issue.author = 44;
    issue.editor = botId;
    expect(await h.next()).toMatchObject({ kind: "baseline-lost" });
    h.check(record);
    expect(await h.next()).toMatchObject({ kind: "current", recover: false, state: { findings } });
  }, subprocessTimeout);

  test("rejects a foreign suite, wrong commit, mismatched external id, malformed record and invalid nested SHAs", async () => {
    const h = await history();
    const tip = await h.commit("new");
    const record = h.checkpoint(tip);
    h.check(record).appId++;
    h.check(record).sha = h.base;
    h.check(record).externalId = "trunkr:v1:checkpoint:" + tip + ":baseline";
    h.check(record).text = "<!-- trunkr:state { -->";
    h.check({ ...record, plan: { end: tip, policy: "--help" } });
    h.check({ ...record, state: { findings: [], gaps: [{ base: tip, head: "bad", policyFiles: [], commits: [] }] } });
    expect(await h.next()).toMatchObject({ kind: "baseline-lost" });
  }, subprocessTimeout);

  test("a queued namesake without a start time cannot hide the real checkpoint", async () => {
    const h = await history();
    const check = h.check(h.checkpoint(h.base));
    h.checks.push({ ...check, startedAt: null, externalId: null, text: null });
    expect(await h.next()).toMatchObject({ kind: "current", recover: false });
  }, subprocessTimeout);

  test("an ambiguous mix of inline findings and a parts manifest cannot bypass state validation", async () => {
    const h = await history();
    const mixed = { generation: 2, ids: [42], count: 1, digest: "a".repeat(64), findings: [{ introduced: "invalid" }] };
    h.check(h.checkpoint(h.base, { state: mixed }));
    expect(await h.next()).toMatchObject({ kind: "baseline-lost" });
  }, subprocessTimeout);

  test("parts require the named generation, complete stamps, trusted identities and matching digest", async () => {
    const h = await history();
    const findings = [{ ...finding({ title: "x".repeat(66000) }), tier: "fix", status: "open", key: "123456789abc", introduced: h.base }];
    const body = JSON.stringify({ findings, gaps: [] });
    const digest = createHash("sha256").update(body).digest("hex");
    const record = h.checkpoint(h.base, { state: { generation: 2, ids: [42, 43], count: 2, digest } });
    h.check(record);
    const issue = h.mirror(record);
    const part = (number: number, data: string, generation = 2) => ({
      ...author, id: 41 + number, body: pushMarker({ kind: "part", head: h.base, generation, number, count: 2, data }),
    });
    const first = part(1, body.slice(0, 40000));
    const last = part(2, body.slice(40000));
    issue.comments = [last, first, { ...first, id: 100 }];
    expect(await h.next()).toMatchObject({ kind: "current", state: { findings } });
    for (const bad of [[], [{ ...last, editor: 22 }], [{ ...last, author: 22 }], [part(2, body.slice(40000), 1)],
      [part(2, " " + body.slice(40000))], [{ ...first, id: 43 }]]) {
      issue.comments = [first, ...bad];
      expect(await h.next()).toMatchObject({ kind: "current", state: null });
    }
  }, subprocessTimeout);

  for (const multi of [false, true]) {
    test(`amending W–${multi ? "B–" : ""}K uses ${multi ? "B and mirror findings" : "W and its own findings"}`, async () => {
      const h = await history();
      h.check(h.checkpoint(h.base));
      const parent = multi ? await h.commit("B") : h.base;
      const old = await h.commit("K");
      const gap = { base: parent, head: old, policyFiles: [], commits: [old] };
      h.mirror(h.checkpoint(old, { state: { findings: [], gaps: [gap] } }));
      await h.repo.git("reset", "--hard", parent);
      const tip = await h.commit("amended");
      expect(await h.next()).toMatchObject({
        kind: "review", cursor: parent, head: tip, plan: { end: tip, policy: parent }, state: { gaps: multi ? [gap] : [] },
      });
    }, subprocessTimeout);
  }

  test("fetches a missing abandoned K, recovers a deep rewrite, drops a truly missing K and respects enrolment", async () => {
    const h = await history();
    const shared = await h.commit("shared");
    await h.commit("old branch");
    const old = await h.commit("K");
    h.mirror(h.checkpoint(old));
    await h.repo.git("reset", "--hard", shared);
    await h.commit("new");
    const tip = await h.commit("new tip");
    expect(await h.next()).toMatchObject({ kind: "review", cursor: shared, head: tip });
    h.mirror(h.checkpoint("a".repeat(40)));
    expect(await h.next()).toMatchObject({ kind: "baseline-lost" });
    h.check(h.checkpoint(h.base));
    expect(await h.next()).toMatchObject({ kind: "review", cursor: h.base });
    h.mirror(h.checkpoint("a".repeat(40), { enrollment: shared }));
    expect(await h.next()).toMatchObject({ kind: "baseline-lost" });
  }, subprocessTimeout);

  test("a rewind to an unrecorded merge base repairs without reviewing, but unrelated history loses the baseline", async () => {
    const h = await history();
    const shared = await h.commit("shared");
    const old = await h.commit("old tip");
    h.mirror(h.checkpoint(old));
    await h.repo.git("reset", "--hard", shared);
    expect(await h.next()).toMatchObject({ kind: "current", cursor: shared, recover: true, checkpoint: null, state: empty });
    await h.repo.git("switch", "--orphan", "unrelated");
    await h.commit("new root");
    expect(await h.next({ branch: "unrelated" })).toMatchObject({ kind: "baseline-lost" });
  }, subprocessTimeout);

  test("a pull merge keeps the second-parent cursor and the merge is a single unit", async () => {
    const h = await history();
    h.check(h.checkpoint(h.base));
    const k = await h.commit("reviewed");
    h.mirror(h.checkpoint(k));
    await h.repo.git("reset", "--hard", h.base);
    await h.repo.write("AGENTS.md", "policy\n");
    const side = await h.commit("side");
    const other = await h.commit("other");
    await h.repo.git("merge", "--no-ff", k, "-m", "merge");
    const merge = (await h.repo.git("rev-parse", "HEAD")).trim();
    const tip = await h.commit("after");
    h.attempt(k, tip, "failed:deadline");
    expect(await h.next()).toMatchObject({ kind: "review", cursor: k, head: merge });
    for (let i = 0; i < 3; i++) h.attempt(k, merge, "failed:deadline");
    const skip = await h.next();
    if (skip.kind !== "skip") throw new Error(skip.kind);
    expect(skip.gap.policyFiles).toEqual(["AGENTS.md"]);
    expect(skip.gap.commits.sort()).toEqual([side, other, merge].sort());
  }, subprocessTimeout);

  test("a merge whose second parent is ahead of the cursor is one unit followed by the later push", async () => {
    const h = await history();
    const cursor = await h.commit("reviewed");
    h.mirror(h.checkpoint(cursor));
    const extra = await h.commit("unreviewed");
    await h.repo.git("reset", "--hard", h.base);
    await h.commit("first parent");
    await h.repo.git("merge", "--no-ff", extra, "-m", "merge");
    const merge = (await h.repo.git("rev-parse", "HEAD")).trim();
    const end = await h.commit("later");
    h.attempt(cursor, end, "failed:deadline");
    expect(await h.next()).toMatchObject({ kind: "review", cursor, head: merge, strikes: 0 });
  }, subprocessTimeout);

  test("unrelated candidates reconcile to their common ancestor", async () => {
    const h = await history();
    const k = await h.commit("reviewed");
    h.mirror(h.checkpoint(k));
    await h.repo.git("reset", "--hard", h.base);
    const w = await h.commit("other");
    h.check(h.checkpoint(w));
    await h.repo.git("merge", "--no-ff", k, "-m", "merge");
    expect(await h.next()).toMatchObject({ kind: "review", cursor: h.base });
  }, subprocessTimeout);

  test("finds a checkpoint beyond 300 commits despite a stale mirror and halves the original failure", async () => {
    const h = await history();
    h.mirror(h.checkpoint(h.base));
    const w = await h.commit("checkpoint");
    h.check(h.checkpoint(w));
    const half = await h.many(2);
    const failed = await h.many(2);
    h.attempt(w, failed, "failed:deadline");
    const tip = await h.many(300);
    expect(await h.next()).toMatchObject({ kind: "review", cursor: w, head: half, plan: { policy: w, end: tip } });
    expect(h.batches.map((batch) => batch.length)).toEqual([100, 100, 100, 6]);
  }, subprocessTimeout);

  test("a crash after half leaves the original policy and end, then the next range starts at the end", async () => {
    const h = await history();
    h.check(h.checkpoint(h.base));
    const half = await h.many(2);
    const end = await h.many(2);
    h.attempt(h.base, end, "failed:deadline");
    const plan = { policy: h.base, end };
    expect(await h.next()).toMatchObject({ kind: "review", head: half, plan });
    h.check(h.checkpoint(half, { plan }));
    const newer = await h.commit("later push");
    expect(await h.next()).toMatchObject({ kind: "review", cursor: half, head: end, plan });
    h.check(h.checkpoint(end, { base: half, plan }));
    expect(await h.next()).toMatchObject({ kind: "review", cursor: end, head: newer, plan: { policy: end, end: newer } });
  }, subprocessTimeout);

  test("a rewritten tail drops the old plan and strikes but retains failures on surviving units", async () => {
    const h = await history();
    const cursor = await h.commit("half");
    const old = await h.commit("abandoned");
    h.check(h.checkpoint(cursor, { plan: { policy: h.base, end: old } }));
    for (let i = 0; i < 3; i++) h.attempt(cursor, old, "failed:deadline");
    await h.repo.git("reset", "--hard", cursor);
    const first = await h.commit("first");
    const second = await h.commit("second");
    const tip = await h.commit("new end");
    const plan = { end: tip, policy: cursor };
    expect(await h.next()).toMatchObject({ kind: "review", cursor, head: tip, plan });
    h.attempt(cursor, second, "failed:deadline");
    expect(await h.next()).toMatchObject({ kind: "review", cursor, head: first, plan });
  }, subprocessTimeout);

  test("an abandoned plan on a skipped cursor keeps its range policy for the replacement", async () => {
    const h = await history();
    const cursor = await h.commit("skipped unit");
    const old = await h.commit("old end");
    h.mirror(h.checkpoint(cursor, { outcome: "skipped", plan: { end: old, policy: h.base } }));
    await h.repo.git("reset", "--hard", cursor);
    const end = await h.commit("replacement");
    expect(await h.next()).toMatchObject({ kind: "review", cursor, head: end, plan: { policy: h.base, end } });
  }, subprocessTimeout);

  test("a late attempt defers and neither deferral nor infra changes the cursor or splits", async () => {
    const h = await history();
    h.check(h.checkpoint(h.base));
    const tip = await h.many(4);
    h.setTime(51);
    expect(await h.next()).toMatchObject({ kind: "deferred", cursor: h.base, head: tip, tip });
    h.attempt(h.base, tip, "deferred");
    h.attempt(h.base, tip, "failed:infra");
    h.setTime(50);
    expect(await h.next()).toMatchObject({ kind: "review", cursor: h.base, head: tip });
  }, subprocessTimeout);

  test("only a dead run's first chunk halves, including on subsequent reads of its neutral supersession", async () => {
    const h = await history();
    h.check(h.checkpoint(h.base));
    const half = await h.many(2);
    const tip = await h.many(2);
    const later = h.attempt(h.base, tip, "in_progress", "later-chunk");
    expect(await h.next()).toMatchObject({ head: tip, supersede: [{ id: later.id }] });
    const first = h.attempt(h.base, tip, "in_progress");
    expect(await h.next({ runId: first.id })).toMatchObject({ head: tip, supersede: [{ id: later.id }] });
    expect(await h.next()).toMatchObject({ head: half, supersede: [{ id: later.id }, { id: first.id }] });
    h.checks.splice(1);
    h.attempt(h.base, tip, "superseded");
    expect(await h.next()).toMatchObject({ head: half, supersede: [] });
  }, subprocessTimeout);

  test("strict preflight gates invalid output and repeated invalid output halves the smallest failed range", async () => {
    const h = await history();
    h.check(h.checkpoint(h.base));
    const first = await h.commit("first");
    const half = await h.commit("half");
    const end = await h.many(2);
    expect(attemptOutcome("invalid-output", false)).toBe("failed:infra");
    for (let i = 0; i < 3; i++) h.attempt(h.base, end, attemptOutcome("invalid-output", false));
    h.attempt(h.base, end, attemptOutcome("invalid-output", true));
    expect(await h.next()).toMatchObject({ cursor: h.base, head: end });
    h.attempt(h.base, end, attemptOutcome("invalid-output", true));
    expect(await h.next()).toMatchObject({ cursor: h.base, head: half });
    h.attempt(h.base, half, "failed:deadline");
    expect(await h.next()).toMatchObject({ cursor: h.base, head: first });
  }, subprocessTimeout);

  test("only three direct unit strikes skip, list policy changes and preserve policy into the next plan", async () => {
    const h = await history();
    const cursor = await h.commit("half");
    await h.repo.write(".trunkr/config.json", "{}");
    const end = await h.commit("unit");
    const plan = { policy: h.base, end };
    h.check(h.checkpoint(cursor, { plan }));
    for (let i = 0; i < 3; i++) {
      h.attempt(cursor, end, "in_progress");
      h.attempt(cursor, end, "failed:infra");
    }
    h.attempt(cursor, end, "failed:invalid-output");
    h.attempt(cursor, end, "failed:deadline");
    expect(await h.next()).toMatchObject({ kind: "review", cursor, head: end, strikes: 2 });
    h.attempt(cursor, end, "failed:invalid-output");
    expect(await h.next()).toMatchObject({ kind: "skip", plan, gap: { base: cursor, head: end, policyFiles: [".trunkr/config.json"], commits: [end] } });
    h.check(h.checkpoint(end, { outcome: "skipped", base: cursor, plan }));
    const tip = await h.commit("after");
    expect(await h.next()).toMatchObject({ kind: "review", cursor: end, plan: { end: tip, policy: h.base } });
  }, subprocessTimeout);
});

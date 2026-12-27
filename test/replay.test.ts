import { describe, expect, test } from "bun:test";
import { chmod, readdir, writeFile } from "node:fs/promises";
import type { Change } from "../src/change.ts";
import { githubForge, type Forge } from "../src/forge.ts";
import { git } from "../src/git.ts";
import { Pipeline } from "../src/pipeline.ts";
import { replay } from "../src/replay.ts";
import { terminalSink } from "../src/terminal-sink.ts";
import { commitLink, fakeForge, fakeGitHub, pastPullRequest } from "./fake-forge.ts";
import { config, fakeClock, fakeEngine, finding, makeRepo, recordingSink, report, run, subprocessTimeout, tempDir, testEnv } from "./support.ts";

describe("replay", () => {
  test("records where repo, PR, head, base and text came from, in report.json and summary.md", async () => {
    const remote = await pastPullRequest();
    const forge = fakeForge({ remote: remote.dir, pull: remote.pull, history: remote.history });
    const out = await tempDir();
    const engine = fakeEngine({ review: report([]) });

    const result = await Pipeline.run(
      replay({ forge, repo: "octo/app", pr: 7, head: remote.head, at: "2026-11-12T00:00:00Z", runDir: await tempDir() }),
      config(),
      engine,
      terminalSink(out, () => {}),
      fakeClock(),
    );

    expect(result).toEqual({ exitCode: 0, status: "complete", warning: null, findings: 0 });
    const written = JSON.parse(await Bun.file(`${out}/report.json`).text());
    expect(written.head).toBe(remote.head);
    expect(written.base).toBe(remote.base);
    expect(written.snapshot).toEqual({
      repo: { value: "octo/app", provenance: "exact", how: "named by the caller" },
      pr: { value: 7, provenance: "exact", how: "named by the caller" },
      at: { value: "2026-11-12T00:00:00.000Z", provenance: "exact", how: "--at" },
      head: { value: remote.head, provenance: "exact", how: "--head" },
      base: {
        value: remote.base,
        provenance: "inferred",
        how: "branch-at-time: the last first-parent commit on main committed at or before 2026-11-12T00:00:00.000Z",
      },
      title: { value: "First title", provenance: "exact", how: "title rename history" },
      body: { value: "as opened", provenance: "exact", how: "description edit history" },
    });
    const summary = await Bun.file(`${out}/summary.md`).text();
    expect(summary).toContain(`- Base: \`${remote.base.slice(0, 12)}\` (inferred: branch-at-time`);
    expect(summary).toContain("- Description: exact (description edit history)");
    expect(engine.prompts[0]).toContain("First title");
    expect(engine.prompts[0]).toContain("as opened");
    expect(engine.prompts[0]).not.toContain("current body");
  }, subprocessTimeout);

  test("the store holds only the frozen base and head histories, and later commits can't be read through the change's git", async () => {
    const remote = await pastPullRequest();
    const forge = fakeForge({ remote: remote.dir, pull: remote.pull, history: remote.history });
    const runDir = await tempDir();
    const seen: { commits: string; laterFile: string; laterHead: string; ownFile: string; runDir: string[] } = {
      commits: "",
      laterFile: "",
      laterHead: "",
      ownFile: "",
      runDir: [],
    };
    const inStore = async (change: Change, args: string[]) =>
      git(args, { cwd: runDir, env: change.git }).then(
        (text) => text.trim(),
        (error: Error) => `refused: ${error.message}`,
      );
    const engine = fakeEngine({
      review: async ({ change }) => {
        seen.commits = await inStore(change, ["rev-list", "--all"]);
        seen.laterFile = await inStore(change, ["show", `${remote.laterBase}:later-base.txt`]);
        seen.laterHead = await inStore(change, ["cat-file", "-e", remote.laterHead]);
        seen.ownFile = await inStore(change, ["show", `${remote.head}:feature.txt`]);
        seen.runDir = (await readdir(runDir)).sort();
        return report([]);
      },
    });

    const result = await Pipeline.run(
      replay({ forge, repo: "octo/app", pr: 7, head: remote.head, at: "2026-11-12T00:00:00Z", runDir }),
      config(),
      engine,
      recordingSink(),
      fakeClock(),
    );

    expect(result.status).toBe("complete");
    expect(seen.commits.split("\n").sort()).toEqual([remote.base, remote.head].sort());
    expect(seen.laterFile).toMatch(/^refused: /);
    expect(seen.laterHead).toMatch(/^refused: /);
    expect(seen.ownFile).toBe("feature.txt");
    expect(seen.runDir).toEqual(["git"]);
    expect(await readdir(runDir)).toEqual([]);
  }, subprocessTimeout);

  test("replay fetches the historical first parent by SHA without fetching the branch tip", async () => {
    const remote = await pastPullRequest();
    const cutoff = "2026-11-12T00:00:00Z";
    await remote.sh(["checkout", "-q", "-b", "side", remote.base]);
    const side = await remote.commit("side.txt", cutoff);
    await remote.sh(["checkout", "-q", "-b", "historical", remote.base]);
    const base = await remote.commit("main.txt", cutoff);
    await remote.sh(["merge", "-q", "--no-ff", "-m", "merge side", "side"], "2026-11-13T00:00:00Z");
    const tip = await remote.sh(["rev-parse", "HEAD"]);

    const tipLink = commitLink(tip, "2026-11-13T00:00:00Z", base);
    const baseLink = commitLink(base, cutoff, remote.base);
    const github = fakeGitHub({
      pull: { title: "Feature", body: null, created_at: remote.pull.createdAt, base: { ref: "historical", sha: tip }, head: { sha: remote.head } },
      branches: { "refs/heads/historical": { oid: tip, history: { nodes: [tipLink, commitLink(side, cutoff, remote.base)] } } },
      commits: { [base]: { oid: base, history: { nodes: [baseLink] } } },
    });
    const trace = `${await tempDir()}/packets`;
    const forge = { ...githubForge({ fetch: github.fetch }), gitRemote: () => ({ url: remote.dir, env: { GIT_TRACE_PACKET: trace } }) };
    const sink = recordingSink();
    const result = await Pipeline.run(
      replay({ forge, repo: "octo/app", pr: 7, head: remote.head, at: cutoff, runDir: await tempDir() }),
      config(),
      fakeEngine({ review: report([]) }),
      sink,
      fakeClock(),
    );

    expect(result.status).toBe("complete");
    const gitBase = await remote.sh(["rev-list", "-1", "--first-parent", `--before=${cutoff}`, "historical"]);
    expect(gitBase).toBe(base);
    expect(sink.delivered[0]?.outcome.snapshot?.base.value).toBe(gitBase);
    const packets = await Bun.file(trace).text();
    const requested = [...packets.matchAll(/fetch> want ([a-f0-9]+)/g)].map((match) => match[1]);
    expect(requested).toEqual([remote.head, base]);
  }, subprocessTimeout);

  test("the GitHub token never reaches the store's config, a warning, report.json or summary.md", async () => {
    const token = "ghp_replay0123456789abcdef";
    const remote = await pastPullRequest();
    const { env } = githubForge({ token }).gitRemote("octo/app");
    let storeConfig = "";
    const engine = fakeEngine({
      review: async ({ change }) => {
        storeConfig = await git(["config", "--list", "--show-origin"], { cwd: remote.dir, env: change.git });
        return report([]);
      },
    });
    const ok = await Pipeline.run(
      replay({ forge: fakeForge({ remote: remote.dir, pull: remote.pull, history: remote.history, env }), repo: "octo/app", pr: 7, head: remote.head, at: "2026-11-12T00:00:00Z", runDir: await tempDir() }),
      config({ secrets: [token] }),
      engine,
      recordingSink(),
      fakeClock(),
    );
    expect(ok.status).toBe("complete");
    expect(storeConfig).not.toContain("extraheader");
    expect(storeConfig).not.toContain("credential");
    expect(storeConfig).not.toContain(btoa(`x-access-token:${token}`));

    const out = await tempDir();
    const failing = fakeForge({
      remote: remote.dir,
      pull: remote.pull,
      env,
      historyError: new Error(`401 for ${token}, header ${btoa(`x-access-token:${token}`)}`),
    });
    const failed = await Pipeline.run(
      replay({ forge: failing, repo: "octo/app", pr: 7, head: remote.head, runDir: await tempDir() }),
      config({ secrets: [token] }),
      fakeEngine({}),
      terminalSink(out, () => {}),
      fakeClock(),
    );
    expect(failed.status).toBe("failed");
    const written = [failed.warning ?? "", await Bun.file(`${out}/report.json`).text(), await Bun.file(`${out}/summary.md`).text()].join("\n");
    expect(written).toContain("401 for [redacted]");
    for (const form of [token, btoa(token), btoa(`x-access-token:${token}`)]) expect(written).not.toContain(form);
  }, subprocessTimeout);

  test("text is unavailable when the PR didn't exist yet or its edit history has deleted entries", async () => {
    const remote = await pastPullRequest();
    const snapshotOf = async (at: string, history = remote.history) => {
      const engine = fakeEngine({ review: report([]) });
      const sink = recordingSink();
      await Pipeline.run(
        replay({ forge: fakeForge({ remote: remote.dir, pull: remote.pull, history }), repo: "octo/app", pr: 7, head: remote.head, at, runDir: await tempDir() }),
        config(),
        engine,
        sink,
        fakeClock(),
      );
      return { snapshot: sink.delivered[0]?.outcome.snapshot, prompt: engine.prompts[0] ?? "" };
    };

    const early = await snapshotOf("2026-11-11T08:00:00Z");
    const notYet = { value: null, provenance: "unavailable", how: "the PR was opened at 2026-11-11T09:00:00Z, after the replay time" };
    expect(early.snapshot?.title).toEqual(notYet);
    expect(early.snapshot?.body).toEqual(notYet);
    expect(early.prompt).not.toContain("The pull request as it read then");

    const pruned = await snapshotOf("2026-11-12T00:00:00Z", {
      ...remote.history,
      edits: [...remote.history.edits, { at: "2026-11-11T12:00:00Z", text: null, deleted: true }],
    });
    expect(pruned.snapshot?.body).toEqual({ value: null, provenance: "unavailable", how: "the description's edit history has deleted entries" });
    expect(pruned.snapshot?.title).toEqual({ value: "First title", provenance: "exact", how: "title rename history" });
    expect(pruned.prompt).toContain("Title: First title");
    expect(pruned.prompt).not.toContain("as opened");
  }, subprocessTimeout);

  test("the base follows the branch the PR targeted at the time, with a merge-base fallback for missing or newer branches", async () => {
    const remote = await pastPullRequest();
    await remote.sh(["checkout", "-q", "-b", "develop", remote.base]);
    const developTip = await remote.commit("develop.txt", "2026-11-10T12:00:00Z");
    await remote.commit("develop-later.txt", "2026-11-12T06:00:00Z");
    const baseOf = async (pull = remote.pull, history = remote.history) => {
      const sink = recordingSink();
      const result = await Pipeline.run(
        replay({ forge: fakeForge({ remote: remote.dir, pull, history }), repo: "octo/app", pr: 7, head: remote.head, at: "2026-11-12T00:00:00Z", runDir: await tempDir() }),
        config(),
        fakeEngine({ review: report([]) }),
        sink,
        fakeClock(),
      );
      return { result, base: sink.delivered[0]?.outcome.snapshot?.base };
    };

    const retargeted = await baseOf(remote.pull, {
      ...remote.history,
      baseChanges: [{ at: "2026-11-13T00:00:00Z", before: "develop", after: "main" }],
    });
    expect(retargeted.base).toEqual({
      value: developTip,
      provenance: "inferred",
      how: "branch-at-time: the last first-parent commit on develop committed at or before 2026-11-12T00:00:00.000Z",
    });

    const gone = await baseOf({ ...remote.pull, baseRefName: "deleted-branch" });
    expect(gone.result.status).toBe("complete");
    expect(gone.base).toEqual({
      value: remote.base,
      provenance: "inferred",
      how: `merge-base: deleted-branch no longer exists, so the merge base of the head and the PR's current base ${remote.laterBase.slice(0, 12)}, computed at replay time`,
    });

    const newRoot = await remote.sh(["commit-tree", `${remote.laterBase}^{tree}`, "-m", "new history"], "2026-11-13T10:00:00Z");
    await remote.sh(["branch", "new-history", newRoot]);
    const tooNew = await baseOf({ ...remote.pull, baseRefName: "new-history" });
    expect(tooNew.result.status).toBe("complete");
    expect(tooNew.base).toEqual({
      value: remote.base,
      provenance: "inferred",
      how: `merge-base: new-history has no commit at or before 2026-11-12T00:00:00.000Z, so the merge base of the head and the PR's current base ${remote.laterBase.slice(0, 12)}, computed at replay time`,
    });
  }, subprocessTimeout);

  test("a deleted stacked base uses the lower PR's pre-rebase history", async () => {
    const remote = await pastPullRequest();
    await remote.sh(["checkout", "-q", "-b", "lower", remote.base]);
    const before = await remote.commit("lower.txt", "2026-11-11T08:00:00Z");
    await remote.sh(["checkout", "-q", "-b", "upper"]);
    const head = await remote.commit("upper.txt", "2026-11-11T12:00:00Z");
    await remote.sh(["checkout", "-q", "-b", "rebased-lower", remote.laterBase]);
    const after = await remote.commit("lower.txt", "2026-11-14T10:00:00Z");
    await remote.sh(["checkout", "-q", "main"]);
    await remote.sh(["branch", "-q", "-D", "lower", "rebased-lower"]);
    const github = fakeGitHub({
      pull: { title: "Upper feature", body: null, head: { sha: head }, created_at: remote.pull.createdAt,
        base: { ref: "lower", sha: remote.laterBase } },
      stackedPulls: { lower: [{
        createdAt: "2026-11-11T09:00:00Z", headRefOid: after,
        commits: { nodes: [{ commit: { oid: after } }] },
        timelineItems: { nodes: [{ beforeCommit: { oid: before }, afterCommit: { oid: after } }] },
      }] },
    });
    const forge = { ...githubForge({ fetch: github.fetch }), gitRemote: () => ({ url: remote.dir, env: {} }) };
    const source = replay({ forge, repo: "octo/app", pr: 7, head, at: "2026-11-12T00:00:00Z", runDir: await tempDir() });
    try {
      const change = await source.resolve();
      expect(change.base).toBe(before);
      expect(change.snapshot?.base).toMatchObject({ value: before, provenance: "inferred" });
      expect(change.snapshot?.base.how).toContain("stack-merge-base");
      expect(change.paths.map(({ path }) => path)).toEqual(["upper.txt"]);
      expect(github.requests.some(({ query }) => query?.includes("HEAD_REF_FORCE_PUSHED_EVENT"))).toBe(true);
    } finally {
      await source.dispose();
    }
  }, subprocessTimeout);

  test("after a squash merge, deletion and retarget, the report and review cover only the upper PR", async () => {
    const remote = await pastPullRequest();
    await remote.sh(["branch", "lower", remote.head]);
    await remote.sh(["checkout", "-q", "-b", "upper", "lower"]);
    const head = await remote.commit("upper.ts", "2026-11-11T12:00:00Z");
    await remote.sh(["checkout", "-q", "main"]);
    await remote.sh(["merge", "--squash", "lower"]);
    await remote.sh(["commit", "-qm", "squash lower"], "2026-11-14T10:00:00Z");
    await remote.sh(["branch", "-D", "lower"]);
    const forge = fakeForge({
      remote: remote.dir,
      pull: { ...remote.pull, headRefOid: head, baseRefOid: await remote.sh(["rev-parse", "main"]) },
      history: { baseChanges: [{ at: "2026-11-14T11:00:00Z", before: "lower", after: "main" }] },
    });
    forge.stackHeads = async (_repo, ref) => ref === "lower" ? [remote.head] : [];
    const out = await tempDir();
    const engine = fakeEngine({ review: report([]) });
    const result = await Pipeline.run(
      replay({ forge, repo: "octo/app", pr: 7, head, at: "2026-11-12T00:00:00Z", runDir: await tempDir() }),
      config(), engine, terminalSink(out, () => {}), fakeClock(),
    );

    expect(result.status).toBe("complete");
    expect(await Bun.file(`${out}/report.json`).json()).toMatchObject({
      base: remote.head,
      selection: { selected: [{ path: "upper.ts" }], leftOut: [] },
      snapshot: { base: {
        value: remote.head, provenance: "inferred", how: "stack-merge-base: closest ancestor shared with the lower PR from lower",
      } },
    });
  }, subprocessTimeout);

  test("a deleted stack stops when separate heads or a criss-cross merge give incomparable bases", async () => {
    const remote = await pastPullRequest();
    const merge = (a: string, b: string) => remote.sh(["commit-tree", `${a}^{tree}`, "-p", a, "-p", b, "-m", "merge"]);
    const head = await merge(remote.head, remote.laterBase);
    const other = await merge(remote.laterBase, remote.head);
    const forge = fakeForge({ remote: remote.dir, pull: { ...remote.pull, baseRefName: "deleted" } });
    for (const heads of [[remote.head, remote.laterBase], [other]]) {
      forge.stackHeads = async () => heads;
      const engine = fakeEngine({ review: report([]) });
      const result = await Pipeline.run(
        replay({ forge, repo: "octo/app", pr: 7, head, at: "2026-11-14T00:00:00Z", runDir: await tempDir() }),
        config(), engine, recordingSink(), fakeClock(),
      );
      expect(result.status).toBe("stopped");
      expect(result.warning).toContain("--base");
      expect(engine.calls).not.toContain("review");
    }
  }, subprocessTimeout);

  test("a GitHub REST 502 becomes a failed replay record and a warning with the API status", async () => {
    const github = fakeGitHub({ status: 502 });
    const forge = githubForge({ token: "test-replay-token", fetch: github.fetch });
    const sink = recordingSink();
    const result = await Pipeline.run(
      replay({ forge, repo: "octo/app", pr: 7, runDir: await tempDir() }),
      config(),
      fakeEngine({}),
      sink,
      fakeClock(),
    );

    const warning = "review failed: GitHub GET /repos/octo/app/pulls/7 failed (502)";
    expect(result).toEqual({ exitCode: 0, status: "failed", warning, findings: 0 });
    expect(sink.delivered.map(({ outcome }) => outcome.status)).toEqual(["failed"]);
  });

  test("an unavailable head fails soft and removes the scratch git directory", async () => {
    const remote = await pastPullRequest();
    const forge = fakeForge({ remote: remote.dir, pull: remote.pull });
    const runDir = await tempDir();
    const result = await Pipeline.run(
      replay({ forge, repo: "octo/app", pr: 7, head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", runDir }),
      config(),
      fakeEngine({}),
      recordingSink(),
      fakeClock(),
    );

    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("failed");
    expect(result.warning).toContain("head aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa could not be fetched from octo/app:");
    expect(await readdir(runDir)).toEqual([]);
  }, subprocessTimeout);

  test("a replay deadline aborts an in-flight GitHub read and writes a failed record", async () => {
    const deadline = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    const forge = githubForge({
      fetch: (_url, init) => {
        init?.signal?.addEventListener("abort", () => pending.reject(new Error("GitHub read aborted")), { once: true });
        deadline.resolve();
        return pending.promise;
      },
    });

    try {
      await expectExpiredReplay(forge, deadline.promise);
    } finally {
      pending.resolve(new Response("", { status: 503 }));
    }
  });

  test("a replay deadline reports failure and cleans up during a stalled git fetch", async () => {
    const remote = await pastPullRequest();
    const deadline = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        deadline.resolve();
        return pending.promise;
      },
    });
    const forge = fakeForge({
      remote: `http://127.0.0.1:${server.port}/octo/app.git`,
      pull: remote.pull,
      env: { no_proxy: "127.0.0.1" },
    });

    try {
      await expectExpiredReplay(forge, deadline.promise);
    } finally {
      pending.resolve(new Response("", { status: 503 }));
      server.stop(true);
    }
  }, subprocessTimeout);

  test("aborting a fetch stops git and a remote helper that ignores SIGTERM", async () => {
    const remote = await pastPullRequest();
    const dir = await tempDir();
    const helper = `${dir}/git-remote-standin`;
    await writeFile(helper, `#!/bin/sh
trap '' TERM
sleep 8 &
printf '%s\\n' "$PPID" "$$" "$!" > "$0.pids.tmp"
mv "$0.pids.tmp" "$0.pids"
wait
`);
    await chmod(helper, 0o755);

    const forge = fakeForge({
      remote: "standin::repo",
      pull: remote.pull,
      env: { PATH: `${dir}:${testEnv.PATH}` },
    });
    const source = replay({ forge, repo: "octo/app", pr: 7, head: remote.head, runDir: await tempDir() });
    const controller = new AbortController();
    const resolving = source.resolve(controller.signal).catch((error: unknown) => error);
    const pidsPath = `${helper}.pids`;
    let running: string[] = [];
    try {
      for (let attempt = 0; attempt < 200 && !(await Bun.file(pidsPath).exists()); attempt++) await Bun.sleep(10);
      const pids = (await Bun.file(pidsPath).text()).trim().split("\n");
      expect(pids.length).toBe(3);
      controller.abort();
      expect(String(await resolving)).toContain("git fetch was stopped");

      for (let attempt = 0; attempt < 50; attempt++) {
        const { code, stdout, stderr } = await run(["ps", "-o", "pid=,stat=", "-p", pids.join(",")], { cwd: dir, allowFailure: true });
        expect([0, 1]).toContain(code);
        expect(stderr).toBe("");
        running = stdout.trim().split("\n").flatMap((line) => {
          const [pid, state] = line.trim().split(/\s+/);
          return pid && state && !state.startsWith("Z") ? [pid] : [];
        });
        if (running.length === 0) break;
        await Bun.sleep(10);
      }
      expect(running).toEqual([]);
    } finally {
      if (running.length > 0) await run(["kill", "-KILL", ...running], { cwd: dir, allowFailure: true });
      controller.abort();
      await resolving;
      await source.dispose();
    }
  }, subprocessTimeout);

  test("an already-aborted Git command stops before launch", async () => {
    const controller = new AbortController();
    controller.abort();
    const cwd = `${await tempDir()}/missing`;

    const result = await git(["init"], { cwd, signal: controller.signal }).catch((error: unknown) => error);

    expect(String(result)).toBe("GitError: git init was stopped");
  });

  test("replaying a merged PR's current head uses its historical cutoff, and a base that already holds the head stops the replay", async () => {
    const remote = await pastPullRequest();
    await remote.sh(["merge", "-q", "--no-ff", "-m", "merge feature", "feature"], "2026-11-15T10:00:00Z");
    const forge = () => fakeForge({ remote: remote.dir, pull: remote.pull, history: remote.history });

    const sink = recordingSink();
    const engine = fakeEngine({ review: report([]) });
    const current = await Pipeline.run(replay({ forge: forge(), repo: "octo/app", pr: 7, runDir: await tempDir() }), config(), engine, sink, fakeClock());
    expect(current.status).toBe("complete");
    const snapshot = sink.delivered[0]?.outcome.snapshot;
    expect(snapshot?.head).toEqual({ value: remote.laterHead, provenance: "exact", how: "the PR's current head" });
    expect(snapshot?.at).toEqual({
      value: "2026-11-14T10:00:00.000Z",
      provenance: "inferred",
      how: "the later of the head's commit time and the PR's creation",
    });
    expect(snapshot?.base?.value).toBe(remote.laterBase);
    expect(engine.prompts[0]).toContain("- later-feature.txt");

    const late = await Pipeline.run(
      replay({ forge: forge(), repo: "octo/app", pr: 7, head: remote.head, at: "2026-11-16T00:00:00Z", runDir: await tempDir() }),
      config(),
      fakeEngine({ review: report([]) }),
      recordingSink(),
      fakeClock(),
    );
    expect(late.status).toBe("stopped");
    expect(late.warning).toContain("the inferred base already contains the head");
  }, subprocessTimeout);

  test("an exact --base that already contains the head stops the replay with nothing to review, and no review runs", async () => {
    const remote = await pastPullRequest();
    await remote.sh(["merge", "-q", "--no-ff", "-m", "merge feature", "feature"], "2026-11-15T10:00:00Z");
    const merged = (await git(["rev-parse", "HEAD"], { cwd: remote.dir })).trim();
    const engine = fakeEngine({ review: report([]) });
    const sink = recordingSink();
    const runDir = await tempDir();

    const result = await Pipeline.run(
      replay({ forge: fakeForge({ remote: remote.dir, pull: remote.pull, history: remote.history }), repo: "octo/app", pr: 7, head: remote.head, base: merged, runDir }),
      config(),
      engine,
      sink,
      fakeClock(),
    );

    expect(result.status).toBe("stopped");
    expect(result.warning).toContain("the base already contains the head, so there is nothing to review");
    expect(engine.calls).not.toContain("review");
    expect(await readdir(runDir)).toEqual([]);
  }, subprocessTimeout);
});

async function expectExpiredReplay(forge: Forge, deadline: Promise<void>): Promise<void> {
  const runDir = await tempDir();
  const sink = recordingSink();
  const ended = Pipeline.run(
    replay({ forge, repo: "octo/app", pr: 7, runDir }),
    config(),
    fakeEngine({}),
    sink,
    { now: () => 0, sleep: () => deadline },
  );

  const cutoff = Promise.withResolvers<string>();
  const timer = setTimeout(() => cutoff.resolve("still running"), 2_000);
  try {
    expect(await Promise.race([ended, cutoff.promise])).toEqual({
      exitCode: 0,
      status: "failed",
      warning: "review failed: the review passed its 55-minute deadline",
      findings: 0,
    });
  } finally {
    clearTimeout(timer);
  }
  expect(sink.delivered.map(({ outcome }) => outcome.status)).toEqual(["failed"]);
  expect(await readdir(runDir)).toEqual([]);
}


test("PR replay uses the frozen diff for inline placement and the setup notice, with local fallback for large state", async () => {
  const repo = await makeRepo();
  const base = (await repo.git("rev-parse", "HEAD")).trim();
  await repo.write("src/app.ts", "export const a = 2;\n");
  await repo.write("AGENTS.md", "Use the project conventions.\n");
  await repo.git("add", ".");
  await repo.git("-c", "commit.gpgsign=false", "commit", "-qm", "change the default and setup");
  const head = (await repo.git("rev-parse", "HEAD")).trim();
  const forge = fakeForge({ remote: repo.dir, pull: { title: "Adjust default", body: "", createdAt: "2026-11-01T00:00:00Z",
    headRefOid: head, baseRefOid: base, baseRefName: "main" } });
  for (const large of [false, true]) {
    const out = await tempDir();
    let printed = "";
    const issue = finding(large ? { operation: "x".repeat(65_000) } : {});
    const result = await Pipeline.run(
      replay({ forge, repo: "octo/app", pr: 7, base, head, runDir: await tempDir() }), config(),
      fakeEngine({ review: report([issue], 2) }), terminalSink(out, text => { printed += text; }), fakeClock(),
    );
    expect(result.warning).toBe(null);
    expect(printed).toContain("HIGH src/app.ts:1");
    const summary = await Bun.file(`${out}/summary.md`).text();
    expect(summary).toContain("## Snapshot");
    if (large) {
      expect(summary).toContain("exceeds GitHub's comment limit");
      expect(summary.includes(issue.operation)).toBe(true);
    } else {
      expect(summary).toContain("**Review setup changed**");
      expect(summary).not.toContain("(outside the diff)");
      expect(summary).toContain("Would post inline at `src/app.ts:1`");
      expect(summary).toContain("**What this PR does.**");
    }
  }
}, subprocessTimeout);

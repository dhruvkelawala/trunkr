import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import type { Change } from "../src/change.ts";
import { githubForge } from "../src/forge.ts";
import { git } from "../src/git.ts";
import { Pipeline } from "../src/pipeline.ts";
import { replay } from "../src/replay.ts";
import { terminalSink } from "../src/terminal-sink.ts";
import { fakeForge, pastPullRequest } from "./fake-forge.ts";
import { config, fakeClock, fakeEngine, recordingSink, report, tempDir } from "./support.ts";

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
  });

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
  });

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
      fail: { pullRequestHistory: new Error(`401 for ${token}, header ${btoa(`x-access-token:${token}`)}`) },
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
  });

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
  });

  test("the base follows the branch the PR targeted at the time, and falls back to a merge base when that branch is gone", async () => {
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
  });

  test("a forge failure, a rate limit or a head GitHub can't serve fails soft and leaves no git directory behind", async () => {
    const remote = await pastPullRequest();
    const cases = [
      { fail: { getPullRequest: new Error("GitHub GET /repos/octo/app/pulls/7 failed (502)") }, head: remote.head, expect: "(502)" },
      { fail: { pullRequestHistory: new Error("GitHub GraphQL error: API rate limit exceeded") }, head: remote.head, expect: "rate limit" },
      { fail: {}, head: "a".repeat(40), expect: `head ${"a".repeat(40)} could not be fetched` },
    ];
    for (const scenario of cases) {
      const runDir = await tempDir();
      const result = await Pipeline.run(
        replay({ forge: fakeForge({ remote: remote.dir, pull: remote.pull, history: remote.history, fail: scenario.fail }), repo: "octo/app", pr: 7, head: scenario.head, runDir }),
        config(),
        fakeEngine({}),
        recordingSink(),
        fakeClock(),
      );

      expect(result.exitCode).toBe(0);
      expect(result.status).toBe("failed");
      expect(result.warning).toContain(scenario.expect);
      expect(await readdir(runDir)).toEqual([]);
    }
  });

  test("a deadline during a hung GitHub read or git fetch still ends the run with a failed record", async () => {
    const remote = await pastPullRequest();
    const deadlineSoon = { now: () => 0, sleep: () => Bun.sleep(300) };
    const hungFetch = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "protocol.ext.allow",
      GIT_CONFIG_VALUE_0: "always",
    };
    const forges = [
      fakeForge({ remote: remote.dir, pull: remote.pull, hang: true }),
      fakeForge({ remote: "ext::sleep 3", pull: remote.pull, history: remote.history, env: hungFetch }),
    ];
    for (const forge of forges) {
      const runDir = await tempDir();
      const sink = recordingSink();
      const ended = Pipeline.run(
        replay({ forge, repo: "octo/app", pr: 7, head: remote.head, runDir }),
        config({ deadlineMs: 300 }),
        fakeEngine({}),
        sink,
        deadlineSoon,
      );

      const result = await Promise.race([ended, Bun.sleep(2_000).then(() => "still running")]);

      expect(result).toEqual({ exitCode: 0, status: "failed", warning: "review failed: the review passed its 0-minute deadline", findings: 0 });
      expect(sink.delivered.length).toBe(1);
      expect(await readdir(runDir)).toEqual([]);
    }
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
  });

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
  });
});


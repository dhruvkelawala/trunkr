import { describe, expect, test } from "bun:test";
import type { PullRequest, PullRequestHistory } from "../src/forge.ts";
import { Pipeline } from "../src/pipeline.ts";
import { replay } from "../src/replay.ts";
import { terminalSink } from "../src/terminal-sink.ts";
import { fakeForge } from "./fake-forge.ts";
import { config, fakeClock, fakeEngine, recordingSink, report, run, tempDir, testEnv } from "./support.ts";

/**
 * A stand-in for github.com: `main` and a PR branch `feature`, each of which moves on after
 * the review time 2026-11-12. It serves any commit by SHA, as GitHub does.
 */
async function pastPullRequest() {
  const dir = `${await tempDir()}/remote`;
  const at = (date: string) => ({ ...testEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  const sh = async (args: string[], date = "2026-11-10T10:00:00Z") => (await run(["git", ...args], { cwd: dir, env: at(date) })).stdout.trim();
  const commit = async (file: string, date: string) => {
    await Bun.write(`${dir}/${file}`, `${file}\n`);
    await sh(["add", file], date);
    await sh(["commit", "-q", "-m", file], date);
    return sh(["rev-parse", "HEAD"], date);
  };
  await run(["git", "init", "-q", "--initial-branch=main", dir], { cwd: "/", env: testEnv });
  await sh(["config", "uploadpack.allowAnySHA1InWant", "true"]);
  const base = await commit("base.txt", "2026-11-10T10:00:00Z");
  await sh(["checkout", "-q", "-b", "feature"]);
  const head = await commit("feature.txt", "2026-11-11T10:00:00Z");
  const laterHead = await commit("later-feature.txt", "2026-11-14T10:00:00Z");
  await sh(["checkout", "-q", "main"]);
  const laterBase = await commit("later-base.txt", "2026-11-13T10:00:00Z");
  const pull: PullRequest = {
    title: "Current title",
    body: "current body",
    createdAt: "2026-11-11T09:00:00Z",
    baseRefName: "main",
    baseRefOid: laterBase,
    headRefOid: laterHead,
  };
  const history: PullRequestHistory = {
    edits: [
      { at: "2026-11-13T10:00:00Z", text: "current body", deleted: false },
      { at: "2026-11-11T09:00:00Z", text: "as opened", deleted: false },
    ],
    renames: [{ at: "2026-11-13T10:00:00Z", before: "First title", after: "Current title" }],
    baseChanges: [],
  };
  return { dir, sh, commit, base, head, laterBase, laterHead, pull, history };
}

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
});

import { mkdir, rm } from "node:fs/promises";
import { StopReview, type Change, type ChangeSource, type Sourced } from "./change.ts";
import { changedPaths, git } from "./git.ts";
import { replayInputError } from "./replay.ts";

type Range = { repo: string; source: string; head: string; base: string; at?: string; runDir: string };

/** Review an exact range using a private store filled from a local repository. */
export function replayRange({ repo, source, head, base, at, runDir }: Range): ChangeSource {
  const store = `${runDir}/git`;
  let building: Promise<Change> | undefined;

  async function build(signal?: AbortSignal): Promise<Change> {
    const error = replayInputError({ head, base, at });
    if (error || !source.startsWith("/")) throw new Error(error ?? "the local replay source must be an absolute path");
    await mkdir(runDir, { recursive: true });
    const options = { cwd: runDir, ...(signal ? { signal } : {}) };
    await git(["init", "-q", "--bare", "--initial-branch=trunkr", store], options);
    const env = { GIT_DIR: store, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" };
    await git([
      "fetch", "-q", "--no-tags", "--no-auto-maintenance", "--no-write-fetch-head",
      "--upload-pack=git -c uploadpack.allowAnySHA1InWant=true upload-pack", source,
      `+${head}:refs/trunkr/head`, `+${base}:refs/trunkr/base`,
    ], { ...options, env });
    const mergeBase = (await git(["merge-base", base, head], { ...options, env })).trim();
    if (mergeBase === head) throw new StopReview("the base already contains the head, so there is nothing to review");
    const unavailable = { value: null, provenance: "unavailable", how: "no pull request was supplied" } as const;
    const checkedAt: Sourced<string> = at
      ? { value: new Date(at).toISOString(), provenance: "exact", how: "--at" }
      : { value: (await git(["show", "-s", "--format=%cI", head], { ...options, env })).trim(), provenance: "inferred", how: "the head's commit time" };
    const replayGit = { GIT_DIR: store, GIT_ATTR_SOURCE: base };
    return {
      repo, checkout: null, head, base, mergeBase, policyCommit: base, git: replayGit,
      paths: await changedPaths(mergeBase, head, { ...options, env: replayGit }),
      text: { body: "", origin: "unavailable" },
      snapshot: {
        repo: { value: repo, provenance: "exact", how: "named by the caller" },
        pr: unavailable, title: unavailable, body: unavailable,
        head: { value: head, provenance: "exact", how: "--head" },
        base: { value: base, provenance: "exact", how: "--base" },
        at: checkedAt,
      },
    };
  }

  return {
    resolve(signal) {
      building = build(signal);
      return building;
    },
    async dispose() {
      await building?.catch(() => {});
      await rm(store, { recursive: true, force: true });
    },
  };
}

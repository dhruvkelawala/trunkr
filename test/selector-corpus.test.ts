import { describe, expect, test } from "bun:test";
import { prSnapshots, pushSnapshots } from "../src/selector-corpus.ts";

const sha = (digit: string) => digit.repeat(40);
const zero = sha("0");

describe("the selector gate corpus", () => {
  test("takes the newest PRs by number, with GitHub's base and head", () => {
    const pulls = [3, 1, 4, 2].map((number) => ({ number, head: { sha: sha(String(number)) }, base: { sha: sha("a") } }));

    expect(prSnapshots("owner/app", pulls, 2)).toEqual([
      { id: "app-pr-4", repo: "owner/app", kind: "pr", pr: 4, base: sha("a"), head: sha("4") },
      { id: "app-pr-3", repo: "owner/app", kind: "pr", pr: 3, base: sha("a"), head: sha("3") },
    ]);
  });

  test("takes push ranges to main, newest first, and leaves out other branches and branch creations", () => {
    const push = (ref: string, before: string, after: string, timestamp: string, activity_type = "push") => ({ ref, before, after, timestamp, activity_type });
    const activity = [
      push("refs/heads/main", sha("1"), sha("2"), "2026-11-01T00:00:00Z"),
      push("refs/heads/feature", sha("2"), sha("3"), "2026-11-02T00:00:00Z"),
      push("refs/heads/main", zero, sha("1"), "2026-10-01T00:00:00Z", "branch_creation"),
      push("refs/heads/main", zero, sha("1"), "2026-10-01T00:00:00Z"),
      push("refs/heads/main", sha("2"), sha("4"), "2026-11-03T00:00:00Z", "force_push"),
    ];

    expect(pushSnapshots("owner/app", activity).map(({ base, head }) => [base, head])).toEqual([
      [sha("2"), sha("4")],
      [sha("1"), sha("2")],
    ]);
  });
});

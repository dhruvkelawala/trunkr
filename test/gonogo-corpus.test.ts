import { describe, expect, test } from "bun:test";
import { codexComment, completedReviews, corpusSnapshots, mainTipAt, manifestSchema, parseManifest, type Push } from "../src/gonogo-corpus.ts";

const sha = (digit: string) => digit.repeat(40);
const push = (at: string, before: string, head: string): Push => ({ at, before: sha(before), head: sha(head) });
const end = "2026-12-02T00:00:00Z";

describe("main's tip at a review time, from saved pushes", () => {
  const pushes = [push("2026-11-01T00:00:00Z", "0", "1"), push("2026-11-03T00:00:00Z", "1", "2"), push("2026-11-05T00:00:00Z", "9", "3")];

  test("is the last push's head when the next push starts from it", () => {
    expect(mainTipAt(pushes, "2026-11-02T00:00:00Z", end)).toEqual({ sha: sha("1") });
  });

  test("is unknown when an unsaved push sits between the last push and the next", () => {
    expect(mainTipAt(pushes, "2026-11-04T00:00:00Z", end)).toEqual({ reason: "push-chain-gap" });
  });

  test("is the last push's head when no later push was saved and the record covers the time", () => {
    expect(mainTipAt(pushes, "2026-11-06T00:00:00Z", end)).toEqual({ sha: sha("3") });
    expect(mainTipAt(pushes, "2026-12-03T00:00:00Z", end)).toEqual({ reason: "after-record" });
  });

  test("is unknown before the first saved push", () => {
    expect(mainTipAt(pushes, "2026-10-01T00:00:00Z", end)).toEqual({ reason: "no-push-before" });
  });

  test("ignores the order the pushes were saved in", () => {
    expect(mainTipAt([...pushes].reverse(), "2026-11-02T00:00:00Z", end)).toEqual({ sha: sha("1") });
  });
});

const state = (commit: string, status: string, findings: boolean | null) =>
  `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({
    code_review: { commit_sha: commit, has_any_findings: findings, has_unresolved_findings: findings, status },
    security_review: { commit_sha: null, has_any_findings: null, has_unresolved_findings: null, status: null },
  })} -->\nbody`;

describe("completed Codex reviews from the summary comment's edit history", () => {
  test("keeps each commit's completed state with the time it was written, and skips running ones", () => {
    const versions = [
      { at: "2026-11-01T00:02:00Z", body: state(sha("a"), "completed", false) },
      { at: "2026-11-01T00:01:00Z", body: state(sha("a"), "running", null) },
      { at: "2026-11-01T00:05:00Z", body: state(sha("b"), "completed", true) },
      { at: "2026-11-01T00:06:00Z", body: "no state here" },
    ];
    expect(completedReviews(versions)).toEqual([
      { commit: sha("a"), at: "2026-11-01T00:02:00Z", hasAnyFindings: false },
      { commit: sha("b"), at: "2026-11-01T00:05:00Z", hasAnyFindings: true },
    ]);
  });

  test("takes the first completed state of a commit written more than once", () => {
    const versions = [
      { at: "2026-11-01T00:09:00Z", body: state(sha("a"), "completed", false) },
      { at: "2026-11-01T00:02:00Z", body: state(sha("a"), "completed", false) },
    ];
    expect(completedReviews(versions).map(({ at }) => at)).toEqual(["2026-11-01T00:02:00Z"]);
  });
});

describe("a Codex inline comment", () => {
  test("loses its badge and its feedback footer", () => {
    const body =
      "**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Guard the empty list**\n\nThe loop reads `items[0]` before checking the length.\n\nUseful? React with 👍 / 👎.\n\n<!-- codex-review-comment:v1 -->";
    expect(codexComment(body)).toEqual({ title: "Guard the empty list", text: "The loop reads `items[0]` before checking the length." });
  });
});

describe("the corpus snapshots of one PR", () => {
  const pushes = [push("2026-11-01T00:00:00Z", "0", "1"), push("2026-11-10T00:00:00Z", "1", "2")];
  const comment = (path: string, line: number | null) => ({ path, line, startLine: null, body: "**Title**\n\nText." });
  const text = { title: "T", body: "B", provenance: "exact" as const, how: "never edited" };

  test("lists posted reviews and clean completed reviews, deciding only with an exact base and text", () => {
    const snapshots = corpusSnapshots({
      repo: "owner/app",
      pr: 7,
      reviews: [{ id: 11, commit: sha("c"), at: "2026-11-02T00:00:00Z", comments: [comment("src/a.ts", 4)] }],
      completed: [
        { commit: sha("c"), at: "2026-11-02T00:00:01Z", hasAnyFindings: true },
        { commit: sha("d"), at: "2026-11-03T00:00:00Z", hasAnyFindings: false },
      ],
      pushes,
      recordEnd: end,
      textAt: () => text,
    });
    expect(snapshots).toEqual([
      {
        id: "app-7-cccccccccccc",
        repo: "owner/app",
        pr: 7,
        head: sha("c"),
        at: "2026-11-02T00:00:00Z",
        cohort: "deciding",
        inferredBecause: [],
        base: { sha: sha("1"), provenance: "exact", how: "main's tip from an unbroken chain of saved pushes" },
        text,
        codex: { reviewIds: [11], posted: true, hasAnyFindings: true, findings: [{ id: "app-7-cccccccccccc-c0", path: "src/a.ts", startLine: 4, endLine: 4, title: "Title", text: "Text." }] },
      },
      {
        id: "app-7-dddddddddddd",
        repo: "owner/app",
        pr: 7,
        head: sha("d"),
        at: "2026-11-03T00:00:00Z",
        cohort: "deciding",
        inferredBecause: [],
        base: { sha: sha("1"), provenance: "exact", how: "main's tip from an unbroken chain of saved pushes" },
        text,
        codex: { reviewIds: [], posted: false, hasAnyFindings: false, findings: [] },
      },
    ]);
  });

  test("makes reviews posted on the same commit one snapshot with all their findings, at the first review's time", () => {
    const snapshots = corpusSnapshots({
      repo: "owner/app",
      pr: 7,
      reviews: [
        { id: 12, commit: sha("c"), at: "2026-11-02T05:00:00Z", comments: [comment("src/b.ts", 9)] },
        { id: 11, commit: sha("c"), at: "2026-11-02T00:00:00Z", comments: [comment("src/a.ts", 4)] },
      ],
      completed: [{ commit: sha("c"), at: "2026-11-02T00:00:01Z", hasAnyFindings: true }],
      pushes,
      recordEnd: end,
      textAt: () => text,
    });
    expect(snapshots.length).toBe(1);
    expect(snapshots[0]?.at).toBe("2026-11-02T00:00:00Z");
    expect(snapshots[0]?.codex?.reviewIds).toEqual([11, 12]);
    expect(snapshots[0]?.codex?.findings.map(({ id, path }) => [id, path])).toEqual([
      ["app-7-cccccccccccc-c0", "src/a.ts"],
      ["app-7-cccccccccccc-c1", "src/b.ts"],
    ]);
  });

  test("marks a snapshot inferred, with every reason, when the base or the text isn't exact", () => {
    const [snapshot] = corpusSnapshots({
      repo: "owner/app",
      pr: 7,
      reviews: [{ id: 11, commit: sha("c"), at: "2026-10-02T00:00:00Z", comments: [] }],
      completed: [],
      pushes,
      recordEnd: end,
      textAt: () => ({ title: null, body: null, provenance: "unavailable", how: "deleted edits" }),
    });
    expect(snapshot?.cohort).toBe("inferred");
    expect(snapshot?.inferredBecause).toEqual(["no-push-before", "text-unavailable"]);
    expect(snapshot?.base).toEqual({ sha: null, provenance: "inferred", how: "replay's branch-at-time rule" });
  });
});

describe("the manifest", () => {
  const manifest = {
    version: 1,
    frozenAt: end,
    prompts: { "review.md": "a".repeat(64), "verify.md": "b".repeat(64) },
    settings: { model: "m", effort: "xhigh", verifyEffort: "medium", url: "http://127.0.0.1:8317/v1" },
    sources: ["s"],
    snapshots: [],
  };

  test("parses when it has the schema's shape", () => {
    expect(parseManifest(JSON.stringify(manifest)).version).toBe(1);
  });

  test("is refused when a field is missing or of the wrong type", () => {
    const { prompts: _prompts, ...noPrompts } = manifest;
    expect(() => parseManifest(JSON.stringify(noPrompts))).toThrow("prompts");
    expect(() => parseManifest(JSON.stringify({ ...manifest, snapshots: [{ id: 1 }] }))).toThrow("snapshots[0]");
  });

  test("has the schema the repo commits", async () => {
    const committed = JSON.parse(await Bun.file(`${import.meta.dir}/../docs/gonogo-manifest.schema.json`).text()) as unknown;
    expect(committed).toEqual(manifestSchema);
  });
});

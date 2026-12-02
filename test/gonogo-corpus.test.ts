import { describe, expect, test } from "bun:test";
import { codexComment, completedReviews, corpusSnapshots, mainTipAt, manifestSchema, notReviewedSnapshot, nothingPostedTable, parseManifest, sampleInferred, toReplay, type GateSnapshot, type Push } from "../src/gonogo-corpus.ts";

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

describe("the inferred sample", () => {
  const inferred = (repo: string, index: number) =>
    notReviewedSnapshot(repo, index, sha(String(index % 10)).replace(/^./, (index % 16).toString(16)), "2026-11-01T00:00:00Z", { title: "t", body: "b", provenance: "exact", how: "x" });
  const cohort = [
    ...Array.from({ length: 30 }, (_, index) => ({ ...inferred("owner/a", index), id: `a-${index}`, cohort: "inferred" as const })),
    ...Array.from({ length: 10 }, (_, index) => ({ ...inferred("owner/b", index), id: `b-${index}`, cohort: "inferred" as const })),
    { ...inferred("owner/b", 99), id: "b-deciding", cohort: "deciding" as const },
  ];

  test("splits across repositories in proportion to the inferred cohort", () => {
    const ids = sampleInferred(cohort, 8, 42);
    expect(ids.filter((id) => id.startsWith("a-")).length).toBe(6);
    expect(ids.filter((id) => id.startsWith("b-")).length).toBe(2);
    expect(ids.includes("b-deciding")).toBe(false);
  });

  test("is the same for the same seed, whatever order the snapshots come in", () => {
    expect(sampleInferred([...cohort].reverse(), 8, 42)).toEqual(sampleInferred(cohort, 8, 42));
    expect(sampleInferred(cohort, 8, 43)).not.toEqual(sampleInferred(cohort, 8, 42));
  });

  test("takes the whole cohort when it is smaller than the sample", () => {
    expect(sampleInferred(cohort, 100, 1).length).toBe(40);
  });
});

describe("the snapshots to replay", () => {
  const at = "2026-11-01T00:00:00Z";
  const text = { title: "t", body: "b", provenance: "exact" as const, how: "x" };
  const make = (id: string, cohort: "deciding" | "inferred" | "not-reviewed") => ({ ...notReviewedSnapshot("owner/a", 1, sha("1"), at, text), id, cohort });
  const base = {
    version: 1 as const,
    frozenAt: at,
    prompts: {},
    settings: { model: "m", effort: "xhigh", verifyEffort: "medium", url: "u" },
    sources: [],
    snapshots: [make("d", "deciding"), make("i1", "inferred"), make("i2", "inferred"), make("n", "not-reviewed")],
  };

  test("take only the frozen sample from the inferred cohort", () => {
    const manifest = { ...base, inferredSample: { seed: 1, size: 1, ids: ["i2"] } };
    expect(toReplay(manifest, ["deciding", "inferred"]).map(({ id }) => id)).toEqual(["d", "i2"]);
  });

  test("refuse the inferred cohort before a sample is frozen", () => {
    expect(() => toReplay(base, ["inferred"])).toThrow("sample");
    expect(toReplay(base, ["not-reviewed"]).map(({ id }) => id)).toEqual(["n"]);
  });
});

describe("the sample's split", () => {
  test("gives the leftover places to the largest remainders", () => {
    const at = "2026-11-01T00:00:00Z";
    const text = { title: "t", body: "b", provenance: "exact" as const, how: "x" };
    const make = (repo: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({ ...notReviewedSnapshot(repo, index, sha("1"), at, text), id: `${repo}-${index}`, cohort: "inferred" as const }));
    const ids = sampleInferred([...make("o/a", 7), ...make("o/b", 5), ...make("o/c", 3)], 4, 9);
    // Quotas 1.87, 1.33, 0.8: floors 1, 1, 0, and the two places left go to a and c.
    expect(["o/a", "o/b", "o/c"].map((repo) => ids.filter((id) => id.startsWith(`${repo}-`)).length)).toEqual([2, 1, 1]);
  });
});

describe("completed reviews that posted nothing, by the summary's flag", () => {
  test("are counted by the flag and by whether Codex posted findings earlier on the PR", () => {
    const at = (day: number) => `2026-11-0${day}T00:00:00Z`;
    const text = { title: "t", body: "b", provenance: "exact" as const, how: "x" };
    const snap = (id: string, day: number, codex: GateSnapshot["codex"]) => ({ ...notReviewedSnapshot("o/a", 1, sha("1"), at(day), text), id, cohort: "deciding" as const, codex });
    const finding = { id: "f", path: "a", startLine: 1, endLine: 1, title: "t", text: "x" };
    const table = nothingPostedTable([
      snap("p", 1, { reviewIds: [1], posted: true, hasAnyFindings: true, findings: [finding] }),
      snap("q", 2, { reviewIds: [], posted: false, hasAnyFindings: true, findings: [] }),
      snap("r", 0, { reviewIds: [], posted: false, hasAnyFindings: false, findings: [] }),
      snap("s", 3, { reviewIds: [], posted: false, hasAnyFindings: null, findings: [] }),
    ]);
    expect(table).toEqual({
      "hasAnyFindings=true earlierPostedFindings=true": 1,
      "hasAnyFindings=false earlierPostedFindings=false": 1,
      "hasAnyFindings=null earlierPostedFindings=true": 1,
    });
  });
});

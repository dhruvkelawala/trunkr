// The go/no-go gate's corpus: every snapshot Codex code review reviewed, with the base and PR text
// as they were then and where each came from. See "Go/no-go gate (M1)" in docs/spec.md. The
// manifest holds private PR text and findings, so it lives outside this repo; the repo commits only
// its schema (docs/gonogo-manifest.schema.json).

/** A saved push to `main`. */
export type Push = { at: string; before: string; head: string };

export type InferredReason = "no-push-before" | "push-chain-gap" | "after-record" | "text-unavailable";

const time = (iso: string) => Date.parse(iso);

/**
 * `main`'s tip at `at`, when saved pushes prove it: the last push at or before `at`, and either the
 * next saved push starts from that push's head, or none was saved and the record runs past `at`.
 */
export function mainTipAt(pushes: Push[], at: string, recordEnd: string): { sha: string } | { reason: InferredReason } {
  if (time(at) > time(recordEnd)) return { reason: "after-record" };
  const sorted = [...pushes].sort((a, b) => time(a.at) - time(b.at));
  const last = sorted.filter((entry) => time(entry.at) <= time(at)).at(-1);
  if (!last) return { reason: "no-push-before" };
  const next = sorted.find((entry) => time(entry.at) > time(at));
  if (next && next.before !== last.head) return { reason: "push-chain-gap" };
  return { sha: last.head };
}

export type CompletedReview = { commit: string; at: string; hasAnyFindings: boolean | null };

const stateLine = /<!-- codex-review-state:v1 (\{.*?\}) -->/;

/**
 * The completed code reviews recorded in versions of the `codex-pull-request-review-summary`
 * comment, one per commit at the time its first completed state was written.
 */
export function completedReviews(versions: { at: string; body: string }[]): CompletedReview[] {
  const byCommit = new Map<string, CompletedReview>();
  for (const version of [...versions].sort((a, b) => time(a.at) - time(b.at))) {
    const match = stateLine.exec(version.body);
    if (!match) continue;
    let review: { commit_sha?: unknown; status?: unknown; has_any_findings?: unknown } | undefined;
    try {
      review = (JSON.parse(match[1] as string) as { code_review?: typeof review }).code_review;
    } catch {
      continue;
    }
    if (review?.status !== "completed" || typeof review.commit_sha !== "string" || byCommit.has(review.commit_sha)) continue;
    byCommit.set(review.commit_sha, {
      commit: review.commit_sha,
      at: version.at,
      hasAnyFindings: typeof review.has_any_findings === "boolean" ? review.has_any_findings : null,
    });
  }
  return [...byCommit.values()];
}

/** A Codex inline comment's title and text, without its priority badge or feedback footer. */
export function codexComment(body: string): { title: string; text: string } {
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").trim().split("\n");
  const first = (lines[0] ?? "").replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/<\/?sub>/g, "");
  const title = first.replace(/\*\*/g, "").trim();
  const text = lines
    .slice(1)
    .join("\n")
    .replace(/\n*Useful\? React with[^\n]*/g, "")
    .trim();
  return { title, text };
}

export type Sourced = { title: string | null; body: string | null; provenance: "exact" | "unavailable"; how: string };

export type CodexFinding = { id: string; path: string; startLine: number | null; endLine: number | null; title: string; text: string };

export type Cohort = "deciding" | "inferred" | "not-reviewed";

export type GateSnapshot = {
  id: string;
  repo: string;
  pr: number;
  head: string;
  at: string;
  cohort: Cohort;
  inferredBecause: InferredReason[];
  base: { sha: string | null; provenance: "exact" | "inferred"; how: string };
  text: Sourced;
  /**
   * Null for a PR Codex didn't review. `posted`: Codex posted a review on this commit.
   * `hasAnyFindings` is the summary comment's flag for a review that posted nothing (null: not recorded).
   */
  codex: { reviewIds: number[]; posted: boolean; hasAnyFindings: boolean | null; findings: CodexFinding[] } | null;
};

export type CodexReview = {
  id: number;
  commit: string;
  at: string;
  comments: { path: string; line: number | null; startLine: number | null; body: string }[];
};

const shortName = (repo: string) => repo.split("/")[1] ?? repo;
export const snapshotId = (repo: string, pr: number, head: string) => `${shortName(repo)}-${pr}-${head.slice(0, 12)}`;

const inferredBase = { sha: null, provenance: "inferred" as const, how: "replay's branch-at-time rule" };

/**
 * One snapshot per commit Codex reviewed on a PR, with its cohort. Reviews posted on the same commit
 * are one snapshot holding all their findings, at the first review's time. A completed review with
 * nothing posted on its commit is a snapshot with no findings.
 */
export function corpusSnapshots(input: {
  repo: string;
  pr: number;
  reviews: CodexReview[];
  completed: CompletedReview[];
  pushes: Push[];
  recordEnd: string;
  textAt: (at: string) => Sourced;
}): GateSnapshot[] {
  const byCommit = new Map<string, { commit: string; at: string; reviewIds: number[]; comments: CodexReview["comments"]; hasAnyFindings: boolean | null }>();
  for (const review of [...input.reviews].sort((a, b) => time(a.at) - time(b.at))) {
    const entry = byCommit.get(review.commit);
    if (entry) {
      entry.reviewIds.push(review.id);
      entry.comments.push(...review.comments);
    } else {
      byCommit.set(review.commit, { commit: review.commit, at: review.at, reviewIds: [review.id], comments: [...review.comments], hasAnyFindings: true });
    }
  }
  for (const { commit, at, hasAnyFindings } of input.completed) {
    if (!byCommit.has(commit)) byCommit.set(commit, { commit, at, reviewIds: [], comments: [], hasAnyFindings });
  }
  return [...byCommit.values()]
    .sort((a, b) => time(a.at) - time(b.at))
    .map((review) => {
      const id = snapshotId(input.repo, input.pr, review.commit);
      const tip = mainTipAt(input.pushes, review.at, input.recordEnd);
      const text = input.textAt(review.at);
      const inferredBecause: InferredReason[] = [
        ...("reason" in tip ? [tip.reason] : []),
        ...(text.provenance === "exact" ? [] : ["text-unavailable" as const]),
      ];
      return {
        id,
        repo: input.repo,
        pr: input.pr,
        head: review.commit,
        at: review.at,
        cohort: inferredBecause.length ? "inferred" : "deciding",
        inferredBecause,
        base: "sha" in tip ? { sha: tip.sha, provenance: "exact", how: "main's tip from an unbroken chain of saved pushes" } : inferredBase,
        text,
        codex: {
          reviewIds: review.reviewIds,
          posted: review.reviewIds.length > 0,
          hasAnyFindings: review.hasAnyFindings,
          findings: review.comments.map((comment, index) => ({
            id: `${id}-c${index}`,
            path: comment.path,
            startLine: comment.startLine ?? comment.line,
            endLine: comment.line,
            ...codexComment(comment.body),
          })),
        },
      } satisfies GateSnapshot;
    });
}

/** A snapshot of a PR Codex didn't review, replayed outside the pass rule. */
export function notReviewedSnapshot(repo: string, pr: number, head: string, at: string, text: Sourced): GateSnapshot {
  return { id: snapshotId(repo, pr, head), repo, pr, head, at, cohort: "not-reviewed", inferredBecause: [], base: inferredBase, text, codex: null };
}

/**
 * Completed reviews that posted nothing, counted by the summary's has_any_findings flag and by
 * whether Codex had posted findings earlier on the same PR. This is the evidence that a true flag
 * points back to findings already posted, not to new ones held back.
 */
export function nothingPostedTable(snapshots: GateSnapshot[]): Record<string, number> {
  const table: Record<string, number> = {};
  for (const snapshot of snapshots) {
    if (!snapshot.codex || snapshot.codex.posted) continue;
    const earlier = snapshots.some(
      (other) => other.repo === snapshot.repo && other.pr === snapshot.pr && (other.codex?.findings.length ?? 0) > 0 && time(other.at) < time(snapshot.at),
    );
    const row = `hasAnyFindings=${String(snapshot.codex.hasAnyFindings)} earlierPostedFindings=${earlier}`;
    table[row] = (table[row] ?? 0) + 1;
  }
  return table;
}

/** A small seeded generator (mulberry32), so a sample can be drawn again from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A seeded random sample of `size` inferred snapshots, split across repositories in proportion to
 * the inferred cohort (largest remainder). Returns their ids, sorted.
 */
export function sampleInferred(snapshots: GateSnapshot[], size: number, seed: number): string[] {
  const byRepo = new Map<string, string[]>();
  for (const snapshot of snapshots) if (snapshot.cohort === "inferred") byRepo.set(snapshot.repo, [...(byRepo.get(snapshot.repo) ?? []), snapshot.id]);
  const total = [...byRepo.values()].reduce((sum, ids) => sum + ids.length, 0);
  const want = Math.min(size, total);
  const repos = [...byRepo.keys()].sort();
  const exact = repos.map((repo) => (want * (byRepo.get(repo) as string[]).length) / total);
  const quota = exact.map(Math.floor);
  const byRemainder = repos.map((_, index) => index).sort((a, b) => (exact[b] as number) - (quota[b] as number) - ((exact[a] as number) - (quota[a] as number)) || a - b);
  for (const index of byRemainder.slice(0, want - quota.reduce((sum, count) => sum + count, 0))) quota[index] = (quota[index] as number) + 1;
  const random = seeded(seed);
  return repos
    .flatMap((repo, index) => {
      const ids = [...(byRepo.get(repo) as string[])].sort();
      for (let at = ids.length - 1; at > 0; at -= 1) {
        const other = Math.floor(random() * (at + 1));
        [ids[at], ids[other]] = [ids[other] as string, ids[at] as string];
      }
      return ids.slice(0, quota[index]);
    })
    .sort();
}

export type Manifest = {
  version: 1;
  frozenAt: string;
  /** sha256 of each production prompt in prompts/, frozen with the corpus. */
  prompts: Record<string, string>;
  settings: { model: string; effort: string; verifyEffort: string; url: string };
  sources: string[];
  snapshots: GateSnapshot[];
  /** The seeded sample of the inferred cohort that is replayed, frozen before scoring. */
  inferredSample?: { seed: number; size: number; ids: string[] };
};

/** The snapshots of `cohorts` to replay: every one, except the inferred cohort, of which only the frozen sample. */
export function toReplay(manifest: Manifest, cohorts: Cohort[]): GateSnapshot[] {
  if (cohorts.includes("inferred") && !manifest.inferredSample) throw new Error("freeze an inferred sample before replaying the inferred cohort");
  const sampled = new Set(manifest.inferredSample?.ids ?? []);
  return manifest.snapshots.filter(({ id, cohort }) => cohorts.includes(cohort) && (cohort !== "inferred" || sampled.has(id)));
}

type JsonSchema = {
  type?: string | readonly string[];
  enum?: readonly unknown[];
  const?: unknown;
  items?: JsonSchema;
  required?: readonly string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: JsonSchema;
  pattern?: string;
};

const sha256Hex = { type: "string", pattern: "^[0-9a-f]{64}$" };
const commit = { type: "string", pattern: "^[0-9a-f]{40}$" };
const nullableLine = { type: ["integer", "null"] };

/** The manifest's JSON Schema. docs/gonogo-manifest.schema.json is this, written out. */
export const manifestSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "trunkr go/no-go gate manifest",
  type: "object",
  required: ["version", "frozenAt", "prompts", "settings", "sources", "snapshots"],
  properties: {
    version: { const: 1 },
    frozenAt: { type: "string" },
    prompts: { type: "object", additionalProperties: sha256Hex },
    settings: {
      type: "object",
      required: ["model", "effort", "verifyEffort", "url"],
      properties: { model: { type: "string" }, effort: { type: "string" }, verifyEffort: { type: "string" }, url: { type: "string" } },
    },
    sources: { type: "array", items: { type: "string" } },
    inferredSample: {
      type: "object",
      required: ["seed", "size", "ids"],
      properties: { seed: { type: "integer" }, size: { type: "integer" }, ids: { type: "array", items: { type: "string" } } },
    },
    snapshots: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "repo", "pr", "head", "at", "cohort", "inferredBecause", "base", "text", "codex"],
        properties: {
          id: { type: "string" },
          repo: { type: "string" },
          pr: { type: "integer" },
          head: commit,
          at: { type: "string" },
          cohort: { enum: ["deciding", "inferred", "not-reviewed"] },
          inferredBecause: { type: "array", items: { enum: ["no-push-before", "push-chain-gap", "after-record", "text-unavailable"] } },
          base: {
            type: "object",
            required: ["sha", "provenance", "how"],
            properties: { sha: { type: ["string", "null"] }, provenance: { enum: ["exact", "inferred"] }, how: { type: "string" } },
          },
          text: {
            type: "object",
            required: ["title", "body", "provenance", "how"],
            properties: {
              title: { type: ["string", "null"] },
              body: { type: ["string", "null"] },
              provenance: { enum: ["exact", "unavailable"] },
              how: { type: "string" },
            },
          },
          codex: {
            type: ["object", "null"],
            required: ["reviewIds", "posted", "hasAnyFindings", "findings"],
            properties: {
              reviewIds: { type: "array", items: { type: "integer" } },
              posted: { type: "boolean" },
              hasAnyFindings: { type: ["boolean", "null"] },
              findings: {
                type: "array",
                items: {
                  type: "object",
                  required: ["id", "path", "startLine", "endLine", "title", "text"],
                  properties: {
                    id: { type: "string" },
                    path: { type: "string" },
                    startLine: nullableLine,
                    endLine: nullableLine,
                    title: { type: "string" },
                    text: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
} as const;

const typeOf = (value: unknown) => (value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value);

/** Checks `value` against the subset of JSON Schema the manifest uses, naming the first bad field. */
function validate(value: unknown, schema: JsonSchema, at: string): void {
  const fail = (what: string): never => {
    throw new Error(`manifest ${at} ${what}`);
  };
  if ("const" in schema && value !== schema.const) fail(`is not ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) fail(`is not one of ${schema.enum.join(", ")}`);
  if (schema.type) {
    const types: readonly string[] = typeof schema.type === "string" ? [schema.type] : schema.type;
    if (!types.includes(typeOf(value))) fail(`is not ${types.join(" or ")}`);
  }
  if (typeof value === "string" && schema.pattern && !new RegExp(schema.pattern).test(value)) fail("has the wrong format");
  if (Array.isArray(value) && schema.items) value.forEach((item, index) => validate(item, schema.items as JsonSchema, `${at}[${index}]`));
  if (typeOf(value) === "object") {
    const record = value as Record<string, unknown>;
    for (const name of schema.required ?? []) if (!(name in record)) fail(`has no ${name}`);
    for (const [name, field] of Object.entries(record)) {
      const fieldSchema = schema.properties?.[name] ?? schema.additionalProperties;
      if (fieldSchema) validate(field, fieldSchema, `${at}.${name}`);
    }
  }
}

/** The manifest in `text`, refused unless it has the schema's shape. */
export function parseManifest(text: string): Manifest {
  const value = JSON.parse(text) as unknown;
  validate(value, manifestSchema as JsonSchema, "");
  return value as Manifest;
}

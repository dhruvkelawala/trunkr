import { createHash } from "node:crypto";
import type { ReviewFallback, Verification } from "./engine.ts";
import { isStateFinding, type StateFinding, type StateRecord } from "./findings.ts";
import { markers } from "./markers.ts";
import { isGitHubSha as sha } from "./pull-request.ts";
import type { PushCheck, PushIssue } from "./push-forge.ts";
import { withTier } from "./report.ts";

export type Plan = { end: string; policy: string };
export type Gap = { base: string; head: string; policyFiles: string[]; commits: string[] };
export type PushFinding = StateFinding & { introduced: string | null; range?: { base: string; head: string } };
export type PushState = {
  findings: PushFinding[];
  gaps: Gap[];
  findings_lost?: { at: string; on: string };
};
export type Parts = { generation: number; ids: number[]; count: number; digest: string };
export type StatePart = { kind: "part"; head: string; generation: number; number: number; count: number; data: string };

export type Checkpoint = Partial<Verification> & {
  kind: "checkpoint";
  verify_ran?: boolean;
  review_fallback?: ReviewFallback;
  outcome: "baseline" | "complete" | "skipped";
  enrollment: string;
  base: string;
  head: string;
  policy: string;
  plan: Plan | null;
  state: PushState | Parts;
};

export type Attempt = {
  kind: "attempt";
  base: string;
  head: string;
  runId: string;
  chunk: "first-chunk" | "later-chunk";
  outcome: "in_progress" | "failed:deadline" | "failed:invalid-output" | "failed:infra" | "deferred" | "superseded" | "succeeded";
};

/** Classify before persisting. Only a run that proved strict schema support can blame invalid output on a chunk. */
export function attemptOutcome(cause: "deadline" | "invalid-output" | "infra", strictPreflightPassed: boolean): Attempt["outcome"] {
  return strictPreflightPassed ? `failed:${cause}` : "failed:infra";
}

export function externalId(record: Checkpoint | Attempt): string {
  return record.kind === "checkpoint"
    ? `trunkr:v1:checkpoint:${record.head}:${record.outcome}`
    : `trunkr:v1:attempt:${record.base}..${record.head}:${record.runId}:${record.chunk}`;
}

export function pushMarker(record: Checkpoint | Attempt | StatePart): string {
  const json = JSON.stringify({ version: 1, ...record }).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return `<!-- ${markers.state} ${json} -->`;
}

const pattern = new RegExp(`<!-- ${markers.state} (\\{[^>]*\\}) -->`);
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const trusted = (item: StateRecord, bot: number) => item.author === bot && (item.editor === null || item.editor === bot);

function marker(body: string) {
  const raw = pattern.exec(body)?.[1];
  if (!raw) return null;
  try {
    const item: unknown = JSON.parse(raw);
    return object(item) && item.version === 1 ? item : null;
  } catch {
    return null;
  }
}

function state(value: unknown): PushState | null {
  if (!object(value) || !Array.isArray(value.findings) || !Array.isArray(value.gaps)) return null;
  if ("generation" in value || "ids" in value || "count" in value || "digest" in value) return null;
  const { findings, gaps, findings_lost: loss } = value;
  if (loss !== undefined && !(object(loss) && sha(loss.at) && typeof loss.on === "string"
    && Number.isFinite(Date.parse(loss.on)) && new Date(loss.on).toISOString() === loss.on)) return null;
  if (!findings.every((f) => object(f) && (sha(f.introduced) || f.introduced === null)
    && (f.range === undefined || (object(f.range) && sha(f.range.base) && sha(f.range.head)))
    && isStateFinding(f) && f.status === "open")) return null;
  if (new Set(findings.map((f) => f.key)).size !== findings.length) return null;
  if (!gaps.every((g) => object(g) && sha(g.base) && sha(g.head) && Array.isArray(g.commits) && g.commits.every(sha)
    && Array.isArray(g.policyFiles) && g.policyFiles.every((path) => typeof path === "string"))) return null;
  return { findings: findings.map(withTier), gaps, ...(loss ? { findings_lost: { at: loss.at as string, on: loss.on as string } } : {}) };
}

function parts(value: unknown): value is Parts {
  return object(value) && !("findings" in value || "gaps" in value)
    && positive(value.generation) && Array.isArray(value.ids) && value.ids.every(positive)
    && positive(value.count) && value.ids.length === value.count && new Set(value.ids).size === value.count
    && typeof value.digest === "string" && /^[a-f0-9]{64}$/.test(value.digest);
}

function record(body: string): Checkpoint | Attempt | null {
  const item = marker(body);
  if (!item || !sha(item.base) || !sha(item.head)) return null;
  const { kind, base, head, outcome, policy, enrollment, plan, runId, chunk } = item;
  if (kind === "attempt") {
    if (typeof runId !== "string" || !/^[1-9]\d*(?:\.[1-9]\d*)?$/.test(runId) || (chunk !== "first-chunk" && chunk !== "later-chunk")) return null;
    if (outcome !== "in_progress" && outcome !== "superseded" && outcome !== "deferred" && outcome !== "succeeded"
      && outcome !== "failed:infra" && outcome !== "failed:deadline" && outcome !== "failed:invalid-output") return null;
    return { kind, base, head, outcome, runId, chunk };
  }
  if (kind !== "checkpoint" || (outcome !== "baseline" && outcome !== "complete" && outcome !== "skipped")) return null;
  if (!sha(policy) || !sha(enrollment)) return null;
  if (plan !== null && !(object(plan) && sha(plan.end) && sha(plan.policy))) return null;
  const payload = parts(item.state) ? item.state : state(item.state);
  if (!payload) return null;
  const { verify_model, verify_fallback, review_fallback } = item;
  if (verify_model !== undefined && typeof verify_model !== "string") return null;
  const checkpoint: Checkpoint = { kind, base, head, outcome, enrollment, policy, plan: plan as Plan | null, state: payload };
  if (verify_model) checkpoint.verify_model = verify_model;
  if (verify_fallback !== undefined) {
    if (!verify_model || !object(verify_fallback)) return null;
    const { primary, status } = verify_fallback;
    if (typeof primary !== "string" || typeof status !== "string") return null;
    checkpoint.verify_fallback = { primary, status };
    if (typeof item.verify_ran === "boolean") checkpoint.verify_ran = item.verify_ran;
  }
  if (review_fallback !== undefined) {
    if (!object(review_fallback)) return null;
    const { model, primary, status } = review_fallback;
    if (typeof model !== "string" || typeof primary !== "string" || typeof status !== "string") return null;
    checkpoint.review_fallback = { model, primary, status };
  }
  return checkpoint;
}

export function checkRecord(check: PushCheck, appId: number) {
  if (check.appId !== appId || !check.text) return null;
  const parsed = record(check.text);
  if (!parsed || externalId(parsed) !== check.externalId) return null;
  return (parsed.kind === "checkpoint" ? parsed.head : parsed.base) === check.sha ? parsed : null;
}

export function mirrorRecord(issue: PushIssue | null, bot: number) {
  const parsed = issue && trusted(issue, bot) && record(issue.body);
  return parsed && parsed.kind === "checkpoint" ? parsed : null;
}

/** The digest covers the UTF-8 bytes of the concatenated JSON fragments in manifest order. */
export function readState(checkpoint: Checkpoint, issue: PushIssue | null, bot: number): PushState | null {
  const ref = checkpoint.state;
  if ("findings" in ref) return ref;
  if (!issue || !trusted(issue, bot)) return null;
  const comments = new Map(issue.comments.map((comment) => [comment.id, comment]));
  const data: string[] = [];
  for (const [index, id] of ref.ids.entries()) {
    const comment = comments.get(id);
    if (!comment || !trusted(comment, bot)) return null;
    const part = marker(comment.body);
    if (part?.kind !== "part" || part.head !== checkpoint.head || part.generation !== ref.generation
      || part.number !== index + 1 || part.count !== ref.count || typeof part.data !== "string") return null;
    data.push(part.data);
  }
  const json = data.join("");
  if (createHash("sha256").update(json).digest("hex") !== ref.digest) return null;
  try {
    return state(JSON.parse(json));
  } catch {
    return null;
  }
}

import { mkdtemp, rm } from "node:fs/promises";
import type { Change, ChangeSource } from "./change.ts";
import { git, changedPaths, type GitOptions } from "./git.ts";
import type { PushReader, PushIssue } from "./push-forge.ts";
import {
  checkRecord, mirrorRecord, readState,
  type Attempt, type Checkpoint, type Gap, type Plan, type PushState,
} from "./push-record.ts";
import { isSetupPath } from "./rules.ts";

export type PushOptions = {
  repo: string;
  branch: string;
  checkout: string;
  /** The same private directory passed to the engine. */
  runDir: string;
  forge: PushReader;
  enrolled: boolean;
  enroll?: boolean;
  reset?: boolean;
  /** Push runs are serialized per branch. Only this run can still be running. */
  runId: string;
  now: () => number;
  deadline: number;
  budgetMs: number;
};

export type Cursor = {
  repairState: boolean;
  tip: string;
  cursor: string;
  enrollment: string;
  /** Null means the sink must show "findings state lost". */
  state: PushState | null;
  /** The cursor's checkpoint, including a matching mirror if its check expired. */
  checkpoint: Checkpoint | null;
  /** Previous attempts to complete as neutral, superseded, with their check node IDs. */
  supersede: (Attempt & { id: string })[];
};
type Chunk = Cursor & { head: string; plan: Plan; strikes: number };
export type PushDecision =
  | { kind: "not-enrolled" }
  | { kind: "baseline-lost"; tip: string }
  | { kind: "baseline"; tip: string; gap: Gap | null; state: PushState | null }
  | { kind: "already-enrolled"; tip: string; cursor: string }
  | (Cursor & { kind: "current"; recover: boolean })
  | (Chunk & { kind: "deferred" })
  | (Chunk & { kind: "skip"; gap: Gap })
  | (Chunk & { kind: "review"; source: ChangeSource });

type Records = { checkpoint: Checkpoint | null; attempts: (Attempt & { id: string })[] };

async function records(forge: PushReader, shas: string[], signal?: AbortSignal) {
  const bySha = new Map<string, Records>();
  for (const sha of shas) bySha.set(sha, { checkpoint: null, attempts: [] });
  const checks = await forge.checks(shas, signal);
  const seen = new Set<string>();
  for (const check of checks.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""))) {
    const at = bySha.get(check.sha);
    const record = checkRecord(check, forge.appId);
    if (!at || !record) continue;
    if (record.kind === "checkpoint") at.checkpoint = record;
    else if (check.externalId && !seen.has(check.externalId)) {
      at.attempts.push({ ...record, id: check.id });
      seen.add(check.externalId);
    }
  }
  return bySha;
}

/** Page the local history too. The extra SHA starts the next batch without walking from the tip again. */
async function lookup(forge: PushReader, tip: string, mirror: Checkpoint | null, options: GitOptions) {
  let start: string | undefined = tip;
  while (start) {
    const batch: string[] = (await git(["rev-list", "--first-parent", "--max-count=101", start], options)).trim().split("\n");
    start = batch[100];
    const shas = batch.slice(0, 100);
    const page = await records(forge, shas, options.signal);
    for (const sha of shas) {
      const at = page.get(sha)!;
      if (at.checkpoint || sha === mirror?.head) return { sha, ...at };
    }
  }
  return null;
}

async function fetchRef(forge: PushReader, ref: string, options: GitOptions, optional = false) {
  const { url, env } = forge.remote;
  await git(["-c", "core.hooksPath=/dev/null", "fetch", "--no-tags", "--no-recurse-submodules", "--", url, ref], {
    ...options, env: { ...options.env, ...env }, allowExit: optional ? [1, 128] : [],
  });
}

async function startRun({ branch, forge }: PushOptions, options: GitOptions) {
  await git(["check-ref-format", `refs/heads/${branch}`], options);
  const shallow = await git(["rev-parse", "--is-shallow-repository"], options);
  const partial = await git(["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"], { ...options, allowExit: [1] });
  if (shallow.trim() !== "false" || partial.trim()) throw new Error("push review needs a full clone");
  await fetchRef(forge, `refs/heads/${branch}`, options);
  return (await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], options)).trim();
}

/** Re-read the live ref before writing. Fast forwards are fine, abandoned reviews are not. */
export async function assertOnBranch(input: PushOptions, sha: string, signal: AbortSignal) {
  const options = { cwd: input.checkout, env: { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" }, signal };
  const tip = await startRun(input, options);
  if (tip !== sha && await mergeBase(sha, tip, options) !== sha) throw new Error("push was rewritten during review");
}

async function mergeBase(a: string, b: string, options: GitOptions) {
  return (await git(["merge-base", a, b], { ...options, allowExit: [1] })).trim();
}

async function localCommit(sha: string, options: GitOptions) {
  return (await git(["cat-file", "-t", sha], { ...options, allowExit: [128] })).trim() === "commit";
}

async function nextPlan(cursor: string, tip: string, checkpoint: Checkpoint | null, options: GitOptions): Promise<Plan> {
  const saved = checkpoint?.plan;
  if (saved && saved.end !== cursor && await localCommit(saved.end, options)
    && await mergeBase(saved.end, tip, options) === saved.end && await mergeBase(cursor, saved.end, options) === cursor) {
    return saved;
  }
  return { end: tip, policy: checkpoint?.outcome === "skipped" ? checkpoint.policy : cursor };
}

/** A full clone already contains every ancestor of T. Only an abandoned mirror can need fetching. */
async function reconcile(tip: string, walked: Checkpoint | null, mirror: Checkpoint | null, forge: PushReader, options: GitOptions) {
  const candidates = new Set<string>();
  if (walked) candidates.add(walked.head);
  if (mirror) {
    if (!(await localCommit(mirror.head, options))) await fetchRef(forge, mirror.head, options, true);
    if (await localCommit(mirror.head, options)) {
      const shared = await mergeBase(mirror.head, tip, options);
      if (shared) candidates.add(shared);
    }
  }
  let enrollment: string | undefined;
  for (const floor of new Set([walked?.enrollment, mirror?.enrollment])) {
    if (!floor || !await localCommit(floor, options) || await mergeBase(floor, tip, options) !== floor) continue;
    if (!enrollment || await mergeBase(enrollment, floor, options) === enrollment) enrollment = floor;
    for (const sha of candidates) {
      if (sha !== floor && await mergeBase(sha, floor, options) === sha) candidates.delete(sha);
    }
  }
  const [a, b] = candidates;
  if (!a) return null;
  let cursor = a;
  if (b) {
    const shared = await mergeBase(a, b, options);
    cursor = shared === a ? b : shared === b ? a : shared;
  }
  if (!cursor || (enrollment && cursor !== enrollment && await mergeBase(cursor, enrollment, options) === cursor)) return null;
  return { cursor, enrollment: enrollment ?? walked?.enrollment ?? mirror!.enrollment };
}

/** Combining both flags in one walk can hide a merge when C is behind its second parent. */
export async function chunkEnds(cursor: string, end: string, options: GitOptions) {
  const range = `${cursor}..${end}`;
  const [firstParents, descendants] = await Promise.all([
    git(["rev-list", "--reverse", "--first-parent", range], options),
    git(["rev-list", "--ancestry-path", range], options),
  ]);
  const eligible = new Set(descendants.trim().split("\n"));
  return firstParents.trim().split("\n").filter((sha) => sha && eligible.has(sha));
}

function chunkSize(units: string[], attempts: Records["attempts"], runId: string) {
  // A failed range counts only if its head is still a possible chunk boundary.
  const lengths = new Map(units.map((sha, i) => [sha, i + 1]));
  const invalid = new Map<string, number>();
  let size = units.length;
  let strikes = 0;
  const supersede: Cursor["supersede"] = [];
  for (const attempt of attempts) {
    const killed = attempt.outcome === "in_progress" && attempt.runId !== runId;
    if (killed) supersede.push(attempt);
    const length = lengths.get(attempt.head);
    if (!length) continue;
    const deadline = attempt.outcome === "failed:deadline";
    const bad = attempt.outcome === "failed:invalid-output";
    const lostFirst = (killed || attempt.outcome === "superseded") && attempt.chunk === "first-chunk";
    if (length === 1 && (deadline || bad)) strikes++;
    if (bad) invalid.set(attempt.head, (invalid.get(attempt.head) ?? 0) + 1);
    if (deadline || lostFirst || bad) {
      const halve = deadline || lostFirst || (invalid.get(attempt.head) ?? 0) >= 2;
      size = Math.min(size, halve ? Math.max(1, Math.floor(length / 2)) : length);
    }
  }
  return { head: units[size - 1], strikes, supersede };
}

async function gap(base: string, head: string, policy: string, options: GitOptions): Promise<Gap> {
  const paths = await changedPaths(base, head, { ...options, env: { ...options.env, GIT_ATTR_SOURCE: policy } });
  const policyFiles = new Set(paths.flatMap(({ path, from }) => from ? [from, path] : [path]).filter(isSetupPath));
  const commits = (await git(["rev-list", "--reverse", `${base}..${head}`], options)).trim().split("\n").filter(Boolean);
  return { base, head, policyFiles: [...policyFiles], commits };
}

/** Like replay, give the sandbox a bare store inside its run directory, pinned to the chunk. */
function source({ checkout, runDir, repo }: PushOptions, { cursor, head, plan }: Chunk): ChangeSource {
  let store: string | undefined;
  let building: Promise<Change> | undefined;
  async function build(signal?: AbortSignal): Promise<Change> {
    const options = { cwd: runDir, ...(signal ? { signal } : {}) };
    const origin = (await git(["rev-parse", "--absolute-git-dir"], { ...options, cwd: checkout })).trim();
    store = await mkdtemp(`${runDir}/push-`);
    await git(["init", "-q", "--bare", "--initial-branch=trunkr", store], options);
    const env = { GIT_DIR: store, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" };
    await git(["-c", "core.hooksPath=/dev/null", "fetch", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance",
      "--", origin, `${head}:refs/heads/trunkr`], { ...options, env });
    const atPolicy = { ...env, GIT_ATTR_SOURCE: plan.policy };
    const paths = await changedPaths(cursor, head, { ...options, env: atPolicy });
    return {
      repo, checkout: null, base: cursor, head, mergeBase: cursor, policyCommit: plan.policy,
      git: atPolicy, paths, text: { body: "", origin: "unavailable" },
    };
  }
  return {
    resolve(signal) {
      return building ??= build(signal);
    },
    async dispose() {
      await building?.catch(() => {});
      if (store) await rm(store, { recursive: true, force: true });
    },
  };
}

/** Only named generations can restore the backlog. Never accept orphan comments or cross a reset. */
async function fallbackState(cursor: string, enrollment: string, mirror: Checkpoint | null, issue: PushIssue | null,
  forge: PushReader, options: GitOptions) {
  function recoverable(record: Checkpoint) {
    if (record.enrollment !== enrollment) return null;
    const state = readState(record, issue, forge.botId);
    // An initial, empty enrolment predates all reviews. A reset can carry a real backlog.
    return record.outcome === "baseline" && !state?.findings.length && !state?.gaps.length ? null : state;
  }
  const backup = mirror && recoverable(mirror);
  if (backup && mirror?.head === cursor) return backup;
  let start: string | undefined = cursor;
  while (start) {
    const page: string[] = (await git(["rev-list", "--first-parent", "--max-count=101", start], options)).trim().split("\n");
    start = page[100];
    const shas = page.slice(0, 100);
    const checks = await forge.checks(shas, options.signal);
    checks.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
    for (const sha of shas) {
      for (const check of checks) {
        if (check.sha !== sha) continue;
        const record = checkRecord(check, forge.appId);
        if (record?.kind !== "checkpoint") continue;
        const state = recoverable(record);
        if (state) return state;
      }
      if (sha === mirror?.head && backup) return backup;
      if (sha === enrollment) return backup;
    }
  }
  return backup;
}

/** One instance per serialized run. Call next again after a durable checkpoint, keeping the original tip. */
export function pushRange(input: PushOptions) {
  let tip: string | undefined;
  return {
    async next(signal?: AbortSignal): Promise<PushDecision> {
      if (!input.enrolled && !input.enroll) return { kind: "not-enrolled" };
      const options = {
        cwd: input.checkout, env: { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" }, ...(signal ? { signal } : {}),
      };
      const { forge } = input;
      tip ??= await startRun(input, options);
      const issue = await forge.mirror(signal);
      const mirror = mirrorRecord(issue, forge.botId);
      const walked = await lookup(forge, tip, mirror, options);
      const position = await reconcile(tip, walked?.checkpoint ?? null, mirror, forge, options);
      if (!position) return input.enroll
        ? { kind: "baseline", tip, gap: null, state: { findings: [], gaps: [] } }
        : { kind: "baseline-lost", tip };
      const { cursor } = position;
      if (input.enroll && !input.reset) return { kind: "already-enrolled", tip, cursor };
      const at = walked?.sha === cursor ? walked : (await records(forge, [cursor], signal)).get(cursor)!;
      const checkpoint = at.checkpoint ?? (mirror?.head === cursor ? mirror : null);
      const previous = checkpoint ?? mirror;
      const direct = previous && readState(previous, issue, forge.botId);
      const state = direct ?? await fallbackState(cursor, position.enrollment, mirror, issue, forge, options);
      if (input.enroll) return { kind: "baseline", tip, state, gap: cursor === tip ? null : await gap(cursor, tip, cursor, options) };
      const common = { ...position, tip, state, checkpoint, repairState: !direct };
      if (cursor === tip) {
        const { supersede } = chunkSize([], at.attempts, input.runId);
        return { ...common, kind: "current", recover: !at.checkpoint, supersede };
      }
      const plan = await nextPlan(cursor, tip, checkpoint, options);
      const units = await chunkEnds(cursor, plan.end, options);
      const { head, strikes, supersede } = chunkSize(units, at.attempts, input.runId);
      if (!head) throw new Error("no push chunk descends from the cursor");
      const chunk = { ...common, head, strikes, supersede, plan };
      if (strikes >= 3) return { ...chunk, kind: "skip", gap: await gap(cursor, head, plan.policy, options) };
      if (input.deadline - input.now() < input.budgetMs) return { ...chunk, kind: "deferred" };
      return { ...chunk, kind: "review", source: source(input, chunk) };
    },
  };
}

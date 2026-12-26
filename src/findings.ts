// Finding keys, matching across runs, the 0-5 score and the hidden state that carries findings
// from one run to the next. Ported from Lakitu's review-findings.mjs, review-score.mjs,
// review-summary.mjs and recheck.mjs (Argent Labs, with permission; see NOTICE).
import type { ReviewFallback } from "./engine.ts";
import { createHash } from "node:crypto";
import { markers } from "./markers.ts";
import { isFinding, withTier, type Finding, type Report, type TieredFinding, type Verdict } from "./report.ts";

/** A finding with its stable key. The key stays the one it was first reported under. */
export type KeyedFinding = TieredFinding & { key: string };

export type NoteAnswer = `filed ${string}` | `ignored: ${string}`;

export type StateFinding = KeyedFinding & {
  status: "open" | "fixed" | "tracked" | "declined";
  fixed_in?: string;
  answer?: NoteAnswer;
  bucket?: "act" | "consider";
  resolved_by?: { login: string; databaseId: number };
  resolved_at?: string;
  comment_url?: string;
  issue?: number;
  reason?: string;
};

/** PR commands are a current view, never evidence for recheck or a future resolution. */
export function withoutTriage(finding: StateFinding): StateFinding {
  if (finding.bucket === undefined) return finding;
  const { bucket, resolved_by, resolved_at, comment_url, issue, reason, ...original } = finding;
  if (original.status !== "fixed") original.status = "open";
  return original;
}

const rebaseTriggers = ["overlap", "docs", "trunkr"] as const;
export type RebaseTrigger = typeof rebaseTriggers[number];
const rebaseFallbacks = [
  "no-app", "no-baseline", "incomplete-baseline", "same-head", "patch-unavailable", "config-unavailable",
  "patch-changed", "fetch-failed", "comparison-failed", "import-scan-failed", "trunkr-changed",
  "finding-file-changed", "blob-mismatch", "delta-too-large", "interaction-failed",
] as const;
export type RebaseFallback = typeof rebaseFallbacks[number];

type CompactFixed = { key: string; status: "fixed"; path: string };

/** What one run hands the next: the commits it reviewed and every finding it knows of. */
export type FindingsState = {
  version: 1;
  verify_model?: string;
  review_fallback?: ReviewFallback;
  head: string;
  base: string;
  findings: StateFinding[];
  patch_id?: string;
  trunkr_version?: string;
  config_digest?: string;
  review?: "carried" | "interaction";
  scope?: { triggers: RebaseTrigger[]; files: string[] };
  carried_from?: string;
  rebase_triggers?: RebaseTrigger[];
  rebase_fallback?: RebaseFallback;
  compact_fixed?: CompactFixed[];
  incomplete_baseline?: true;
  /** The review left selected files unread. */
  partial?: true;
  refresh_unavailable?: "state-too-large";
};

/** Full mode recovers omitted findings from inline threads, as it did before compaction. */
export function withoutCompactHistory(state: FindingsState): FindingsState {
  const { compact_fixed, incomplete_baseline, ...rest } = state;
  return rest;
}

/** A comment, issue or record that may carry state, with who wrote it and who last edited it (null: never edited). */
export type StateRecord = { body: string; author: number | null; editor: number | null };

const words = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** A hash of the path, the category and the title's words, so rewording punctuation or moving lines keeps it. */
export function findingKey(finding: Pick<Finding, "path" | "category" | "title">): string {
  return createHash("sha256").update(`${finding.path}\0${finding.category}\0${words(finding.title)}`).digest("hex").slice(0, 12);
}

function span(finding: Finding): [number, number] | null {
  if (finding.start_line === undefined) return null;
  const end = finding.end_line ?? finding.start_line;
  return [Math.min(finding.start_line, end), Math.max(finding.start_line, end)];
}

function distance(a: Finding, b: Finding): number {
  const [x, y] = [span(a), span(b)];
  if (!x || !y) return Number.POSITIVE_INFINITY;
  if (x[0] <= y[1] && y[0] <= x[1]) return 0;
  return Math.min(Math.abs(x[0] - y[1]), Math.abs(y[0] - x[1]));
}

type Pair = { finding: Finding; earlier: KeyedFinding };
/** Names the new finding by its text and lines, not its key: two different findings can share a title. */
const pairId = ({ finding, earlier }: Pair) => {
  const { path, start_line, end_line, title, input, operation, consequence } = finding;
  return JSON.stringify([path, start_line, end_line, title, input, operation, consequence, earlier.key]);
};

/**
 * Match by key first, then by the nearest lines on the same path and category. A repeated
 * title with different problem text far away needs the same confirmation as proximity alone.
 */
export function matchFindings(
  current: Finding[], earlier: KeyedFinding[], maxDistance = 15,
  exactOnly?: ReadonlySet<string>, compactKeys?: ReadonlySet<string>, same?: readonly Pair[],
) {
  const confirmed = same && new Set(same.map(pairId));
  const comparisons: Pair[] = [];
  const usedEarlier = new Set<number>();
  const pairs = new Map<number, number>();
  current.forEach((finding, index) => {
    const key = findingKey(finding);
    const match = earlier.findIndex(candidate => candidate.key === key);
    const previous = earlier[match];
    if (!previous) return;
    const changed = finding.input !== previous.input || finding.operation !== previous.operation || finding.consequence !== previous.consequence;
    if (changed && distance(finding, previous) > maxDistance) {
      const pair = { finding, earlier: previous };
      comparisons.push(pair);
      if (!confirmed?.has(pairId(pair))) return;
    }
    if (usedEarlier.has(match)) return;
    usedEarlier.add(match);
    pairs.set(index, match);
  });
  const near: { index: number; at: number; gap: number }[] = [];
  current.forEach((finding, index) => {
    // A fixed key with no remaining text already has an identity. Don't
    // replace it with a nearby finding's key when it returns on a full review.
    if (pairs.has(index) || compactKeys?.has(findingKey(finding))) return;
    earlier.forEach((candidate, at) => {
      if (exactOnly?.has(candidate.key) || candidate.path !== finding.path || candidate.category !== finding.category) return;
      const gap = distance(finding, candidate);
      if (gap <= maxDistance) near.push({ index, at, gap });
    });
  });
  near.sort((a, b) => a.gap - b.gap || a.index - b.index || a.at - b.at);
  // Lists earlier findings that an equal key already took, too: verify may still drop the finding that took one.
  for (const { index, at } of near) {
    const pair = { finding: current[index]!, earlier: earlier[at]! };
    comparisons.push(pair);
    if (confirmed && !confirmed.has(pairId(pair))) continue;
    if (pairs.has(index) || usedEarlier.has(at)) continue;
    usedEarlier.add(at);
    pairs.set(index, at);
  }
  const matched: { finding: KeyedFinding; earlier: KeyedFinding }[] = [];
  const fresh: KeyedFinding[] = [];
  current.forEach((finding, index) => {
    const at = pairs.get(index);
    const previous = at === undefined ? undefined : earlier[at];
    if (!previous) fresh.push({ ...withTier(finding), key: findingKey(finding) });
    else matched.push({ finding: { ...withTier(finding), key: previous.key }, earlier: previous });
  });
  return { matched, fresh, comparisons, unmatched: earlier.filter((_, at) => !usedEarlier.has(at)) };
}

/**
 * A recheck verdict on an earlier open finding at the new head. Reviewers vary from run to run, so
 * a finding is fixed only when recheck finds that the head no longer has the problem. The recheck
 * prompt defines `premise` that way; verify's wider meaning also covers what the change introduced.
 */
export const recheckFixed = (verdict: Verdict): boolean => verdict.premise === "fails";

export function isNoteAnswer(value: unknown): value is NoteAnswer {
  if (typeof value !== "string" || /[\r\n\u2028\u2029]/.test(value)) return false;
  if (value.startsWith("ignored: ")) return value.slice("ignored: ".length).trim().length > 0;
  if (!value.startsWith("filed ")) return false;
  const address = value.slice("filed ".length);
  if (!address.startsWith("https://") || /\s/.test(address)) return false;
  try {
    const url = new URL(address);
    return !url.username && !url.password && !url.search && !url.hash && /^\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}

/**
 * Whether an author or agent should act on a finding: open, fix-tier and high or critical. Only these
 * go inline, get an individual prompt for AI agents and count in `fix_count`; the rest are listed only as findings to consider.
 */
export const actOn = (finding: KeyedFinding & { status?: StateFinding["status"] }): boolean =>
  (finding.status === undefined || finding.status === "open") && finding.tier === "fix" && (finding.severity === "high" || finding.severity === "critical");

/** What changed since the earlier state's head. */
export type Since = { head: string; new: number; stillOpen: number; fixed: number };

const severityOrder = { critical: 0, high: 1, medium: 2, low: 3 } as const;

function matchEarlier(earlier: FindingsState | null, found: Finding[], fixedKeys: ReadonlySet<string>, triageState: boolean, same?: readonly Pair[]) {
  const { findings: prior = [], compact_fixed: compact } = earlier ?? {};
  // With live commands, a nearby new defect must never inherit the resolution of a fixed one.
  // Still allow a returning finding to reopen under its own exact key.
  const exactOnly = triageState ? new Set(prior.filter(item => item.status === "fixed" || fixedKeys.has(item.key)).map(item => item.key)) : undefined;
  return matchFindings(found, prior, 15, exactOnly, compact?.length ? new Set(compact.map(item => item.key)) : undefined, same);
}

/** Pairs that need confirmation before a finding can inherit an earlier key and its decisions. */
export const pairsToCompare = (earlier: FindingsState | null, found: Finding[], fixedKeys: ReadonlySet<string>, triageState: boolean): Pair[] =>
  matchEarlier(earlier, found, fixedKeys, triageState).comparisons;

/**
 * The state after a review at `head`: this review's findings, matched to earlier ones so they keep
 * their keys, plus earlier open findings it didn't repeat, which stay open unless `fixedKeys` (from
 * recheck) holds them. Fixes precede notes, worst first within each tier. Answered notes stay in state.
 */
export function advance(
  earlier: FindingsState | null,
  found: Finding[],
  fixedKeys: ReadonlySet<string>,
  at: { head: string; base: string },
  triageState = false,
  interaction = false,
  same?: readonly Pair[],
): { open: KeyedFinding[]; fixed: StateFinding[]; since: Since | null; state: FindingsState } {
  const prior = earlier?.findings ?? [];
  // An interaction can be next to a different, already triaged defect. Never overwrite
  // an earlier finding by proximity or reopen it just because the model repeated it.
  const compact = earlier?.compact_fixed ?? [];
  const known = new Set([...prior, ...compact].map(item => item.key));
  const { matched, fresh: hashed, unmatched } = interaction
    ? matchFindings(found.filter(item => !known.has(findingKey(item))), prior, 15, known)
    : matchEarlier(earlier, found, fixedKeys, triageState, same);
  // A full review may reopen a compact key by exact match. Reserve all other
  // compact keys so a duplicate finding cannot take one as its derived key.
  const returning = new Set(hashed.map(item => item.key));
  const retained = compact.filter(item => !returning.has(item.key));
  const used = new Set([...prior, ...retained].map(item => item.key));
  // Two reports of the same defect hash to one key. Derive a unique key for each duplicate.
  const fresh = hashed.map((finding) => {
    let key = finding.key;
    for (let n = 2; used.has(key); n += 1) key = createHash("sha256").update(`${finding.key}\0${n}`).digest("hex").slice(0, 12);
    used.add(key);
    return { ...finding, key };
  });
  const open: KeyedFinding[] = [...matched.map(({ finding }) => finding), ...fresh];
  const fixed: StateFinding[] = [];
  const closed: StateFinding[] = [];
  for (const finding of unmatched as StateFinding[]) {
    if (finding.status !== "open") closed.push(finding);
    else if (fixedKeys.has(finding.key)) fixed.push({ ...finding, status: "fixed", fixed_in: at.head });
    else {
      const { status: _status, fixed_in: _fixedIn, answer: _answer, ...still } = finding;
      open.push(still);
    }
  }
  open.sort((a, b) => Number(a.tier === "note") - Number(b.tier === "note") || severityOrder[a.severity] - severityOrder[b.severity]);
  const answers = new Map(earlier?.findings.map(({ key, answer }) => [key, answer] as const));
  const reported = open.filter(({ tier, key }) => tier === "fix" || !answers.get(key));
  const next = open.map((finding): StateFinding => {
    const answer = answers.get(finding.key);
    return { ...finding, status: "open", ...(answer === undefined ? {} : { answer }) };
  });
  const since = earlier && { head: earlier.head, new: fresh.length, stillOpen: reported.length - fresh.length, fixed: fixed.length };
  const state: FindingsState = {
    version: 1,
    ...at,
    findings: [...next, ...fixed, ...closed],
    ...(retained.length && { compact_fixed: retained }),
  };
  return { open: reported, fixed, since, state };
}

const severityScore = { critical: 1, high: 2, medium: 3, low: 4 } as const;

/**
 * The 0-5 confidence score uses the worst open fix and is capped at 3 when coverage is incomplete.
 */
export function score(open: Finding[], coverage: Report["coverage"]): { score: number; reason: string; scope: string } {
  const fixes = open.filter(({ tier }) => tier !== "note");
  let value = 5;
  let worst: Finding["severity"] | null = null;
  for (const { severity } of fixes) {
    if (severityScore[severity] < value) {
      value = severityScore[severity];
      worst = severity;
    }
  }
  const { status, selected_files: selected, reviewed_files: reviewed } = coverage;
  const complete = status === "complete" && reviewed >= selected;
  if (!complete) value = Math.min(value, 3);

  let reason = status === "nothing-selected" ? "No reviewable files selected" : "No open findings";
  if (!fixes.length && open.length) reason = "No open fixes";
  if (worst) {
    const count = fixes.filter((finding) => finding.severity === worst).length;
    reason = `${count} ${worst} finding${count === 1 ? "" : "s"} open${fixes.length > count ? ` (${fixes.length} total)` : ""}`;
  }
  let scope = "Tests not run.";
  if (!complete && status !== "nothing-selected") {
    const missed = selected - reviewed;
    scope =
      missed > 0
        ? `${missed} of ${selected} selected ${selected === 1 ? "file" : "files"} ${missed === 1 ? "was" : "were"} not reviewed. Tests not run.`
        : "Coverage is incomplete. Tests not run.";
  }
  return { score: value, reason, scope };
}

const statePattern = new RegExp(`<!-- ${markers.state} (\\{[^>]*\\}) -->`);

/** The state as a hidden comment. `<` and `>` are escaped, so no text inside can end the comment early. */
export function renderState(state: FindingsState): string {
  const json = JSON.stringify(state).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return `<!-- ${markers.state} ${json} -->`;
}

const isSha = (value: unknown): value is string => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

export function isStateFinding(value: unknown): value is Omit<StateFinding, "tier"> & Pick<Finding, "tier"> {
  if (!isFinding(value)) return false;
  const { key, status, fixed_in, answer, bucket, resolved_by, resolved_at, comment_url, issue, reason } = value as Partial<StateFinding>;
  if (!status || typeof key !== "string" || !/^[0-9a-f]{12}$/.test(key)) return false;
  if (answer !== undefined && !isNoteAnswer(answer)) return false;
  if (bucket !== undefined && bucket !== (actOn(withTier({ ...value, key, status })) ? "act" : "consider")) return false;
  if (status === "tracked" || status === "declined") {
    if (bucket !== "consider" || fixed_in !== undefined || !resolved_by ||
        typeof resolved_by.login !== "string" || !resolved_by.login.trim() ||
        !Number.isSafeInteger(resolved_by.databaseId) || resolved_by.databaseId < 1 ||
        typeof resolved_at !== "string" || !Number.isFinite(Date.parse(resolved_at)) ||
        typeof comment_url !== "string" || !/^https:\/\/[^\s]+#issuecomment-[1-9]\d*$/.test(comment_url)) return false;
    return status === "tracked"
      ? reason === undefined && issue !== undefined && Number.isSafeInteger(issue) && issue > 0
      : issue === undefined && typeof reason === "string" && !!reason.trim() && !/[\r\n]/.test(reason);
  }
  if ([resolved_by, resolved_at, comment_url, issue, reason].some(field => field !== undefined)) return false;
  if (status === "open") return fixed_in === undefined;
  return status === "fixed" && isSha(fixed_in);
}

/** The state in `text`, or null when there is none or any part of it is malformed, including any SHA. */
export function parseState(text: string): FindingsState | null {
  const match = statePattern.exec(text);
  if (!match) return null;
  let value: unknown;
  try {
    value = JSON.parse(match[1] as string);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { version, head, base, findings, verify_model } = value as Partial<Record<keyof FindingsState, unknown>>;
  if (version !== 1 || !isSha(head) || !isSha(base)) return null;
  if (!Array.isArray(findings) || !findings.every(isStateFinding)) return null;
  const keys = new Set(findings.map(({ key }) => key));
  if (keys.size !== findings.length) return null;
  const { compact_fixed, incomplete_baseline, partial, refresh_unavailable } = value as Partial<FindingsState>;
  if (compact_fixed !== undefined) {
    if (!Array.isArray(compact_fixed)) return null;
    for (const item of compact_fixed) {
      if (item?.status !== "fixed" || typeof item.path !== "string" || !item.path ||
          typeof item.key !== "string" || !/^[0-9a-f]{12}$/.test(item.key) || keys.has(item.key)) return null;
      keys.add(item.key);
    }
  }
  if (verify_model !== undefined && typeof verify_model !== "string") return null;
  const { patch_id, trunkr_version, config_digest, review, carried_from, scope, rebase_triggers, rebase_fallback, review_fallback } = value as Partial<FindingsState>;
  const digest = (field: unknown) => typeof field === "string" && /^[0-9a-f]{64}$/.test(field);
  if (carried_from !== undefined && !isSha(carried_from)) return null;
  return {
    version, head, base, findings: findings.map(withTier), ...(verify_model ? { verify_model } : {}),
    ...([review_fallback?.model, review_fallback?.primary, review_fallback?.status].every(text => typeof text === "string") && {
      review_fallback: { model: review_fallback!.model, primary: review_fallback!.primary, status: review_fallback!.status },
    }),
    ...(patch_id && digest(patch_id) && { patch_id }),
    ...(typeof trunkr_version === "string" && trunkr_version && { trunkr_version }),
    ...(config_digest && digest(config_digest) && { config_digest }),
    ...(review === "carried" && carried_from && { review, carried_from }),
    ...(review === "interaction" && carried_from && Array.isArray(scope?.triggers) && scope.triggers.length > 0 &&
      scope.triggers.every(t => rebaseTriggers.includes(t)) && Array.isArray(scope.files) &&
      scope.files.every(path => typeof path === "string") && { review, carried_from, scope }),
    ...(compact_fixed && { compact_fixed }),
    ...(incomplete_baseline && { incomplete_baseline: true }),
    ...(partial && { partial: true }),
    ...(refresh_unavailable === "state-too-large" && { refresh_unavailable }),
    ...(rebase_fallback && rebaseFallbacks.includes(rebase_fallback) && { rebase_fallback }),
    ...(Array.isArray(rebase_triggers) && rebase_triggers.every(t => rebaseTriggers.includes(t)) && { rebase_triggers }),
  };
}

/**
 * The newest state trunkr itself wrote: from a record authored by `self` and never edited, or last
 * edited by `self`. A marker anywhere else is ignored.
 */
export function trustedState(records: StateRecord[], self: number): FindingsState | null {
  for (const record of [...records].reverse()) {
    if (record.author !== self || (record.editor !== null && record.editor !== self)) continue;
    const state = parseState(record.body);
    if (state) return state;
  }
  return null;
}

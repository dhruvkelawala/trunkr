// The M1 selector gate: trunkr's selector and rules against OCR's on frozen snapshots. OCR is the
// oracle only; it never runs in production. See "Selector gate (M1)" in docs/spec.md.
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import type { Change, ChangedPath } from "./change.ts";
import { changedPaths, git, gitBytes } from "./git.ts";
import { tmpdir } from "node:os";
import { anyGlob } from "./glob.ts";
import { loadPolicy, type Policy } from "./policy.ts";
import { isSetupPath, resolveRules, type NamedRule } from "./rules.ts";
import { select, type LeftOutReason } from "./select.ts";
import { isSecretPath } from "./selection-tables.ts";

/** One frozen snapshot: a PR (base and head SHAs) or a push range (before and after). */
export type GateSnapshot = { id: string; repo: string; kind: "pr" | "push"; pr?: number; base: string; head: string };

/** The pinned OCR binary. `version` and `sha256` are recorded with every result. */
export type Ocr = { path: string; version: string; sha256: string };

export type OcrPreview = {
  mode: string;
  reviewable_files: { path: string; status: string }[];
  excluded_files: { path: string; status: string; exclude_reason: string }[];
};

export type OcrRules = { groups: { pattern: string; files: string[]; rule: string }[] };

/** What trunkr decided for a snapshot, with its policy read from the policy commit. */
export type TrunkrSide = {
  selected: string[];
  leftOut: Map<string, LeftOutReason>;
  /** Changed paths the head's root `.gitignore` ignores. OCR reads only that file, from the head. */
  ignoredByHeadRoot: Set<string>;
  rules: Map<string, Pick<NamedRule, "name" | "text">>;
  /** The policy's rules in first-match order, so a deviation can replay how each side matched. */
  ruleOrder: readonly Pick<NamedRule, "name" | "path">[];
};

export type Direction = "trunkr only" | "OCR only";

/** A difference trunkr is expected to have from OCR, with why and what it looks like. */
export type Deviation = {
  id: string;
  reason: string;
  expectedOutcome: string;
  /** True when this deviation explains a selection difference. */
  selection(file: FileView, direction: Direction): boolean;
  /** True when this deviation explains a rule mismatch on a file both selected. */
  rule(file: FileView, trunkrRule: string, ocrRule: string, ruleOrder: readonly Pick<NamedRule, "name" | "path">[]): boolean;
};

/** The first rule whose pattern matches `path`, matched as trunkr does or, with `ignoreCase`, as OCR does. */
function firstRule(ruleOrder: readonly Pick<NamedRule, "name" | "path">[], path: string, ignoreCase: boolean): string | undefined {
  return ruleOrder.find((rule) => anyGlob([rule.path], { ignoreCase })(path))?.name;
}

type FileView = { path: string; from?: string; trunkrReason?: string; ocrReason?: string; ignoredByHeadRoot: boolean };

const isFixture = anyGlob(["**/fixtures/**"], { ignoreCase: true });
const setupFile = ({ path, from }: FileView) => isSetupPath(path) || (from !== undefined && isSetupPath(from));

/** The approved deviations. Anything else that differs fails the gate. */
export const approvedDeviations: readonly Deviation[] = [
  {
    id: "setup-paths",
    reason: "setup and policy paths are always selected, including deletions, and get the agent-instructions rule (OCR drops .gitignore)",
    expectedOutcome: "setup and policy paths selected by trunkr and not by OCR; where both select one, trunkr's rule is base/agent-instructions",
    selection: (file, direction) => direction === "trunkr only" && setupFile(file),
    rule: (file, trunkrRule) => setupFile(file) && trunkrRule === "base/agent-instructions",
  },
  {
    id: "fixtures-kept",
    reason: "fixture files carry real review findings",
    expectedOutcome: "fixture paths selected by trunkr and not by OCR",
    selection: (file, direction) => direction === "trunkr only" && isFixture(file.path) && file.ocrReason === "default_path",
    rule: () => false,
  },
  {
    id: "policy-from-base",
    reason: "policy files are read from the base, not the head",
    expectedOutcome: "files whose selection follows the base's .gitignore where OCR follows the head's; with the head's, trunkr agrees with OCR",
    // Both sides name .gitignore as the reason, and the head's root .gitignore, which OCR reads, agrees with OCR.
    selection: (file, direction) =>
      direction === "trunkr only"
        ? file.ocrReason === "gitignore" && file.ignoredByHeadRoot
        : file.trunkrReason === "gitignore" && !file.ignoredByHeadRoot,
    rule: () => false,
  },
  {
    id: "secret-table-wider",
    reason: "trunkr's secret table names key stores and credential files beyond OCR's",
    expectedOutcome: "those paths are left out by trunkr and may be selected by OCR",
    selection: (file, direction) => direction === "OCR only" && file.trunkrReason === "secret path",
    rule: () => false,
  },
  {
    id: "rule-patterns-ignore-case",
    reason: "trunkr matches rule patterns with their case, as written; OCR lowercases path and pattern, so swift-ios's **/*Tests/** also claims lowercase tests/ folders of other stacks",
    expectedOutcome: "files where trunkr's case-sensitive first match differs from OCR's, and matching without case gives exactly OCR's rule",
    selection: () => false,
    rule: (file, trunkrRule, ocrRule, ruleOrder) =>
      firstRule(ruleOrder, file.path, false) === trunkrRule && firstRule(ruleOrder, file.path, true) === ocrRule,
  },
];

export type Difference = { path: string; direction: Direction; trunkrReason?: string; ocrReason?: string; deviation: string | null; category: string };
export type RuleMismatch = { path: string; trunkrRule: string; ocrRule: string; deviation: string | null; category: string };
export type Comparison = { differences: Difference[]; ruleMismatches: RuleMismatch[]; secretInclusions: string[]; counts: { changed: number; trunkrSelected: number; ocrSelected: number } };

/**
 * Compares selected sets in both directions and the rule of each file both selected. `ruleNames`
 * maps a rule's text to its trunkr name, so a category names rules, never repository paths.
 */
export function compare(input: { changed: ChangedPath[]; trunkr: TrunkrSide; ocr: { preview: OcrPreview; rules: OcrRules | null }; ruleNames: Map<string, string> }): Comparison {
  const { changed, trunkr, ocr, ruleNames } = input;
  const trunkrSelected = new Set(trunkr.selected);
  const ocrSelected = new Set(ocr.preview.reviewable_files.map(({ path }) => path));
  const ocrReasons = new Map(ocr.preview.excluded_files.map(({ path, exclude_reason }) => [path, exclude_reason]));
  const from = new Map(changed.flatMap((path) => (path.from === undefined ? [] : [[path.path, path.from] as const])));
  const ocrRule = new Map<string, string>();
  for (const group of ocr.rules?.groups ?? []) for (const path of group.files) ocrRule.set(path, group.rule.trim());

  const view = (path: string): FileView => {
    const renamedFrom = from.get(path);
    const ocrReason = ocrReasons.get(path);
    const trunkrReason = trunkr.leftOut.get(path);
    return {
      path,
      ...(renamedFrom === undefined ? {} : { from: renamedFrom }),
      ...(trunkrReason === undefined ? {} : { trunkrReason }),
      ...(ocrReason === undefined ? {} : { ocrReason }),
      ignoredByHeadRoot: trunkr.ignoredByHeadRoot.has(path),
    };
  };

  const differences: Difference[] = [];
  const ruleMismatches: RuleMismatch[] = [];
  for (const path of [...new Set([...trunkrSelected, ...ocrSelected])].sort()) {
    const file = view(path);
    if (trunkrSelected.has(path) && ocrSelected.has(path)) {
      const mine = trunkr.rules.get(path);
      const theirs = ocrRule.get(path);
      if (mine && theirs === mine.text.trim()) continue;
      const trunkrRule = mine?.name ?? "no rule";
      const ocrName = theirs === undefined ? "no rule" : (ruleNames.get(theirs) ?? "an unknown rule");
      const deviation = approvedDeviations.find((candidate) => candidate.rule(file, trunkrRule, ocrName, trunkr.ruleOrder))?.id ?? null;
      ruleMismatches.push({ path, trunkrRule, ocrRule: ocrName, deviation, category: `${trunkrRule} vs ${ocrName}` });
      continue;
    }
    const direction: Direction = trunkrSelected.has(path) ? "trunkr only" : "OCR only";
    const deviation = approvedDeviations.find((candidate) => candidate.selection(file, direction))?.id ?? null;
    const category = direction === "trunkr only" ? `trunkr only (OCR: ${file.ocrReason ?? "not listed"})` : `OCR only (trunkr: ${file.trunkrReason ?? "not listed"})`;
    differences.push({
      path,
      direction,
      ...(file.trunkrReason === undefined ? {} : { trunkrReason: file.trunkrReason }),
      ...(file.ocrReason === undefined ? {} : { ocrReason: file.ocrReason }),
      deviation,
      category,
    });
  }
  const secretInclusions = trunkr.selected.filter((path) => isSecretPath(path) || isSecretPath(from.get(path) ?? ""));
  return { differences, ruleMismatches, secretInclusions, counts: { changed: changed.length, trunkrSelected: trunkrSelected.size, ocrSelected: ocrSelected.size } };
}

/** The rule.json trunkr's packs produce at a policy commit, in the shape OCR's `--rule` reads. */
export function ruleFile(policy: Policy): { include: string[]; exclude: string[]; rules: { path: string; rule: string }[] } {
  return { include: policy.include, exclude: policy.exclude, rules: policy.rules.map(({ path, text }) => ({ path, rule: text })) };
}

/** The subset of `paths` that the root `.gitignore` at `commit` ignores, the only one OCR reads. */
async function ignoredByRootGitignore(store: string, commit: string, paths: string[]): Promise<Set<string>> {
  const options = { cwd: store, env: { GIT_DIR: store } };
  const listing = (await git(["ls-tree", "--format=%(objectmode) %(objectname)", commit, "--", ".gitignore"], options)).trim();
  const [mode, object] = listing.split(" ");
  if (!object || (mode !== "100644" && mode !== "100755") || paths.length === 0) return new Set();
  const workTree = await mkdtemp(`${tmpdir()}/trunkr-gate-ignore-`);
  try {
    await writeFile(`${workTree}/.gitignore`, await gitBytes(["cat-file", "blob", object], options));
    const output = await git(["-c", "core.excludesFile=/dev/null", "--work-tree", workTree, "check-ignore", "--no-index", "-z", "--stdin"], {
      ...options,
      // A leading "./" stops a name being read as pathspec magic.
      input: paths.map((path) => `./${path}\0`).join(""),
      allowExit: [1],
    });
    return new Set(output.split("\0").filter(Boolean).map((path) => path.replace(/^\.\//, "")));
  } finally {
    await rm(workTree, { recursive: true, force: true });
  }
}

/** Runs trunkr's selector and rules on a snapshot held in `store`, policy from the snapshot's base. */
async function trunkrSide(snapshot: GateSnapshot, store: string): Promise<{ change: Change; policy: Policy; side: TrunkrSide }> {
  const options = { cwd: store, env: { GIT_DIR: store, GIT_ATTR_SOURCE: snapshot.base } };
  const mergeBase = (await git(["merge-base", snapshot.base, snapshot.head], options)).trim();
  const change: Change = {
    repo: snapshot.repo,
    checkout: null,
    policyCommit: snapshot.base,
    base: snapshot.base,
    head: snapshot.head,
    mergeBase,
    paths: await changedPaths(mergeBase, snapshot.head, options),
    text: { body: "", origin: "unavailable" },
    git: { GIT_DIR: store, GIT_ATTR_SOURCE: snapshot.base },
  };
  const policy = await loadPolicy(change);
  const selection = await select(change, policy);
  const rules = await resolveRules(policy, selection);
  const present = change.paths.filter(({ status }) => status !== "D").map(({ path }) => path);
  return {
    change,
    policy,
    side: {
      selected: selection.selected.map(({ path }) => path),
      leftOut: new Map(selection.leftOut.map(({ path, reason }) => [path, reason])),
      ignoredByHeadRoot: await ignoredByRootGitignore(store, snapshot.head, present),
      rules: rules.perFile,
      ruleOrder: policy.rules,
    },
  };
}

export type OcrCommand = { argv: string[]; env: Record<string, string>; ocrHomeWasEmpty: boolean; checkoutHadOcrDir: boolean };
export type OcrRecord = { binary: { version: string; sha256: string }; checkout: string; ruleFile: { path: string; sha256: string }; commands: OcrCommand[] };

const rulePathsPerCall = 200;

export const sha256 = (data: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex");

const exists = (path: string) => lstat(path).then(() => true, () => false);

/**
 * Runs `ocr delegate preview` and `ocr delegate rule` in range mode against a controlled checkout:
 * a shared clone of `store` with nothing checked out, so no `.opencodereview` can exist. Each
 * command gets its own fresh, empty, absolute OCR_HOME, which is also its HOME.
 */
async function ocrSide(input: {
  snapshot: GateSnapshot;
  store: string;
  ocr: Ocr;
  dir: string;
  rules: ReturnType<typeof ruleFile>;
  rulePaths: (preview: OcrPreview) => string[];
  env: Record<string, string>;
  /** Called with the record as soon as it exists, so a failed run still reports what it ran. */
  started: (record: OcrRecord) => void;
}): Promise<{ preview: OcrPreview; rules: OcrRules | null; record: OcrRecord }> {
  const { snapshot, store, ocr, dir, env } = input;
  const checkout = `${dir}/checkout`;
  await git(["clone", "-q", "--no-checkout", "--shared", store, checkout], { cwd: dir });
  const rulePath = `${dir}/rule.json`;
  const ruleText = `${JSON.stringify(input.rules, null, 2)}\n`;
  await writeFile(rulePath, ruleText);
  const record: OcrRecord = { binary: { version: ocr.version, sha256: ocr.sha256 }, checkout, ruleFile: { path: rulePath, sha256: sha256(ruleText) }, commands: [] };
  input.started(record);
  const range = ["--repo", checkout, "--rule", rulePath, "--from", snapshot.base, "--to", snapshot.head, "--format", "json"];

  const runOcr = async (args: string[]): Promise<unknown> => {
    const home = await mkdtemp(`${dir}/ocr-home-`);
    const commandEnv = {
      PATH: env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OCR_HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    const command: OcrCommand = {
      argv: [ocr.path, ...args],
      env: commandEnv,
      ocrHomeWasEmpty: (await readdir(home)).length === 0,
      checkoutHadOcrDir: await exists(`${checkout}/.opencodereview`),
    };
    record.commands.push(command);
    if (!command.ocrHomeWasEmpty || command.checkoutHadOcrDir) throw new Error("OCR's home or checkout isn't clean");
    const child = Bun.spawn(command.argv, { cwd: dir, env: commandEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`ocr ${args.slice(0, 2).join(" ")} failed (${code}): ${stderr.trim()}`);
    return JSON.parse(stdout);
  };

  const preview = (await runOcr(["delegate", "preview", ...range])) as OcrPreview;
  if (preview.mode !== "range") throw new Error(`ocr delegate preview ran in ${preview.mode} mode, not range mode`);
  const paths = input.rulePaths(preview);
  const groups: OcrRules["groups"] = [];
  for (let start = 0; start < paths.length; start += rulePathsPerCall) {
    const batch = (await runOcr(["delegate", "rule", ...range, "--", ...paths.slice(start, start + rulePathsPerCall)])) as OcrRules;
    groups.push(...batch.groups);
  }
  const rules = paths.length ? { groups } : null;
  return { preview, rules, record };
}

export type SnapshotResult =
  | ({ id: string; status: "compared"; ocr?: OcrRecord } & Comparison)
  | { id: string; status: "error"; error: string; ocr?: OcrRecord };

/**
 * Gates one snapshot: trunkr's side, then OCR's with the same rule.json, then the comparison. Any
 * failure makes the snapshot an error, which fails the gate. `workDir` holds the controlled
 * checkout and OCR homes, and is removed afterwards; `env` supplies PATH.
 */
export async function gateSnapshot(input: { snapshot: GateSnapshot; store: string; ocr: Ocr; workDir: string; env?: Record<string, string> }): Promise<SnapshotResult> {
  const { snapshot, store, ocr } = input;
  if (!input.workDir.startsWith("/")) throw new Error("workDir must be absolute, so OCR_HOME is");
  const dir = `${input.workDir}/${snapshot.id}`;
  let record: OcrRecord | undefined;
  try {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const { change, policy, side } = await trunkrSide(snapshot, store);
    const ocrResult = await ocrSide({
      snapshot,
      store,
      ocr,
      dir,
      rules: ruleFile(policy),
      rulePaths: (preview) => [...new Set([...side.selected, ...preview.reviewable_files.map(({ path }) => path)])].sort(),
      env: input.env ?? (process.env as Record<string, string>),
      started: (started) => {
        record = started;
      },
    });
    const ruleNames = new Map(policy.rules.map(({ name, text }) => [text.trim(), name]));
    const comparison = compare({ changed: change.paths, trunkr: side, ocr: ocrResult, ruleNames });
    return { id: snapshot.id, status: "compared", ocr: ocrResult.record, ...comparison };
  } catch (error) {
    return { id: snapshot.id, status: "error", error: (error as Error).message, ...(record ? { ocr: record } : {}) };
  } finally {
    await rm(`${dir}/checkout`, { recursive: true, force: true });
  }
}

/** Counts only: no paths, no PR text. This is what may leave the private corpus folder. */
export type GateSummary = {
  pass: boolean;
  snapshots: { total: number; compared: number; errors: number };
  approved: Record<string, number>;
  unapproved: Record<string, number>;
  approvedRuleMismatches: Record<string, number>;
  unapprovedRuleMismatches: Record<string, number>;
  secretInclusions: number;
};

export function summarize(results: SnapshotResult[]): GateSummary {
  const summary: GateSummary = {
    pass: false,
    snapshots: { total: results.length, compared: 0, errors: 0 },
    approved: {},
    unapproved: {},
    approvedRuleMismatches: {},
    unapprovedRuleMismatches: {},
    secretInclusions: 0,
  };
  const count = (into: Record<string, number>, key: string) => {
    into[key] = (into[key] ?? 0) + 1;
  };
  for (const result of results) {
    if (result.status === "error") {
      summary.snapshots.errors++;
      continue;
    }
    summary.snapshots.compared++;
    for (const difference of result.differences) {
      if (difference.deviation) count(summary.approved, difference.deviation);
      else count(summary.unapproved, difference.category);
    }
    for (const mismatch of result.ruleMismatches) {
      if (mismatch.deviation) count(summary.approvedRuleMismatches, mismatch.deviation);
      else count(summary.unapprovedRuleMismatches, mismatch.category);
    }
    summary.secretInclusions += result.secretInclusions.length;
  }
  summary.pass =
    summary.snapshots.total > 0 &&
    summary.snapshots.errors === 0 &&
    Object.keys(summary.unapproved).length === 0 &&
    Object.keys(summary.unapprovedRuleMismatches).length === 0 &&
    summary.secretInclusions === 0;
  return summary;
}

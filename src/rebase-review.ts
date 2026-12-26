import { dirname, resolve } from "node:path";
import { version } from "../package.json";
import type { Change } from "./change.ts";
import { actOn, withoutTriage, type FindingsState, type RebaseFallback, type RebaseTrigger } from "./findings.ts";
import type { GitRemote } from "./forge.ts";
import type { Outcome } from "./format.ts";
import { changedPaths, git, gitBytes, gitPrefix, type GitOptions } from "./git.ts";
import type { Policy } from "./policy.ts";
import { renderInteractionPrompts } from "./prompt.ts";
import { isGitHubSha } from "./pull-request.ts";
import { select, type Selection } from "./select.ts";
import { localVerdictPatch } from "./verdict-patch.ts";

export type PrReview = {
  mode: "full" | "scoped" | "no-app";
  version: string;
  settings: object;
  readonly baseline: FindingsState | "no-baseline" | "incomplete-baseline";
  remote?: () => GitRemote;
};

type Inputs = {
  policy: Policy;
  selection: Selection;
  engine: string;
  model: string | null;
  frequencyChecks: boolean;
  triageState: boolean;
};

async function configDigest({ policy, engine, model, frequencyChecks, triageState }: Inputs, settings: object) {
  // Hash the selection policy. The selected files and PR text belong to the change.
  const { stacks, include, exclude, gitignores, rules, context } = policy;
  const prompts = await Promise.all(["review", "verify", "recheck", "same", "walkthrough", "pi-system", "interaction", "interaction-verify"].map(name =>
    Bun.file(`${import.meta.dir}/../prompts/${name}.md`).text()));
  const data = JSON.stringify({
    engine, model, frequencyChecks, triageState, settings, stacks, include, exclude, gitignores, rules, context, prompts,
  });
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

async function previousMergeBase(previous: FindingsState, options: GitOptions, remote?: () => GitRemote) {
  if (!isGitHubSha(previous.head) || !isGitHubSha(previous.base)) throw new Error("invalid previous commits");
  const read = async () => (await git(["merge-base", previous.base, previous.head], options)).trim();
  try {
    return await read();
  } catch (error) {
    // A fresh Actions checkout usually lacks the head before a force push. Fetch objects only.
    if (!remote) throw error;
    const { url, env } = remote();
    await git(["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--", url, previous.head],
      { ...options, env: { ...options.env, ...env } });
    return read();
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
type Files = Map<string, string[]>;

/** Raw tree entries compare object IDs even when different bytes decode to the same patch text.
 * Disabling rename detection includes both the removed and added names. */
async function delta(from: string, to: string, options: GitOptions): Promise<Files> {
  const raw = await gitBytes(["diff-tree", "-r", "--raw", "-z", "--no-renames", "--no-abbrev",
    "--ignore-submodules=none", from, to, "--"], options);
  const fields = utf8.decode(raw).split("\0");
  const files: Files = new Map();
  for (let i = 0; i < fields.length - 1; i += 2) {
    const [, , old, next] = fields[i]!.split(" ");
    const path = fields[i + 1];
    if (!path || !isGitHubSha(old) || !isGitHubSha(next)) throw new Error("invalid tree diff");
    files.set(path, [old, next].filter(oid => !/^0+$/.test(oid)));
  }
  return files;
}

const extensions = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".d.ts", ".json"];
// Record both ends of every link. The main side supplies the diff and the PR side scopes findings.
type Side = { files: Files; linked: Set<string> };
async function imports(source: Side, targets: Side, options: GitOptions) {
  if (!targets.files.size) return;
  for (const [path, objects] of source.files) {
    if (!/\.[cm]?[jt]sx?$/i.test(path)) continue;
    const loader = path.endsWith(".tsx") ? "tsx" : path.endsWith("ts") ? "ts" : "jsx";
    const scanner = new Bun.Transpiler({ loader });
    for (const object of objects) {
      // Bun's import scanner rejects hashbangs. Leave the line ending in place.
      const text = utf8.decode(await gitBytes(["cat-file", "blob", object], options)).replace(/^(\uFEFF?)#!.*/, "$1");
      const specifiers = new Set(scanner.scanImports(text).map(item => item.path));
      // Bun omits type-only imports and re-exports from its runtime dependency scan.
      for (const match of text.matchAll(/\bfrom\s*["']([^"'\n]+)["']/g)) specifiers.add(match[1]!);
      for (const specifier of specifiers) {
        if (!/^\.{1,2}(?:\/|$)/.test(specifier)) continue;
        const target = resolve("/", dirname(path), specifier).slice(1);
        const stem = target.replace(/\.[cm]?jsx?$/, "");
        for (const candidate of [target, ...extensions.flatMap(ext => [stem + ext, target + "/index" + ext])]) {
          if (!targets.files.has(candidate)) continue;
          source.linked.add(path);
          targets.linked.add(candidate);
        }
      }
    }
  }
}

function docs(path: string) {
  return path !== "docs/spec.md" && (/\.md$/i.test(path) || /^(docs|\.trunkr)\//.test(path));
}

type Metadata = Pick<FindingsState, "patch_id" | "trunkr_version" | "config_digest" | "rebase_triggers" | "rebase_fallback">;
export type Interaction = {
  previous: FindingsState;
  selection: Selection;
  scope: NonNullable<FindingsState["scope"]>;
  eligible: Set<string>;
  verifyContext: string;
  prompt: string;
};
type Decision = { metadata: Metadata; carried?: FindingsState; interaction?: Interaction };

class DeltaTooLarge extends Error {}

// Use the review tool's 50 KiB / 2,000-line limits per diff. Never send the tail of a partial diff.
async function scopedDiff(from: string, to: string, paths: string[], all: Files, options: GitOptions) {
  if (!paths.length) return "";
  // A literal git pathspec also matches descendants when a file becomes a directory.
  const included = new Set(paths);
  for (const path of all.keys()) {
    if (included.has(path)) continue;
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      if (included.has(path.slice(0, i))) throw new Error("ambiguous diff path");
    }
  }
  const limit = 50 * 1024;
  const bytes = await gitPrefix(["--literal-pathspecs", "diff", "--no-relative", "--no-ext-diff", "--no-textconv",
    "--no-color", "--text", "--no-renames", "--ignore-submodules=none", "-U3", from, to, "--", ...paths], options, limit + 1);
  if (bytes.length > limit) throw new DeltaTooLarge();
  const text = utf8.decode(bytes);
  if (text.trimEnd().split("\n").length > 2000) throw new DeltaTooLarge();
  if (text.includes("\0")) throw new Error("unusable review diff");
  return text;
}

async function interactionReview(change: Change, inputs: Inputs, previous: FindingsState, before: string,
  pr: Side, main: Side, triggers: RebaseTrigger[], options: GitOptions): Promise<Interaction> {
  const prDocs = [...pr.files.keys()].some(docs);
  const paths = await changedPaths(before, change.mergeBase, options);
  // docs/** includes plain text and other formats outside the usual source extensions.
  const policy = { ...inputs.policy, include: [...inputs.policy.include, "docs/**"] };
  const selection = prDocs ? await select(change, policy) : inputs.selection;
  const selected = await select({ ...change, mergeBase: before, head: change.mergeBase, paths, reviewDeletedFiles: true }, policy);
  const names = (items: Selection["selected"]) => items.flatMap(item => item.from ? [item.from, item.path] : [item.path]);
  // A changed review standard can expose interactions beyond the import graph.
  const includeCode = prDocs || triggers.includes("trunkr");
  const mainPaths = new Set(names(selected.selected));
  const files = [...main.files.keys()].filter(path => mainPaths.has(path) &&
    (main.linked.has(path) || docs(path) || (includeCode && path !== "docs/spec.md")));
  const prPaths = names(selection.selected);
  // Links can use a renamed file's old name, but findings sit on its new one.
  const overlapOnly = triggers.length === 1 && triggers[0] === "overlap";
  const eligible = new Set(selection.selected
    .filter(({ path, from }) => !overlapOnly || pr.linked.has(path) || (from && pr.linked.has(from)))
    .map(({ path }) => path));
  const prDiff = await scopedDiff(change.mergeBase, change.head, prPaths, pr.files, options);
  const mainDiff = await scopedDiff(before, change.mergeBase, files, main.files, options);
  return { previous, selection, scope: { triggers, files }, eligible, ...await renderInteractionPrompts(triggers, prDiff, mainDiff) };
}

/** Missing evidence always takes the normal review path. Keep whatever metadata was computed for the next run. */
export async function assessRebase(change: Change, pr: PrReview, inputs: Inputs, signal: AbortSignal): Promise<Decision> {
  const options = { cwd: change.git.GIT_DIR, signal, env: { ...change.git, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" } };
  const [patch, digest] = await Promise.all([
    localVerdictPatch(change.base, change.head, change.git.GIT_DIR, signal).catch(() => null),
    configDigest(inputs, pr.settings).catch(() => null),
  ]);
  const metadata: Metadata = {
    ...(patch && { patch_id: patch.patchId }), trunkr_version: pr.version || version, ...(digest && { config_digest: digest }),
  };
  signal.throwIfAborted();
  if (pr.mode === "full") return { metadata };
  const triggers: RebaseTrigger[] = [];
  const full = (rebase_fallback: RebaseFallback): Decision => ({
    metadata: { ...metadata, rebase_fallback, ...(triggers.length && { rebase_triggers: triggers }) },
  });
  if (pr.mode === "no-app") return full("no-app");
  const previous = pr.baseline;
  if (typeof previous === "string") return full(previous);
  if (previous.head === change.head) return full("same-head");
  if (!patch) return full("patch-unavailable");
  if (!digest) return full("config-unavailable");
  if (previous.patch_id && previous.patch_id !== patch.patchId) return full("patch-changed");
  // The shortest reason that fits: near GitHub's limit, a longer one could cost the new state its place.
  if (previous.partial) return full("no-baseline");
  if (!previous.config_digest || !previous.trunkr_version || !previous.patch_id) return full("incomplete-baseline");

  if (previous.trunkr_version !== metadata.trunkr_version || previous.config_digest !== digest) triggers.push("trunkr");
  let failure: RebaseFallback = "fetch-failed";
  try {
    const before = await previousMergeBase(previous, options, pr.remote);
    if (!isGitHubSha(before)) return full("fetch-failed");
    failure = "comparison-failed";
    const prSide: Side = { files: await delta(patch.mergeBase, change.head, options), linked: new Set() };
    const main: Side = { files: await delta(before, patch.mergeBase, options), linked: new Set() };
    for (const path of prSide.files.keys()) {
      if (main.files.has(path)) {
        prSide.linked.add(path);
        main.linked.add(path);
      }
    }
    if ([...prSide.files.keys(), ...main.files.keys()].some(docs)) triggers.unshift("docs");
    failure = "import-scan-failed";
    try {
      await imports(prSide, main, options);
      await imports(main, prSide, options);
    } finally {
      // Direct path overlap and any links already found survive a later scan failure.
      if (prSide.linked.size) triggers.unshift("overlap");
    }
    failure = "comparison-failed";
    const changed = await delta(previous.head, change.head, options);
    if (triggers.length) {
      // Interaction review preserves old anchors. Only a full review can place them again.
      if ([...previous.findings, ...(previous.compact_fixed ?? [])].some(item => changed.has(item.path))) {
        return full("finding-file-changed");
      }
      failure = "interaction-failed";
      const interaction = await interactionReview(change, inputs, previous, before, prSide, main, triggers, options);
      return { metadata: { ...metadata, rebase_triggers: triggers }, interaction };
    }
    if ([...prSide.files.keys()].some(path => changed.has(path))) return full("blob-mismatch");
    const { rebase_triggers: _, rebase_fallback: _fallback, scope: _scope, ...prior } = previous;
    return { metadata, carried: {
      ...prior, ...metadata, head: change.head, base: change.base, review: "carried", carried_from: previous.head,
      findings: prior.findings.map(withoutTriage),
    } };
  } catch (error) {
    signal.throwIfAborted();
    return full(error instanceof DeltaTooLarge ? "delta-too-large" : failure);
  }
}

export function carriedReview(state: FindingsState, engine: string, model: string | null): Outcome {
  const findings = state.findings.filter(item => item.status === "open" && (item.tier === "fix" || !item.answer));
  const { review_fallback } = state;
  return {
    status: "complete", reason: null, head: state.head, base: state.base, state, engine, model: review_fallback?.model ?? model,
    ...(review_fallback && { review_fallback }),
    findings, fix_count: findings.filter(actOn).length, fixed: [], since: null, score: null,
    verify_ran: false, dropped: 0, coverage: null, selection: null, snapshot: null, usage: [], timings: [],
  };
}

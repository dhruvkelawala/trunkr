import { dirname, resolve } from "node:path";
import { version } from "../package.json";
import type { Change } from "./change.ts";
import { actOn, type FindingsState, type RebaseTrigger } from "./findings.ts";
import type { GitRemote } from "./forge.ts";
import type { Outcome } from "./format.ts";
import { git, gitBytes, type GitOptions } from "./git.ts";
import type { Policy } from "./policy.ts";
import { isGitHubSha } from "./pull-request.ts";
import type { Selection } from "./select.ts";
import { localVerdictPatch } from "./verdict-patch.ts";

export type PrReview = {
  scoped: boolean;
  version: string;
  settings: object;
  readonly baseline: FindingsState | null;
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

async function configDigest({ policy, ...inputs }: Inputs, change: Change, settings: object) {
  // Commit IDs change on every rebase. Hash the effective inputs, never the rendered SHA lines or credentials.
  const { stacks, include, exclude, rules, context } = policy;
  const prompts = await Promise.all(["review", "verify", "walkthrough", "pi-system"].map(name =>
    Bun.file(`${import.meta.dir}/../prompts/${name}.md`).text()));
  const data = JSON.stringify({ ...inputs, settings, stacks, include, exclude, rules, context, prompts, text: change.text });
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
function references(path: string, specifier: string, targets: Files) {
  if (!/^\.{1,2}(?:\/|$)/.test(specifier)) return false;
  const target = resolve("/", dirname(path), specifier).slice(1);
  // Node-style .js specifiers in TypeScript can name a .ts source file.
  const stem = target.replace(/\.[cm]?jsx?$/, "");
  return targets.has(target) || extensions.some(ext => targets.has(stem + ext) || targets.has(target + "/index" + ext));
}

async function imports(files: Files, targets: Files, options: GitOptions) {
  if (!targets.size) return false;
  for (const [path, objects] of files) {
    if (!/\.[cm]?[jt]sx?$/i.test(path)) continue;
    const loader = path.endsWith(".tsx") ? "tsx" : path.endsWith("ts") ? "ts" : "jsx";
    const scanner = new Bun.Transpiler({ loader });
    for (const object of objects) {
      const source = utf8.decode(await gitBytes(["cat-file", "blob", object], options));
      if (scanner.scanImports(source).some(item => references(path, item.path, targets))) return true;
      // Bun omits type-only imports and re-exports from its runtime dependency scan.
      for (const match of source.matchAll(/\bfrom\s*["']([^"'\n]+)["']/g)) {
        if (references(path, match[1]!, targets)) return true;
      }
    }
  }
  return false;
}

function docs(path: string) {
  return path !== "docs/spec.md" && (/\.md$/i.test(path) || /^(docs|\.trunkr)\//.test(path));
}

type Metadata = Pick<FindingsState, "patch_id" | "trunkr_version" | "config_digest" | "rebase_triggers">;
type Decision = { metadata: Metadata; carried?: FindingsState };

/** Missing evidence always takes the normal review path. Keep whatever metadata was computed for the next run. */
export async function assessRebase(change: Change, pr: PrReview, inputs: Inputs, signal: AbortSignal): Promise<Decision> {
  const options = { cwd: change.git.GIT_DIR, signal, env: { ...change.git, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" } };
  const [patch, digest] = await Promise.all([
    localVerdictPatch(change.base, change.head, options).catch(() => null),
    configDigest(inputs, change, pr.settings).catch(() => null),
  ]);
  const metadata: Metadata = {
    ...(patch && { patch_id: patch.patchId }), trunkr_version: pr.version || version, ...(digest && { config_digest: digest }),
  };
  signal.throwIfAborted();
  const previous = pr.scoped && pr.baseline;
  if (!previous || !patch || !digest || !previous.config_digest || !previous.trunkr_version ||
      previous.patch_id !== patch.patchId) return { metadata };
  try {
    const before = await previousMergeBase(previous, options, pr.remote);
    if (!isGitHubSha(before)) return { metadata };
    const files = await delta(patch.mergeBase, change.head, options);
    const main = await delta(before, patch.mergeBase, options);
    const triggers: RebaseTrigger[] = [];
    if ([...files.keys()].some(path => main.has(path)) ||
        await imports(files, main, options) || await imports(main, files, options)) triggers.push("overlap");
    if ([...files.keys(), ...main.keys()].some(docs)) triggers.push("docs");
    if (previous.trunkr_version !== metadata.trunkr_version || previous.config_digest !== digest) triggers.push("trunkr");
    if (triggers.length) return { metadata: { ...metadata, rebase_triggers: triggers } };
    const changed = await delta(previous.head, change.head, options);
    if ([...files.keys()].some(path => changed.has(path))) return { metadata };
    const { rebase_triggers: _, ...prior } = previous;
    return { metadata, carried: { ...prior, ...metadata, head: change.head, base: change.base, review: "carried", carried_from: previous.head } };
  } catch {
    signal.throwIfAborted();
    return { metadata };
  }
}

export function carriedReview(state: FindingsState, engine: string, model: string | null): Outcome {
  const findings = state.findings.filter(item => item.status === "open" && (item.tier === "fix" || !item.answer));
  return {
    status: "complete", reason: null, head: state.head, base: state.base, state, engine, model,
    findings, fix_count: findings.filter(actOn).length, fixed: [], since: null, score: null,
    verify_ran: false, dropped: 0, coverage: null, selection: null, snapshot: null, usage: [], timings: [],
  };
}

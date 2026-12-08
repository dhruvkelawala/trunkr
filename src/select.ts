import type { Change, ChangedPath } from "./change.ts";
import { git, gitPrefix } from "./git.ts";
import { anyGlob } from "./glob.ts";
import type { Policy } from "./policy.ts";
import { isSetupPath } from "./rules.ts";
import { hasSupportedExtension, isDefaultExcluded, isSecretPath } from "./selection-tables.ts";

export type LeftOutReason =
  | "binary"
  | "secret path"
  | "user exclude"
  | "unsupported extension"
  | "default excluded path"
  | "deleted"
  | "gitignore";

export type LeftOut = { path: string; from?: string; reason: LeftOutReason };

export type Selection = { selected: ChangedPath[]; leftOut: LeftOut[] };

const sniffBytes = 8192;

/** Paths whose blob at `commit` has a NUL byte in its first 8 KB. */
async function binaryPaths(change: Change, commit: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const options = { cwd: change.git.GIT_DIR, env: { GIT_DIR: change.git.GIT_DIR, GIT_ATTR_SOURCE: change.git.GIT_ATTR_SOURCE } };
  const listing = await git(["cat-file", "--batch-check=%(objectname) %(objecttype)", "-z"], {
    ...options,
    input: paths.map((path) => `${commit}:${path}\0`).join(""),
  });
  const blobs = listing
    .split("\n")
    .slice(0, paths.length)
    .map((line, index) => ({ path: paths[index] as string, object: /^([0-9a-f]+) blob$/.exec(line)?.[1] }));
  const binary = new Set<string>();
  for (let start = 0; start < blobs.length; start += 16) {
    await Promise.all(
      blobs.slice(start, start + 16).map(async ({ path, object }) => {
        if (object && (await gitPrefix(["cat-file", "blob", object], options, sniffBytes)).includes(0)) binary.add(path);
      }),
    );
  }
  return binary;
}

/**
 * Decides which changed files are reviewed and why each other one is left out, reading every
 * policy input from the policy commit. Order: secret path, setup path (selects), deleted, binary, gitignore, user
 * exclude, user include (selects), unsupported extension, default excluded path.
 */
export async function select(change: Change, policy: Policy): Promise<Selection> {
  const present = change.paths.filter((path) => path.status !== "D").map((path) => path.path);
  const deleted = change.reviewDeletedFiles ? change.paths.filter(({ status }) => status === "D").map(({ path }) => path) : [];
  const [binary, deletedBinary, ignored] = await Promise.all([
    binaryPaths(change, change.head, present),
    binaryPaths(change, change.mergeBase, deleted),
    policy.ignored([...present, ...deleted]),
  ]);
  const userExcluded = anyGlob(policy.exclude, { ignoreCase: true });
  const userIncluded = anyGlob(policy.include, { ignoreCase: true });

  const reasonFor = (changed: ChangedPath): LeftOutReason | null => {
    const { path } = changed;
    if (isSecretPath(path) || (changed.from !== undefined && isSecretPath(changed.from))) return "secret path";
    if (isSetupPath(path) || (changed.from !== undefined && isSetupPath(changed.from))) return null;
    if (changed.status === "D" && !change.reviewDeletedFiles) return "deleted";
    if (binary.has(path) || deletedBinary.has(path)) return "binary";
    if (ignored.has(path)) return "gitignore";
    if (userExcluded(path)) return "user exclude";
    if (userIncluded(path)) return null;
    if (!hasSupportedExtension(path)) return "unsupported extension";
    if (isDefaultExcluded(path)) return "default excluded path";
    return null;
  };

  const selection: Selection = { selected: [], leftOut: [] };
  for (const changed of change.paths) {
    const reason = reasonFor(changed);
    if (reason === null) selection.selected.push(changed);
    else selection.leftOut.push({ path: changed.path, ...(changed.from === undefined ? {} : { from: changed.from }), reason });
  }
  return selection;
}

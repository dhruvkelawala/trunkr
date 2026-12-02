import type { Change, ChangedPath } from "./change.ts";
import { gitBytes } from "./git.ts";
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

/** Paths whose blob at `head` has a NUL byte in its first 8 KB. Attributes play no part. */
async function binaryPaths(change: Change, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const output = await gitBytes(["cat-file", "--batch", "-z"], {
    cwd: change.git.GIT_DIR,
    env: { GIT_DIR: change.git.GIT_DIR, GIT_ATTR_SOURCE: change.git.GIT_ATTR_SOURCE },
    input: paths.map((path) => `${change.head}:${path}\0`).join(""),
  });
  const binary = new Set<string>();
  let offset = 0;
  for (const path of paths) {
    const newline = output.indexOf(0x0a, offset);
    const header = /^[0-9a-f]+ ([a-z]+) (\d+)$/.exec(new TextDecoder().decode(output.subarray(offset, newline)));
    offset = newline + 1;
    if (!header) continue;
    const size = Number(header[2]);
    if (header[1] === "blob" && output.subarray(offset, offset + Math.min(size, sniffBytes)).includes(0)) binary.add(path);
    offset += size + 1;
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
  const [binary, ignored] = await Promise.all([binaryPaths(change, present), policy.ignored(present)]);
  const userExcluded = anyGlob(policy.exclude, { ignoreCase: true });
  const userIncluded = anyGlob(policy.include, { ignoreCase: true });

  const reasonFor = (changed: ChangedPath): LeftOutReason | null => {
    const { path } = changed;
    if (isSecretPath(path) || (changed.from !== undefined && isSecretPath(changed.from))) return "secret path";
    if (isSetupPath(path) || (changed.from !== undefined && isSetupPath(changed.from))) return null;
    if (changed.status === "D") return "deleted";
    if (binary.has(path)) return "binary";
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

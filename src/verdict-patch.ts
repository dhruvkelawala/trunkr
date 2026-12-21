import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { GitRemote } from "./forge.ts";
import { anyGlob } from "./glob.ts";
import { git, requireAttrSource, type GitOptions } from "./git.ts";
import { verifyConfig } from "./policy.ts";
import { isGitHubSha } from "./pull-request.ts";

const config = [
  "diff.relative=false", "diff.noprefix=false", "diff.interHunkContext=0",
  "diff.mnemonicPrefix=false", "diff.algorithm=myers", "diff.renames=true", "core.quotePath=true",
].flatMap(setting => ["-c", setting]);

/** Fetch objects only. Neither the index nor the working tree should ever contain PR code. */
export async function verdictPatch(cwd: string, remote: GitRemote, base: string, head: string, signal: AbortSignal) {
  if (!isGitHubSha(base) || !isGitHubSha(head)) throw new Error("invalid PR commits");
  await git([...config, "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", remote.url, base, head],
    { cwd, signal, env: remote.env });
  return localVerdictPatch(base, head, cwd, signal);
}

const probeIdentity = { GIT_AUTHOR_NAME: "trunkr", GIT_AUTHOR_EMAIL: "trunkr@localhost", GIT_COMMITTER_NAME: "trunkr", GIT_COMMITTER_EMAIL: "trunkr@localhost" };

/** The ship-verdict:v1 fingerprint, shared with PR review when objects are already local. */
export async function localVerdictPatch(base: string, head: string, cwd: string, signal: AbortSignal) {
  if (!isGitHubSha(base) || !isGitHubSha(head)) throw new Error("invalid PR commits");
  // Match rx's base-tip checkout without loading the PR checkout, its index
  // or its local diff settings. Attributes affect diff hunk headers.
  const objects = (await git(["rev-parse", "--path-format=absolute", "--git-path", "objects"], { cwd, signal })).trimEnd();
  if (!objects.startsWith("/") || /[\r\n]/.test(objects)) throw new Error("invalid git object directory");
  const dir = await mkdtemp(`${tmpdir()}/trunkr-patch-`);
  try {
    const bare = { cwd: dir, signal };
    await git(["init", "--bare", "--quiet", "--template="], bare);
    await writeFile(`${dir}/objects/info/alternates`, objects + "\n");
    // An older git silently ignores GIT_ATTR_SOURCE and would produce a fingerprint rx never matches.
    await requireAttrSource({ ...bare, env: { GIT_DIR: dir, ...probeIdentity } });
    return await fingerprint(base, head, { ...bare, env: { GIT_DIR: dir, GIT_ATTR_SOURCE: base, GIT_ATTR_NOSYSTEM: "1" } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function fingerprint(base: string, head: string, options: GitOptions) {
  const read = (...args: string[]) => git([...config, ...args], options);
  const mergeBase = (await read("merge-base", base, head)).trim();
  if (!isGitHubSha(mergeBase)) throw new Error("invalid merge base");
  // UTF-8 replacement decoding matches ship-verdict:v1 consumers, so distinct invalid bytes can share a patchId.
  const diff = await read("-c", "core.attributesFile=/dev/null", "diff", "--no-relative", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none",
    "--no-color", "--binary", "--full-index", "-U3", mergeBase, head);
  const patch = diff.split("\n").filter(line => !line.startsWith("index ")).join("\n");
  const patchId = new Bun.CryptoHasher("sha256").update(patch).digest("hex");
  return { mergeBase, patchId };
}

/** Compare the same protected paths on both sides of the live default tip. */
export async function verdictSetup(cwd: string, remote: GitRemote, base: string, head: string, recorded: string | undefined, signal: AbortSignal) {
  const { setupPaths } = await verifyConfig(base, { cwd, signal });
  const protectedPath = anyGlob([".github/**", ".trunkr/**", ...setupPaths]);
  async function changes(other: string) {
    const names = await git([...config, "diff", "--name-only", "--no-renames", "-z", "--ignore-submodules=none", base, other], { cwd, signal });
    return names.split("\0").filter(path => path && protectedPath(path));
  }
  const setup = await changes(head);
  if (!recorded || recorded === base) return { setup, changedOnBase: false };
  if (!isGitHubSha(recorded)) throw new Error("invalid verification base");
  await git([...config, "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", remote.url, recorded],
    { cwd, signal, env: remote.env });
  return { setup, changedOnBase: (await changes(recorded)).length > 0 };
}

import { constants } from "node:fs";
import { lstat, mkdir, open, readlink, rm } from "node:fs/promises";
import { StopReview, type Change, type ChangedPath, type ChangeSource } from "./change.ts";
import { git, gitBytes, requireAttrSource } from "./git.ts";

type IndexEntry = { mode: string; object: string; path: string; sparse?: boolean };

const decoder = new TextDecoder();
const snapshotIdentity = {
  GIT_AUTHOR_NAME: "trunkr",
  GIT_AUTHOR_EMAIL: "trunkr@localhost",
  GIT_COMMITTER_NAME: "trunkr",
  GIT_COMMITTER_EMAIL: "trunkr@localhost",
};

function nulSeparated(bytes: Uint8Array): string[] {
  return decoder.decode(bytes).split("\0").filter(Boolean);
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

/**
 * The user's work as a snapshot commit in a private bare repository under `runDir`. Their
 * `.git` is only read: no object, index, hook or config is written to it. Tracked paths only.
 */
export function localTree({ repo, runDir }: { repo: string; runDir: string }): ChangeSource {
  const privateDir = `${runDir}/git`;
  const indexFile = `${privateDir}/snapshot-index`;
  const env = { GIT_DIR: privateDir, GIT_INDEX_FILE: indexFile };
  let abandoned = false;
  let building: Promise<Change> | null = null;
  const stillWanted = () => {
    if (abandoned) throw new Error("the snapshot was abandoned");
  };
  const inRepo = (args: string[]) => gitBytes(["-c", "core.fsmonitor=false", ...args], { cwd: repo });
  const inPrivate = (args: string[], input?: string | Uint8Array) => {
    stillWanted();
    return git(args, { cwd: runDir, env: { ...env, ...snapshotIdentity }, ...(input === undefined ? {} : { input }) });
  };

  async function snapshotObject(entry: IndexEntry): Promise<IndexEntry | null> {
    if (entry.mode === "160000" || entry.sparse) return entry;
    const path = `${repo}/${entry.path}`;
    let stats;
    try {
      stats = await lstat(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return null;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      const target = await readlink(path);
      const object = (await inPrivate(["hash-object", "-w", "--no-filters", "--stdin"], target)).trim();
      return { mode: "120000", object, path: entry.path };
    }
    if (!stats.isFile()) return null;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytes: Uint8Array;
    try {
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
    const object = (await inPrivate(["hash-object", "-w", "--no-filters", "--stdin"], bytes)).trim();
    return { mode: stats.mode & 0o100 ? "100755" : "100644", object, path: entry.path };
  }

  async function trackedEntries(): Promise<IndexEntry[]> {
    return nulSeparated(await inRepo(["ls-files", "-z", "-t", "--stage"])).map((line) => {
      const tab = line.indexOf("\t");
      const [tag = "", mode = "", object = ""] = line.slice(0, tab).split(" ");
      return { mode, object, path: line.slice(tab + 1), sparse: tag === "S" };
    });
  }

  async function changedPaths(from: string, to: string, policy: string): Promise<ChangedPath[]> {
    const diff = (format: string) =>
      gitBytes(["diff-tree", "-r", "-z", "-M", format, from, to], { cwd: runDir, env: { ...env, GIT_ATTR_SOURCE: policy } });
    const counts = new Map<string, [number | null, number | null]>();
    const numstat = nulSeparated(await diff("--numstat"));
    for (let index = 0; index < numstat.length; index++) {
      const [added = "-", removed = "-", path = ""] = (numstat[index] as string).split("\t");
      // A rename's line is "added<TAB>removed<TAB>", then its old and new paths.
      const key = path === "" ? (numstat[(index += 2)] as string) : path;
      counts.set(key, [added === "-" ? null : Number(added), removed === "-" ? null : Number(removed)]);
    }
    const statuses = nulSeparated(await diff("--name-status"));
    const paths: ChangedPath[] = [];
    for (let index = 0; index < statuses.length; ) {
      const status = (statuses[index++] as string)[0] as ChangedPath["status"];
      const renamedFrom = status === "R" ? (statuses[index++] as string) : undefined;
      const path = statuses[index++] as string;
      const [added, removed] = counts.get(path) ?? [null, null];
      paths.push({ path, status, added, removed, ...(renamedFrom === undefined ? {} : { from: renamedFrom }) });
    }
    return paths;
  }

  async function build(): Promise<Change> {
    if ((await inRepo(["ls-files", "-u", "-z"])).length > 0) throw new StopReview("resolve conflicts first");

    stillWanted();
    await mkdir(runDir, { recursive: true });
    await git(["init", "-q", "--bare", "--initial-branch=trunkr", privateDir], { cwd: runDir });
    await inPrivate(["config", "core.hooksPath", "/dev/null"]);
    stillWanted();
    await requireAttrSource({ cwd: runDir, env: { ...env, ...snapshotIdentity } });
    try {
      await inPrivate(["fetch", "-q", "--no-tags", repo, "+HEAD:refs/trunkr/head", "+refs/remotes/origin/main:refs/trunkr/base"]);
    } catch (error) {
      throw new Error(`could not read HEAD and origin/main from ${repo}: ${(error as Error).message}`);
    }
    const head = (await inPrivate(["rev-parse", "--verify", "refs/trunkr/head^{commit}"])).trim();
    const base = (await inPrivate(["rev-parse", "--verify", "refs/trunkr/base^{commit}"])).trim();

    const entries: IndexEntry[] = [];
    const tracked = await trackedEntries();
    for (let start = 0; start < tracked.length; start += 16) {
      const batch = await Promise.all(tracked.slice(start, start + 16).map(snapshotObject));
      for (const entry of batch) if (entry) entries.push(entry);
    }
    await inPrivate(["update-index", "-z", "--index-info"], entries.map((e) => `${e.mode} ${e.object}\t${e.path}\0`).join(""));
    const tree = (await inPrivate(["write-tree"])).trim();
    const snapshot = (await inPrivate(["commit-tree", tree, "-p", head, "-m", "trunkr snapshot"])).trim();
    const mergeBase = (await inPrivate(["merge-base", base, snapshot])).trim();

    return {
      repo,
      policyCommit: base,
      base,
      head: snapshot,
      mergeBase,
      paths: await changedPaths(mergeBase, snapshot, base),
      text: { body: "", origin: "unavailable" },
      git: { GIT_DIR: privateDir, GIT_ATTR_SOURCE: base, GIT_INDEX_FILE: indexFile, GIT_WORK_TREE: repo },
    };
  }

  return {
    resolve() {
      building = build();
      return building;
    },
    async dispose() {
      abandoned = true;
      await building?.catch(() => {});
      await rm(privateDir, { recursive: true, force: true });
    },
  };
}

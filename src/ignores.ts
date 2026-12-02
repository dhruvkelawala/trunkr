import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { git, gitBytes } from "./git.ts";

/** False for a tree path that could land outside a directory it is written under, or inside a `.git`. */
export function isPlainTreePath(path: string): boolean {
  return !path.split("/").some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git");
}

export type Ignores = {
  /** The paths git would ignore. A directory is passed with a trailing `/`. */
  ignored(paths: string[]): Promise<Set<string>>;
};

async function readOrEmpty(path: string): Promise<string> {
  try {
    return new TextDecoder().decode(await readFile(path));
  } catch {
    return "";
  }
}

/** The excludes file git would use: the repo's core.excludesFile, then ~/.gitconfig's, then XDG's. Relative to the repo's top level. */
async function globalExcludesFile(repo: string): Promise<string | null> {
  const home = process.env.HOME;
  const xdg = process.env.XDG_CONFIG_HOME || (home ? `${home}/.config` : null);
  const lookup = async (scope: string[]) =>
    (await git(["-c", "core.fsmonitor=false", "config", ...scope, "--type=path", "--get", "core.excludesFile"], { cwd: repo, allowExit: [1] })).trim();
  const candidates = [[], ...(home ? [["--file", `${home}/.gitconfig`]] : []), ...(xdg ? [["--file", `${xdg}/git/config`]] : [])];
  for (const scope of candidates) {
    if (scope[1] && !(await Bun.file(scope[1]).exists())) continue;
    const value = await lookup(scope);
    if (value) return value;
  }
  return xdg ? `${xdg}/git/ignore` : null;
}

/**
 * Ignore rules for untracked paths, matched by git itself. origin/main's `.gitignore` blobs (nested
 * ones included) decide first; the user's global excludes and `.git/info/exclude` can only remove
 * more. The working tree's own `.gitignore` files are never read, so a change can't hide its files.
 */
export async function loadIgnores({ repo, privateDir, policyCommit }: { repo: string; privateDir: string; policyCommit: string }): Promise<Ignores> {
  const env = { GIT_DIR: privateDir };
  const policyTree = `${privateDir}/policy-ignores`;
  const emptyTree = `${privateDir}/empty-tree`;
  const userExcludes = `${privateDir}/user-excludes`;
  await mkdir(policyTree, { recursive: true });
  await mkdir(emptyTree, { recursive: true });
  await mkdir(`${privateDir}/info`, { recursive: true });
  await writeFile(`${privateDir}/info/exclude`, "");

  const listing = new TextDecoder().decode(await gitBytes(["ls-tree", "-r", "-z", policyCommit], { cwd: privateDir, env }));
  for (const line of listing.split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t");
    const [mode = "", , object = ""] = line.slice(0, tab).split(" ");
    const path = line.slice(tab + 1);
    if (!/^100(644|755)$/.test(mode) || !(path === ".gitignore" || path.endsWith("/.gitignore"))) continue;
    if (!isPlainTreePath(path)) continue;
    await mkdir(`${policyTree}/${path}`.replace(/\/[^/]*$/, ""), { recursive: true });
    await writeFile(`${policyTree}/${path}`, await gitBytes(["cat-file", "blob", object], { cwd: privateDir, env }));
  }

  const configured = await globalExcludesFile(repo);
  const global = configured ? resolve(repo, configured) : null;
  const infoExclude = (await git(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], { cwd: repo })).trim();
  await writeFile(userExcludes, `${global ? await readOrEmpty(global) : ""}\n${await readOrEmpty(infoExclude)}\n`);

  const match = async (paths: string[], workTree: string, excludesFile: string) => {
    const output = await git(["-c", `core.excludesFile=${excludesFile}`, "check-ignore", "--no-index", "--stdin", "-z"], {
      cwd: privateDir,
      env: { ...env, GIT_WORK_TREE: workTree },
      // check-ignore reads each name as a pathspec; a leading "./" stops ":(...)" being read as magic.
      input: paths.map((path) => `./${path}\0`).join(""),
      allowExit: [1],
    });
    return output.split("\0").filter(Boolean).map((path) => path.replace(/^\.\//, ""));
  };

  return {
    async ignored(paths) {
      if (paths.length === 0) return new Set();
      return new Set([...(await match(paths, policyTree, "/dev/null")), ...(await match(paths, emptyTree, userExcludes))]);
    },
  };
}

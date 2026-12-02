import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Change } from "./change.ts";
import { git, gitBytes } from "./git.ts";

const configPath = ".trunkr/config.json";

export type RepoRule = { path: string; rule: string };

/** Everything the selector and rules read, all of it from the policy commit. */
export type Policy = {
  commit: string;
  include: string[];
  exclude: string[];
  /** The subset of `paths` that the policy commit's `.gitignore` files ignore. */
  ignored(paths: string[]): Promise<Set<string>>;
};

/** A policy file at the policy commit that trunkr can't use. The review fails soft and names it. */
export class PolicyError extends Error {
  override name = "PolicyError";
}

type RepoConfig = { stacks?: string[]; include: string[]; exclude: string[]; rules: RepoRule[] };

type TreeEntry = { mode: string; object: string; path: string };

function stringList(value: unknown, field: string, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new PolicyError(`${where}: "${field}" must be a list of strings`);
  }
  return value;
}

function parseConfig(text: string, where: string): RepoConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PolicyError(`${where} is not valid JSON`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new PolicyError(`${where} must be a JSON object`);
  const config = raw as Record<string, unknown>;
  const rules = config.rules ?? [];
  if (!Array.isArray(rules) || rules.some((rule) => typeof rule?.path !== "string" || typeof rule?.rule !== "string")) {
    throw new PolicyError(`${where}: each rule needs a "path" and a "rule" string`);
  }
  return {
    ...(config.stacks === undefined ? {} : { stacks: stringList(config.stacks, "stacks", where) }),
    include: stringList(config.include, "include", where),
    exclude: stringList(config.exclude, "exclude", where),
    rules: rules.map(({ path, rule }: RepoRule) => ({ path, rule })),
  };
}

/** Reads the policy commit's `.trunkr/config.json` and `.gitignore` files. Nothing comes from the head or the working tree. */
export async function loadPolicy(change: Change): Promise<Policy> {
  const commit = change.policyCommit;
  const options = { cwd: change.git.GIT_DIR, env: { GIT_DIR: change.git.GIT_DIR } };
  const tree: TreeEntry[] = new TextDecoder()
    .decode(await gitBytes(["ls-tree", "-r", "-z", "--full-tree", commit], options))
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const [mode = "", , object = ""] = line.slice(0, tab).split(" ");
      return { mode, object, path: line.slice(tab + 1) };
    });
  const blob = (entry: TreeEntry) => gitBytes(["cat-file", "blob", entry.object], options);
  const regular = (entry: TreeEntry) => entry.mode === "100644" || entry.mode === "100755";

  const configEntry = tree.find((entry) => entry.path === configPath && regular(entry));
  const where = `${configPath} at ${commit.slice(0, 12)}`;
  const config = configEntry ? parseConfig(new TextDecoder().decode(await blob(configEntry)), where) : null;
  const gitignores = tree.filter((entry) => regular(entry) && (entry.path === ".gitignore" || entry.path.endsWith("/.gitignore")));

  return {
    commit,
    include: config?.include ?? [],
    exclude: config?.exclude ?? [],
    async ignored(paths) {
      if (paths.length === 0 || gitignores.length === 0) return new Set();
      const workTree = await mkdtemp(`${tmpdir()}/trunkr-policy-`);
      try {
        for (const entry of gitignores) {
          const file = `${workTree}/${entry.path}`;
          await mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
          await writeFile(file, await blob(entry));
        }
        const output = await git(
          ["-c", "core.excludesFile=/dev/null", "--work-tree", workTree, "check-ignore", "--no-index", "-z", "--stdin"],
          { ...options, input: paths.map((path) => `${path}\0`).join(""), allowExit: [1] },
        );
        return new Set(output.split("\0").filter(Boolean));
      } finally {
        await rm(workTree, { recursive: true, force: true });
      }
    },
  };
}

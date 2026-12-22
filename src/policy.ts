import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Change } from "./change.ts";
import { git, gitBytes, type GitOptions } from "./git.ts";
import { isPlainTreePath } from "./ignores.ts";
import { assemble, type NamedRule } from "./rules.ts";

const configPath = ".trunkr/config.json";

export type RepoRule = { path: string; rule: string };

const contextFiles = [".trunkr/context.md", "CLAUDE.md", "AGENTS.md"];

/** Everything the selector and rules read, all of it from the policy commit. */
export type Policy = {
  commit: string;
  stacks: string[];
  /** Include and exclude globs from the repo's config and its packs, matched without regard to case. */
  include: string[];
  exclude: string[];
  /** Every rule in first-match order: the repo's, then its stack packs', then base's. */
  rules: NamedRule[];
  /** `.trunkr/context.md`, `CLAUDE.md` and `AGENTS.md`, each under its own heading. */
  context: string;
  /** Every regular .gitignore used by the selector, in tree order. */
  gitignores: { path: string; object: string }[];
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

function configObject(text: string, where: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PolicyError(`${where} is not valid JSON`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new PolicyError(`${where} must be a JSON object`);
  return raw as Record<string, unknown>;
}

function parseConfig(text: string, where: string): RepoConfig {
  const config = configObject(text, where);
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

const regular = (entry: TreeEntry) => entry.mode === "100644" || entry.mode === "100755";

async function policyTree(commit: string, options: GitOptions, ...paths: string[]): Promise<TreeEntry[]> {
  return new TextDecoder()
    .decode(await gitBytes(["ls-tree", "-r", "-z", "--full-tree", commit, "--", ...paths], options))
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const [mode = "", , object = ""] = line.slice(0, tab).split(" ");
      return { mode, object, path: line.slice(tab + 1) };
    });
}

/** Read only a regular file from the given commit, never a checkout or a symlink. */
export async function policyFile(commit: string, path: string, options: GitOptions) {
  if (!isPlainTreePath(path)) throw new PolicyError("invalid policy path");
  const entries = await policyTree(commit, options, ":(literal)" + path);
  const entry = entries.find(item => item.path === path && regular(item));
  if (!entry) throw new PolicyError(`${path} missing at ${commit.slice(0, 12)}`);
  return git(["cat-file", "blob", entry.object], options);
}

export async function verifyConfig(commit: string, options: GitOptions) {
  const where = `${configPath} at ${commit.slice(0, 12)}`;
  const { verify } = configObject(await policyFile(commit, configPath, options), where);
  if (!verify || typeof verify !== "object" || Array.isArray(verify)) throw new PolicyError(`${where}: missing verify object`);
  const { command, setupPaths, evidencePaths } = verify as Record<string, unknown>;
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) {
    throw new PolicyError(`${where}: verify.command must be a non-empty Bash command`);
  }
  function paths(value: unknown, field: string) {
    const patterns = stringList(value, field, where);
    if (patterns.some(path => !isPlainTreePath(path) || path.trim() !== path || /[\r\n\0]/.test(path))) {
      throw new PolicyError(`${where}: ${field} must contain repository-relative globs`);
    }
    return patterns;
  }
  return { command, setupPaths: paths(setupPaths, "verify.setupPaths"), evidencePaths: paths(evidencePaths, "verify.evidencePaths") };
}

/** Reads the policy commit's config, context, `.gitignore` files and tracked paths, and assembles its rules. Nothing comes from the head or the working tree. */
export async function loadPolicy(change: Change): Promise<Policy> {
  const commit = change.policyCommit;
  const options = { cwd: change.git.GIT_DIR, env: { GIT_DIR: change.git.GIT_DIR, GIT_ATTR_SOURCE: change.git.GIT_ATTR_SOURCE } };
  const tree = await policyTree(commit, options);
  const blob = (entry: TreeEntry) => gitBytes(["cat-file", "blob", entry.object], options);

  const configEntry = tree.find((entry) => entry.path === configPath && regular(entry));
  const where = `${configPath} at ${commit.slice(0, 12)}`;
  const config = configEntry ? parseConfig(new TextDecoder().decode(await blob(configEntry)), where) : null;
  const assembled = await assemble({
    ...(config?.stacks === undefined ? {} : { stacks: config.stacks }),
    include: config?.include ?? [],
    exclude: config?.exclude ?? [],
    rules: config?.rules ?? [],
    trackedPaths: tree.map((entry) => entry.path),
  });
  if ("unknown" in assembled) throw new PolicyError(`${where}: unknown stack ${assembled.unknown.join(", ")}`);
  const context: string[] = [];
  for (const path of contextFiles) {
    const entry = tree.find((candidate) => candidate.path === path && regular(candidate));
    if (entry) context.push(`From ${path}:\n\n${new TextDecoder().decode(await blob(entry)).trim()}`);
  }
  const gitignores = tree.filter(
    (entry) => regular(entry) && (entry.path === ".gitignore" || entry.path.endsWith("/.gitignore")) && isPlainTreePath(entry.path),
  );

  return {
    commit,
    stacks: assembled.stacks,
    include: assembled.include,
    exclude: assembled.exclude,
    rules: assembled.rules,
    context: context.join("\n\n"),
    gitignores: gitignores.map(({ path, object }) => ({ path, object })),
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
          // check-ignore reads each name as a pathspec; a leading "./" stops ":(...)" being read as magic.
          { ...options, input: paths.map((path) => `./${path}\0`).join(""), allowExit: [1] },
        );
        return new Set(output.split("\0").filter(Boolean).map((path) => path.replace(/^\.\//, "")));
      } finally {
        await rm(workTree, { recursive: true, force: true });
      }
    },
  };
}

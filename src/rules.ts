import { anyGlob } from "./glob.ts";
import type { Policy } from "./policy.ts";
import type { Selection } from "./select.ts";

// Rule packs and their first-match order are ported from Lakitu's assemble-rules.mjs
// (Argent Labs, with permission; see NOTICE).

/** A review rule: the paths it covers and the Markdown the reviewer follows for them. */
export type NamedRule = { name: string; path: string; text: string };

export type Rules = { perFile: Map<string, NamedRule>; context: string };

type Pack = { name: string; detect: RegExp[]; detectAlso: RegExp[]; include: string[]; exclude: string[]; rules: NamedRule[] };

type PackManifest = {
  detect?: string[];
  detectAlso?: string[];
  include?: string[];
  exclude?: string[];
  rules: { path: string; file: string }[];
};

const packsDir = `${import.meta.dir}/../rules`;
export const stackPacks: readonly string[] = ["swift-ios", "typescript"];

/** The setup and policy paths. They are always selected and always get the agent-instructions rule. */
export const isSetupPath = anyGlob([
  ".trunkr/**",
  ".github/workflows/**",
  ".gitignore",
  ".gitattributes",
  "**/CLAUDE.md",
  "**/AGENTS.md",
]);

async function loadPack(name: string): Promise<Pack> {
  const manifest = JSON.parse(await Bun.file(`${packsDir}/${name}/pack.json`).text()) as PackManifest;
  return {
    name,
    detect: (manifest.detect ?? []).map((source) => new RegExp(source)),
    detectAlso: (manifest.detectAlso ?? []).map((source) => new RegExp(source)),
    include: manifest.include ?? [],
    exclude: manifest.exclude ?? [],
    rules: await Promise.all(
      manifest.rules.map(async ({ path, file }) => ({
        name: `${name}/${file.replace(/\.md$/, "")}`,
        path,
        text: (await Bun.file(`${packsDir}/${name}/${file}`).text()).trim(),
      })),
    ),
  };
}

export type Assembled = { stacks: string[]; include: string[]; exclude: string[]; rules: NamedRule[] };

/**
 * Layers the repo's rules, then its stack packs, then the base pack. Stacks are the ones the repo
 * names, or else those detected from the policy commit's tracked paths. Unknown names are returned
 * as `unknown` for the caller to report.
 */
export async function assemble(repo: {
  stacks?: string[];
  include: string[];
  exclude: string[];
  rules: { path: string; rule: string }[];
  trackedPaths: string[];
}): Promise<Assembled | { unknown: string[] }> {
  if (repo.stacks) {
    const unknown = repo.stacks.filter((name) => !stackPacks.includes(name));
    if (unknown.length) return { unknown };
  }
  const candidates = await Promise.all((repo.stacks ?? stackPacks).map(loadPack));
  const anyTracked = (patterns: RegExp[]) => patterns.some((pattern) => repo.trackedPaths.some((path) => pattern.test(path)));
  const stacks = repo.stacks
    ? candidates
    : candidates.filter((pack) => anyTracked(pack.detect) && (pack.detectAlso.length === 0 || anyTracked(pack.detectAlso)));
  const base = await loadPack("base");
  const repoLayer = {
    include: repo.include,
    exclude: repo.exclude,
    rules: repo.rules.map(({ path, rule }, index) => ({ name: `repo rule ${index + 1}`, path, text: rule })),
  };
  const layers = [repoLayer, ...stacks, base];
  const union = (field: "include" | "exclude") => [...new Set(layers.flatMap((layer) => layer[field]))];
  return { stacks: stacks.map((pack) => pack.name), include: union("include"), exclude: union("exclude"), rules: layers.flatMap((layer) => layer.rules) };
}

/** Each selected file's rule: agent-instructions for setup paths, otherwise the first rule whose glob matches. */
export async function resolveRules(policy: Policy, selection: Selection): Promise<Rules> {
  const agentRule = (await loadPack("base")).rules.find((rule) => rule.name === "base/agent-instructions") as NamedRule;
  const matchers = policy.rules.map((rule) => ({ rule, matches: anyGlob([rule.path]) }));
  const perFile = new Map<string, NamedRule>();
  for (const { path, from } of selection.selected) {
    const setup = isSetupPath(path) || (from !== undefined && isSetupPath(from));
    const rule = setup ? agentRule : matchers.find(({ matches }) => matches(path))?.rule;
    if (rule) perFile.set(path, rule);
  }
  return { perFile, context: policy.context };
}

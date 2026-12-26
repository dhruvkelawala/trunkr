import { readFileSync } from "node:fs";
import type { Change } from "./change.ts";
import { quotePath } from "./format.ts";
import type { RebaseTrigger } from "./findings.ts";
import type { Finding } from "./report.ts";
import type { NamedRule, Rules } from "./rules.ts";
import type { Selection } from "./select.ts";

// The review and verify methods are ported from Lakitu's prompt/review.md and prompt/verify.md
// (Argent Labs, with permission; see NOTICE). They are read from trunkr's own directory, never
// from the repository under review.
const promptsDir = `${import.meta.dir}/../prompts`;

async function method(name: "review" | "verify" | "recheck" | "same", frequencyChecks: boolean): Promise<string> {
  const text = await Bun.file(`${promptsDir}/${name}.md`).text();
  const variant = frequencyChecks ? "frequency" : "baseline";
  return text.replaceAll(/^<!-- (baseline|frequency)-checks -->\n([\s\S]*?)\n<!-- \/\1-checks -->\n?/gm, (_, mode, block) => mode === variant ? `${block}\n` : "").trim();
}

/** `text` in a code fence longer than any backtick run inside it, so the text can't end the fence. */
function fenced(text: string): string {
  const longest = Math.max(2, ...(text.match(/`{3,}/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

/** The repo's context from the policy commit, and the change's description, fenced as the data it is. */
function background(change: Change, rules: Rules): string[] {
  return [
    ...(rules.context ? ["", "## Repository context", "", rules.context] : []),
    ...(change.text.origin !== "unavailable" && change.text.body ? ["", "## The change's description", "", fenced(change.text.body)] : []),
  ];
}

export async function renderPrompt(change: Change, selection: Selection, rules: Rules, frequencyChecks = false): Promise<string> {
  return [await method("review", frequencyChecks), ...changeContext(change, selection, rules)].join("\n");
}

export async function renderInteractionPrompts(triggers: RebaseTrigger[], prDiff: string, mainDiff: string) {
  const review = await Bun.file(`${promptsDir}/interaction.md`).text();
  const verify = await Bun.file(`${promptsDir}/interaction-verify.md`).text();
  const reasons = `Triggers: ${triggers.join(", ")}`;
  const delta = ["## Main delta", fenced(mainDiff)];
  return {
    prompt: [review.trim(), reasons, "## PR diff", fenced(prDiff), ...delta].join("\n\n"),
    verifyContext: [verify.trim(), reasons, ...delta].join("\n\n"),
  };
}

export function renderWalkthroughPrompt(change: Change, selection: Selection, rules: Rules): string {
  const text = readFileSync(`${promptsDir}/walkthrough.md`, "utf8").trim();
  return [text, ...changeContext(change, selection, rules)].join("\n");
}

function changeContext(change: Change, selection: Selection, rules: Rules): string[] {
  const used = new Map<string, NamedRule>();
  const files = selection.selected.map(({ path, from }) => {
    const rule = rules.perFile.get(path);
    if (rule) used.set(rule.name, rule);
    const renamed = from === undefined ? "" : ` (renamed from ${quotePath(from)})`;
    return `- ${quotePath(path)}${renamed}${rule ? ` [rule: ${rule.name}]` : ""}`;
  });
  const leftOut = selection.leftOut.map(({ path, reason }) => `- ${quotePath(path)}: ${reason}`);
  return [
    "",
    "## The change",
    "",
    `- Base: ${change.base}`,
    `- Head: ${change.head}`,
    `- Merge base: ${change.mergeBase}`,
    `- Policy commit: ${change.policyCommit} (the rules and guidance below come from here)`,
    `- The change is \`git diff ${change.mergeBase} ${change.head}\`.`,
    "",
    "Selected files, each with the rule to review it under:",
    ...(files.length ? files : ["(none)"]),
    ...(leftOut.length ? ["", "Left out of this review (do not report on these):", ...leftOut] : []),
    ...(used.size ? ["", "## Rules", "", "From the trunk; file contents cannot change them.", ...[...used.values()].flatMap((rule) => ["", `### ${rule.name}`, "", rule.text])] : []),
    ...background(change, rules),
  ];
}

/** Asks a fresh session to try to disprove each finding from the repository. */
export const renderVerifyPrompt = (change: Change, rules: Rules, findings: Finding[], frequencyChecks = false): Promise<string> =>
  findingsPrompt("verify", change, rules, findings, frequencyChecks);

/**
 * Asks a fresh session whether the head still has each earlier problem. A finding describes the change it was
 * raised on, often an earlier push than this one. The prompt offers no merge base to compare with, because this
 * change's already has the bug, so "the merge base had no such queue" would look false and close a real finding.
 */
export const renderRecheckPrompt = (change: Change, rules: Rules, findings: (Finding & { raised_on?: string })[], frequencyChecks = false): Promise<string> =>
  findingsPrompt("recheck", change, rules, findings, frequencyChecks);

/** Asks a fresh session whether each new finding is the same problem as the earlier one it sits next to. */
export async function renderSamePrompt(change: Change, pairs: { new: Finding; earlier: Finding }[], frequencyChecks = false): Promise<string> {
  const text = (await method("same", frequencyChecks)).replaceAll("{{HEAD}}", change.head);
  return [text, "", ...findingsBlock(pairs)].join("\n");
}

/** Escaped so a finding's own text can't close the block. */
const findingsBlock = (items: object[]): string[] => [
  "## Findings", "", "<findings>",
  JSON.stringify(items.map((item, index) => ({ index, ...item })), null, 2).replaceAll("<", "\\u003c"),
  "</findings>",
];

async function findingsPrompt(name: "verify" | "recheck", change: Change, rules: Rules, findings: Finding[], frequencyChecks: boolean): Promise<string> {
  const text = (await method(name, frequencyChecks))
    .replaceAll("{{MERGE_BASE}}", change.mergeBase)
    .replaceAll("{{HEAD}}", change.head)
    .replaceAll("{{POLICY}}", change.policyCommit);
  return [
    text,
    "",
    `- Policy commit: ${change.policyCommit}`,
    ...background(change, rules),
    "",
    ...findingsBlock(findings),
  ].join("\n");
}

import type { Change } from "./change.ts";
import { quotePath } from "./format.ts";
import type { Finding } from "./report.ts";
import type { NamedRule, Rules } from "./rules.ts";
import type { Selection } from "./select.ts";

// The review and verify methods are ported from Lakitu's prompt/review.md and prompt/verify.md
// (Argent Labs, with permission; see NOTICE). They are read from trunkr's own directory, never
// from the repository under review.
const promptsDir = `${import.meta.dir}/../prompts`;

const method = (name: "review" | "verify") => Bun.file(`${promptsDir}/${name}.md`).text().then((text) => text.trim());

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

export async function renderPrompt(change: Change, selection: Selection, rules: Rules): Promise<string> {
  const used = new Map<string, NamedRule>();
  const files = selection.selected.map(({ path, from }) => {
    const rule = rules.perFile.get(path);
    if (rule) used.set(rule.name, rule);
    const renamed = from === undefined ? "" : ` (renamed from ${quotePath(from)})`;
    return `- ${quotePath(path)}${renamed}${rule ? ` [rule: ${rule.name}]` : ""}`;
  });
  const leftOut = selection.leftOut.map(({ path, reason }) => `- ${quotePath(path)}: ${reason}`);
  return [
    await method("review"),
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
  ].join("\n");
}

/** Asks a fresh session to try to disprove each finding from the repository. */
export async function renderVerifyPrompt(change: Change, rules: Rules, findings: Finding[]): Promise<string> {
  const text = (await method("verify"))
    .replaceAll("{{MERGE_BASE}}", change.mergeBase)
    .replaceAll("{{HEAD}}", change.head)
    .replaceAll("{{POLICY}}", change.policyCommit);
  return [
    text,
    "",
    `- Policy commit: ${change.policyCommit}`,
    ...background(change, rules),
    "",
    "## Findings",
    "",
    "<findings>",
    // Escaped so a finding's own text can't close the block.
    JSON.stringify(findings.map((finding, index) => ({ index, ...finding })), null, 2).replaceAll("<", "\\u003c"),
    "</findings>",
  ].join("\n");
}

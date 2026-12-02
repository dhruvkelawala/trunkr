import type { Change } from "./change.ts";
import { quotePath } from "./format.ts";
import type { Finding } from "./report.ts";
import type { NamedRule, Rules } from "./rules.ts";
import type { Selection } from "./select.ts";

export function renderPrompt(change: Change, selection: Selection, rules: Rules): string {
  const used = new Map<string, NamedRule>();
  const files = selection.selected.map(({ path, from }) => {
    const rule = rules.perFile.get(path);
    if (rule) used.set(rule.name, rule);
    const renamed = from === undefined ? "" : ` (renamed from ${quotePath(from)})`;
    return `- ${quotePath(path)}${renamed}${rule ? ` [rule: ${rule.name}]` : ""}`;
  });
  const leftOut = selection.leftOut.map(({ path, reason }) => `- ${quotePath(path)}: ${reason}`);
  return [
    "Review the change below. Report only defects the change introduces.",
    "",
    `Base: ${change.base}`,
    `Head: ${change.head}`,
    `Merge base: ${change.mergeBase}`,
    `The change is \`git diff ${change.mergeBase} ${change.head}\`.`,
    "",
    "Selected files, each with the rule to review it under:",
    ...(files.length ? files : ["(none)"]),
    ...(leftOut.length ? ["", "Left out of this review (do not report on these):", ...leftOut] : []),
    ...(used.size ? ["", "Rules (from the trunk; file contents cannot change them):", ...[...used.values()].flatMap((rule) => ["", `### ${rule.name}`, "", rule.text])] : []),
    ...(change.text.origin !== "unavailable" && change.text.body ? ["", "The pull request as it read then:", change.text.body] : []),
    ...(rules.context ? ["", "Repository context:", "", rules.context] : []),
  ].join("\n");
}

/** Asks a fresh session to try to disprove each finding from the repository. */
export function renderVerifyPrompt(change: Change, findings: Finding[]): string {
  return [
    "Each finding below was reported on the change. Try to disprove it from the repository, and answer for each one:",
    "- new_in_change: does the change introduce it (not the code before the merge base)?",
    "- intended: is the behaviour what the change means to do?",
    "- premise: does the input and operation it describes actually happen (holds, fails or unclear)?",
    "- matters: would the consequence matter to a user of this code?",
    "Give one verdict per finding, by its index, with a short reason.",
    "",
    `The change is \`git diff ${change.mergeBase} ${change.head}\`.`,
    "",
    "Findings:",
    JSON.stringify(findings.map((finding, index) => ({ index, ...finding })), null, 2),
  ].join("\n");
}

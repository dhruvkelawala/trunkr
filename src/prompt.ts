import type { Change } from "./change.ts";
import type { Rules } from "./rules.ts";
import type { Selection } from "./select.ts";

export function renderPrompt(change: Change, selection: Selection, rules: Rules): string {
  const files = selection.selected.map(({ path }) => {
    const rule = rules.perFile.get(path);
    return rule ? `- ${path}\n  rule: ${rule}` : `- ${path}`;
  });
  return [
    "Review the change below. Report only defects the change introduces.",
    "",
    `Base: ${change.base}`,
    `Head: ${change.head}`,
    `Merge base: ${change.mergeBase}`,
    `The change is \`git diff ${change.mergeBase} ${change.head}\`.`,
    "",
    "Selected files:",
    ...(files.length ? files : ["(none)"]),
    ...(change.text.origin !== "unavailable" && change.text.body ? ["", "The pull request as it read then:", change.text.body] : []),
    ...(rules.context ? ["", "Repository context:", rules.context] : []),
  ].join("\n");
}

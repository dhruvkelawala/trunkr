import type { Change } from "./change.ts";
import type { Rules } from "./rules.ts";
import type { Selection } from "./select.ts";

export function renderPrompt(change: Change, selection: Selection, rules: Rules): string {
  const files = selection.selected.map(({ path, from }) => {
    const rule = rules.perFile.get(path);
    const name = from === undefined ? `- ${path}` : `- ${path} (renamed from ${from})`;
    return rule ? `${name}\n  rule: ${rule}` : name;
  });
  const leftOut = selection.leftOut.map(({ path, reason }) => `- ${path}: ${reason}`);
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
    ...(leftOut.length ? ["", "Left out of this review (do not report on these):", ...leftOut] : []),
    ...(rules.context ? ["", "Repository context:", rules.context] : []),
  ].join("\n");
}

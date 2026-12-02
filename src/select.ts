import type { Change, ChangedPath } from "./change.ts";

export type Selection = { selected: ChangedPath[]; skipped: { path: string; reason: string }[] };

/** Until the policy-commit selector lands, every changed path that still exists is selected. */
export function select(change: Change): Selection {
  const selection: Selection = { selected: [], skipped: [] };
  for (const path of change.paths) {
    if (path.status === "D") selection.skipped.push({ path: path.path, reason: "deleted" });
    else selection.selected.push(path);
  }
  return selection;
}

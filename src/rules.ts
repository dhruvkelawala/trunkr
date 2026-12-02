import type { Change } from "./change.ts";
import type { Selection } from "./select.ts";

export type Rules = { perFile: Map<string, string>; context: string };

/** Until rule packs land, no file has a rule and the repo has no context. */
export function resolveRules(_change: Change, _selection: Selection): Rules {
  return { perFile: new Map(), context: "" };
}

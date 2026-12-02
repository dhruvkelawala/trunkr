import type { Policy } from "./policy.ts";
import type { Selection } from "./select.ts";

export type Rules = { perFile: Map<string, string>; context: string };

/** Until rule packs land, no file has a rule and the repo has no context. */
export function resolveRules(_policy: Policy, _selection: Selection): Rules {
  return { perFile: new Map(), context: "" };
}

export type ChangedPath = {
  path: string;
  status: "A" | "M" | "D" | "T" | "R";
  /** The old path of a rename. */
  from?: string;
  added: number | null;
  removed: number | null;
};

/** What the pipeline reviews: real commits plus the git environment that can read them. */
export type Change = {
  repo: string;
  policyCommit: string;
  base: string;
  head: string;
  mergeBase: string;
  paths: ChangedPath[];
  text: { body: string; origin: "exact" | "inferred" | "unavailable" };
  /** The environment git needs to read this change, for trunkr and for an engine to hand its sandbox. `GIT_ATTR_SOURCE` is the policy commit. */
  git: { GIT_DIR: string; GIT_ATTR_SOURCE: string; GIT_INDEX_FILE?: string; GIT_WORK_TREE?: string };
};

export interface ChangeSource {
  resolve(): Promise<Change>;
  /** Removes anything resolve() created. Safe to call when resolve() never ran or failed. */
  dispose(): Promise<void>;
}

/** A refusal to review that is the user's to fix, not a failure. */
export class StopReview extends Error {
  override name = "StopReview";
}

export type ChangedPath = {
  path: string;
  status: "A" | "M" | "D" | "T" | "R";
  /** The old path of a rename. */
  from?: string;
  added: number | null;
  removed: number | null;
};

export type Provenance = "exact" | "inferred" | "unavailable";

export type SourcedValue<T> = { value: NonNullable<T>; provenance: "exact" | "inferred"; how: string };

/** A value and where it came from. `how` names the source, or why the value is unavailable. */
export type Sourced<T> = SourcedValue<T> | { value: null; provenance: "unavailable"; how: string };

/** A replayed PR as it was at `at`: each input with its provenance. */
export type Snapshot = {
  repo: Sourced<string>;
  pr: Sourced<number>;
  at: Sourced<string>;
  head: Sourced<string>;
  base: Sourced<string>;
  title: Sourced<string>;
  body: Sourced<string>;
};

/** What the pipeline reviews: real commits plus the git environment that can read them. */
export type Change = {
  /** The repo label, a local path or `owner/name` for a PR. Read files through checkout or git. */
  repo: string;
  /** The working tree an engine may read and run in, or null when the change has none (a replay). */
  checkout: string | null;
  policyCommit: string;
  base: string;
  head: string;
  mergeBase: string;
  paths: ChangedPath[];
  /** A deletion-only PR reviews its removed source files at the merge base. */
  reviewDeletedFiles?: true;
  text: { body: string; origin: Provenance };
  /** The environment git needs to read this change, for trunkr and for an engine to hand its sandbox. `GIT_ATTR_SOURCE` is the policy commit. */
  git: { GIT_DIR: string; GIT_ATTR_SOURCE: string; GIT_INDEX_FILE?: string; GIT_WORK_TREE?: string };
  /** Present for a replay. */
  snapshot?: Snapshot;
};

export interface ChangeSource {
  /** `signal` aborts when the run gives up, so reads and child processes stop. */
  resolve(signal?: AbortSignal): Promise<Change>;
  /** Removes anything resolve() created. Safe to call when resolve() never ran or failed. */
  dispose(): Promise<void>;
}

/** A refusal to review that is the user's to fix, not a failure. */
export class StopReview extends Error {
  override name = "StopReview";
}

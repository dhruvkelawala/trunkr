import { lstatSync, readFileSync } from "node:fs";
import type { Change } from "./change.ts";
import type { Finding } from "./report.ts";

/** Pi's selection after probing the endpoint. Never retain the endpoint's error body. */
export type Verification = {
  verify_model: string;
  verify_fallback?: { primary: string; status: string };
};

/** The review model that replaced `primary`. `status` is a fixed word or HTTP status, never the endpoint's text. */
export type ReviewFallback = { model: string; primary: string; status: string };

export type Preflight = { ok: true; verification?: Verification } | { ok: false; reason: string };

/** Tokens one model session used, as the engine reported them. */
export type PassUsage = {
  pass: "review" | "verify" | "walkthrough" | "same-problem";
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
};

/** How long one pass took, wall clock, whether it succeeded or not. */
export type PassTiming = { pass: PassUsage["pass"]; ms: number };

/** The model runner. Each call returns the session's final message as text; the pipeline parses it. */
export interface Engine {
  readonly name: string;
  preflight(signal: AbortSignal, reviewSchema?: object): Promise<Preflight>;
  review(input: { prompt: string; schema: object; change: Change }, signal: AbortSignal): Promise<string>;
  walkthrough(input: { prompt: string; schema: object; change: Change }, signal: AbortSignal): Promise<string>;
  verify(input: { prompt: string; findings: Finding[]; schema: object; change: Change }, signal: AbortSignal): Promise<string>;
  /** Answers the same-problem check, one verdict per finding. Without it, `verify` does. */
  compare?: Engine["verify"];
  /** The switch this run made to its fallback review model, if any. */
  reviewFallback?(): ReviewFallback | null;
  /** Token usage of every session so far, for engines that report it. */
  usage?(): PassUsage[];
}

/** An engine whose preflight refuses with `reason`, so the run fails soft and says why. */
export function refusingEngine(reason: string): Engine {
  const refused = async (): Promise<never> => {
    throw new Error(reason);
  };
  return { name: "none", preflight: async () => ({ ok: false, reason }), review: refused, verify: refused, walkthrough: refused };
}

/**
 * Replays a saved review: `report.json`, `verdicts.json` and optionally `walkthrough.json` and `same.json` in one
 * directory. `same.json` holds the same-problem check's verdicts. Without it, every finding near an earlier one is new.
 */
export function savedReportEngine(dir: string): Engine {
  const read = (name: string) => Bun.file(`${dir}/${name}`);
  return {
    name: "saved report",
    async preflight() {
      for (const name of ["report.json", "verdicts.json"]) {
        if (!(await read(name).exists())) return { ok: false, reason: `${dir}/${name} does not exist` };
      }
      return { ok: true };
    },
    review: () => read("report.json").text(),
    async walkthrough() {
      const path = `${dir}/walkthrough.json`;
      if (!lstatSync(path).isFile()) throw new Error("expected a saved walkthrough file");
      return readFileSync(path, "utf8");
    },
    verify: () => read("verdicts.json").text(),
    async compare({ findings }) {
      if (await read("same.json").exists()) return read("same.json").text();
      return JSON.stringify({ verdicts: findings.map((_, index) => ({
        index, new_in_change: "unclear", intended: "unclear", premise: "unclear", matters: "unclear", reason: "The saved review has no same.json.",
      })) });
    },
  };
}

/** The verify model the Pi engine uses unless TRUNKR_VERIFY_MODEL names another: #23's bake-off chose it. */
export const defaultVerifyModel = "claude-opus-5-5";

export type EngineChoice = { name: "codex" } | { name: "pi"; verifyModel: string } | { name: "refused"; reason: string };

/**
 * The engine TRUNKR_ENGINE names: Pi by default, or Codex. Pi verifies with TRUNKR_VERIFY_MODEL,
 * default Opus 5.5; Codex has one model, so a verify model set beside it is refused, not ignored.
 */
export function engineChoice(env: Record<string, string | undefined>): EngineChoice {
  const name = env.TRUNKR_ENGINE || "pi";
  if (name === "pi") return { name, verifyModel: env.TRUNKR_VERIFY_MODEL || defaultVerifyModel };
  if (name !== "codex") return { name: "refused", reason: `TRUNKR_ENGINE is ${JSON.stringify(name)}; use pi or codex` };
  for (const setting of ["TRUNKR_VERIFY_MODEL", "TRUNKR_VERIFY_FALLBACK_MODEL", "TRUNKR_REVIEW_FALLBACK_MODEL"]) {
    if (env[setting]) return { name: "refused", reason: `${setting} is set, but only the Pi engine honours it` };
  }
  return { name };
}

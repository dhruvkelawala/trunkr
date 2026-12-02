import type { Change } from "./change.ts";
import type { Finding } from "./report.ts";

export type Preflight = { ok: true } | { ok: false; reason: string };

/** Tokens one model session used, as the engine reported them. */
export type PassUsage = {
  pass: "review" | "verify";
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
};

/** The model runner. Each call returns the session's final message as text; the pipeline parses it. */
export interface Engine {
  readonly name: string;
  preflight(signal: AbortSignal): Promise<Preflight>;
  review(input: { prompt: string; schema: object; change: Change }, signal: AbortSignal): Promise<string>;
  verify(input: { findings: Finding[]; schema: object; change: Change }, signal: AbortSignal): Promise<string>;
  /** Token usage of every session so far, for engines that report it. */
  usage?(): PassUsage[];
}

/** The engine until one is configured: preflight refuses, so the run fails soft. */
export const noEngine: Engine = {
  name: "none",
  async preflight() {
    return { ok: false, reason: "no engine is configured (pass --saved-report <dir> to replay a saved review)" };
  },
  async review() {
    throw new Error("no engine is configured");
  },
  async verify() {
    throw new Error("no engine is configured");
  },
};

/** Replays a saved review: `report.json` and `verdicts.json` in one directory. */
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
    verify: () => read("verdicts.json").text(),
  };
}

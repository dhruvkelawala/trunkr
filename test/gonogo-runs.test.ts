import { describe, expect, test } from "bun:test";
import { engineInputs, linesChanged, mixedEngine, runFindings, sameInputs, type EngineInputs } from "../src/gonogo-runs.ts";
import { finding } from "./support.ts";

describe("a replay run's findings", () => {
  test("come from a complete report, with trunkr's key and the finding as prose", () => {
    const report = { status: "complete", findings: [{ ...finding({ start_line: 3, end_line: 5, suggestion: "Check the limit" }), key: "k1" }] };
    expect(runFindings("s1", 2, report)).toEqual({
      failed: false,
      findings: [
        {
          id: "s1-r2-0",
          snapshot: "s1",
          run: 2,
          path: "src/app.ts",
          startLine: 3,
          endLine: 5,
          category: "correctness",
          key: "k1",
          title: "Off by one in the counter",
          text: "A counter at its limit. Increments past the limit, so the total is wrong. Check the limit.",
        },
      ],
    });
  });

  test("are none, and the run failed, when the report is missing or the review didn't complete", () => {
    expect(runFindings("s1", 1, null)).toEqual({ failed: true, findings: [] });
    expect(runFindings("s1", 1, { status: "failed", findings: [] })).toEqual({ failed: true, findings: [] });
  });
});

describe("whether a finding's lines changed later", () => {
  const diff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -10,2 +10,3 @@\n-a\n+b\n@@ -40 +41,0 @@\n-c\n";

  test("is true when a hunk removes or rewrites any of its lines", () => {
    expect(linesChanged(diff, 11, 11)).toBe(true);
    expect(linesChanged(diff, 38, 40)).toBe(true);
  });

  test("is false when no hunk touches them", () => {
    expect(linesChanged(diff, 12, 39)).toBe(false);
    expect(linesChanged("", 1, 1)).toBe(false);
  });

  test("counts an insertion just after a line as touching it", () => {
    expect(linesChanged("@@ -7,0 +8,2 @@\n+x\n", 7, 7)).toBe(true);
  });
});

describe("whether every run had the same trunkr inputs", () => {
  const inputs = { prompts: { "review.md": "a" }, source: "s", codex: "codex-cli 0.173.0" };

  test("is true only when every run recorded the same inputs", () => {
    expect(sameInputs([{ inputs }, { inputs: { ...inputs } }])).toEqual({ runs: 2, unrecorded: 0, distinct: 1, identical: true });
    expect(sameInputs([{ inputs }, { inputs: { ...inputs, source: "t" } }]).identical).toBe(false);
  });

  test("is false when a run recorded nothing, or there are no runs", () => {
    expect(sameInputs([{ inputs }, {}])).toEqual({ runs: 2, unrecorded: 1, distinct: 1, identical: false });
    expect(sameInputs([]).identical).toBe(false);
  });

  test("counts older runs as baseline and tells baseline and frequency-check runs apart", () => {
    const legacy = { inputs };
    const baseline = { inputs: { ...inputs, frequencyChecks: false } };
    const calibrated = { inputs: { ...inputs, frequencyChecks: true } };
    expect(sameInputs([legacy, baseline]).identical).toBe(true);
    expect(sameInputs([baseline, calibrated]).identical).toBe(false);
  });
});

describe("the engine a replay records", () => {
  const settings = { TRUNKR_MODEL: "gpt-x" };

  test("is Pi by default, with its version and the verify model, which defaults to Opus 5.5", () => {
    expect(engineInputs(settings, "1.7.0")).toEqual({ name: "pi", pi: "1.7.0", verifyModel: "claude-opus-5-5" });
    expect(engineInputs({ ...settings, TRUNKR_VERIFY_MODEL: "gpt-x" }, "1.7.0")).toEqual({ name: "pi", pi: "1.7.0", verifyModel: "gpt-x" });
  });

  test("refuses an outage fallback that could mix verifiers in calibrated replays", () => {
    expect(() => engineInputs({ ...settings, TRUNKR_REVIEW_FALLBACK_MODEL: "gpt-backup" }, "1.7.0")).toThrow("TRUNKR_REVIEW_FALLBACK_MODEL");
    expect(() => engineInputs({ ...settings, TRUNKR_VERIFY_FALLBACK_MODEL: "gpt-backup" }, "1.7.0")).toThrow("TRUNKR_VERIFY_FALLBACK_MODEL");
  });

  test("is Codex with TRUNKR_ENGINE=codex", () => {
    expect(engineInputs({ ...settings, TRUNKR_ENGINE: "codex" }, null)).toEqual({ name: "codex" });
  });

  test("refuses Pi when it isn't installed, so an arm doesn't run every replay into a failed preflight", () => {
    expect(() => engineInputs(settings, null)).toThrow("Pi was not found");
  });

  test("can't resume a gate whose finished runs used another engine, counting an unrecorded one as Codex", () => {
    const pi = { name: "pi", pi: "1.7.0", verifyModel: "claude-opus-5-5" } as const;
    const ran = (engine?: EngineInputs) => ({ inputs: { prompts: {}, source: "s", codex: "c", ...(engine ? { engine } : {}) } });

    expect(mixedEngine([ran(pi), ran(pi)], pi)).toBe(null);
    expect(mixedEngine([], pi)).toBe(null);
    expect(mixedEngine([ran()], { name: "codex" })).toBe(null);
    expect(mixedEngine([ran(pi), ran({ name: "codex" })], pi)).toContain('used {"name":"codex"}');
    expect(mixedEngine([ran()], pi)).toContain('used {"name":"codex"}');
    expect(mixedEngine([ran({ ...pi, verifyModel: "gpt-x" })], pi)).toContain("TRUNKR_VERIFY_MODEL");
  });

  test("refuses what trunkr review would refuse", () => {
    expect(() => engineInputs({ ...settings, TRUNKR_ENGINE: "codex", TRUNKR_VERIFY_MODEL: "claude-y" }, null)).toThrow("only the Pi engine");
    expect(() => engineInputs({ ...settings, TRUNKR_ENGINE: "claude" }, "1.7.0")).toThrow('TRUNKR_ENGINE is "claude"');
  });
});

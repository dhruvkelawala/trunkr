import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import type { ChangeSource } from "../src/change.ts";
import type { Engine } from "../src/engine.ts";
import { localTree } from "../src/local-tree.ts";
import { Pipeline } from "../src/pipeline.ts";
import { terminalSink } from "../src/terminal-sink.ts";
import { config, fakeClock, fakeEngine, makeRepo, recordingSink, subprocessTimeout, tempDir } from "./support.ts";

const key = "sk-test~~~>>>?key-0123456789";
const base64 = btoa(key);
const base64url = btoa(`user:${key}`).replaceAll("+", "-").replaceAll("/", "_");
const leaks = [key, base64, base64url.slice(8, -4)];

const cases: { name: string; engine: () => Engine; expired?: boolean; warning: RegExp }[] = [
  {
    name: "an engine error",
    engine: () =>
      fakeEngine({
        review: () => {
          throw new Error(`401 for key ${key}, header ${base64}, basic ${base64url}`);
        },
      }),
    warning: /^review failed at [0-9a-f]{12}: 401 for key \[redacted\], header \[redacted\], basic \S*\[redacted\]/,
  },
  {
    name: "a preflight refusal",
    engine: () => fakeEngine({ preflight: { ok: false, reason: `endpoint rejected ${key}` } }),
    warning: /^review failed: engine preflight refused: endpoint rejected \[redacted\]$/,
  },
  {
    name: "invalid JSON",
    engine: () => fakeEngine({ review: "{ not json" }),
    warning: /^review failed at [0-9a-f]{12}: review report is not valid JSON$/,
  },
  {
    name: "a report that breaks the schema",
    engine: () => fakeEngine({ review: JSON.stringify({ change_model: "x", findings: [{}], coverage: {} }) }),
    warning: /review report\.findings\[0\] is missing path$/,
  },
  {
    name: "the deadline",
    engine: () => fakeEngine({ review: () => new Promise(() => {}) }),
    expired: true,
    warning: /^review failed: the review passed its 55-minute deadline$/,
  },
];

describe("the fail-soft guard", () => {
  test("the key's base64 forms used here really differ from the raw key", () => {
    expect(base64).toMatch(/[+/]/);
    expect(base64url).toMatch(/[-_]/);
  });

  for (const { name, engine, expired, warning } of cases) {
    test(`${name} exits 0 with a redacted warning, a failed record and no private directory left`, async () => {
      const repo = await makeRepo();
      await repo.write("src/app.ts", "export const a = 9;\n");
      const runDir = await tempDir();
      const outDir = await tempDir();
      let printed = "";

      const result = await Pipeline.run(
        localTree({ repo: repo.dir, runDir }),
        config({ secrets: [key] }),
        engine(),
        terminalSink(outDir, (text) => (printed += text)),
        fakeClock(expired),
      );

      expect(result.exitCode).toBe(0);
      expect(result.status).toBe("failed");
      expect(result.warning ?? "").toMatch(warning);
      const reportJson = await Bun.file(`${outDir}/report.json`).text();
      const summary = await Bun.file(`${outDir}/summary.md`).text();
      expect(JSON.parse(reportJson).status).toBe("failed");
      expect(summary).toContain("**Failed:**");
      for (const leak of leaks) {
        for (const text of [result.warning ?? "", reportJson, summary, printed]) expect(text).not.toContain(leak);
      }
      expect(await readdir(runDir, { recursive: true, withFileTypes: true })).toEqual([]);
    }, subprocessTimeout);
  }

  test("a deadline that fires while the snapshot is being built leaves nothing once the build stops", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 13;\n");
    const runDir = await tempDir();
    let fire = () => {};
    const deadline = new Promise<void>((resolve) => (fire = resolve));
    const snapshot = localTree({ repo: repo.dir, runDir });
    let building: Promise<unknown> = Promise.resolve();
    const source: ChangeSource = {
      resolve() {
        fire();
        const build = snapshot.resolve();
        building = build;
        return build;
      },
      dispose: () => snapshot.dispose(),
    };

    const result = await Pipeline.run(source, config(), fakeEngine({}), recordingSink(), {
      now: () => 0,
      sleep: () => deadline,
    });
    await building.catch(() => {});

    expect(result.warning).toBe("review failed: the review passed its 55-minute deadline");
    expect(await readdir(runDir, { recursive: true, withFileTypes: true })).toEqual([]);
  }, subprocessTimeout);
});

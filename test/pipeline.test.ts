import { describe, expect, test } from "bun:test";
import { localTree } from "../src/local-tree.ts";
import { Pipeline } from "../src/pipeline.ts";
import { config, fakeClock, fakeEngine, finding, makeRepo, recordingSink, report, tempDir, verdicts } from "./support.ts";

describe("Pipeline.run", () => {
  test("reviews the snapshot, keeps only verified findings and hands them to the sink", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n", "src/old.ts": "gone\n" });
    await repo.write("src/new.ts", "export const n = 2;\n");
    await repo.git("add", "src/new.ts");
    await repo.git("commit", "-q", "-m", "add new");
    await repo.write("src/app.ts", "export const a = 2;\n");
    await repo.git("rm", "-q", "src/old.ts");

    const kept = finding({ title: "Counter overflows" });
    const refuted = finding({ title: "Not a real problem", path: "src/new.ts" });
    const engine = fakeEngine({
      review: report([kept, refuted], 2),
      verify: verdicts([{ matters: "yes" }, { matters: "no" }]),
    });
    const sink = recordingSink();

    const result = await Pipeline.run(localTree({ repo: repo.dir, runDir: await tempDir() }), config(), engine, sink, fakeClock());

    expect(result).toEqual({ exitCode: 0, status: "complete", warning: null, findings: 1 });
    expect(engine.calls).toEqual(["preflight", "review", "verify"]);
    const prompt = engine.prompts[0] ?? "";
    expect(prompt).toContain("- src/app.ts");
    expect(prompt).toContain("- src/new.ts");
    expect(prompt.split("Left out")[0]).not.toContain("src/old.ts");
    expect(prompt).toContain("- src/old.ts: deleted");
    expect(sink.delivered.length).toBe(1);
    const { outcome, summary } = sink.delivered[0]!;
    expect(outcome.findings).toEqual([kept]);
    expect(outcome.dropped).toBe(1);
    expect(prompt).toContain(`Head: ${outcome.head}`);
    expect(summary).toContain("## high: Counter overflows");
    expect(summary).not.toContain("Not a real problem");
  });

  test("a review with no findings skips verify", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 3;\n");
    const engine = fakeEngine({ review: report([]) });
    const sink = recordingSink();

    const result = await Pipeline.run(localTree({ repo: repo.dir, runDir: await tempDir() }), config(), engine, sink, fakeClock());

    expect(result.status).toBe("complete");
    expect(engine.calls).toEqual(["preflight", "review"]);
    expect(sink.delivered[0]?.outcome.findings).toEqual([]);
  });
});

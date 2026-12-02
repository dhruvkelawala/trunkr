import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { findingKey } from "../src/findings.ts";
import { localTree } from "../src/local-tree.ts";
import { Pipeline } from "../src/pipeline.ts";
import { terminalSink } from "../src/terminal-sink.ts";
import { config, fakeClock, fakeEngine, finding, makeRepo, report, run, tempDir } from "./support.ts";

describe("TerminalSink", () => {
  test("prints the findings and writes report.json and summary.md", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 4;\n");
    const outDir = await tempDir();
    let printed = "";
    const reported = finding({ start_line: 3, end_line: 5, title: "Counter overflows", consequence: "the total wraps" });

    const result = await Pipeline.run(
      localTree({ repo: repo.dir, runDir: await tempDir() }),
      config({ model: "gpt-test" }),
      fakeEngine({ review: report([reported]) }),
      terminalSink(outDir, (text) => (printed += text)),
      fakeClock(),
    );

    expect(result.findings).toBe(1);
    expect(printed).toContain("HIGH src/app.ts:3-5 Counter overflows\n  the total wraps\n");
    expect(printed).toContain("1 finding.\n");
    expect(printed).toContain(`Report: ${outDir}/report.json`);
    expect(await Bun.file(`${outDir}/report.json`).exists()).toBe(true);
    expect(await Bun.file(`${outDir}/summary.md`).exists()).toBe(true);
    const written = JSON.parse(await Bun.file(`${outDir}/report.json`).text());
    expect(written.status).toBe("complete");
    expect(written.findings).toEqual([{ ...reported, key: findingKey(reported) }]);
    expect(written.model).toBe("gpt-test");
    const summary = await Bun.file(`${outDir}/summary.md`).text();
    expect(summary).toContain("# trunkr review\n\n**Confidence 2/5** · 1 high finding open. Tests not run.\n");
    expect(summary).toContain("## high: Counter overflows");
    expect(summary).toContain("`src/app.ts:3-5` · correctness · confidence high");
    expect(summary).toContain("- Consequence: the total wraps");
  });

  test("replaces an output file that is a symlink instead of writing through it", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 11;\n");
    const outDir = await tempDir();
    const victim = `${await tempDir()}/victim.txt`;
    await writeFile(victim, "keep me\n");
    await run(["ln", "-s", victim, `${outDir}/report.json`], { cwd: outDir });
    await run(["ln", "-s", victim, `${outDir}/summary.md`], { cwd: outDir });

    const result = await Pipeline.run(
      localTree({ repo: repo.dir, runDir: await tempDir() }),
      config(),
      fakeEngine({ review: report([]) }),
      terminalSink(outDir, () => {}),
      fakeClock(),
    );

    expect(result.warning).toBe(null);
    expect(await Bun.file(victim).text()).toBe("keep me\n");
    expect(JSON.parse(await Bun.file(`${outDir}/report.json`).text()).status).toBe("complete");
  });
});

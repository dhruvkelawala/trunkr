import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { findingKey, parseState } from "../src/findings.ts";
import { localTree } from "../src/local-tree.ts";
import { Pipeline } from "../src/pipeline.ts";
import { terminalSink } from "../src/terminal-sink.ts";
import { config, fakeClock, fakeEngine, finding, makeRepo, report, run, subprocessTimeout, tempDir } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

describe("TerminalSink", () => {
  test("writes both tiers to the report and prints notes after fixes", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 4;\n");
    const outDir = await tempDir();
    let printed = "";
    const fix = finding({ start_line: 3, end_line: 5, title: "Counter overflows", consequence: "the total wraps" });
    const note = finding({ severity: "critical", title: "Limit can go negative", tier: "note" });

    const result = await Pipeline.run(
      localTree({ repo: repo.dir, runDir: await tempDir() }),
      config({ model: "gpt-test" }),
      fakeEngine({ review: report([note, fix]) }),
      terminalSink(outDir, (text) => (printed += text)),
      fakeClock(),
    );

    expect(result.findings).toBe(2);
    expect(printed).toMatch(/HIGH src\/app\.ts:3-5 Counter overflows\n  the total wraps\n[\s\S]*NOTE CRITICAL .* Limit can go negative/);
    expect(printed).toContain("1 to act on.\nTo consider:\nNOTE CRITICAL");
    expect(printed).toContain("Confidence 2/5 · 1 open note.\n");
    expect(printed).toContain(`Report: ${outDir}/report.json`);
    expect(await Bun.file(`${outDir}/report.json`).exists()).toBe(true);
    expect(await Bun.file(`${outDir}/summary.md`).exists()).toBe(true);
    const written = JSON.parse(await Bun.file(`${outDir}/report.json`).text());
    expect(written.status).toBe("complete");
    expect(written.findings).toEqual([
      { ...fix, key: findingKey(fix), tier: "fix" },
      { ...note, key: findingKey(note) },
    ]);
    expect(written.model).toBe("gpt-test");
    const summary = await Bun.file(`${outDir}/summary.md`).text();
    expect(summary).toContain("# trunkr review\n\n**Confidence 2/5** · 1 open note · 1 high finding open. Tests not run.\n");
    expect(summary).toMatch(/## high: Counter overflows[\s\S]*\n### To consider\n\n## Note · critical: Limit can go negative/);
    expect(summary).not.toContain("<details>");
    expect(parseState(summary)?.findings.map(({ tier }) => tier)).toEqual(["fix", "note"]);
    expect(summary).toContain("`src/app.ts:3-5` · correctness · confidence high");
    expect(summary).toContain("- Consequence: the total wraps");
  });

  test("counts only open critical and high fixes as to act on, in fix_count and both outputs, and groups the rest under To consider", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 6;\n");
    const outDir = await tempDir();
    let printed = "";
    const findings = [
      finding({ severity: "low", title: "Low fix" }),
      finding({ severity: "medium", title: "Medium fix" }),
      finding({ severity: "high", title: "High fix" }),
      finding({ severity: "critical", title: "Critical fix" }),
      finding({ severity: "high", tier: "note", title: "High note" }),
    ];

    await Pipeline.run(
      localTree({ repo: repo.dir, runDir: await tempDir() }),
      config(),
      fakeEngine({ review: report(findings) }),
      terminalSink(outDir, (text) => (printed += text)),
      fakeClock(),
    );

    expect(JSON.parse(await Bun.file(`${outDir}/report.json`).text()).fix_count).toBe(2);
    expect(printed).toMatch(
      /^CRITICAL .* Critical fix\n.*\nHIGH .* High fix\n.*\n2 to act on\.\nTo consider:\nMEDIUM .* Medium fix\n.*\nLOW .* Low fix\n.*\nNOTE HIGH .* High note\n/,
    );
    const summary = await Bun.file(`${outDir}/summary.md`).text();
    expect(summary).toContain("- Findings: 2 to act on, 3 to consider (0 dropped by verify)\n");
    expect(summary).toMatch(
      /## critical: Critical fix[\s\S]*## high: High fix[\s\S]*\n### To consider\n\n## medium: Medium fix[\s\S]*## low: Low fix[\s\S]*## Note · high: High note/,
    );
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

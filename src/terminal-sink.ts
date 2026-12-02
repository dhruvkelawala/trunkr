import { location, type Formatted } from "./format.ts";

export interface Sink {
  deliver(result: Formatted): Promise<void>;
}

/** Prints findings and writes `report.json` and `summary.md` into `outDir`. */
export function terminalSink(outDir: string, print: (text: string) => void = (text) => process.stdout.write(text)): Sink {
  return {
    async deliver({ outcome, summary }) {
      await Bun.write(`${outDir}/report.json`, `${JSON.stringify(outcome, null, 2)}\n`);
      await Bun.write(`${outDir}/summary.md`, summary);
      if (outcome.status === "complete") {
        const lines = outcome.findings.map(
          (finding) => `${finding.severity.toUpperCase()} ${location(finding)} ${finding.title}\n  ${finding.consequence}\n`,
        );
        print(lines.join("") + `${outcome.findings.length} finding${outcome.findings.length === 1 ? "" : "s"}.\n`);
      }
      print(`Report: ${outDir}/report.json\nSummary: ${outDir}/summary.md\n`);
    },
  };
}

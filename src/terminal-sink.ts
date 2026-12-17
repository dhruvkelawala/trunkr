import { mkdir, rm, writeFile } from "node:fs/promises";
import { actOn, type FindingsState, type KeyedFinding, type StateRecord } from "./findings.ts";
import { location, openFixes, openNotes, type Formatted } from "./format.ts";
import { readPreviousReview } from "./note-answers.ts";

export interface Sink {
  localState?(): Promise<FindingsState>;
  /** Forge records ordered oldest first, and trunkr's own identity. */
  earlier?(signal: AbortSignal): Promise<{ self: number; records: StateRecord[] }>;
  deliver(result: Formatted): Promise<void>;
}

/** Replaces whatever is at `path`, so an existing symlink is removed rather than written through. */
async function writeFresh(path: string, text: string): Promise<void> {
  await rm(path, { force: true });
  await writeFile(path, text, { flag: "wx" });
}

/** Prints findings and writes `report.json` and `summary.md` into `outDir`. */
export function terminalSink(outDir: string, print: (text: string) => void = (text) => process.stdout.write(text), previous?: string): Sink {
  return {
    ...(previous === undefined ? {} : { localState: () => readPreviousReview(previous) }),
    async deliver({ outcome, summary }) {
      await mkdir(outDir, { recursive: true });
      await writeFresh(`${outDir}/report.json`, `${JSON.stringify(outcome, null, 2)}\n`);
      await writeFresh(`${outDir}/summary.md`, summary);
      if (outcome.status === "complete") {
        const line = (finding: KeyedFinding) =>
          `${finding.tier === "note" ? "NOTE " : ""}${finding.severity.toUpperCase()} ${location(finding)} ${finding.title}\n  ${finding.consequence}\n`;
        const consider = outcome.findings.filter((finding) => !actOn(finding));
        print(outcome.findings.filter(actOn).map(line).join("") + `${openFixes(outcome.fix_count ?? 0)}.\n`);
        if (consider.length) print(`To consider:\n${consider.map(line).join("")}`);
        if (outcome.score) print(`Confidence ${outcome.score.score}/5 · ${openNotes(outcome.findings)}.\n`);
      }
      print(`Report: ${outDir}/report.json\nSummary: ${outDir}/summary.md\n`);
    },
  };
}

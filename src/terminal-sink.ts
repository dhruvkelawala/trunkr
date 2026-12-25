import { mkdir, rm, writeFile } from "node:fs/promises";
import type { Change } from "./change.ts";
import { actOn, type FindingsState, type KeyedFinding, type StateRecord } from "./findings.ts";
import { inlineComments, previewWithInline, prSummary, SummaryTooLarge } from "./pr-output.ts";
import { location, snapshotLines, openNotes, toActOn, type Formatted } from "./format.ts";
import type { PrReview } from "./rebase-review.ts";
import { readPreviousReview } from "./note-answers.ts";

export interface Sink {
  readonly prReview?: PrReview;
  readonly walkthrough?: boolean;
  readonly triageState?: boolean;
  localState?(): Promise<FindingsState>;
  /** The commit or `base..head` range an earlier finding was raised on, when the sink records it. */
  raisedOn?(key: string): string | undefined;
  /** Forge records ordered oldest first, and trunkr's own identity. */
  earlier?(signal: AbortSignal): Promise<{ self: number; records: StateRecord[] }>;
  deliver(result: Formatted, change?: Change | null): Promise<void>;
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
    async deliver({ outcome, summary }, change) {
      await mkdir(outDir, { recursive: true });
      await writeFresh(`${outDir}/report.json`, `${JSON.stringify(outcome, null, 2)}\n`);
      const { snapshot, head, base } = outcome;
      if (change && snapshot?.pr.value && snapshot.repo.value && head && base && outcome.status === "complete") {
        const target = { repo: snapshot.repo.value, number: snapshot.pr.value, head };
        try {
          const selected = new Set(outcome.selection?.selected.map(file => file.path));
          const fresh = (outcome.state?.findings ?? []).filter(item => actOn(item) && selected.has(item.path));
          const inline = await inlineComments(change, fresh, AbortSignal.timeout(75_000));
          const body = prSummary(outcome, { target, base, previous: null, change, inlineKeys: new Set(inline.keys()) });
          summary = previewWithInline(body, inline) + "\n" + snapshotLines(snapshot).join("\n");
        } catch (error) {
          // A local replay must still show the complete review when GitHub cannot represent it.
          const reason = error instanceof SummaryTooLarge
            ? "The review state exceeds GitHub's comment limit."
            : "The PR preview could not be rendered.";
          summary = `${reason} Showing the local review.\n\n${summary}`;
        }
      }
      await writeFresh(`${outDir}/summary.md`, summary);
      if (outcome.status === "complete") {
        const line = (finding: KeyedFinding) =>
          `${finding.tier === "note" ? "NOTE " : ""}${finding.severity.toUpperCase()} ${location(finding)} ${finding.title}\n  ${finding.consequence}\n`;
        const consider = outcome.findings.filter((finding) => !actOn(finding));
        print(outcome.findings.filter(actOn).map(line).join("") + `${toActOn(outcome.fix_count ?? 0)}.\n`);
        if (consider.length) print(`To consider:\n${consider.map(line).join("")}`);
        if (outcome.score) print(`Confidence ${outcome.score.score}/5 · ${openNotes(outcome.findings)}.\n`);
      }
      print(`Report: ${outDir}/report.json\nSummary: ${outDir}/summary.md\n`);
    },
  };
}

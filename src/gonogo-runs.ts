// Reading the go/no-go gate's replay runs: a run's findings, and whether a finding's lines changed later.
import type { Finding } from "./report.ts";
import type { TrunkrFinding } from "./gonogo-score.ts";

type RunReport = { status: string; findings: (Finding & { key?: string })[] };

const bare = (text: string) => text.trim().replace(/[.!?;:,]+$/, "");
const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** Lowercases a leading capital only when it starts an ordinary word, not a name or an acronym. */
const lower = (text: string) => (/^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text);

/**
 * A finding's fields as one plain paragraph, the shape Codex's comments have, so the labelling
 * page doesn't give away which tool wrote it.
 */
function prose(finding: Finding): string {
  const parts = [`${upper(bare(finding.input))}.`, `${upper(bare(finding.operation))}, so ${lower(bare(finding.consequence))}.`];
  if (finding.suggestion) parts.push(`${upper(bare(finding.suggestion))}.`);
  return parts.join(" ");
}

/** The findings of run `run` of a snapshot. A missing or incomplete report is a failed run with none. */
export function runFindings(snapshot: string, run: 1 | 2, report: RunReport | null): { failed: boolean; findings: TrunkrFinding[] } {
  if (!report || report.status !== "complete") return { failed: true, findings: [] };
  return {
    failed: false,
    findings: report.findings.map((finding, index) => ({
      id: `${snapshot}-r${run}-${index}`,
      snapshot,
      run,
      path: finding.path,
      startLine: finding.start_line ?? null,
      endLine: finding.end_line ?? finding.start_line ?? null,
      category: finding.category,
      key: finding.key ?? null,
      title: finding.title,
      text: prose(finding),
    })),
  };
}

/** True when a hunk of `diff` (old side) removes, rewrites or inserts right after any of lines start..end. */
export function linesChanged(diff: string, start: number, end: number): boolean {
  for (const match of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
    const from = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    const [first, last] = count === 0 ? [from, from] : [from, from + count - 1];
    if (first <= end && start <= last) return true;
  }
  return false;
}

/** The engine a replay ran, as cli.ts picks it. Runs from before engines were recorded have none. */
export type EngineInputs = { name: "codex" } | { name: "pi"; pi: string; verifyModel: string | null };

/**
 * What decides a replay's review besides its snapshot: prompt hashes, a hash over trunkr's source,
 * Codex's version, and the engine.
 */
export type RunInputs = { prompts: Record<string, string>; source: string; codex: string; engine?: EngineInputs };

/** The engine a replay with settings `env` runs: Pi only with TRUNKR_TRY_PI=1, as cli.ts decides. */
export function engineInputs(env: Record<string, string | undefined>, piVersion: string | null): EngineInputs {
  if (env.TRUNKR_TRY_PI !== "1") {
    if (env.TRUNKR_VERIFY_MODEL) throw new Error("TRUNKR_VERIFY_MODEL is set, but only the Pi engine (TRUNKR_TRY_PI=1) honours it");
    return { name: "codex" };
  }
  if (piVersion === null) throw new Error("TRUNKR_TRY_PI=1 is set, but Pi was not found (install it with ci/install-pi.sh, or set TRUNKR_PI)");
  return { name: "pi", pi: piVersion, verifyModel: env.TRUNKR_VERIFY_MODEL || env.TRUNKR_MODEL || null };
}

/** Whether every run recorded the same inputs. A run that recorded none, or no runs at all, is not proof. */
export function sameInputs(runs: { inputs?: RunInputs }[]) {
  const recorded = runs.flatMap(({ inputs }) => (inputs ? [JSON.stringify(inputs)] : []));
  const distinct = new Set(recorded).size;
  const unrecorded = runs.length - recorded.length;
  return { runs: runs.length, unrecorded, distinct, identical: runs.length > 0 && unrecorded === 0 && distinct === 1 };
}

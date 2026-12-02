import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { displayName } from "./brand.ts";
import { noEngine, savedReportEngine } from "./engine.ts";
import { localTree } from "./local-tree.ts";
import { Pipeline, systemClock } from "./pipeline.ts";
import { terminalSink } from "./terminal-sink.ts";

const usage = `usage: ${displayName} review [--saved-report <dir>] [--out <dir>]

Reviews origin/main..HEAD plus your staged, unstaged and untracked work, prints
the findings and writes report.json and summary.md. Always exits 0 once the review starts.
`;

const deadlineMs = 55 * 60_000;

function parse(args: string[]): Record<string, string> | null {
  const [command, ...rest] = args;
  if (command !== "review") return null;
  const options: Record<string, string> = {};
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index];
    const value = rest[index + 1];
    if (!["--repo", "--from", "--saved-report", "--out"].includes(name ?? "") || value === undefined) return null;
    options[(name as string).slice(2)] = value;
  }
  return options.repo ? options : null;
}

async function sameDirectory(a: string, b: string): Promise<boolean> {
  const real = (path: string) => realpath(path).catch(() => path);
  return (await real(a)) === (await real(b));
}

async function main(args: string[]): Promise<number> {
  const options = parse(args);
  if (!options) {
    process.stderr.write(usage);
    return 2;
  }
  const from = options.from ?? process.cwd();
  const saved = options["saved-report"] ? resolve(from, options["saved-report"]) : null;
  const out = options.out ? resolve(from, options.out) : null;
  if (saved && out && (await sameDirectory(saved, out))) {
    process.stderr.write(`${displayName}: --out must not be the --saved-report directory\n`);
    return 2;
  }
  const runDir = await mkdtemp(`${tmpdir()}/${displayName}-`);
  const outDir = out ?? runDir;
  const engine = saved ? savedReportEngine(saved) : noEngine;
  const key = process.env.TRUNKR_MODEL_KEY;
  const result = await Pipeline.run(
    localTree({ repo: options.repo as string, runDir }),
    { deadlineMs, secrets: key ? [key] : [], model: process.env.TRUNKR_MODEL ?? null },
    engine,
    terminalSink(outDir),
    systemClock,
  );
  if (out) await rm(runDir, { recursive: true, force: true });
  if (result.warning) process.stderr.write(`${displayName}: warning: ${result.warning}\n`);
  return result.exitCode;
}

process.exit(await main(process.argv.slice(2)));

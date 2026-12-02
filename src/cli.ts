import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { displayName } from "./brand.ts";
import type { ChangeSource } from "./change.ts";
import { noEngine, savedReportEngine } from "./engine.ts";
import { githubForge } from "./forge.ts";
import { localTree } from "./local-tree.ts";
import { Pipeline, systemClock } from "./pipeline.ts";
import { replay } from "./replay.ts";
import { terminalSink } from "./terminal-sink.ts";

const usage = `usage: ${displayName} review [--saved-report <dir>] [--out <dir>]
       ${displayName} replay <owner/repo> <pr> [--head <sha> [--at <time>]] [--base <sha>]
                     [--saved-report <dir>] [--out <dir>]

review reviews origin/main..HEAD plus your staged, unstaged and untracked work.
replay reviews a past pull request as it was at --at (default: when --head was
committed), reading GitHub with GITHUB_TOKEN and posting nothing. Both print the findings, write
report.json and summary.md, and exit 0 once the review starts.
`;

const deadlineMs = 55 * 60_000;
const commitId = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

type Command =
  | { name: "review"; options: Record<string, string> }
  | { name: "replay"; repo: string; pr: number; options: Record<string, string> };

const allowed: Record<Command["name"], string[]> = {
  review: ["repo", "from", "saved-report", "out"],
  replay: ["from", "saved-report", "out", "head", "at", "base"],
};

function parse(args: string[]): Command | null {
  const [name, ...rest] = args;
  if (name !== "review" && name !== "replay") return null;
  const positional: string[] = [];
  const options: Record<string, string> = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const value = rest[index + 1];
    if (!allowed[name].includes(arg.slice(2)) || value === undefined) return null;
    options[arg.slice(2)] = value;
    index += 1;
  }
  if (name === "review") return positional.length === 0 && options.repo ? { name, options } : null;

  const [repo, pr] = positional;
  if (positional.length !== 2 || !repo || !/^[1-9][0-9]*$/.test(pr ?? "")) return null;
  if (options.at !== undefined && (options.head === undefined || Number.isNaN(Date.parse(options.at)))) return null;
  if ([options.head, options.base].some((sha) => sha !== undefined && !commitId.test(sha))) return null;
  return { name, repo, pr: Number(pr), options };
}

async function sameDirectory(a: string, b: string): Promise<boolean> {
  const real = (path: string) => realpath(path).catch(() => path);
  return (await real(a)) === (await real(b));
}

/**
 * The host the token is sent to: GITHUB_API_URL's (api.github.com counts as github.com).
 * Null when GITHUB_SERVER_URL names another host, so no token goes where it doesn't belong.
 */
function githubHost(): string | null {
  const apiHost = new URL(process.env.GITHUB_API_URL || "https://api.github.com").hostname;
  const host = apiHost === "api.github.com" ? "github.com" : apiHost;
  const server = process.env.GITHUB_SERVER_URL ?? "";
  return /^https?:\/\//.test(server) && new URL(server).hostname !== host ? null : host;
}

/** GITHUB_TOKEN or GH_TOKEN, else the GitHub CLI's login for `host`, else none (public repos only). */
async function githubToken(host: string): Promise<string | null> {
  const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    const child = Bun.spawn(["gh", "auth", "token", "--hostname", host], { cwd: tmpdir(), env: { ...process.env } as Record<string, string>, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return code === 0 && text.trim() ? text.trim() : null;
  } catch {
    return null;
  }
}

function changeSource(command: Command, runDir: string, token: string | null): ChangeSource {
  if (command.name === "review") return localTree({ repo: command.options.repo as string, runDir });
  const { head, at, base } = command.options;
  return replay({
    forge: githubForge({
      token,
      ...(process.env.GITHUB_API_URL ? { apiUrl: process.env.GITHUB_API_URL } : {}),
      ...(process.env.GITHUB_SERVER_URL ? { gitUrl: process.env.GITHUB_SERVER_URL } : {}),
      ...(process.env.GITHUB_GRAPHQL_URL ? { graphqlUrl: process.env.GITHUB_GRAPHQL_URL } : {}),
    }),
    repo: command.repo,
    pr: command.pr,
    runDir,
    ...(head === undefined ? {} : { head }),
    ...(at === undefined ? {} : { at }),
    ...(base === undefined ? {} : { base }),
  });
}

async function main(args: string[]): Promise<number> {
  const command = parse(args);
  if (!command) {
    process.stderr.write(usage);
    return 2;
  }
  const { options } = command;
  const from = options.from ?? process.cwd();
  const saved = options["saved-report"] ? resolve(from, options["saved-report"]) : null;
  const out = options.out ? resolve(from, options.out) : null;
  if (saved && out && (await sameDirectory(saved, out))) {
    process.stderr.write(`${displayName}: --out must not be the --saved-report directory\n`);
    return 2;
  }
  let token: string | null = null;
  if (command.name === "replay") {
    const host = githubHost();
    if (host === null) {
      process.stderr.write(`${displayName}: GITHUB_API_URL and GITHUB_SERVER_URL name different hosts\n`);
      return 2;
    }
    token = await githubToken(host);
  }
  const runDir = await mkdtemp(`${tmpdir()}/${displayName}-`);
  const outDir = out ?? runDir;
  const engine = saved ? savedReportEngine(saved) : noEngine;
  const key = process.env.TRUNKR_MODEL_KEY;
  const result = await Pipeline.run(
    changeSource(command, runDir, token),
    { deadlineMs, secrets: [key, token].filter((secret): secret is string => !!secret), model: process.env.TRUNKR_MODEL ?? null },
    engine,
    terminalSink(outDir),
    systemClock,
  );
  if (out) await rm(runDir, { recursive: true, force: true });
  if (result.warning) process.stderr.write(`${displayName}: warning: ${result.warning}\n`);
  return result.exitCode;
}

process.exit(await main(process.argv.slice(2)));

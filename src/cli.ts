import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { appendStepSummary, reviewWindow } from "./actions.ts";
import { displayName } from "./brand.ts";
import { StopReview, type ChangeSource } from "./change.ts";
import { codexEngine } from "./codex-engine.ts";
import { engineChoice, refusingEngine, savedReportEngine, type Engine } from "./engine.ts";
import { enroll } from "./enroll.ts";
import { piEngine, piPath } from "./pi-engine.ts";
import { githubForge } from "./forge.ts";
import { localTree } from "./local-tree.ts";
import { recordNoteAnswer } from "./note-answers.ts";
import { Pipeline, systemClock } from "./pipeline.ts";
import { prDeadline, prEvent } from "./pr-command.ts";
import { githubPrForge } from "./pr-forge.ts";
import { interruptedReview } from "./pr-output.ts";
import { prSink, type DryRunResult } from "./pr-sink.ts";
import { pullRequest } from "./pull-request.ts";
import { runVerdict } from "./verdict.ts";
import { pushEvent, pushIdentity } from "./push-command.ts";
import { githubPushForge } from "./push-forge.ts";
import { runPush } from "./push-sink.ts";
import { redact } from "./redact.ts";
import { replay, replayInputError } from "./replay.ts";
import { replayRange } from "./replay-range.ts";
import { frequencyChecksEnabled } from "./report.ts";
import { listSecretFiles } from "./secret-paths.ts";
import { terminalSink } from "./terminal-sink.ts";

const usage = `usage: ${displayName} review [--previous <dir>] [--saved-report <dir>] [--out <dir>]
       ${displayName} review-pr [--dry-run] [--saved-report <dir>]  (in GitHub Actions)
       ${displayName} review-push  (in GitHub Actions)
       ${displayName} enroll [--reset]
       ${displayName} answer <report-dir> <finding-key> filed <issue-url>
       ${displayName} answer <report-dir> <finding-key> ignored <reason>
       ${displayName} replay <owner/repo> <pr> [--head <sha> [--at <time>]] [--base <sha>]
                     [--saved-report <dir>] [--out <dir>]
       ${displayName} replay --repo <local-repo> --head <sha> --base <sha>
                     [--at <time>] [--saved-report <dir>] [--out <dir>]

review reviews origin/main..HEAD plus your staged, unstaged and untracked work.
enroll uses gh to record a push baseline on origin's default branch.
--reset replaces a healthy baseline and records the jumped range as skipped.
replay reviews a past pull request as it was at --at (default: when --head was
committed), reading GitHub with GITHUB_TOKEN. With --repo, replay reads the
specified range from a local repository. Both print the
findings, write report.json and summary.md, and exit 0 once the review starts.

The model is reached through TRUNKR_MODEL_URL, TRUNKR_MODEL and TRUNKR_MODEL_KEY.
The engine is Pi (installed by ci/install-pi.sh, or TRUNKR_PI), whose verify pass
uses TRUNKR_VERIFY_MODEL (default claude-opus-5-5). TRUNKR_VERIFY_FALLBACK_MODEL
opts into a backup on preflight outages. TRUNKR_REVIEW_FALLBACK_MODEL (at
TRUNKR_REVIEW_FALLBACK_EFFORT) redoes a review whose model is out, refuses or
stops without a report. TRUNKR_ENGINE=codex runs
Codex from TRUNKR_CODEX or PATH (installed by ci/install-codex.sh) instead.
TRUNKR_EFFORT and TRUNKR_VERIFY_EFFORT default to xhigh and medium.
`;

const deadlineMs = 55 * 60_000;

type Command =
  | { name: "verdict"; options: Record<string, string> }
  | { name: "review"; options: Record<string, string> }
  | { name: "enroll"; options: Record<string, string> }
  | { name: "review-push"; options: Record<string, string> }
  | { name: "review-pr"; options: Record<string, string> }
  | { name: "replay"; repo: string; pr: number; options: Record<string, string> }
  | { name: "replay"; source: string; head: string; base: string; options: Record<string, string> }
  | { name: "answer"; dir: string; key: string; answer: string; options: Record<string, string> };

const allowed: Record<Command["name"], string[]> = {
  verdict: ["repo", "from"],
  review: ["repo", "from", "previous", "saved-report", "out"],
  enroll: ["repo", "from"],
  "review-push": ["repo", "from"],
  "review-pr": ["repo", "from", "saved-report"],
  replay: ["repo", "from", "saved-report", "out", "head", "at", "base"],
  answer: ["from"],
};

function parse(args: string[]): Command | null {
  const [name, ...rest] = args;
  if (name !== "verdict" && name !== "review" && name !== "review-pr" && name !== "review-push" && name !== "enroll" && name !== "replay" && name !== "answer") return null;
  if (name === "verdict" && process.env.TRUNKR_TRY_VERIFY !== "1") return null;
  const positional: string[] = [];
  const options: Record<string, string> = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    if ((name === "review-pr" && arg === "--dry-run") || (name === "enroll" && arg === "--reset")) {
      options[arg.slice(2)] = "true";
      continue;
    }
    const value = rest[index + 1];
    if (!allowed[name].includes(arg.slice(2)) || value === undefined) return null;
    options[arg.slice(2)] = value;
    index += 1;
  }
  if (name === "verdict") return positional.length === 0 ? { name, options } : null;
  if (name === "review" || name === "review-pr" || name === "review-push" || name === "enroll") return positional.length === 0 && options.repo ? { name, options } : null;
  if (name === "answer") {
    const [dir, key, kind, value] = positional;
    if (positional.length !== 4 || !dir || !key || !value || (kind !== "filed" && kind !== "ignored")) return null;
    return { name, dir, key, answer: kind === "filed" ? `filed ${value}` : `ignored: ${value}`, options };
  }

  if (replayInputError(options)) return null;
  if ("repo" in options) {
    const { repo, head, base } = options;
    return !positional.length && repo && head && base ? { name, source: repo, head, base, options } : null;
  }
  const [repo, pr] = positional;
  if (positional.length !== 2 || !repo || !/^[1-9][0-9]*$/.test(pr ?? "")) return null;
  return { name, repo, pr: Number(pr), options };
}

const engineSettings = ["TRUNKR_MODEL_URL", "TRUNKR_MODEL", "TRUNKR_MODEL_KEY"] as const;

/** The engine the model settings and TRUNKR_ENGINE name, or a refusal saying what is wrong with them. */
async function engineFor(repo: string | null, runDir: string, env: Record<string, string | undefined>, runner: "local" | "ci" = "local"): Promise<Engine> {
  const missing = engineSettings.filter((name) => !env[name]);
  if (missing.length === engineSettings.length) {
    return refusingEngine(`no engine is configured: set ${engineSettings.join(", ")}, or pass --saved-report <dir>`);
  }
  if (missing.length > 0) return refusingEngine(`${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set`);
  const choice = engineChoice(env);
  if (choice.name === "refused") return refusingEngine(choice.reason);
  const codex = env.TRUNKR_CODEX || Bun.which("codex") || "codex";
  const shared = {
    runDir,
    runner,
    baseUrl: env.TRUNKR_MODEL_URL as string,
    model: env.TRUNKR_MODEL as string,
    key: env.TRUNKR_MODEL_KEY as string,
    // A replay reads only its frozen store, which has no working tree to hold secret files.
    secretPaths: repo === null ? [] : await listSecretFiles(repo),
    hostEnv: env,
    effort: env.TRUNKR_EFFORT || "xhigh",
    verifyEffort: env.TRUNKR_VERIFY_EFFORT || "medium",
  };
  if (choice.name === "codex") return codexEngine({ codex, ...shared });
  return piEngine({
    pi: piPath(env),
    // Codex's package bundles a bubblewrap, so a machine set up for Codex can run Pi's sandbox too.
    bwrap: env.TRUNKR_BWRAP || Bun.which("bwrap") || `${dirname(dirname(codex))}/codex-resources/bwrap`,
    verifyModel: choice.verifyModel,
    verifyFallbackModel: env.TRUNKR_VERIFY_FALLBACK_MODEL || null,
    reviewFallbackModel: env.TRUNKR_REVIEW_FALLBACK_MODEL || null,
    reviewFallbackEffort: env.TRUNKR_REVIEW_FALLBACK_EFFORT || null,
    ...shared,
  });
}

/**
 * A new folder for one run, in `kind` (runs or reports) of trunkr's folder in the user's cache,
 * or in TMPDIR when there is no cache folder to write to. Run directories stay out of the machine's
 * shared temp folder: the review's sandbox denies it whole, because other programs keep their
 * sockets there, and Codex can't keep a path readable inside a denied folder without listing every
 * entry beside it. Reports go in a folder of their own, so old ones never add to that list, and run
 * folders that killed runs left behind are removed once they are well past the deadline.
 */
async function newCacheFolder(env: Record<string, string | undefined>, kind: "runs" | "reports"): Promise<string> {
  const cache = env.XDG_CACHE_HOME?.startsWith("/") ? env.XDG_CACHE_HOME : env.HOME ? `${env.HOME}/.cache` : null;
  if (cache !== null) {
    const folder = `${cache}/${displayName}/${kind}`;
    try {
      await mkdir(folder, { recursive: true });
      if (kind === "runs") await removeAbandonedRuns(folder);
      return await mkdtemp(`${folder}/${displayName}-`);
    } catch {
      // Falls through to TMPDIR.
    }
  }
  return mkdtemp(`${tmpdir()}/${displayName}-`);
}

/** Run folders older than three deadlines, which no live run can still be using. */
async function removeAbandonedRuns(folder: string): Promise<void> {
  for (const name of await readdir(folder)) {
    const path = `${folder}/${name}`;
    const info = await lstat(path).catch(() => null);
    if (info?.isDirectory() && Date.now() - info.mtimeMs > 3 * deadlineMs) await rm(path, { recursive: true, force: true });
  }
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

function changeSource(command: Exclude<Command, { name: "verdict" | "answer" | "review-pr" | "review-push" | "enroll" }>, runDir: string, token: string | null): ChangeSource {
  if (command.name === "review") return localTree({ repo: command.options.repo as string, runDir });
  const { head, at, base } = command.options;
  if ("source" in command) {
    const source = resolve(command.options.from ?? process.cwd(), command.source);
    return replayRange({ repo: source, source, head: command.head, base: command.base, runDir, ...(at ? { at } : {}) });
  }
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

async function reviewPr(options: Record<string, string>, from: string): Promise<0> {
  const env = process.env;
  const appendSummary = (text: string) => appendStepSummary(env, text);
  const token = env.GITHUB_TOKEN;
  const secrets = [env.TRUNKR_MODEL_KEY, token].filter((secret): secret is string => !!secret);
  const warn = (text: string) => process.stderr.write(`${displayName}: warning: ${text}\n`);
  let runDir: string | undefined;
  const dryRun = options["dry-run"] === "true";
  let head: string | null = null;
  let preview: DryRunResult = { status: "failed" };
  try {
    const target = await prEvent(env);
    head = target.head;
    if (!token) throw new Error("GITHUB_TOKEN is not set");
    if (githubHost() === null) throw new Error("GITHUB_API_URL and GITHUB_SERVER_URL name different hosts");
    const checkout = resolve(from, options.repo as string);
    const reviewDrafts = env.TRUNKR_REVIEW_DRAFTS === "true";
    const forge = githubPrForge({
      target, token,
      ...(env.GITHUB_SERVER_URL ? { gitUrl: env.GITHUB_SERVER_URL } : {}),
      ...(env.TRUNKR_APP_SLUG ? { appSlug: env.TRUNKR_APP_SLUG } : {}),
      ...(env.GITHUB_API_URL ? { apiUrl: env.GITHUB_API_URL } : {}),
      ...(env.GITHUB_GRAPHQL_URL ? { graphqlUrl: env.GITHUB_GRAPHQL_URL } : {}),
    });
    const source = pullRequest({ target, checkout, forge, reviewDrafts });
    const sink = prSink({
      source, forge, target, secrets, appendSummary, dryRun, reviewDrafts,
      rebaseReview: env.TRUNKR_REBASE_REVIEW === "scoped" ? "scoped" : "full",
      trunkrVersion: env.TRUNKR_VERSION || env.GITHUB_ACTION_REF || "",
      reviewSettings: {
        endpoint: env.TRUNKR_MODEL_URL, effort: env.TRUNKR_EFFORT || "xhigh",
        verifyEffort: env.TRUNKR_VERIFY_EFFORT || "medium", engine: engineChoice(env),
        fallback: env.TRUNKR_VERIFY_FALLBACK_MODEL || null,
        reviewFallback: env.TRUNKR_REVIEW_FALLBACK_MODEL || null, reviewFallbackEffort: env.TRUNKR_REVIEW_FALLBACK_EFFORT || null,
      },
      triageState: env.TRUNKR_TRIAGE_STATE === "true",
      resolveThreads: !!env.TRUNKR_APP_SLUG && env.TRUNKR_RESOLVE_THREADS === "true",
    });
    runDir = await newCacheFolder(env, "runs");
    let budget = deadlineMs;
    let engine: Engine;
    try {
      budget = prDeadline(env.TRUNKR_TIMEOUT_MINUTES, env.TRUNKR_JOB_STARTED_AT);
      if (env.TRUNKR_SETUP_ERROR) throw new Error(env.TRUNKR_SETUP_ERROR);
      engine = options["saved-report"] ? savedReportEngine(resolve(from, options["saved-report"])) : await engineFor(checkout, runDir, env, "ci");
    } catch (error) {
      engine = refusingEngine(error instanceof Error ? error.message : String(error));
    }
    const result = await Pipeline.run(source, {
      deadlineMs: budget, secrets, model: env.TRUNKR_MODEL ?? null,
      frequencyChecks: frequencyChecksEnabled(env),
    }, engine, sink, systemClock);
    preview = sink.dryRunResult;
    if (result.warning) warn(result.warning);
  } catch (error) {
    if (error instanceof StopReview) preview = { status: "skipped" };
    const reason = redact(error instanceof Error ? error.message : String(error), secrets);
    warn(reason);
    await appendSummary(interruptedReview(error instanceof StopReview ? "stopped" : "failed", reason)).catch(() => {});
  } finally {
    if (runDir) await rm(runDir, { recursive: true, force: true }).catch((error: unknown) => warn(redact(String(error), secrets)));
  }
  if (dryRun) {
    const result = preview.status === "complete" ? { head, ...preview } : {
      head, status: preview.status, reviewed_files: null, fixes: null, notes: null, inline_comments: null,
    };
    process.stdout.write(`${displayName}: dry-run ${JSON.stringify(result)}\n`);
  }
  return 0;
}

async function reviewPush(checkout: string): Promise<0> {
  const env = process.env;
  const token = env.GITHUB_TOKEN;
  const secrets = [env.TRUNKR_MODEL_KEY, token].filter((secret): secret is string => !!secret);
  const summary = async (message: string, warning = false) => {
    const safe = redact(message, secrets);
    (warning ? process.stderr : process.stdout).write(`${displayName}: ${warning ? "warning: " : ""}${safe}\n`);
    if (env.GITHUB_STEP_SUMMARY) await appendStepSummary(env, `**Push review** · ${safe}`);
  };
  let runDir: string | undefined;
  try {
    const target = await pushEvent(env);
    if (!target.enrolled && !target.enroll) {
      await summary("not enrolled");
      return 0;
    }
    if (env.TRUNKR_SETUP_ERROR) throw Error(env.TRUNKR_SETUP_ERROR);
    if (!token) throw Error("GITHUB_TOKEN is not set");
    if (githubHost() === null) throw Error("GITHUB_API_URL and GITHUB_SERVER_URL name different hosts");
    const timing = reviewWindow(env.TRUNKR_TIMEOUT_MINUTES, env.TRUNKR_JOB_STARTED_AT);
    const apiUrl = env.GITHUB_API_URL || "https://api.github.com";
    const gitUrl = env.GITHUB_SERVER_URL || "https://github.com";
    const { login, ...identity } = await pushIdentity(apiUrl, token, env.TRUNKR_APP_SLUG || "github-actions", AbortSignal.timeout(30_000));
    const forge = githubPushForge({ ...identity, repo: target.repo, token, apiUrl, gitUrl, label: "trunkr", checkName: "trunkr" });
    const dir = await newCacheFolder(env, "runs");
    runDir = dir;
    const result = await runPush({
      ...target, ...timing, now: Date.now, forge, checkout, runDir,
      runId: env.GITHUB_RUN_ID ?? "", runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
      // The push source gives each chunk its own bare store with no working tree.
      engine: () => engineFor(null, dir, env, "ci"),
      config: { secrets, model: env.TRUNKR_MODEL ?? null, frequencyChecks: frequencyChecksEnabled(env) },
    });
    if (env.GITHUB_STEP_SUMMARY) {
      await appendStepSummary(env, ["Posting identity · `" + login + "`", ...result.usage, ""].join("\n\n"));
    }
    await summary(result.status.replaceAll("-", " ") + (result.warning ? ` · ${result.warning}` : ""), result.status === "failed");
  } catch (error) {
    await summary(error instanceof Error ? error.message : String(error), true).catch(() => {});
  } finally {
    if (runDir) await rm(runDir, { recursive: true, force: true }).catch((error: unknown) => summary(String(error), true).catch(() => {}));
  }
  return 0;
}

async function main(args: string[]): Promise<number> {
  const command = parse(args);
  if (!command) {
    process.stderr.write(usage);
    return 2;
  }
  const { options } = command;
  const from = options.from ?? process.cwd();
  if (command.name === "verdict") {
    try {
      const checkout = resolve(from, options.repo || process.env.GITHUB_WORKSPACE || ".");
      process.stdout.write(`${await runVerdict(checkout, process.env)}\n`);
      return 0;
    } catch (error) {
      const reason = redact(error instanceof Error ? error.message : String(error),
        [process.env.GITHUB_TOKEN ?? "", process.env.TRUNKR_APP_TOKEN ?? ""]);
      process.stderr.write(`trunkr: ${reason}\n`);
      return 1;
    }
  }
  if (command.name === "review-pr") return reviewPr(options, from);
  if (command.name === "review-push") return reviewPush(resolve(from, options.repo as string));
  if (command.name === "enroll") {
    try {
      await enroll(resolve(from, options.repo as string), options.reset === "true");
      return 0;
    } catch (error) {
      process.stderr.write(`${displayName}: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  if (command.name === "answer") {
    try {
      await recordNoteAnswer(resolve(from, command.dir), command.key, command.answer);
      process.stdout.write(`Recorded answer for ${command.key}.\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`${displayName}: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }
  const previous = options.previous ? resolve(from, options.previous) : undefined;
  const saved = options["saved-report"] ? resolve(from, options["saved-report"]) : null;
  const out = options.out ? resolve(from, options.out) : null;
  if (saved && out && (await sameDirectory(saved, out))) {
    process.stderr.write(`${displayName}: --out must not be the --saved-report directory\n`);
    return 2;
  }
  if (previous && out && (await sameDirectory(previous, out))) {
    process.stderr.write(`${displayName}: --out must not be the --previous directory\n`);
    return 2;
  }
  let token: string | null = null;
  if (command.name === "replay" && "pr" in command) {
    const host = githubHost();
    if (host === null) {
      process.stderr.write(`${displayName}: GITHUB_API_URL and GITHUB_SERVER_URL name different hosts\n`);
      return 2;
    }
    token = await githubToken(host);
  }
  const runDir = await newCacheFolder(process.env, "runs");
  const outDir = out ?? (await newCacheFolder(process.env, "reports"));
  const engine = saved ? savedReportEngine(saved) : await engineFor(command.name === "review" ? (options.repo as string) : null, runDir, process.env);
  const key = process.env.TRUNKR_MODEL_KEY;
  const result = await Pipeline.run(
    changeSource(command, runDir, token),
    {
      deadlineMs,
      secrets: [key, token].filter((secret): secret is string => !!secret),
      model: process.env.TRUNKR_MODEL ?? null,
      frequencyChecks: frequencyChecksEnabled(process.env),
    },
    engine,
    terminalSink(outDir, undefined, previous),
    systemClock,
  );
  await rm(runDir, { recursive: true, force: true });
  if (result.warning) process.stderr.write(`${displayName}: warning: ${result.warning}\n`);
  return result.exitCode;
}

process.exit(await main(process.argv.slice(2)));

// The bake-off's judges (#23), as Lakitu runs them (argentlabs/ready-reviewer bench/claude-judge.mjs
// and bench/rubric-cases.mjs): the Claude CLI with read-only tools on the snapshot's checkout, and
// Codex in trunkr's own Codex sandbox. Here the Claude CLI also runs inside bubblewrap with a
// read-only filesystem, the user's home and runtime folder and the checkout's secret files hidden,
// and only its own settings and the key. `git grep` is left out of its git commands, because
// `git grep -O` runs a program; the Grep tool searches instead.
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { Change } from "./change.ts";
import { openSession } from "./codex-launch.ts";
import { strictSchema } from "./report.ts";
import { listSecretFiles } from "./secret-paths.ts";

export type JudgeUsage = { input_tokens: number; cached_input_tokens: number; output_tokens: number; reasoning_output_tokens: number };
export type JudgeDiagnostics = { attempts: number; multipleSubmitTurns: number; unexpectedReadTurns: number; infrastructureRetries?: number };
export type JudgeAnswer = { answer: unknown; ms: number; usage: JudgeUsage | null; diagnostics?: JudgeDiagnostics };
export class JudgeModelMismatch extends Error {}
export type JudgeFailureReason =
  | "finalization-exhausted" | "invalid-answer" | "invalid-native-response" | "read-tool-error"
  | "proxy-rate-limit" | "proxy-server-error" | "proxy-request-error" | "transport-reset" | "transport-timeout"
  | "model-mismatch" | "session-error" | "previous-session-error" | "checkout-unavailable";

export class JudgeToolError extends Error {
  constructor(message: string, readonly reason: JudgeFailureReason, readonly diagnostics: JudgeDiagnostics) {
    super(message);
  }
}

export function transportFailure(text: string): JudgeFailureReason | undefined {
  if (/(?:HTTP |API Error:? |status(?: code)?[: ]+)429\b/i.test(text)) return "proxy-rate-limit";
  if (/(?:HTTP |API Error:? |status(?: code)?[: ]+)(?:5[0-9]{2})\b/i.test(text)) return "proxy-server-error";
  if (/ETIMEDOUT|TimeoutError|(?:connection|request|fetch|network|socket) (?:has )?timed out/i.test(text)) return "transport-timeout";
  if (/ECONNRESET|ECONNREFUSED|EPIPE|connection (?:was )?(?:closed|reset|refused)|socket hang up|failed to connect/i.test(text)) return "transport-reset";
  return undefined;
}

export function waitForJudgeRetry(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function claudeTransportFailure(text: string) {
  const reason = transportFailure(text);
  if (!reason) return undefined;
  return new JudgeToolError("Claude CLI transport failed before a model answer", reason, {
    attempts: 0, multipleSubmitTurns: 0, unexpectedReadTurns: 0,
  });
}

export type Judge = {
  model: string;
  effort: string;
  /** The tool instruction a prompt ends with, for a judge working on `checkout`. */
  tools(checkout: string): string;
  ask(input: { prompt: string; schema: object; checkout: string; base?: string | null; validate?: (answer: unknown) => void }, signal?: AbortSignal): Promise<JudgeAnswer>;
};

type Common = { baseUrl: string; key: string; model: string; effort: string; /** Where each session's own folder is made. */ workRoot: string };

const lastLines = (text: string) => text.trim().split("\n").slice(-3).join(" ").slice(-500);

function spawnText(command: string, args: string[], options: { cwd: string; env: Record<string, string>; input: string; signal?: AbortSignal }) {
  options.signal?.throwIfAborted();
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    // Start the session here, before bubblewrap forks. Its child can be waiting for
    // the launcher's startup signal with both pipes open and no parent-death signal yet.
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const stop = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    options.signal?.addEventListener("abort", stop, { once: true });
    let stdout = "";
    let stderr = "";
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => resolve({ code: 1, stdout, stderr: `${stderr}${error.message}` }));
    child.on("close", (code) => {
      options.signal?.removeEventListener("abort", stop);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * The Claude CLI with Lakitu's flags: an empty working folder, no user settings, hooks or MCP, and
 * Read, Glob, Grep and three read-only git commands on the checkout. `hide` (default: the user's
 * home and runtime folder) is covered by an empty folder, apart from the checkout, the session's
 * folder and the CLI.
 */
export function claudeJudge(options: Common & { claude: string; bwrap: string; hide?: string[]; requireReportedModel?: boolean }): Judge {
  const tools = (checkout: string) =>
    `Use Read, Glob and Grep on ${checkout}, and git show, git diff and git log as single plain commands of the form \`git -C ${checkout} <command> ...\`.`;
  return {
    model: options.model,
    effort: options.effort,
    tools,
    async ask({ prompt, schema, checkout }, signal) {
      const claude = await realpath(options.claude);
      const work = await mkdtemp(`${options.workRoot}/claude-`);
      for (const folder of ["home", "config", "cwd", "tmp"]) await mkdir(`${work}/${folder}`, { recursive: true });
      const hide = options.hide ?? [process.env.HOME, process.env.XDG_RUNTIME_DIR].filter((path): path is string => !!path);
      const hidden = (await Promise.all(hide.map((path) => realpath(path).catch(() => null)))).filter((path): path is string => path !== null);
      const real = await realpath(checkout);
      const shown = [dirname(claude), real];
      // Each secret file is covered by an empty file, and each secret folder by an empty folder. A symlink
      // can't be mounted over; its target is hidden where it lives (in the checkout, or in the hidden home).
      const secrets = await Promise.all(
        (await listSecretFiles(real)).map(async (path) => {
          const entry = await lstat(`${real}/${path}`).catch(() => null);
          if (!entry || entry.isSymbolicLink()) return [];
          return entry.isDirectory() ? ["--tmpfs", `${real}/${path}`] : ["--ro-bind", "/dev/null", `${real}/${path}`];
        }),
      );
      const sandbox = [
        "--die-with-parent", "--unshare-pid",
        "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
        ...hidden.flatMap((path) => ["--tmpfs", path]),
        ...shown.flatMap((path) => ["--ro-bind", path, path]),
        ...secrets.flat(),
        "--bind", work, work,
        "--chdir", `${work}/cwd`,
      ];
      const git = ["show", "diff", "log"].map((command) => `Bash(git -C ${checkout} ${command}:*)`);
      const args = [
        "--print",
        "--model", options.model, "--effort", options.effort,
        "--setting-sources", "project", "--strict-mcp-config",
        "--settings", '{"disableAllHooks":true}',
        "--add-dir", checkout,
        "--tools", "Read,Glob,Grep,Bash",
        "--allowedTools", ["Read", "Glob", "Grep", ...git].join(","),
        "--permission-mode", "dontAsk",
        "--json-schema", JSON.stringify(schema),
        "--output-format", "json",
      ];
      // The key goes in the environment, never on a command line other users could list.
      const env = {
        PATH: `${dirname(claude)}:/usr/local/bin:/usr/bin:/bin`,
        HOME: `${work}/home`,
        CLAUDE_CONFIG_DIR: `${work}/config`,
        TMPDIR: `${work}/tmp`,
        ANTHROPIC_BASE_URL: options.baseUrl.replace(/\/v1\/?$/, ""),
        ANTHROPIC_API_KEY: options.key,
      };
      const started = Date.now();
      try {
        const ran = await spawnText(options.bwrap, [...sandbox, "--", claude, ...args], { cwd: work, env, input: prompt, ...(signal ? { signal } : {}) });
        let result: { is_error?: boolean; result?: string; structured_output?: unknown; usage?: Record<string, number>; modelUsage?: unknown };
        try {
          result = JSON.parse(ran.stdout);
        } catch {
          const transport = claudeTransportFailure(ran.stderr || ran.stdout);
          if (transport) throw transport;
          throw new Error(`claude exited ${ran.code} without a JSON result: ${lastLines(ran.stderr || ran.stdout)}`);
        }
        if (ran.code !== 0 || result.is_error || result.structured_output === undefined) {
          const text = result.result ?? ran.stderr;
          const reportedModels = Object.keys(result.modelUsage ?? {});
          if (!reportedModels.length && !result.usage?.output_tokens) {
            const transport = claudeTransportFailure(text);
            if (transport) throw transport;
          }
          throw new Error(`claude exited ${ran.code}: ${lastLines(text)}`);
        }
        if (options.requireReportedModel && (!result.modelUsage || !Object.hasOwn(result.modelUsage, options.model))) {
          throw new JudgeModelMismatch("Claude CLI did not report the requested model");
        }
        const usage = result.usage ?? {};
        const cached = usage.cache_read_input_tokens ?? 0;
        return {
          answer: result.structured_output,
          ms: Date.now() - started,
          usage: {
            input_tokens: (usage.input_tokens ?? 0) + cached + (usage.cache_creation_input_tokens ?? 0),
            cached_input_tokens: cached,
            output_tokens: usage.output_tokens ?? 0,
            reasoning_output_tokens: 0,
          },
        };
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Codex in trunkr's Codex sandbox (no network, a read-only filesystem, the user's home denied
 * apart from the checkout and the session's folder), working in the checkout, which is the gate's
 * own clone with its own .git, as in CI mode.
 */
export function codexJudge(options: Common & { codex: string; hostEnv: Record<string, string | undefined> }): Judge {
  return {
    model: options.model,
    effort: options.effort,
    tools: () =>
      "This run has a shell and no other tools, and starts in the checkout. Read files with `cat`, `sed -n` or `git show`, search with `rg` or `git grep`, and see the change with `git diff` and `git log`; pipes are fine.",
    async ask({ prompt, schema, checkout }, signal) {
      const head = (await spawnText("git", ["rev-parse", "HEAD"], { cwd: checkout, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, input: "" })).stdout.trim();
      const change: Change = {
        repo: checkout,
        checkout,
        policyCommit: head,
        base: head,
        head,
        mergeBase: head,
        paths: [],
        text: { body: "", origin: "unavailable" },
        git: { GIT_DIR: `${checkout}/.git`, GIT_ATTR_SOURCE: head },
      };
      const work = await mkdtemp(`${options.workRoot}/codex-`);
      const launch = {
        codex: options.codex,
        runDir: work,
        runner: "ci" as const,
        baseUrl: options.baseUrl,
        model: options.model,
        key: options.key,
        secretPaths: await listSecretFiles(checkout),
        hostEnv: options.hostEnv,
      };
      const started = Date.now();
      const session = await openSession(launch, change);
      try {
        const result = await session.exec({ prompt, schema: strictSchema(schema), effort: options.effort }, signal ?? new AbortController().signal);
        if (result.aborted) throw new Error("codex was stopped");
        if (result.stoppedFor.length) throw new Error(`codex stopped: the session produced ${result.stoppedFor.join(", ")}`);
        if (result.code !== 0) throw new Error(`codex exited ${result.code}${result.error ? `: ${result.error}` : ""}`);
        if (result.lastMessage === null) throw new Error("codex left no final message");
        const usage = result.usage.reduce(
          (sum, turn) => ({
            input_tokens: sum.input_tokens + turn.input_tokens,
            cached_input_tokens: sum.cached_input_tokens + turn.cached_input_tokens,
            output_tokens: sum.output_tokens + turn.output_tokens,
            reasoning_output_tokens: sum.reasoning_output_tokens + turn.reasoning_output_tokens,
          }),
          { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
        );
        return { answer: JSON.parse(result.lastMessage) as unknown, ms: Date.now() - started, usage };
      } finally {
        await session.close();
        await rm(work, { recursive: true, force: true });
      }
    },
  };
}

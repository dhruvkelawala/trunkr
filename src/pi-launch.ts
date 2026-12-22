// Starts one Pi session so that nothing the change adds, and nothing from this machine's own Pi,
// Bun or home setup, reaches the model as instructions, tools or credentials. Pi runs in RPC mode
// with no built-in tools, no discovered resources and trunkr's extension, which owns every tool.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Change } from "./change.ts";
import type { PassUsage } from "./engine.ts";
import { reviewTools, type ExtensionConfig } from "./pi/extension.ts";
import type { Sandbox } from "./pi/sandbox.ts";
import { filesystemPolicy, gitBinDir, refuseCredentialConfig, type PassWorkspace, type Runner } from "./sandbox-policy.ts";

export type PiLaunchOptions = {
  /** Pi's `dist/bundle/cli.js`, as ci/install-pi.sh installs it. It runs under Bun. */
  pi: string;
  /** The bubblewrap used on Linux. */
  bwrap: string;
  runDir: string;
  workspace?: PassWorkspace;
  runner: Runner;
  baseUrl: string;
  key: string;
  /** Paths, relative to the checkout, the sandbox must not read. */
  secretPaths: readonly string[];
  /** The environment trunkr runs in, for HOME and the runner's directories. */
  hostEnv: Record<string, string | undefined>;
};

export type Usage = Omit<PassUsage, "pass">;

export type PiRun = {
  /** The validated submission, as JSON text, or null when the session left none. */
  output: string | null;
  /** Tokens across the session's model calls, or null when it made none. */
  usage: Usage | null;
  /** Pi's exit code; null when a signal ended it. */
  code: number | null;
  /** Whether Pi answered the startup handshake with trunkr's extension loaded. */
  ready: boolean;
  /** The error of the session's last model call, when it failed. */
  modelError: string | null;
  /** Why the last submission was refused, when it was. */
  submitError: string | null;
  /** Whether the session was ended for refused submissions. */
  gaveUp: boolean;
  /** The last lines Pi wrote to stderr. */
  stderr: string;
  /** A tool call the review may not use, which stopped the session. */
  stoppedFor: string | null;
  /** Whether the signal stopped it. */
  aborted: boolean;
  /** Whether the session timed out before it was ready (`startupMs`). */
  timedOut: boolean;
};

const keyEnv = "TRUNKR_ENGINE_KEY";
/** Refused submissions that end a session, so a model that can't produce valid output doesn't loop until the deadline. */
export const refusedSubmissions = 3;
const extension = `${import.meta.dir}/pi/extension.ts`;
// Pi accepts a file or literal text. Resolve trunkr's own file before Pi starts in the checkout.
const systemPrompt = `${import.meta.dir}/../prompts/pi-system.md`;
/** How much of Pi's stderr is kept, from the end. */
const stderrTail = 16 * 1024;

/** Claude models that take adaptive thinking: Claude 5 and later, and Opus and Sonnet from 4.6. */
const adaptiveClaude = (model: string) => /^claude-([a-z]+-([5-9]|[1-9][0-9])|(opus|sonnet)-4-[6-9])\b/i.test(model);

/**
 * Pi's models.json for one model behind the endpoint: Claude models through Anthropic Messages at
 * the endpoint's root, every other model through the Responses API with strict function calling.
 * Claude gets no strict tools, because the report schema exceeds Anthropic's grammar size limit;
 * Pi and the extension check every submission instead.
 */
export function modelsConfig(model: string, baseUrl: string): object {
  const base = baseUrl.replace(/\/+$/, "");
  const levels = { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
  const entry = /^claude-/i.test(model)
    ? {
        id: model,
        reasoning: true,
        input: ["text"],
        contextWindow: adaptiveClaude(model) ? 1_000_000 : 200_000,
        maxTokens: adaptiveClaude(model) ? 128_000 : 32_000,
        compat: { supportsStrictTools: false, ...(adaptiveClaude(model) ? { forceAdaptiveThinking: true, supportsTemperature: false } : {}) },
        ...(adaptiveClaude(model) ? { thinkingLevelMap: { off: null, ...levels } } : {}),
      }
    : { id: model, reasoning: true, input: ["text"], contextWindow: 400_000, maxTokens: 128_000, compat: { supportsStrictMode: true }, thinkingLevelMap: { off: "none", ...levels } };
  const api = /^claude-/i.test(model) ? { baseUrl: base.replace(/\/v1$/, ""), api: "anthropic-messages" } : { baseUrl: base, api: "openai-responses" };
  return { providers: { trunkr: { ...api, apiKey: `$${keyEnv}`, models: [entry] } } };
}

/**
 * The sandbox a session's commands run in, for a session in `dir`: the Codex engine's denied
 * paths, plus Pi's own folder (`dir`/pi); and an environment of only the variables named here, with
 * an empty HOME (`dir`/home).
 */
export async function piSandbox(options: PiLaunchOptions, change: Change | null, dir: string): Promise<Sandbox> {
  const gitBin = await gitBinDir();
  const home = `${dir}/home`;
  await mkdir(home, { recursive: true });
  const policy = await filesystemPolicy({
    checkout: change?.checkout ?? null,
    runner: options.runner,
    runDir: options.runDir,
    secretPaths: options.secretPaths,
    hostEnv: options.hostEnv,
    readable: gitBin,
    engineHome: `${dir}/pi`,
    ...(options.workspace ? { workspace: options.workspace } : {}),
  });
  return {
    bwrap: options.bwrap,
    denied: Object.entries(policy).flatMap(([path, access]) => (access === "none" ? [path] : [])),
    env: {
      PATH: [...gitBin, "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      HOME: home,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TERM: "dumb",
      TZ: "UTC",
      PAGER: "cat",
      GIT_PAGER: "cat",
      GIT_NO_LAZY_FETCH: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      ...(change?.git ?? {}),
    },
  };
}

type Event = {
  type?: string;
  id?: string;
  command?: string;
  success?: boolean;
  error?: string;
  data?: { disposition?: string };
  toolName?: string;
  isError?: boolean;
  result?: { content?: { text?: string }[] };
  message?: { role?: string; stopReason?: string; errorMessage?: string; usage?: Record<string, number> };
};

/**
 * One Pi session to its end: `prompt` in, the submission that follows `schema` out. A null
 * change, as preflight uses, runs in an empty folder with no repository.
 */
export async function runPi(
  options: PiLaunchOptions,
  input: { change: Change | null; prompt: string; schema: object; model: string; effort: string; startupMs?: number },
  signal: AbortSignal,
): Promise<PiRun> {
  if (input.change) await refuseCredentialConfig(input.change, "Pi");
  const dir = await mkdtemp(`${options.workspace?.root ?? options.runDir}/pi-`);
  try {
    // Everything of Pi's own (its config, home and temp files) is under one folder the session's tools can't read.
    const own = `${dir}/pi`;
    const agent = `${own}/agent`;
    // A change with no checkout (a replay) runs in an empty folder of the run, never in a path named after its repo.
    const workDir = input.change?.checkout ?? `${dir}/work`;
    for (const path of [agent, `${own}/home`, `${own}/tmp`, workDir]) await mkdir(path, { recursive: true });
    const nonce = crypto.randomUUID();
    const config: ExtensionConfig = {
      schema: input.schema,
      outputFile: `${agent}/output.json`,
      readyFile: `${agent}/ready`,
      nonce,
      reminders: 2,
      refusedSubmissions,
      cwd: await realpath(workDir),
      sandbox: await piSandbox(options, input.change, dir),
      outputBytes: 50 * 1024,
      outputLines: 2000,
      readBytes: 50 * 1024,
      readLines: 2000,
      commandSeconds: 60,
      maxCommandSeconds: 300,
    };
    await writeFile(`${agent}/models.json`, JSON.stringify(modelsConfig(input.model, options.baseUrl)));
    await writeFile(`${agent}/config.json`, JSON.stringify(config));

    const bun = process.execPath;
    const env = {
      PATH: [dirname(bun), ...(await gitBinDir()), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      HOME: `${own}/home`,
      TMPDIR: `${own}/tmp`,
      PI_CODING_AGENT_DIR: agent,
      PI_OFFLINE: "1",
      TRUNKR_PI_CONFIG: `${agent}/config.json`,
      [keyEnv]: options.key,
    };
    // Pi runs in the checkout, so Bun must not load the checkout's .env or bunfig.toml.
    const args = [
      "--no-env-file", "--config=/dev/null", options.pi,
      "--agent-dir", agent, "--mode", "rpc", "--no-session", "--no-builtin-tools", "--no-extensions", "--no-mcp",
      "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve", "--offline",
      "--system-prompt", await realpath(systemPrompt),
      "-e", extension, "--provider", "trunkr", "--model", input.model, "--thinking", input.effort,
    ];
    const allowed = new Set<string>(reviewTools);
    const result = { ready: false, settled: false, stoppedFor: null as string | null, modelError: null as string | null, usage: null as Usage | null, promptError: null as string | null, submitError: null as string | null, refused: 0 };

    signal.throwIfAborted();
    const ran = await session(bun, args, { cwd: workDir, env, signal, startupMs: input.startupMs ?? 60_000 }, (event, send, stop) => {
      if (event.type === "response" && event.id === "ready") {
        // Read at once, so a Pi that exits right after answering can't be mistaken for one without the extension.
        if (event.success && readText(config.readyFile) === nonce) {
          result.ready = true;
          send({ id: "prompt", type: "prompt", message: input.prompt });
        } else stop();
      } else if (event.type === "response" && event.id === "prompt") {
        if (!event.success || event.data?.disposition === "handled") {
          result.promptError = event.error ?? "Pi did not start a run for the prompt";
          stop();
        }
      } else if (event.type === "tool_execution_end" && !allowed.has(event.toolName ?? "") && !event.isError) {
        // The extension blocks every other tool before it runs, and Pi answers a name it doesn't know
        // with an error the model sees. A tool that isn't trunkr's and still ran means that failed.
        result.stoppedFor = event.toolName ?? "an unnamed tool";
        stop();
      } else if (event.type === "tool_execution_end" && event.toolName === "submit_output") {
        result.submitError = event.isError ? (event.result?.content ?? []).map((part) => part.text ?? "").join(" ").slice(0, 600) : null;
        if (event.isError && ++result.refused >= refusedSubmissions) stop();
      } else if (event.type === "message_end" && event.message?.role === "assistant") {
        const { stopReason, errorMessage, usage } = event.message;
        result.modelError = stopReason === "error" ? (errorMessage ?? "the model call failed") : null;
        if (usage) result.usage = addUsage(result.usage, usage);
      } else if (event.type === "agent_settled") {
        result.settled = true;
        return "end";
      }
      return undefined;
    });

    const output = result.settled
      ? await readFile(config.outputFile)
          .then((bytes) => new TextDecoder().decode(bytes))
          .catch(() => null)
      : null;
    return {
      output,
      usage: result.usage,
      code: ran.code,
      ready: result.ready,
      modelError: result.modelError ?? result.promptError,
      submitError: result.submitError,
      gaveUp: result.refused >= refusedSubmissions,
      stderr: ran.stderr,
      stoppedFor: result.stoppedFor,
      aborted: ran.aborted,
      timedOut: ran.timedOut,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Pi reports input without cached tokens; trunkr counts them in, as the Responses API does. */
function addUsage(total: Usage | null, usage: Record<string, number>): Usage {
  const cached = usage.cacheRead ?? 0;
  return {
    input_tokens: (total?.input_tokens ?? 0) + (usage.input ?? 0) + cached + (usage.cacheWrite ?? 0),
    cached_input_tokens: (total?.cached_input_tokens ?? 0) + cached,
    output_tokens: (total?.output_tokens ?? 0) + (usage.output ?? 0),
    reasoning_output_tokens: (total?.reasoning_output_tokens ?? 0) + (usage.reasoning ?? 0),
  };
}

type Ran = { code: number | null; stderr: string; aborted: boolean; timedOut: boolean };

/**
 * Runs Pi in RPC mode in its own process group: sends the startup handshake, hands each event to
 * `onEvent` with a way to send a command and a way to kill the session, and closes stdin when
 * `onEvent` returns "end", which asks Pi to shut down. The whole group is killed when `signal`
 * aborts, when Pi isn't ready within `startupMs`, or when it hasn't exited 10 s after the end.
 */
function session(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; signal: AbortSignal; startupMs: number },
  onEvent: (event: Event, send: (command: object) => void, stop: () => void) => "end" | undefined,
): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const stop = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    let aborted = false;
    let timedOut = false;
    let ready = false;
    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
    const startup = setTimeout(() => {
      if (ready) return;
      timedOut = true;
      stop();
    }, options.startupMs);
    let shutdown: number | undefined;
    const send = (record: object) => {
      if (!child.stdin.writableEnded) child.stdin.write(`${JSON.stringify(record)}\n`);
    };
    child.stdin.on("error", () => {});
    send({ id: "ready", type: "get_state" });

    let pending = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      // Search only the new text for the line's end, so a line of many megabytes isn't rescanned per chunk.
      const searched = pending.length;
      pending += chunk;
      let newline = pending.indexOf("\n", searched);
      while (newline !== -1) {
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
        let event: Event;
        try {
          event = JSON.parse(line) as Event;
        } catch {
          continue;
        }
        if (event.type === "message_update") continue;
        if (event.type === "response" && event.id === "ready") ready = true;
        if (onEvent(event, send, stop) === "end" && !child.stdin.writableEnded) {
          child.stdin.end();
          shutdown = setTimeout(stop, 10_000);
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-stderrTail);
    });
    const finish = (code: number | null, extra = "") => {
      clearTimeout(startup);
      if (shutdown !== undefined) clearTimeout(shutdown);
      options.signal.removeEventListener("abort", onAbort);
      // Pi's children, such as a sandboxed command still running, go with it.
      stop();
      resolve({ code, stderr: `${stderr}${extra}`, aborted, timedOut });
    };
    child.on("error", (error) => finish(1, error.message));
    child.on("close", (code) => finish(code));
  });
}

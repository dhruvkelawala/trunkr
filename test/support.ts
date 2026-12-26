import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Change } from "../src/change.ts";
import { codexEngine, type CodexEngineOptions } from "../src/codex-engine.ts";
import type { LaunchOptions } from "../src/codex-launch.ts";
import type { Engine, Preflight } from "../src/engine.ts";
import type { Formatted } from "../src/format.ts";
import { localTree } from "../src/local-tree.ts";
import { Pipeline, type Clock, type PipelineConfig } from "../src/pipeline.ts";
import { reportSchema, type Finding } from "../src/report.ts";
import type { Sink } from "../src/terminal-sink.ts";

export const trunkrHome = `${import.meta.dir}/..`;

/** Per-test timeout for tests that start real subprocesses (git, bun, bubblewrap, Codex or Pi), which can exceed Bun's 5 s default under load. */
export const subprocessTimeout = 30_000;

export const testEnv: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: tmpdir(),
  TMPDIR: tmpdir(),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

export async function run(
  cmd: string[],
  options: { cwd: string; env?: Record<string, string>; input?: string; allowFailure?: boolean },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: options.env ?? testEnv,
    stdin: options.input === undefined ? "ignore" : new Blob([options.input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0 && !options.allowFailure) throw new Error(`${cmd.join(" ")} failed (${code}): ${stderr}`);
  return { code, stdout, stderr };
}

export async function tempDir(prefix = "trunkr-test-"): Promise<string> {
  return mkdtemp(`${tmpdir()}/${prefix}`);
}

export type Repo = {
  dir: string;
  git(...args: string[]): Promise<string>;
  write(path: string, text: string | Uint8Array): Promise<void>;
};

export function repoAt(dir: string): Repo {
  return {
    dir,
    git: async (...args) => (await run(["git", ...args], { cwd: dir })).stdout,
    write: async (path, text) => {
      await mkdir(`${dir}/${path}`.replace(/\/[^/]*$/, ""), { recursive: true });
      await writeFile(`${dir}/${path}`, text);
    },
  };
}

/** A clone with `origin/main` at one commit holding `files`, checked out on branch `work`. */
export async function makeRepo(
  files: Record<string, string> = { "src/app.ts": "export const a = 1;\n" },
  root?: string,
): Promise<Repo> {
  const parent = root ?? (await tempDir());
  const origin = repoAt(`${parent}/origin`);
  await run(["git", "init", "-q", "--initial-branch=main", origin.dir], { cwd: parent });
  for (const [path, text] of Object.entries(files)) await origin.write(path, text);
  await origin.git("add", "-A");
  await origin.git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
  await run(["git", "clone", "-q", origin.dir, `${parent}/work`], { cwd: parent });
  const repo = repoAt(`${parent}/work`);
  await repo.git("checkout", "-q", "-b", "work");
  return repo;
}

/** Every file under `dir` with its bytes, for byte-for-byte comparisons. */
export async function snapshotDir(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = `${entry.parentPath}/${entry.name}`;
    files.set(path.slice(dir.length), new TextDecoder().decode(await readFile(path)));
  }
  return files;
}

export const finding = (overrides: Partial<Finding> = {}): Finding => ({
  path: "src/app.ts",
  start_line: 1,
  end_line: 1,
  severity: "high",
  category: "correctness",
  confidence: "high",
  title: "Off by one in the counter",
  input: "a counter at its limit",
  operation: "increments past the limit",
  consequence: "the total is wrong",
  ...overrides,
});

export const report = (findings: Finding[], reviewed = 1): string =>
  JSON.stringify({
    change_model: "Changes the counter.",
    findings,
    coverage: { status: "complete", all_changed_files: reviewed, selected_files: reviewed, reviewed_files: reviewed },
  });

export const verdicts = (answers: { matters?: "yes" | "no"; new_in_change?: "yes" | "no" | "unclear" }[]): string =>
  JSON.stringify({
    verdicts: answers.map((answer, index) => ({
      index,
      new_in_change: answer.new_in_change ?? "yes",
      intended: "no",
      premise: "holds",
      matters: answer.matters ?? "yes",
      reason: "checked",
    })),
  });

/**
 * How a real verifier answers `premise` for a bug an earlier push brought in. Told which commit is the merge
 * base, it finds the bug there too, so "the merge base had no such bug" fails. Otherwise it judges the head.
 */
export const comparing = (prompt: string, atHead: string): string => / is the merge base and /.test(prompt) ? "fails" : atHead;

/** Whether a verify call asks if new findings repeat nearby earlier ones, instead of judging them. */
export const comparesPairs = (prompt: string): boolean => prompt.includes("reported the same problem twice");

type Step<I> = string | ((input: I) => Promise<string> | string);

export type FakeEngine = Engine & { calls: string[]; prompts: string[] };

/** A scripted engine. Each step is the text to return, or a function run with the call's input. */
export function fakeEngine(script: {
  preflight?: Preflight;
  review?: Step<Parameters<Engine["review"]>[0]>;
  verify?: Step<Parameters<Engine["verify"]>[0]>;
}): FakeEngine {
  const calls: string[] = [];
  const prompts: string[] = [];
  return {
    name: "fake",
    calls,
    prompts,
    async preflight() {
      calls.push("preflight");
      return script.preflight ?? { ok: true };
    },
    async review(input) {
      calls.push("review");
      prompts.push(input.prompt);
      const step = script.review ?? report([]);
      return typeof step === "string" ? step : step(input);
    },
    async walkthrough() {
      calls.push("walkthrough");
      return JSON.stringify({ summary: "Updates the application.", changes: [] });
    },
    async verify(input) {
      calls.push("verify");
      const step = script.verify ?? verdicts(input.findings.map(() => ({})));
      return typeof step === "string" ? step : step(input);
    },
  };
}

export type RecordingSink = Sink & { delivered: Formatted[] };

export function recordingSink(): RecordingSink {
  const delivered: Formatted[] = [];
  return {
    delivered,
    async deliver(result) {
      delivered.push(result);
    },
  };
}

/** A clock whose deadline fires at once when `expired`, and never otherwise. */
export function fakeClock(expired = false): Clock {
  return {
    now: () => 0,
    sleep: () => (expired ? Promise.resolve() : new Promise(() => {})),
  };
}

/** A saved review with one finding, for `--saved-report`. */
export async function savedReview(findings = [finding({ title: "Counter overflows" })]): Promise<string> {
  const dir = await tempDir();
  await writeFile(`${dir}/report.json`, report(findings));
  await writeFile(`${dir}/verdicts.json`, verdicts(findings.map(() => ({}))));
  return dir;
}

export const config = (overrides: Partial<PipelineConfig> = {}): PipelineConfig => ({
  deadlineMs: 55 * 60_000,
  secrets: [],
  model: null,
  ...overrides,
});

/** Reviews `repo`'s local work with an engine that finds nothing, and returns what the engine and sink saw. */
export async function reviewLocal(repo: Repo) {
  const engine = fakeEngine({ review: report([]) });
  const sink = recordingSink();
  const result = await Pipeline.run(localTree({ repo: repo.dir, runDir: await tempDir() }), config(), engine, sink, fakeClock());
  const delivered = sink.delivered[0];
  if (!delivered) throw new Error("nothing was delivered");
  return { result, prompt: engine.prompts[0] ?? "", outcome: delivered.outcome, summary: delivered.summary };
}
/** The Codex under test: TRUNKR_CODEX, or `codex` on PATH, as installed by ci/install-codex.sh. */
export const codexPath = process.env.TRUNKR_CODEX ?? Bun.which("codex") ?? "codex";

/** A repo with one changed file, snapshotted by LocalTree into a fresh run directory. */
export async function localChange(files?: Record<string, string>) {
  const repo = await makeRepo(files);
  await repo.write("src/app.ts", "export const a = 2;\n");
  const runDir = await tempDir();
  const source = localTree({ repo: repo.dir, runDir });
  return { repo, runDir, source, change: await source.resolve() };
}

/** Launch options for a run with dummy credentials and an endpoint nothing listens on. */
export const launchOptions = (overrides: Partial<LaunchOptions> & { runDir: string }): LaunchOptions => ({
  codex: codexPath,
  runner: "local",
  baseUrl: "http://127.0.0.1:9/v1",
  model: "gpt-6.2-sol",
  key: dummyKey,
  secretPaths: [],
  hostEnv: process.env,
  ...overrides,
});

export const dummyKey = "trunkr-dummy-key-0123456789";

export type EndpointRequest = { path: string; authorization: string | null; body: Record<string, unknown> };

/** What the stand-in model does: answer with text, run one shell command first, or reply raw. */
export type ModelTurn = string | { shell: string } | Response;

/**
 * A local stand-in for a Responses API endpoint. Streaming requests (Codex) get the turn as
 * server-sent events; others (preflight) get one JSON response. A `{ shell }` turn asks Codex
 * to run the command through its shell tool, as a model would.
 */
export function responsesEndpoint(reply: (request: EndpointRequest) => ModelTurn = () => report([])) {
  const requests: EndpointRequest[] = [];
  const usage = { input_tokens: 111, input_tokens_details: { cached_tokens: 7 }, output_tokens: 22, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 133 };
  const server = Bun.serve({
    port: 0,
    async fetch(incoming) {
      const request = { path: new URL(incoming.url).pathname, authorization: incoming.headers.get("authorization"), body: await incoming.json() };
      requests.push(request);
      const turn = reply(request);
      if (turn instanceof Response) return turn;
      const item =
        typeof turn === "string"
          ? { type: "message", role: "assistant", id: "msg_1", status: "completed", content: [{ type: "output_text", text: turn }] }
          : {
              type: "custom_tool_call",
              id: "ctc_1",
              call_id: "call_1",
              name: "exec",
              status: "completed",
              input: `text(await tools.exec_command({ cmd: ${JSON.stringify(turn.shell)} }));`,
            };
      if (!request.body.stream) return Response.json({ id: "resp_1", status: "completed", output: [item], usage });
      const events = [
        { type: "response.created", response: { id: "resp_1" } },
        { type: "response.output_item.done", item },
        { type: "response.completed", response: { id: "resp_1", usage } },
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, requests, stop: () => server.stop(true) };
}

export const engineOptions = (overrides: Partial<CodexEngineOptions> & { runDir: string }): CodexEngineOptions => ({
  ...launchOptions(overrides),
  effort: "high",
  verifyEffort: "medium",
  ...overrides,
});

type ShellResult = { exit_code: number; output: string };

/**
 * Runs `command` in the shell of a real review session, the way the model would: the stand-in
 * model asks for it once, then answers with an empty report. Returns what the shell gave back.
 */
export async function shellInReview(
  command: string,
  options: Partial<CodexEngineOptions> & { runDir: string },
  change: Change,
): Promise<ShellResult> {
  const endpoint = responsesEndpoint((request) => (endpoint.requests.length === 1 ? { shell: command } : report([])));
  try {
    const engine = codexEngine(engineOptions({ ...options, baseUrl: endpoint.url }));
    await engine.review({ prompt: "review", schema: reportSchema, change }, new AbortController().signal);
    const input = (endpoint.requests[1]?.body.input ?? []) as { type: string; output?: { text: string }[] }[];
    const output = input.find((item) => item.type === "custom_tool_call_output")?.output ?? [];
    const result = output.map((part) => part.text).find((text) => text.startsWith("{"));
    if (!result) throw new Error(`the shell call returned nothing: ${JSON.stringify(output)}`);
    return JSON.parse(result) as ShellResult;
  } finally {
    endpoint.stop();
  }
}

/** A Change for a plain checkout, as CI mode reviews it: the checkout's own .git, no snapshot. */
export async function checkoutChange(repo: Repo): Promise<Change> {
  const head = (await repo.git("rev-parse", "HEAD")).trim();
  const base = (await repo.git("rev-parse", "origin/main")).trim();
  return {
    repo: repo.dir,
    checkout: repo.dir,
    policyCommit: base,
    base,
    head,
    mergeBase: (await repo.git("merge-base", base, head)).trim(),
    paths: [],
    text: { body: "", origin: "unavailable" },
    git: { GIT_DIR: `${repo.dir}/.git`, GIT_ATTR_SOURCE: base },
  };
}

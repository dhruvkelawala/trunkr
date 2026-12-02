// The Codex engine: each pass is one fresh, sandboxed `codex exec` session against a
// Responses API endpoint. Ported from Lakitu's scripts/codex-review.mjs (Argent Labs,
// with permission; see NOTICE).
import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import type { Change } from "./change.ts";
import { openSession, type LaunchOptions } from "./codex-launch.ts";
import type { Engine, PassUsage, Preflight } from "./engine.ts";
import { renderVerifyPrompt } from "./prompt.ts";
import { parseReport, reportSchema } from "./report.ts";

export type CodexEngineOptions = LaunchOptions & {
  effort: string;
  verifyEffort: string;
  /** How long preflight waits for the endpoint's answer. Default two minutes. */
  preflightTimeoutMs?: number;
};

const hostNote = (what: string) =>
  [
    "",
    "",
    "## Host note",
    "",
    "This run has a shell and no other tools. Read files with `cat`, `sed -n` or `git show`, and search with `rg` or `git grep`; pipes are fine.",
    `Do not modify any file. Your final message is the structured ${what}.`,
  ].join("\n");

type JsonSchema = {
  readonly type?: unknown;
  readonly enum?: readonly unknown[];
  readonly items?: object;
  readonly properties?: Readonly<Record<string, object>>;
  readonly required?: readonly string[];
};

/**
 * The schema as OpenAI's strict structured output needs it: every property required and no
 * extra properties. Optional properties become nullable instead.
 */
function strictSchema(input: object): Record<string, unknown> {
  const schema = input as JsonSchema;
  const copy: Record<string, unknown> = { ...schema };
  if (schema.properties) {
    const required = new Set(schema.required ?? []);
    copy.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, property]) => {
        const strict = strictSchema(property);
        if (required.has(name)) return [name, strict];
        const values = strict.enum as unknown[] | undefined;
        return [name, { ...strict, type: [strict.type, "null"], ...(values ? { enum: [...values, null] } : {}) }];
      }),
    );
    copy.required = Object.keys(schema.properties);
    copy.additionalProperties = false;
  }
  if (schema.items) copy.items = strictSchema(schema.items);
  return copy;
}

/** Why `codex` is not a codex-package install, whose bundled bwrap and rg the sandbox needs. */
async function packageProblem(codex: string): Promise<string | null> {
  let real: string;
  try {
    real = await realpath(codex);
  } catch {
    return `Codex was not found at ${codex}`;
  }
  const root = dirname(dirname(real));
  for (const part of ["codex-resources/bwrap", "codex-path/rg"]) {
    if (!(await Bun.file(`${root}/${part}`).exists())) {
      return `Codex at ${real} is not a codex-package install: no ${part} beside bin/codex (install it with ci/install-codex.sh)`;
    }
  }
  return null;
}

const preflightPrompt =
  "This is a connectivity check for a code reviewer. Reply with the review report of an empty change: " +
  'change_model "empty change", no findings, and coverage status "nothing-selected" with every count 0.';

function errorText(text: string): string {
  try {
    const body = JSON.parse(text) as { error?: string | { message?: string } };
    const message = typeof body.error === "string" ? body.error : body.error?.message;
    if (message) return message;
  } catch {}
  return text.trim().slice(0, 200);
}

/**
 * One request to the endpoint's Responses API with the real strict report schema, so a wrong
 * URL, key, API shape or schema handling fails before a review starts.
 */
async function probe(options: CodexEngineOptions, signal: AbortSignal): Promise<Preflight> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/responses`;
  const refuse = (reason: string): Preflight => ({ ok: false, reason });
  const limit = options.preflightTimeoutMs ?? 120_000;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), limit);
  signal.addEventListener("abort", () => timeout.abort(), { once: true });
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${options.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: options.model,
        input: preflightPrompt,
        store: false,
        text: { format: { type: "json_schema", name: "review_report", strict: true, schema: strictSchema(reportSchema) } },
      }),
      signal: timeout.signal,
    });
    text = await response.text();
  } catch (error) {
    if (timeout.signal.aborted && !signal.aborted) return refuse(`${url} did not answer within ${limit / 1000} s`);
    return refuse(`could not reach ${url}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 401 || response.status === 403) return refuse(`${url} refused the key (HTTP ${response.status})`);
  if ([404, 405, 501].includes(response.status)) return refuse(`${url} has no Responses API (HTTP ${response.status})`);
  if (!response.ok) {
    const message = errorText(text);
    if (/schema/i.test(text)) return refuse(`${url} rejected the strict output schema: ${message}`);
    return refuse(`${url} answered HTTP ${response.status}: ${message}`);
  }
  let body: { output?: { type?: string; content?: { type?: string; text?: string }[] }[] };
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  if (!Array.isArray(body.output)) return refuse(`${url} did not answer like a Responses API`);
  const answer = body.output
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "output_text")
    .map((part) => part.text ?? "")
    .join("");
  try {
    parseReport(answer);
  } catch (error) {
    return refuse(`${url} broke the strict output schema: ${(error as Error).message}`);
  }
  return { ok: true };
}

export function codexEngine(options: CodexEngineOptions): Engine {
  const usage: PassUsage[] = [];

  async function pass(
    name: PassUsage["pass"],
    input: { change: Change; prompt: string; schema: object; effort: string },
    signal: AbortSignal,
  ): Promise<string> {
    const session = await openSession(options, input.change);
    try {
      const result = await session.exec({ prompt: input.prompt, schema: strictSchema(input.schema), effort: input.effort }, signal);
      usage.push(...result.usage.map((tokens) => ({ pass: name, ...tokens })));
      if (result.aborted) throw new Error(`codex was stopped in the ${name} pass`);
      if (result.stoppedFor.length > 0) {
        throw new Error(`codex stopped: the ${name} pass produced ${result.stoppedFor.join(", ")}, which a review may not use`);
      }
      if (result.code !== 0) throw new Error(`codex exited ${result.code} in the ${name} pass${result.error ? `: ${result.error}` : ""}`);
      if (result.lastMessage === null) throw new Error(`codex left no final message in the ${name} pass`);
      return result.lastMessage;
    } finally {
      await session.close();
    }
  }

  return {
    name: "codex",
    async preflight(signal) {
      const problem = await packageProblem(options.codex);
      return problem ? { ok: false, reason: problem } : probe(options, signal);
    },
    review: ({ prompt, schema, change }, signal) =>
      pass("review", { change, prompt: prompt + hostNote("report"), schema, effort: options.effort }, signal),
    verify: ({ findings, schema, change }, signal) =>
      pass(
        "verify",
        { change, prompt: renderVerifyPrompt(change, findings) + hostNote("list of verdicts"), schema, effort: options.verifyEffort },
        signal,
      ),
    usage: () => [...usage],
  };
}

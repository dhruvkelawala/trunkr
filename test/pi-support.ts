// Test support for the Pi engine: the pinned Pi, a bubblewrap, and a stand-in model endpoint
// that speaks both APIs Pi uses, the Responses API (GPT models) and Anthropic Messages (Claude).
import { dirname } from "node:path";
import type { Change } from "../src/change.ts";
import { piEngine, type PiEngineOptions } from "../src/pi-engine.ts";
import { reportSchema, strictSchema, verdictSchema } from "../src/report.ts";
import { codexPath, dummyKey, report } from "./support.ts";

/** Pi's cli.js as ci/install-pi.sh installs it: TRUNKR_PI, or the gate's tools directory. */
export const piPath =
  process.env.TRUNKR_PI ?? `${process.env.HOME}/.cache/trunkr/tools/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`;

/** TRUNKR_BWRAP, bwrap on PATH, or the one bundled with the pinned Codex. */
export const bwrapPath = process.env.TRUNKR_BWRAP || Bun.which("bwrap") || `${dirname(dirname(codexPath))}/codex-resources/bwrap`;

/** Each Pi session starts a Bun process and loads Pi's bundle; multi-pass tests start several sessions and have exceeded 30 s under heavy load (#21). */
export const piTimeout = 60_000;

export type ModelRequest = { path: string; key: string | null; body: Record<string, any> };

/** One tool call the stand-in model makes: the tool's name and its input. */
export type Call = [name: string, input: Record<string, unknown>];

/** What the stand-in model does in one turn: call tools, answer with text, or reply raw. */
export type Turn = { calls: Call[] } | { text: string } | Response;

/** `value` as a model with strict function calling sends it: every optional property it leaves out as null. */
function strictForm(value: unknown, schema: Record<string, any>): unknown {
  if (Array.isArray(value)) return value.map((item) => strictForm(item, schema.items));
  if (typeof value !== "object" || value === null || !schema.properties) return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(schema.properties as Record<string, object>).map(([name, property]) => [name, name in record ? strictForm(record[name], property) : null]));
}

/** The submit_output call a model makes for a report or verdicts given as JSON text. */
export const submit = (json: string): Turn => {
  const value = JSON.parse(json) as Record<string, unknown>;
  return { calls: [["submit_output", strictForm(value, strictSchema("verdicts" in value ? verdictSchema : reportSchema)) as Record<string, unknown>]] };
};

/** The empty report, submitted the way a model would: through submit_output. */
export const submitEmpty: Turn = submit(report([]));

const usage = { input_tokens: 111, input_tokens_details: { cached_tokens: 7 }, output_tokens: 22, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 133 };

type Sse = { type: string; [field: string]: unknown };

function sse(events: Sse[]): Response {
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function responsesTurn(turn: Exclude<Turn, Response>, n: number): Response {
  const items =
    "text" in turn
      ? [{ type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: turn.text }] }]
      : turn.calls.map(([name, input], i) => ({ type: "function_call", id: `fc_${n}_${i}`, call_id: `call_${n}_${i}`, name, arguments: JSON.stringify(input), status: "completed" }));
  return sse([
    { type: "response.created", response: { id: `resp_${n}` } },
    ...items.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
    { type: "response.completed", response: { id: `resp_${n}`, status: "completed", usage } },
  ]);
}

function messagesTurn(turn: Exclude<Turn, Response>, n: number): Response {
  const blocks = "text" in turn ? [{ type: "text", text: turn.text }] : turn.calls.map(([name, input], i) => ({ type: "tool_use", id: `toolu_${n}_${i}`, name, input }));
  const events: Sse[] = [
    { type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: "stand-in", content: [], stop_reason: null, usage: { input_tokens: 100, cache_read_input_tokens: 7, output_tokens: 0 } } },
  ];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: (block as { text: string }).text } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { ...block, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify((block as { input: unknown }).input) } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: "text" in turn ? "end_turn" : "tool_use" }, usage: { output_tokens: 22 } });
  events.push({ type: "message_stop" });
  return sse(events);
}

/**
 * A local stand-in for the model. `reply` gets each request and its 0-based number and says
 * what the model does; by default it submits the empty report at once.
 */
export function modelEndpoint(reply: (request: ModelRequest, n: number) => Turn = () => submitEmpty) {
  const requests: ModelRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(incoming) {
      const path = new URL(incoming.url).pathname;
      const key = incoming.headers.get("x-api-key") ?? incoming.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
      const request = { path, key, body: await incoming.json() };
      requests.push(request);
      const turn = reply(request, requests.length - 1);
      if (turn instanceof Response) return turn;
      return path.endsWith("/messages") ? messagesTurn(turn, requests.length) : responsesTurn(turn, requests.length);
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, requests, stop: () => server.stop(true) };
}

/** What each tool call returned to the model, in call order, read from the request that followed the calls. */
export function toolResults(request: ModelRequest | undefined): string[] {
  if (!request) return [];
  if (request.path.endsWith("/messages")) {
    const last = (request.body.messages as { role: string; content: unknown }[]).at(-1);
    const blocks = Array.isArray(last?.content) ? (last.content as { type: string; content?: unknown }[]) : [];
    return blocks
      .filter((block) => block.type === "tool_result")
      .map((block) => (Array.isArray(block.content) ? (block.content as { text?: string }[]).map((part) => part.text ?? "").join("") : String(block.content ?? "")));
  }
  return (request.body.input as { type?: string; output?: unknown }[])
    .filter((item) => item.type === "function_call_output")
    .map((item) => (typeof item.output === "string" ? item.output : JSON.stringify(item.output)));
}

export const piOptions = (overrides: Partial<PiEngineOptions> & { runDir: string }): PiEngineOptions => ({
  pi: piPath,
  bwrap: bwrapPath,
  runner: "local",
  baseUrl: "http://127.0.0.1:9/v1",
  model: "gpt-6.2-sol",
  verifyModel: null,
  key: dummyKey,
  secretPaths: [],
  hostEnv: process.env,
  effort: "high",
  verifyEffort: "medium",
  ...overrides,
});

/**
 * Runs one review whose stand-in model first makes `calls`, then submits the empty report, and
 * returns what each call gave back to the model.
 */
export async function toolsInReview(calls: Call[], options: Partial<PiEngineOptions> & { runDir: string }, change: Change): Promise<string[]> {
  const endpoint = modelEndpoint((_request, n) => (n === 0 ? { calls } : submitEmpty));
  try {
    const engine = piEngine(piOptions({ ...options, baseUrl: endpoint.url }));
    await engine.review({ prompt: "review", schema: reportSchema, change }, new AbortController().signal);
    return toolResults(endpoint.requests[1]);
  } finally {
    endpoint.stop();
  }
}

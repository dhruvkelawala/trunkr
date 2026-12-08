import { git, gitPrefix } from "./git.ts";
import { JudgeModelMismatch, JudgeToolError, type Judge, type JudgeUsage } from "./gonogo-judges.ts";
import { isSecretPath } from "./selection-tables.ts";

const model = "gemini-4-neon";
const effort = "high";
const submit = "submit_calibration";
const turnLimit = 24;
const textLimit = 256 * 1024;
const declarations = [
  { name: "list_files", description: "List tracked source files whose path contains the query.", parameters: {
    type: "object", properties: { query: { type: "string" } }, required: ["query"],
  } },
  { name: "read_file", description: "Read up to 200 lines of a tracked text file from a one-based starting line.", parameters: {
    type: "object", properties: { path: { type: "string" }, start_line: { type: "integer" } }, required: ["path"],
  } },
  { name: "read_diff", description: "Read the change from the reviewed base for one tracked file.", parameters: {
    type: "object", properties: { path: { type: "string" } }, required: ["path"],
  } },
];

type Call = { name: string; id?: string; args?: Record<string, unknown> };
type Content = { role: string; parts: { functionCall?: Call; [key: string]: unknown }[] };
type Reply = {
  modelVersion?: string;
  candidates?: { content?: Content }[];
  usageMetadata?: { promptTokenCount?: number; cachedContentTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
};

async function checkoutTools(checkout: string, base: string | null, signal: AbortSignal) {
  const options = { cwd: checkout, signal };
  const tracked = await git(["-c", "core.fsmonitor=false", "ls-files", "--stage", "-z"], options);
  const files = new Map<string, string>();
  for (const entry of tracked.split("\0")) {
    const match = /^100(?:644|755) ([0-9a-f]{40,64}) 0\t([\s\S]+)$/.exec(entry);
    if (match && !isSecretPath(match[2]!)) files.set(match[2]!, match[1]!);
  }
  return async ({ name, args = {} }: Call): Promise<{ text: string } | { error: string }> => {
    if (name === "list_files") {
      const query = typeof args.query === "string" ? args.query : "";
      return { text: [...files.keys()].filter((path) => path.includes(query)).slice(0, 200).join("\n").slice(0, 16_384) };
    }
    const path = typeof args.path === "string" ? args.path : "";
    const blob = files.get(path);
    if (!blob) return { error: "File is unavailable." };
    if (name === "read_diff" && base && /^[a-f0-9]{40,64}$/.test(base)) {
      const bytes = await gitPrefix(["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", base, "HEAD", "--", path], options, 24_000);
      return { text: new TextDecoder().decode(bytes) };
    }
    if (name !== "read_file") return { error: "Tool is unavailable." };
    const start = typeof args.start_line === "number" && Number.isSafeInteger(args.start_line) && args.start_line > 0 ? args.start_line - 1 : 0;
    const bytes = await gitPrefix(["cat-file", "blob", blob], options, textLimit);
    if (bytes.includes(0)) return { error: "File is unavailable." };
    const text = new TextDecoder().decode(bytes).split("\n").slice(start, start + 200).join("\n");
    return { text: text.slice(0, 24_000) };
  };
}

/** Native Gemini function calling through the loopback CLIProxyAPI endpoint. */
export function neonJudge({ baseUrl, key }: { baseUrl: string; key: string }): Judge {
  const endpoint = new URL(`/v1beta/models/${model}:generateContent`, baseUrl);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.username || endpoint.password) {
    throw new Error("Neon requires a loopback CLIProxyAPI endpoint");
  }
  return {
    model,
    effort,
    tools: () => "Use list_files, read_file and read_diff to inspect the checkout. Call submit_calibration with your final answer.",
    async ask({ prompt, schema, checkout, base = null }, signal = AbortSignal.timeout(45 * 60_000)) {
      const started = Date.now();
      const tool = await checkoutTools(checkout, base, signal);
      const contents: Content[] = [{ role: "user", parts: [{ text: prompt }] }];
      const usage: JudgeUsage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
      const submitAnswer = { name: submit, description: "Submit the final calibration answer.", parameters: schema };
      for (let turn = 1; turn <= turnLimit; turn++) {
        const finalTurn = turn === turnLimit;
        const functionDeclarations = finalTurn ? [submitAnswer] : [...declarations, submitAnswer];
        const response = await fetch(endpoint.toString(), {
          method: "POST",
          redirect: "error",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({
            contents,
            generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } },
            tools: [{ functionDeclarations }],
            toolConfig: { functionCallingConfig: { mode: "ANY" } },
          }),
          signal,
        });
        if (!response.ok) throw new JudgeToolError(`CLIProxyAPI returned HTTP ${response.status}`);
        const reply = await response.json() as Reply;
        if (reply.modelVersion !== model) throw new JudgeModelMismatch("CLIProxyAPI did not report the requested Neon model");
        const tokens = reply.usageMetadata;
        usage.input_tokens += tokens?.promptTokenCount ?? 0;
        usage.cached_input_tokens += tokens?.cachedContentTokenCount ?? 0;
        usage.output_tokens += tokens?.candidatesTokenCount ?? 0;
        usage.reasoning_output_tokens += tokens?.thoughtsTokenCount ?? 0;
        const content = reply.candidates?.[0]?.content;
        const calls = content?.parts.flatMap(({ functionCall }) => functionCall ? [functionCall] : []) ?? [];
        if (!content || !calls.length) throw new JudgeToolError("Neon returned no usable tool call");
        if (calls.length === 1 && calls[0]!.name === submit) {
          return { answer: calls[0]!.args, ms: Date.now() - started, usage };
        }
        if (finalTurn) break;
        if (calls.some(({ id }) => !id)) throw new JudgeToolError("Neon returned a read tool call without the request id");
        const parts = await Promise.all(calls.map(async (call) => ({
          functionResponse: { name: call.name, id: call.id, response: await tool(call) },
        })));
        contents.push(content, { role: "user", parts });
      }
      throw new JudgeToolError("Neon did not submit an answer on its last tool turn");
    },
  };
}

import { expect, test } from "bun:test";
import { neonJudge } from "../src/gonogo-neon-judge.ts";
import { dummyKey, makeRepo } from "./support.ts";

test("Neon receives high effort and signed tool history, with text only from allowed checkout files", async () => {
  const repo = await makeRepo({ "example.ts": "export const value = 7492;\n", ".env": "TOKEN=hidden\n" });
  const requests: Record<string, unknown>[] = [];
  const model = "gemini-4-neon";
  const calls = ["example.ts", ".env", "../.git/config"].map((path, i) => ({
    thoughtSignature: `signature-${i}`,
    functionCall: { name: "read_file", args: { path }, id: `call-${i}` },
  }));
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      expect(new URL(request.url).pathname).toBe(`/v1beta/models/${model}:generateContent`);
      expect(request.headers.get("authorization")).toBe(`Bearer ${dummyKey}`);
      requests.push(await request.json() as Record<string, unknown>);
      return Response.json({
        modelVersion: model,
        usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 4, candidatesTokenCount: 5 },
        candidates: [{ content: { role: "model", parts: requests.length === 1 ? calls : [
          { functionCall: { name: "submit_calibration", args: { verdict: "checked" }, id: "finish" } },
        ] } }],
      });
    },
  });
  try {
    const judge = neonJudge({ baseUrl: `http://127.0.0.1:${server.port}`, key: dummyKey });
    const { answer, usage } = await judge.ask({
      checkout: repo.dir, prompt: "Check the code.",
      schema: { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] },
    });
    expect(answer).toEqual({ verdict: "checked" });
    expect(usage?.reasoning_output_tokens).toBe(8);
    expect(requests.map(({ generationConfig }) => generationConfig)).toEqual([
      { thinkingConfig: { thinkingLevel: "HIGH" } },
      { thinkingConfig: { thinkingLevel: "HIGH" } },
    ]);
    const transcript = requests[1]!.contents as { parts: unknown[] }[];
    expect(transcript[1]?.parts).toEqual(calls);
    expect(transcript[2]?.parts).toMatchObject([
      { functionResponse: { id: "call-0", name: "read_file", response: { text: "export const value = 7492;\n" } } },
      { functionResponse: { id: "call-1", name: "read_file", response: { error: "File is unavailable." } } },
      { functionResponse: { id: "call-2", name: "read_file", response: { error: "File is unavailable." } } },
    ]);
  } finally {
    server.stop(true);
  }
});

test("Neon must submit its judgement on the last turn if it keeps reading", async () => {
  const repo = await makeRepo({ "example.ts": "export const value = 1;\n" });
  const model = "gemini-4-neon";
  let turns = 0;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      const { tools } = await request.json();
      turns++;
      const finalOnly = tools[0].functionDeclarations.map(({ name }: { name: string }) => name).join() === "submit_calibration";
      const functionCall = finalOnly
        ? { name: "submit_calibration", args: { verdict: "checked" } }
        : { name: "list_files", id: `read-${turns}`, args: { query: "example" } };
      return Response.json({ modelVersion: model, candidates: [{ content: { role: "model", parts: [{ functionCall }] } }] });
    },
  });
  try {
    const judge = neonJudge({ baseUrl: `http://127.0.0.1:${server.port}`, key: dummyKey });
    const result = await judge.ask({
      checkout: repo.dir,
      prompt: "Check the code.",
      schema: { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] },
    });
    expect(turns).toBe(24);
    expect(result.answer).toEqual({ verdict: "checked" });
  } finally {
    server.stop(true);
  }
});

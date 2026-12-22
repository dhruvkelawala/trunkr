import { expect, setDefaultTimeout, test } from "bun:test";
import { neonJudge } from "../src/gonogo-neon-judge.ts";
import { dummyKey, makeRepo, subprocessTimeout } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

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
    expect(result.diagnostics).toEqual({ attempts: 1, multipleSubmitTurns: 0, unexpectedReadTurns: 0 });
  } finally {
    server.stop(true);
  }
});

test("Neon retries with the same context and accepts multiple submissions only when they agree", async () => {
  const repo = await makeRepo({ "example.ts": "export const value = 1;\n" });
  const requests: { contents: unknown }[] = [];
  const submission = (args: unknown) => ({ functionCall: { name: "submit_calibration", args } });
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      requests.push(await request.json());
      const choices = [
        [submission({ verdict: "left" }), submission({ verdict: "right" })],
        [{ functionCall: { name: "read_file", id: "unexpected", args: { path: "example.ts" } } }],
        [submission({ verdict: "checked", metadata: { a: 1, b: 2 } }),
          submission({ metadata: { b: 2, a: 1 }, verdict: "checked" })],
      ];
      return Response.json({
        modelVersion: "gemini-4-neon",
        candidates: [{ content: { role: "model", parts: choices[requests.length - 1] ?? [] } }],
      });
    },
  });
  try {
    const result = await neonJudge({ baseUrl: `http://127.0.0.1:${server.port}`, key: dummyKey }).ask({
      checkout: repo.dir, prompt: "Check the code.", schema: {},
    });
    expect(result.answer).toEqual({ verdict: "checked", metadata: { a: 1, b: 2 } });
    expect(result.diagnostics).toEqual({ attempts: 3, multipleSubmitTurns: 2, unexpectedReadTurns: 1 });
    expect(JSON.stringify(requests[1]?.contents)).toContain("Read-only inspection has ended");
    expect(requests[1]?.contents).toEqual(requests[2]?.contents);
    expect(requests.length).toBe(3);
  } finally {
    server.stop(true);
  }
});

test("Neon stops after two finalization retries when every answer conflicts", async () => {
  const repo = await makeRepo();
  let attempts = 0;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch() {
      attempts++;
      return Response.json({ modelVersion: "gemini-4-neon", candidates: [{ content: {
        role: "model", parts: ["first", "second"].map((verdict) => ({ functionCall: { name: "submit_calibration", args: { verdict } } })),
      } }] });
    },
  });
  try {
    const result = await neonJudge({ baseUrl: `http://127.0.0.1:${server.port}`, key: dummyKey })
      .ask({ checkout: repo.dir, prompt: "Check the code.", schema: {} })
      .catch((error: unknown) => error);
    expect(attempts).toBe(3);
    expect(result).toMatchObject({ reason: "finalization-exhausted", diagnostics: { attempts: 3, multipleSubmitTurns: 3, unexpectedReadTurns: 0 } });
  } finally {
    server.stop(true);
  }
});

test("a pre-answer proxy error retries without spending a submission attempt", async () => {
  const repo = await makeRepo();
  const contexts: unknown[] = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      contexts.push((await request.json()).contents);
      if (contexts.length === 1) return new Response("", { status: 503, headers: { "retry-after": "0" } });
      const content = contexts.length === 2
        ? { role: "model" }
        : { role: "model", parts: [{ functionCall: { name: "submit_calibration", args: { verdict: "checked" } } }] };
      return Response.json({ modelVersion: "gemini-4-neon", candidates: [{ content }] });
    },
  });
  try {
    const result = await neonJudge({ baseUrl: `http://127.0.0.1:${server.port}`, key: dummyKey })
      .ask({ checkout: repo.dir, prompt: "Check the code.", schema: {} });
    expect(result.answer).toEqual({ verdict: "checked" });
    expect(result.diagnostics).toEqual({ attempts: 2, multipleSubmitTurns: 0, unexpectedReadTurns: 0, infrastructureRetries: 1 });
    expect(contexts[0]).toEqual(contexts[1]);
    expect(JSON.stringify(contexts[2])).toContain("Read-only inspection has ended");
  } finally {
    server.stop(true);
  }
});

test("a real checkout read error after Neon answers is a failed judgement attempt", async () => {
  const repo = await makeRepo({ "example.ts": "export const value = 0;\n" });
  let requests = 0;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch() {
      requests++;
      return Response.json({ modelVersion: "gemini-4-neon", candidates: [{ content: {
        role: "model", parts: [{ functionCall: { name: "read_diff", id: "read-1", args: { path: "example.ts" } } }],
      } }] });
    },
  });
  try {
    const result = await neonJudge({ baseUrl: `http://127.0.0.1:${server.port}`, key: dummyKey })
      .ask({ checkout: repo.dir, base: "a".repeat(40), prompt: "Check the code.", schema: {} })
      .catch((error: unknown) => error);
    expect(requests).toBe(1);
    expect(result).toMatchObject({ reason: "read-tool-error", diagnostics: { attempts: 1 } });
  } finally {
    server.stop(true);
  }
});

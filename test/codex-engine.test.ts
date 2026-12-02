// The Codex engine through Pipeline.run: real Codex, a stand-in Responses endpoint and an
// inert dummy key. Needs the codex-package install (ci/install-codex.sh).
import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { codexEngine, type CodexEngineOptions } from "../src/codex-engine.ts";
import { Pipeline } from "../src/pipeline.ts";
import { config, dummyKey, fakeClock, launchOptions, makeRepo, recordingSink, report, responsesEndpoint, tempDir } from "./support.ts";

const engineOptions = (overrides: Partial<CodexEngineOptions> & { runDir: string }): CodexEngineOptions => ({
  ...launchOptions(overrides),
  effort: "high",
  verifyEffort: "medium",
  ...overrides,
});

async function review(options: { baseUrl: string; hostEnv?: Record<string, string | undefined> }, files?: Record<string, string>) {
  const repo = await makeRepo(files);
  await repo.write("src/app.ts", "export const a = 3;\n");
  const runDir = await tempDir();
  const sink = recordingSink();
  const { localTree } = await import("../src/local-tree.ts");
  const result = await Pipeline.run(
    localTree({ repo: repo.dir, runDir }),
    config({ secrets: [dummyKey], model: "gpt-6.2-sol" }),
    codexEngine(engineOptions({ runDir, ...options })),
    sink,
    fakeClock(),
  );
  return { result, outcome: sink.delivered[0]?.outcome };
}

describe("the Codex engine", () => {
  test("reviews through the endpoint with the key from env_key, a strict schema, no project docs or host config, and reports token usage", async () => {
    const endpoint = responsesEndpoint();
    const hostHome = await tempDir();
    await mkdir(`${hostHome}/.codex`, { recursive: true });
    await writeFile(`${hostHome}/.codex/config.toml`, 'developer_instructions = "HOST-CONFIG-MARKER"\n');
    try {
      const { result, outcome } = await review(
        { baseUrl: endpoint.url, hostEnv: { ...process.env, HOME: hostHome, CODEX_HOME: `${hostHome}/.codex` } },
        { "src/app.ts": "export const a = 1;\n", "AGENTS.md": "AGENTS-DOC-MARKER\n", ".codex/config.toml": 'developer_instructions = "REPO-CONFIG-MARKER"\n' },
      );

      expect({ status: result.status, warning: result.warning }).toEqual({ status: "complete", warning: null });
      expect(outcome?.usage).toEqual([{ pass: "review", input_tokens: 111, cached_input_tokens: 7, output_tokens: 22, reasoning_output_tokens: 3 }]);
      const [request] = endpoint.requests;
      expect(request?.path).toBe("/v1/responses");
      expect(request?.authorization).toBe(`Bearer ${dummyKey}`);
      expect(request?.body.model).toBe("gpt-6.2-sol");
      expect((request?.body.text as { format: { strict: boolean; schema: { additionalProperties: boolean } } }).format).toMatchObject({
        strict: true,
        schema: { additionalProperties: false },
      });
      expect(JSON.stringify(request?.body)).not.toMatch(/AGENTS-DOC-MARKER|REPO-CONFIG-MARKER|HOST-CONFIG-MARKER/);
    } finally {
      endpoint.stop();
    }
  });
});

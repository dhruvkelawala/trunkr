// The Codex engine through Pipeline.run: real Codex, a stand-in Responses endpoint and an
// inert dummy key. Needs the codex-package install (ci/install-codex.sh).
import { describe, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { codexEngine, type CodexEngineOptions } from "../src/codex-engine.ts";
import { localTree } from "../src/local-tree.ts";
import { Pipeline } from "../src/pipeline.ts";
import { reportSchema } from "../src/report.ts";
import {
  checkoutChange,
  config,
  dummyKey,
  engineOptions,
  fakeClock,
  localChange,
  makeRepo,
  recordingSink,
  responsesEndpoint,
  run,
  subprocessTimeout,
  tempDir,
} from "./support.ts";

async function review(options: { baseUrl: string; hostEnv?: Record<string, string | undefined> }, files?: Record<string, string>) {
  const repo = await makeRepo(files);
  await repo.write("src/app.ts", "export const a = 3;\n");
  const runDir = await tempDir();
  const sink = recordingSink();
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
  }, subprocessTimeout);

  describe("preflight", () => {
    const preflight = async (baseUrl: string, overrides: Partial<CodexEngineOptions> = {}) =>
      codexEngine(engineOptions({ runDir: await tempDir(), baseUrl, ...overrides })).preflight(new AbortController().signal);
    const error = (status: number, message: string, code = "") =>
      () => Response.json({ error: { message, type: "invalid_request_error", code } }, { status });

    test("passes an endpoint that answers the real strict report schema", async () => {
      const endpoint = responsesEndpoint();
      try {
        expect(await preflight(endpoint.url)).toEqual({ ok: true });
        const format = (endpoint.requests[0]?.body.text as { format: { schema: any } }).format;
        const finding = format.schema.properties.findings.items;
        expect(endpoint.requests[0]?.authorization).toBe(`Bearer ${dummyKey}`);
        expect(format).toMatchObject({ type: "json_schema", strict: true, schema: { additionalProperties: false } });
        expect(finding.required).toEqual(Object.keys(finding.properties));
        expect(finding.additionalProperties).toBe(false);
        expect(finding.properties.start_line).toEqual({ type: ["integer", "null"] });
        expect(finding.properties.severity).toEqual({ type: "string", enum: ["critical", "high", "medium", "low"] });
        expect(format.schema.properties.coverage.properties.skipped).toEqual({
          type: ["array", "null"],
          items: {
            type: "object",
            required: ["path", "reason"],
            properties: { path: { type: "string" }, reason: { type: "string" } },
            additionalProperties: false,
          },
        });
      } finally {
        endpoint.stop();
      }
    });

    const refusals: { name: string; reply?: () => string | Response; reason: RegExp }[] = [
      { name: "a refused connection", reason: /^could not reach http:\/\/127\.0\.0\.1:\d+\/v1\/responses: / },
      { name: "no Responses API", reply: () => new Response("404 page not found", { status: 404 }), reason: /has no Responses API \(HTTP 404\)/ },
      { name: "an answer that is not a Responses API response", reply: () => Response.json({ choices: [] }), reason: /did not answer like a Responses API/ },
      { name: "a refused key", reply: error(401, "Invalid API key"), reason: /refused the key \(HTTP 401\)/ },
      { name: "a rejected schema", reply: error(400, "Invalid schema for response_format", "invalid_json_schema"), reason: /rejected the strict output schema: Invalid schema for response_format/ },
      { name: "an answer that breaks the schema", reply: () => JSON.stringify({ change_model: "x", findings: "none" }), reason: /broke the strict output schema: review report is missing coverage/ },
    ];
    for (const { name, reply, reason } of refusals) {
      test(`reports ${name}`, async () => {
        const endpoint = responsesEndpoint(reply);
        if (!reply) endpoint.stop();
        try {
          const result = await preflight(endpoint.url);
          expect(result.ok).toBe(false);
          expect(result.ok ? "" : result.reason).toMatch(reason);
        } finally {
          endpoint.stop();
        }
      });
    }

    test("gives up on an endpoint that never answers", async () => {
      const endpoint = responsesEndpoint(() => new Response(new ReadableStream({ start() {} })));
      try {
        const started = Date.now();
        const result = await preflight(endpoint.url, { preflightTimeoutMs: 300 });
        expect(result.ok ? "" : result.reason).toMatch(/did not answer within 0\.3 s/);
        expect(Date.now() - started).toBeLessThan(5_000);
      } finally {
        endpoint.stop();
      }
    });

    test("reports a Codex that is not a codex-package install", async () => {
      const endpoint = responsesEndpoint();
      const lone = `${await tempDir()}/codex`;
      await writeFile(lone, "#!/bin/sh\n");
      await chmod(lone, 0o755);
      try {
        const result = await preflight(endpoint.url, { codex: lone });
        expect(result.ok ? "" : result.reason).toMatch(/is not a codex-package install: no codex-resources\/bwrap/);
        expect(endpoint.requests).toEqual([]);
      } finally {
        endpoint.stop();
      }
    });
  });

  test("a disallowed event stops the session at once", async () => {
    const standIn = `${await tempDir()}/codex`;
    await writeFile(
      standIn,
      `#!/bin/sh\necho '{"type":"item.started","item":{"type":"file_change"}}'\nsleep 30\necho '{"type":"turn.completed","usage":{}}'\n`,
    );
    await chmod(standIn, 0o755);
    const { runDir, change } = await localChange();
    const engine = codexEngine(engineOptions({ runDir, codex: standIn }));
    const started = Date.now();

    const error = await engine.review({ prompt: "review", schema: reportSchema, change }, new AbortController().signal).catch((e: Error) => e);

    expect(String(error)).toContain("codex stopped: the review pass produced file_change");
    expect(Date.now() - started).toBeLessThan(10_000);
  }, subprocessTimeout);

  describe("the .git/config guard", () => {
    async function reviewCheckout(setup: (repo: Awaited<ReturnType<typeof makeRepo>>) => Promise<unknown>) {
      const endpoint = responsesEndpoint();
      const repo = await makeRepo();
      await repo.write("src/app.ts", "export const a = 5;\n");
      await repo.git("commit", "-q", "-am", "change");
      await setup(repo);
      const sink = recordingSink();
      try {
        const runDir = await tempDir();
        const result = await Pipeline.run(
          { resolve: () => checkoutChange(repo), dispose: async () => {} },
          config({ secrets: [dummyKey] }),
          codexEngine(engineOptions({ runDir, runner: "ci", baseUrl: endpoint.url, hostEnv: { ...process.env, HOME: await tempDir() } })),
          sink,
          fakeClock(),
        );
        return { result, codexRequests: endpoint.requests.filter((request) => request.body.stream) };
      } finally {
        endpoint.stop();
      }
    }

    const refused: [string, string[]][] = [
      ["http.https://github.com/.extraheader", ["config", "http.https://github.com/.extraheader", "AUTHORIZATION: basic dummy"]],
      ["credential.helper", ["config", "credential.helper", "store"]],
      ["include.path", ["config", "include.path", "/dev/null"]],
      ["includeif.gitdir:/tmp/.path", ["config", "includeIf.gitdir:/tmp/.path", "/dev/null"]],
      ["remote.origin.url", ["remote", "set-url", "origin", "https://x-access-token:dummy@github.com/o/r.git"]],
      ["url.https://***@github.com/.insteadof", ["config", "url.https://x-access-token:dummy@github.com/.insteadOf", "https://github.com/"]],
    ];
    for (const [key, command] of refused) {
      test(`refuses to start Codex when .git/config holds ${key}`, async () => {
        const { result, codexRequests } = await reviewCheckout((repo) => repo.git(...command));

        expect(result.status).toBe("failed");
        expect(result.warning ?? "").toContain(`refusing to start Codex: the checkout's git config holds ${key}`);
        expect(result.warning ?? "").not.toContain("dummy");
        expect(codexRequests).toEqual([]);
      }, subprocessTimeout);
    }

    test("refuses a credential key in config.worktree too", async () => {
      const { result } = await reviewCheckout(async (repo) => {
        await repo.git("config", "extensions.worktreeConfig", "true");
        await repo.git("config", "--worktree", "credential.username", "dummy");
      });

      expect(result.warning ?? "").toContain("refusing to start Codex: the checkout's git config holds credential.username");
    }, subprocessTimeout);

    test("doesn't refuse a branch named for credentials or an ssh remote", async () => {
      const { result, codexRequests } = await reviewCheckout(async (repo) => {
        await repo.git("branch", "credential-rotation");
        await repo.git("config", "branch.credential-rotation.remote", "origin");
        await repo.git("remote", "add", "mirror", "ssh://git@github.com/o/r.git");
      });

      expect({ status: result.status, warning: result.warning }).toEqual({ status: "complete", warning: null });
      expect(codexRequests.length).toBe(1);
    }, subprocessTimeout);
  });

  test("an aborted pass stops Codex and every process it started, even one that ignores SIGTERM", async () => {
    const dir = await tempDir();
    const standIn = `${dir}/codex`;
    await writeFile(standIn, `#!/bin/sh\ntrap '' TERM\nsleep 60 &\necho $! > ${dir}/child.pid\necho $$ > ${dir}/codex.pid\nwait\n`);
    await chmod(standIn, 0o755);
    const { runDir, change } = await localChange();
    const engine = codexEngine(engineOptions({ runDir, codex: standIn }));
    const controller = new AbortController();

    const reviewing = engine.review({ prompt: "review", schema: reportSchema, change }, controller.signal).catch((e: Error) => e);
    while (!(await Bun.file(`${dir}/codex.pid`).exists())) await Bun.sleep(20);
    controller.abort();
    const error = await reviewing;
    await Bun.sleep(200);

    expect(String(error)).toContain("codex was stopped in the review pass");
    for (const name of ["codex.pid", "child.pid"]) {
      const pid = Number((await Bun.file(`${dir}/${name}`).text()).trim());
      expect({ name, alive: (await run(["kill", "-0", String(pid)], { cwd: dir, allowFailure: true })).code === 0 }).toEqual({ name, alive: false });
    }
  }, subprocessTimeout);

  test("sends a prompt larger than one command-line argument may be", async () => {
    const endpoint = responsesEndpoint();
    try {
      const { runDir, change } = await localChange();
      const prompt = `${"x".repeat(200 * 1024)} PROMPT-END-MARKER`;

      await codexEngine(engineOptions({ runDir, baseUrl: endpoint.url })).review({ prompt, schema: reportSchema, change }, new AbortController().signal);

      expect(JSON.stringify(endpoint.requests[0]?.body.input)).toContain("PROMPT-END-MARKER");
    } finally {
      endpoint.stop();
    }
  }, subprocessTimeout);

  test("keeps the key out of the warning when Codex prints it on failing", async () => {
    const standIn = `${await tempDir()}/codex`;
    await writeFile(standIn, `#!/bin/sh\necho "auth failed for ${dummyKey}" >&2\nexit 3\n`);
    await chmod(standIn, 0o755);
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 7;\n");
    const runDir = await tempDir();
    const engine = codexEngine(engineOptions({ runDir, codex: standIn }));
    const result = await Pipeline.run(
      localTree({ repo: repo.dir, runDir }),
      config({ secrets: [dummyKey] }),
      { ...engine, preflight: async () => ({ ok: true }) },
      recordingSink(),
      fakeClock(),
    );

    expect(result.warning ?? "").toContain("codex exited 3 in the review pass: auth failed for [redacted]");
  }, subprocessTimeout);
});

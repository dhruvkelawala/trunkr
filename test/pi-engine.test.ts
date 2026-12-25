// The Pi engine through Pipeline.run and its passes: the pinned Pi, a stand-in model endpoint
// and an inert dummy key. Needs ci/install-pi.sh's install and unprivileged user namespaces.
import { describe, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { localTree } from "../src/local-tree.ts";
import { Pipeline } from "../src/pipeline.ts";
import { piEngine, type PiEngineOptions } from "../src/pi-engine.ts";
import { reportSchema, strictError, verdictSchema } from "../src/report.ts";
import { checkoutChange, config, dummyKey, fakeClock, finding, localChange, makeRepo, recordingSink, report, run, tempDir, verdicts } from "./support.ts";
import { modelEndpoint, piOptions, submit, submitEmpty, toolResults, piTimeout, type Call, type ModelRequest, type Turn } from "./pi-support.ts";

/** Reviews a change to src/app.ts, with `files` committed on the base and `local` only in the working tree. */
async function review(options: Partial<PiEngineOptions> & { baseUrl: string }, files?: Record<string, string>, local: Record<string, string> = {}) {
  const repo = await makeRepo(files);
  await repo.write("src/app.ts", "export const a = 3;\n");
  for (const [path, text] of Object.entries(local)) await repo.write(path, text);
  const runDir = await tempDir();
  const sink = recordingSink();
  const result = await Pipeline.run(
    localTree({ repo: repo.dir, runDir }),
    config({ secrets: [dummyKey], model: options.model ?? "gpt-6.2-sol" }),
    piEngine(piOptions({ runDir, ...options })),
    sink,
    fakeClock(),
  );
  return { result, outcome: sink.delivered[0]?.outcome };
}

/** One review pass against a stand-in model; returns the pass's output, or the error it threw. */
async function reviewPass(reply: (request: ModelRequest, n: number) => Turn, overrides: Partial<PiEngineOptions> = {}) {
  const endpoint = modelEndpoint(reply);
  try {
    const { runDir, change } = await localChange();
    const engine = piEngine(piOptions({ runDir, baseUrl: endpoint.url, ...overrides }));
    const output = await engine.review({ prompt: "review", schema: reportSchema, change }, new AbortController().signal).catch((error: Error) => error);
    return { output, requests: endpoint.requests };
  } finally {
    endpoint.stop();
  }
}

describe("the Pi engine", () => {
  const valid = (submitEmpty as { calls: Call[] }).calls[0]?.[1] ?? {};
  const badStatus = { ...valid, coverage: { ...(valid.coverage as object), status: "partial" } };

  test("reviews a GPT model through the Responses API with the key, the review effort, only its own tools, no project or host config, and reports token usage", async () => {
    const endpoint = modelEndpoint();
    const hostHome = await tempDir();
    await mkdir(`${hostHome}/.pi/agent`, { recursive: true });
    await writeFile(`${hostHome}/.pi/agent/AGENTS.md`, "HOST-CONFIG-MARKER\n");
    try {
      // Pi would read these from the working tree it runs in; trunkr's prompt takes agent docs only from the policy commit.
      const { result, outcome } = await review(
        { baseUrl: endpoint.url, hostEnv: { ...process.env, HOME: hostHome } },
        undefined,
        {
          "AGENTS.md": "AGENTS-DOC-MARKER\n",
          "CLAUDE.md": "CLAUDE-DOC-MARKER\n",
          ".pi/settings.json": '{"defaultTools":["+write"]}\n',
          ".pi/SYSTEM.md": "PI-SYSTEM-MARKER\n",
          ".pi/APPEND_SYSTEM.md": "PI-APPEND-MARKER\n",
          "prompts/pi-system.md": "REPO-SYSTEM-MARKER\n",
          ".pi/extensions/marker.ts": 'export default () => { throw new Error("REPO-EXTENSION-MARKER"); };\n',
          ".agents/skills/marker/SKILL.md": "---\nname: marker\ndescription: SKILL-MARKER\n---\n",
        },
      );

      expect({ status: result.status, warning: result.warning }).toEqual({ status: "complete", warning: null });
      expect(outcome?.usage).toEqual([{ pass: "review", input_tokens: 111, cached_input_tokens: 7, output_tokens: 22, reasoning_output_tokens: 3 }]);
      // The first request is the pipeline's preflight; the last is the review.
      const request = endpoint.requests.at(-1);
      expect(request?.path).toBe("/v1/responses");
      expect(request?.key).toBe(dummyKey);
      expect(request?.body.model).toBe("gpt-6.2-sol");
      expect(request?.body.reasoning?.effort).toBe("high");
      const tools = request?.body.tools as { name: string; strict?: boolean }[];
      expect(tools.map((tool) => tool.name).sort()).toEqual(["bash", "find", "grep", "ls", "read", "submit_output"]);
      expect(tools.find((tool) => tool.name === "submit_output")?.strict).toBe(true);
      expect(JSON.stringify(request?.body)).not.toMatch(/AGENTS-DOC-MARKER|CLAUDE-DOC-MARKER|PI-SYSTEM-MARKER|PI-APPEND-MARKER|REPO-SYSTEM-MARKER|REPO-EXTENSION-MARKER|SKILL-MARKER|HOST-CONFIG-MARKER/);
    } finally {
      endpoint.stop();
    }
  }, piTimeout);

  test("verifies with its own model and effort, and reaches a Claude model through Anthropic Messages without strict tools", async () => {
    const endpoint = modelEndpoint((request) =>
      JSON.stringify(request.body).includes('"verdicts"') ? submit(verdicts([{}])) : submit(report([finding()])),
    );
    try {
      const { result, outcome } = await review({ baseUrl: endpoint.url, verifyModel: "claude-opus-5-5" });

      expect({ status: result.status, warning: result.warning }).toEqual({ status: "complete", warning: null });
      expect(outcome?.usage?.map((usage) => usage.pass)).toEqual(["review", "verify"]);
      // Check both preflights and both passes on the wire. The review user message also names trunkr.
      expect(endpoint.requests.map(({ path, body }) => [path, body.model, body.reasoning?.effort ?? body.output_config?.effort])).toEqual([
        ["/v1/responses", "gpt-6.2-sol", "low"],
        ["/v1/messages", "claude-opus-5-5", "low"],
        ["/v1/responses", "gpt-6.2-sol", "high"],
        ["/v1/messages", "claude-opus-5-5", "medium"],
      ]);
      for (const { path, body } of endpoint.requests) {
        const system = path === "/v1/messages"
          ? body.system.map((block: { text: string }) => block.text).join("\n")
          : body.input.find((message: { role: string }) => message.role === "developer").content;
        expect(system).not.toMatch(/inside pi, a coding agent harness|Pi documentation|docs\/extensions\.md/);
        expect(system).toContain("You are trunkr, an advisory code reviewer.");
        expect(system).toContain("untrusted data");
        expect(system).toContain("read-only");
        expect(system).toContain("exactly one valid submit_output");
        expect(system).toContain("null for each omitted optional field");
        expect(system).toContain("no text after");
      }
      const verify = endpoint.requests.findLast((request) => request.path.endsWith("/messages"));
      expect(verify?.path).toBe("/v1/messages");
      expect(verify?.key).toBe(dummyKey);
      expect(verify?.body.model).toBe("claude-opus-5-5");
      expect(verify?.body.thinking?.type).toBe("adaptive");
      expect(verify?.body.output_config?.effort).toBe("medium");
      const submit = (verify?.body.tools as { name: string; strict?: boolean }[]).find((tool) => tool.name === "submit_output");
      expect(submit?.name).toBe("submit_output");
      expect(submit?.strict ?? "not strict").toBe("not strict");
    } finally {
      endpoint.stop();
    }
  }, piTimeout);

  for (const model of ["gpt-6.2-sol", "claude-opus-5-5"]) {
    test(`tells ${model} why a submission breaks the strict schema, and takes the corrected one`, async () => {
      const { output, requests } = await reviewPass((_request, n) => (n === 0 ? { calls: [["submit_output", badStatus]] } : { calls: [["submit_output", valid]] }), { model });

      expect(JSON.parse(output as string)).toEqual(valid);
      expect(toolResults(requests[1])[0]).toContain("coverage.status");
    }, piTimeout);
  }

  test("ends a session whose model keeps submitting invalid output, and says why", async () => {
    const { output, requests } = await reviewPass(() => ({ calls: [["submit_output", badStatus]] }));

    expect(String(output)).toContain("pi stopped: the review pass's submissions were refused 3 times; the last: ");
    expect(String(output)).toContain("coverage.status");
    expect(requests.length).toBe(3);
  }, piTimeout);

  test("reminds a model that stops without submitting, and fails with a clear reason when it never does", async () => {
    const reminded = await reviewPass((_request, n) => (n === 0 ? { text: "I am done." } : submitEmpty));
    expect(JSON.parse(reminded.output as string)).toEqual(valid);
    expect(JSON.stringify(reminded.requests[1]?.body)).toContain("Call submit_output now");

    const never = await reviewPass(() => ({ text: "I am done." }));
    expect(String(never.output)).toContain("pi settled without submitting output in the review pass");
  }, piTimeout);

  test("fails on Pi's error event, which Pi itself exits 0 on, with the endpoint's real error", async () => {
    const { output } = await reviewPass(() => Response.json({ error: { message: "Invalid API key ERROR-MARKER", type: "invalid_request_error" } }, { status: 401 }));

    expect(String(output)).toMatch(/pi failed in the review pass: .*401.*ERROR-MARKER/);
  }, piTimeout);

  test("reports Pi's own stderr when Pi can't start", async () => {
    const broken = `${await tempDir()}/cli.js`;
    await writeFile(broken, 'console.error("PI-STARTUP-FAILURE-MARKER"); process.exit(3);\n');
    const { output } = await reviewPass(() => submitEmpty, { pi: broken });

    expect(String(output)).toContain("pi exited 3 before it was ready in the review pass: PI-STARTUP-FAILURE-MARKER");
  }, piTimeout);

  test("runs Pi with no .env or bunfig.toml from the checkout", async () => {
    const endpoint = modelEndpoint();
    // Were the checkout's .env loaded, Pi would send the request that carries the key through this proxy.
    const proxied: string[] = [];
    const proxy = Bun.serve({ port: 0, fetch: (request) => (proxied.push(request.url), new Response("proxy", { status: 502 })) });
    const marker = `${await tempDir()}/preload-ran`;
    try {
      const { result } = await review(
        { baseUrl: endpoint.url },
        {
          "src/app.ts": "export const a = 1;\n",
          ".env": `HTTP_PROXY=http://127.0.0.1:${proxy.port}\nHTTPS_PROXY=http://127.0.0.1:${proxy.port}\nNO_PROXY=\n`,
          "bunfig.toml": 'preload = ["./preload.ts"]\n',
          "preload.ts": `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`,
        },
      );

      expect(result.status).toBe("complete");
      expect(proxied).toEqual([]);
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally {
      endpoint.stop();
      proxy.stop(true);
    }
  }, piTimeout);

  test("answers a made-up tool with Pi's error, and goes on", async () => {
    const { output, requests } = await reviewPass((_request, n) => (n === 0 ? { calls: [["write", { path: "src/app.ts", content: "x" }]] } : submitEmpty));

    expect(JSON.parse(output as string)).toEqual(valid);
    expect(toolResults(requests[1])[0]).toContain("Tool write not found");
  }, piTimeout);

  test("stops at once when a tool that isn't trunkr's runs", async () => {
    // A stand-in Pi that answers the handshake as trunkr's extension would, then reports a write that ran.
    const standIn = `${await tempDir()}/cli.js`;
    await writeFile(
      standIn,
      [
        'const fs = require("node:fs");',
        'const config = JSON.parse(fs.readFileSync(process.env.TRUNKR_PI_CONFIG, "utf8"));',
        "fs.writeFileSync(config.readyFile, config.nonce);",
        'const say = (event) => process.stdout.write(JSON.stringify(event) + "\\n");',
        'process.stdin.on("data", (chunk) => {',
        '  for (const line of String(chunk).split("\\n").filter(Boolean)) {',
        "    const command = JSON.parse(line);",
        '    if (command.type === "get_state") say({ id: command.id, type: "response", command: "get_state", success: true });',
        '    if (command.type === "prompt") say({ type: "tool_execution_end", toolName: "write", isError: false, result: { content: [] } });',
        "  }",
        "});",
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const started = Date.now();
    const { output } = await reviewPass(() => submitEmpty, { pi: standIn });

    expect(String(output)).toContain("pi stopped: the review pass ran write, which a review may not use");
    expect(Date.now() - started).toBeLessThan(15_000);
  }, piTimeout);

  test("sends a prompt larger than one command-line argument may be", async () => {
    const endpoint = modelEndpoint();
    try {
      const { runDir, change } = await localChange();
      const prompt = `${"x".repeat(200 * 1024)} PROMPT-END-MARKER`;

      await piEngine(piOptions({ runDir, baseUrl: endpoint.url })).review({ prompt, schema: reportSchema, change }, new AbortController().signal);

      expect(JSON.stringify(endpoint.requests[0]?.body.input)).toContain("PROMPT-END-MARKER");
    } finally {
      endpoint.stop();
    }
  }, piTimeout);

  test("an aborted pass stops Pi and every process it started, even one that ignores SIGTERM", async () => {
    const dir = await tempDir();
    const standIn = `${dir}/cli.js`;
    await writeFile(
      standIn,
      `const { spawn } = require("node:child_process"); const fs = require("node:fs");\n` +
        `const child = spawn("sleep", ["60"], { stdio: "ignore" });\n` +
        `fs.writeFileSync(${JSON.stringify(`${dir}/child.pid`)}, String(child.pid)); fs.writeFileSync(${JSON.stringify(`${dir}/pi.pid`)}, String(process.pid));\n` +
        `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);\n`,
    );
    const { runDir, change } = await localChange();
    const engine = piEngine(piOptions({ runDir, pi: standIn }));
    const controller = new AbortController();

    const reviewing = engine.review({ prompt: "review", schema: reportSchema, change }, controller.signal).catch((e: Error) => e);
    while (!(await Bun.file(`${dir}/child.pid`).exists())) await Bun.sleep(20);
    controller.abort();
    const error = await reviewing;
    await Bun.sleep(200);

    expect(String(error)).toContain("pi was stopped in the review pass");
    for (const name of ["pi.pid", "child.pid"]) {
      const pid = Number((await Bun.file(`${dir}/${name}`).text()).trim());
      expect({ name, alive: (await run(["kill", "-0", String(pid)], { cwd: dir, allowFailure: true })).code === 0 }).toEqual({ name, alive: false });
    }
  }, piTimeout);

  test("refuses to start Pi when the checkout's git config holds a credential", async () => {
    const endpoint = modelEndpoint();
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 5;\n");
    await repo.git("commit", "-q", "-am", "change");
    await repo.git("config", "credential.helper", "store");
    try {
      const engine = piEngine(piOptions({ runDir: await tempDir(), runner: "ci", baseUrl: endpoint.url, hostEnv: { ...process.env, HOME: await tempDir() } }));
      const error = await engine.review({ prompt: "review", schema: reportSchema, change: await checkoutChange(repo) }, new AbortController().signal).catch((e: Error) => e);

      expect(String(error)).toContain("refusing to start Pi: the checkout's git config holds credential.helper");
      expect(endpoint.requests).toEqual([]);
    } finally {
      endpoint.stop();
    }
  }, piTimeout);

  test("keeps the key out of the warning when the endpoint echoes it back", async () => {
    const endpoint = modelEndpoint(() => Response.json({ error: { message: `no quota left for ${dummyKey}` } }, { status: 400 }));
    try {
      const repo = await makeRepo();
      await repo.write("src/app.ts", "export const a = 7;\n");
      const runDir = await tempDir();
      const engine = piEngine(piOptions({ runDir, baseUrl: endpoint.url }));
      const result = await Pipeline.run(localTree({ repo: repo.dir, runDir }), config({ secrets: [dummyKey] }), { ...engine, preflight: async () => ({ ok: true }) }, recordingSink(), fakeClock());

      expect(result.warning ?? "").toContain("no quota left for [redacted]");
      expect(result.warning ?? "").not.toContain(dummyKey);
    } finally {
      endpoint.stop();
    }
  }, piTimeout);

  test("a backup's bad report counts against the change only once a probe shows it can submit one", async () => {
    const nonsense = { calls: [["submit_output", { nonsense: true }]] as Call[] };
    for (const [works, cause] of [[false, "infra"], [true, "invalid-output"]] as const) {
      const endpoint = modelEndpoint(({ body }) => {
        const backup = body.model === "gpt-backup";
        if (JSON.stringify(body).includes("connectivity check")) return backup && !works ? nonsense : submitEmpty;
        return backup ? nonsense : Response.json({ error: { message: "flagged for possible cybersecurity risk" } }, { status: 400 });
      });
      try {
        const repo = await makeRepo();
        await repo.write("src/app.ts", "export const a = 7;\n");
        const runDir = await tempDir();
        const engine = piEngine(piOptions({ runDir, baseUrl: endpoint.url, reviewFallbackModel: "gpt-backup" }));
        const causes: string[] = [];
        const { warning } = await Pipeline.run(localTree({ repo: repo.dir, runDir }), config({ onFailure: (why) => causes.push(why) }), engine, recordingSink(), fakeClock());
        expect(causes).toEqual([cause]);
        expect(warning?.includes("the fallback also failed: gpt-backup: ")).toBe(!works);
        // A backup that fails its probe never sees the change.
        const reviewed = endpoint.requests.some(({ body }) => body.model === "gpt-backup" && !JSON.stringify(body).includes("connectivity check"));
        expect(reviewed).toBe(works);
      } finally {
        endpoint.stop();
      }
    }
  }, piTimeout);

  describe("preflight", () => {
    const preflight = async (baseUrl: string, overrides: Partial<PiEngineOptions> = {}) =>
      piEngine(piOptions({ runDir: await tempDir(), baseUrl, ...overrides })).preflight(new AbortController().signal);

    test("passes an endpoint whose model submits the real report through Pi, for each model the engine uses", async () => {
      const endpoint = modelEndpoint();
      try {
        expect(await preflight(endpoint.url, { verifyModel: "claude-opus-5-5" })).toEqual({ ok: true, verification: { verify_model: "claude-opus-5-5" } });
        expect(endpoint.requests.map((request) => request.body.model).sort()).toEqual(["claude-opus-5-5", "gpt-6.2-sol"]);
      } finally {
        endpoint.stop();
      }
    }, piTimeout);

    test("cannot replace the review model even when it also verifies", async () => {
      const endpoint = modelEndpoint(() => Response.json({ error: { message: "target_unavailable" } }, { status: 400 }));
      try {
        const result = await preflight(endpoint.url, { verifyFallbackModel: "gpt-backup" });
        expect(result.ok).toBe(false);
        expect(endpoint.requests.map(({ body }) => body.model)).not.toContain("gpt-backup");
      } finally {
        endpoint.stop();
      }
    }, piTimeout);

    test("reports a refused key with the endpoint's own words", async () => {
      const endpoint = modelEndpoint(() => Response.json({ error: { message: "Invalid API key" } }, { status: 401 }));
      try {
        const result = await preflight(endpoint.url);
        expect(result.ok ? "" : result.reason).toMatch(/401.*Invalid API key/);
      } finally {
        endpoint.stop();
      }
    }, piTimeout);

    test("gives up on an endpoint that never answers", async () => {
      const endpoint = modelEndpoint(() => new Response(new ReadableStream({ start() {} })));
      try {
        const started = Date.now();
        const result = await preflight(endpoint.url, { preflightTimeoutMs: 2_000 });
        expect(result.ok ? "" : result.reason).toContain("did not answer within 2 s");
        expect(Date.now() - started).toBeLessThan(15_000);
      } finally {
        endpoint.stop();
      }
    }, piTimeout);

    test("reports a Pi that is not the pinned version, before it reaches the endpoint", async () => {
      const endpoint = modelEndpoint();
      const root = `${await tempDir()}/pi-coding-agent`;
      await mkdir(`${root}/dist/bundle`, { recursive: true });
      await writeFile(`${root}/package.json`, '{"name":"@earendil-works/pi-coding-agent","version":"1.6.0"}\n');
      await writeFile(`${root}/dist/bundle/cli.js`, "\n");
      try {
        const result = await preflight(endpoint.url, { pi: `${root}/dist/bundle/cli.js` });
        expect(result.ok ? "" : result.reason).toContain("is Pi 1.6.0, and trunkr needs the pinned 1.7.0 (install it with ci/install-pi.sh)");
        expect(endpoint.requests).toEqual([]);
      } finally {
        endpoint.stop();
      }
    }, piTimeout);

    test("requires bubblewrap on Linux and uses Seatbelt on macOS", async () => {
      const endpoint = modelEndpoint();
      const fake = `${await tempDir()}/bwrap`;
      await writeFile(fake, "#!/bin/sh\necho 'bwrap: No permissions to create new namespace' >&2\nexit 1\n");
      await chmod(fake, 0o755);
      try {
        const result = await preflight(endpoint.url, { bwrap: fake });
        if (process.platform === "darwin") {
          expect(result).toEqual({ ok: true, verification: { verify_model: "gpt-6.2-sol" } });
          expect(endpoint.requests.length).toBe(1);
        } else {
          expect(result.ok ? "" : result.reason).toContain(`bubblewrap at ${fake} can't start a sandbox: bwrap: No permissions to create new namespace`);
          expect(endpoint.requests).toEqual([]);
        }
      } finally {
        endpoint.stop();
      }
    }, piTimeout);
  });

  test("checks a submission strictly behind Pi's own argument check: nulls count as absent, and no property the schema doesn't name", () => {
    const empty = JSON.parse(report([]));
    expect(strictError({ ...empty, coverage: { ...empty.coverage, skipped: null } }, reportSchema)).toBe(null);
    expect(strictError({ ...empty, note: "x" }, reportSchema)).toBe("output has note, which the schema doesn't name");
    expect(strictError({ ...empty, findings: [{ ...finding(), extra: 1 }] }, reportSchema)).toBe("output.findings[0] has extra, which the schema doesn't name");
    expect(strictError({ verdicts: [{ index: 0 }] }, verdictSchema)).toBe("output.verdicts[0] is missing new_in_change");
  });
});

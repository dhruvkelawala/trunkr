// The bake-off's two judge hosts: the Claude CLI inside bubblewrap (a stand-in `claude` here),
// and Codex in trunkr's own sandbox (real Codex, a stand-in Responses endpoint, a dummy key).
import { describe, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { claudeJudge, codexJudge } from "../src/gonogo-judges.ts";
import { codexPath, dummyKey, makeRepo, responsesEndpoint, run, tempDir } from "./support.ts";

const schema = { type: "object", additionalProperties: false, required: ["verdict"], properties: { verdict: { type: "string" } } };

/** A stand-in `claude` that reports what it can see and do as its structured output. */
async function fakeClaude(dir: string, model = "claude-opus-5-5"): Promise<string> {
  const path = `${dir}/bin/claude`;
  await mkdir(`${dir}/bin`, { recursive: true });
  await writeFile(
    path,
    `#!/bin/sh
read -r checkout secret
if touch "$checkout/written" 2>/dev/null; then wrote=yes; else wrote=no; fi
if cat "$secret" >/dev/null 2>&1; then secret=seen; else secret=hidden; fi
if grep -q TOKEN "$checkout/.env" 2>/dev/null; then dotenv=seen; else dotenv=hidden; fi
cwd_entries=$(ls -A | wc -l)
env_names=$(env | cut -d= -f1 | grep -v -E '^(PWD|SHLVL|_|OLDPWD)$' | sort | tr '\\n' ' ')
cat <<EOF
{"is_error":false,"structured_output":{"file":"$(cat "$checkout/a.txt")","wrote":"$wrote","secret":"$secret","dotenv":"$dotenv","cwdEntries":$cwd_entries,"env":"$env_names","args":"$(echo "$@" | tr '"' "'" | tr '\\n' ' ')"},"usage":{"input_tokens":5,"cache_read_input_tokens":20,"cache_creation_input_tokens":3,"output_tokens":7},"modelUsage":{"${model}":{}}}
EOF
`,
  );
  await chmod(path, 0o755);
  return path;
}

describe("the Claude judge", () => {
  test("cancelling during bubblewrap startup stops the child holding the judge pipes open", async () => {
    const home = await tempDir();
    const repo = await makeRepo();
    const bwrap = `${home}/bwrap`;
    // Like bubblewrap before its startup handshake, the child inherits both output
    // pipes. If only the launcher dies, leave proof and release them so the test fails promptly.
    await writeFile(bwrap, `#!/bin/sh
(
  while kill -0 "$$" 2>/dev/null; do sleep 0.02; done
  touch "$0.survived"
) &
touch "$0.ready"
wait
`, { mode: 0o700 });
    const judge = claudeJudge({
      claude: "/bin/true", bwrap, baseUrl: "http://127.0.0.1:9", key: dummyKey,
      model: "claude-opus-5-5", effort: "high", workRoot: home,
    });
    const stop = new AbortController();
    let finished = false;
    const result = judge.ask({ prompt: "Check the code.", schema, checkout: repo.dir }, stop.signal)
      .catch((error: unknown) => error)
      .finally(() => { finished = true; });
    while (!finished && !(await Bun.file(`${bwrap}.ready`).exists())) await Bun.sleep(10);
    stop.abort();
    expect((await result) instanceof Error).toBe(true);
    expect(await Bun.file(`${bwrap}.ready`).exists()).toBe(true);
    expect(await Bun.file(`${bwrap}.survived`).exists()).toBe(false);
  }, 30_000);

  test("runs read-only in bubblewrap with Lakitu's read-only tools, sees the checkout but not its secret files or the hidden home, and gets only its own settings", async () => {
    const home = await tempDir();
    const checkout = `${home}/gate/checkout`;
    await mkdir(checkout, { recursive: true });
    await writeFile(`${checkout}/a.txt`, "the code");
    await writeFile(`${checkout}/.env`, "TOKEN=1\n");
    await run(["git", "init", "-q", checkout], { cwd: home });
    await writeFile(`${home}/secret.txt`, "a token");
    const claude = await fakeClaude(await tempDir());
    const judge = claudeJudge({ claude, bwrap: "bwrap", baseUrl: "http://127.0.0.1:9/v1", key: dummyKey, model: "claude-opus-5-5", effort: "high", workRoot: `${home}/gate`, hide: [home] });

    const { answer, usage } = await judge.ask({ prompt: `${checkout} ${home}/secret.txt`, schema, checkout });

    const seen = answer as Record<string, string | number>;
    expect(seen.file).toBe("the code");
    expect(seen.wrote).toBe("no");
    expect(seen.secret).toBe("hidden");
    expect(seen.dotenv).toBe("hidden");
    expect(seen.cwdEntries).toBe(0);
    expect((seen.env as string).trim().split(" ")).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "HOME", "PATH", "TMPDIR"]);
    const args = seen.args as string;
    expect(args).toContain("--model claude-opus-5-5 --effort high");
    expect(args).toContain("--permission-mode dontAsk");
    expect(args).toContain(`--allowedTools Read,Glob,Grep,Bash(git -C ${checkout} show:*),Bash(git -C ${checkout} diff:*),Bash(git -C ${checkout} log:*) `);
    expect(args).toContain("--json-schema {'type':'object'");
    expect(args).not.toContain(dummyKey);
    expect(usage).toEqual({ input_tokens: 28, cached_input_tokens: 20, output_tokens: 7, reasoning_output_tokens: 0 });
    expect(judge.tools(checkout)).toContain(`git -C ${checkout} <command>`);
  }, 30_000);

  test("rejects a successful reply from a different model when calibration requires served-model proof", async () => {
    const home = await tempDir();
    const repo = await makeRepo({ "a.txt": "the code" });
    const claude = await fakeClaude(await tempDir(), "claude-other");
    const judge = claudeJudge({
      claude, bwrap: "bwrap", baseUrl: "http://127.0.0.1:9", key: dummyKey,
      model: "claude-opus-5-5", effort: "high", workRoot: home, requireReportedModel: true,
    });
    let error = "";
    try {
      await judge.ask({ prompt: `${repo.dir} ${home}/inaccessible.txt`, schema, checkout: repo.dir });
    } catch (caught) {
      error = String(caught);
    }
    expect(error).toContain("Claude CLI did not report the requested model");
  }, 30_000);

  for (const scenario of [
    { result: "API Error: 503", modelUsage: {}, outputTokens: 0, transport: true },
    { result: "API Error: 503", modelUsage: { "claude-opus-5-5": {} }, outputTokens: 12, transport: false },
    { result: "Error: tool Grep timed out reading a file", modelUsage: {}, outputTokens: 0, transport: false },
  ]) test(`Claude classifies ${scenario.result} with ${scenario.outputTokens} output tokens`, async () => {
    const home = await tempDir();
    const repo = await makeRepo();
    const claude = `${home}/claude`;
    const reply = { is_error: true, result: scenario.result, modelUsage: scenario.modelUsage, usage: { output_tokens: scenario.outputTokens } };
    await writeFile(claude, `#!/bin/sh\ncat <<'REPLY'\n${JSON.stringify(reply)}\nREPLY\n`, { mode: 0o700 });
    const judge = claudeJudge({
      claude, bwrap: "bwrap", baseUrl: "http://127.0.0.1:9", key: dummyKey,
      model: "claude-opus-5-5", effort: "high", workRoot: home, requireReportedModel: true,
    });
    const error = await judge.ask({ prompt: "Check the code.", schema, checkout: repo.dir }).catch((error: unknown) => error);
    if (scenario.transport) expect(error).toMatchObject({ reason: "proxy-server-error", diagnostics: { attempts: 0 } });
    else expect(String(error)).toContain("claude exited");
  }, 30_000);
});

describe("the Codex judge", () => {
  test("answers to the schema from a session in trunkr's Codex sandbox, whose shell reads the checkout", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const counter = 41;\n" });
    let shellOutput = "";
    const endpoint = responsesEndpoint((request) => {
      if (endpoint.requests.length === 1) return { shell: "cat src/app.ts" };
      shellOutput = JSON.stringify(request.body.input);
      return JSON.stringify({ verdict: "checked" });
    });
    try {
      const judge = codexJudge({ codex: codexPath, baseUrl: endpoint.url, key: dummyKey, model: "gpt-6.2-astra", effort: "high", workRoot: await tempDir(), hostEnv: process.env });
      const { answer, usage } = await judge.ask({ prompt: "judge this", schema, checkout: repo.dir });
      expect(answer).toEqual({ verdict: "checked" });
      expect(shellOutput).toContain("export const counter = 41;");
      expect(endpoint.requests[0]?.body.model).toBe("gpt-6.2-astra");
      expect(endpoint.requests[0]?.body.reasoning).toMatchObject({ effort: "high" });
      expect(usage?.input_tokens).toBeGreaterThan(0);
      expect(judge.tools(repo.dir)).toContain("shell");
    } finally {
      endpoint.stop();
    }
  }, 60_000);
});

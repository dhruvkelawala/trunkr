import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, readdir } from "node:fs/promises";
import { bwrapPath, modelEndpoint, piPath, piTimeout, submit, submitEmpty } from "./pi-support.ts";
import { dummyKey, finding, makeRepo, report, responsesEndpoint, run, subprocessTimeout, tempDir, testEnv, trunkrHome, verdicts } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

async function reviewWith(env: Record<string, string>) {
  const repo = await makeRepo();
  await repo.write("src/app.ts", "export const a = 6;\n");
  const out = await tempDir();
  const result = await run([`${trunkrHome}/bin/trunkr`, "review", "--out", out], { cwd: repo.dir, env: { ...testEnv, ...env } });
  const files = (await Bun.file(`${out}/report.json`).text()) + (await Bun.file(`${out}/summary.md`).text());
  return { ...result, report: JSON.parse(await Bun.file(`${out}/report.json`).text()), files };
}

describe("trunkr review's engine settings", () => {
  const given = { TRUNKR_MODEL_URL: "http://127.0.0.1:9/v1", TRUNKR_MODEL: "gpt-6.2-sol", TRUNKR_MODEL_KEY: dummyKey };
  const partial: [Partial<typeof given>, string][] = [
    [{ TRUNKR_MODEL_URL: given.TRUNKR_MODEL_URL }, "TRUNKR_MODEL and TRUNKR_MODEL_KEY are not set"],
    [{ TRUNKR_MODEL: given.TRUNKR_MODEL, TRUNKR_MODEL_KEY: dummyKey }, "TRUNKR_MODEL_URL is not set"],
    [{ TRUNKR_MODEL_URL: given.TRUNKR_MODEL_URL, TRUNKR_MODEL_KEY: dummyKey }, "TRUNKR_MODEL is not set"],
    [{ TRUNKR_MODEL_URL: given.TRUNKR_MODEL_URL, TRUNKR_MODEL: given.TRUNKR_MODEL }, "TRUNKR_MODEL_KEY is not set"],
  ];
  for (const [settings, missing] of partial) {
    test(`says "${missing}" and exits 0`, async () => {
      const { code, stderr, report } = await reviewWith(settings as Record<string, string>);

      expect(code).toBe(0);
      expect(stderr).toContain(`engine preflight refused: ${missing}`);
      expect(report.status).toBe("failed");
    });
  }

  test("keeps the key out of the warning and the report when the endpoint echoes it back", async () => {
    const endpoint = responsesEndpoint(() => Response.json({ error: { message: `no quota left for ${dummyKey}` } }, { status: 429 }));
    try {
      const { code, stdout, stderr, report, files } = await reviewWith({
        TRUNKR_MODEL_URL: endpoint.url,
        TRUNKR_MODEL: "gpt-6.2-sol",
        TRUNKR_MODEL_KEY: dummyKey,
        TRUNKR_ENGINE: "codex",
        TRUNKR_CODEX: process.env.TRUNKR_CODEX ?? "",
      });

      expect(code).toBe(0);
      expect(endpoint.requests[0]?.authorization).toBe(`Bearer ${dummyKey}`);
      expect(stderr).toContain("answered HTTP 429: no quota left for [redacted]");
      expect(report.engine).toBe("codex");
      expect(stdout + stderr + files).not.toContain(dummyKey);
    } finally {
      endpoint.stop();
    }
  });

  // Pi retries HTTP 429 with exponential backoff, so this test takes ~15 s even on an idle machine.
  test("runs the Pi engine by default and Codex with TRUNKR_ENGINE=codex, and keeps the key out of what Pi writes", async () => {
    const endpoint = modelEndpoint(() => Response.json({ error: { message: `no quota left for ${dummyKey}` } }, { status: 429 }));
    try {
      const settings = { TRUNKR_MODEL_URL: endpoint.url, TRUNKR_MODEL: "gpt-6.2-sol", TRUNKR_MODEL_KEY: dummyKey, TRUNKR_PI: piPath, TRUNKR_BWRAP: bwrapPath };
      const pi = await reviewWith(settings);
      const codex = await reviewWith({ ...settings, TRUNKR_ENGINE: "codex", TRUNKR_CODEX: process.env.TRUNKR_CODEX ?? "" });

      expect(codex.report.engine).toBe("codex");
      expect(pi.code).toBe(0);
      expect(pi.report.engine).toBe("pi");
      expect(pi.stderr).toContain("engine preflight refused: gpt-6.2-sol: pi failed in the preflight pass: ");
      expect(pi.stderr).toContain("[redacted]");
      expect(pi.stdout + pi.stderr + pi.files).not.toContain(dummyKey);
    } finally {
      endpoint.stop();
    }
  }, piTimeout);

  // #23's bake-off chose Pi with a Codex review and an Opus 5.5 verify.
  test("verifies with Opus 5.5 on the Pi engine when TRUNKR_VERIFY_MODEL names no other model", async () => {
    const endpoint = modelEndpoint((request) => {
      const body = JSON.stringify(request.body);
      if (body.includes("connectivity check")) return submitEmpty;
      return body.includes('"verdicts"') ? submit(verdicts([{}])) : submit(report([finding()]));
    });
    try {
      const { report: written } = await reviewWith({ TRUNKR_MODEL_URL: endpoint.url, TRUNKR_MODEL: "gpt-6.2-sol", TRUNKR_MODEL_KEY: dummyKey, TRUNKR_PI: piPath, TRUNKR_BWRAP: bwrapPath });

      expect(written.status).toBe("complete");
      const passes = endpoint.requests.filter((request) => !JSON.stringify(request.body).includes("connectivity check"));
      const models = (verify: boolean) => [...new Set(passes.filter((request) => JSON.stringify(request.body).includes('"verdicts"') === verify).map((request) => request.body.model))];
      expect(models(false)).toEqual(["gpt-6.2-sol"]);
      expect(models(true)).toEqual(["claude-opus-5-5"]);
    } finally {
      endpoint.stop();
    }
  }, piTimeout);

  const refusals: [string, Record<string, string>, string][] = [
    ["an engine it doesn't have", { TRUNKR_ENGINE: "claude" }, 'TRUNKR_ENGINE is "claude"; use pi or codex'],
    ["a verify model the Codex engine would ignore", { TRUNKR_ENGINE: "codex", TRUNKR_VERIFY_MODEL: "claude-opus-5-5" }, "TRUNKR_VERIFY_MODEL is set, but only the Pi engine honours it"],
  ];
  for (const [what, settings, reason] of refusals) {
    test(`refuses ${what} and exits 0`, async () => {
      const { code, stderr, report } = await reviewWith({ ...given, ...settings });

      expect(code).toBe(0);
      expect(stderr).toContain(`engine preflight refused: ${reason}`);
      expect(report.status).toBe("failed");
    });
  }
});

// The sandbox denies the machine's shared temp folder whole, so the run directory it must keep readable lives elsewhere.
describe("trunkr review's run directory", () => {
  const cases: [string, (home: string) => Record<string, string>, (home: string) => string][] = [
    ["HOME's cache folder", () => ({}), (home) => `${home}/.cache/trunkr`],
    ["XDG_CACHE_HOME when it is set", (home) => ({ XDG_CACHE_HOME: `${home}/xdg-cache` }), (home) => `${home}/xdg-cache/trunkr`],
  ];
  for (const [where, env, folder] of cases) {
    test(`is in ${where}, not in TMPDIR, and is removed at the end, while the report stays there without --out`, async () => {
      const repo = await makeRepo();
      const home = await tempDir();
      const sharedTemp = await tempDir();

      const { code, stdout } = await run([`${trunkrHome}/bin/trunkr`, "review"], { cwd: repo.dir, env: { ...testEnv, HOME: home, TMPDIR: sharedTemp, ...env(home) } });

      expect(code).toBe(0);
      const report = /^Report: (.*)$/m.exec(stdout)?.[1] ?? "";
      expect(report).toMatch(new RegExp(`^${folder(home)}/reports/trunkr-[^/]+/report\\.json$`));
      expect(await Bun.file(report).exists()).toBe(true);
      expect(await readdir(`${folder(home)}/runs`)).toEqual([]);
      expect(await readdir(sharedTemp)).toEqual([]);
    });
  }

  test("removes run folders left by killed runs once they are hours old, and keeps recent ones", async () => {
    const repo = await makeRepo();
    const home = await tempDir();
    const runs = `${home}/.cache/trunkr/runs`;
    await mkdir(`${runs}/trunkr-killed/git`, { recursive: true });
    await mkdir(`${runs}/trunkr-running`, { recursive: true });
    await run(["touch", "-d", "3 hours ago", `${runs}/trunkr-killed`], { cwd: home });

    const { code } = await run([`${trunkrHome}/bin/trunkr`, "review"], { cwd: repo.dir, env: { ...testEnv, HOME: home } });

    expect(code).toBe(0);
    expect(await readdir(runs)).toEqual(["trunkr-running"]);
  });

  test("falls back to TMPDIR when HOME can't be written", async () => {
    const repo = await makeRepo();
    const sharedTemp = await tempDir();
    // A file, not a folder, so no folder can be made inside it even as root.
    const home = `${await tempDir()}/home-is-a-file`;
    await Bun.write(home, "");

    const { code, stdout } = await run([`${trunkrHome}/bin/trunkr`, "review"], { cwd: repo.dir, env: { ...testEnv, HOME: home, TMPDIR: sharedTemp } });

    expect(code).toBe(0);
    const report = /^Report: (.*)$/m.exec(stdout)?.[1] ?? "";
    expect(report.startsWith(`${sharedTemp}/trunkr-`)).toBe(true);
    expect(await Bun.file(report).exists()).toBe(true);
  });
});

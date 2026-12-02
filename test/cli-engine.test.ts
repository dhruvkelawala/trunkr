import { describe, expect, test } from "bun:test";
import { dummyKey, makeRepo, responsesEndpoint, run, tempDir, testEnv, trunkrHome } from "./support.ts";

async function reviewWith(env: Record<string, string>) {
  const repo = await makeRepo();
  await repo.write("src/app.ts", "export const a = 6;\n");
  const out = await tempDir();
  const result = await run([`${trunkrHome}/bin/trunkr`, "review", "--out", out], { cwd: repo.dir, env: { ...testEnv, ...env } });
  const files = (await Bun.file(`${out}/report.json`).text()) + (await Bun.file(`${out}/summary.md`).text());
  return { ...result, report: JSON.parse(await Bun.file(`${out}/report.json`).text()), files };
}

describe("trunkr review's engine settings", () => {
  test("names the settings that are missing when only some are given, and exits 0", async () => {
    const { code, stderr, report } = await reviewWith({ TRUNKR_MODEL_URL: "http://127.0.0.1:9/v1" });

    expect(code).toBe(0);
    expect(stderr).toContain("engine preflight refused: TRUNKR_MODEL and TRUNKR_MODEL_KEY are not set");
    expect(report.status).toBe("failed");
  });

  test("keeps the key out of the warning and the report when the endpoint echoes it back", async () => {
    const endpoint = responsesEndpoint(() => Response.json({ error: { message: `no quota left for ${dummyKey}` } }, { status: 429 }));
    try {
      const { code, stdout, stderr, report, files } = await reviewWith({
        TRUNKR_MODEL_URL: endpoint.url,
        TRUNKR_MODEL: "gpt-6.2-sol",
        TRUNKR_MODEL_KEY: dummyKey,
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
});

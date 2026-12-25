// The review pass's fallback model, driven through the real CLI and Pi against a stand-in endpoint.
import { expect, setDefaultTimeout, test } from "bun:test";
import { bwrapPath, modelEndpoint, piPath, piTimeout, submit, submitEmpty, type Turn } from "./pi-support.ts";
import { dummyKey, finding, makeRepo, report, run, tempDir, testEnv, trunkrHome, verdicts } from "./support.ts";

setDefaultTimeout(piTimeout);

const given = { TRUNKR_MODEL_URL: "http://127.0.0.1:9/v1", TRUNKR_MODEL: "gpt-6.2-sol", TRUNKR_MODEL_KEY: dummyKey };

async function reviewWith(env: Record<string, string>) {
  const repo = await makeRepo();
  await repo.write("src/app.ts", "export const a = 6;\n");
  const out = await tempDir();
  const result = await run([`${trunkrHome}/bin/trunkr`, "review", "--out", out], { cwd: repo.dir, env: { ...testEnv, ...env } });
  const files = (await Bun.file(`${out}/report.json`).text()) + (await Bun.file(`${out}/summary.md`).text());
  return { ...result, report: JSON.parse(await Bun.file(`${out}/report.json`).text()), files };
}

const failing = (status: number, message: string) => () => new Response(JSON.stringify({ error: { message: `${message} for ${dummyKey}` } }), {
  status, headers: { "content-type": "application/json", "x-should-retry": "false" },
});
const flagged = "This request was flagged for possible cybersecurity risk";
const refusedBy = "gpt-6.2-sol refused the review";
for (const [name, reply, fallback, why] of [
  ["a safety refusal", failing(400, flagged), "gpt-backup", refusedBy],
  ["a safety refusal sent as 403", failing(403, "cyber_policy"), "gpt-backup", refusedBy],
  ["a reply with no report", () => ({ text: "I can't help with that." }), "gpt-backup", "gpt-6.2-sol stopped without a report"],
  ["a broken model call", failing(400, "the stream ended early"), "gpt-backup", "gpt-6.2-sol failed partway through the review"],
  ["an outage", failing(400, "target_unavailable"), "gpt-backup", "gpt-6.2-sol was unavailable (target_unavailable)"],
  ["a refusal in Anthropic's words", failing(400, "The model refused to complete the request"), "gpt-backup", refusedBy],
  ["an account suspended over policy", failing(403, "Your account has been suspended for violating our usage policies"), "gpt-backup", null],
  ["a wrong key", failing(401, "invalid API key"), "gpt-backup", null],
  ["a permission error", failing(403, "not allowed here"), "gpt-backup", null],
  ["an unknown model", failing(400, "unknown model gpt-6.2-sol"), "gpt-backup", null],
  ["three malformed reports", () => ({ calls: [["submit_output", { nonsense: true }]] }), "gpt-backup", null],
  ["a refusal with no fallback set", failing(400, flagged), "", null],
  ["a refusal when the fallback is the same model", failing(400, flagged), "gpt-6.2-sol", null],
] as [string, () => Turn, string, string | null][]) {
  test(`review pass: ${name} ${why ? "switches to the fallback once" : "stays a visible failure"}`, async () => {
    const endpoint = modelEndpoint(({ body }) => {
      const text = JSON.stringify(body);
      if (text.includes("connectivity check")) return submitEmpty;
      if (text.includes('"verdicts"')) return submit(verdicts([{}]));
      return body.model === given.TRUNKR_MODEL ? reply() : submit(report([finding()]));
    });
    try {
      const { code, report: written, files, stderr } = await reviewWith({
        ...given, TRUNKR_MODEL_URL: endpoint.url, TRUNKR_PI: piPath, TRUNKR_BWRAP: bwrapPath, TRUNKR_EFFORT: "medium",
        TRUNKR_REVIEW_FALLBACK_MODEL: fallback, TRUNKR_REVIEW_FALLBACK_EFFORT: "high",
      });
      expect(code).toBe(0);
      expect(stderr + files).not.toContain(dummyKey);
      const asked = endpoint.requests.filter(({ body }) => body.model === "gpt-backup" && !JSON.stringify(body).includes("connectivity check"));
      if (!why) {
        expect(written.status).toBe("failed");
        expect(stderr).toContain("review pass");
        expect(asked).toEqual([]);
        expect(files).not.toContain("Review switched");
        return;
      }
      expect(stderr).toBe("");
      expect(written).toMatchObject({ status: "complete", model: "gpt-backup", review_fallback: { model: "gpt-backup", primary: "gpt-6.2-sol" }, verify_model: "claude-opus-5-5" });
      expect(written.findings.length).toBe(1);
      expect(asked.map(({ body }) => body.reasoning.effort)).toEqual(asked.map(() => "high"));
      expect(files).toContain(`Review switched to gpt-backup because ${why}`);
    } finally {
      endpoint.stop();
    }
  });
}

test("review pass: a refusal by both models fails the review and says a switch was tried", async () => {
  const endpoint = modelEndpoint(({ body }) => JSON.stringify(body).includes("connectivity check") ? submitEmpty : failing(400, flagged)());
  try {
    const { report: written, files, stderr } = await reviewWith({
      ...given, TRUNKR_MODEL_URL: endpoint.url, TRUNKR_PI: piPath, TRUNKR_BWRAP: bwrapPath, TRUNKR_REVIEW_FALLBACK_MODEL: "gpt-backup",
    });
    expect(written).toMatchObject({ status: "failed", findings: [], model: "gpt-backup" });
    expect(stderr).toContain("review pass");
    expect(files).toContain(`Review switched to gpt-backup because ${refusedBy}`);
    expect(endpoint.requests.filter(({ body }) => body.model === "gpt-backup" && !JSON.stringify(body).includes("connectivity check")).length).toBe(1);
  } finally {
    endpoint.stop();
  }
});

for (const [status, message, fallback, expected] of [
  [503, "temporary failure", "gpt-backup", "503"],
  [400, "target_unavailable", "gpt-unavailable", null],
  [401, "invalid API key", "gpt-backup", null],
] as const) {
  test(`review preflight: ${status} ${message} with fallback '${fallback}'`, async () => {
    const endpoint = modelEndpoint(({ body }) => {
      if (body.model === given.TRUNKR_MODEL || body.model === "gpt-unavailable") return failing(status, message)();
      return JSON.stringify(body).includes('"verdicts"') ? submit(verdicts([{}])) : submit(JSON.stringify(body).includes("connectivity check") ? report([]) : report([finding()]));
    });
    try {
      const { report: written, files, stderr } = await reviewWith({
        ...given, TRUNKR_MODEL_URL: endpoint.url, TRUNKR_PI: piPath, TRUNKR_BWRAP: bwrapPath, TRUNKR_REVIEW_FALLBACK_MODEL: fallback,
      });
      if (!expected) {
        expect(written.status).toBe("failed");
        expect(stderr).toContain("engine preflight refused");
        return;
      }
      expect(stderr).toBe("");
      expect(written).toMatchObject({ status: "complete", model: fallback });
      expect(files).toContain(`Review switched to ${fallback} because ${given.TRUNKR_MODEL} was unavailable (${expected})`);
    } finally {
      endpoint.stop();
    }
  });
}

test("review preflight: a switch is not reported when the verifier then fails", async () => {
  const endpoint = modelEndpoint(({ body }) => {
    if (body.model === given.TRUNKR_MODEL) return failing(400, "target_unavailable")();
    return String(body.model).startsWith("claude") ? failing(401, "invalid API key")() : submitEmpty;
  });
  try {
    const { report: written, files } = await reviewWith({
      ...given, TRUNKR_MODEL_URL: endpoint.url, TRUNKR_PI: piPath, TRUNKR_BWRAP: bwrapPath, TRUNKR_REVIEW_FALLBACK_MODEL: "gpt-backup",
    });
    expect([...new Set(endpoint.requests.map(({ body }) => body.model))]).toEqual([given.TRUNKR_MODEL, "gpt-backup", "claude-opus-5-5"]);
    expect(written).toMatchObject({ status: "failed", model: given.TRUNKR_MODEL });
    expect(written.reason).toContain("claude-opus-5-5: ");
    expect(files).not.toContain("Review switched");
  } finally {
    endpoint.stop();
  }
});

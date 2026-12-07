import { describe, expect, test } from "bun:test";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { approvedDeviations, compare, gateSnapshot, summarize, type GateSnapshot, type OcrPreview, type OcrRules, type SnapshotResult } from "../src/selector-gate.ts";
import { makeRepo, run, subprocessTimeout, tempDir, testEnv, type Repo } from "./support.ts";

const utf8 = async (path: string) => new TextDecoder().decode(await readFile(path));

type StubCall = { argv: string[]; ocrHome: string; home: string; homeEntries: number; repoHasOcrDir: boolean; ruleFile: string; gitDir: string };

function compared(result: SnapshotResult) {
  if (result.status !== "compared") throw new Error(`the snapshot wasn't compared: ${result.error}`);
  return result;
}

const anyFile = "base/any-file";

type Excluded = { path: string; reason: string };
type Canned = { reviewable: string[]; excluded?: Excluded[]; rules?: Record<string, string>; fail?: boolean };

/**
 * A stand-in for the OCR binary. It answers `delegate preview` and `delegate rule` with canned
 * JSON, and logs each call's arguments, environment and what it found on disk. A rule is named by
 * the trunkr rule whose text OCR should return, or "text:<literal>" for any other text.
 */
async function stubOcr(canned: Canned, ruleTexts: (name: string) => Promise<string>) {
  const dir = await tempDir("trunkr-ocr-stub-");
  const log = `${dir}/calls.jsonl`;
  const preview: OcrPreview = {
    mode: "range",
    reviewable_files: canned.reviewable.map((path) => ({ path, status: "modified" })),
    excluded_files: (canned.excluded ?? []).map(({ path, reason }) => ({ path, status: "modified", exclude_reason: reason })),
  };
  const groups: OcrRules["groups"] = [];
  for (const [path, name] of Object.entries(canned.rules ?? {})) {
    const rule = name.startsWith("text:") ? name.slice(5) : await ruleTexts(name);
    groups.push({ pattern: "p", files: [path], rule });
  }
  await writeFile(`${dir}/preview.json`, JSON.stringify(preview));
  await writeFile(`${dir}/rule.json`, JSON.stringify({ schema_version: "1", groups }));
  const script = `#!/usr/bin/env bun
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const flag = (name) => argv[argv.indexOf(name) + 1];
const repo = flag("--repo");
const home = process.env.OCR_HOME;
const inside = Bun.spawnSync(["git", "-C", repo, "rev-parse", "--is-inside-work-tree"]).stdout.toString().trim();
appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  argv, ocrHome: home, home: process.env.HOME, homeEntries: readdirSync(home).length,
  repoHasOcrDir: existsSync(repo + "/.opencodereview"), ruleFile: readFileSync(flag("--rule"), "utf8"), gitDir: inside,
}) + "\\n");
${canned.fail ? 'console.error("stub OCR failed"); process.exit(3);' : ""}
process.stdout.write(readFileSync(${JSON.stringify(dir)} + (argv[1] === "preview" ? "/preview.json" : "/rule.json"), "utf8"));
`;
  await writeFile(`${dir}/ocr`, script);
  await chmod(`${dir}/ocr`, 0o755);
  return {
    ocr: { path: `${dir}/ocr`, version: "stub", sha256: "0".repeat(64) },
    calls: async () =>
      (await utf8(log))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as StubCall),
  };
}

const ruleText = async (name: string) => {
  const [pack, file] = name.split("/");
  return (await utf8(`${import.meta.dir}/../rules/${pack}/${file}.md`)).trim();
};

/** Commits the work on `repo`'s branch, and returns a bare store holding base and head, as the corpus does. */
async function snapshotOf(repo: Repo): Promise<{ snapshot: GateSnapshot; store: string }> {
  await repo.git("add", "-f", "-A");
  await repo.git("commit", "-q", "-m", "work");
  const base = (await repo.git("rev-parse", "origin/main")).trim();
  const head = (await repo.git("rev-parse", "HEAD")).trim();
  const store = `${await tempDir("trunkr-store-")}/store.git`;
  await run(["git", "clone", "-q", "--bare", repo.dir, store], { cwd: repo.dir, env: testEnv });
  return { snapshot: { id: "synthetic-1", repo: "owner/synthetic", kind: "pr", pr: 1, base, head }, store };
}

async function gate(repo: Repo, canned: Canned) {
  const { snapshot, store } = await snapshotOf(repo);
  const stub = await stubOcr(canned, ruleText);
  const result = await gateSnapshot({ snapshot, store, ocr: stub.ocr, workDir: await tempDir("trunkr-gate-work-"), env: testEnv });
  return { snapshot, result, summary: summarize([result]), calls: await stub.calls() };
}

describe("the selector gate", () => {
  test("passes when OCR agrees, running OCR in range mode with a fresh empty OCR_HOME, a checkout without .opencodereview and trunkr's rule.json", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n", "package.json": "{}\n" });
    await repo.write("src/app.ts", "export const a = 2;\n");
    await repo.write(".opencodereview/rule.json", JSON.stringify({ exclude: ["src/**"] }));
    await repo.write("notes.txt", "notes\n");

    const { snapshot, result, summary, calls } = await gate(repo, {
      reviewable: [".opencodereview/rule.json", "src/app.ts"],
      excluded: [{ path: "notes.txt", reason: "unsupported_ext" }],
      rules: { ".opencodereview/rule.json": anyFile, "src/app.ts": "typescript/source" },
    });

    expect([summary.pass, summary.snapshots, summary.unapproved, summary.secretInclusions]).toEqual([true, { total: 1, compared: 1, errors: 0 }, {}, 0]);
    expect(compared(result).differences).toEqual([]);
    expect(compared(result).ruleMismatches).toEqual([]);

    const [preview, rule] = calls;
    expect(preview?.argv.slice(0, 2)).toEqual(["delegate", "preview"]);
    expect(rule?.argv.slice(0, 2)).toEqual(["delegate", "rule"]);
    for (const call of calls) {
      const flag = (name: string) => call.argv[call.argv.indexOf(name) + 1];
      expect([flag("--from"), flag("--to"), flag("--format")]).toEqual([snapshot.base, snapshot.head, "json"]);
      expect(call.ocrHome.startsWith("/")).toBe(true);
      expect(call.homeEntries).toBe(0);
      expect(call.home).toBe(call.ocrHome);
      expect(call.repoHasOcrDir).toBe(false);
      expect(call.gitDir).toBe("true");
      const ruleFile = JSON.parse(call.ruleFile) as { include: string[]; exclude: string[]; rules: { path: string; rule: string }[] };
      expect(ruleFile.include).toContain("**/package.json");
      expect(ruleFile.rules.at(-1)).toEqual({ path: "**", rule: await ruleText(anyFile) });
    }
    expect(preview?.ocrHome).not.toBe(rule?.ocrHome);
    expect(rule?.argv.slice(-2)).toEqual([".opencodereview/rule.json", "src/app.ts"]);

    // Both commands and their inputs are recorded with the result.
    expect(result.ocr?.commands.map(({ argv }) => argv.slice(1, 3))).toEqual([["delegate", "preview"], ["delegate", "rule"]]);
    expect(result.ocr?.commands.every(({ ocrHomeWasEmpty, checkoutHadOcrDir }) => ocrHomeWasEmpty && !checkoutHadOcrDir)).toBe(true);
    expect(result.ocr?.ruleFile.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.ocr?.binary).toEqual({ version: "stub", sha256: "0".repeat(64) });
  }, subprocessTimeout);

  test("approves the listed deviations: setup paths, policy files from the base, fixtures kept, the wider secret table", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n", ".gitignore": "dist/\nbuilt/\n", ".github/workflows/ci.yml": "on: push\n" });
    await repo.write(".gitignore", "dist/\ngen/\n");
    await repo.write("gen/out.ts", "export const g = 1;\n");
    await repo.write("built/out.ts", "export const b = 1;\n");
    await repo.write("certs/server.pem", "-----BEGIN DUMMY-----\n");
    await repo.write("src/fixtures/payload.ts", "export const p = 1;\n");
    await repo.write(".github/workflows/ci.yml", "on: [push]\n");
    await repo.write("src/app.ts", "export const a = 2;\n");

    const { result, summary } = await gate(repo, {
      reviewable: [".github/workflows/ci.yml", "built/out.ts", "certs/server.pem", "src/app.ts"],
      excluded: [
        { path: ".gitignore", reason: "unsupported_ext" },
        { path: "gen/out.ts", reason: "gitignore" },
        { path: "src/fixtures/payload.ts", reason: "default_path" },
      ],
      rules: { ".github/workflows/ci.yml": anyFile, "built/out.ts": anyFile, "src/app.ts": anyFile },
    });

    expect(summary.pass).toBe(true);
    expect(summary.approved).toEqual({ "setup-paths": 1, "policy-from-base": 2, "fixtures-kept": 1, "secret-table-wider": 1 });
    expect(summary.approvedRuleMismatches).toEqual({ "setup-paths": 1 });
    expect(compared(result).differences.map(({ path, direction, deviation }) => [path, direction, deviation])).toEqual([
      [".gitignore", "trunkr only", "setup-paths"],
      ["built/out.ts", "OCR only", "policy-from-base"],
      ["certs/server.pem", "OCR only", "secret-table-wider"],
      ["gen/out.ts", "trunkr only", "policy-from-base"],
      ["src/fixtures/payload.ts", "trunkr only", "fixtures-kept"],
    ]);
  }, subprocessTimeout);

  test("fails on a difference or rule mismatch outside the list, and counts each by category", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n" });
    await repo.write("src/app.ts", "export const a = 2;\n");
    // Ignored by the head's root .gitignore, but OCR names another reason, so policy-from-base doesn't apply.
    await repo.write(".gitignore", "gen/\n");
    await repo.write("gen/out.ts", "export const g = 1;\n");
    await repo.write("notes.txt", "notes\n");
    await repo.write("src/fixtures/payload.ts", "export const p = 1;\n");

    const { summary } = await gate(repo, {
      reviewable: ["notes.txt", "src/app.ts"],
      excluded: [
        { path: ".gitignore", reason: "unsupported_ext" },
        { path: "gen/out.ts", reason: "unsupported_ext" },
        { path: "src/fixtures/payload.ts", reason: "user_exclude" },
      ],
      rules: { "notes.txt": anyFile, "src/app.ts": "text:Something else." },
    });

    expect(summary.pass).toBe(false);
    expect(summary.approved).toEqual({ "setup-paths": 1 });
    expect(summary.unapproved).toEqual({
      "OCR only (trunkr: unsupported extension)": 1,
      "trunkr only (OCR: unsupported_ext)": 1,
      "trunkr only (OCR: user_exclude)": 1,
    });
    expect(summary.unapprovedRuleMismatches).toEqual({ "base/any-file vs an unknown rule": 1 });
  }, subprocessTimeout);

  test("a snapshot OCR fails on is an error, and the gate fails", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 2;\n");

    const { result, summary } = await gate(repo, { reviewable: ["src/app.ts"], fail: true });

    expect(result.status === "error" && result.error).toContain("stub OCR failed");
    expect([summary.pass, summary.snapshots]).toEqual([false, { total: 1, compared: 0, errors: 1 }]);
  }, subprocessTimeout);

  test("counts a secret path in trunkr's selection, which fails the gate", () => {
    const comparison = compare({
      changed: [{ path: ".env", status: "A", added: 1, removed: 0 }],
      trunkr: {
        selected: [".env"],
        leftOut: new Map(),
        ignoredByHeadRoot: new Set(),
        rules: new Map([[".env", { name: anyFile, text: "any" }]]),
        ruleOrder: [],
      },
      ocr: { preview: { mode: "range", reviewable_files: [{ path: ".env", status: "added" }], excluded_files: [] }, rules: { groups: [{ pattern: "**", files: [".env"], rule: "any" }] } },
      ruleNames: new Map([["any", anyFile]]),
    });
    const summary = summarize([{ id: "s", status: "compared", ...comparison }]);

    expect(comparison.secretInclusions).toEqual([".env"]);
    expect([summary.pass, summary.secretInclusions]).toEqual([false, 1]);
  });

  test("approves a rule that OCR picks only because it matches rule patterns regardless of case, and nothing else", async () => {
    const config = JSON.stringify({ stacks: ["swift-ios", "typescript"] });
    const repo = await makeRepo({ "web/tests/a.test.ts": "export {};\n", "web/src/b.ts": "export {};\n", ".trunkr/config.json": config, "package.json": "{}\n" });
    await repo.write("web/tests/a.test.ts", "export const a = 1;\n");
    await repo.write("web/src/b.ts", "export const b = 1;\n");

    // OCR lowercases paths and patterns, so swift-ios's **/*Tests/** catches the lowercase tests/ folder first.
    const { summary, result } = await gate(repo, {
      reviewable: ["web/src/b.ts", "web/tests/a.test.ts"],
      rules: { "web/tests/a.test.ts": "swift-ios/tests", "web/src/b.ts": "swift-ios/tests" },
    });

    expect(compared(result).ruleMismatches.map(({ path, trunkrRule, ocrRule, deviation }) => [path, trunkrRule, ocrRule, deviation])).toEqual([
      ["web/src/b.ts", "typescript/source", "swift-ios/tests", null],
      ["web/tests/a.test.ts", "typescript/tests", "swift-ios/tests", "rule-patterns-ignore-case"],
    ]);
    expect(summary.pass).toBe(false);
  }, subprocessTimeout);

  test("lists each approved deviation with a reason and an expected outcome", () => {
    expect(approvedDeviations.map(({ id }) => id)).toEqual(["setup-paths", "fixtures-kept", "policy-from-base", "secret-table-wider", "rule-patterns-ignore-case"]);
    expect(approvedDeviations.find(({ id }) => id === "fixtures-kept")?.reason).toBe("fixture files carry real review findings");
    for (const deviation of approvedDeviations) {
      expect(deviation.reason.length).toBeGreaterThan(0);
      expect(deviation.expectedOutcome.length).toBeGreaterThan(0);
    }
  });
});

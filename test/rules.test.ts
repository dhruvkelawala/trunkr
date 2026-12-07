import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { makeRepo, reviewLocal, subprocessTimeout } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

/** The rule each selected file got, as the prompt names it. */
function rulesIn(prompt: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of prompt.matchAll(/^- (\S+).* \[rule: ([^\]]+)\]$/gm)) found[match[1] as string] = match[2] as string;
  return found;
}

describe("rule resolution", () => {
  test("first match wins across repo rules, then stack packs, then base with its catch-all", async () => {
    const repo = await makeRepo({
      "package.json": "{}\n",
      ".trunkr/config.json": JSON.stringify({ rules: [{ path: "src/**", rule: "Check the counter invariants." }] }),
      ".trunkr/context.md": "Counters never go below zero.\n",
    });
    await repo.write("src/app.ts", "export const a = 1;\n");
    await repo.write("lib/util.ts", "export const u = 1;\n");
    await repo.write("lib/util.test.ts", "test();\n");
    await repo.write("README.md", "# Readme\n");
    await repo.write("Makefile", "all:\n");
    await repo.git("add", "-A");

    const { prompt } = await reviewLocal(repo);

    expect(rulesIn(prompt)).toEqual({
      "src/app.ts": "repo rule 1",
      "lib/util.ts": "typescript/source",
      "lib/util.test.ts": "typescript/tests",
      "README.md": "base/docs",
      "Makefile": "base/any-file",
    });
    expect(prompt).toContain("### repo rule 1\n\nCheck the counter invariants.");
    expect(prompt).toContain("### typescript/source\n\nThis is TypeScript or JavaScript source.");
    expect(prompt).toContain("Counters never go below zero.");
  });

  test("swift-ios is detected from .swift files with no Xcode project tracked", async () => {
    const repo = await makeRepo({ "ios/App.swift": "let a = 1\n" });
    await repo.write("ios/App.swift", "let a = 2\n");
    await repo.write("ios/AppTests/AppTests.swift", "func test() {}\n");

    await repo.git("add", "-A");
    const { prompt } = await reviewLocal(repo);

    expect(rulesIn(prompt)).toEqual({ "ios/App.swift": "swift-ios/app-code", "ios/AppTests/AppTests.swift": "swift-ios/tests" });
  });

  test("stacks set in .trunkr/config.json replace detection", async () => {
    const repo = await makeRepo({ "package.json": "{}\n", ".trunkr/config.json": JSON.stringify({ stacks: ["swift-ios"] }) });
    await repo.write("lib/util.ts", "export const u = 1;\n");
    await repo.write("App.swift", "let a = 1\n");
    await repo.git("add", "-A");

    const { prompt } = await reviewLocal(repo);

    expect(rulesIn(prompt)).toEqual({ "lib/util.ts": "base/any-file", "App.swift": "swift-ios/app-code" });
  });
});

describe("a .trunkr/config.json trunkr can't use", () => {
  for (const [name, text, problem] of [
    ["invalid JSON", "{ nope", " is not valid JSON"],
    ["an unknown stack", JSON.stringify({ stacks: ["cobol"] }), ": unknown stack cobol"],
    ["a malformed rule", JSON.stringify({ rules: [{ path: "**" }] }), ': each rule needs a "path" and a "rule" string'],
  ] as const) {
    test(`fails soft with a warning naming the file, for ${name}`, async () => {
      const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n", ".trunkr/config.json": text });
      await repo.write("src/app.ts", "export const a = 2;\n");

      const { result, outcome } = await reviewLocal(repo);

      expect(result.exitCode).toBe(0);
      expect(result.status).toBe("failed");
      expect(result.warning).toMatch(new RegExp(`^review failed at [0-9a-f]{12}: \\.trunkr/config\\.json at [0-9a-f]{12}${problem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
      expect(outcome.selection).toBe(null);
    });
  }
});

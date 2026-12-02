import { describe, expect, test } from "bun:test";
import { makeRepo, run, testEnv, trunkrHome } from "./support.ts";

const zero = "0".repeat(40);

async function repoWithGate() {
  const gate = await Bun.file(`${trunkrHome}/scripts/pre-push.sh`).text();
  return makeRepo({ "scripts/pre-push.sh": gate, "src/app.ts": "export const a = 1;\n", "docs/guide.md": "old\n" });
}

async function prePush(dir: string, sha: string, ref = "refs/heads/work") {
  return run(["sh", "scripts/pre-push.sh"], { cwd: dir, env: testEnv, input: `${ref} ${sha} refs/heads/main ${zero}\n`, allowFailure: true });
}

describe("the pre-push gate", () => {
  test("skips the checks when a push changes only docs and agent notes", async () => {
    const repo = await repoWithGate();
    await repo.write("docs/guide.md", "new\n");
    await repo.write("AGENTS.md", "Notes.\n");
    await repo.git("add", "-A");
    await repo.git("commit", "-q", "-m", "docs");

    const result = await prePush(repo.dir, (await repo.git("rev-parse", "HEAD")).trim());

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("only docs changed; checks skipped");
  });

  test("refuses a push of a commit that isn't the checkout's HEAD", async () => {
    const repo = await repoWithGate();
    const base = (await repo.git("rev-parse", "HEAD")).trim();
    await repo.write("src/app.ts", "export const a = 2;\n");
    await repo.git("commit", "-q", "-am", "code");

    const result = await prePush(repo.dir, base);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`this push sends ${base}`);
  });

  test("lets a tag through, whose pushed object isn't HEAD", async () => {
    const repo = await repoWithGate();
    await repo.write("docs/guide.md", "new\n");
    await repo.git("commit", "-q", "-am", "docs");
    await repo.git("tag", "-a", "v0.0.1", "-m", "tag");

    const result = await prePush(repo.dir, (await repo.git("rev-parse", "v0.0.1")).trim(), "refs/tags/v0.0.1");

    expect(result.code).toBe(0);
  });
});

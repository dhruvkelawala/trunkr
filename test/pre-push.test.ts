import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { makeRepo, run, subprocessTimeout, testEnv, trunkrHome } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

const zero = "0".repeat(40);

async function repoWithGate() {
  const gate = await Bun.file(`${trunkrHome}/scripts/pre-push.sh`).text();
  const repo = await makeRepo({ "scripts/pre-push.sh": gate, "src/app.ts": "export const a = 1;\n", "docs/guide.md": "old\n" });
  // A copy outside the checkout, for pushes from a tree that doesn't hold the gate, like the evidence branch.
  await Bun.write(`${repo.dir}/../work-gate.sh`, gate);
  return repo;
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

  test("skips a push of only the evidence branch, whose captures aren't code", async () => {
    const repo = await repoWithGate();
    await repo.git("checkout", "-q", "--orphan", "evidence");
    await repo.git("rm", "-rq", "--cached", ".");
    await repo.write("3/capture.txt", "transcript\n");
    await repo.git("add", "3/capture.txt");
    await repo.git("commit", "-q", "-m", "evidence");
    const sha = (await repo.git("rev-parse", "HEAD")).trim();

    const result = await run(["sh", `${repo.dir}/../work-gate.sh`], { cwd: repo.dir, env: testEnv, input: `HEAD ${sha} refs/heads/evidence ${zero}\n`, allowFailure: true });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("only the evidence branch");
  });
});

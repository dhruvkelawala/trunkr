import { expect, test } from "bun:test";
import { chmod, writeFile } from "node:fs/promises";
import { makeRepo, run, subprocessTimeout, tempDir } from "./support.ts";

test("a judge can read a frozen local head with no ref, even over Git protocol v0", async () => {
  const source = await makeRepo({ "src/app.ts": "const value = 0;\n" });
  const base = (await run(["git", "rev-parse", "HEAD"], { cwd: source.dir })).stdout.trim();
  await Bun.write(`${source.dir}/src/app.ts`, "const value = 42;\n");
  await run(["git", "commit", "-qam", "Reviewed change"], { cwd: source.dir });
  const head = (await run(["git", "rev-parse", "HEAD"], { cwd: source.dir })).stdout.trim();
  await run(["git", "reset", "--hard", base], { cwd: source.dir });
  const refs = (await run(["git", "show-ref"], { cwd: source.dir })).stdout;
  const wrappers = await tempDir();
  const git = Bun.which("git")!;
  const wrapper = `${wrappers}/git`;
  await writeFile(wrapper, `#!/bin/sh\nexec "${git}" -c protocol.version=0 "$@"\n`);
  await chmod(wrapper, 0o755);
  const work = await tempDir();
  const { code, stdout, stderr } = await run([
    process.execPath, "-e", `
      import { checkoutFor } from ${JSON.stringify(`${import.meta.dir}/../src/gonogo-workplace.ts`)};
      const snapshot = ${JSON.stringify({ source: source.dir, repo: "example/app", id: "round", head })};
      const checkout = await checkoutFor(${JSON.stringify(work)}, snapshot, ${JSON.stringify(base)});
      process.stdout.write(await Bun.file(checkout + "/src/app.ts").text());
    `,
  ], { cwd: work, env: { PATH: `${wrappers}:${process.env.PATH}` }, allowFailure: true });
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(stdout).toBe("const value = 42;\n");
  expect((await run(["git", "show-ref"], { cwd: source.dir })).stdout).toBe(refs);
}, subprocessTimeout);

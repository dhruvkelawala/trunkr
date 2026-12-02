import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { finding, makeRepo, report, run, tempDir, testEnv, trunkrHome, verdicts } from "./support.ts";

/** A `.env` that would name a model, and a `bunfig.toml` whose preload would leave a marker file. */
async function plantRuntimeConfig(dir: string, marker: string): Promise<void> {
  await writeFile(`${dir}/.env`, "TRUNKR_MODEL=from-dotenv\n");
  await writeFile(`${dir}/bunfig.toml`, 'preload = ["./preload.ts"]\n');
  await writeFile(`${dir}/preload.ts`, `await Bun.write(${JSON.stringify(marker)}, "preload ran");\n`);
}

async function savedReview(): Promise<string> {
  const dir = await tempDir();
  await writeFile(`${dir}/report.json`, report([finding({ title: "Counter overflows" })]));
  await writeFile(`${dir}/verdicts.json`, verdicts([{}]));
  return dir;
}

async function reviewFrom(shim: string, cwd: string) {
  const out = await tempDir();
  const result = await run([shim, "review", "--saved-report", await savedReview(), "--out", out], { cwd, env: testEnv });
  return { ...result, written: JSON.parse(await Bun.file(`${out}/report.json`).text()) };
}

describe("the trunkr shim", () => {
  test("reviews the caller's repo from a subdirectory, and the repo's .env and bunfig.toml have no effect", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 7;\n");
    const marker = `${await tempDir()}/preload-ran`;
    await plantRuntimeConfig(repo.dir, marker);
    await plantRuntimeConfig(`${repo.dir}/src`, marker);

    const { code, stdout, written } = await reviewFrom(`${trunkrHome}/bin/trunkr`, `${repo.dir}/src`);

    expect(code).toBe(0);
    expect(stdout).toContain("HIGH src/app.ts:1 Counter overflows");
    expect(written.status).toBe("complete");
    expect(written.base).toBe((await repo.git("rev-parse", "origin/main")).trim());
    expect(written.model).toBe(null);
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("trunkr's own directory loads no .env and no bunfig.toml either", async () => {
    const copy = await tempDir();
    for (const dir of ["bin", "src"]) await run(["cp", "-R", `${trunkrHome}/${dir}`, `${copy}/${dir}`], { cwd: copy });
    await run(["cp", `${trunkrHome}/package.json`, copy], { cwd: copy });
    const marker = `${await tempDir()}/preload-ran`;
    await plantRuntimeConfig(copy, marker);
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 8;\n");

    const { code, written } = await reviewFrom(`${copy}/bin/trunkr`, repo.dir);

    expect(code).toBe(0);
    expect(written.status).toBe("complete");
    expect(written.model).toBe(null);
    expect(await Bun.file(marker).exists()).toBe(false);
  });
});

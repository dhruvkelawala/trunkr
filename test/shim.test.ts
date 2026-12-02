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
    for (const dir of ["bin", "src", "rules"]) await run(["cp", "-R", `${trunkrHome}/${dir}`, `${copy}/${dir}`], { cwd: copy });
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

  test("fails soft when the installed git ignores GIT_ATTR_SOURCE", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 13;\n");
    const bin = await tempDir();
    const realGit = (await run(["sh", "-c", "command -v git"], { cwd: bin })).stdout.trim();
    await writeFile(`${bin}/git`, `#!/bin/sh\nunset GIT_ATTR_SOURCE\nexec ${realGit} "$@"\n`);
    await run(["chmod", "+x", `${bin}/git`], { cwd: bin });
    const out = await tempDir();

    const { code, stderr } = await run([`${trunkrHome}/bin/trunkr`, "review", "--saved-report", await savedReview(), "--out", out], {
      cwd: repo.dir,
      env: { ...testEnv, PATH: `${bin}:${testEnv.PATH}` },
    });

    expect(code).toBe(0);
    expect(stderr).toMatch(/warning: review failed: git version [\d.]+ ignores GIT_ATTR_SOURCE, so a change's own \.gitattributes could hide its files; trunkr needs git 2.41 or newer/);
    expect(JSON.parse(await Bun.file(`${out}/report.json`).text()).status).toBe("failed");
  });

  test("resolves relative --saved-report and --out against the caller's directory", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 12;\n");
    const saved = await savedReview();
    await run(["cp", "-R", saved, `${repo.dir}/src/saved`], { cwd: repo.dir });

    const { code, stdout } = await run([`${trunkrHome}/bin/trunkr`, "review", "--saved-report", "saved", "--out", "out"], {
      cwd: `${repo.dir}/src`,
      env: testEnv,
    });

    expect(code).toBe(0);
    expect(stdout).toContain("HIGH src/app.ts:1 Counter overflows");
    expect(JSON.parse(await Bun.file(`${repo.dir}/src/out/report.json`).text()).status).toBe("complete");
  });

  test("refuses to write its report over the saved report it replays, however the path is spelled", async () => {
    const repo = await makeRepo();
    const saved = await savedReview();
    const link = `${await tempDir()}/link`;
    await run(["ln", "-s", saved, link], { cwd: repo.dir });
    const before = await Bun.file(`${saved}/report.json`).text();

    for (const out of [`${saved}/.`, link]) {
      const { code, stderr } = await run([`${trunkrHome}/bin/trunkr`, "review", "--saved-report", saved, "--out", out], {
        cwd: repo.dir,
        env: testEnv,
        allowFailure: true,
      });

      expect(code).toBe(2);
      expect(stderr).toContain("--out must not be the --saved-report directory");
      expect(await Bun.file(`${saved}/report.json`).text()).toBe(before);
    }
  });
});

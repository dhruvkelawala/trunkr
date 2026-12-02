// Boundary tests: the real Codex sandbox, started with the profile a review uses, and
// inert dummy credentials. Needs the codex-package install (ci/install-codex.sh).
import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import { realpath } from "node:fs/promises";
import { openSession } from "../src/codex-launch.ts";
import { codexPath, dummyKey, launchOptions, localChange } from "./support.ts";

describe("the Codex sandbox", () => {
  test("can read Codex's own binary and its bundled bwrap and rg", async () => {
    const { runDir, change } = await localChange();
    const root = dirname(dirname(await realpath(codexPath)));
    const session = await openSession(launchOptions({ runDir }), change);
    try {
      for (const path of [`${root}/bin/codex`, `${root}/codex-resources/bwrap`, `${root}/codex-path/rg`]) {
        const { code } = await session.sandbox(["test", "-r", path]);
        expect({ path, code }).toEqual({ path, code: 0 });
      }
    } finally {
      await session.close();
    }
  });

  test("the shell gets neither the key nor its variable's name, and a fresh HOME", async () => {
    const { runDir, change } = await localChange();
    const session = await openSession(launchOptions({ runDir }), change);
    try {
      const { code, stdout } = await session.sandbox(["env"]);

      expect(code).toBe(0);
      expect(stdout).not.toContain(dummyKey);
      expect(stdout).not.toContain("TRUNKR_ENGINE_KEY");
      expect(stdout).toMatch(new RegExp(`^HOME=${runDir}/codex-\\d+/home$`, "m"));
    } finally {
      await session.close();
    }
  });

  test("writes nothing and reaches no network", async () => {
    const { repo, runDir, change } = await localChange();
    const server = Bun.serve({ port: 0, fetch: () => new Response("reached") });
    const url = `http://127.0.0.1:${server.port}/`;
    const session = await openSession(launchOptions({ runDir }), change);
    try {
      expect(await (await fetch(url)).text()).toBe("reached");
      const network = await session.sandbox(["curl", "-s", "-m", "3", url]);
      const write = await session.sandbox(["sh", "-c", `echo x > ${repo.dir}/written; echo x > ${runDir}/written`]);

      expect(network.stdout).not.toContain("reached");
      expect(network.code).not.toBe(0);
      expect(write.code).not.toBe(0);
      expect(await Bun.file(`${repo.dir}/written`).exists()).toBe(false);
      expect(await Bun.file(`${runDir}/written`).exists()).toBe(false);
    } finally {
      server.stop(true);
      await session.close();
    }
  });
});

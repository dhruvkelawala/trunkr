// Boundary tests: the real Codex sandbox, started with the profile a review uses, and
// inert dummy credentials. Needs the codex-package install (ci/install-codex.sh).
import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import { realpath } from "node:fs/promises";
import { openSession } from "../src/codex-launch.ts";
import { codexPath, launchOptions, localChange } from "./support.ts";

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
});

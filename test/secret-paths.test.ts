import { describe, expect, test } from "bun:test";
import { secretPaths } from "../src/secret-paths.ts";
import { makeRepo } from "./support.ts";

describe("secretPaths", () => {
  test("names tracked, untracked and ignored secret files, and nothing else", async () => {
    const repo = await makeRepo({ "src/app.ts": "", "config/prod.pem": "", "src/envelope.ts": "", ".gitignore": ".env.local\n" });
    await repo.write(".env", "");
    await repo.write(".env.local", "");
    await repo.write("deploy/id_ed25519", "");

    expect((await secretPaths(repo.dir)).sort()).toEqual([".env", ".env.local", "config/prod.pem", "deploy/id_ed25519"]);
  });
});

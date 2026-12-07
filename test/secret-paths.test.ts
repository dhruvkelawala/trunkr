import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { listSecretFiles } from "../src/secret-paths.ts";
import { makeRepo, subprocessTimeout } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

describe("listSecretFiles", () => {
  test("names tracked, untracked and ignored secret files, and nothing else", async () => {
    const repo = await makeRepo({ "src/app.ts": "", "config/prod.pem": "", "src/envelope.ts": "", ".gitignore": ".env.local\n" });
    await repo.write(".env", "");
    await repo.write(".env.local", "");
    await repo.write("deploy/id_ed25519", "");

    expect((await listSecretFiles(repo.dir)).sort()).toEqual([".env", ".env.local", "config/prod.pem", "deploy/id_ed25519"]);
  });
});

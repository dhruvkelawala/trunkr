import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { run, subprocessTimeout, tempDir, testEnv, trunkrHome } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

describe("ci/install-codex.sh", () => {
  test("refuses a codex-package_SHA256SUMS whose sha256 is not the pinned one, and installs nothing", async () => {
    const mirror = await tempDir();
    const target = await tempDir();
    const asset = "codex-package-x86_64-unknown-linux-musl.tar.gz";
    await writeFile(`${mirror}/${asset}`, "not codex");
    const forged = await run(["sha256sum", asset], { cwd: mirror });
    await writeFile(`${mirror}/codex-package_SHA256SUMS`, forged.stdout.replace(asset, "codex-package-aarch64-unknown-linux-musl.tar.gz") + forged.stdout);

    const { code, stderr } = await run([`${trunkrHome}/ci/install-codex.sh`, target], {
      cwd: target,
      env: { ...testEnv, CODEX_DOWNLOAD_BASE: `file://${mirror}` },
      allowFailure: true,
    });

    expect(code).toBe(1);
    expect(stderr).toContain("sha256 mismatch for codex-package_SHA256SUMS");
    expect(await Bun.file(`${target}/codex/bin/codex`).exists()).toBe(false);
  });
});

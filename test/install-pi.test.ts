import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { run, subprocessTimeout, tempDir, testEnv, trunkrHome } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

const pinned = "sha512-opRelA1oqV/o+cByICMYU87oiHuICeCkghHMqsZsDwDz9F6qo8HFhoH4J/wZkr6tBeFor7ryOSwEmpZsusYrbA==";

/** A copy of ci/install-pi.sh beside a ci/pi/bun.lock rewritten by `edit`, so the script checks that lockfile. */
async function scriptWithLock(edit: (lock: string) => string): Promise<string> {
  const ci = `${await tempDir()}/ci`;
  await mkdir(`${ci}/pi`, { recursive: true });
  await run(["cp", "-p", `${trunkrHome}/ci/install-pi.sh`, `${trunkrHome}/ci/pi/package.json`, ci], { cwd: ci });
  await run(["mv", `${ci}/package.json`, `${ci}/pi/package.json`], { cwd: ci });
  await writeFile(`${ci}/pi/bun.lock`, edit(await Bun.file(`${trunkrHome}/ci/pi/bun.lock`).text()));
  return `${ci}/install-pi.sh`;
}

describe("ci/install-pi.sh", () => {
  const forgeries: [string, (lock: string) => string][] = [
    ["another integrity", (lock) => lock.replace(pinned, "sha512-AAAA")],
    ["another version", (lock) => lock.replace("@earendil-works/pi-coding-agent@1.7.0", "@earendil-works/pi-coding-agent@1.7.1")],
  ];
  for (const [name, edit] of forgeries) {
    test(`refuses a lockfile that names ${name}, and installs nothing`, async () => {
      const script = await scriptWithLock(edit);
      const target = await tempDir();

      const { code, stderr } = await run([script, target], { cwd: target, env: testEnv, allowFailure: true });

      expect(code).toBe(1);
      expect(stderr).toContain("does not pin @earendil-works/pi-coding-agent@1.7.0 with the pinned integrity");
      expect(await Bun.file(`${target}/pi/package.json`).exists()).toBe(false);
    });
  }
});

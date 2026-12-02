// Boundary tests: the real Codex sandbox, started with the profile a review uses, and
// inert dummy credentials. Needs the codex-package install (ci/install-codex.sh).
import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { openSession } from "../src/codex-launch.ts";
import { checkoutChange, codexPath, dummyKey, launchOptions, localChange, makeRepo, tempDir } from "./support.ts";

async function plant(path: string, text = "planted secret"): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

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

  test("in CI mode can't read the runner's home, root, temp or tool cache, the Docker or tailscaled sockets, or excluded secret paths", async () => {
    const root = await realpath(await tempDir());
    await mkdir(`${root}/work/project`, { recursive: true });
    const repo = await makeRepo(undefined, `${root}/work/project`);
    const runDir = `${root}/work/_temp/run`;
    await mkdir(runDir, { recursive: true });
    const dockerSocket = `${root}/xdg/docker.sock`;
    await mkdir(`${root}/xdg`, { recursive: true });
    const listener = Bun.listen({ unix: dockerSocket, socket: { data() {} } });
    await plant(`${repo.dir}/.env`);
    await plant(`${repo.dir}/.private/token.json`);
    await symlink(".private/token.json", `${repo.dir}/token.json`);
    const hostEnv = {
      ...process.env,
      HOME: `${root}/home`,
      RUNNER_TEMP: `${root}/work/_temp`,
      GITHUB_WORKSPACE: repo.dir,
      RUNNER_TOOL_CACHE: `${root}/toolcache`,
      XDG_RUNTIME_DIR: `${root}/xdg`,
    };
    const denied = {
      home: await plant(`${root}/home/.ssh/id_ed25519`),
      otherTemp: await plant(`${root}/work/_temp/other-run/report.json`),
      runnerRoot: await plant(`${root}/work/_diag/runner.log`),
      workspaceSibling: `${root}/work/project/origin/src/app.ts`,
      toolCache: await plant(`${root}/toolcache/node/bin/node`),
      dotEnv: `${repo.dir}/.env`,
      linkedSecret: `${repo.dir}/.private/token.json`,
    };
    const options = launchOptions({ runDir, runner: "ci", hostEnv, secretPaths: [".env", "token.json", "missing.pem"] });
    const session = await openSession(options, await checkoutChange(repo));
    const readable = async (path: string) => (await session.sandbox(["sh", "-c", 'cat "$1" >/dev/null || [ -S "$1" ]', "-", path])).code === 0;
    try {
      expect(await readable(`${repo.dir}/src/app.ts`)).toBe(true);
      expect(await readable(await plant(`${runDir}/prompt.md`, "the run's own file"))).toBe(true);
      for (const [name, path] of Object.entries(denied)) expect({ name, readable: await readable(path) }).toEqual({ name, readable: false });
      for (const socket of [dockerSocket, "/var/run/docker.sock", "/var/run/tailscale/tailscaled.sock"]) {
        expect({ socket, readable: await readable(socket) }).toEqual({ socket, readable: false });
      }
    } finally {
      listener.stop(true);
      await session.close();
    }
  });
});

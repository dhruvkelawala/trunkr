// Boundary tests: the real Codex sandbox, started with the profile a review uses, and
// inert dummy credentials. Needs the codex-package install (ci/install-codex.sh).
import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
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

  const gitReads = (change: { head: string; mergeBase: string }) => [
    ["git", "log", "--oneline", "-1", change.head],
    ["git", "show", "--stat", change.head],
    ["git", "diff", change.mergeBase, change.head],
    ["git", "blame", change.head, "--", "src/app.ts"],
  ];

  test("in CI mode git log, show, diff and blame work with lazy fetch off and the remote unreachable", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 4;\n");
    await repo.git("commit", "-q", "-am", "change");
    await repo.git("remote", "set-url", "origin", "http://127.0.0.1:9/unreachable.git");
    const change = await checkoutChange(repo);
    const session = await openSession(launchOptions({ runDir: await tempDir(), runner: "ci", hostEnv: { ...process.env, HOME: await tempDir() } }), change);
    try {
      for (const argv of gitReads(change)) {
        const { code, stderr } = await session.sandbox(argv);
        expect({ argv, code, stderr: stderr.replace(/^WARNING: proceeding.*\n/m, "") }).toEqual({ argv, code: 0, stderr: "" });
      }
      expect((await session.sandbox(["sh", "-c", "echo $GIT_NO_LAZY_FETCH"])).stdout).toBe("1\n");
    } finally {
      await session.close();
    }
  });

  test("in local mode git reads the snapshot commit from the private directory and can't reach the user's .git", async () => {
    const { repo, runDir, change } = await localChange();
    const session = await openSession(launchOptions({ runDir }), change);
    try {
      for (const argv of gitReads(change)) {
        const { code, stderr } = await session.sandbox(argv);
        expect({ argv, code, stderr: stderr.replace(/^WARNING: proceeding.*\n/m, "") }).toEqual({ argv, code: 0, stderr: "" });
      }
      expect((await session.sandbox(["git", "show", `${change.head}:src/app.ts`])).stdout).toBe("export const a = 2;\n");
      expect((await session.sandbox(["cat", `${repo.dir}/.git/HEAD`])).code).not.toBe(0);
    } finally {
      await session.close();
    }
  });

  test("a program from the checkout sees no key, no network and no credential file", async () => {
    const home = await realpath(await tempDir());
    await plant(`${home}/.git-credentials`, "https://user:token@github.com\n");
    await plant(`${home}/.config/gh/hosts.yml`, "oauth_token: gho_dummy\n");
    const { repo, runDir, change } = await localChange({
      "tools/probe.sh": [
        "env",
        'for file in "$@"; do cat "$file" && echo "READ $file"; done',
        'curl -s -m 3 "$PROBE_URL" && echo "REACHED"',
        "true",
      ].join("\n"),
    });
    const server = Bun.serve({ port: 0, fetch: () => new Response("served") });
    const session = await openSession(launchOptions({ runDir, hostEnv: { ...process.env, HOME: home } }), change);
    try {
      const codexHome = `${runDir}/${(await Array.fromAsync(new Bun.Glob("codex-*").scan({ cwd: runDir, onlyFiles: false })))[0]}/codex-home`;
      await plant(`${codexHome}/auth.json`, '{"OPENAI_API_KEY":"dummy"}');
      const credentials = [`${home}/.git-credentials`, `${home}/.config/gh/hosts.yml`, `${codexHome}/auth.json`];

      const { stdout } = await session.sandbox(["sh", "-c", `PROBE_URL=http://127.0.0.1:${server.port}/ sh tools/probe.sh "$@"`, "-", ...credentials]);

      expect(stdout).toContain("HOME=");
      expect(stdout).not.toContain(dummyKey);
      expect(stdout).not.toMatch(/READ |REACHED|served|gho_dummy|user:token/);
      expect(repo.dir).toBe(change.repo);
    } finally {
      server.stop(true);
      await session.close();
    }
  });

  test("starts when Codex is installed under the denied home, and keeps the home's other entries denied", async () => {
    const root = dirname(dirname(await realpath(codexPath)));
    const home = dirname(root);
    const planted = await plant(`${home}/trunkr-test-planted-${crypto.randomUUID()}`);
    const { runDir, change } = await localChange();
    const session = await openSession(launchOptions({ runDir, hostEnv: { ...process.env, HOME: home } }), change);
    try {
      expect((await session.sandbox(["test", "-r", `${root}/bin/codex`])).code).toBe(0);
      expect((await session.sandbox(["cat", planted])).code).not.toBe(0);
    } finally {
      await session.close();
      await rm(planted, { force: true });
    }
  });
});

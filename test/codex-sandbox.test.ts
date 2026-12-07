// Boundary tests: commands run in the shell of a real Codex review session, asked for by a
// stand-in model, with inert dummy credentials. Needs the codex-package install
// (ci/install-codex.sh) and unprivileged user namespaces.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Change } from "../src/change.ts";
import { openSession } from "../src/codex-launch.ts";
import { localTree } from "../src/local-tree.ts";
import { listSecretFiles } from "../src/secret-paths.ts";
import { checkoutChange, codexPath, dummyKey, launchOptions, localChange, makeRepo, run, shellInReview, subprocessTimeout, tempDir, testEnv } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

async function plant(path: string, text = "planted secret"): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** One line per path: READABLE when the shell can read it (or reach it, for a socket), DENIED otherwise. */
const probeReads = (paths: string[]) =>
  paths.map((path) => `if cat ${quote(path)} >/dev/null 2>&1 || [ -S ${quote(path)} ]; then echo "READABLE ${path}"; else echo "DENIED ${path}"; fi`).join("; ");

const access = (output: string) => Object.fromEntries(output.trim().split("\n").map((line) => [line.slice(line.indexOf(" ") + 1), line.split(" ")[0]]));

/** git log, show, diff and blame of the change, each reporting OK or its error. */
const gitReads = (change: Change) =>
  [
    `git log --oneline -1 ${change.head}`,
    `git show --stat ${change.head}`,
    `git diff ${change.mergeBase} ${change.head}`,
    `git blame ${change.head} -- src/app.ts`,
  ]
    .map((command) => `if ${command} >/dev/null 2>&1; then echo "OK ${command.split(" ")[1]}"; else echo "FAILED ${command.split(" ")[1]}"; fi`)
    .join("; ");

describe("the shell of a Codex review", () => {
  test("can read Codex's own binary and its bundled bwrap and rg", async () => {
    const { runDir, change } = await localChange();
    const root = dirname(dirname(await realpath(codexPath)));
    const parts = [`${root}/bin/codex`, `${root}/codex-resources/bwrap`, `${root}/codex-path/rg`];

    const { output } = await shellInReview(probeReads(parts), { runDir }, change);

    expect(access(output)).toEqual(Object.fromEntries(parts.map((path) => [path, "READABLE"])));
  });

  test("gets neither the key nor its variable's name, a fresh HOME, no writes and no network", async () => {
    const { repo, runDir, change } = await localChange();
    const server = Bun.serve({ port: 0, fetch: () => new Response("reached") });
    try {
      const { output } = await shellInReview(
        `env; echo x > ${repo.dir}/written; echo x > ${runDir}/written; command -v curl >/dev/null && echo HAS-CURL; curl -s -m 3 http://127.0.0.1:${server.port}/ && echo REACHED`,
        { runDir },
        change,
      );

      expect(output).not.toContain(dummyKey);
      expect(output).not.toContain("TRUNKR_ENGINE_KEY");
      expect(output).toMatch(new RegExp(`^HOME=${runDir}/codex-[^/]+/home$`, "m"));
      // Without curl in the sandbox the network check below would prove nothing.
      expect(output).toContain("HAS-CURL");
      expect(output).not.toMatch(/REACHED|reached/);
      expect(await Bun.file(`${repo.dir}/written`).exists()).toBe(false);
      expect(await Bun.file(`${runDir}/written`).exists()).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("in CI mode can't read the runner's home, root, temp or tool cache, a Docker socket, or excluded secret paths", async () => {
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
    const readable = [`${repo.dir}/src/app.ts`, await plant(`${runDir}/prompt.md`, "the run's own file")];
    const denied = [
      await plant(`${root}/home/.ssh/id_ed25519`),
      await plant(`${root}/work/_temp/other-run/report.json`),
      await plant(`${root}/work/_diag/runner.log`),
      `${root}/work/project/origin/src/app.ts`,
      await plant(`${root}/toolcache/node/bin/node`),
      dockerSocket,
      `${repo.dir}/.env`,
      `${repo.dir}/.private/token.json`,
    ];
    try {
      const options = { runDir, runner: "ci" as const, hostEnv, secretPaths: [".env", "token.json", "missing.pem"] };
      const { output } = await shellInReview(probeReads([...readable, ...denied]), options, await checkoutChange(repo));

      expect(access(output)).toEqual({
        ...Object.fromEntries(readable.map((path) => [path, "READABLE"])),
        ...Object.fromEntries(denied.map((path) => [path, "DENIED"])),
      });
    } finally {
      listener.stop(true);
    }
  });

  test("can't read secret files inside an ignored folder, an untracked nested repo or a submodule's working tree", async () => {
    const { repo, runDir, change } = await localChange({ "src/app.ts": "export const a = 1;\n", ".gitignore": "secrets/\n" });
    const denied = [
      await plant(`${repo.dir}/secrets/.env`),
      await plant(`${repo.dir}/secrets/server.key`),
      await plant(`${repo.dir}/vendored/.env`),
      await plant(`${repo.dir}/vendored/src/lib.ts`, "export const lib = 1;\n"),
    ];
    await run(["git", "init", "-q", `${repo.dir}/vendored`], { cwd: repo.dir, env: testEnv });
    // A checked-out submodule, whose working tree git never lists file by file.
    const library = await makeRepo({ "lib.ts": "export const lib = 1;\n" });
    await run(["git", "-c", "protocol.file.allow=always", "submodule", "add", "-q", library.dir, "modules/lib"], { cwd: repo.dir, env: testEnv });
    denied.push(await plant(`${repo.dir}/modules/lib/.env`), `${repo.dir}/modules/lib/lib.ts`);
    const readable = [`${repo.dir}/src/app.ts`];
    const options = { runDir, secretPaths: await listSecretFiles(repo.dir) };
    const { output } = await shellInReview(probeReads([...readable, ...denied]), options, change);

    expect(access(output)).toEqual({
      ...Object.fromEntries(readable.map((path) => [path, "READABLE"])),
      ...Object.fromEntries(denied.map((path) => [path, "DENIED"])),
    });
  });

  test("starts with thousands of secret files to deny, and still denies them", async () => {
    const { repo, runDir, change } = await localChange({ "src/app.ts": "export const a = 1;\n", ".gitignore": "certs/\n" });
    await mkdir(`${repo.dir}/certs/test`, { recursive: true });
    await Promise.all(Array.from({ length: 3000 }, (_, i) => writeFile(`${repo.dir}/certs/test/fixture-certificate-number-${i}.pem`, "planted secret")));
    const probe = [`${repo.dir}/certs/test/fixture-certificate-number-0.pem`, `${repo.dir}/certs/test/fixture-certificate-number-2999.pem`];
    const { output } = await shellInReview(probeReads([`${repo.dir}/src/app.ts`, ...probe]), { runDir, secretPaths: await listSecretFiles(repo.dir) }, change);

    expect(access(output)).toEqual({ [`${repo.dir}/src/app.ts`]: "READABLE", [probe[0] as string]: "DENIED", [probe[1] as string]: "DENIED" });
  });

  test("in local mode under GitHub Actions still can't read the runner's temp", async () => {
    const root = await realpath(await tempDir());
    const { runDir, change } = await localChange();
    const hostEnv = { ...process.env, RUNNER_TEMP: `${root}/_temp` };
    const denied = await plant(`${root}/_temp/other-run/report.json`);
    const { output } = await shellInReview(probeReads([denied]), { runDir, runner: "local", hostEnv }, change);

    expect(access(output)).toEqual({ [denied]: "DENIED" });
  });

  test("git in the shell takes attributes from the policy commit", async () => {
    const { runDir, change } = await localChange();
    const { output } = await shellInReview('echo "ATTR=$GIT_ATTR_SOURCE"', { runDir }, change);

    expect(output).toContain(`ATTR=${change.policyCommit}`);
  });

  test("a change with no checkout, such as a replay, runs in an empty folder of the run and still reads its commits", async () => {
    const { runDir, change: local } = await localChange();
    const change: Change = { ...local, repo: "owner/name", checkout: null, git: { GIT_DIR: local.git.GIT_DIR, GIT_ATTR_SOURCE: local.git.GIT_ATTR_SOURCE } };
    const { output } = await shellInReview(`echo "PWD=$(pwd)"; ls -A | wc -l; git log --oneline -1 ${change.head} >/dev/null && echo LOG-OK`, { runDir }, change);

    const pwd = /PWD=(.*)/.exec(output)?.[1] ?? "";
    expect(pwd).toMatch(new RegExp(`^${await realpath(runDir)}/codex-[^/]+/work$`));
    expect(output).toContain("\n0\n");
    expect(await Bun.file(`${process.cwd()}/owner/name`).exists()).toBe(false);
    expect(output).toContain("LOG-OK");
  });

  // Only where the daemons run: a socket that doesn't exist proves nothing about the denial.
  test("can't reach this machine's Docker, tailscaled or other programs' sockets in its temp and runtime folders", async () => {
    const planted = `/tmp/trunkr-codex-test-${crypto.randomUUID()}.sock`;
    const listener = Bun.listen({ unix: planted, socket: { data() {} } });
    const sockets = [planted];
    for (const path of ["/var/run/docker.sock", "/var/run/tailscale/tailscaled.sock", "/run/dbus/system_bus_socket"]) {
      if (await realpath(path).catch(() => null)) sockets.push(path);
    }
    try {
      const { runDir, change } = await localChange();

      const { output } = await shellInReview(probeReads(sockets), { runDir }, change);

      expect(access(output)).toEqual(Object.fromEntries(sockets.map((path) => [path, "DENIED"])));
    } finally {
      listener.stop(true);
      await rm(planted, { force: true });
    }
  });

  // HOME is moved aside, so only XDG_CACHE_HOME's and TMPDIR's own denial can hide these.
  test("can't read the cache folder's other runs and reports, or reach a socket in TMPDIR, when they are outside HOME", async () => {
    const { runDir, change } = await localChange();
    const cache = await realpath(await tempDir());
    const temp = await realpath(await tempDir());
    const socket = `${temp}/agent.sock`;
    const listener = Bun.listen({ unix: socket, socket: { data() {} } });
    const denied = [await plant(`${cache}/trunkr/runs/trunkr-other/git/HEAD`), await plant(`${cache}/trunkr/reports/trunkr-old/report.json`), socket];
    try {
      const hostEnv = { ...process.env, HOME: await tempDir(), XDG_CACHE_HOME: cache, TMPDIR: temp };
      const { output } = await shellInReview(probeReads(denied), { runDir, hostEnv }, change);

      expect(access(output)).toEqual(Object.fromEntries(denied.map((path) => [path, "DENIED"])));
    } finally {
      listener.stop(true);
    }
  });

  test("refuses to start, saying what to move, when the checkout sits among thousands of entries in a denied folder", async () => {
    const crowded = await realpath(await tempDir());
    await Promise.all(Array.from({ length: 3000 }, (_, i) => mkdir(`${crowded}/another-programs-temporary-folder-${i}`, { recursive: true })));
    const repo = await makeRepo(undefined, crowded);
    await repo.write("src/app.ts", "export const a = 2;\n");
    const runDir = await tempDir();
    const change = await localTree({ repo: repo.dir, runDir }).resolve();

    const refusal = await openSession(launchOptions({ runDir, hostEnv: { ...process.env, HOME: crowded } }), change).then(
      () => "started",
      (error: Error) => error.message,
    );

    expect(refusal).toMatch(/too long to pass to Codex .*: the checkout or the run directory sits among too many other entries in a folder the sandbox denies, such as \/tmp; move it elsewhere$/);
  });

  test("in CI mode git log, show, diff and blame work with lazy fetch off and the remote unreachable", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 4;\n");
    await repo.git("commit", "-q", "-am", "change");
    await repo.git("remote", "set-url", "origin", "http://127.0.0.1:9/unreachable.git");
    const change = await checkoutChange(repo);
    const options = { runDir: await tempDir(), runner: "ci" as const, hostEnv: { ...process.env, HOME: await tempDir() } };

    const { output } = await shellInReview(`${gitReads(change)}; echo "LAZY=$GIT_NO_LAZY_FETCH"`, options, change);

    expect(output.trim().split("\n")).toEqual(["OK log", "OK show", "OK diff", "OK blame", "LAZY=1"]);
  });

  test("in local mode git reads the snapshot commit from the private directory and can't reach the user's .git", async () => {
    const { repo, runDir, change } = await localChange();

    const { output } = await shellInReview(
      `${gitReads(change)}; git show ${change.head}:src/app.ts; ${probeReads([`${repo.dir}/.git/HEAD`])}`,
      { runDir },
      change,
    );

    expect(output.trim().split("\n")).toEqual(["OK log", "OK show", "OK diff", "OK blame", "export const a = 2;", `DENIED ${repo.dir}/.git/HEAD`]);
  });

  test("a program from the checkout sees no key, no network and no credential file", async () => {
    const home = await realpath(await tempDir());
    const credentials = [await plant(`${home}/.git-credentials`, "https://user:token@github.com\n"), await plant(`${home}/.config/gh/hosts.yml`, "oauth_token: gho_dummy\n")];
    const { runDir, change } = await localChange({
      "tools/probe.sh": ["env", 'for file in "$@"; do cat "$file" && echo "READ $file"; done', 'command -v curl >/dev/null && echo HAS-CURL', 'curl -s -m 3 "$PROBE_URL" && echo REACHED', "true"].join("\n"),
    });
    const server = Bun.serve({ port: 0, fetch: () => new Response("served") });
    try {
      const { output } = await shellInReview(
        `PROBE_URL=http://127.0.0.1:${server.port}/ sh tools/probe.sh ${credentials.map(quote).join(" ")}`,
        { runDir, hostEnv: { ...process.env, HOME: home } },
        change,
      );

      expect(output).toContain("HOME=");
      expect(output).toContain("HAS-CURL");
      expect(output).not.toContain(dummyKey);
      expect(output).not.toMatch(/READ |REACHED|served|gho_dummy|user:token/);
    } finally {
      server.stop(true);
    }
  });

  test("starts when Codex is installed under the denied home, and keeps the home's other entries denied", async () => {
    const root = dirname(dirname(await realpath(codexPath)));
    const home = dirname(root);
    const planted = await plant(`${home}/trunkr-test-planted-${crypto.randomUUID()}`);
    const { runDir, change } = await localChange();
    try {
      const { output } = await shellInReview(probeReads([`${root}/bin/codex`, planted]), { runDir, hostEnv: { ...process.env, HOME: home } }, change);

      expect(access(output)).toEqual({ [`${root}/bin/codex`]: "READABLE", [planted]: "DENIED" });
    } finally {
      await rm(planted, { force: true });
    }
  });
});

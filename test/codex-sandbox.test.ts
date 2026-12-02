// Boundary tests: commands run in the shell of a real Codex review session, asked for by a
// stand-in model, with inert dummy credentials. Needs the codex-package install
// (ci/install-codex.sh) and unprivileged user namespaces.
import { describe, expect, test } from "bun:test";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Change } from "../src/change.ts";
import { checkoutChange, codexPath, dummyKey, localChange, makeRepo, shellInReview, tempDir } from "./support.ts";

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
        `env; echo x > ${repo.dir}/written; echo x > ${runDir}/written; curl -s -m 3 http://127.0.0.1:${server.port}/ && echo REACHED`,
        { runDir },
        change,
      );

      expect(output).not.toContain(dummyKey);
      expect(output).not.toContain("TRUNKR_ENGINE_KEY");
      expect(output).toMatch(new RegExp(`^HOME=${runDir}/codex-[^/]+/home$`, "m"));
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

  // Only where the daemons run: a socket that doesn't exist proves nothing about the denial.
  test("can't reach this machine's Docker or tailscaled socket", async () => {
    const sockets = [];
    for (const path of ["/var/run/docker.sock", "/var/run/tailscale/tailscaled.sock"]) {
      if (await realpath(path).catch(() => null)) sockets.push(path);
    }
    if (sockets.length === 0) return;
    const { runDir, change } = await localChange();

    const { output } = await shellInReview(probeReads(sockets), { runDir }, change);

    expect(access(output)).toEqual(Object.fromEntries(sockets.map((path) => [path, "DENIED"])));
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
      "tools/probe.sh": ["env", 'for file in "$@"; do cat "$file" && echo "READ $file"; done', 'curl -s -m 3 "$PROBE_URL" && echo REACHED', "true"].join("\n"),
    });
    const server = Bun.serve({ port: 0, fetch: () => new Response("served") });
    try {
      const { output } = await shellInReview(
        `PROBE_URL=http://127.0.0.1:${server.port}/ sh tools/probe.sh ${credentials.map(quote).join(" ")}`,
        { runDir, hostEnv: { ...process.env, HOME: home } },
        change,
      );

      expect(output).toContain("HOME=");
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

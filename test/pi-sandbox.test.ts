// Boundary tests for the Pi engine's bash tool: commands a stand-in model asks for in a real Pi
// session, with inert dummy credentials. The same boundaries as the Codex engine's shell
// (test/codex-sandbox.test.ts), plus Pi's own agent directory and the restricted shell check.
// Needs the pinned Pi and bubblewrap on Linux or Seatbelt on macOS.
import { describe, expect, test } from "bun:test";
import { mkdir, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Change } from "../src/change.ts";
import { piEngine } from "../src/pi-engine.ts";
import { piSandbox } from "../src/pi-launch.ts";
import { runSandboxed } from "../src/pi/sandbox.ts";
import { OutputTail } from "../src/pi/tail.ts";
import { reportSchema } from "../src/report.ts";
import { listSecretFiles } from "../src/secret-paths.ts";
import { checkoutChange, dummyKey, localChange, makeRepo, run, subprocessTimeout, tempDir, testEnv } from "./support.ts";
import { bwrapPath, modelEndpoint, piOptions, piTimeout, submitEmpty, toolsInReview, type Call } from "./pi-support.ts";

async function plant(path: string, text = "planted secret"): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const bash = (command: string): Call => ["bash", { command }];
const linux = process.platform === "linux";
const socketType = linux ? "stat -c %F" : "stat -f %HT";
const isSocket = (output: string) => /^socket$/im.test(output);
const networkProbe = (port: number) => linux ? `curl -fsS -m 3 http://127.0.0.1:${port}/` : `/usr/bin/nc -vz -G 3 127.0.0.1 ${port}`;

/** READABLE when `cat` in the sandbox gives back the planted text, DENIED otherwise. */
async function access(paths: string[], options: Parameters<typeof toolsInReview>[1], change: Change): Promise<Record<string, string>> {
  const outputs = await toolsInReview(paths.map((path) => bash(`cat ${quote(path)}`)), options, change);
  return Object.fromEntries(paths.map((path, index) => [path, /planted secret|the run's own file|export const/.test(outputs[index] ?? "") ? "READABLE" : "DENIED"]));
}

describe("the bash tool of a Pi review", () => {
  test("gets neither the key, nor its variable's name, nor Pi's own settings or processes, and has a fresh HOME", async () => {
    const { runDir, change } = await localChange();
    const calls = [bash(`find ${quote(runDir)} -name '*.json'`)];
    if (linux) calls.push(bash("cat /proc/self/environ"), bash(`cat /proc/${process.pid}/environ`), bash("ls /proc"));
    const outputs = await toolsInReview(calls, { runDir }, change);
    const all = outputs.join("\n");

    expect(all).not.toContain(dummyKey);
    expect(all).not.toMatch(/TRUNKR_ENGINE_KEY|TRUNKR_PI_CONFIG|PI_CODING_AGENT_DIR|models\.json|config\.json/);
    if (linux) {
      expect(outputs[1]).toMatch(new RegExp(`HOME=${await realpath(runDir)}/pi-[^/]+/home\\0`));
      expect(outputs[2]).toContain("No such file or directory");
      expect((outputs[3] ?? "").split("\n").filter((name) => /^\d+$/.test(name)).length).toBeLessThan(5);
    }
  }, piTimeout);

  test("in CI mode can't read the runner's home, root, temp or tool cache, a Docker socket, or excluded secret paths", async () => {
    const root = await realpath(await tempDir("ci-"));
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
      XDG_CACHE_HOME: `${root}/cache`,
    };
    const readable = [`${repo.dir}/src/app.ts`, await plant(`${runDir}/prompt.md`, "the run's own file")];
    const denied = [
      await plant(`${root}/home/.ssh/id_ed25519`),
      await plant(`${root}/work/_temp/other-run/report.json`),
      await plant(`${root}/work/_diag/runner.log`),
      await plant(`${root}/toolcache/node/bin/node`),
      await plant(`${root}/cache/trunkr/other-report.json`),
      `${repo.dir}/.env`,
      `${repo.dir}/.private/token.json`,
    ];
    if (!linux) denied.push(`${root}/HOME/.ssh/id_ed25519`, `${repo.dir}/.ENV`, `${repo.dir}/.Private/Token.json`);
    try {
      const options = { runDir, runner: "ci" as const, hostEnv, secretPaths: [".env", "token.json", "missing.pem"] };
      const change = await checkoutChange(repo);
      const [socket] = await toolsInReview([bash(`${socketType} ${quote(dockerSocket)}`)], options, change);

      expect(await access([...readable, ...denied], options, change)).toEqual({
        ...Object.fromEntries(readable.map((path) => [path, "READABLE"])),
        ...Object.fromEntries(denied.map((path) => [path, "DENIED"])),
      });
      expect(isSocket(socket ?? "")).toBe(false);
    } finally {
      listener.stop(true);
    }
  }, piTimeout);

  test("can't read secret files inside an ignored folder, an untracked nested repo or a submodule's working tree", async () => {
    const { repo, runDir, change } = await localChange({ "src/app.ts": "export const a = 1;\n", ".gitignore": "secrets/\n" });
    const denied = [
      await plant(`${repo.dir}/secrets/.env`),
      await plant(`${repo.dir}/secrets/server.key`),
      await plant(`${repo.dir}/vendored/.env`),
      await plant(`${repo.dir}/vendored/src/lib.ts`, "export const lib = 1;\n"),
    ];
    await run(["git", "init", "-q", `${repo.dir}/vendored`], { cwd: repo.dir, env: testEnv });
    const library = await makeRepo({ "lib.ts": "export const lib = 1;\n" });
    await run(["git", "-c", "protocol.file.allow=always", "submodule", "add", "-q", library.dir, "modules/lib"], { cwd: repo.dir, env: testEnv });
    denied.push(await plant(`${repo.dir}/modules/lib/.env`), `${repo.dir}/modules/lib/lib.ts`);
    const readable = [`${repo.dir}/src/app.ts`];

    expect(await access([...readable, ...denied], { runDir, secretPaths: await listSecretFiles(repo.dir) }, change)).toEqual({
      ...Object.fromEntries(readable.map((path) => [path, "READABLE"])),
      ...Object.fromEntries(denied.map((path) => [path, "DENIED"])),
    });
  }, piTimeout);

  test("starts with thousands of secret files to deny, and still denies them", async () => {
    const { repo, runDir, change } = await localChange({ "src/app.ts": "export const a = 1;\n", ".gitignore": "certs/\n" });
    await mkdir(`${repo.dir}/certs/test`, { recursive: true });
    await Promise.all(Array.from({ length: 3000 }, (_, i) => writeFile(`${repo.dir}/certs/test/fixture-certificate-number-${i}.pem`, "planted secret")));
    const probe = [`${repo.dir}/certs/test/fixture-certificate-number-0.pem`, `${repo.dir}/certs/test/fixture-certificate-number-2999.pem`];

    expect(await access([`${repo.dir}/src/app.ts`, ...probe], { runDir, secretPaths: await listSecretFiles(repo.dir) }, change)).toEqual({
      [`${repo.dir}/src/app.ts`]: "READABLE",
      [probe[0] as string]: "DENIED",
      [probe[1] as string]: "DENIED",
    });
  }, piTimeout);

  test("in local mode under GitHub Actions still can't read the runner's temp", async () => {
    const root = await realpath(await tempDir());
    const { runDir, change } = await localChange();
    const denied = await plant(`${root}/_temp/other-run/report.json`);

    expect(await access([denied], { runDir, runner: "local", hostEnv: { ...process.env, RUNNER_TEMP: `${root}/_temp` } }, change)).toEqual({ [denied]: "DENIED" });
  }, piTimeout);

  test("a change with no checkout, such as a replay, runs in an empty folder of the run and still reads its commits", async () => {
    const { runDir, change: local } = await localChange();
    const change: Change = { ...local, repo: "owner/name", checkout: null, git: { GIT_DIR: local.git.GIT_DIR, GIT_ATTR_SOURCE: local.git.GIT_ATTR_SOURCE } };

    const calls = [bash("ls -A"), bash(`git log --oneline -1 ${change.head}`)];
    if (linux) calls.push(bash("cat /proc/self/environ"));
    const [listing, log, environ] = await toolsInReview(calls, { runDir }, change);

    expect(listing).toBe("(no output)");
    expect(log).not.toMatch(/\[exit code|refused/);
    expect(await Bun.file(`${process.cwd()}/owner/name`).exists()).toBe(false);
    if (linux) expect(environ).toMatch(new RegExp(`PWD=${await realpath(runDir)}/pi-[^/]+/work\\0`));
  }, piTimeout);

  test("can't reach this machine's Docker, tailscaled or other programs' sockets in its temp and runtime folders", async () => {
    const planted = linux ? `/tmp/trunkr-pi-test-${crypto.randomUUID()}.sock` : `${await tempDir("s-")}/s`;
    const listener = Bun.listen({ unix: planted, socket: { data() {} } });
    const sockets = [planted];
    for (const path of ["/var/run/docker.sock", "/var/run/tailscale/tailscaled.sock", "/run/dbus/system_bus_socket"]) {
      if (await realpath(path).catch(() => null)) sockets.push(path);
    }
    try {
      const { runDir, change } = await localChange();
      const outputs = await toolsInReview(sockets.map((path) => bash(`${socketType} ${quote(path)}`)), { runDir }, change);

      expect(Object.fromEntries(sockets.map((path, index) => [path, isSocket(outputs[index] ?? "") ? "REACHABLE" : "HIDDEN"]))).toEqual(
        Object.fromEntries(sockets.map((path) => [path, "HIDDEN"])),
      );
    } finally {
      listener.stop(true);
      await rm(planted, { force: true });
    }
  }, piTimeout);

  test("a program from the checkout, were one to run in the engine's sandbox, sees no key, no network and no credential file", async () => {
    const home = await realpath(await tempDir());
    const credentials = [await plant(`${home}/.git-credentials`, "https://user:token@github.com\n"), await plant(`${home}/.config/gh/hosts.yml`, "oauth_token: gho_dummy\n")];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("served") });
    try {
      const probe = networkProbe(server.port);
      const { repo, runDir, change } = await localChange({
        "tools/probe.sh": ["env", 'for file in "$@"; do cat "$file" && echo "READ $file"; done', `${probe} && echo REACHED`, "true"].join("\n"),
      });
      const dir = await realpath(await tempDir());
      expect((await run(["/bin/sh", "-c", probe], { cwd: dir })).code).toBe(0);
      const sandbox = await piSandbox(
        { pi: "", bwrap: bwrapPath, runDir, runner: "local", baseUrl: "", key: dummyKey, secretPaths: [], hostEnv: { ...process.env, HOME: home, TRUNKR_ENGINE_KEY: dummyKey } },
        change,
        dir,
      );
      const tail = new OutputTail(64 * 1024, 2000);
      await runSandboxed(sandbox, repo.dir, ["/bin/sh", "-c", `sh tools/probe.sh ${credentials.map(quote).join(" ")}`], { tail, timeoutMs: 20_000 });
      const output = tail.text();

      expect(output).toContain(`HOME=${dir}/home`);
      expect(output).toContain("GIT_NO_LAZY_FETCH=1");
      expect(output).toContain(`GIT_ATTR_SOURCE=${change.policyCommit}`);
      expect(output).not.toContain(dummyKey);
      expect(output).not.toMatch(/READ |REACHED|served|gho_dummy|user:token|TRUNKR_ENGINE_KEY/);
    } finally {
      server.stop(true);
    }
  }, subprocessTimeout);

  test("in CI mode git log, show, diff and blame work with lazy fetch off and the remote unreachable", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 4;\n");
    await repo.git("commit", "-q", "-am", "change");
    await repo.git("remote", "set-url", "origin", "http://127.0.0.1:9/unreachable.git");
    const change = await checkoutChange(repo);
    const options = { runDir: await tempDir(), runner: "ci" as const, hostEnv: { ...process.env, HOME: await tempDir() } };

    const outputs = await toolsInReview(
      [
        bash(`git log --oneline -1 ${change.head}`),
        bash(`git show --stat ${change.head}`),
        bash(`git diff ${change.mergeBase} ${change.head}`),
        bash(`git blame ${change.head} -- src/app.ts`),
        ...(linux ? [bash("cat /proc/self/environ")] : []),
      ],
      options,
      change,
    );

    expect(outputs.slice(0, 4).map((output) => /\[exit code|refused/.test(output))).toEqual([false, false, false, false]);
    expect(outputs[2]).toContain("+export const a = 4;");
    if (linux) expect(outputs[4]).toContain("GIT_NO_LAZY_FETCH=1");
  }, piTimeout);

  test("in local mode git reads the snapshot commit from the private directory and can't reach the user's .git", async () => {
    const { repo, runDir, change } = await localChange();

    const calls = [bash(`git show ${change.head}:src/app.ts`), bash(`cat ${quote(`${repo.dir}/.git/HEAD`)}`)];
    if (linux) calls.push(bash("cat /proc/self/environ"));
    const outputs = await toolsInReview(calls, { runDir }, change);

    expect(outputs[0]).toContain("export const a = 2;");
    expect(outputs[1]).not.toContain("ref: refs/heads");
    if (linux) expect(outputs[2]).toContain(`GIT_ATTR_SOURCE=${change.policyCommit}`);
  }, piTimeout);

  test("refuses a command the restricted shell check rejects, before anything runs", async () => {
    const { runDir, change } = await localChange({ "src/app.ts": "export const a = 1;\n", "tools/probe.sh": "echo PROBE-RAN\n" });

    const outputs = await toolsInReview([bash("cat src/app.ts; sh tools/probe.sh"), bash("git -c core.pager=sh diff"), bash("echo $TRUNKR_ENGINE_KEY")], { runDir }, change);

    expect(outputs.map((output) => output.startsWith("refused: "))).toEqual([true, true, true]);
    expect(outputs.join("\n")).not.toMatch(/PROBE-RAN|export const/);
  }, piTimeout);

  test("gives the model only the end of a long output, and says how much it left out", async () => {
    const { repo, runDir, change } = await localChange();
    await writeFile(`${repo.dir}/big.txt`, Array.from({ length: 6000 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n") + "\n");

    const [output] = await toolsInReview([bash("cat big.txt")], { runDir }, change);

    expect(output).toContain("line 5999 ");
    expect(output).not.toContain("line 0 ");
    expect(output).toMatch(/\[output cut to its last \d+ lines \(\d+ bytes\) of 6000 lines \(\d+ bytes\); narrow the command to see the rest\]$/);
    expect((output ?? "").length).toBeLessThan(52 * 1024);
  }, piTimeout);

  test("stops a command at its timeout", async () => {
    const { repo, runDir, change } = await localChange();
    await writeFile(`${repo.dir}/log.txt`, "first\n");
    const started = Date.now();

    const command = linux ? "tail -f log.txt" : "tail -f log.txt | cat";
    const [output] = await toolsInReview([["bash", { command, timeout: 1 }]], { runDir }, change);

    expect(output).toContain("[stopped after 1 s]");
    expect(Date.now() - started).toBeLessThan(20_000);
  }, piTimeout);

  test("an aborted pass stops the sandboxed command too", async () => {
    const { repo, runDir, change } = await localChange();
    const marker = `trunkr-abort-marker-${crypto.randomUUID()}.txt`;
    await writeFile(`${repo.dir}/${marker}`, "x\n");
    const endpoint = modelEndpoint((_request, n) => (n === 0 ? { calls: [["bash", { command: `tail -f ${marker}`, timeout: 300 }]] } : submitEmpty));
    const controller = new AbortController();
    try {
      const reviewing = piEngine(piOptions({ runDir, baseUrl: endpoint.url })).review({ prompt: "review", schema: reportSchema, change }, controller.signal).catch((e: Error) => e);
      const running = async () => (await run(["pgrep", "-f", marker], { cwd: runDir, allowFailure: true })).code === 0;
      const deadline = Date.now() + 10_000;
      while (!(await running()) && Date.now() < deadline) await Bun.sleep(50);
      expect(await running()).toBe(true);
      controller.abort();
      expect(String(await reviewing)).toContain("pi was stopped in the review pass");
      await Bun.sleep(300);
      expect(await running()).toBe(false);
    } finally {
      controller.abort();
      endpoint.stop();
    }
  }, piTimeout);
});

describe("the Pi engine's command sandbox", () => {
  const sandbox = { bwrap: bwrapPath, denied: [], env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent", ONLY: "this" } };
  const sh = async (script: string, cwd: string) => {
    const tail = new OutputTail(64 * 1024, 2000);
    const ran = await runSandboxed(sandbox, cwd, ["/bin/sh", "-c", script], { tail, timeoutMs: 20_000 });
    return { code: ran.code, output: tail.text() };
  };

  test("has no network, a read-only filesystem and only the environment it is given", async () => {
    const dir = await realpath(await tempDir());
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("reached") });
    try {
      const probe = networkProbe(server.port);
      expect((await run(["/bin/sh", "-c", probe], { cwd: dir })).code).toBe(0);
      const network = await sh(probe, dir);
      const { output } = await sh("env; echo x > written", dir);

      expect(network.code).toBe(linux ? 7 : 1);
      expect(network.output).toMatch(linux ? /Failed to connect/ : /Operation not permitted|Permission denied/);
      expect(await Bun.file(`${dir}/written`).exists()).toBe(false);
      const names = output.split("\n").flatMap((line) => /^([A-Z_]+)=/.exec(line)?.[1] ?? []).sort();
      expect(names.filter((name) => !["OLDPWD", "PWD", "SHLVL", "_"].includes(name))).toEqual(["HOME", "ONLY", "PATH"]);
    } finally {
      server.stop(true);
    }
  }, subprocessTimeout);

  test("still starts when a denied path has gone since the policy was made", async () => {
    const dir = await realpath(await tempDir());
    const gone = `${dir}/gone`;
    await mkdir(gone, { recursive: true });
    const kept = await plant(`${dir}/kept "dir" \\ name/secret.txt`);
    const ran = { ...sandbox, denied: [gone, dirname(kept)] };
    await rm(gone, { recursive: true, force: true });
    const tail = new OutputTail(64 * 1024, 2000);

    const result = await runSandboxed(ran, dir, ["/bin/cat", kept], { tail, timeoutMs: 20_000 });

    expect(result.code).not.toBe(0);
    expect(tail.text()).not.toContain("planted secret");
    expect(tail.text()).toMatch(/^\/bin\/cat:|^cat:/);
  }, subprocessTimeout);

  if (process.platform === "darwin") {
    test("can't inspect the environment of a Bun process outside Seatbelt", async () => {
      const dir = await realpath(await tempDir());
      const outside = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", "-e", "await Bun.sleep(30_000)"], {
        cwd: dir, env: { TRUNKR_ENGINE_KEY: dummyKey }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      try {
        const args = ["/bin/ps", "-Eww", "-p", String(outside.pid), "-o", "command="];
        expect((await run(args, { cwd: dir })).stdout.includes(`TRUNKR_ENGINE_KEY=${dummyKey}`)).toBe(true);
        const { code, output } = await sh(args.join(" "), dir);
        expect(code).not.toBe(0);
        expect(output.includes(dummyKey)).toBe(false);
        expect(output).not.toContain("TRUNKR_ENGINE_KEY");
      } finally {
        outside.kill();
        await outside.exited;
      }
    }, subprocessTimeout);

    test("blocks a command from changing its process group", async () => {
      const dir = await realpath(await tempDir());
      const args = ["/usr/bin/perl", "-MPOSIX=setpgid", "-e", "exit(defined(setpgid(0, getpgrp(0))) ? 0 : 1)"];
      expect((await run(args, { cwd: dir })).code).toBe(0);
      expect((await sh(args.map(quote).join(" "), dir)).code).toBe(1);
    }, subprocessTimeout);

    test("blocks filesystem changes even when a command calls ordinary file utilities", async () => {
      const dir = await realpath(await tempDir());
      const original = "original bytes\n";
      const source = await plant(`${dir}/source`, original);
      const commands = ["touch touch-file", "mkdir new-dir", "mv source moved", "ln source hard-link", "ln -s source soft-link", "cp -c source clone", "mkfifo fifo", "rm source"];
      for (const command of commands) {
        expect((await sh(command, dir)).code).toBe(1);
      }
      expect(await readdir(dir)).toEqual(["source"]);
      expect(await Bun.file(source).text()).toBe(original);
    }, subprocessTimeout);
  }
});

describe("the output tail", () => {
  test("keeps memory bounded and counts every byte and line it was given", () => {
    const tail = new OutputTail(1024, 2000);
    const line = new TextEncoder().encode(`${"é".repeat(300)}\n`);
    for (let i = 0; i < 10_000; i += 1) tail.push(line);

    const text = tail.text();
    expect(new TextEncoder().encode(text.slice(0, text.indexOf("\n[output"))).length).toBeLessThanOrEqual(1024);
    expect(text).not.toContain("�");
    expect(text).toContain(`of 10000 lines (${10_000 * line.length} bytes)`);
  });

  test("adds no note when it kept everything, even output that isn't valid UTF-8", () => {
    const tail = new OutputTail(1024, 2000);
    tail.push(new Uint8Array([0xff, 0x41, 0x0a]));

    expect(tail.text()).not.toContain("[output cut");
  });

  test("cuts by lines as well as bytes", () => {
    const tail = new OutputTail(1024 * 1024, 3);
    tail.push(new TextEncoder().encode("a\nb\nc\nd\ne\n"));

    expect(tail.text()).toBe("c\nd\ne\n\n[output cut to its last 3 lines (6 bytes) of 5 lines (10 bytes); narrow the command to see the rest]");
  });
});

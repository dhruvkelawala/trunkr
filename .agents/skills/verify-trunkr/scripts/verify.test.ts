// Behaviour tests for verify.ts and guard-proxy.ts, through their command lines.
// Run: bun test .agents/skills/verify-trunkr/scripts
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Each test launches a real guard proxy and seeds a git repo; that takes seconds under load.
setDefaultTimeout(60_000);

const here = dirname(realpathSync(import.meta.path));
const verify = join(here, "verify.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "verify-trunkr-test-")));
const bin = join(root, "bin");
mkdirSync(bin);
// A stand-in gh with no real token: the proxy and scan read a fixed fake one.
writeFileSync(join(bin, "gh"), "#!/bin/sh\necho gho_FAKEFAKEFAKEFAKEFAKEFAKE00\n");
chmodSync(join(bin, "gh"), 0o755);
let nextPorts = 47400 + (process.pid % 20) * 20;

// A fake GitHub upstream that records every request it receives.
const seen: string[] = [];
const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    seen.push(`${request.method} ${path} ${request.headers.get("authorization") ? "auth" : "anon"}`);
    if (path.endsWith("/quota")) return Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    return Response.json({ ok: true });
  },
});

// A failed test skips its own cleanup; stop every proxy group a launch recorded before deleting the root.
const launched: { home: string; run: string }[] = [];

afterAll(() => {
  for (const { home, run } of launched) {
    try {
      process.kill(-owned(home, run).pgid, "SIGKILL");
    } catch {}
  }
  upstream.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function cli(args: string[], env: Record<string, string> = {}) {
  const home = env.VERIFY_HOME ?? join(root, "home");
  if (args[0] === "launch" && args[2]) launched.push({ home, run: args[2] });
  const ports = env.VERIFY_PORTS ?? `${nextPorts}-${nextPorts + 4}`;
  const result = spawnSync("bun", [verify, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: root,
      VERIFY_HOME: home,
      VERIFY_PORTS: ports,
      VERIFY_UPSTREAM_API: `http://127.0.0.1:${upstream.port}`,
      VERIFY_UPSTREAM_GIT: `http://127.0.0.1:${upstream.port}`,
      ...env,
    },
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

function freshPorts(): string {
  nextPorts += 5;
  return `${nextPorts}-${nextPorts + 4}`;
}

function owned(home: string, run: string) {
  return JSON.parse(readFileSync(join(home, "runs", `verify-${run}`, "owned.json"), "utf8")) as { port: number; pgid: number };
}

describe("verify.ts", () => {
  test("--help has no side effects, and bad usage exits 2", () => {
    const home = join(root, "help");
    expect(cli(["--help"], { VERIFY_HOME: home }).code).toBe(0);
    expect(existsSync(home)).toBe(false);
    expect(cli(["launch"], { VERIFY_HOME: home }).code).toBe(2);
    expect(cli(["launch", "--run", "Bad Id"], { VERIFY_HOME: home }).code).toBe(2);
  });

  test("launch, doctor, the proxy's read-only guard, exec and cleanup", async () => {
    const home = join(root, "life");
    const ports = freshPorts();
    const env = { VERIFY_HOME: home, VERIFY_PORTS: ports };
    const launched = cli(["launch", "--run", "life"], env);
    expect(launched.code).toBe(0);
    expect(cli(["doctor", "--run", "life"], env).code).toBe(0);
    const { port, pgid } = owned(home, "life");

    const get = await fetch(`http://127.0.0.1:${port}/api/v3/repos/a/b/pulls/1`);
    expect(get.status).toBe(200);
    // An exhausted quota reaches trunkr unchanged, so replay fails soft and names it; nothing is retried elsewhere.
    const limited = await fetch(`http://127.0.0.1:${port}/api/v3/quota`);
    expect(limited.status).toBe(403);
    expect(limited.headers.get("x-ratelimit-remaining")).toBe("0");
    const query = await fetch(`http://127.0.0.1:${port}/api/graphql`, { method: "POST", body: JSON.stringify({ query: "query { viewer { login } }" }) });
    expect(query.status).toBe(200);
    const pack = await fetch(`http://127.0.0.1:${port}/a/b.git/git-upload-pack`, { method: "POST", body: "0000" });
    expect(pack.status).toBe(200);
    for (const [method, path, body] of [
      ["POST", "/api/v3/repos/a/b/issues", "{}"],
      ["PATCH", "/api/v3/repos/a/b/pulls/1", "{}"],
      ["POST", "/api/graphql", JSON.stringify({ query: "mutation { addComment }" })],
      ["POST", "/a/b.git/git-receive-pack", "0000"],
      ["POST", "/api/graphql", JSON.stringify({ query: "query A { viewer { login } } mutation B { addStar }", operationName: "B" })],
      ["POST", "/api/graphql", JSON.stringify({ query: "query A { viewer { login } } mutation B { addStar }" })],
      ["POST", "/api/graphql", JSON.stringify({ query: "# query\nmutation { addStar }" })],
      ["POST", "/api/graphql", JSON.stringify({ query: "query { a(x: \"mutation\") } mutation { b }" })],
      ["POST", "/api/graphql", JSON.stringify([{ query: "query { a }" }, { query: "mutation { b }" }])],
      ["POST", "/a/b.git/git-upload-pack?x=1", "0000"],
    ] as const) {
      expect([method, path, (await fetch(`http://127.0.0.1:${port}${path}`, { method, body })).status]).toEqual([method, path, 403]);
    }
    // A request addressed to another host name, as DNS rebinding would send, is refused.
    const rebound = spawnSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "-H", "Host: evil.example", `http://127.0.0.1:${port}/api/v3/repos/a/b`], { encoding: "utf8" });
    expect(rebound.stdout).toBe("403");
    expect(seen.filter((line) => /issues|receive-pack|PATCH/.test(line))).toEqual([]);
    expect(seen).toContain("GET /repos/a/b/pulls/1 auth");
    const log = readFileSync(join(home, "captures", "life", "requests.log"), "utf8");
    expect(log.match(/ REFUSE /g)?.length).toBe(11);
    expect(log).not.toContain("gho_");

    const outside = cli(["exec", "--run", "life", "--cwd", root, "--", "true"], env);
    expect(outside.code).toBe(1);
    expect(outside.err).toContain("outside run life's folder");
    expect(cli(["exec", "--run", "life", "--", "true"], env).code).toBe(1);
    const work = join(home, "runs", "verify-life", "scratch", "work");
    const inside = cli(["exec", "--run", "life", "--cwd", work, "--", "sh", "-c", 'test -z "$GITHUB_TOKEN$GH_TOKEN" && test "$GITHUB_SERVER_URL" = "http://127.0.0.1:' + port + '"'], env);
    expect(inside.code).toBe(0);

    writeFileSync(join(home, "captures", "life", "note.txt"), "clean\n");
    expect(cli(["scan", "--run", "life"], env).code).toBe(0);
    writeFileSync(join(home, "captures", "life", "leak.txt"), "gho_FAKEFAKEFAKEFAKEFAKEFAKE00\n");
    expect(cli(["scan", "--run", "life"], env).code).toBe(1);

    const cleaned = cli(["cleanup", "--run", "life"], env);
    expect(cleaned.code).toBe(0);
    expect(existsSync(join(home, "runs", "verify-life"))).toBe(false);
    expect(existsSync(join(home, "captures", "life", "requests.log"))).toBe(true);
    expect(spawnSync("kill", ["-0", String(pgid)]).status).not.toBe(0);
    expect(cli(["cleanup", "--run", "life"], env).code).toBe(0);
  });

  test("doctor fails against a stopped instance and a stale checkout", async () => {
    const home = join(root, "doc");
    const env = { VERIFY_HOME: home, VERIFY_PORTS: freshPorts() };
    expect(cli(["launch", "--run", "doc"], env).code).toBe(0);
    const other = join(root, "other-checkout");
    // The user's global git config can sign commits through a slow helper; tests never read it.
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    spawnSync("git", ["init", "-q", other], { env: gitEnv });
    spawnSync("git", ["-C", other, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "--allow-empty", "-m", "x"], { env: gitEnv });
    const stale = cli(["doctor", "--run", "doc"], { ...env, VERIFY_TRUNKR_HOME: other });
    expect(stale.code).toBe(1);
    expect(stale.err).toContain("stale");
    // An uncommitted edit to the checkout under test makes the instance stale too.
    const edited = cli(["launch", "--run", "doc-edit"], { ...env, VERIFY_TRUNKR_HOME: other });
    expect(edited.code).toBe(0);
    expect(cli(["doctor", "--run", "doc-edit"], { ...env, VERIFY_TRUNKR_HOME: other }).code).toBe(0);
    writeFileSync(join(other, "new.ts"), "export {};\n");
    const dirty = cli(["doctor", "--run", "doc-edit"], { ...env, VERIFY_TRUNKR_HOME: other });
    expect(dirty.code).toBe(1);
    expect(dirty.err).toContain("files changed since launch");
    expect(cli(["cleanup", "--run", "doc-edit"], env).code).toBe(0);
    process.kill(-owned(home, "doc").pgid, "SIGKILL");
    await Bun.sleep(200);
    const stopped = cli(["doctor", "--run", "doc"], env);
    expect(stopped.code).toBe(1);
    expect(stopped.err).toContain("not running");
    expect(cli(["cleanup", "--run", "doc"], env).code).toBe(0);
  });

  test("a busy run, a busy port, an exhausted range and a proxy that never starts", async () => {
    const home = join(root, "busy");
    const ports = freshPorts();
    const first = Number(ports.split("-")[0]);
    const holder = Bun.serve({ hostname: "127.0.0.1", port: first, fetch: () => new Response("someone else") });
    try {
      const env = { VERIFY_HOME: home, VERIFY_PORTS: ports };
      expect(cli(["launch", "--run", "one"], env).code).toBe(0);
      const port = owned(home, "one").port;
      expect(port).toBeGreaterThan(first);
      expect(port).toBeLessThanOrEqual(first + 4);
      const again = cli(["launch", "--run", "one"], env);
      expect(again.code).toBe(1);
      expect(again.err).toContain("busy");
      expect(cli(["doctor", "--run", "one"], env).code).toBe(0);

      const exhausted = cli(["launch", "--run", "two"], { VERIFY_HOME: home, VERIFY_PORTS: `${first}-${first}` });
      expect(exhausted.code).toBe(1);
      expect(exhausted.err).toContain("no free port");
      expect(existsSync(join(home, "runs", "verify-two"))).toBe(false);

      const broken = cli(["launch", "--run", "three"], { ...env, VERIFY_PROXY: join(root, "missing-proxy.ts") });
      expect(broken.code).toBe(1);
      expect(existsSync(join(home, "runs", "verify-three"))).toBe(false);

      // Cleaning run two and three left run one alone.
      expect(cli(["doctor", "--run", "one"], env).code).toBe(0);
      expect(cli(["cleanup", "--run", "one"], env).code).toBe(0);
    } finally {
      holder.stop(true);
    }
  });

  test("cleanup fails while a process of the run survives outside its group", async () => {
    const home = join(root, "surv");
    const env = { VERIFY_HOME: home, VERIFY_PORTS: freshPorts() };
    expect(cli(["launch", "--run", "surv"], env).code).toBe(0);
    const runDir = join(home, "runs", "verify-surv");
    const stray = spawn("sh", ["-c", "sleep 30; true", join(runDir, "scratch")], { detached: true, stdio: "ignore" });
    try {
      await Bun.sleep(100);
      const result = cli(["cleanup", "--run", "surv"], env);
      expect(result.code).toBe(1);
      expect(result.err).toContain(`process ${stray.pid}`);
    } finally {
      process.kill(-(stray.pid as number), "SIGKILL");
    }
    expect(cli(["cleanup", "--run", "surv"], env).code).toBe(0);
  });
});

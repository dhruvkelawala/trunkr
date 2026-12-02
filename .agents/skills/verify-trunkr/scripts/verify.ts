#!/usr/bin/env bun
// Lifecycle helper for the verify-trunkr skill: launch, doctor, exec, scan and cleanup for one run.
// Run `bun verify.ts --help` for usage. Exit codes: 0 success, 1 a failed check or operation, 2 usage.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, openSync, readlinkSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

const help = `usage: verify.ts <command> --run <id> [options]

  launch  --run <id>                      make the run's folder, scratch repo, saved report and guard proxy
  doctor  --run <id>                      read-only: is this run's instance up, on this trunkr revision, loopback only
  exec    --run <id> --cwd <dir> -- <cmd> run <cmd> in the run's sealed environment; <dir> must be inside the run
  scan    --run <id>                      check the run's captures for keys, tokens and gate data
  cleanup --run <id>                      stop the run's proxy, delete what the run created, keep captures,
                                          and fail when anything of the run survives

Run IDs are [a-z0-9-]{3,40}. Environment (all optional):
  VERIFY_HOME         where runs/ and captures/ live (default ~/.cache/trunkr/verify)
  VERIFY_PORTS        the guard proxy's port range, first-last (default 47310-47339)
  VERIFY_TRUNKR_HOME  the trunkr checkout under test (default: the checkout holding this script)
Prerequisites: bun, git, ss (iproute2, Linux), and gh for the proxy's read token.
Exit codes: 0 success, 1 a check or operation failed, 2 invalid usage.
`;

const dummyKey = "sk-verify-dummy-key-0000000000";
const here = dirname(realpathSync(import.meta.path));
const trunkrHome = realpathSync(process.env.VERIFY_TRUNKR_HOME ?? resolve(here, "../../../.."));
const verifyHome = resolve(process.env.VERIFY_HOME ?? join(homedir(), ".cache/trunkr/verify"));
const proxyScript = process.env.VERIFY_PROXY ?? join(here, "guard-proxy.ts");

type Owned = {
  run: string;
  trunkrHome: string;
  trunkrRev: string;
  /** A digest of the checkout's uncommitted edits and untracked files. */
  trunkrTree: string;
  port: number;
  pgid: number;
  created: string[];
  gitDigest: string;
};

class Failure extends Error {}
class Usage extends Error {}

function paths(run: string) {
  const runDir = join(verifyHome, "runs", `verify-${run}`);
  return {
    runDir,
    owned: join(runDir, "owned.json"),
    home: join(runDir, "home"),
    ghConfig: join(runDir, "gh-config"),
    tmp: join(runDir, "tmp"),
    scratch: join(runDir, "scratch"),
    work: join(runDir, "scratch", "work"),
    saved: join(runDir, "saved"),
    captures: join(verifyHome, "captures", run),
  };
}

function sh(cmd: string[], cwd: string, env: Record<string, string> = {}): string {
  const result = spawnSync(cmd[0] as string, cmd.slice(1), {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env },
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Failure(`${cmd.slice(0, 2).join(" ")} failed: ${(result.stderr || "").trim().split("\n").at(-1)}`);
  return result.stdout;
}

const gitIdentity = { GIT_AUTHOR_NAME: "verify", GIT_AUTHOR_EMAIL: "verify@localhost", GIT_COMMITTER_NAME: "verify", GIT_COMMITTER_EMAIL: "verify@localhost" };

/** A digest of every file under the work repo's .git, to prove trunkr review only reads it. */
export function gitDigest(work: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stats = statSync(path);
      if (stats.isDirectory()) walk(path);
      else hash.update(path.slice(work.length)).update(readFileSync(path));
    }
  };
  walk(join(work, ".git"));
  return hash.digest("hex");
}

function seedScratch(p: ReturnType<typeof paths>): void {
  const origin = join(p.scratch, "origin");
  mkdirSync(origin, { recursive: true });
  sh(["git", "init", "-q", "-b", "main"], origin);
  writeFileSync(join(origin, "app.ts"), "export const limit = 10;\n");
  writeFileSync(join(origin, ".gitignore"), "build/\n");
  sh(["git", "add", "-A"], origin);
  sh(["git", "commit", "-q", "-m", "base"], origin, gitIdentity);
  sh(["git", "clone", "-q", origin, p.work], p.scratch);
  sh(["git", "checkout", "-q", "-b", "work"], p.work);
  writeFileSync(join(p.work, "app.ts"), "export const limit = 0;\n");
  sh(["git", "commit", "-q", "-am", "work: drop the limit"], p.work, gitIdentity);
  writeFileSync(join(p.work, "app.ts"), "export const limit = -1;\n");
  writeFileSync(join(p.work, "helper.ts"), "export const helper = () => 1;\n");
  writeFileSync(join(p.work, ".env"), "TOKEN=verify-dummy-secret\n");
  mkdirSync(join(p.work, "build"));
  writeFileSync(join(p.work, "build", "out.ts"), "export const built = 1;\n");
}

function seedSaved(p: ReturnType<typeof paths>): void {
  mkdirSync(p.saved);
  const finding = {
    path: "app.ts",
    start_line: 1,
    end_line: 1,
    severity: "medium",
    category: "correctness",
    confidence: "high",
    title: "VERIFY-FINDING the limit goes negative",
    input: "any caller of limit",
    operation: "reads limit",
    consequence: "gets -1",
  };
  writeFileSync(
    join(p.saved, "report.json"),
    JSON.stringify({ change_model: "app.ts lowers the limit", findings: [finding], coverage: { status: "complete", all_changed_files: 2, selected_files: 2, reviewed_files: 2 } }),
  );
  writeFileSync(
    join(p.saved, "verdicts.json"),
    JSON.stringify({ verdicts: [{ index: 0, new_in_change: "yes", intended: "no", premise: "holds", matters: "yes", reason: "the change sets it" }] }),
  );
}

function readOwned(run: string): Owned | null {
  const file = paths(run).owned;
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Owned) : null;
}

function writeOwned(run: string, owned: Owned): void {
  writeFileSync(paths(run).owned, `${JSON.stringify(owned, null, 2)}\n`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function groupOf(pid: number): number | null {
  try {
    return Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ")[2]);
  } catch {
    return null;
  }
}

/** True when `pid` is this run's guard proxy, by its command line, so a recycled PID is never signalled. */
function isOurProxy(pid: number, run: string): boolean {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return argv.some((arg) => arg.endsWith("guard-proxy.ts")) && argv.includes("--run") && argv[argv.indexOf("--run") + 1] === run;
  } catch {
    return false;
  }
}

function trunkrRev(): string {
  return sh(["git", "rev-parse", "HEAD"], trunkrHome).trim();
}

/** A digest of the checkout's uncommitted state (tracked edits and untracked files), read without writing to it. */
function trunkrTree(): string {
  const quiet = ["--no-optional-locks"];
  const hash = createHash("sha256").update(sh(["git", ...quiet, "diff", "HEAD", "--binary"], trunkrHome));
  const untracked = sh(["git", ...quiet, "ls-files", "-z", "--others", "--exclude-standard"], trunkrHome).split("\0").filter(Boolean).sort();
  for (const path of untracked) {
    const full = join(trunkrHome, path);
    const stats = lstatSync(full);
    hash.update(`\0${path}\0`).update(stats.isSymbolicLink() ? readlinkSync(full) : stats.isFile() ? readFileSync(full) : "");
  }
  return hash.digest("hex");
}

async function waitReady(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<number> {
  return new Promise((done, fail) => {
    let out = "";
    const timer = setTimeout(() => fail(new Failure(`guard proxy not ready after ${timeoutMs} ms`)), timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const match = /READY (\d+)/.exec(out);
      if (match) {
        clearTimeout(timer);
        done(Number(match[1]));
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      fail(new Failure(`guard proxy exited (${code}) before it was ready`));
    });
  });
}

async function health(port: number): Promise<{ run?: string; pid?: number } | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/__verify/health`, { signal: AbortSignal.timeout(2000) });
    return response.ok ? ((await response.json()) as { run?: string; pid?: number }) : null;
  } catch {
    return null;
  }
}

async function launch(run: string): Promise<void> {
  const p = paths(run);
  const rev = trunkrRev();
  const tree = trunkrTree();
  mkdirSync(dirname(p.runDir), { recursive: true });
  try {
    mkdirSync(p.runDir);
  } catch {
    throw new Failure(`run ${run} is busy: ${p.runDir} already exists (another run holds it, or cleanup never ran)`);
  }
  const owned: Owned = { run, trunkrHome, trunkrRev: rev, trunkrTree: tree, port: 0, pgid: 0, created: [p.runDir], gitDigest: "" };
  writeOwned(run, owned);
  try {
    for (const dir of [p.home, p.ghConfig, p.tmp, p.scratch]) mkdirSync(dir);
    mkdirSync(p.captures, { recursive: true });
    seedScratch(p);
    seedSaved(p);
    owned.gitDigest = gitDigest(p.work);
    writeOwned(run, owned);

    const [first, last] = (process.env.VERIFY_PORTS ?? "47310-47339").split("-");
    const logFd = openSync(join(p.runDir, "proxy.log"), "a");
    const child = spawn("bun", [proxyScript, "--run", run, "--ports", `${first}-${last}`, "--log", join(p.captures, "requests.log")], {
      cwd: p.runDir,
      detached: true,
      stdio: ["ignore", "pipe", logFd],
    });
    owned.pgid = child.pid ?? 0;
    writeOwned(run, owned);
    owned.port = await waitReady(child, 15_000);
    child.stdout?.destroy();
    child.unref();
    if (groupOf(owned.pgid) !== owned.pgid) throw new Failure(`guard proxy ${owned.pgid} is not its own process group`);
    writeOwned(run, owned);
    const answer = await health(owned.port);
    if (answer?.run !== run) throw new Failure(`port ${owned.port} answers for ${answer?.run ?? "nothing"}, not run ${run}`);
  } catch (error) {
    const proxyLog = join(p.runDir, "proxy.log");
    const said = existsSync(proxyLog) ? readFileSync(proxyLog, "utf8").trim().split("\n").at(-1) : "";
    process.stderr.write(`verify: launch failed: ${(error as Error).message}${said ? ` (${said})` : ""}; cleaning up\n`);
    await cleanup(run);
    throw new Failure("launch failed");
  }
  console.log(`launched run ${run}: proxy on 127.0.0.1:${owned.port} (group ${owned.pgid}), trunkr ${owned.trunkrRev.slice(0, 12)}, uncommitted digest ${owned.trunkrTree.slice(0, 12)}`);
  console.log(`scratch repo ${p.work}`);
  console.log(`saved report ${p.saved}`);
  console.log(`captures ${p.captures}`);
}

async function doctor(run: string): Promise<void> {
  const owned = readOwned(run);
  if (!owned) throw new Failure(`run ${run} has no ownership file; launch it first`);
  const problems: string[] = [];
  const rev = trunkrRev();
  const tree = trunkrTree();
  if (owned.trunkrHome !== trunkrHome || owned.trunkrRev !== rev) problems.push(`stale: launched on ${owned.trunkrRev.slice(0, 12)} in ${owned.trunkrHome}, checkout is at ${rev.slice(0, 12)} in ${trunkrHome}`);
  else if (owned.trunkrTree !== tree) problems.push(`stale: the checkout's files changed since launch (digest ${owned.trunkrTree.slice(0, 12)} then, ${tree.slice(0, 12)} now)`);
  if (!alive(owned.pgid)) problems.push(`guard proxy ${owned.pgid} is not running`);
  else if (groupOf(owned.pgid) !== owned.pgid) problems.push(`process ${owned.pgid} is not the recorded process group`);
  const answer = await health(owned.port);
  if (answer?.run !== run || answer.pid !== owned.pgid) problems.push(`127.0.0.1:${owned.port} does not answer as run ${run}'s proxy`);
  const listeners = spawnSync("ss", ["-Hltn", `sport = :${owned.port}`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
  if (listeners.some((line) => !/\s127\.0\.0\.1:\d+\s/.test(` ${line} `))) problems.push(`port ${owned.port} listens beyond loopback: ${listeners.join(" | ")}`);
  const work = paths(run).work;
  if (!existsSync(join(work, ".git"))) problems.push("the scratch repo is missing");
  else if (gitDigest(work) !== owned.gitDigest) problems.push("the scratch repo's .git changed since launch");
  if (problems.length) throw new Failure(`doctor: ${problems.join("; ")}`);
  console.log(`doctor: run ${run} ok (proxy group ${owned.pgid} on 127.0.0.1:${owned.port} only, trunkr ${rev.slice(0, 12)}, uncommitted digest ${tree.slice(0, 12)})`);
}

function inside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + sep);
}

async function exec(run: string, cwd: string | undefined, cmd: string[]): Promise<number> {
  if (!cwd) throw new Failure("exec refuses: --cwd is required, and must be inside the run's folder");
  const p = paths(run);
  let real: string;
  try {
    real = realpathSync(cwd);
  } catch {
    throw new Failure(`exec refuses: ${cwd} does not exist`);
  }
  if (!existsSync(p.runDir) || !inside(real, realpathSync(p.runDir))) throw new Failure(`exec refuses: ${real} is outside run ${run}'s folder; only scratch repos are driven`);
  if (cmd.length === 0) throw new Usage("exec needs a command after --");
  await doctor(run);
  const owned = readOwned(run) as Owned;
  const bunDir = dirname(realpathSync(process.execPath));
  const env = {
    PATH: [join(trunkrHome, "bin"), bunDir, "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    HOME: p.home,
    GH_CONFIG_DIR: p.ghConfig,
    XDG_CONFIG_HOME: join(p.home, ".config"),
    TMPDIR: p.tmp,
    LANG: "C.UTF-8",
    // git never searches above the run folder, so no real repo can be found from a drive.
    GIT_CEILING_DIRECTORIES: realpathSync(p.runDir),
    GIT_CONFIG_NOSYSTEM: "1",
    GITHUB_API_URL: `http://127.0.0.1:${owned.port}/api/v3`,
    GITHUB_SERVER_URL: `http://127.0.0.1:${owned.port}`,
    TRUNKR_MODEL_KEY: dummyKey,
  };
  const child = spawnSync(cmd[0] as string, cmd.slice(1), { cwd: real, env, stdio: "inherit" });
  return child.status ?? 1;
}

/** Counts, per capture file, of anything that must never be captured. Prints names and counts only. */
function scan(run: string): void {
  const p = paths(run);
  if (!existsSync(p.captures)) throw new Failure(`run ${run} has no captures at ${p.captures}`);
  const secrets: { name: string; value: string }[] = [{ name: "the dummy model key", value: dummyKey }];
  if (process.env.TRUNKR_MODEL_KEY) secrets.push({ name: "TRUNKR_MODEL_KEY", value: process.env.TRUNKR_MODEL_KEY });
  for (const name of ["GITHUB_TOKEN", "GH_TOKEN"]) {
    const value = process.env[name];
    if (value) secrets.push({ name, value });
  }
  const gh = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], { encoding: "utf8" });
  if (gh.status === 0 && gh.stdout.trim()) secrets.push({ name: "the gh token", value: gh.stdout.trim() });
  const patterns: { name: string; pattern: RegExp }[] = [
    { name: "a GitHub token", pattern: /\b(gh[opusr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
    { name: "gate data", pattern: /\.trunkr-gate/ },
    { name: "the scratch .env secret", pattern: /verify-dummy-secret/ },
  ];
  const files = readdirSync(p.captures, { recursive: true }).map(String).filter((name) => statSync(join(p.captures, name)).isFile());
  const hits: string[] = [];
  for (const name of files) {
    const text = readFileSync(join(p.captures, name), "utf8");
    for (const { name: what, value } of secrets) {
      if ([value, btoa(value), btoa(`x-access-token:${value}`)].some((form) => text.includes(form))) hits.push(`${name}: ${what}`);
    }
    for (const { name: what, pattern } of patterns) if (pattern.test(text)) hits.push(`${name}: ${what}`);
  }
  if (files.length === 0) throw new Failure(`run ${run} has no capture files to scan`);
  if (hits.length) throw new Failure(`scan found ${hits.join("; ")}`);
  console.log(`scan: ${files.length} capture files, no key, token, gate data or scratch secret (checked ${secrets.map((s) => s.name).join(", ")}; TRUNKR_MODEL_KEY, GITHUB_TOKEN and GH_TOKEN are checked only when set)`);
}

async function cleanup(run: string): Promise<void> {
  const p = paths(run);
  const owned = readOwned(run);
  if (!owned && !existsSync(p.runDir)) {
    console.log(`cleanup: run ${run} has nothing left (captures kept at ${p.captures})`);
    return;
  }
  const ours = (pid: number) => alive(pid) && groupOf(pid) === pid && isOurProxy(pid, run);
  if (owned?.pgid && ours(owned.pgid)) {
    console.log(`cleanup: stopping process group ${owned.pgid} (SIGINT, then SIGKILL after 3 s)`);
    try {
      process.kill(-owned.pgid, "SIGINT");
    } catch {}
    for (let i = 0; i < 30 && alive(owned.pgid); i += 1) await Bun.sleep(100);
    if (alive(owned.pgid)) {
      try {
        process.kill(-owned.pgid, "SIGKILL");
      } catch {}
      await Bun.sleep(200);
    }
  }
  // Only the run folder itself is ever deleted, whatever owned.json (writable by a drive) says.
  const created = (owned?.created ?? [p.runDir]).filter((path) => path === p.runDir);
  console.log(`cleanup: deleting ${created.join(", ")}`);
  for (const path of created) rmSync(path, { recursive: true, force: true });
  const survivors: string[] = [];
  for (const path of created) if (existsSync(path)) survivors.push(`path ${path}`);
  if (owned?.pgid && ours(owned.pgid)) survivors.push(`process group ${owned.pgid}`);
  const pattern = `${p.runDir}/`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = spawnSync("pgrep", ["-f", pattern], { encoding: "utf8" }).stdout.trim();
  for (const pid of found.split("\n").filter(Boolean)) if (Number(pid) !== process.pid) survivors.push(`process ${pid}`);
  if (owned?.port && (await health(owned.port))?.run === run) survivors.push(`listener on 127.0.0.1:${owned.port}`);
  console.log(`cleanup: after: ${created.map((path) => `${path} ${existsSync(path) ? "exists" : "gone"}`).join(", ")}; captures kept at ${p.captures}`);
  if (survivors.length) throw new Failure(`cleanup: survivors: ${survivors.join(", ")}`);
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(help);
    return command ? 0 : 2;
  }
  const split = rest.indexOf("--");
  const options = split >= 0 ? rest.slice(0, split) : rest;
  const cmd = split >= 0 ? rest.slice(split + 1) : [];
  const value = (name: string) => {
    const index = options.indexOf(`--${name}`);
    return index >= 0 ? options[index + 1] : undefined;
  };
  const run = value("run");
  if (!run || !/^[a-z0-9-]{3,40}$/.test(run)) throw new Usage("--run <id> is required, [a-z0-9-]{3,40}");
  switch (command) {
    case "launch":
      await launch(run);
      return 0;
    case "doctor":
      await doctor(run);
      return 0;
    case "exec":
      return exec(run, value("cwd"), cmd);
    case "scan":
      scan(run);
      return 0;
    case "cleanup":
      await cleanup(run);
      return 0;
    default:
      throw new Usage(`unknown command ${command}`);
  }
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`verify: ${(error as Error).message}\n`);
    if (error instanceof Usage) process.stderr.write(help);
    process.exit(error instanceof Usage ? 2 : 1);
  }
}

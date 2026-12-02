// Starts Codex so that nothing the change adds, and nothing from this machine's own
// Codex or home setup, reaches the model as instructions, tools or credentials.
// Ported from Lakitu's scripts/codex-launch.mjs (Argent Labs, with permission; see NOTICE).
import { spawn } from "node:child_process";
import { mkdir, realpath, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { Change } from "./change.ts";

export type Runner = "ci" | "local";

export type LaunchOptions = {
  /** `bin/codex` of a codex-package install, with `codex-resources/bwrap` and `codex-path/rg` beside it. */
  codex: string;
  runDir: string;
  runner: Runner;
  baseUrl: string;
  model: string;
  key: string;
  /** Paths, relative to the repo, the sandbox must not read. */
  secretPaths: readonly string[];
  /** The environment trunkr runs in, for HOME and the runner's directories. */
  hostEnv: Record<string, string | undefined>;
};

export type Ran = { code: number; stdout: string; stderr: string };

/** One Codex launch: fresh HOME and CODEX_HOME under the run directory, removed by close(). */
export type Session = {
  /** Runs argv inside the sandbox a review's shell gets. */
  sandbox(argv: string[]): Promise<Ran>;
  close(): Promise<void>;
};

const toml = (value: unknown) => JSON.stringify(value);

let sessions = 0;

export async function openSession(options: LaunchOptions, change: Change): Promise<Session> {
  const codex = await realpath(options.codex);
  const dir = `${options.runDir}/codex-${(sessions += 1)}`;
  const home = `${dir}/home`;
  const codexHome = `${dir}/codex-home`;
  await mkdir(home, { recursive: true });
  await mkdir(codexHome, { recursive: true });

  const filesystem = { "/": "read", [codexHome]: "none" };
  const permissions = [
    'default_permissions="review"',
    `permissions.review={filesystem={${Object.entries(filesystem)
      .map(([path, access]) => `${toml(path)}=${toml(access)}`)
      .join(",")}},network={enabled=false}}`,
  ].flatMap((setting) => ["-c", setting]);
  const env = {
    PATH: [dirname(codex), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    HOME: home,
    CODEX_HOME: codexHome,
  };

  return {
    sandbox: (argv) => run(codex, ["sandbox", ...permissions, "--", ...argv], { cwd: change.repo, env }),
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

function run(command: string, args: string[], options: { cwd: string; env: Record<string, string> }): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => resolve({ code: 1, stdout, stderr: `${stderr}${error.message}` }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

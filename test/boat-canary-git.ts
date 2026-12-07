import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { toolsInReview } from "./pi-support.ts";
import { checkoutChange, repoAt, shellInReview } from "./support.ts";

const engine = process.argv[2];
if (engine !== "codex" && engine !== "pi") throw new Error("Choose codex or pi.");

const repo = repoAt(await realpath(process.cwd()));
const change = await checkoutChange(repo);
const runDir = await mkdtemp(`${tmpdir()}/boat-canary-`);
const options = { runDir, runner: "ci" as const };
const reads = [
  ["log", "git log -1 --format=%H HEAD^"],
  ["show", "git show HEAD^:.gitignore"],
  ["diff", "git diff --shortstat HEAD^ HEAD"],
  ["blame", "git blame -L 1,1 HEAD^ -- .gitignore"],
] as const;
const marker = (name: string) => `boat-canary-git-${name}-ok`;
const command = reads.map(([name, git]) => `${git} && echo ${marker(name)}`).join(" && ");

let output = "";
let exitCode: number | undefined;
try {
  if (engine === "codex") {
    const result = await shellInReview(command, options, change);
    output = result.output;
    exitCode = result.exit_code;
  } else {
    [output = ""] = await toolsInReview([["bash", { command }]], options, change);
  }
} catch {
  process.stderr.write(`${engine} did not return a sandbox command result.\n`);
} finally {
  await rm(runDir, { recursive: true, force: true });
}

const lines = output.split("\n");
const firstFailure = reads.find(([name]) => !lines.includes(marker(name)));
if (firstFailure || exitCode) {
  const code = exitCode || output.match(/\[exit code (\d+)\]\s*$/)?.[1];
  const status = code === undefined ? "" : ` Shell exit code ${code}.`;
  const sandbox = /\bbwrap:/.test(output) ? " Bubblewrap reported an error." : "";
  process.stderr.write(`${engine} failed the sandbox Git check at ${firstFailure?.[0] ?? "shell shutdown"}.${status}${sandbox}\n`);
  process.exit(1);
}
process.stdout.write(`${engine} passed git log, show, diff and blame inside its sandbox.\n`);

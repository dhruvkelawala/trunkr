import { appendFile } from "node:fs/promises";
import { git } from "./git.ts";
import { verifyConfig } from "./policy.ts";
import { isGitHubSha } from "./pull-request.ts";

const cwd = process.argv[2];
const output = process.env.GITHUB_OUTPUT;
if (!cwd || !output) throw new Error("missing verification workspace or output");
const base = (await git(["rev-parse", "HEAD"], { cwd })).trim();
if (!isGitHubSha(base)) throw new Error("invalid default branch commit");
const { command, evidencePaths } = await verifyConfig(base, { cwd });

// The runner treats a line containing the delimiter as the end of a multiline value.
function multiline(name: string, value: string) {
  const delimiter = crypto.randomUUID();
  if (value.includes(delimiter)) throw new Error("verification output delimiter collision");
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
}
await appendFile(output, `base=${base}\n` + multiline("command", command) + multiline("evidence", evidencePaths.join("\n")));

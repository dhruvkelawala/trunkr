import { git } from "./git.ts";

// ponytail: a short built-in table, matched on file names only, until the selector's secret
// table lands (#4, #5). Files inside an ignored directory aren't listed.
const secretNames = [
  /^\.env(\..+)?$/,
  /\.(pem|key|p12|pfx|jks|keystore)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)$/,
  /^\.(netrc|npmrc|pypirc|git-credentials)$/,
  /^credentials(\.json)?$/,
];

/** The repo's files, tracked, untracked or ignored, whose names mark them as secrets. */
export async function secretPaths(repo: string): Promise<string[]> {
  const list = (args: string[]) => git(["-c", "core.fsmonitor=false", "ls-files", "-z", ...args], { cwd: repo });
  const listed = await Promise.all([
    list(["--cached", "--others", "--exclude-standard"]),
    list(["--others", "--ignored", "--exclude-standard", "--directory"]),
  ]);
  return listed
    .join("\0")
    .split("\0")
    .filter((path) => path && !path.endsWith("/"))
    .filter((path) => secretNames.some((name) => name.test(path.slice(path.lastIndexOf("/") + 1))));
}

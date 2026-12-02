import { git } from "./git.ts";
import { isSecretPath } from "./selection-tables.ts";

/**
 * The repo's files, tracked, untracked or ignored, that the secret-path table names, for the sandbox
 * to deny. Files inside an ignored directory aren't listed one by one.
 */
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
    .filter(isSecretPath);
}

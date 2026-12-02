import { git } from "./git.ts";
import { isSecretPath } from "./selection-tables.ts";

/**
 * What the Codex sandbox must deny in a checkout: every tracked, untracked or ignored file the
 * secret-path table names, files inside ignored folders included, plus each untracked nested repo
 * and each submodule's working tree whole, because git lists those only as folders and doesn't
 * look inside them. Paths are relative to the checkout.
 */
export async function listSecretFiles(repo: string): Promise<string[]> {
  const list = async (args: string[]) =>
    (await git(["-c", "core.fsmonitor=false", "ls-files", "-z", ...args], { cwd: repo })).split("\0").filter(Boolean);
  const [listed, ignored, staged] = await Promise.all([
    list(["--cached", "--others", "--exclude-standard"]),
    list(["--others", "--ignored", "--exclude-standard"]),
    list(["--stage"]),
  ]);
  const all = [...listed, ...ignored];
  // git lists an untracked nested repo as its folder, with a trailing slash, and never looks inside.
  const nestedRepos = all.filter((path) => path.endsWith("/")).map((path) => path.slice(0, -1));
  const submodules = staged.filter((line) => line.startsWith("160000 ")).map((line) => line.slice(line.indexOf("\t") + 1));
  return [...new Set([...all.filter((path) => !path.endsWith("/") && isSecretPath(path)), ...nestedRepos, ...submodules])];
}

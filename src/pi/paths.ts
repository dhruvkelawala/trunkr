// The path check for the Pi engine's read, ls, grep and find tools. read and ls run inside the
// Pi process, which holds the model key in its environment, so a path must resolve, on its real
// path with every symlink followed, inside the session's folder and outside every denied path.
// The check runs when Pi accepts a call and again just before the tool touches the filesystem.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { within } from "../sandbox-policy.ts";

export type PathRules = {
  /** The folder the tools work in and may read: the checkout, or an empty folder. A real path. */
  root: string;
  /** Real paths inside it that are hidden, such as secret files and the user's .git. */
  denied: string[];
};

/**
 * The real path of `target`, given relative to `root` or absolute, or why the tools refuse it.
 * Shortcuts a shell or Pi would expand (`@`, `~`, a URL) and characters that look like a space
 * or nothing are refused rather than interpreted, so what is checked is what is read.
 */
export function checkPath(target: unknown, rules: PathRules): { path: string } | { refused: string } {
  if (typeof target !== "string" || target.trim() === "") return { refused: "the path is empty" };
  if (/[\0-\x1f\x7f]/.test(target) || /[\p{White_Space}\p{Cf}]/u.test(target.replaceAll(" ", ""))) {
    return { refused: "the path holds a control, invisible or non-ASCII space character" };
  }
  if (/^[@~]/.test(target) || /^(file:|[a-z][a-z0-9+.-]*:\/\/)/i.test(target)) return { refused: "give a plain path, without @, ~ or a URL scheme" };
  // One answer for a path outside the checkout and one that doesn't exist, so a symlink in the
  // checkout can't be used to learn which paths exist on the machine.
  const absent = { refused: `${target} does not exist in the checkout` };
  let real: string;
  try {
    real = realpathSync(resolve(rules.root, target));
  } catch {
    return absent;
  }
  if (!within(real, rules.root)) return absent;
  if (rules.denied.some((denied) => within(real, denied))) return { refused: `${target} is hidden from this review` };
  return { path: real };
}

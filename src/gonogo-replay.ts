// Frozen replay inputs and completion records shared by PRs and local ranges.
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { git, gitBytes, nulSeparated } from "./git.ts";
import { CalibrationError, requireFinalPrompts } from "./gonogo-calibration-data.ts";
import type { GateSnapshot, Manifest } from "./gonogo-corpus.ts";
import { engineInputs, type RunInputs } from "./gonogo-runs.ts";
import { piPath, piVersion } from "./pi-engine.ts";
import { frequencyChecksEnabled } from "./report.ts";
import { sha256 } from "./selector-gate.ts";

const home = `${import.meta.dir}/..`;
const exists = (path: string) => lstat(path).then(() => true, () => false);
const text = async (path: string) => new TextDecoder().decode(await readFile(path));
const json = async <T>(path: string): Promise<T> => JSON.parse(await text(path)) as T;

export function hostEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
  return env;
}

export async function promptHashes(): Promise<RunInputs["prompts"]> {
  const hashes: RunInputs["prompts"] = Object.create(null);
  for (const path of (await filesUnder("prompts")).sort()) {
    hashes[path.slice("prompts/".length)] = sha256(await readFile(`${home}/${path}`));
  }
  return hashes;
}

export type PromptPin = { promptsRef: string; promptsCommit: string; prompts: RunInputs["prompts"] };

/** Resolve once in trunkr's repository. Read every blob from that commit,
 * even when the caller or the runner has a different checkout. */
export async function pinnedPrompts(promptsRef: string): Promise<PromptPin> {
  const options = { cwd: home, env: { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" } };
  try {
    const promptsCommit = (await git(["rev-parse", "--verify", "--end-of-options", `${promptsRef}^{commit}`], options)).trim();
    const paths = nulSeparated(await gitBytes(["ls-tree", "-rz", "--name-only", promptsCommit, "--", "prompts/"], options));
    const prompts: RunInputs["prompts"] = Object.create(null);
    for (const path of paths) {
      const bytes = await gitBytes(["show", "--no-textconv", `${promptsCommit}:${path}`], options);
      prompts[path.slice("prompts/".length)] = sha256(bytes);
    }
    if (paths.length) return { promptsRef, promptsCommit, prompts };
  } catch {
    throw new CalibrationError("could not read --prompts-ref from the local trunkr repository");
  }
  throw new CalibrationError("--prompts-ref has no files under prompts/");
}

/** The trunkr commit the replays run, with "+dirty" when its checkout has changes. */
export async function trunkrVersion(): Promise<string> {
  try {
    const [head, status] = await Promise.all([git(["rev-parse", "HEAD"], { cwd: home }), git(["status", "--porcelain"], { cwd: home })]);
    return `${head.trim()}${status.trim() ? "+dirty" : ""}`;
  } catch {
    return "unknown";
  }
}

/** Every file under `path` in trunkr's checkout, relative to it. */
async function filesUnder(path: string): Promise<string[]> {
  const root = resolve(home);
  const entries = await readdir(`${root}/${path}`, { recursive: true, withFileTypes: true });
  if (path === "prompts" && entries.some(entry => !entry.isFile() && !entry.isDirectory())) {
    throw new CalibrationError("prompts/ must contain only regular files and directories");
  }
  return entries.filter((entry) => entry.isFile()).map((entry) => `${resolve(entry.parentPath).slice(root.length + 1)}/${entry.name}`);
}

/**
 * What decides a replay's review besides its snapshot, read as the replay starts: the prompts'
 * hashes, one hash over trunkr's source, rules and lockfile (the gate's own files aside), Codex's
 * version, the engine and the frequency-check setting.
 */
export async function runInputs(env: Record<string, string | undefined>): Promise<RunInputs> {
  const paths = [...(await filesUnder("src")), ...(await filesUnder("bin")), ...(await filesUnder("rules")), "package.json", "bun.lock"]
    .filter((path) => !/^src\/gonogo-/.test(path))
    .sort();
  const lines: string[] = [];
  for (const path of paths) lines.push(`${sha256(await readFile(`${home}/${path}`))}  ${path}`);
  const codex = Bun.spawn([process.env.TRUNKR_CODEX as string, "--version"], { cwd: home, env: hostEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [version] = await Promise.all([new Response(codex.stdout).text(), codex.exited]);
  const engine = engineInputs(env, await piVersion(piPath(env)));
  return { prompts: await promptHashes(), source: sha256(lines.join("\n")), codex: version.trim(), engine, frequencyChecks: frequencyChecksEnabled(env) };
}

export const runDir = (dir: string, snapshot: { id: string }, run: 1 | 2) => `${dir}/runs/${snapshot.id}/run${run}`;

export type LocalRange = { id: string; source: string; base: string; head: string; pin: PromptPin };

export async function replayOnce(dir: string, manifest: Pick<Manifest, "settings"> & { manifestSha256?: string }, snapshot: GateSnapshot | LocalRange, run: 1 | 2, key: string, secrets: string[]): Promise<{ status: string }> {
  const out = runDir(dir, snapshot, run);
  await rm(out, { recursive: true, force: true });
  await mkdir(`${out}/tmp`, { recursive: true });
  const args = ["replay"];
  if ("source" in snapshot) {
    args.push("--repo", snapshot.source, "--head", snapshot.head, "--base", snapshot.base);
  } else {
    args.push(snapshot.repo, String(snapshot.pr), "--head", snapshot.head, "--at", snapshot.at);
    if (snapshot.base.provenance === "exact" && snapshot.base.sha) args.push("--base", snapshot.base.sha);
  }
  args.push("--out", `${out}/out`);
  const env = {
    ...hostEnv(),
    TMPDIR: `${out}/tmp`,
    // trunkr's run folder goes in the cache; keep it here, so a killed replay's copy of the PR's history is removed with tmp.
    XDG_CACHE_HOME: `${out}/tmp`,
    // Pi's default install is found through the cache folder, so name it before the cache moves.
    TRUNKR_PI: piPath(process.env),
    TRUNKR_MODEL_KEY: key,
    TRUNKR_MODEL: manifest.settings.model,
    TRUNKR_MODEL_URL: manifest.settings.url,
    TRUNKR_EFFORT: manifest.settings.effort,
    TRUNKR_VERIFY_EFFORT: manifest.settings.verifyEffort,
  };
  const inputs = await runInputs(env);
  if ("source" in snapshot) requireFinalPrompts(snapshot.pin.prompts, inputs.prompts);
  const started = Date.now();
  const child = Bun.spawn([`${home}/bin/trunkr`, ...args], { cwd: out, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  await writeFile(`${out}/replay.txt`, `${stdout}${stderr}`);
  await rm(`${out}/tmp`, { recursive: true, force: true });
  const report = (await exists(`${out}/out/report.json`)) ? await json<{ status: string }>(`${out}/out/report.json`) : null;
  for (const file of ["replay.txt", "out/report.json", "out/summary.md"]) {
    const written = (await exists(`${out}/${file}`)) ? await text(`${out}/${file}`) : "";
    if (secrets.some((secret) => written.includes(secret))) {
      await rm(out, { recursive: true, force: true });
      throw new Error("a replay output held the model key or the GitHub token; it was deleted and the run stopped");
    }
  }
  // The report decides, as it does when the runs are scored; the exit code is kept beside it.
  const status = report?.status ?? "failed";
  const done = {
    status, exit: code, seconds: Math.round((Date.now() - started) / 1000), trunkr: await trunkrVersion(), inputs,
    manifestSha256: manifest.manifestSha256,
    ...("source" in snapshot ? { promptsRef: snapshot.pin.promptsRef, promptsCommit: snapshot.pin.promptsCommit } : {}),
  };
  await writeFile(`${out}/done.json`, `${JSON.stringify(done)}\n`);
  return { status };
}

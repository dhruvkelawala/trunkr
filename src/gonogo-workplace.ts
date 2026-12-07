import { lstat, mkdir, rm } from "node:fs/promises";
import type { GateSnapshot } from "./gonogo-corpus.ts";
import { git } from "./git.ts";

const storeOf = (dir: string, repo: string) => `${dir}/stores/${repo.replace("/", "__")}.git`;

export async function makeStores(dir: string, repos: string[]): Promise<void> {
  for (const repo of new Set(repos)) {
    const store = storeOf(dir, repo);
    if (await lstat(store).then(() => true, () => false)) continue;
    await mkdir(`${dir}/stores`, { recursive: true });
    await git(["init", "-q", "--bare", store], { cwd: dir });
    await git(["config", "uploadpack.allowAnySHA1InWant", "true"], { cwd: dir, env: { GIT_DIR: store } });
  }
}

/** A detached checkout with its own Git objects and no remote. */
export async function checkoutFor(dir: string, snapshot: Pick<GateSnapshot, "id" | "repo" | "head"> & { source?: string }, base: string | null): Promise<string> {
  const store = snapshot.source ?? storeOf(dir, snapshot.repo);
  const shas = [...new Set([snapshot.head, ...(base ? [base] : [])])];
  const auth = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
  if (!snapshot.source) {
    for (const sha of shas) {
      const have = await git(["cat-file", "-e", `${sha}^{commit}`], { cwd: dir, env: { GIT_DIR: store } }).then(() => true, () => false);
      if (!have) await git([...auth, "fetch", "-q", "--no-tags", "--no-auto-maintenance", "--no-write-fetch-head", `https://github.com/${snapshot.repo}.git`, sha], { cwd: dir, env: { GIT_DIR: store } });
    }
  }
  const checkout = `${dir}/checkouts/${snapshot.id}`;
  await rm(checkout, { recursive: true, force: true });
  await mkdir(checkout, { recursive: true });
  await git(["init", "-q", checkout], { cwd: dir });
  await git(["fetch", "-q", "--no-tags", "--no-auto-maintenance",
    "--upload-pack=git -c uploadpack.allowAnySHA1InWant=true upload-pack", store, ...shas], { cwd: checkout });
  await git(["-c", "advice.detachedHead=false", "checkout", "-q", "--detach", snapshot.head], { cwd: checkout });
  return checkout;
}

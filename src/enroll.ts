import { git } from "./git.ts";

/** Keep credentials inside gh. Never forward gh's output on failure (it can contain private data). */
async function gh(args: string[], operation: string, input?: object) {
  const child = Bun.spawn(["gh", ...args], {
    cwd: process.cwd(), env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" } as Record<string, string>,
    stdin: input ? new Blob([JSON.stringify(input)]) : "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [code, text] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw Error(`gh could not ${operation}. Check your login and repository permissions.`);
  return text;
}

export async function enroll(checkout: string, reset: boolean) {
  const origin = (await git(["config", "--get", "remote.origin.url"], { cwd: checkout, allowExit: [1] })).trim();
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(origin)?.[1];
  if (!repo || repo.includes("..") || repo.split("/").includes(".")) throw Error("enroll needs a github.com origin");
  const api = async (path: string, operation: string, input?: object) => {
    const args = ["api", `repos/${repo}${path}`];
    // This version returns the dispatched run ID, even with concurrent pushes.
    if (input) args.push("-H", "X-GitHub-Api-Version: 2026-03-10", "--input", "-");
    return JSON.parse(await gh(args, operation, input));
  };
  const { default_branch: branch } = await api("", "read the default branch");
  if (typeof branch !== "string" || !branch) throw Error("no default branch");
  const workflow = "/actions/workflows/trunkr-push.yml";
  await gh(["variable", "set", "TRUNKR_PUSH_ENROLLED", "--body", "true", "--repo", repo], "set TRUNKR_PUSH_ENROLLED");
  const { workflow_run_id: id } = await api(workflow + "/dispatches", "dispatch trunkr-push.yml after setting TRUNKR_PUSH_ENROLLED", {
    ref: branch, inputs: { enroll: true, ...(reset ? { reset: true } : {}) },
  });
  if (!Number.isSafeInteger(id) || id < 1) throw Error("GitHub returned no enrolment run ID");
  process.stdout.write(`Waiting for https://github.com/${repo}/actions/runs/${id}\n`);
  for (;;) {
    const run = await api(`/actions/runs/${id}`, "read the enrolment run");
    if (run.status !== "completed") {
      await Bun.sleep(3_000);
      continue;
    }
    if (run.conclusion === "cancelled") {
      const pushes = await api(`${workflow}/runs?branch=${encodeURIComponent(branch)}&event=push&per_page=1`, "check for a newer push");
      if (pushes.workflow_runs[0]?.run_number > run.run_number) {
        throw Error("Enrolment was cancelled. A newer push may have replaced it in the queue. Run trunkr enroll again.");
      }
    }
    if (run.conclusion !== "success") throw Error(`Enrolment run ended with ${run.conclusion}.`);
    // Advisory workflows can finish green even when setup or publication failed.
    process.stdout.write("Run complete. Check the run summary for the baseline or any warning.\n");
    return;
  }
}

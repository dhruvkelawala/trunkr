import { retryGitHub } from "./forge.ts";
import { reviewLayout } from "./pr-output.ts";
import { isGitHubSha } from "./pull-request.ts";
import { redact } from "./redact.ts";
import { readEvidence } from "./verdict-evidence.ts";
import { verdictForge, type Job } from "./verdict-forge.ts";
import { alreadyPosted, renderVerdict } from "./verdict-output.ts";
import { verdictPatch } from "./verdict-patch.ts";

type Run = {
  id: number;
  run_attempt: number;
  head_sha: string;
  event: string;
  head_repository: { full_name: string } | null;
  path: string;
  conclusion: string;
  pull_requests?: { number: number; base?: { ref: string } }[];
};
type Event = { action: string; repository: { full_name: string }; workflow_run?: Run };

// A check applies to every PR at this commit, even when the event names just one.
async function matchPull(run: Run, forge: ReturnType<typeof verdictForge>, pin?: string) {
  const numbers = await forge.associated(run.head_sha);
  const number = numbers[0];
  if (numbers.length !== 1 || number === undefined) return null;
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("invalid PR number");
  const listed = run.pull_requests;
  if (listed?.length && (listed.length !== 1 || listed[0]?.number !== number)) return null;
  const branch = await forge.defaultBranch();
  const listedBase = listed?.[0]?.base;
  if ((pin && pin !== branch) || (listedBase && listedBase.ref !== branch)) return null;
  const pull = await forge.live(number);
  if (pull?.headRefOid !== run.head_sha || pull.baseRefName !== branch) return null;
  return { number, branch };
}

class BaseHistoryError extends Error {}

// A re-run uses the original merge workflow even if the completion payload lists a new base.
async function baseChanged(forge: ReturnType<typeof verdictForge>, number: number, createdAt: number) {
  try {
    const changes = await forge.baseChanges(number);
    return changes.some(({ at }) => {
      const time = Date.parse(at);
      if (!Number.isFinite(time)) throw new Error("invalid base change time");
      return time >= createdAt;
    });
  } catch {
    throw new BaseHistoryError("could not verify PR base change history");
  }
}

function judge(jobs: Job[]) {
  const steps = jobs.flatMap(job => (job.steps ?? []).filter(step => step.name === "Run verify command")
    .map(step => ({ step: step.conclusion, job: job.conclusion })));
  const result = steps[0];
  if (!result) return { failure: "step missing" };
  if (steps.length !== 1) return { failure: "several steps" };
  const passed = result.step === "success";
  const failure = !passed ? "step failed" : result.job !== "success" ? "job failed" : null;
  return { failure, passed };
}

export async function runVerdict(checkout: string, env: Record<string, string | undefined>) {
  const { GITHUB_EVENT_PATH, GITHUB_EVENT_NAME, GITHUB_REPOSITORY: repo } = env;
  if (GITHUB_EVENT_NAME !== "workflow_run") return "Skipped: expected workflow_run";
  if (!GITHUB_EVENT_PATH || !repo) throw new Error("missing Actions context");
  const event = await Bun.file(GITHUB_EVENT_PATH).json() as Event;
  const run = event.workflow_run;
  if (event.action !== "completed" || run?.event !== "pull_request") return "Skipped: expected a completed pull_request run";
  if (event.repository.full_name !== repo || run.head_repository?.full_name !== repo) return "Skipped: different repository";
  if (run.path !== (env.TRUNKR_VERIFY_WORKFLOW_PATH || ".github/workflows/trunkr-verify.yml")) return "Skipped: unexpected workflow path";
  if (run.conclusion !== "success" && run.conclusion !== "failure") return "Skipped: ineligible conclusion";
  const { GITHUB_TOKEN: token = "", TRUNKR_APP_TOKEN: appToken, TRUNKR_APP_SLUG: appSlug = "trunkr-review",
    GITHUB_API_URL: apiUrl = "https://api.github.com", GITHUB_SERVER_URL: gitUrl = "https://github.com" } = env;
  const head = run.head_sha;
  if (!isGitHubSha(head) || !appToken) throw new Error("missing check target or credentials");
  const signal = AbortSignal.timeout(120_000);
  const forge = verdictForge({ repo, apiUrl, gitUrl, appSlug, token, appToken, checkName: env.TRUNKR_CHECK_NAME || "trunkr verify" }, signal);
  if (!token || !appSlug || appSlug === "github-actions") throw new Error("missing verification credentials or App identity");
  if (![run.id, run.run_attempt].every(id => Number.isSafeInteger(id) && id > 0)) throw new Error("invalid workflow run");
  const match = await matchPull(run, forge, env.TRUNKR_VERIFY_BASE_BRANCH);
  if (!match) return "Skipped: no unique open PR at this head targeting the default branch";

  const { number, branch } = match;
  const createdAt = await forge.runCreatedAt(run.id);
  const retargeted = "Skipped: PR base changed at or after workflow run creation";
  if (await baseChanged(forge, number, createdAt)) return retargeted;

  let checkId: number | undefined;
  try {
    const patterns = (env.TRUNKR_SETUP_PATHS || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const jobs = await forge.jobs(run.id, run.run_attempt);
    const evidence = await readEvidence(await forge.artifacts(run.id), run.id, head, forge.download);
    const pr = forge.pr(number);
    const comments = await retryGitHub(() => pr.summaries(signal), signal);
    const bot = await retryGitHub(() => pr.identity(signal), signal);

    // The PR's base.sha can lag the branch. Recompute all base-dependent facts together.
    let base = await forge.tip(branch);
    let patch;
    for (let retries = 0; ; retries++) {
      patch = await verdictPatch(checkout, forge.remote, base, head, patterns, signal);
      const current = await matchPull(run, forge, branch);
      if (current?.number !== number) return "Skipped: PR or default branch changed";
      const tip = await forge.tip(branch);
      if (tip === base) break;
      if (retries === 3) return "Skipped: base kept moving during verification";
      base = tip;
    }
    const { mergeBase, patchId, setup } = patch;
    const reasons: string[] = [];
    if (setup.length) reasons.push("setup differs from base");
    const { failure, passed } = judge(jobs);
    if (failure) reasons.push(failure);
    if (!evidence) reasons.push("evidence missing/invalid");
    const note = evidence && (evidence.data.head !== head ||
      (passed !== undefined && (evidence.data.exitCode === 0) !== passed))
      ? "The reported head or exit code disagrees with GitHub. GitHub’s records determine the result." : "";
    const verdict = reasons.length ? "FAIL" : "PASS";
    const record = {
      verdict, head, base, mergeBase, patchId, by: "trunkr-review",
      ...(evidence && { evidence: evidence.reference }), runId: run.id, reasons,
    } as const;
    const url = `${gitUrl}/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}`;
    const { body, summary } = renderVerdict(record, url, setup, evidence?.data, note);
    const duplicate = alreadyPosted(comments, bot, record);
    // A delayed tip read can outlive a retarget. Check history and the live PR last.
    if (await baseChanged(forge, number, createdAt)) return retargeted;
    const current = await matchPull(run, forge, branch);
    if (current?.number !== number) return "Skipped: PR or default branch changed";
    // Write the check first so its failure cannot leave a verdict comment.
    // If commenting fails, turn that same check red.
    checkId = await forge.check(head, verdict === "PASS", verdict, summary);
    if (!duplicate) await pr.writeSummary(null, body, signal);
    return verdict;
  } catch (error) {
    if (error instanceof BaseHistoryError) throw error;
    const reason = redact(error instanceof Error ? error.message : String(error), [token, appToken]);
    await forge.check(head, false, "could not verify", "could not verify: " + reviewLayout.prose(reason), checkId);
    throw new Error("could not verify");
  }
}

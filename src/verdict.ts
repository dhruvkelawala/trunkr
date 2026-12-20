import { retryGitHub } from "./forge.ts";
import { policyFile } from "./policy.ts";
import { reviewLayout } from "./pr-output.ts";
import { isGitHubSha } from "./pull-request.ts";
import { redact } from "./redact.ts";
import { readEvidence } from "./verdict-evidence.ts";
import { verdictForge, type Job, type WorkflowRun } from "./verdict-forge.ts";
import { alreadyPosted, renderVerdict } from "./verdict-output.ts";
import { verdictPatch, verdictSetup } from "./verdict-patch.ts";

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

const reusable = "dhruvkelawala/trunkr/.github/workflows/verify-run.yml";
type CallerJob = { uses?: unknown; with?: { "runs-on"?: unknown } };

function trustedCaller(caller: string, run: WorkflowRun, attempt: number) {
  const refs = run.referenced_workflows;
  if (run.run_attempt !== attempt || !Array.isArray(refs) || refs.length !== 1) return null;
  const ref = refs[0];
  if (!ref || !isGitHubSha(ref.sha)) return null;
  const workflow = Bun.YAML.parse(caller) as { jobs?: Record<string, CallerJob> } | null;
  const jobs = Object.values(workflow?.jobs ?? {});
  const job = jobs[0];
  const uses = job?.uses;
  if (jobs.length !== 1 || !job || typeof uses !== "string" || !uses.startsWith(reusable + "@") || ref.path !== uses) return null;
  const pin = uses.slice(reusable.length + 1);
  // GitHub resolves immutable release tags for us. The consumer's token need not read trunkr.
  const matches = isGitHubSha(pin) ? ref.sha === pin
    : /^v[0-9]+\.[0-9]+\.[0-9]+$/.test(pin) && ref.ref === "refs/tags/" + pin;
  return matches ? job : null;
}

const runnerExpression = /^\$\{\{\s*vars\.TRUNKR_RUNS_ON\s*\|\|\s*'ubuntu-latest'\s*\}\}$/;

function matchesRunner(caller: CallerJob, labels: string[], runsOnVar: string | undefined) {
  const inputs = caller.with === undefined ? {} : caller.with;
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return false;
  const { "runs-on": runner = "ubuntu-latest" } = inputs;
  if (typeof runner !== "string") return false;
  const expected = runnerExpression.test(runner) ? runsOnVar || "ubuntu-latest" : runner;
  return !!expected.trim() && !expected.includes("${{") &&
    Array.isArray(labels) && labels.length === 1 && labels[0] === expected;
}

function judge(job: Job | null): { failure: string | null; recorded?: string; passed?: boolean } {
  if (!job) return { failure: "expected one verification job" };
  const steps = (job.steps ?? []).flatMap(step => {
    const recorded = /^Run verify command \(base ([0-9a-f]{40})\)$/.exec(step.name)?.[1];
    return recorded ? [{ recorded, passed: step.conclusion === "success" }] : [];
  });
  const result = steps[0];
  if (!result) return { failure: "step missing" };
  if (steps.length !== 1) return { failure: "several steps" };
  const failure = !result.passed ? "step failed" : job.conclusion !== "success" ? "job failed" : null;
  return { failure, ...result };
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
  let checkId: number | undefined;
  try {
    const details = await forge.runAttempt(run.id, run.run_attempt);
    const job = await forge.verificationJob(run.id, run.run_attempt);
    const { failure, passed, recorded } = judge(job);
    const evidence = await readEvidence(await forge.artifacts(run.id), run.id, head, forge.download);
    const pr = forge.pr(number);
    const comments = await retryGitHub(() => pr.summaries(signal), signal);
    const bot = await retryGitHub(() => pr.identity(signal), signal);

    // The PR's base.sha can lag the branch. Recompute all base-dependent facts together.
    let base = await forge.tip(branch);
    let patch, setup, changedOnBase, trusted;
    for (let retries = 0; ; retries++) {
      patch = await verdictPatch(checkout, forge.remote, base, head, signal);
      const caller = await policyFile(base, run.path, { cwd: checkout, signal });
      trusted = trustedCaller(caller, details, run.run_attempt);
      ({ setup, changedOnBase } = await verdictSetup(checkout, forge.remote, base, head, trusted ? recorded : undefined, signal));
      const current = await matchPull(run, forge, branch);
      if (current?.number !== number) return "Skipped: PR or default branch changed";
      const tip = await forge.tip(branch);
      if (tip === base) break;
      if (retries === 3) return "Skipped: base kept moving during verification";
      base = tip;
    }
    const { mergeBase, patchId } = patch;
    const reasons: string[] = [];
    if (setup.length) reasons.push("setup differs from base");
    if (!trusted) reasons.push("untrusted verification workflow");
    else if (job && !matchesRunner(trusted, job.labels, env.TRUNKR_RUNS_ON_VAR)) reasons.push("runner differs from the default branch's caller");
    if (changedOnBase) reasons.push("verify config changed on base; re-run");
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
    // A delayed tip read can outlive a retarget. Check the live PR last.
    const current = await matchPull(run, forge, branch);
    if (current?.number !== number) return "Skipped: PR or default branch changed";
    // Write the check first so its failure cannot leave a verdict comment.
    // If commenting fails, turn that same check red.
    checkId = await forge.check(head, verdict === "PASS", verdict, summary);
    if (!duplicate) await pr.writeSummary(null, body, signal);
    return verdict;
  } catch (error) {
    const reason = redact(error instanceof Error ? error.message : String(error), [token, appToken]);
    await forge.check(head, false, "could not verify", "could not verify: " + reviewLayout.prose(reason), checkId);
    throw new Error("could not verify");
  }
}

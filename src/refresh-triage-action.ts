import { appendFile } from "node:fs/promises";
import { appendStepSummary } from "./actions.ts";
import { githubPrForge } from "./pr-forge.ts";
import { eligibleComment, refreshTriage, type CommentEvent } from "./refresh-triage.ts";

async function run() {
  const {
    GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token, GITHUB_OUTPUT,
    GITHUB_API_URL: apiUrl, TRUNKR_APP_SLUG: appSlug = "", TRUNKR_MODE: mode,
  } = process.env;
  if (GITHUB_EVENT_NAME !== "issue_comment" || !GITHUB_EVENT_PATH || !repo || !token || !GITHUB_OUTPUT) {
    throw new Error("missing Actions context");
  }
  const event = await Bun.file(GITHUB_EVENT_PATH).json() as CommentEvent;
  const number = event.issue?.number;
  if (!number || !event.issue?.pull_request) return;
  const target = { repo, number };
  const forge = githubPrForge({ target, token, ...(apiUrl && { apiUrl }), ...(appSlug && { appSlug }) });
  const signal = AbortSignal.timeout(90_000);
  const eligible = await eligibleComment(event, repo, appSlug, forge, signal);
  if (mode === "check") await appendFile(GITHUB_OUTPUT, `eligible=${eligible}\n`);
  else if (mode === "refresh" && eligible) {
    const warning = await refreshTriage(target, forge, signal);
    if (warning) {
      process.stdout.write(`::warning::${warning}\n`);
      if (process.env.GITHUB_STEP_SUMMARY) await appendStepSummary(process.env, warning);
    }
  }
}

await run().catch(() => {
  process.stderr.write("::warning::trunkr could not refresh PR triage.\n");
  process.exit(1);
});

import { appendFile } from "node:fs/promises";

/** Actions setup consumes the original review window. Preserve the publishing reserve and a fixed push chunk size. */
export function reviewWindow(value: string | undefined, jobStartedAt: string | undefined, now = Date.now()) {
  const minutes = value === undefined ? 60 : Number(value);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new Error("timeout-minutes must be a whole number from 1 to 60");
  const started = Number(jobStartedAt);
  const start = Number.isSafeInteger(started) && started > 0 ? Math.min(now, started * 1_000) : now;
  const windowMs = (minutes - Math.min(5, minutes / 2)) * 60_000;
  return { deadline: start + windowMs, budgetMs: windowMs / 2 };
}

export async function appendStepSummary(env: Record<string, string | undefined>, text: string): Promise<void> {
  if (!env.GITHUB_STEP_SUMMARY) throw new Error("GITHUB_STEP_SUMMARY is unavailable");
  await appendFile(env.GITHUB_STEP_SUMMARY, text.endsWith("\n") ? text : `${text}\n`);
}

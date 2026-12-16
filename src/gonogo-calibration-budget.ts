import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, writeFile } from "node:fs/promises";
import { CalibrationError } from "./gonogo-calibration-data.ts";

const limit = 20;
const paused = "initial calibration paused at 20 Fable dispatches; ask Dhruv before continuing";
const unavailable = "cannot reserve a Fable dispatch; calibration paused";

async function syncDirectory(path: string) {
  const dir = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

// Preflight before fetching a checkout. A missing or failed judgement at
// the limit must stay pending, never become a scored snapshot exclusion.
export async function checkFableBudget() {
  const home = await realpath(process.env.HOME!);
  const dir = `${home}/.trunkr-calibration-31`;
  await mkdir(dir, { recursive: true });
  if (!(await lstat(dir)).isDirectory()) throw new CalibrationError(unavailable);
  const slots = await readdir(dir, { withFileTypes: true });
  slots.sort((a, b) => Number(a.name) - Number(b.name));
  if (slots.some((file, i) => !file.isFile() || file.name !== String(i + 1))) throw new CalibrationError(unavailable);
  if (slots.length >= limit) throw new CalibrationError(paused);
  return { home, dir, next: slots.length + 1 };
}

// One permanent, exclusive file per attempt across all checkouts, runs and
// processes. Commit the reservation before dispatch. Even a crash spends it.
export async function reserveFable() {
  try {
    await claimSlot();
  } catch (error) {
    // I/O failures must bypass the ordinary per-snapshot error handling.
    if (error instanceof CalibrationError) throw error;
    throw new CalibrationError(unavailable);
  }
}

async function claimSlot() {
  const { home, dir, next } = await checkFableBudget();
  await syncDirectory(home);
  for (let slot = next; slot <= limit; slot++) {
    try {
      await writeFile(`${dir}/${slot}`, "", { flag: "wx" });
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") continue;
      throw new CalibrationError(unavailable);
    }
    await syncDirectory(dir);
    return;
  }
  throw new CalibrationError(paused);
}

import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { parseState } from "../src/findings.ts";
import type { Outcome } from "../src/format.ts";
import { finding, makeRepo, run, savedReview, subprocessTimeout, tempDir, trunkrHome, verdicts } from "./support.ts";

test("uses both note answers to suppress matching notes at the next head", async () => {
  const repo = await makeRepo();
  await repo.write("src/app.ts", "export const a = 2;\n");
  await repo.git("commit", "-qam", "first change");
  const ignored = {
    ...finding({ tier: "note", title: "Counter wraps on an unusual input", start_line: 5, end_line: 5 }),
    answer: "ignored: This came from the review payload",
  };
  const filed = finding({ tier: "note", title: "The total can be stale", start_line: 40, end_line: 40 });
  const out = await tempDir();
  const next = await tempDir();
  const cli = (...args: string[]) => run([`${trunkrHome}/bin/trunkr`, ...args], { cwd: repo.dir, allowFailure: true });
  const review = await cli("review", "--saved-report", await savedReview([ignored, filed]), "--out", out);
  const earlier = (await Bun.file(`${out}/report.json`).json()) as Outcome;
  const [ignoredNote, filedNote] = earlier.findings;
  const [ignoredKey, filedKey] = [ignoredNote!.key, filedNote!.key];
  const issue = "https://github.com/example/counter/issues/8";
  const answers = await Promise.all([
    cli("answer", out, ignoredKey, "ignored", "Inputs come from a bounded counter"),
    cli("answer", out, filedKey, "filed", issue),
  ]);
  expect(answers.map(({ code }) => code)).toEqual([0, 0]);
  expect(review.stdout).toContain("0 to act on.");
  expect(earlier.fix_count).toBe(0);

  await repo.write("src/app.ts", "export const a = 3;\n");
  await repo.git("commit", "-qam", "second change");
  const failedDir = await tempDir();
  await cli("review", "--previous", out, "--out", failedDir);
  const failed = (await Bun.file(`${failedDir}/report.json`).json()) as Outcome;
  expect(failed.status).toBe("failed");
  expect(failed.fix_count).toBe(null);
  expect(failed.state?.findings.map(({ answer }) => answer)).toEqual([
    "ignored: Inputs come from a bounded counter", `filed ${issue}`,
  ]);
  const moved = { ...ignored, start_line: 80, end_line: 80 };
  const reworded = { ...filed, title: "The display can show an old total", start_line: 42, end_line: 42 };
  const again = await savedReview([moved, reworded]);
  const unsettled = await cli("review", "--previous", failedDir, "--saved-report", again, "--out", next);
  // Nothing says the reworded note is the filed one, so its answer stays with the old note.
  expect(unsettled.stdout).toContain("1 open note");
  await writeFile(`${again}/same.json`, verdicts([{}]));
  const reviewAgain = await cli("review", "--previous", failedDir, "--saved-report", again, "--out", next);
  expect(reviewAgain.stderr).toBe("");
  expect(reviewAgain.stdout).toContain("0 to act on.");
  expect(reviewAgain.stdout).not.toContain("NOTE HIGH");
  const later = (await Bun.file(`${next}/report.json`).json()) as Outcome;
  expect(later.head).not.toBe(earlier.head);
  expect(later.findings).toEqual([]);
  expect(later.fix_count).toBe(0);
  const state = parseState(await Bun.file(`${next}/summary.md`).text());
  expect(state?.findings.map(({ key, answer }) => [key, answer])).toEqual([
    [ignoredKey, "ignored: Inputs come from a bounded counter"],
    [filedKey, `filed ${issue}`],
  ]);

  const independent = await cli("review", "--saved-report", await savedReview([moved]), "--out", out);
  expect(independent.stdout).toContain("1 open note");
  const newAnswer = await cli("answer", out, ignoredKey, "ignored", "The newer implementation clamps the count");
  expect(newAnswer.code).toBe(0);
}, subprocessTimeout);

import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isNoteAnswer, parseState, type FindingsState, type NoteAnswer } from "./findings.ts";

const answersDir = (reportDir: string, head: string) => `${reportDir}/note-answers/${head}`;

async function readAnswer(path: string): Promise<NoteAnswer | undefined> {
  let answer: string;
  try {
    answer = await Bun.file(path).text();
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
  if (!isNoteAnswer(answer)) throw new Error(`invalid note answer in ${path}`);
  return answer;
}

async function readSummary(dir: string): Promise<FindingsState> {
  const state = parseState(await Bun.file(`${dir}/summary.md`).text());
  if (!state) throw new Error(`no valid findings state in ${dir}/summary.md`);
  return state;
}

export async function readPreviousReview(dir: string): Promise<FindingsState> {
  const state = await readSummary(dir);
  const findings = await Promise.all(state.findings.map(async (finding) => {
    if (finding.tier !== "note" || finding.status !== "open" || finding.answer !== undefined) return finding;
    const answer = await readAnswer(`${answersDir(dir, state.head)}/${finding.key}.txt`);
    return answer === undefined ? finding : { ...finding, answer };
  }));
  return { ...state, findings };
}

export async function recordNoteAnswer(dir: string, key: string, answer: string): Promise<void> {
  if (!isNoteAnswer(answer)) throw new Error("use filed with an HTTPS issue URL or ignored with a one-line reason");
  const state = await readSummary(dir);
  const note = state.findings.find((finding) => finding.key === key && finding.tier === "note" && finding.status === "open");
  if (!note) throw new Error("no open note with that key in this report");
  const answers = answersDir(dir, state.head);
  const target = `${answers}/${note.key}.txt`;
  const recorded = note.answer ?? await readAnswer(target);
  if (recorded === answer) return;
  if (recorded !== undefined) throw new Error("that note already has an answer");

  await mkdir(answers, { recursive: true });
  const pending = await mkdtemp(`${answers}/.pending-`);
  try {
    await writeFile(`${pending}/answer`, answer, { mode: 0o600 });
    try {
      await link(`${pending}/answer`, target);
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      if (await readAnswer(target) !== answer) throw new Error("that note already has an answer");
    }
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

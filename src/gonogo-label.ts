// Model labellers for the go/no-go packet, in place of Dhruv's blind labels (his decision of
// 2026-12-03). Two labellers from model families other than the tools being compared answer the
// page's three questions from the page data alone, so they see what Dhruv would have seen: the
// findings under opaque ids in the packet's shuffled order, never the tool behind one. Their answers
// are combined so that a "same defect" needs both, and a label they split on is unsure.
import { pageState, type PageAnswers, type PageData, type PageItem } from "./gonogo-packet.ts";
import type { Label } from "./gonogo-score.ts";

/**
 * One labelling model. `ask` sends a prompt and returns the reply text; `fresh` is set on a retry,
 * when a remembered reply didn't read. `keep` is told each reply that read, so only those are
 * remembered.
 */
export type Labeller = { ask(prompt: string, fresh: boolean): Promise<string>; keep?(prompt: string, reply: string): Promise<void> };
/** The numbered code around an item's lines at its head, or null when it isn't available. */
export type CodeFor = (item: PageItem) => Promise<string | null>;

type Agreement = { agreed: number; asked: number };
export type LabelResult = {
  /** Each labeller's own answers. Labels and earlier answers are on the groups the combined pairs make. */
  each: [PageAnswers, PageAnswers];
  answers: PageAnswers;
  agreement: { pairs: Agreement; labels: Agreement; earlier: Agreement };
};

const tries = 3;

/**
 * The JSON object a model replied with, inside a code fence or not. A backslash JSON doesn't allow
 * (models write `\d` in a reason) is read as a literal backslash.
 */
function readReply(reply: string): { answer?: unknown } {
  const body = reply.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(body) as { answer?: unknown };
  } catch {
    return JSON.parse(body.replace(/\\(?!["\\/bfnrtu])/g, "\\\\")) as { answer?: unknown };
  }
}

/** The `answer` field of the JSON object a model returned, checked against what was allowed. */
export function parseAnswer<T extends string>(reply: string, allowed: readonly T[]): T {
  const parsed = readReply(reply);
  if (typeof parsed?.answer !== "string" || !allowed.includes(parsed.answer as T)) throw new Error(`the answer ${JSON.stringify(parsed?.answer)} isn't one of ${allowed.join(", ")}`);
  return parsed.answer as T;
}

function parseChoice(reply: string, options: string[]): string[] {
  const parsed = readReply(reply);
  if (!Array.isArray(parsed?.answer) || parsed.answer.some((id) => typeof id !== "string" || !options.includes(id))) {
    throw new Error(`the answer ${JSON.stringify(parsed?.answer)} isn't a list of the options shown`);
  }
  return [...new Set(parsed.answer as string[])];
}

/** Asks until the reply reads, up to three times. */
async function askFor<T>(labeller: Labeller, prompt: string, read: (reply: string) => T): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const reply = await labeller.ask(prompt, attempt > 0);
    let answer: T;
    try {
      answer = read(reply);
    } catch (error) {
      last = error;
      continue;
    }
    await labeller.keep?.(prompt, reply);
    return answer;
  }
  throw new Error(`no readable answer after ${tries} tries: ${last instanceof Error ? last.message : String(last)}`);
}

/** Where a page item's link points: repo, head, path and lines. */
export function locate(url: string): { repo: string; head: string; path: string; start: number | null; end: number | null } {
  const parsed = new URL(url);
  const match = /^\/([^/]+)\/([^/]+)\/blob\/([0-9a-f]{40})\/(.+)$/.exec(parsed.pathname);
  if (!match) throw new Error(`not a blob link: ${url}`);
  const lines = /^#L(\d+)(?:-L(\d+))?$/.exec(parsed.hash);
  const start = lines ? Number(lines[1]) : null;
  return {
    repo: `${match[1]}/${match[2]}`,
    head: match[3] as string,
    path: decodeURIComponent(match[4] as string),
    start,
    end: lines ? Number(lines[2] ?? lines[1]) : null,
  };
}

/**
 * Lines `start`..`end` of `source` with `around` lines either side, numbered, with the finding's lines
 * marked when `mark` is set. Null when `start` is past the end of the file.
 */
export function excerpt(source: string, start: number, end: number, around: number, mark = true): string | null {
  const lines = source.split("\n");
  if (start > lines.length) return null;
  const from = Math.max(1, start - around);
  const to = Math.min(lines.length, end + around);
  const width = String(to).length;
  const out: string[] = [];
  for (let number = from; number <= to; number += 1) out.push(`${mark && number >= start && number <= end ? ">" : " "} ${String(number).padStart(width)} | ${lines[number - 1]}`);
  return out.join("\n");
}

async function show(item: PageItem, codeFor: CodeFor): Promise<string> {
  const code = await codeFor(item);
  return [`[${item.id}] ${item.where}`, `Title: ${item.title}`, item.text, code === null ? "(The code at this point isn't available.)" : `The code at the PR's head:\n${code}`].join("\n");
}

const intro =
  "You are labelling findings from automated code reviews of a pull request, for a blind comparison of review tools. You can't see which tool wrote a finding; judge each one only on what it says and on the code.";
const reply = (shape: string) => `Reply with only a JSON object: {"answer": ${shape}, "reason": "<one or two sentences>"}.`;

const pairPrompt = async (left: PageItem, right: PageItem, codeFor: CodeFor) =>
  [
    intro,
    "Same defect? Answer yes when both findings describe the same defect, even in different words or on lines a little apart; otherwise no.",
    await show(left, codeFor),
    await show(right, codeFor),
    reply('"yes" or "no"'),
  ].join("\n\n");

const labelPrompt = async (group: PageItem[], codeFor: CodeFor) =>
  [
    intro,
    "Real or not? Is this a real problem in the code at that point? real: a defect worth fixing. not-real: wrong, or not worth acting on. unsure: you can't tell." +
      (group.length > 1 ? " These findings are one defect reported more than once; give one answer for them all." : ""),
    ...(await Promise.all(group.map((item) => show(item, codeFor)))),
    reply('"real", "not-real" or "unsure"'),
  ].join("\n\n");

const earlierPrompt = async (group: PageItem[], options: PageItem[], codeFor: CodeFor) =>
  [
    intro,
    "Same defect as any of these earlier findings? The first part shows a finding; the second shows findings reported earlier on the same pull request. List every earlier one that is the same defect (its lines may have moved), or an empty list for none.",
    "The finding being checked:",
    ...(await Promise.all(group.map((item) => show(item, codeFor)))),
    "Earlier findings:",
    ...(await Promise.all(options.map((item) => show(item, codeFor)))),
    `Answer only with ids from: ${options.map(({ id }) => id).join(", ")}. ${group.map(({ id }) => id).join(" and ")} ${group.length > 1 ? "are" : "is"} the finding being checked, not an option.`,
    reply(`a list of the earlier finding ids that are the same defect, such as ["${options[0]?.id ?? "F1"}"], or []`),
  ].join("\n\n");

/** Runs `work` over `values`, `jobs` at a time, keeping their order. */
async function each<T, R>(values: T[], jobs: number, work: (value: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(values.length);
  let next = 0;
  const worker = async () => {
    while (next < values.length) {
      const index = next++;
      out[index] = await work(values[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, values.length) }, worker));
  return out;
}

const groupName = (group: string[]) => [...group].sort()[0] as string;

/** Two labellers' answers as one: "yes" and earlier matches need both; a split label is unsure. */
export function combine(a: PageAnswers, b: PageAnswers): { answers: PageAnswers; agreement: LabelResult["agreement"] } {
  const same = (x: Record<string, unknown>, y: Record<string, unknown>) => Object.keys(x).sort().join() === Object.keys(y).sort().join();
  if (a.packetId !== b.packetId || !same(a.pairs, b.pairs) || !same(a.labels, b.labels) || !same(a.earlier, b.earlier)) throw new Error("the two labellers didn't answer the same questions");
  const answers: PageAnswers = { packetId: a.packetId, pairs: {}, labels: {}, earlier: {} };
  const agreement = { pairs: { agreed: 0, asked: 0 }, labels: { agreed: 0, asked: 0 }, earlier: { agreed: 0, asked: 0 } };
  for (const [id, answer] of Object.entries(a.pairs)) {
    const other = b.pairs[id];
    answers.pairs[id] = answer === "yes" && other === "yes" ? "yes" : "no";
    agreement.pairs.asked += 1;
    if (answer === other) agreement.pairs.agreed += 1;
  }
  for (const [name, label] of Object.entries(a.labels)) {
    const other = b.labels[name] as Label;
    answers.labels[name] = label === other ? label : "unsure";
    agreement.labels.asked += 1;
    if (label === other) agreement.labels.agreed += 1;
  }
  for (const [name, picked] of Object.entries(a.earlier)) {
    const other = b.earlier[name] ?? [];
    answers.earlier[name] = picked.filter((id) => other.includes(id));
    agreement.earlier.asked += 1;
    if (picked.length === other.length && picked.every((id) => other.includes(id))) agreement.earlier.agreed += 1;
  }
  return { answers, agreement };
}

/**
 * Both labellers answer the page in its order of steps. The pairs are combined first, so both label
 * the same groups and answer the same earlier-finding questions, as Dhruv would have on the page.
 */
export async function labelTwice(page: PageData, labellers: [Labeller, Labeller], codeFor: CodeFor, jobs = 4): Promise<LabelResult> {
  const items = new Map(page.items.map((item) => [item.id, item]));
  const get = (id: string) => items.get(id) as PageItem;
  const blank = (): PageAnswers => ({ packetId: page.packetId, pairs: {}, labels: {}, earlier: {} });
  const own: [PageAnswers, PageAnswers] = [blank(), blank()];

  const pairs = await Promise.all(
    labellers.map((labeller) => each(page.pairs, jobs, async (pair) => askFor(labeller, await pairPrompt(get(pair.left), get(pair.right), codeFor), (text) => parseAnswer(text, ["yes", "no"] as const)))),
  );
  pairs.forEach((answers, index) => page.pairs.forEach((pair, at) => ((own[index] as PageAnswers).pairs[pair.id] = answers[at] as "yes" | "no")));
  const merged = combine({ ...blank(), pairs: own[0].pairs }, { ...blank(), pairs: own[1].pairs }).answers.pairs;

  const state = pageState(page, { ...blank(), pairs: merged });
  const labels = await Promise.all(
    labellers.map((labeller) =>
      each(state.labelGroups, jobs, async (group) => askFor(labeller, await labelPrompt(group.map(get), codeFor), (text) => parseAnswer(text, ["real", "not-real", "unsure"] as const))),
    ),
  );
  const earlier = await Promise.all(
    labellers.map((labeller) =>
      each(state.earlierQuestions, jobs, async (question) => askFor(labeller, await earlierPrompt(question.group.map(get), question.options.map(get), codeFor), (text) => parseChoice(text, question.options))),
    ),
  );
  for (const index of [0, 1] as const) {
    state.labelGroups.forEach((group, at) => (own[index].labels[groupName(group)] = labels[index]?.[at] as Label));
    state.earlierQuestions.forEach((question, at) => (own[index].earlier[question.name] = earlier[index]?.[at] as string[]));
  }
  const { answers, agreement } = combine(own[0], own[1]);
  return { each: own, answers: { ...answers, pairs: merged }, agreement };
}

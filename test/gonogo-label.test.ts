import { describe, expect, test } from "bun:test";
import { combine, excerpt, labelTwice, locate, parseAnswer, type Labeller } from "../src/gonogo-label.ts";
import type { PageAnswers, PageData, PageItem } from "../src/gonogo-packet.ts";

const item = (id: string, label = true): PageItem => ({
  id,
  title: `title ${id}`,
  text: `text ${id}`,
  where: `owner/app #1 a.ts:10`,
  url: `https://github.com/owner/app/blob/${"a".repeat(40)}/src/a b.ts#L10-L12`,
  label,
});

// F1 and F2 are a shared candidate (merge), F1 and F3 a match candidate; F4 has earlier options F3 and F5.
const page: PageData = {
  packetId: "p",
  items: [item("F1"), item("F2"), item("F3"), item("F4"), item("F5", false)],
  pairs: [
    { id: "Q1", left: "F1", right: "F2", merge: true },
    { id: "Q2", left: "F1", right: "F3", merge: false },
  ],
  earlier: [{ item: "F4", options: ["F3", "F5"] }],
};

const answers = (pairs: PageAnswers["pairs"], labels: PageAnswers["labels"] = {}, earlier: PageAnswers["earlier"] = {}): PageAnswers => ({ packetId: "p", pairs, labels, earlier });

describe("combine", () => {
  test("a same-defect answer needs both labellers, a label they split on is unsure, and agreement is counted per step", () => {
    const a = answers({ Q1: "yes", Q2: "yes" }, { F1: "real", F3: "real", F4: "not-real" }, { F4: ["F3", "F5"] });
    const b = answers({ Q1: "yes", Q2: "no" }, { F1: "real", F3: "not-real", F4: "not-real" }, { F4: ["F3"] });
    const { answers: both, agreement } = combine(a, b);
    expect(both.pairs).toEqual({ Q1: "yes", Q2: "no" });
    expect(both.labels).toEqual({ F1: "real", F3: "unsure", F4: "not-real" });
    expect(both.earlier).toEqual({ F4: ["F3"] });
    expect(agreement).toEqual({ pairs: { agreed: 1, asked: 2 }, labels: { agreed: 2, asked: 3 }, earlier: { agreed: 0, asked: 1 } });
  });

  test("refuses answers that don't cover the same questions", () => {
    expect(() => combine(answers({ Q1: "yes" }), answers({ Q1: "yes", Q2: "no" }))).toThrow(/same questions/);
  });
});

describe("parseAnswer", () => {
  test("reads the JSON object a model returns, inside a code fence or not", () => {
    expect(parseAnswer('{"answer":"yes","reason":"r"}', ["yes", "no"])).toBe("yes");
    expect(parseAnswer('```json\n{"answer": "not-real", "reason": "r"}\n```', ["real", "not-real", "unsure"])).toBe("not-real");
  });

  test("reads a reply whose reason has a backslash JSON doesn't allow, as models write in regexes and paths", () => {
    expect(parseAnswer(String.raw`{"answer": "real", "reason": "the pattern \d+ misses C:\temp and \"quoted\" text"}`, ["real", "not-real", "unsure"])).toBe("real");
  });

  test("refuses an answer outside the allowed set or not in the shape asked", () => {
    expect(() => parseAnswer('{"answer":"maybe"}', ["yes", "no"])).toThrow(/maybe/);
    expect(() => parseAnswer("yes", ["yes", "no"])).toThrow();
  });
});

describe("locate and excerpt", () => {
  test("a page item's link gives the repo, head, path and lines, and the excerpt numbers the lines around them", () => {
    expect(locate(item("F1").url)).toEqual({ repo: "owner/app", head: "a".repeat(40), path: "src/a b.ts", start: 10, end: 12 });
    expect(locate("https://github.com/owner/app/blob/" + "b".repeat(40) + "/x.ts")).toEqual({ repo: "owner/app", head: "b".repeat(40), path: "x.ts", start: null, end: null });
    const source = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n");
    const shown = excerpt(source, 50, 51, 2)?.split("\n");
    expect(shown).toEqual(["  48 | line 48", "  49 | line 49", "> 50 | line 50", "> 51 | line 51", "  52 | line 52", "  53 | line 53"]);
    expect(excerpt(source, 1, 2, 0, false)).toBe("  1 | line 1\n  2 | line 2");
    expect(excerpt(source, 101, 101, 5)).toBe(null);
  });
});

describe("labelTwice", () => {
  // A labeller that answers from a table keyed by what the question shows, and records every prompt.
  function labeller(table: { pairs: Record<string, "yes" | "no">; labels: Record<string, string>; earlier: Record<string, string[]> }) {
    const prompts: string[] = [];
    const ask: Labeller = { ask: async (prompt) => {
      prompts.push(prompt);
      const shown = [...prompt.matchAll(/\[(F\d+)\]/g)].map((match) => match[1] as string);
      if (prompt.includes("Same defect?")) return JSON.stringify({ answer: table.pairs[shown.join("~")] ?? "no", reason: "r" });
      if (prompt.includes("Real or not?")) return JSON.stringify({ answer: table.labels[shown[0] as string] ?? "unsure", reason: "r" });
      return JSON.stringify({ answer: table.earlier[shown[0] as string] ?? [], reason: "r" });
    } };
    return { ask, prompts };
  }

  test("both labellers label the groups the combined pair answers make", async () => {
    const one = labeller({ pairs: { "F1~F2": "yes", "F1~F3": "yes" }, labels: { F1: "real", F3: "real", F4: "real" }, earlier: { F4: ["F5"] } });
    const two = labeller({ pairs: { "F1~F2": "yes", "F1~F3": "no" }, labels: { F1: "real", F3: "not-real", F4: "real" }, earlier: { F4: ["F5"] } });
    const result = await labelTwice(page, [one.ask, two.ask], async () => "  10 | code");
    expect(result.answers).toEqual({ packetId: "p", pairs: { Q1: "yes", Q2: "no" }, labels: { F1: "real", F3: "unsure", F4: "real" }, earlier: { F4: ["F5"] } });
    // F1 and F2 were merged by both, so neither labeller was asked about F2 on its own.
    for (const { prompts } of [one, two]) {
      const labelPrompts = prompts.filter((prompt) => prompt.includes("Real or not?"));
      expect(labelPrompts.length).toBe(3);
      expect(labelPrompts.some((prompt) => prompt.includes("[F1]") && prompt.includes("[F2]"))).toBe(true);
    }
    expect(result.agreement.pairs).toEqual({ agreed: 1, asked: 2 });
    // The earlier-finding question names the ids it may be answered with, which aren't the finding's own.
    const earlierPrompt = one.prompts.find((prompt) => prompt.includes("Earlier findings")) as string;
    expect(earlierPrompt).toContain("Answer only with ids from: F3, F5. F4 is the finding being checked, not an option.");
    expect(result.each[0].pairs).toEqual({ Q1: "yes", Q2: "yes" });
  });

  test("a remembered reply that doesn't read is asked again fresh, and only replies that read are kept", async () => {
    const remembered = new Map<string, string>();
    const kept: string[] = [];
    let fresh = 0;
    const labeller: Labeller = {
      ask: async (prompt, again) => {
        if (again) fresh += 1;
        if (!again && remembered.has(prompt)) return remembered.get(prompt) as string;
        if (!prompt.includes("earlier")) return JSON.stringify({ answer: prompt.includes("Same defect?") ? "no" : "real" });
        // First time: an option the question didn't show, which is remembered as a stale cache would be.
        const reply = again ? JSON.stringify({ answer: ["F3"] }) : JSON.stringify({ answer: ["F9"] });
        if (!again) remembered.set(prompt, reply);
        return reply;
      },
      keep: async (_prompt, reply) => void kept.push(reply),
    };
    const result = await labelTwice(page, [labeller, labeller], async () => null);
    expect(result.answers.earlier).toEqual({ F4: ["F3"] });
    expect(fresh).toBe(2);
    expect(kept.some((reply) => reply.includes("F9"))).toBe(false);
  });

  test("stops after three answers it can't read", async () => {
    const labeller: Labeller = { ask: async () => "no idea" };
    const failure = await labelTwice(page, [labeller, labeller], async () => null).then(() => null, (error: Error) => error.message);
    expect(failure).toMatch(/3 tries/);
  });
});

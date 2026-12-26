// Recheck and the findings state, through Pipeline.run with a sink that hands back earlier state,
// as the PR and push sinks will.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { findingKey, parseState, renderState, type FindingsState, type StateRecord } from "../src/findings.ts";
import { localTree } from "../src/local-tree.ts";
import { Pipeline } from "../src/pipeline.ts";
import type { Finding } from "../src/report.ts";
import { checkoutChange, comparesPairs, comparing, config, fakeClock, fakeEngine, finding, makeRepo, recordingSink, report, subprocessTimeout, tempDir, verdicts } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

const trunkr = 41898282;
const earlierHead = "e".repeat(40);

const open = (value: Finding) => ({ ...value, tier: value.tier ?? "fix", key: findingKey(value), status: "open" as const });

/** A sink that hands back `records` as its earlier state and records what it is given. */
function sinkWith(records: StateRecord[]) {
  return Object.assign(recordingSink(), { earlier: async () => ({ self: trunkr, records }) });
}

const premise = (answers: ("holds" | "fails" | "unclear")[]) =>
  JSON.stringify({
    verdicts: answers.map((answer, index) => ({ index, new_in_change: "yes", intended: "no", premise: answer, matters: "yes", reason: "checked" })),
  });

async function changedRepo() {
  const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n" });
  await repo.write("src/app.ts", "export const a = 2;\n");
  return repo;
}

describe("recheck and findings state", () => {
  const gone = finding({ title: "Limit goes negative", start_line: 40, end_line: 40 });
  const stays = finding({ title: "Total is stale", start_line: 80, end_line: 80, severity: "medium" });
  const moved = finding({ title: "Counter overflows", start_line: 10, end_line: 10 });
  const longFixed = { ...finding({ title: "Fixed long ago", start_line: 200, end_line: 200 }), status: "fixed" as const };
  const earlier = (): FindingsState => ({
    version: 1,
    head: earlierHead,
    base: "b".repeat(40),
    findings: [open(gone), open(stays), open(moved), { ...longFixed, tier: "fix", key: findingKey(longFixed), fixed_in: "c".repeat(40) }],
  });

  test("rechecks earlier open findings beside the review, fixes only those whose premise fails, and keeps keys stable", async () => {
    const repo = await changedRepo();
    const reworded = finding({ title: "The counter can overflow", start_line: 14, end_line: 14 });
    const fresh = finding({ title: "Division by zero", path: "src/app.ts", start_line: 2, end_line: 2, severity: "low" });
    let recheckStarted = () => {};
    const recheck = new Promise<void>((resolve) => (recheckStarted = resolve));
    const verified: string[][] = [];
    const compared: string[][] = [];
    const engine = fakeEngine({
      review: async () => {
        await recheck;
        return report([reworded, fresh]);
      },
      verify: (input) => {
        expect(input.prompt).not.toMatch(/"(key|status)":/);
        if (comparesPairs(input.prompt)) {
          compared.push(input.findings.map(({ title }) => title));
          return premise(["holds", "fails"]);
        }
        verified.push(input.findings.map(({ title }) => title));
        if (input.findings.length === 3) {
          recheckStarted();
          return premise(["fails", "unclear", "holds"]);
        }
        return verdicts([{}, {}]);
      },
    });
    const sink = sinkWith([{ body: `<!-- trunkr:summary -->\n${renderState(earlier())}`, author: trunkr, editor: null }]);

    const result = await Pipeline.run(localTree({ repo: repo.dir, runDir: await tempDir() }), config(), engine, sink, fakeClock());

    expect(result.status).toBe("complete");
    expect(verified).toEqual([
      ["Limit goes negative", "Total is stale", "Counter overflows"],
      ["The counter can overflow", "Division by zero"],
    ]);
    // Both are near the earlier overflow, and only one is the same problem.
    expect(compared).toEqual([["The counter can overflow", "Division by zero"]]);
    const { outcome, summary } = sink.delivered[0]!;
    const head = outcome.head as string;
    expect(outcome.findings.map(({ title, key }) => [title, key])).toEqual([
      ["The counter can overflow", findingKey(moved)],
      ["Total is stale", findingKey(stays)],
      ["Division by zero", findingKey(fresh)],
    ]);
    expect(outcome.fixed).toEqual([{ ...gone, tier: "fix", key: findingKey(gone), status: "fixed", fixed_in: head }]);
    expect(outcome.since).toEqual({ head: earlierHead, new: 1, stillOpen: 2, fixed: 1 });
    expect(parseState(summary)).toEqual(outcome.state);
    expect(outcome.state?.head).toBe(head);
    expect(outcome.state?.findings.map(({ title, status }) => [title, status])).toEqual([
      ["The counter can overflow", "open"],
      ["Total is stale", "open"],
      ["Division by zero", "open"],
      ["Limit goes negative", "fixed"],
      ["Fixed long ago", "fixed"],
    ]);
    expect(summary).toMatch(/^<!-- trunkr:summary -->\n<!-- trunkr:state /);
    expect(summary).toContain("**Confidence 2/5** · 0 open notes · 1 high finding open (3 total). Tests not run.\n");
    expect(summary).toContain(`1 new · 2 still open · 1 fixed since \`${earlierHead.slice(0, 12)}\``);
    expect(summary).toContain(`## Fixed\n\n- \`src/app.ts:40\` Limit goes negative: fixed in \`${head.slice(0, 12)}\``);
  });

  test("recheck asks only whether the head still has the problem, never what this change introduced", async () => {
    for (const frequencyChecks of [false, true]) {
      const repo = await changedRepo();
      const prompts: string[] = [];
      const answers = (count: number, prompt: string) => JSON.stringify({
        verdicts: Array.from({ length: count }, (_, index) =>
          ({ index, new_in_change: "no", intended: "unclear", premise: comparing(prompt, "holds"), matters: "unclear", reason: "checked", frequency: "plausible" })),
      });
      const engine = fakeEngine({
        review: report([]),
        verify: ({ prompt, findings }) => {
          prompts.push(prompt);
          return answers(findings.length, prompt);
        },
      });
      const sink = sinkWith([{ body: renderState(earlier()), author: trunkr, editor: null }]);

      await Pipeline.run(localTree({ repo: repo.dir, runDir: await tempDir() }), config({ frequencyChecks }), engine, sink, fakeClock());

      const { outcome } = sink.delivered[0]!;
      expect(outcome.status).toBe("complete");
      expect(outcome.fixed).toEqual([]);
      expect(outcome.since).toMatchObject({ stillOpen: 3, fixed: 0 });
      expect(prompts.length).toBe(1);
      const [prompt] = prompts as [string];
      expect(prompt).toContain(`The head is ${outcome.head}.`);
      expect(prompt).not.toContain(`git diff ${outcome.base}`);
      expect(prompt).not.toContain("did this change introduce the problem?");
      expect(prompt).not.toContain('"raised_on"');
      expect(prompt).not.toMatch(/\{\{|-checks -->/);
      expect(prompt.includes("`frequency`")).toBe(frequencyChecks);
    }
  });

  test("a run at the earlier state's head rechecks nothing, and a fixed finding that comes back reopens under its key", async () => {
    const repo = await changedRepo();
    await repo.git("commit", "-qam", "change");
    const change = await checkoutChange(repo);
    const engine = fakeEngine({ review: report([finding({ title: "Fixed long ago", start_line: 205, end_line: 205 })]) });
    const sink = sinkWith([{ body: renderState({ ...earlier(), head: change.head }), author: trunkr, editor: null }]);

    await Pipeline.run({ resolve: async () => change, dispose: async () => {} }, config(), engine, sink, fakeClock());

    expect(engine.calls).toEqual(["preflight", "review", "verify"]);
    const { outcome } = sink.delivered[0]!;
    expect(outcome.findings.map(({ title, key }) => [title, key])).toEqual([
      ["Fixed long ago", findingKey(longFixed)],
      ["Limit goes negative", findingKey(gone)],
      ["Counter overflows", findingKey(moved)],
      ["Total is stale", findingKey(stays)],
    ]);
    expect(outcome.since).toEqual({ head: change.head, new: 0, stillOpen: 4, fixed: 0 });
  });

  test("an answered note skips recheck and can still return as a fix", async () => {
    const repo = await changedRepo();
    const note = { ...open(finding({ tier: "note" })), answer: "ignored: Rare input" as const };
    const state = { ...earlier(), findings: [note] };
    const sink = sinkWith([{ body: renderState(state), author: trunkr, editor: null }]);
    const engine = fakeEngine({ review: report([finding()]) });

    await Pipeline.run(localTree({ repo: repo.dir, runDir: await tempDir() }), config(), engine, sink, fakeClock());

    const { outcome } = sink.delivered[0]!;
    expect(engine.calls).toEqual(["preflight", "review", "verify"]);
    expect(outcome.findings.map(({ key, tier }) => [key, tier])).toEqual([[note.key, "fix"]]);
    expect(outcome.state?.findings[0]?.answer).toBe(note.answer);
  });

  test("state that trunkr didn't write, or last edit, is ignored, so nothing is rechecked", async () => {
    const repo = await changedRepo();
    const body = renderState(earlier());
    const engine = fakeEngine({ review: report([]) });
    const sink = sinkWith([
      { body, author: 7, editor: null },
      { body, author: trunkr, editor: 7 },
    ]);

    await Pipeline.run(localTree({ repo: repo.dir, runDir: await tempDir() }), config(), engine, sink, fakeClock());

    expect(engine.calls).toEqual(["preflight", "review"]);
    const { outcome, summary } = sink.delivered[0]!;
    expect(outcome.since).toBe(null);
    expect(outcome.state?.findings).toEqual([]);
    expect(summary).toContain("**Confidence 5/5** · 0 open notes · No open findings. Tests not run.");
  });

  test("a failed run carries the earlier state forward, so the next run still has it", async () => {
    const repo = await changedRepo();
    const engine = fakeEngine({ review: "{ not json" });
    const sink = sinkWith([{ body: renderState(earlier()), author: trunkr, editor: trunkr }]);

    const result = await Pipeline.run(localTree({ repo: repo.dir, runDir: await tempDir() }), config(), engine, sink, fakeClock());

    expect(result.status).toBe("failed");
    const { outcome, summary } = sink.delivered[0]!;
    expect(outcome.state).toEqual(earlier());
    expect(parseState(summary)).toEqual(earlier());
    expect(summary).not.toContain("Confidence");
  });
});

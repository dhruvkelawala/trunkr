import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { reviewWindow } from "../src/actions.ts";
import { GitHubRequestError } from "../src/forge.ts";
import { checkRecord, mirrorRecord, readState, type Checkpoint } from "../src/push-record.ts";
import type { CheckWrite, PushCheck, PushForge, PushIssue } from "../src/push-forge.ts";
import { runPush, type PushRun } from "../src/push-sink.ts";
import { comparing, config, fakeClock, fakeEngine, finding, makeRepo, report, subprocessTimeout, tempDir, verdicts } from "./support.ts";

async function setup() {
  const repo = await makeRepo({ "src/app.ts": "stable\nfirst\nlast\n" });
  const base = (await repo.git("rev-parse", "HEAD")).trim();
  let issue: PushIssue | null = null;
  const checks: (PushCheck & { write: CheckWrite })[] = [];
  const events: string[] = [];
  const bot = { author: 11, editor: null };
  let runId = 100;
  let commentId = 1;
  const forge: PushForge = {
    botId: 11, appId: 22, remote: { url: repo.dir, env: {} },
    async checks(shas) { return checks.filter(c => shas.includes(c.sha)); },
    async mirror() { return issue; },
    async writeIssue(number, body) {
      events.push(number ? "reopen" : "create");
      issue = { ...bot, body, number: number ?? 42, comments: issue?.comments ?? [] };
      return issue.number;
    },
    async comment(number, body) {
      if (issue?.number !== number) throw Error("wrong issue");
      events.push("part");
      const id = commentId++;
      issue.comments.push({ ...bot, id, body });
      return id;
    },
    async writeCheck(id, write) {
      const prior = checks.find(c => c.id === id);
      if (prior && write.output.annotations) throw Error("annotation append");
      const check = {
        id: id ?? String(checks.length + 1), sha: write.sha, appId: 22, externalId: write.externalId,
        text: write.output.text ?? null, startedAt: prior?.startedAt ?? new Date(checks.length).toISOString(), write,
      };
      const record = checkRecord(check, 22);
      events.push(record?.outcome ?? write.externalId.split(":")[2]!);
      if (prior) Object.assign(prior, check);
      else checks.push(check);
      return check.id;
    },
  };
  const options: PushRun = {
    repo: "example/counter", branch: "work", checkout: repo.dir + "/../origin", runDir: await tempDir(), forge,
    runId: "100", runAttempt: 1, enrolled: true, now: () => 1000, deadline: 9000, budgetMs: 5000, clock: fakeClock(),
    engine: () => fakeEngine({ review: report([finding({ start_line: 2, end_line: 2 })]) }), config: config(),
  };
  const run = (extra: Partial<PushRun> = {}) => runPush({ ...options, runId: String(++runId), ...extra });
  async function commit(content = "stable\nchanged\nlast\n") {
    await repo.write("src/app.ts", content);
    await repo.git("add", "-A");
    await repo.git("commit", "-qm", "change", "--allow-empty");
    return (await repo.git("rev-parse", "HEAD")).trim();
  }
  function mirror() {
    const record = mirrorRecord(issue, 11);
    if (!record) throw Error("no mirror");
    return record;
  }
  expect((await run({ enroll: true })).status).toBe("baseline");
  expect(mirror().head).toBe(base);
  events.length = 0;
  return {
    repo, base, checks, events, forge, run, commit, mirror,
    issue: () => issue!, remove: () => { issue = null; },
    state: (record: Checkpoint = mirror()) => readState(record, issue, 11)!,
    findings: () => checks.filter(c => c.externalId?.startsWith("trunkr:v1:findings:")),
    attempts: () => checks.map(c => checkRecord(c, 22)).filter(r => r?.kind === "attempt"),
  };
}

test("the push check, issue, checkpoint and job summary record a reviewer switch", async () => {
  const h = await setup();
  await h.commit();
  const switched = { model: "gpt-backup", primary: "gpt-astra", status: "no-report" };
  const result = await h.run({ engine: () => ({ ...fakeEngine({ review: report([finding()]) }), reviewFallback: () => switched }) });
  const line = "Review switched to gpt-backup because gpt-astra stopped without a report";
  expect(h.mirror().review_fallback).toEqual(switched);
  expect(result.usage.join("\n")).toContain(line);
  await h.run();
  for (const body of [h.issue().body, h.findings()[0]!.write.output.summary]) expect(body).toContain(line);
}, subprocessTimeout);

test("the push check, issue, checkpoint and job summary record a verifier switch", async () => {
  const h = await setup();
  await h.commit();
  const verification = { verify_model: "gpt-backup", verify_fallback: { primary: "claude-primary", status: "429" } };
  const engine = fakeEngine({ preflight: { ok: true, verification }, review: report([finding()]) });
  const result = await h.run({ engine: () => engine });
  const line = "Verify ran on gpt-backup because claude-primary was unavailable (429)";
  expect(h.mirror().verify_model).toBe("gpt-backup");
  for (const body of [h.issue().body, h.findings()[0]!.write.output.summary]) {
    expect(body).toContain("Tests not run.\n\n" + line);
  }
  expect(result.usage.join("\n")).toContain(line);
  await h.run();
  expect(h.issue().body).toContain(line);
  expect(h.findings()[0]!.write.output.summary).toContain(line);

  await h.commit("next change");
  const selected = { ...verification, verify_model: "other-backup" };
  const failed = await h.run({ engine: () => fakeEngine({ preflight: { ok: true, verification: selected }, review: "invalid" }) });
  expect(failed.status).toBe("failed");
  expect(h.mirror().verify_model).toBe("gpt-backup");
  for (const text of [failed.usage.join("\n"), h.issue().body, h.checks.at(-1)!.write.output.summary]) {
    expect(text).toContain("Selected other-backup for verify because claude-primary was unavailable (429)");
    expect(text).not.toContain(line);
  }
}, subprocessTimeout);

test("publishes once, blames newest changed line, keeps unattributed findings and prunes fixed after reporting", async () => {
  const h = await setup();
  const first = await h.commit();
  const head = await h.commit("stable\nchanged\nnew\n");
  const fileOnly = finding({ title: "No line" });
  delete fileOnly.start_line;
  delete fileOnly.end_line;
  const engine = fakeEngine({ review: report([
    finding({ start_line: 2, end_line: 2 }), finding({ title: "Span", start_line: 2, end_line: 3 }),
    finding({ title: "Older line" }), fileOnly,
  ]) });
  expect(await h.run({ engine: () => engine })).toMatchObject({ status: "current", warning: null });
  expect(h.events).toEqual(["in_progress", "complete", "succeeded", "findings", "reopen"]);
  expect(h.attempts()[0]).toMatchObject({ base: h.base, head, outcome: "succeeded", chunk: "first-chunk" });
  expect(h.checks[1]?.sha).toBe(h.base);
  expect(h.state().findings.map(f => f.introduced)).toEqual([first, head, null, null]);
  const check = h.findings()[0]!;
  expect(check.externalId).toBe("trunkr:v1:findings:" + head);
  expect(check.write.output.annotations?.length).toBe(3);
  expect(check.write.output.annotations?.[1]?.location).toEqual({ startLine: 2, endLine: 3 });
  for (const body of [h.issue().body, check.write.output.summary]) {
    for (const piece of ["🟠", "[!CAUTION]", "Prompt for AI agents", "Review details", "/blob/" + head,
      "introduced in `" + h.base.slice(0, 7) + ".." + head.slice(0, 7) + "`", first.slice(0, 7)]) expect(body).toContain(piece);
  }
  await h.commit("stable\nchanged\nnew\nmore\n");
  await h.run({ engine: () => fakeEngine({ review: report([]) }) });
  expect(h.state().findings.map(f => f.introduced)).toEqual([first, head, null, null]);
  expect(h.issue().body).toContain(h.base.slice(0, 7) + ".." + head.slice(0, 7));
  await h.commit();
  await h.run({ engine: () => fakeEngine({ review: report([]), verify: ({ findings }) =>
    verdicts(findings.map(() => ({}))).replaceAll("holds", "fails") }) });
  expect(h.issue().body).toContain("Fixed since the last review");
  expect(h.state().findings).toEqual([]);
  await h.run();
  expect(h.issue().body).not.toContain("Fixed since the last review");
}, subprocessTimeout);

test("a finding outlives pushes that leave its code alone, and recheck learns which change raised it", async () => {
  const f = await setup();
  const raised = await f.commit();
  const unattributed = finding({ start_line: 90, end_line: 90, title: "No retry limit" });
  await f.run({ engine: () => fakeEngine({ review: report([finding({ start_line: 2, end_line: 2 }), unattributed]) }) });
  expect(f.state().findings.map(({ introduced, range }) => [introduced, range])).toEqual([
    [raised, undefined], [null, { base: f.base, head: raised }],
  ]);

  const seen: { raised_on?: string }[][] = [];
  const answer = (premise: string, count: number) => JSON.stringify({
    verdicts: Array.from({ length: count }, (_, index) => ({ index, new_in_change: "no", intended: "unclear", premise, matters: "unclear", reason: "checked" })),
  });
  const recheck = (premise: string) => () => fakeEngine({
    review: report([]),
    verify: ({ prompt, findings }) => {
      seen.push(JSON.parse(prompt.slice(prompt.lastIndexOf("<findings>") + 10, prompt.lastIndexOf("</findings>"))));
      return answer(comparing(prompt, premise), findings.length);
    },
  });
  for (const _ of [1, 2]) {
    await f.repo.write("docs.md", `${Math.random()}\n`);
    await f.commit("stable\nchanged\nlast\n");
    expect((await f.run({ engine: recheck("holds") })).status).toBe("current");
    expect(f.state().findings.map(({ status }) => status)).toEqual(["open", "open"]);
  }
  expect(seen.length).toBe(2);
  for (const findings of seen) expect(findings.map(({ raised_on }) => raised_on)).toEqual([raised, `${f.base}..${raised}`]);
  expect(f.state().findings.some((item) => "raised_on" in item)).toBe(false);

  const fix = await f.commit("stable\nfixed\nlast\n");
  await f.run({ engine: recheck("fails") });
  expect(f.state().findings).toEqual([]);
  expect(f.issue().body).toContain(`fixed in \`${fix.slice(0, 7)}\``);
}, subprocessTimeout);

test("no-op repairs an edited or deleted issue and recovers an expired checkpoint from the mirror", async () => {
  const h = await setup();
  const head = await h.commit();
  await h.run();
  h.issue().editor = 70;
  h.issue().body = "tampered";
  h.events.length = 0;
  await h.run();
  expect(h.events).toEqual(["reopen"]);
  expect(h.issue().body).toContain("Off by one");
  h.remove();
  await h.run();
  expect(h.events.at(-1)).toBe("create");
  expect(h.mirror().head).toBe(head);
  h.checks.length = 0;
  await h.run();
  expect(checkRecord(h.checks[0]!, 22)).toEqual(h.mirror());
  expect(h.state().findings.length).toBe(1);
  h.remove();
  h.checks.length = 0;
  expect((await h.run()).status).toBe("baseline-lost");
  expect(h.issue().body).toContain("baseline lost");
  expect(mirrorRecord(h.issue(), 11)).toBe(null);
}, subprocessTimeout);

test("5xx after a successful create is reconciled before retrying records or annotations", async () => {
  const h = await setup();
  await h.commit();
  const write = h.forge.writeCheck;
  h.forge.writeCheck = async (id, value, signal) => {
    const saved = await write(id, value, signal);
    if (!id) throw new GitHubRequestError("ambiguous", 503);
    return saved;
  };
  const items = Array.from({ length: 53 }, (_, i) => finding({ title: "Problem " + i }));
  expect((await h.run({ engine: () => fakeEngine({ review: report(items) }) })).warning).toBe(null);
  expect(h.checks.length).toBe(4);
  expect(h.findings()[0]?.write.output.annotations?.length).toBe(50);
  expect(h.issue().body).toContain("Problem 52");
  expect(h.state().findings.length).toBe(53);
}, subprocessTimeout);

const huge = () => fakeEngine({ review: report([finding({ input: '🚀<"'.repeat(25000) })]) });
test("overflow writes escaped, bounded parts before a digest checkpoint, ignores orphans and repairs edited issue", async () => {
  const h = await setup();
  const head = await h.commit();
  const comment = h.forge.comment;
  h.forge.comment = async (...args) => {
    if (h.issue().comments.length) throw Error("runner lost");
    return comment(...args);
  };
  expect((await h.run({ engine: huge })).warning).toContain("runner lost");
  expect(h.mirror().head).toBe(h.base);
  expect(h.attempts()[0]?.outcome).toBe("failed:infra");
  h.forge.comment = comment;
  await h.run({ engine: huge });
  const record = h.mirror();
  expect(record.head).toBe(head);
  expect(h.events.lastIndexOf("part") < h.events.indexOf("complete")).toBe(true);
  if (!("ids" in record.state)) throw Error("no manifest");
  expect(record.state.ids.includes(1)).toBe(false);
  expect(record.state.count).toBe(h.issue().comments.length - 1);
  for (const item of h.issue().comments) expect(item.body.length <= 65535).toBe(true);
  expect(h.issue().body.length <= 65535).toBe(true);
  expect(h.state().findings[0]?.input).toBe('🚀<"'.repeat(25000));
  expect(record.state.digest).toBe(createHash("sha256").update(JSON.stringify(h.state())).digest("hex"));
  h.issue().editor = 78;
  await h.run();
  expect(h.state().findings.length).toBe(1);
}, subprocessTimeout);

test("a missing or corrupt generation falls back to the newest complete one without rolling the cursor back", async () => {
  const h = await setup();
  await h.commit();
  await h.run({ engine: huge });
  const older = h.issue().body;
  const head = await h.commit("stable\nnew\nlast\n");
  await h.run({ engine: huge });
  const part = h.issue().comments.at(-1)!;
  part.body = part.body.replace('"data":"', '"data":" ');
  expect(h.state()).toBe(null);
  h.issue().body = older;
  await h.run();
  expect(h.mirror().head).toBe(head);
  expect(h.state().findings.length).toBe(1);
  expect(h.state().findings_lost).toBe(undefined);
}, subprocessTimeout);

test("permanent loss advances with an empty backlog, alerts once, persists in details and clears on reset", async () => {
  const h = await setup();
  const head = await h.commit();
  await h.run({ engine: huge });
  h.issue().comments.length = 0;
  const next = await h.commit("stable\nnext\nlast\n");
  const read = h.forge.mirror;
  let once = true;
  h.forge.mirror = async signal => {
    if (once) { once = false; throw new GitHubRequestError("outage", 502); }
    return read(signal);
  };
  await h.run({ engine: () => fakeEngine({}) });
  expect(h.mirror().head).toBe(next);
  expect(h.state().findings).toEqual([]);
  expect(h.state().findings_lost).toEqual({ at: head, on: new Date(1000).toISOString() });
  const notice = "Open findings from before `" + head.slice(0, 7) + "` were lost; trunkr keeps reviewing new commits.";
  for (const body of [h.issue().body, h.findings().at(-1)!.write.output.summary]) expect(body.trimStart().startsWith("> [!CAUTION]\n> " + notice)).toBe(true);
  await h.run();
  expect(h.issue().body.indexOf(notice) > h.issue().body.indexOf("Review details")).toBe(true);
  await h.commit();
  await h.run();
  const later = h.findings().at(-1)!.write.output.summary;
  expect(later.indexOf(notice) > later.indexOf("Review details")).toBe(true);
  expect(h.state().findings_lost?.at).toBe(head);
  await h.run({ enroll: true, reset: true });
  expect(h.state().findings_lost).toBe(undefined);
  expect(h.issue().body).not.toContain(notice);
}, subprocessTimeout);

test("a no-op detecting loss preserves the notice, even when the next run has nothing new", async () => {
  const h = await setup();
  await h.commit();
  await h.run({ engine: huge });
  h.issue().comments.length = 0;
  await h.run();
  expect(h.issue().body.startsWith("> [!CAUTION]")).toBe(true);
  expect(h.state().findings_lost?.at).toBe(h.mirror().head);
  await h.run();
  expect(h.issue().body.startsWith("> [!CAUTION]")).toBe(false);
}, subprocessTimeout);

test("only real invalid output strikes, three strikes skip and keep a policy gap", async () => {
  const h = await setup();
  await h.repo.write(".trunkr/rules.md", "change");
  const head = await h.commit();
  for (const engine of [
    fakeEngine({ preflight: { ok: false, reason: "invalid output" } }),
    fakeEngine({ review: () => { throw Error("endpoint error"); } }),
  ]) await h.run({ engine: () => engine });
  expect(h.attempts().map(a => a.outcome)).toEqual(Array(2).fill("failed:infra"));
  await h.run({ engine: () => fakeEngine({ review: report([], 0) }) });
  for (let i = 0; i < 2; i++) await h.run({ engine: () => fakeEngine({ review: "{" }) });
  expect(h.attempts().slice(-3).map(a => a.outcome)).toEqual(Array(3).fill("failed:invalid-output"));
  expect(h.mirror().head).toBe(h.base);
  await h.run();
  expect(h.mirror()).toMatchObject({ head, outcome: "skipped", policy: h.base });
  expect(h.state().gaps[0]?.policyFiles).toContain(".trunkr/rules.md");
  expect(h.issue().body).toContain("Skipped");
}, subprocessTimeout);

test("a killed attempt is superseded, deadline halves, later chunks defer then resume", async () => {
  const h = await setup();
  const mid = await h.commit();
  const tip = await h.commit("stable\nsecond\nlast\n");
  await h.run({ clock: fakeClock(true) });
  expect(h.attempts()[0]?.outcome).toBe("failed:deadline");
  const attempt = h.checks[1]!;
  attempt.text = attempt.text!.replace("failed:deadline", "in_progress");
  let now = 0;
  await h.run({ now: () => now, engine: () => { now = 8500; return fakeEngine({}); } });
  expect(h.attempts().map(a => a.outcome)).toEqual(["superseded", "succeeded", "deferred"]);
  expect(h.attempts().at(-1)).toMatchObject({ base: mid, head: tip, chunk: "later-chunk" });
  expect(h.mirror()).toMatchObject({ head: mid, plan: { policy: h.base, end: tip } });
  expect(h.issue().body).toContain("pending");
  expect(h.checks.at(-1)?.write.output.summary).toContain("pending");
  await h.run();
  expect(h.mirror()).toMatchObject({ head: tip, plan: null, policy: h.base });
}, subprocessTimeout);

test("a rewrite during review never checkpoints the abandoned head", async () => {
  const h = await setup();
  const head = await h.commit();
  await h.run({ engine: () => fakeEngine({ review: async () => {
    await h.repo.git("reset", "--hard", h.base);
    return report([]);
  } }) });
  expect(h.checks.some(c => c.sha === head)).toBe(false);
  expect(h.mirror().head).toBe(h.base);
}, subprocessTimeout);

test("a failed issue edit cannot undo a published checkpoint and the next no-op repairs it", async () => {
  const h = await setup();
  const head = await h.commit();
  const save = h.forge.writeIssue;
  h.forge.writeIssue = async () => { throw Error("could not edit"); };
  expect((await h.run()).warning).toContain("could not edit");
  expect(h.mirror().head).toBe(h.base);
  expect(h.attempts()[0]?.outcome).toBe("succeeded");
  h.forge.writeIssue = save;
  await h.run();
  expect(h.mirror().head).toBe(head);
  expect(h.attempts().length).toBe(1);
  expect(h.findings().length).toBe(1);
}, subprocessTimeout);

test("reset records the jumped range and a healthy re-enrolment does nothing", async () => {
  const h = await setup();
  const head = await h.commit();
  await h.run({ enroll: true });
  expect(h.events).toEqual([]);
  await h.run({ enroll: true, reset: true });
  expect(h.mirror()).toMatchObject({ outcome: "baseline", head, enrollment: head });
  expect(h.state().gaps).toEqual([{ base: h.base, head, policyFiles: [], commits: [head] }]);
  expect(h.issue().body).toContain("Skipped");
}, subprocessTimeout);

test("a late start after writing the attempt defers instead of spending a partial budget", async () => {
  const h = await setup();
  await h.commit();
  let now = 0;
  const write = h.forge.writeCheck;
  h.forge.writeCheck = async (...args) => {
    now = 8000;
    return write(...args);
  };
  await h.run({ now: () => now });
  expect(h.attempts()[0]?.outcome).toBe("deferred");
  expect(h.mirror().head).toBe(h.base);
}, subprocessTimeout);

test("engine setup failure finishes the attempt as infrastructure failure", async () => {
  const h = await setup();
  await h.commit();
  await h.run({ engine: () => { throw Error("engine unavailable"); } });
  expect(h.attempts()[0]?.outcome).toBe("failed:infra");
  expect(h.mirror().head).toBe(h.base);
}, subprocessTimeout);

test("a large backlog truncates whole rows with a count and retains every finding", async () => {
  const h = await setup();
  await h.commit();
  const findings = Array.from({ length: 220 }, (_, i) => finding({ title: "Finding " + i + " | " + "x".repeat(140) }));
  await h.run({ engine: () => fakeEngine({ review: report(findings) }) });
  expect(h.state().findings.length).toBe(220);
  for (const body of [h.issue().body, h.findings()[0]!.write.output.summary]) {
    expect(body.length <= 65535).toBe(true);
    expect(body).toContain("open findings omitted");
    expect(body).toContain("Finding 0 ");
    expect(body.split("<details").length).toBe(body.split("</details>").length);
  }
}, subprocessTimeout);

test("blame treats a merge over a second-parent cursor as one unit relative to that cursor", async () => {
  const h = await setup();
  const cursor = await h.commit();
  await h.run({ engine: () => fakeEngine({}) });
  await h.repo.git("reset", "--hard", h.base);
  await h.repo.write("side.ts", "new\n");
  await h.commit("stable\nfirst\nlast\n");
  await h.repo.git("merge", "-q", "--no-edit", cursor);
  const merge = (await h.repo.git("rev-parse", "HEAD")).trim();
  await h.run({ engine: () => fakeEngine({ review: report([
    finding({ start_line: 2, end_line: 2 }), finding({ title: "Merged line", path: "side.ts" }),
  ]) }) });
  expect(h.state().findings.map(item => item.introduced)).toEqual([null, merge]);
}, subprocessTimeout);

test("deadlines during preflight never strike or skip a commit", async () => {
  const h = await setup();
  await h.commit();
  const engine = fakeEngine({});
  engine.preflight = () => new Promise(() => {});
  for (let i = 0; i < 3; i++) await h.run({ clock: fakeClock(true), engine: () => engine });
  expect(h.attempts().map(a => a.outcome)).toEqual(Array(3).fill("failed:infra"));
  await h.run();
  expect(h.mirror().outcome).toBe("complete");
}, subprocessTimeout);

test("a checkpoint repairs an interrupted attempt completion and missing annotations exactly once", async () => {
  const h = await setup();
  await h.commit();
  const write = h.forge.writeCheck;
  h.forge.writeCheck = async (id, value, signal) => {
    if (value.output.text?.includes("succeeded")) throw Error("runner lost");
    return write(id, value, signal);
  };
  expect((await h.run()).warning).toContain("runner lost");
  expect(h.attempts()[0]?.outcome).toBe("in_progress");
  h.forge.writeCheck = write;
  await h.run();
  await h.run();
  expect(h.attempts()[0]?.outcome).toBe("succeeded");
  expect(h.findings().length).toBe(1);
  expect(h.findings()[0]?.write.output.annotations?.length).toBe(1);
}, subprocessTimeout);

test("a complete multipart reset baseline can restore the next broken generation", async () => {
  const h = await setup();
  await h.commit();
  await h.run({ engine: huge });
  await h.commit("stable\nnext\nlast\n");
  await h.run({ enroll: true, reset: true });
  const reset = h.mirror();
  await h.commit();
  await h.run({ engine: huge });
  h.issue().comments.pop();
  await h.run();
  expect(h.mirror().enrollment).toBe(reset.head);
  expect(h.state().findings.length).toBe(1);
  expect(h.state().findings_lost).toBe(undefined);
}, subprocessTimeout);

test("an ambiguous annotation create tolerates a stale first lookup", async () => {
  const h = await setup();
  await h.commit();
  const write = h.forge.writeCheck;
  const checks = h.forge.checks;
  let stale = false;
  h.forge.writeCheck = async (id, value, signal) => {
    const saved = await write(id, value, signal);
    if (value.output.annotations) {
      stale = true;
      throw new GitHubRequestError("delayed", 502);
    }
    return saved;
  };
  h.forge.checks = async (...args) => {
    const result = await checks(...args);
    if (!stale) return result;
    stale = false;
    return result.filter(c => !c.externalId?.includes("findings:"));
  };
  expect((await h.run()).warning).toBe(null);
  expect(h.findings().length).toBe(1);
}, subprocessTimeout);

test("deferral after a rewrite re-stamps recovered parts at the surviving cursor", async () => {
  const h = await setup();
  const cursor = await h.commit();
  await h.commit("stable\nold\nlast\n");
  await h.run({ engine: huge });
  await h.repo.git("reset", "--hard", cursor);
  await h.commit("stable\nnew\nlast\n");
  expect(await h.run({ deadline: 1001 })).toMatchObject({ status: "deferred", warning: null });
  expect(h.mirror().head).toBe(cursor);
  expect(h.issue().body).toContain("pending");
  expect(h.state().findings.length).toBe(1);
}, subprocessTimeout);

test("reruns of the same GitHub workflow have distinct attempts but retries of one execution deduplicate", async () => {
  const h = await setup();
  await h.commit();
  for (const runAttempt of [1, 1, 2, 3]) {
    await h.run({ runId: "601", runAttempt, engine: () => fakeEngine({ review: "{" }) });
  }
  expect(h.attempts().map(a => a.outcome)).toEqual(Array(3).fill("failed:invalid-output"));
  expect(h.events.filter(e => e === "in_progress").length).toBe(3);
  await h.run();
  expect(h.mirror().outcome).toBe("skipped");
}, subprocessTimeout);

test("a fixed half-window starts at equality, defers a millisecond later and scales with the job", async () => {
  const start = 1_000_000;
  for (const [minutes, budgetMs] of [[undefined, 1_650_000], ["30", 750_000], ["4", 60_000]] as const) {
    const timing = reviewWindow(minutes, "1000", start + 20_000);
    expect(timing).toEqual({ deadline: start + 2 * budgetMs, budgetMs });
    const h = await setup();
    await h.commit();
    let engines = 0;
    const engine = () => { engines++; return fakeEngine({}); };
    expect((await h.run({ ...timing, now: () => start + budgetMs + 1, engine })).status).toBe("deferred");
    expect(engines).toBe(0);
    expect((await h.run({ ...timing, now: () => start + budgetMs, engine })).status).toBe("current");
    expect(engines).toBe(1);
  }
}, subprocessTimeout);

test("a deadline halves the next run and leaves time for a second chunk after an early finish", async () => {
  const h = await setup();
  const middle = await h.commit();
  const tip = await h.commit("stable\nsecond\nlast\n");
  await h.run({ clock: fakeClock(true) });
  let now = 1000;
  const timing = reviewWindow(undefined, "1", now);
  const result = await h.run({ ...timing, now: () => now, engine: () => {
    now += 60_000;
    const tokens = now;
    return { ...fakeEngine({}), usage: () => [
      { pass: "review", input_tokens: tokens, cached_input_tokens: 22, output_tokens: 33, reasoning_output_tokens: 0 },
    ] };
  } });
  expect(result.usage.length).toBe(2);
  expect(result.usage[0]).toContain("| Review | 61k | 22 | 33 |");
  expect(result.usage[1]).toContain("| Review | 121k | 22 | 33 |");
  expect(result.status).toBe("current");
  expect(h.attempts().map(a => [a.head, a.outcome])).toEqual([[tip, "failed:deadline"], [middle, "succeeded"], [tip, "succeeded"]]);
}, subprocessTimeout);

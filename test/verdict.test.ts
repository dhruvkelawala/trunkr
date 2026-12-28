import { expect, test } from "bun:test";
import { chmod, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { verdictForge } from "../src/verdict-forge.ts";
import { localVerdictPatch, verdictPatch } from "../src/verdict-patch.ts";
import { makeRepo, type Repo, repoAt, run, subprocessTimeout, tempDir, testEnv, trunkrHome } from "./support.ts";

const cli = [process.execPath, "--no-env-file", "--config=/dev/null", "src/cli.ts", "verdict"];
const repo = "example/demo";
const workflow = ".github/workflows/trunkr-verify.yml";
const event = (head: string) => ({
  action: "completed", repository: { full_name: repo },
  workflow_run: {
    id: 42, run_attempt: 2, event: "pull_request", path: workflow, conclusion: "success",
    head_repository: { full_name: repo }, head_sha: head, pull_requests: [{ number: 7, base: { ref: "main" } }],
  },
});

test("verdict stays hidden and skips unrelated runs before needing any credentials", async () => {
  const dir = await tempDir();
  const args = [...cli, "--repo", dir];
  const env = { ...testEnv, GITHUB_EVENT_PATH: dir + "/event.json", GITHUB_EVENT_NAME: "workflow_run", GITHUB_REPOSITORY: repo };
  const invoke = (extra: Record<string, string>) =>
    run(args, { cwd: trunkrHome, env: { ...env, ...extra }, allowFailure: true });
  const payload = event("a".repeat(40));
  for (const [change, reason] of [
    [{ event: "push" }, "pull_request"],
    [{ head_repository: { full_name: "fork/demo" } }, "repository"],
    [{ conclusion: "cancelled" }, "conclusion"],
    [{ path: ".github/workflows/other.yml" }, "path"],
  ] as const) {
    await Bun.write(env.GITHUB_EVENT_PATH, JSON.stringify({ ...payload, workflow_run: { ...payload.workflow_run, ...change } }));
    const result = await invoke({ TRUNKR_TRY_VERIFY: "1" });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(reason);
  }
  const hidden = await invoke({});
  expect(hidden.code).toBe(2);
  expect(hidden.stderr).not.toContain("verdict");
}, subprocessTimeout);

async function splitHistory(files: Record<string, string>, edit: (origin: Repo) => Promise<void>, baseOnly = "unrelated") {
  const checkout = await makeRepo(files);
  const origin = repoAt(checkout.dir + "/../origin");
  const mergeBase = (await checkout.git("rev-parse", "HEAD")).trim();
  await origin.git("checkout", "-qb", "pr");
  await edit(origin);
  await origin.git("add", ".");
  await origin.git("commit", "-qm", "change");
  const head = (await origin.git("rev-parse", "HEAD")).trim();
  await origin.git("checkout", "-q", "main");
  await origin.write(baseOnly, "new on main");
  await origin.git("add", ".");
  await origin.git("commit", "-qm", "advance base");
  const base = (await origin.git("rev-parse", "HEAD")).trim();
  return { checkout, origin, head, base, mergeBase };
}

// Fixed hashes from a downstream merge gate's computePrGitFacts in a checkout of the base tip.
for (const [attributes, patchId] of [
  ["none", "49111765d77411b7715ce4683a5433b251ac7df65e77d84487f4a0f26f311977"],
  ["base", "47b88d41150a2d816ab1c60219e7f37b67d0906a73e70716e4b44e595f0a9c0b"],
  ["head", "b8ec94ce3d42a883ef2698cb7ea43ec0b62a2fefb3d2e36b2434fd57ab25f98f"],
] as const) {
  test(`rx ship-verdict:v1 matches UTF-8 replacement decoding and Python attributes (${attributes})`, async () => {
    const lines = Array.from({ length: 18 }, (_, i) => (i + 1) + "\n");
    const counter = "class Counter:\n    def current(self):\n        limit = 10\n        a = 1\n        b = 2\n        c = 3\n        return a\n";
    const { checkout, origin, head, mergeBase } = await splitHistory({
      lines: lines.join(""), before: "move me\n", "counter.py": counter,
    }, async pr => {
      if (attributes !== "none") await pr.write("counter.py", counter.replace("return a", "return b"));
      if (attributes === "head") await pr.write(".gitattributes", "*.py diff=python\n");
      lines[4] = "change 5\n";
      lines[13] = "change 14\n";
      await pr.write("lines", lines.join(""));
      await pr.git("mv", "before", "after");
      await pr.write("image.bin", Uint8Array.of(0, 1, 2, 255));
      await pr.write("café.txt", "coffee\n");
      await pr.write("latin1", Uint8Array.of(99, 97, 102, 233, 10));
    });
    // Only the live base tip supplies attributes, even when they landed after the fork.
    if (attributes === "base") {
      await origin.write(".gitattributes", "*.py diff=python\n");
      await origin.git("add", ".gitattributes");
      await origin.git("commit", "-qm", "enable Python diff headers");
    }
    const base = (await origin.git("rev-parse", "HEAD")).trim();
    // Local defaults would join the two hunks, suppress the rename and leave the path unquoted.
    await checkout.git("config", "diff.interHunkContext", "3");
    await checkout.git("config", "diff.renames", "false");
    await checkout.git("config", "core.quotePath", "false");
    const patch = await verdictPatch(checkout.dir, { url: origin.dir, env: {} }, base, head, new AbortController().signal);
    expect(patch).toEqual({ mergeBase, patchId });
    expect((await checkout.git("rev-parse", "HEAD")).trim()).toBe(mergeBase);
  }, subprocessTimeout);
}

test("fingerprinting removes its temporary bare repo after success and failure", async () => {
  const repo = await makeRepo();
  const base = (await repo.git("rev-parse", "HEAD")).trim();
  const fingerprint = (head: string) => localVerdictPatch(base, head, repo.dir, AbortSignal.timeout(5000));
  const leftovers = async () => (await readdir(tmpdir())).filter(name => name.startsWith("trunkr-patch-"));
  await fingerprint(base);
  expect(await leftovers()).toEqual([]);
  // A valid-looking but missing commit fails at merge-base, after creating the bare repo.
  expect(await fingerprint("a".repeat(40)).catch(String)).toMatch(/git .* failed/);
  expect(await leftovers()).toEqual([]);
}, subprocessTimeout);

test("fingerprinting refuses a git that ignores GIT_ATTR_SOURCE instead of computing a different patch id", async () => {
  const repo = await makeRepo();
  const base = (await repo.git("rev-parse", "HEAD")).trim();
  const bin = await tempDir();
  await writeFile(`${bin}/git`, `#!/bin/sh\nunset GIT_ATTR_SOURCE\nexec ${Bun.which("git")} "$@"\n`);
  await chmod(`${bin}/git`, 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    expect(await localVerdictPatch(base, base, repo.dir, AbortSignal.timeout(5000)).catch(String)).toMatch(/ignores GIT_ATTR_SOURCE.*git 2\.41 or newer/);
  } finally {
    process.env.PATH = path;
  }
  expect((await readdir(tmpdir())).filter(name => name.startsWith("trunkr-patch-"))).toEqual([]);
}, subprocessTimeout);

const configPath = ".trunkr/config.json";
const config = JSON.stringify({ verify: { command: "bun test", setupPaths: ["package.json", "scripts/verify/**"] } });
const reusable = "dhruvkelawala/trunkr/.github/workflows/verify-run.yml";
const trusted = { path: reusable + "@v0.0.8", ref: "refs/tags/v0.0.8", sha: "a".repeat(40) };
const caller = (pin: string) => `jobs:\n  verify:\n    uses: ${reusable}@${pin}\n`;
const step = { name: "Run verify command (base BASE)", conclusion: "success" };
const bot = { __typename: "Bot", login: "trunkr-review", databaseId: 999 };
type Check = { name: string; head_sha: string; conclusion: string; output: { title: string; summary: string } };
type Options = {
  extra?: string;
  baseOnly?: string;
  steps?: typeof step[];
  secondJob?: boolean;
  extraOriginalJob?: boolean;
  job?: string;
  labels?: unknown;
  runsOnVar?: string;
  evidence?: Record<string, unknown>;
  artifact?: Record<string, unknown>;
  duplicateArtifact?: boolean;
  gone?: boolean;
  extraFile?: string;
  entry?: string;
  moveOn?: number;
  baseRef?: string;
  payloadBase?: string;
  pin?: string;
  defaultBranch?: string;
  retarget?: boolean;
  retargetDuringTip?: boolean;
  caller?: string;
  references?: unknown;
  reportedAttempt?: number;
  oldSetup?: string;
  config?: string;
  changeDefault?: boolean;
  associated?: number[];
  secondPullLate?: boolean;
  movements?: number;
  advanceOnReplay?: boolean;
  advanceDuringMatch?: boolean;
  transient?: string;
  damage?: "parent" | "inflate" | "crc" | "encrypted" | "localEncrypted" | "truncated" | "shortDirectory" | "pastEnd";
  fallback?: boolean;
  replay?: (posted: string) => { author: typeof bot; body: string }[];
  error?: string;
};

async function verify(options: Options = {}) {
  const { checkout, origin, head, base, mergeBase } = await splitHistory({
    app: "old\n", [workflow]: options.caller ?? caller("v0.0.8"), [configPath]: options.config ?? config,
  }, async pr => {
    await pr.write("app", "new\n");
    if (options.extra) await pr.write(options.extra, "different");
  }, options.baseOnly);
  let recorded = mergeBase;
  if (options.oldSetup) {
    await origin.git("checkout", "-qb", "earlier", mergeBase);
    await origin.write(options.oldSetup, options.oldSetup === configPath ? config.replace("bun test", "true") : "old setup");
    await origin.git("add", ".");
    await origin.git("commit", "-qm", "older setup");
    recorded = (await origin.git("rev-parse", "HEAD")).trim();
    await origin.git("checkout", "-q", "main");
  }
  const payload = event(head);
  const branch = options.defaultBranch ?? "main";
  payload.workflow_run.pull_requests[0]!.base.ref = options.payloadBase ?? branch;
  if (options.fallback) payload.workflow_run.pull_requests = [];
  if (options.job === "failure") payload.workflow_run.conclusion = "failure";
  await checkout.write("event.json", JSON.stringify(payload));
  const site = "https://example.invalid";
  await checkout.git("config", `url.${origin.dir}.insteadOf`, `${site}/${repo}.git`);
  const entry = options.entry ?? "evidence.json";
  await origin.write(entry, JSON.stringify({
    head, base, command: "bun test", exitCode: 0, startedAt: "2026-01-01T00:00:00Z",
    finishedAt: "2026-01-01T00:00:01Z", logTail: "all green", ...options.evidence,
  }) + (options.damage === "inflate" ? " ".repeat(256 * 1024) : ""));
  const entries = [entry];
  const extraFile = options.damage === "parent" ? "xxxlog.txt" : options.extraFile;
  if (extraFile) {
    entries.push(extraFile);
    await origin.write(extraFile, "arbitrary other evidence");
  }
  await origin.git("add", ...entries);
  await origin.git("archive", "--format=zip", "-o", "log.zip", (await origin.git("write-tree")).trim(), ...entries);
  let zip = await Bun.file(origin.dir + "/log.zip").bytes();
  // Corrupt the entry before computing the artifact size and digest, so validation reaches the ZIP reader.
  if (options.damage) {
    const view = new DataView(zip.buffer, zip.byteOffset, zip.length);
    const central = view.getUint32(zip.length - 6, true);
    expect(view.getUint32(central, true)).toBe(0x02014b50);
    switch (options.damage) {
      case "parent": {
        // A valid root evidence file plus a sibling that only the parent-segment guard rejects.
        const sibling = central + 46 + view.getUint16(central + 28, true) + view.getUint16(central + 30, true);
        expect(view.getUint32(sibling, true)).toBe(0x02014b50);
        const local = view.getUint32(sibling + 42, true);
        for (const at of [local + 30, sibling + 46]) zip.set(new TextEncoder().encode("../log.txt"), at);
        break;
      }
      case "inflate":
        expect(view.getUint16(central + 10, true)).toBe(8);
        expect(view.getUint32(central + 24, true)).toBeGreaterThan(256 * 1024);
        break;
      case "crc":
        view.setUint32(central + 16, view.getUint32(central + 16, true) ^ 1, true);
        break;
      case "encrypted":
        view.setUint16(central + 8, view.getUint16(central + 8, true) | 1, true);
        break;
      case "localEncrypted":
        view.setUint16(6, view.getUint16(6, true) | 1, true);
        break;
      case "truncated":
        zip = zip.subarray(0, central + 12);
        break;
      case "shortDirectory": {
        // Keep the EOCD intact but cut the directory short in the middle of its first record.
        const short = new Uint8Array(central + 12 + 22);
        short.set(zip.subarray(0, central + 12));
        short.set(zip.subarray(-22), central + 12);
        // Declare the shorter size, so the record is what fails and not the directory's extent.
        new DataView(short.buffer).setUint32(central + 12 + 12, 12, true);
        zip = short;
        break;
      }
      case "pastEnd":
        // Even when every listed entry parses, the declared directory must fit before the EOCD.
        view.setUint32(zip.length - 10, zip.length - central + 1, true);
        break;
    }
  }
  const digest = new Bun.CryptoHasher("sha256").update(zip).digest("hex");
  const artifact = {
    id: 33, name: "trunkr-verify-evidence", expired: false, size_in_bytes: zip.length, digest,
    workflow_run: { id: 42, head_sha: head }, ...options.artifact,
  };
  const checks: Check[] = [];
  const comments: string[] = [];
  let history: { author: typeof bot; body: string }[] = [];
  let reads = 0;
  let associations = 0;
  let refReads = 0;
  let retargeted = false;
  let defaults = 0;
  let retried = false;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname.replace(`/repos/${repo}`, "");
      const token = path.startsWith("/actions/") || path.startsWith("/git/") || path === "" ? "dummy-actions" : "dummy-app";
      if (request.headers.get("authorization") !== "Bearer " + token) return new Response("", { status: 401 });
      if (path === options.error) return new Response("dummy-app", { status: 403 });
      if (path === options.transient && !retried) {
        retried = true;
        return new Response("", { status: 503 });
      }
      if (path === "") return Response.json({ default_branch: ++defaults > 1 && options.changeDefault ? "next" : branch });
      if (decodeURIComponent(path) === "/git/ref/heads/" + branch) {
        const remaining = Math.max(0, (options.movements ?? 0) - refReads++);
        if (refReads === 2 && options.retargetDuringTip) retargeted = true;
        const oldTip = remaining % 2 || (options.advanceOnReplay && !history.length) || (options.advanceDuringMatch && reads < 2);
        return Response.json({ ref: "refs/heads/" + branch, object: { type: "commit", sha: oldTip ? mergeBase : base } });
      }
      const pull = {
        number: 7, state: "open", head: { sha: head, repo: payload.repository },
        base: { ref: options.baseRef ?? branch, sha: mergeBase, repo: payload.repository },
      };
      if (path === "/pulls/7") {
        const sha = ++reads === options.moveOn ? "b".repeat(40) : head;
        const ref = (options.retarget && reads > 1) || retargeted ? "other" : pull.base.ref;
        return Response.json({ ...pull, head: { ...pull.head, sha }, base: { ...pull.base, ref } });
      }
      if (path === `/commits/${head}/pulls`) {
        const numbers = ++associations > 1 && options.secondPullLate ? [7, 8] : options.associated ?? [7];
        return Response.json([
          ...numbers.map(number => ({ ...pull, number })),
          { ...pull, number: 9, state: "closed" },
          { ...pull, number: 10, head: { sha: head, repo: { full_name: "fork/demo" } } },
          { ...pull, number: 11, head: { ...pull.head, sha: "c".repeat(40) } },
        ]);
      }
      if (path === "/actions/runs/42") {
        return Response.json({ ...payload.workflow_run, run_attempt: 3, referenced_workflows: [trusted] });
      }
      if (path === "/actions/runs/42/attempts/2") {
        return Response.json({ ...payload.workflow_run, run_attempt: options.reportedAttempt ?? 2,
          referenced_workflows: options.references === undefined ? [trusted] : options.references });
      }
      if (path === "/actions/runs/42/attempts/1/jobs") {
        return Response.json({ total_count: options.extraOriginalJob ? 2 : 1, jobs: [{ conclusion: "failure", steps: [] }] });
      }
      if (path === "/actions/runs/42/attempts/2/jobs") {
        const steps = (options.steps ?? [step]).map(item => ({ ...item, name: item.name.replace("BASE", recorded) }));
        const jobs = [{ conclusion: options.job ?? "success", labels: "labels" in options ? options.labels : ["ubuntu-latest"], steps }];
        if (options.secondJob) return Response.json({ total_count: 2, jobs: url.search.includes("page=2") ? [{ conclusion: "success", steps: [] }] : jobs });
        return Response.json({ total_count: jobs.length, jobs });
      }
      if (path === "/actions/runs/42/artifacts") {
        const artifacts = options.duplicateArtifact ? [artifact, { ...artifact, id: 34 }] : [artifact];
        return Response.json({ total_count: artifacts.length, artifacts });
      }
      if (path === "/actions/artifacts/33/zip") return options.gone ? new Response("", { status: 410 }) : new Response(zip);
      if (decodeURIComponent(path) === "/users/trunkr-review[bot]") return Response.json({ id: 999, login: "trunkr-review[bot]", type: "Bot" });
      if (path === "/graphql") {
        const { query } = await request.json();
        const pageInfo = { hasNextPage: false };
        if (query.includes("userContentEdits") || query.includes("timelineItems")) return new Response("", { status: 403 });
        const nodes = history.map((comment, i) => ({ ...comment, fullDatabaseId: i + 1, editor: null, lastEditedAt: null }));
        return Response.json({ data: { repository: { pullRequest: { comments: { nodes, pageInfo } } } } });
      }
      if (request.method === "POST" && path === "/issues/7/comments") {
        comments.push((await request.json()).body);
        return Response.json({ id: 56 });
      }
      if (request.method === "PATCH" && path === "/check-runs/57") {
        Object.assign(checks[0]!, await request.json());
        return Response.json({ id: 57 });
      }
      if (request.method === "POST" && path === "/check-runs") {
        checks.push(await request.json());
        return Response.json({ id: 57 });
      }
      return new Response("", { status: 404 });
    },
  });
  try {
    const invoke = () => run([...cli, "--repo", checkout.dir], {
      cwd: trunkrHome, allowFailure: true,
      env: {
        ...testEnv, GIT_DIR: "/missing", TRUNKR_TRY_VERIFY: "1", GITHUB_REPOSITORY: repo,
        GITHUB_EVENT_NAME: "workflow_run", GITHUB_EVENT_PATH: checkout.dir + "/event.json",
        GITHUB_TOKEN: "dummy-actions", TRUNKR_APP_TOKEN: "dummy-app", TRUNKR_APP_SLUG: "trunkr-review",
        GITHUB_API_URL: `http://127.0.0.1:${server.port}`, GITHUB_SERVER_URL: site,
        ...(options.runsOnVar !== undefined && { TRUNKR_RUNS_ON_VAR: options.runsOnVar }),
        ...(options.pin && { TRUNKR_VERIFY_BASE_BRANCH: options.pin }),
      },
    });
    if (options.replay) {
      expect((await invoke()).code).toBe(0);
      history = options.replay(comments.pop()!);
      checks.length = 0;
    }
    const result = await invoke();
    return { ...result, checks, comments, head, base, mergeBase, digest, refReads };
  } finally {
    server.stop(true);
  }
}

test("PASS publishes the ship marker and matching App check for the run attempt, falling back to the head SHA", async () => {
  const result = await verify({ fallback: true, extraFile: "logs/test.log" });
  expect(result.code).toBe(0);
  expect(result.comments.length).toBe(1);
  expect(result.base).not.toBe(result.mergeBase);
  const body = result.comments[0]!;
  const [marker, ...lines] = body.split("\n");
  expect(marker).toMatch(/^<!-- ship-verdict:v1 {.*} -->$/);
  expect(JSON.parse(marker!.slice("<!-- ship-verdict:v1 ".length, -4))).toEqual({
    verdict: "PASS", head: result.head, base: result.base, mergeBase: result.mergeBase,
    patchId: "d89ef7279057df4cbd473767fe9de02ae9824822be9af92e62db282bcd66d2cf",
    by: "trunkr-review", runId: 42, reasons: [], evidence: { artifact: "artifact:33", digest: "sha256:" + result.digest },
  });
  for (const text of ["> [!TIP]", "bun test", "/actions/runs/42", "<details>", "all green"]) expect(body).toContain(text);
  expect(result.checks.length).toBe(1);
  expect(result.checks[0]).toMatchObject({
    name: "trunkr verify", head_sha: result.head, conclusion: "success", output: { summary: lines.join("\n").trim() },
  });
}, subprocessTimeout);

async function failure(options: Options, reason: string) {
  const result = await verify(options);
  expect(result.code).toBe(0);
  expect(result.checks[0]?.conclusion).toBe("failure");
  const comment = result.comments[0]!;
  expect(comment).toContain("> [!CAUTION]");
  expect(comment).toContain('"verdict":"FAIL"');
  expect(comment).toContain(reason);
  return comment;
}

test("setup must match the live base, including changes only on base since branching", async () => {
  for (const options of [{ extra: workflow }, { extra: configPath }, { extra: ".trunkr/rules" }, { extra: "package.json" }, { baseOnly: "scripts/verify/run" }]) {
    const body = await failure(options, "setup differs from base");
    expect(body).toContain(options.extra ?? options.baseOnly);
  }
}, subprocessTimeout);

test("only a single successful Run verify command in a successful job can pass, even across pages", async () => {
  await failure({ steps: [{ ...step, name: step.name + " " }] }, "step missing");
  await failure({ steps: [{ ...step, name: "Run verify command" }] }, "step missing");
  await failure({ steps: [step, step] }, "several steps");
  await failure({ secondJob: true }, "expected one verification job");
  await failure({ job: "failure" }, "job failed");
  const forged = await failure({ steps: [{ ...step, conclusion: "failure" }], job: "failure" }, "step failed");
  expect(forged).toContain("disagrees");
}, subprocessTimeout);

test("a partial re-run cannot hide an extra job from the original attempt", async () => {
  await failure({ extraOriginalJob: true }, "expected one verification job");
}, subprocessTimeout);

test("invalid live config fails closed even when the step and job succeeded", async () => {
  for (const config of ["{", "{}", '{"verify":{"command":"true","setupPaths":false}}']) {
    const result = await verify({ config });
    expect(result.code).toBe(1);
    expect(result.comments).toEqual([]);
    expect(result.checks[0]).toMatchObject({ conclusion: "failure", output: { title: "could not verify" } });
  }
}, subprocessTimeout);

test("invalid artifact metadata, ZIP layout or evidence schema fails without an evidence reference", async () => {
  for (const options of [
    { gone: true }, { duplicateArtifact: true }, { artifact: { expired: true } }, { artifact: { size_in_bytes: 8 * 1024 * 1024 + 1 } },
    { artifact: { workflow_run: { id: 42, head_sha: "b".repeat(40) } } },
    { artifact: { digest: "sha256:" + "a".repeat(64) } }, { entry: "sub/evidence.json" },
    { evidence: { extra: true } }, { evidence: { exitCode: "0" } }, { evidence: { logTail: "é".repeat(32769) } },
    { evidence: { command: "x".repeat(256 * 1024) } },
  ]) {
    const body = await failure(options, "evidence missing/invalid");
    expect(body).not.toContain('"evidence":');
  }
}, subprocessTimeout);

test("only the newest App verdict suppresses a duplicate comment, never the check", async () => {
  const other = { ...bot, databaseId: 123 };
  const duplicate = await verify({ replay: body => [
    { author: bot, body }, { author: bot, body: "Review" }, { author: other, body: body.replace("PASS", "FAIL") },
  ] });
  expect(duplicate.checks[0]?.conclusion).toBe("success");
  expect(duplicate.comments).toEqual([]);
  const changed = await verify({ replay: body => [
    { author: bot, body }, { author: bot, body: body.replace("PASS", "FAIL") }, { author: other, body },
  ] });
  expect(changed.comments.length).toBe(1);
}, subprocessTimeout);

test("a PASS on a newer base needs a fresh marker for the same head and patch", async () => {
  const result = await verify({ advanceOnReplay: true, replay: body => [{ author: bot, body }] });
  expect(result.comments.length).toBe(1);
  expect(result.checks[0]?.conclusion).toBe("success");
  expect(result.comments[0]).toContain('"base":"' + result.base + '"');
}, subprocessTimeout);

async function skipped(options: Options) {
  const result = await verify(options);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Skipped");
  expect(result.comments).toEqual([]);
  expect(result.checks).toEqual([]);
  return result;
}

test("a retargeted re-run or a closed sibling PR sharing this head cannot substitute another workflow", async () => {
  for (const fallback of [false, true]) {
    await failure({ fallback, references: [] }, "untrusted verification workflow");
    await failure({ fallback, references: [{ ...trusted, path: trusted.path.replace("trunkr/", "other/") }] }, "untrusted verification workflow");
  }
}, subprocessTimeout);

test("a trusted re-run can PASS after retargeting or closing a sibling because the command came from the default branch", async () => {
  for (const fallback of [false, true]) {
    const result = await verify({ fallback, evidence: { command: "true" } });
    expect(result.checks[0]?.conclusion).toBe("success");
  }
}, subprocessTimeout);

test("a newer rerun does not replace the judged attempt's workflow references", async () => {
  const result = await verify();
  expect(result.checks[0]?.conclusion).toBe("success");
  expect(result.comments[0]).toContain("/actions/runs/42/attempts/2");
}, subprocessTimeout);

test("the same pin on a different runner fails even when the command succeeded", async () => {
  const reason = "runner differs from the default branch's caller";
  for (const labels of [["other-linux"], ["ubuntu-latest", "extra"], [], undefined, "ubuntu-latest"]) {
    await failure({ labels }, reason);
  }
  const custom = caller("v0.0.8") + "    with: { runs-on: custom-linux }\n";
  await failure({ caller: custom }, reason);
  expect((await verify({ caller: custom, labels: ["custom-linux"] })).checks[0]?.conclusion).toBe("success");
}, subprocessTimeout);

const withRunner = (value: string) => caller("v0.0.8") + "    with:\n      runs-on: " + value + "\n";
const runnerExpression = "${{ vars.TRUNKR_RUNS_ON || 'ubuntu-latest' }}";

test("the documented runner expression uses the repository variable or its fallback", async () => {
  const workflow = withRunner(runnerExpression);
  const custom = { caller: workflow, runsOnVar: "custom-linux" };
  expect((await verify({ ...custom, labels: ["custom-linux"] })).checks[0]?.conclusion).toBe("success");
  await failure(custom, "runner differs from the default branch's caller");
  expect((await verify({ caller: workflow })).checks[0]?.conclusion).toBe("success");
  const compact = withRunner("${{vars.TRUNKR_RUNS_ON||'ubuntu-latest'}}");
  expect((await verify({ caller: compact, runsOnVar: "" })).checks[0]?.conclusion).toBe("success");
}, subprocessTimeout);

test("other runner expressions and non-string inputs fail closed", async () => {
  const reason = "runner differs from the default branch's caller";
  const other = "${{ vars.OTHER || 'ubuntu-latest' }}";
  await failure({ caller: withRunner(other) }, reason);
  await failure({ caller: withRunner(other), labels: [other] }, reason);
  for (const labels of [undefined, ["custom-linux"]]) {
    await failure({ caller: withRunner("${{ vars.TRUNKR_RUNS_ON || 'custom-linux' }}"), ...(labels && { labels }) }, reason);
  }
  await failure({ caller: withRunner("${{ vars.TRUNKR_RUNS_ON_X || 'ubuntu-latest' }}") }, reason);
  await failure({ caller: withRunner('"' + runnerExpression + ' "') }, reason);
  await failure({ caller: withRunner("[self-hosted, linux]"), labels: ["self-hosted", "linux"] }, reason);
  await failure({ caller: withRunner("[ubuntu-latest]") }, reason);
  await failure({ caller: withRunner("[]"), labels: [] }, reason);
  await failure({ caller: withRunner("null") }, reason);
  await failure({ caller: caller("v0.0.8") + "    with: ${{ inputs }}\n" }, reason);
}, subprocessTimeout);

test("only the caller's single immutable release or full SHA qualifies for this attempt", async () => {
  const sha = { path: reusable + "@" + trusted.sha, sha: trusted.sha };
  expect((await verify({ caller: caller(sha.sha), references: [sha] })).checks[0]?.conclusion).toBe("success");
  for (const options of [
    { references: null }, { references: [trusted, trusted] }, { references: [{ ...trusted, sha: "abc" }] },
    { references: [{ ...trusted, ref: "refs/heads/v0.0.8" }] }, { reportedAttempt: 3 },
    { caller: caller("v0.0.9") }, { caller: caller("main"), references: [{ ...trusted, ref: "refs/heads/main" }] },
    { caller: caller("aaaaaaa"), references: [sha] },
    { caller: caller(sha.sha), references: [{ ...sha, sha: "b".repeat(40) }] },
    { caller: caller("v0.0.8") + `  extra:\n    uses: ${trusted.path}\n` },
  ]) await failure(options, "untrusted verification workflow");
}, subprocessTimeout);

test("setup changes between the recorded base and live tip require a re-run even when the head matches the tip", async () => {
  for (const oldSetup of [configPath, "scripts/verify/run", ".github/actions/setup.yml"]) {
    const body = await failure({ oldSetup }, "verify config changed on base; re-run");
    expect(body).not.toContain("setup differs from base");
  }
}, subprocessTimeout);

test("retargeting during the last tip read prevents publication", async () => {
  await skipped({ retargetDuringTip: true });
}, subprocessTimeout);

test("a stale head at discovery or just before publication leaves no check or comment", async () => {
  for (const moveOn of [1, 2, 3]) await skipped({ moveOn });
}, subprocessTimeout);

test("only the default branch qualifies, including at publication, and a pin can only narrow eligibility", async () => {
  await skipped({ baseRef: "other", payloadBase: "other" });
  await skipped({ baseRef: "other", fallback: true });
  await skipped({ payloadBase: "other" });
  await skipped({ baseRef: "other", pin: "other" });
  await skipped({ pin: "other" });
  await skipped({ retarget: true });
  await skipped({ changeDefault: true });
  const result = await verify({ defaultBranch: "release/stable", pin: "release/stable" });
  expect(result.checks[0]?.conclusion).toBe("success");
}, subprocessTimeout);

test("the payload cannot override missing, ambiguous or different live same-repo PRs", async () => {
  for (const associated of [[], [7, 8], [8]]) await skipped({ associated });
  await skipped({ secondPullLate: true });
}, subprocessTimeout);

test("a tip change during PR revalidation recomputes setup before publication", async () => {
  await failure({ advanceDuringMatch: true, baseOnly: workflow }, "setup differs from base");
}, subprocessTimeout);

test("a moving branch gets at most three recomputations with the new tip, then skips without posting", async () => {
  for (const movements of [1, 3]) {
    const result = await verify({ movements, baseOnly: workflow });
    expect(result.code).toBe(0);
    expect(result.refReads).toBe(movements + 2);
    expect(result.checks.map(check => check.conclusion)).toEqual(["failure"]);
    expect(result.comments[0]).toContain("setup differs from base");
    expect(result.comments[0]).toContain('"base":"' + result.base + '"');
  }
  const result = await skipped({ movements: 4 });
  expect(result.refReads).toBe(5);
  expect(result.stdout).toContain("base");
}, subprocessTimeout);

test("before a match GitHub errors exit with a redacted reason and no check", async () => {
  const result = await verify({ error: "/pulls/7" });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("403");
  expect(JSON.stringify(result)).not.toContain("dummy-");
  expect(result.comments).toEqual([]);
  expect(result.checks).toEqual([]);
}, subprocessTimeout);

test("a transient GitHub read failure is retried", async () => {
  const result = await verify({ transient: "/actions/runs/42/attempts/2/jobs" });
  expect(result.checks.map(check => check.conclusion)).toEqual(["success"]);
}, subprocessTimeout);

test("a storage 503 retries the download without sending credentials to storage", async () => {
  const location = "https://storage.invalid/zip?signature=dummy";
  let attempts = 0;
  const forge = verdictForge({
    repo, token: "dummy-actions", appToken: "dummy-app", appSlug: "trunkr-review", checkName: "verify",
    gitUrl: "https://example.invalid", apiUrl: "https://api.example.invalid",
    fetch: async (url, init) => {
      if (url.endsWith("/actions/artifacts/33/zip")) return new Response("", { status: 302, headers: { location } });
      expect(url).toBe(location);
      expect(init?.headers).toBe(undefined);
      return ++attempts === 1 ? new Response("", { status: 503 }) : new Response("zip");
    },
  }, new AbortController().signal);
  expect(await forge.download(33)).toEqual(new TextEncoder().encode("zip"));
  expect(attempts).toBe(2);
}, subprocessTimeout);

for (const damage of ["parent", "inflate", "crc", "encrypted", "localEncrypted", "truncated", "shortDirectory", "pastEnd"] as const) {
  test("invalid ZIP fails without crashing: " + damage, async () => {
    await failure({ damage }, "evidence missing/invalid");
  }, subprocessTimeout);
}

test("a GitHub error posts only a failing check and exits nonzero without disclosing credentials", async () => {
  for (const error of ["/actions/runs/42/attempts/2/jobs", "/issues/7/comments"]) {
    const result = await verify({ error });
    expect(result.code).toBe(1);
    expect(result.comments).toEqual([]);
    expect(result.checks.length).toBe(1);
    expect(result.checks[0]).toMatchObject({ conclusion: "failure", output: { title: "could not verify" } });
    expect(result.checks[0]?.output.summary).toContain("403");
    expect(JSON.stringify(result)).not.toContain("dummy-");
  }
}, subprocessTimeout);

test("a forged head or exit code only adds a note, and even a full log cannot escape the collapsed block", async () => {
  const suffix = "\n``````\n</details><img> @team #123";
  const result = await verify({ evidence: {
    command: "@team <script>", head: "b".repeat(40), exitCode: 1, logTail: "@".repeat(65536 - suffix.length) + suffix,
  } });
  const body = result.comments[0]!;
  expect(result.checks[0]?.conclusion).toBe("success");
  expect(body).toContain("disagrees");
  expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(65536);
  expect(body).toContain("@\u200bteam");
  for (const unsafe of ["@team", "#123", "<img>", "<script>"]) expect(body).not.toContain(unsafe);
  expect(body.split("</details>").length).toBe(2);
  expect(body.match(/^`{3,}\s*$/gm)?.length).toBe(1);
}, subprocessTimeout);

import { expect, test } from "bun:test";
import { verdictPatch } from "../src/verdict-patch.ts";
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

test("rx ship-verdict:v1 compatibility includes UTF-8 replacement decoding", async () => {
  const lines = Array.from({ length: 18 }, (_, i) => (i + 1) + "\n");
  const { checkout, origin, head, base, mergeBase } = await splitHistory({
    lines: lines.join(""), before: "move me\n",
  }, async pr => {
    lines[4] = "change 5\n";
    lines[13] = "change 14\n";
    await pr.write("lines", lines.join(""));
    await pr.git("mv", "before", "after");
    await pr.write("image.bin", Uint8Array.of(0, 1, 2, 255));
    await pr.write("café.txt", "coffee\n");
    await pr.write("latin1", Uint8Array.of(99, 97, 102, 233, 10));
  });
  // Local defaults would join the two hunks, suppress the rename and leave the path unquoted.
  await checkout.git("config", "diff.interHunkContext", "3");
  await checkout.git("config", "diff.renames", "false");
  await checkout.git("config", "core.quotePath", "false");
  const patch = await verdictPatch(checkout.dir, { url: origin.dir, env: {} }, base, head, [], new AbortController().signal);
  expect(patch).toEqual({
    mergeBase, patchId: "49111765d77411b7715ce4683a5433b251ac7df65e77d84487f4a0f26f311977", setup: [],
  });
  expect((await checkout.git("rev-parse", "HEAD")).trim()).toBe(mergeBase);
}, subprocessTimeout);

const step = { name: "Run verify command", conclusion: "success" };
const bot = { __typename: "Bot", login: "trunkr-review", databaseId: 999 };
type Check = { name: string; head_sha: string; conclusion: string; output: { title: string; summary: string } };
type Options = {
  extra?: string;
  baseOnly?: string;
  steps?: typeof step[];
  secondJob?: boolean;
  job?: string;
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
  changeDefault?: boolean;
  associated?: number[];
  secondPullLate?: boolean;
  movements?: number;
  transient?: string;
  damage?: "parent" | "inflate" | "crc" | "encrypted" | "localEncrypted" | "truncated";
  fallback?: boolean;
  replay?: (posted: string) => { author: typeof bot; body: string }[];
  error?: string;
};

async function verify(options: Options = {}) {
  const { checkout, origin, head, base, mergeBase } = await splitHistory({
    app: "old\n", [workflow]: "verify\n",
  }, async pr => {
    await pr.write("app", "new\n");
    if (options.extra) await pr.write(options.extra, "different");
  }, options.baseOnly);
  const payload = event(head);
  const branch = options.defaultBranch ?? "main";
  payload.workflow_run.pull_requests[0]!.base.ref = options.payloadBase ?? branch;
  if (options.fallback) payload.workflow_run.pull_requests = [];
  if (options.job === "failure") payload.workflow_run.conclusion = "failure";
  await checkout.write("event.json", JSON.stringify(payload));
  const site = "https://example.invalid";
  await checkout.git("config", `url.${origin.dir}.insteadOf`, `${site}/${repo}.git`);
  const entry = options.damage === "parent" ? "xxxevidence.json" : options.entry ?? "evidence.json";
  await origin.write(entry, JSON.stringify({
    head, base, command: "bun test", exitCode: 0, startedAt: "2026-01-01T00:00:00Z",
    finishedAt: "2026-01-01T00:00:01Z", logTail: "all green", ...options.evidence,
  }) + (options.damage === "inflate" ? " ".repeat(256 * 1024) : ""));
  const entries = [entry];
  if (options.extraFile) {
    entries.push(options.extraFile);
    await origin.write(options.extraFile, "arbitrary other evidence");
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
      case "parent":
        for (const at of [30, central + 46]) zip.set(new TextEncoder().encode("../evidence.json"), at);
        break;
      case "inflate":
        expect(view.getUint16(central + 10, true)).toBe(8);
        expect(view.getUint32(central + 24, true)).toBeGreaterThan(256 * 1024);
        view.setUint32(central + 24, 123, true);
        view.setUint32(22, 123, true);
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
        return Response.json({ ref: "refs/heads/" + branch, object: { type: "commit", sha: remaining % 2 ? mergeBase : base } });
      }
      const pull = {
        number: 7, state: "open", head: { sha: head, repo: payload.repository },
        base: { ref: options.baseRef ?? branch, sha: mergeBase, repo: payload.repository },
      };
      if (path === "/pulls/7") {
        const sha = ++reads === options.moveOn ? "b".repeat(40) : head;
        const ref = options.retarget && reads > 1 ? "other" : pull.base.ref;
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
      if (path === "/actions/runs/42/attempts/2/jobs") {
        const jobs = [{ conclusion: options.job ?? "success", steps: options.steps ?? [step] }];
        if (options.secondJob) return Response.json({ total_count: 2, jobs: url.search.includes("page=2") ? [{ conclusion: "success", steps: [step] }] : jobs });
        return Response.json({ total_count: jobs.length, jobs });
      }
      if (path === "/actions/runs/42/artifacts") {
        const artifacts = options.duplicateArtifact ? [artifact, { ...artifact, id: 34 }] : [artifact];
        return Response.json({ total_count: artifacts.length, artifacts });
      }
      if (path === "/actions/artifacts/33/zip") return options.gone ? new Response("", { status: 410 }) : new Response(zip);
      if (decodeURIComponent(path) === "/users/trunkr-review[bot]") return Response.json({ id: 999, login: "trunkr-review[bot]", type: "Bot" });
      if (path === "/graphql") {
        const nodes = history.map((comment, i) => ({ ...comment, fullDatabaseId: i + 1, editor: null, lastEditedAt: null }));
        return Response.json({ data: { repository: { pullRequest: { comments: { nodes, pageInfo: { hasNextPage: false } } } } } });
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
        ...(options.pin && { TRUNKR_VERIFY_BASE_BRANCH: options.pin }),
        TRUNKR_SETUP_PATHS: "package.json\nscripts/verify/**",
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
  for (const options of [{ extra: workflow }, { baseOnly: "scripts/verify/run" }]) {
    const body = await failure(options, "setup differs from base");
    expect(body).toContain(options.extra ?? options.baseOnly);
  }
}, subprocessTimeout);

test("only a single successful Run verify command in a successful job can pass, even across pages", async () => {
  await failure({ steps: [{ ...step, name: step.name + " " }] }, "step missing");
  await failure({ secondJob: true }, "several steps");
  await failure({ job: "failure" }, "job failed");
  const forged = await failure({ steps: [{ ...step, conclusion: "failure" }], job: "failure" }, "step failed");
  expect(forged).toContain("disagrees");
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

async function skipped(options: Options) {
  const result = await verify(options);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Skipped");
  expect(result.comments).toEqual([]);
  expect(result.checks).toEqual([]);
  return result;
}

test("a stale head at discovery or just before publication leaves no check or comment", async () => {
  for (const moveOn of [1, 2]) await skipped({ moveOn });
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

for (const damage of ["parent", "inflate", "crc", "encrypted", "localEncrypted", "truncated"] as const) {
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

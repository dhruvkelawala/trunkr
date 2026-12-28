import { expect, test } from "bun:test";
import { chmod } from "node:fs/promises";
import { makeRepo, run, subprocessTimeout, tempDir, testEnv, trunkrHome } from "./support.ts";

const cli = `${trunkrHome}/bin/trunkr`;
const repo = "octo/counter";

test("enroll sets the variable, dispatches on the default branch and waits for that exact run", async () => {
  const checkout = await makeRepo();
  await checkout.git("remote", "set-url", "origin", "git@github.com:octo/counter.git");
  const dir = await tempDir();
  await Bun.write(`${dir}/gh`, `#!/bin/bash
set -eu
echo "$*" >> "$LOG"
case "$*" in
  'api repos/octo/counter') echo '{"default_branch":"trunk"}' ;;
  'variable set TRUNKR_PUSH_ENROLLED --body true --repo octo/counter') exit 0 ;;
  'api repos/octo/counter/actions/workflows/trunkr-push.yml/dispatches -H X-GitHub-Api-Version: 2026-03-10 --input -')
    cat > "$BODY"; echo '{"workflow_run_id":81}' ;;
  'api repos/octo/counter/actions/runs/81')
    if [[ "$RESULT" == success && ! -e "$WAITED" ]]; then
      touch "$WAITED"; echo '{"status":"queued"}'
    else
      echo '{"status":"completed","run_number":7,"conclusion":"'"$RESULT"'"}'
    fi ;;
  'api repos/octo/counter/actions/workflows/trunkr-push.yml/runs?branch=trunk&event=push&per_page=1')
    if [[ "$MANUAL" == true ]]; then echo '{"workflow_runs":[]}'
    else echo '{"workflow_runs":[{"run_number":8,"event":"push","head_branch":"trunk"}]}'; fi ;;
  *) exit 12 ;;
esac
`);
  await chmod(`${dir}/gh`, 0o755);
  for (const scenario of ["success", "cancelled", "manual", "failure"]) {
    const conclusion = scenario === "manual" ? "cancelled" : scenario;
    const reset = scenario === "cancelled";
    const env = {
      ...testEnv, PATH: `${dir}:${testEnv.PATH}`, RESULT: conclusion, MANUAL: String(scenario === "manual"), LOG: `${dir}/${scenario}`,
      BODY: `${dir}/body`, WAITED: `${dir}/waited`,
    };
    const result = await run([cli, "enroll", ...(reset ? ["--reset"] : [])], { cwd: checkout.dir, env, allowFailure: true });
    expect(result.code).toBe(conclusion === "success" ? 0 : 1);
    expect(await Bun.file(env.BODY).json()).toEqual({ ref: "trunk", inputs: { enroll: true, ...(reset ? { reset: true } : {}) } });
    const calls = (await Bun.file(env.LOG).text()).trim().split("\n");
    expect(calls[1]).toContain("variable set TRUNKR_PUSH_ENROLLED");
    expect(calls[2]).toContain("/dispatches");
    expect(calls.filter(call => call.endsWith("/runs/81")).length).toBe(conclusion === "success" ? 2 : 1);
    expect(result.stdout).toContain("https://github.com/octo/counter/actions/runs/81");
    if (reset) expect(result.stderr).toContain("newer push may have replaced");
    if (scenario === "manual") {
      expect(result.stderr).toContain("cancelled");
      expect(result.stderr).not.toContain("newer push");
    }
    if (conclusion === "failure") expect(result.stderr).toContain("failure");
  }
}, subprocessTimeout);

test("a dispatch writes a neutral baseline and issue through the CLI with a fake GitHub and local git", async () => {
  const checkout = await makeRepo();
  const head = (await checkout.git("rev-parse", "main")).trim();
  const dir = await tempDir();
  const event = { ref: "refs/heads/main", repository: { full_name: repo, default_branch: "main" }, sender: { type: "User" } };
  const requests: string[] = [];
  const checks: object[] = [];
  const issues: object[] = [];
  const page = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    requests.push(path);
    if (path === "/apps/github-actions") return Response.json({ slug: "github-actions", id: 42 });
    if (path === "/users/github-actions%5Bbot%5D") return Response.json({ type: "Bot", login: "github-actions[bot]", id: 18 });
    if (path === "/apps/counter-ci") return Response.json({ slug: "counter-ci", id: 31 });
    if (path === "/users/counter-ci%5Bbot%5D") return Response.json({ type: "Bot", login: "counter-ci[bot]", id: 17 });
    if (path === "/graphql") {
      const { query, variables } = await request.json();
      if (query.includes("createCheckRun")) {
        checks.push(variables.input);
        return Response.json({ data: { createCheckRun: { checkRun: { id: "check" } } } });
      }
      if (query.includes("checkSuites") && ![31, 42].includes(variables.app)) return new Response("wrong identity", { status: 400 });
      return Response.json({ data: { repository: { id: "repo", issues: page, c0: { oid: head, checkSuites: page } } } });
    }
    if (path === "/repos/octo/counter/issues") {
      issues.push(await request.json());
      return Response.json({ number: 7 });
    }
    return new Response("unexpected", { status: 400 });
  } });
  try {
    const api = `http://127.0.0.1:${server.port}`;
    await checkout.git("config", `url.${checkout.dir}/../origin.insteadOf`, `${api}/${repo}.git`);
    const env = {
      ...testEnv, HOME: dir, GITHUB_EVENT_PATH: `${dir}/event.json`, GITHUB_STEP_SUMMARY: `${dir}/summary.md`,
      GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: event.ref, GITHUB_REPOSITORY: repo,
      GITHUB_RUN_ID: "234", GITHUB_RUN_ATTEMPT: "2", GITHUB_API_URL: api, GITHUB_SERVER_URL: api,
      GITHUB_TOKEN: "fixture-token", TRUNKR_APP_SLUG: "counter-ci", TRUNKR_ENROLL: "true", TRUNKR_ENROLLED: "true",
    };
    await Bun.write(env.GITHUB_EVENT_PATH, JSON.stringify({ ...event, inputs: { enroll: "true" } }));
    const invoke = (extra = {}) => run([cli, "review-push"], { cwd: checkout.dir, env: { ...env, ...extra } });
    const result = await invoke();
    expect(result.stderr).toBe("");
    expect(await Bun.file(env.GITHUB_STEP_SUMMARY).text()).toContain("baseline");
    expect(checks.length).toBe(1);
    expect(checks[0]).toMatchObject({ headSha: head, conclusion: "NEUTRAL", status: "COMPLETED" });
    expect(issues.length).toBe(1);
    expect(JSON.stringify(issues)).toContain(head);
    expect(await Bun.file(env.GITHUB_STEP_SUMMARY).text()).toContain("counter-ci[bot]");
    await Bun.write(env.GITHUB_STEP_SUMMARY, "");
    expect((await invoke({ TRUNKR_APP_SLUG: "" })).stderr).toBe("");
    expect(await Bun.file(env.GITHUB_STEP_SUMMARY).text()).toContain("github-actions[bot]");
    expect(checks.length).toBe(2);
    requests.length = 0;
    expect((await invoke({ TRUNKR_SETUP_ERROR: "failed fixture-token" })).stderr).toContain("failed [redacted]");
    const address = { TRUNKR_MODEL_URL: "https://model.example.invalid:8445/v1", TRUNKR_SETUP_ERROR: "no route to model.example.invalid" };
    expect((await invoke({ ...address, TRUNKR_HIDE_MODEL_URL: "true" })).stderr).toContain("no route to [redacted]");
    expect((await invoke(address)).stderr).toContain("no route to model.example.invalid");
    for (const extra of [{ GITHUB_REF: "refs/heads/other" }, { TRUNKR_ENABLED: "false" }]) {
      expect((await invoke(extra)).stderr).toContain("disabled");
    }
    await Bun.write(env.GITHUB_EVENT_PATH, JSON.stringify({ ...event, deleted: false }));
    expect((await invoke({ GITHUB_EVENT_NAME: "push", TRUNKR_ENROLLED: "" })).stdout).toContain("not enrolled");
    expect(requests).toEqual([]);
  } finally {
    server.stop(true);
  }
}, subprocessTimeout);

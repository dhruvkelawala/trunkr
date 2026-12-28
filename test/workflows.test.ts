import { describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, symlink } from "node:fs/promises";
import { readEvidence, zipLimit } from "../src/verdict-evidence.ts";
import { makeRepo, run, subprocessTimeout, tempDir, testEnv } from "./support.ts";

type Step = { uses?: string; run?: string; if?: string; name?: string; id?: string; "continue-on-error"?: boolean; "working-directory"?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Job = { "runs-on"?: unknown; if?: string; steps?: Step[]; uses?: string; permissions?: object; concurrency?: object };
type Workflow = { on?: unknown; jobs?: Record<string, Job> };
type CompositeAction = { runs: { using: string; steps: Step[] } };

const root = `${import.meta.dir}/..`;
const workflowDir = `${root}/.github/workflows`;
const trunkrAction = /^dhruvkelawala\/trunkr(?:\/(?:triage|verdict|verify-config))?@v0\.0\.\d+$/;

async function loadAction(file = "action.yml"): Promise<CompositeAction> {
  return Bun.YAML.parse(await Bun.file(`${root}/${file}`).text()) as CompositeAction;
}

async function loadWorkflows(): Promise<Array<{ file: string; workflow: Workflow }>> {
  const files = await Array.fromAsync(new Bun.Glob("*.{yml,yaml}").scan({ cwd: workflowDir, onlyFiles: true })).catch(
    () => [] as string[],
  );
  return Promise.all(
    files.sort().map(async (file) => ({
      file,
      workflow: Bun.YAML.parse(await Bun.file(`${workflowDir}/${file}`).text()) as Workflow,
    })),
  );
}

function steps(workflow: Workflow): Step[] {
  return Object.values(workflow.jobs ?? {}).flatMap((job) => job.steps ?? []);
}

function usesRefs(workflow: Workflow): string[] {
  const jobLevel = Object.values(workflow.jobs ?? {}).flatMap((job) => (job.uses ? [job.uses] : []));
  return [...jobLevel, ...steps(workflow).flatMap((step) => (step.uses ? [step.uses] : []))];
}

async function actionsByFile(): Promise<{ file: string; refs: string[] }[]> {
  const files = (await loadWorkflows()).map(({ file, workflow }) => ({ file, refs: usesRefs(workflow) }));
  for (const file of ["action.yml", "triage/action.yml", "verdict/action.yml", "verify-config/action.yml"]) {
    const action = await loadAction(file);
    files.push({ file, refs: action.runs.steps.flatMap(({ uses }) => uses ? [uses] : []) });
  }
  return files;
}

describe("every workflow", () => {
  test("pins each third-party action to a full commit SHA", async () => {
    const unpinned = (await actionsByFile()).flatMap(({ file, refs }) =>
      refs
        .filter((ref) => !ref.startsWith("./") && !trunkrAction.test(ref) && !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(ref))
        .map((ref) => `${file}: ${ref}`),
    );
    expect(unpinned).toEqual([]);
  });

  test("checks out with persist-credentials: false", async () => {
    const leaky = (await loadWorkflows()).flatMap(({ file, workflow }) =>
      steps(workflow)
        .filter((step) => step.uses?.startsWith("actions/checkout@") && step.with?.["persist-credentials"] !== false)
        .map((step) => `${file}: ${step.uses}`),
    );
    expect(leaky).toEqual([]);
  });

  test("uses no setup-bun and no Actions cache", async () => {
    const banned = (await actionsByFile()).flatMap(({ file, refs }) =>
      refs
        .filter((ref) => /^(oven-sh\/setup-bun|actions\/cache)[@/]/.test(ref))
        .map((ref) => `${file}: ${ref}`),
    );
    expect(banned).toEqual([]);
    const allSteps = (await loadWorkflows()).flatMap(({ workflow }) => steps(workflow));
    const tailscale = [...allSteps, ...(await loadAction()).runs.steps].filter(({ uses }) => uses?.startsWith("tailscale/github-action@"));
    expect(tailscale.length > 0).toBe(true);
    for (const step of tailscale) expect(step.with?.["use-cache"]).toBe("false");
  });
});

describe("project CI", () => {
  async function ci(): Promise<Workflow> {
    const found = (await loadWorkflows()).find(({ file }) => file === "ci.yml");
    return found?.workflow ?? {};
  }

  test("runs on every push and on demand, never on pull requests", async () => {
    const on = (await ci()).on as Record<string, { branches?: string[] } | null> | undefined;
    expect(Object.keys(on ?? {}).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(on?.push?.branches).toBe(undefined);
    // The evidence branch is an orphan of captures, with nothing to check.
    expect((on?.push as { "branches-ignore"?: string[] } | null)?.["branches-ignore"]).toEqual(["evidence"]);
    expect((on?.push as { tags?: string[] } | null)?.tags).toContain("v0.0.*");
  });

  test("cancels an older run in progress only off main", async () => {
    const concurrency = (await ci()) as Workflow & { concurrency?: { group?: string; "cancel-in-progress"?: unknown } };
    // A per-commit group on main, so a waiting run on main is never replaced by a newer one either.
    expect(concurrency.concurrency?.group).toBe("ci-${{ github.ref }}-${{ github.ref == 'refs/heads/main' && github.sha || 'latest' }}");
    expect(concurrency.concurrency?.["cancel-in-progress"]).toBe("${{ github.ref != 'refs/heads/main' }}");
  });

  test("takes runs-on from vars.CI_RUNS_ON, falling back to ubuntu-latest", async () => {
    const runsOn = Object.values((await ci()).jobs ?? {}).map((job) => job["runs-on"]);
    expect(runsOn.length > 0).toBe(true);
    for (const value of runsOn) expect(value).toBe("${{ vars.CI_RUNS_ON || 'ubuntu-latest' }}");
  });

  test("runs bun test, tsc, actionlint, zizmor and shellcheck", async () => {
    const commands = steps(await ci())
      .flatMap((step) => (step.run ? [step.run] : []))
      .join("\n");
    expect(commands).toMatch(/\bbun run test\b/);
    expect(commands).toMatch(/\bbun run typecheck\b/);
    expect(commands).toMatch(/^actionlint\b/m);
    expect(commands).toMatch(/^zizmor\b.*\baction\.yml\b/m);
    expect(commands).toMatch(/\bshellcheck\b/);
    expect(commands).toContain("bun test ./.agents/skills/verify-trunkr/scripts/verify.test.ts");
  });

  test("installs Bun through the checksum-checking install script", async () => {
    const commands = steps(await ci()).flatMap((step) => (step.run ? [step.run] : []));
    expect(commands.some((run) => run.startsWith("ci/install-tools.sh "))).toBe(true);
    const script = await Bun.file(`${root}/ci/install-tools.sh`)
      .text()
      .catch(() => "");
    expect(script).toMatch(/sha256sum --check --strict/);
    expect(script).toMatch(/^bun_version=1\.4\.\d+$/m);
    expect(script).toContain("https://github.com/oven-sh/bun/releases/download/bun-v${bun_version}/");
  });
});

test("both review workflows pass optional Pi verifier settings through the action", async () => {
  const files = await loadWorkflows();
  const action = await loadAction() as CompositeAction & { inputs: Record<string, unknown> };
  const env = action.runs.steps.find(step => step.env?.TRUNKR_MODEL)?.env;
  for (const file of ["review-pr.yml", "review-push.yml"]) {
    const workflow = files.find(entry => entry.file === file)!.workflow;
    const on = workflow.on as { workflow_call: { inputs: Record<string, unknown> } };
    const args = steps(workflow).find(step => step.uses?.startsWith("dhruvkelawala/trunkr@"))?.with;
    for (const input of ["review-fallback-model", "review-fallback-effort", "verify-model", "verify-fallback-model", "verify-effort"]) {
      const value = input === "verify-effort" ? "medium" : "";
      expect(on.workflow_call.inputs[input]).toMatchObject({ type: "string", default: value });
      expect(action.inputs[input]).toMatchObject({ default: value });
      expect(args?.[input]).toBe("${{ inputs." + input + " }}");
      expect(env?.["TRUNKR_" + input.toUpperCase().replaceAll("-", "_")]).toBe(args?.[input]);
    }
  }
});

describe("reusable PR review", () => {
  async function review() {
    const workflow = (await loadWorkflows()).find(({ file }) => file === "review-pr.yml")?.workflow;
    if (!workflow) throw new Error("review-pr.yml is missing");
    const job = workflow.jobs?.review;
    if (!job) throw new Error("review-pr.yml needs a PR review job");
    return { workflow, job };
  }

  test("PR rebase review defaults to full and passes the mode and action ref through env", async () => {
    const { workflow, job } = await review();
    const on = workflow.on as { workflow_call: { inputs: Record<string, unknown> } };
    expect(on.workflow_call.inputs["rebase-review"]).toMatchObject({ type: "string", default: "full" });
    expect(job.steps?.find(step => step.id === "trunkr")?.with?.["rebase-review"]).toBe("${{ inputs.rebase-review }}");
    const action = await loadAction() as CompositeAction & { inputs: Record<string, unknown> };
    expect(action.inputs["rebase-review"]).toMatchObject({ default: "full" });
    expect(action.runs.steps.find(step => step.env?.TRUNKR_MODEL)?.env).toMatchObject({
      TRUNKR_REBASE_REVIEW: "${{ inputs.rebase-review }}", TRUNKR_VERSION: "${{ github.action_ref }}",
    });
  });

  test("triage defaults off and requests issue reads only on the opted-in App token", async () => {
    const { workflow, job } = await review();
    const on = workflow.on as { workflow_call: { inputs: Record<string, unknown> } };
    expect(on.workflow_call.inputs["triage-state"]).toMatchObject({ type: "boolean", default: false });
    expect(job.steps?.find(step => step.id === "app")?.with?.["permission-issues"]).toBe("${{ inputs.triage-state && 'read' || '' }}");
    expect(job.steps?.find(step => step.id === "trunkr")?.with?.["triage-state"]).toBe("${{ inputs.triage-state }}");
    const action = await loadAction() as CompositeAction & { inputs: Record<string, unknown> };
    expect(action.inputs["triage-state"]).toMatchObject({ default: "false" });
    expect(action.runs.steps.find(step => step.env?.TRUNKR_MODEL)?.env?.TRUNKR_TRIAGE_STATE).toBe("${{ inputs.triage-state }}");
  });

  test("admits eligible PR events only, before checkout or concurrency", async () => {
    const { job } = await review();
    const expression = job.if?.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, "");
    const eligible = new Function("github", "vars", "inputs", `return Boolean(${expression})`) as (...args: object[]) => boolean;
    const repo = { full_name: "octo/app" };
    const user = { type: "User", login: "contributor" };
    const bot = { type: "Bot", login: "fixture[bot]" };
    const pull = { number: 7, draft: false, user, head: { repo, sha: "a".repeat(40) }, base: { repo, sha: "b".repeat(40) } };
    const event = { action: "review_requested", number: 7, sender: user, pull_request: pull };
    const github = { event_name: "pull_request", repository: repo.full_name, event };
    const check = (overrides = {}, vars = {}, inputs = { "review-drafts": false }) => eligible({ ...github, ...overrides }, vars, inputs);
    expect(check()).toBe(true);
    expect(check({ event: { ...event, sender: bot } })).toBe(false);
    expect(check({ event: { ...event, pull_request: { ...pull, user: bot } } })).toBe(false);
    expect(check({ event: { ...event, pull_request: { ...pull, head: { ...pull.head, repo: { full_name: "fork/app" } } } } })).toBe(false);
    expect(check({ event: { ...event, pull_request: { ...pull, head: { ...pull.head, repo: null } } } })).toBe(false);
    expect(check({ event_name: "issue_comment", event: { issue: { number: 7, pull_request: {} }, sender: user } })).toBe(false);
    expect(check({ event: { ...event, pull_request: { ...pull, draft: true } } })).toBe(false);
    expect(check({ event: { ...event, pull_request: { ...pull, draft: true } } }, {}, { "review-drafts": true })).toBe(true);
    expect(check({}, { TRUNKR_ENABLED: "false" })).toBe(false);
    expect(job.concurrency).toEqual({ group: "trunkr-pr-${{ github.repository }}-${{ github.event.pull_request.number }}", "cancel-in-progress": true });
  });

  test("warns in the log and summary only for pull_request callers with an App key", async () => {
    const { job } = await review();
    const settings = job.steps?.find(({ id }) => id === "settings");
    if (!settings?.run) throw new Error("review-pr.yml needs a settings step");
    expect(settings.env?.APP_KEY_SET).toBe("${{ secrets.app-private-key != '' }}");
    for (const [event, keySet, idSet, warn] of [
      ["pull_request", "true", "true", true],
      ["pull_request", "true", "false", true],
      ["pull_request", "false", "true", false],
      ["pull_request", "false", "false", false],
      ["push", "true", "true", false],
      ["workflow_dispatch", "true", "true", false],
    ] as const) {
      const cwd = await tempDir();
      const summary = `${cwd}/summary`;
      await Bun.write(summary, "");
      const { stdout, code } = await run(["bash", "-e", "-c", settings.run], {
        cwd,
        allowFailure: keySet !== idSet,
        env: {
          ...testEnv, GITHUB_EVENT_NAME: event, GITHUB_STEP_SUMMARY: summary, GITHUB_ENV: `${cwd}/env`,
          APP_KEY_SET: keySet, APP_ID_SET: idSet, RESOLVE_THREADS: "false", TS_ID_SET: "false", TS_AUDIENCE_SET: "false",
        },
      });
      expect(code).toBe(keySet === idSet ? 0 : 1);
      const message = (await Bun.file(summary).text()).trim();
      if (warn) {
        expect(message).toMatch(/Every writer.*App private key and model key.*trust every writer\.$/);
        expect(stdout.split("\n")).toContain(`::warning::${message}`);
      } else {
        expect(message).toBe("");
        expect(stdout).not.toContain("Every writer");
      }
    }
  }, subprocessTimeout);

  test("checks out the full PR head with least privileges and passes the dry-run input to its same-tag action", async () => {
    const { workflow, job } = await review();
    const on = workflow.on as Record<string, { inputs: Record<string, unknown>; secrets: object }>;
    expect(Object.keys(on)).toEqual(["workflow_call"]);
    expect(job.permissions).toEqual({ contents: "read", "pull-requests": "write", "id-token": "write" });
    expect(job["runs-on"]).toBe("${{ inputs.runs-on }}");
    const inputs = on.workflow_call?.inputs;
    expect(inputs?.["dry-run"]).toMatchObject({ type: "boolean", default: false });
    const checkout = job.steps?.find(({ uses }) => uses?.startsWith("actions/checkout@"));
    expect(checkout?.with).toEqual({ ref: "${{ github.event.pull_request.head.sha }}", "fetch-depth": 0, "persist-credentials": false });
    const action = job.steps?.find(({ uses }) => uses?.startsWith("dhruvkelawala/trunkr@"));
    expect(action?.with?.["dry-run"]).toBe("${{ inputs.dry-run }}");
    expect(action?.with?.["app-slug"]).toBe("${{ steps.app.outputs.app-slug }}");
    expect(action?.uses).toMatch(trunkrAction);
    if (process.env.GITHUB_REF_TYPE === "tag") expect(action?.uses).toBe(`dhruvkelawala/trunkr@${process.env.GITHUB_REF_NAME}`);
    const tailscale = job.steps?.find(({ uses }) => uses?.startsWith("tailscale/github-action@"));
    expect(tailscale?.with).toEqual({ "oauth-client-id": "${{ inputs.ts-client-id }}", audience: "${{ inputs.ts-audience }}", tags: "tag:trunkr-ci", "use-cache": "false" });
  });

  test("a checkout or tailnet failure stays advisory and is passed to the trusted CLI when it can run", async () => {
    const { job } = await review();
    const checkout = job.steps?.find(({ id }) => id === "checkout");
    const tailscale = job.steps?.find(({ id }) => id === "tailnet");
    const trunkr = job.steps?.find(({ id }) => id === "trunkr");
    expect(checkout?.["continue-on-error"]).toBe(true);
    expect(tailscale?.["continue-on-error"]).toBe(true);
    expect(trunkr?.["continue-on-error"]).toBe(true);
    const expression = String(trunkr?.with?.["setup-error"]).replace(/^\$\{\{\s*|\s*\}\}$/g, "");
    const reason = new Function("steps", `return ${expression}`);
    const step = (outcome: string) => ({ outcome });
    expect(reason({ namespaces: step("skipped"), checkout: step("failure"), tailnet: step("skipped") })).toBe("the pull request checkout failed");
    expect(reason({ namespaces: step("success"), checkout: step("success"), tailnet: step("failure") })).toBe("the Tailscale join failed");
    expect(reason({ namespaces: step("skipped"), checkout: step("success"), tailnet: step("success") })).toBe("");
  });

  test("composite installation runs from the trusted action directory with a hostile PR .npmrc in the workspace", async () => {
    const action = await loadAction();
    expect(action.runs.using).toBe("composite");
    const installer = action.runs.steps.find(({ name }) => name === "Install pinned review tools");
    if (!installer?.run) throw new Error("the composite action is missing its install step");
    const runRoot = await tempDir();
    const trusted = `${runRoot}/actions/trunkr`;
    const checkout = `${runRoot}/workspace`;
    for (const dir of [trusted, checkout]) {
      await mkdir(`${dir}/ci`, { recursive: true });
      for (const tool of ["tools", "codex", "pi"]) {
        const file = `${dir}/ci/install-${tool}.sh`;
        await Bun.write(file, '#!/bin/bash\nset -eu\nif [[ -f .npmrc ]]; then cat .npmrc >&2; exit 42; fi\nprintf "%s %s %s\\n" "$PWD" "$0" "${2-}" >> "$INSTALL_LOG"\n');
        await chmod(file, 0o755);
      }
    }
    await Bun.write(`${checkout}/.npmrc`, "registry=https://hostile.invalid/\n");
    const installLog = `${runRoot}/installs`;
    const result = await run(["bash", "-e", "-c", installer.run], {
      cwd: installer["working-directory"] === "${{ github.action_path }}" ? trusted : checkout,
      env: {
        ...testEnv, RUNNER_TEMP: runRoot, GITHUB_WORKSPACE: checkout, INSTALL_LOG: installLog,
        GITHUB_OUTPUT: `${runRoot}/outputs`, GITHUB_ENV: `${runRoot}/env`, GITHUB_PATH: `${runRoot}/path`,
      },
      allowFailure: true,
    });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect((await Bun.file(installLog).text()).trimEnd().split("\n").map((line) => line.trimEnd())).toEqual([
      `${trusted} ci/install-tools.sh bun`,
      `${trusted} ci/install-codex.sh`,
      `${trusted} ci/install-pi.sh`,
    ]);
  }, subprocessTimeout);

  test("the composite runs the trusted CLI and passes --dry-run only when requested", async () => {
    const action = await loadAction();
    const review = action.runs.steps.find(({ env }) => env?.TRUNKR_DRY_RUN === "${{ inputs.dry-run }}");
    if (!review?.run) throw new Error("the composite action does not read its dry-run input");
    expect(review["working-directory"]).toBe("${{ github.action_path }}");
    const tools = await tempDir();
    const workspace = await tempDir();
    await mkdir(`${tools}/bin`, { recursive: true });
    await Bun.write(`${tools}/bin/bun`, '#!/bin/bash\nprintf "%s\\n" "$@"\n');
    await chmod(`${tools}/bin/bun`, 0o755);
    for (const dry of ["true", "false"]) {
      const { stdout } = await run(["bash", "-e", "-c", review.run], {
        cwd: root,
        env: { ...testEnv, TRUNKR_TOOLS_DIR: tools, TRUNKR_DRY_RUN: dry, GITHUB_WORKSPACE: workspace },
      });
      expect(stdout.trim().split("\n")).toEqual([
        "--no-env-file", "--config=/dev/null", "src/cli.ts", "review-pr", "--repo", workspace,
        ...(dry === "true" ? ["--dry-run"] : []),
      ]);
    }
  }, subprocessTimeout);
});

for (const name of ["review-pr.yml", "review-push.yml"]) describe(`${name} keeps a secret model address out of the log`, () => {
  test("the secret wins over the input, which is optional", async () => {
    const workflow = (await loadWorkflows()).find(({ file }) => file === name)?.workflow;
    const call = (workflow?.on as Record<string, { inputs: Record<string, object>; secrets: Record<string, object> }>).workflow_call;
    expect(call?.inputs["model-url"]).toMatchObject({ type: "string", default: "" });
    expect(call?.secrets["model-url"]).toMatchObject({ required: false });
    const action = workflow?.jobs?.review?.steps?.find(({ uses }) => uses?.startsWith("dhruvkelawala/trunkr@"));
    expect(action?.with?.["model-url"]).toBe("${{ secrets.model-url || inputs.model-url }}");
  });

  test("the first step masks the host alone, and tells trunkr to hide the address in its posts", async () => {
    const workflow = (await loadWorkflows()).find(({ file }) => file === name)?.workflow;
    const settings = workflow?.jobs?.review?.steps?.find(({ id }) => id === "settings");
    if (!settings?.run) throw new Error(`${name} needs a settings step`);
    expect(settings.env?.SECRET_MODEL_URL).toBe("${{ secrets.model-url }}");
    for (const [url, masked] of [
      ["https://model.example.invalid:8445/v1", ["::add-mask::model.example.invalid"]],
      ["https://user:pass@model.example.invalid/v1", ["::add-mask::model.example.invalid"]],
      ["", []],
    ] as const) {
      const cwd = await tempDir();
      const { stdout } = await run(["bash", "-e", "-c", settings.run], {
        cwd,
        env: {
          ...testEnv, GITHUB_EVENT_NAME: "push", GITHUB_STEP_SUMMARY: `${cwd}/summary`, GITHUB_ENV: `${cwd}/env`,
          APP_KEY_SET: "false", APP_ID_SET: "false", RESOLVE_THREADS: "false", TS_ID_SET: "false", TS_AUDIENCE_SET: "false",
          SECRET_MODEL_URL: url,
        },
      });
      expect(stdout.split("\n").filter(Boolean)).toEqual([...masked]);
      expect((await Bun.file(`${cwd}/env`).text()).includes("TRUNKR_HIDE_MODEL_URL=true")).toBe(url !== "");
    }
  }, subprocessTimeout);
});

test("the Boat canary measures a full checkout only when dispatched from main", async () => {
  const source = await Bun.file(`${workflowDir}/boat-canary.yml`).text();
  const canary = Bun.YAML.parse(source) as Workflow;
  expect(Object.keys(canary.on ?? {})).toEqual(["workflow_dispatch"]);
  const jobs = Object.values(canary.jobs ?? {});
  expect(jobs.map((job) => job["runs-on"])).toEqual(["boat-small"]);
  expect(jobs[0]?.if).toBe("github.ref == 'refs/heads/main'");
  const checkouts = steps(canary).filter((step) => step.uses?.startsWith("actions/checkout@"));
  expect(checkouts.map((step) => step.with?.["fetch-depth"])).toEqual([0]);
  expect(checkouts[0]?.with?.filter).toBe(undefined);
});

test("the Boat canary exposes its model key only to the real review step", async () => {
  const source = await Bun.file(`${workflowDir}/boat-canary.yml`).text();
  const canary = Bun.YAML.parse(source) as Workflow;
  const key = "${{ secrets.TRUNKR_MODEL_KEY }}";
  expect(source.split("secrets.TRUNKR_MODEL_KEY").length).toBe(2);
  const stepsWithKey = steps(canary).filter((step) => step.env?.TRUNKR_MODEL_KEY === key);
  expect(stepsWithKey.length).toBe(1);
  expect(stepsWithKey[0]?.run).toContain("bin/trunkr review");
});

describe("reusable push review", () => {
  async function push() {
    const workflow = (await loadWorkflows()).find(({ file }) => file === "review-push.yml")?.workflow;
    const job = workflow?.jobs?.review;
    if (!workflow || !job) throw Error("review-push.yml needs a review job");
    return { workflow, job };
  }

  test("only human default-branch pushes and dispatches share the queue", async () => {
    const { job } = await push();
    const eligible = new Function("github", "vars", `return Boolean(${job.if})`);
    const repository = { full_name: "octo/app", default_branch: "trunk" };
    const sender = { login: "human", type: "User" };
    const ref = "refs/heads/trunk";
    const event = { ref, sender, repository, deleted: false, pusher: { name: "human" }, after: "a".repeat(40) };
    const dispatch = { ref, sender, repository, inputs: { enroll: "true", reset: "false" } };
    for (const [event_name, payload] of [["push", event], ["workflow_dispatch", dispatch]] as const) {
      const github = { event_name, event: payload, ref, ref_type: "branch", ref_name: "trunk", repository: repository.full_name };
      expect(eligible(github, {})).toBe(true);
      expect(eligible(github, { TRUNKR_ENABLED: "false" })).toBe(false);
      expect(eligible({ ...github, event_name: "pull_request_target" }, {})).toBe(false);
      expect(eligible({ ...github, event: { ...payload, sender: { type: "Bot" } } }, {})).toBe(false);
      expect(eligible({ ...github, ref: "refs/heads/dev", ref_name: "dev" }, {})).toBe(false);
      expect(eligible({ ...github, ref: "refs/tags/trunk", ref_type: "tag" }, {})).toBe(false);
      if (event_name === "push") expect(eligible({ ...github, event: { ...payload, deleted: true } }, {})).toBe(false);
      else expect(eligible({ ...github, event: { ...payload, inputs: {} } }, {})).toBe(true);
    }
    expect(job.concurrency).toEqual({ group: "trunkr-push-${{ github.repository }}-${{ github.ref }}", "cancel-in-progress": false });
  });

  test("keeps checkout complete, App permissions minimal and setup failures advisory", async () => {
    const { workflow, job } = await push();
    expect(Object.keys(workflow.on ?? {})).toEqual(["workflow_call"]);
    const inputs = (workflow.on as { workflow_call: { inputs: Record<string, unknown> } }).workflow_call.inputs;
    for (const key of ["enroll", "reset"]) expect(inputs[key]).toMatchObject({ type: "boolean", default: false });
    expect(job.permissions).toEqual({ contents: "read", checks: "write", issues: "write", "id-token": "write" });
    expect(job).toMatchObject({ "continue-on-error": true });
    const step = (id: string) => job.steps?.find(item => item.id === id);
    for (const id of ["settings", "checkout", "tailnet", "app", "trunkr"]) expect(step(id)?.["continue-on-error"]).toBe(true);
    expect(step("checkout")?.with).toEqual({ ref: "${{ github.ref }}", "fetch-depth": 0, "persist-credentials": false });
    expect(step("app")?.with).toEqual({
      "client-id": "${{ inputs.app-client-id }}", "private-key": "${{ secrets.app-private-key }}",
      "permission-contents": "read", "permission-checks": "write", "permission-issues": "write",
    });
    expect(step("trunkr")?.with).toMatchObject({
      mode: "push", enroll: "${{ inputs.enroll }}", reset: "${{ inputs.reset }}",
      enrolled: "${{ vars.TRUNKR_PUSH_ENROLLED }}", "app-slug": "${{ steps.app.outputs.app-slug }}",
    });
    expect(step("settings")?.run).not.toContain("Every writer");
  });

  test("all reusable workflows call the same release, and no workflow uses pull_request_target", async () => {
    const files = await loadWorkflows();
    for (const { workflow } of files) expect(Object.keys(workflow.on ?? {})).not.toContain("pull_request_target");
    const tags = ["review-pr.yml", "review-push.yml", "refresh-triage.yml", "verify-run.yml", "verify-post.yml"].flatMap(name => {
      const refs = usesRefs(files.find(({ file }) => file === name)?.workflow ?? {}).filter(ref => trunkrAction.test(ref));
      expect(refs.length).toBe(name === "refresh-triage.yml" ? 2 : 1);
      return refs.map(ref => ref.split("@")[1]);
    });
    expect(new Set(tags).size).toBe(1);
    if (process.env.GITHUB_REF_TYPE === "tag") {
      const examples = await Promise.all((await readdir(root + "/examples")).filter(file => /\.ya?ml$/.test(file)).map(async file =>
        usesRefs(Bun.YAML.parse(await Bun.file(root + "/examples/" + file).text()) as Workflow)));
      // trunkr's own callers (such as trunkr-push.yml) pin a release by SHA and are not part of the release.
      const shipped = (await actionsByFile()).filter(({ file }) => file.endsWith("action.yml") || Object.keys(files.find(found => found.file === file)?.workflow.on ?? {}).includes("workflow_call"));
      const refs = [...examples.flat(), ...shipped.flatMap(file => file.refs)];
      for (const ref of refs.filter(ref => ref.startsWith("dhruvkelawala/trunkr/") || ref.startsWith("dhruvkelawala/trunkr@"))) {
        expect(ref.split("@")[1]).toBe(process.env.GITHUB_REF_NAME);
      }
    }
  });

  test("the caller forwards boolean dispatch inputs, granting exactly the push permissions", async () => {
    const caller = Bun.YAML.parse(await Bun.file(`${root}/examples/trunkr-push.yml`).text()) as Workflow & { permissions: object };
    expect(caller.on).toEqual({ push: { branches: ["main"] }, workflow_dispatch: { inputs: {
      enroll: { type: "boolean", default: false }, reset: { type: "boolean", default: false },
    } } });
    expect(caller.permissions).toEqual((await push()).job.permissions);
    expect(caller.jobs?.review?.uses).toMatch(/^dhruvkelawala\/trunkr\/\.github\/workflows\/review-push\.yml@v0\.0\.\d+$/);
    expect(caller.jobs?.review).toMatchObject({ with: {
      "runs-on": "${{ vars.TRUNKR_RUNS_ON || 'ubuntu-latest' }}",
      enroll: "${{ inputs.enroll || false }}", reset: "${{ inputs.reset || false }}",
      "ts-client-id": "${{ vars.TRUNKR_TS_PUSH_CLIENT_ID }}", "ts-audience": "${{ vars.TRUNKR_TS_PUSH_AUDIENCE }}",
    } });
  });

  test("the composite sends push events to the trusted push CLI", async () => {
    const action = await loadAction();
    const review = action.runs.steps.find(step => step.env?.TRUNKR_MODE === "${{ inputs.mode }}");
    if (!review?.run) throw Error("composite is missing the push command");
    expect(review.env).toMatchObject({ TRUNKR_ENROLLED: "${{ inputs.enrolled }}", TRUNKR_ENROLL: "${{ inputs.enroll }}", TRUNKR_RESET: "${{ inputs.reset }}" });
    const dir = await tempDir();
    await mkdir(`${dir}/bin`, { recursive: true });
    await Bun.write(`${dir}/bin/bun`, '#!/bin/bash\nprintf "%s\\n" "$@"\n');
    await chmod(`${dir}/bin/bun`, 0o755);
    const result = await run(["bash", "-e", "-c", review.run], {
      cwd: root, env: { ...testEnv, TRUNKR_TOOLS_DIR: dir, TRUNKR_MODE: "push", GITHUB_WORKSPACE: dir },
    });
    expect(result.stdout.trim().split("\n")).toEqual(["--no-env-file", "--config=/dev/null", "src/cli.ts", "review-push", "--repo", dir]);
  }, subprocessTimeout);
});

test("triage preflight is read-only and only its positive result admits the serialized writer", async () => {
  const workflow = (await loadWorkflows()).find(({ file }) => file === "refresh-triage.yml")?.workflow;
  const check = workflow?.jobs?.eligibility;
  const job = workflow?.jobs?.refresh;
  if (!workflow || !check || !job) throw Error("missing refresh workflow or eligibility gate");
  expect(Object.keys(workflow.on ?? {})).toEqual(["workflow_call"]);
  const github = { event_name: "issue_comment", event: { issue: { pull_request: {} } } };
  const allowed = new Function("github", "vars", `return Boolean(${check.if})`);
  expect(allowed(github, {})).toBe(true);
  expect(allowed({ ...github, event_name: "pull_request" }, {})).toBe(false);
  expect(allowed({ ...github, event: { issue: {} } }, {})).toBe(false);
  expect(allowed(github, { TRUNKR_ENABLED: "false" })).toBe(false);
  expect(check.permissions).toEqual({ "pull-requests": "read", contents: "read" });
  expect(JSON.stringify(check)).not.toContain("secrets.");
  expect(check.steps?.[0]?.with).toMatchObject({ mode: "check", "github-token": "${{ github.token }}" });
  expect(check).toMatchObject({ outputs: { eligible: "${{ steps.check.outputs.eligible }}" } });
  expect(job).toMatchObject({ needs: "eligibility", if: "needs.eligibility.outputs.eligible == 'true'" });
  expect(job.permissions).toEqual({ contents: "read", "pull-requests": "write", issues: "read" });
  expect(job.concurrency).toEqual({ group: "trunkr-pr-${{ github.repository }}-${{ github.event.issue.number }}", "cancel-in-progress": false });
  expect(job.steps?.find(step => step.id === "app")?.with).toEqual({
    "client-id": "${{ inputs.app-client-id }}", "private-key": "${{ secrets.app-private-key }}",
    "permission-contents": "read", "permission-pull-requests": "write", "permission-issues": "read",
  });
  expect(job.steps?.at(-1)?.with?.mode).toBe("refresh");
  expect(usesRefs(workflow).every(ref => ref.startsWith("dhruvkelawala/trunkr/triage@") || ref.startsWith("actions/create-github-app-token@"))).toBe(true);
  const action = Bun.YAML.parse(await Bun.file(`${root}/triage/action.yml`).text()) as CompositeAction;
  expect(action.runs.steps.every(step => !step.uses && step["working-directory"] === "${{ github.action_path }}/..")).toBe(true);
  expect(JSON.stringify([workflow, action])).not.toMatch(/checkout|model-key|review-pr|install-codex|install-pi|GITHUB_WORKSPACE/);
  const caller = Bun.YAML.parse(await Bun.file(`${root}/examples/trunkr-refresh-triage.yml`).text()) as Workflow & { permissions: object };
  expect(caller.on).toEqual({ issue_comment: { types: ["created", "edited", "deleted"] } });
  expect(caller.permissions).toEqual(job.permissions);
  expect(caller.jobs?.refresh?.uses).toMatch(/^dhruvkelawala\/trunkr\/\.github\/workflows\/refresh-triage\.yml@v0\.0\.\d+$/);
});

describe("opt-in PR verification", () => {
  async function verifier(file: string) {
    const workflow = (await loadWorkflows()).find(item => item.file === file)?.workflow;
    const jobs = Object.values(workflow?.jobs ?? {});
    if (!workflow || jobs.length !== 1 || !jobs[0]) throw Error(file + " needs one job");
    expect(Object.keys(workflow.on ?? {})).toEqual(["workflow_call"]);
    expect(JSON.stringify(workflow)).not.toMatch(/verify-command|setup-paths|evidence-paths/);
    return { workflow, job: jobs[0] };
  }

  test("only the read-only job runs the PR command and it always uploads evidence", async () => {
    const { workflow, job } = await verifier("verify-run.yml");
    expect(JSON.stringify(workflow)).not.toMatch(/secrets|create-github-app-token|tailscale|app-token|actions\/cache/i);
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job).not.toMatchObject({ "continue-on-error": true });
    const enabled = new Function("github", "vars", `return Boolean(${job.if})`);
    const check = (repo = "octo/app", ref = "main") => enabled({
      event_name: "pull_request", repository: "octo/app", event: { repository: { default_branch: "main" },
        pull_request: { head: { repo: { full_name: repo } }, base: { ref } } },
    }, {});
    expect(check()).toBe(true);
    expect(check("fork/app")).toBe(false);
    expect(check("octo/app", "other")).toBe(false);
    const [base, config, head, command] = steps(workflow);
    expect(base?.uses).toMatch(/^actions\/checkout@/);
    expect(base?.with).toMatchObject({ ref: "refs/heads/${{ github.event.repository.default_branch }}", "persist-credentials": false });
    expect(config?.uses).toMatch(/^dhruvkelawala\/trunkr\/verify-config@v0\.0\.\d+$/);
    expect(config?.id).toBe("config");
    expect(head?.uses).toMatch(/^actions\/checkout@/);
    expect(head?.with).toEqual({ ref: "${{ github.event.pull_request.head.sha }}", "persist-credentials": false, "fetch-depth": 0 });
    expect(command?.name).toBe("Run verify command (base ${{ steps.config.outputs.base }})");
    const commands = steps(workflow).filter(step => step.id === "verify");
    expect(commands.length).toBe(1);
    expect(commands[0]?.["continue-on-error"]).toBe(undefined);
    expect(commands[0]?.env?.VERIFY_COMMAND).toBe("${{ steps.config.outputs.command }}");
    expect(commands[0]?.run).not.toContain("${{");
    expect(steps(workflow).find(step => step.id === "evidence")?.env).toMatchObject({
      VERIFY_COMMAND: "${{ steps.config.outputs.command }}", EVIDENCE_PATHS: "${{ steps.config.outputs.evidence }}",
      BASE_SHA: "${{ steps.config.outputs.base }}",
    });
    // A newer push cancels this run, whose evidence nobody can use.
    expect(workflow.jobs?.verify).toMatchObject({ concurrency: {
      group: "trunkr-verify-${{ github.repository }}-${{ github.event.pull_request.number }}-${{ github.run_attempt == '1' && 'initial' || format('rerun-{0}', github.run_id) }}", "cancel-in-progress": true,
    } });
    expect(steps(workflow).find(step => step.id === "evidence")?.if).toBe("${{ !cancelled() }}");
    expect(steps(workflow).find(step => step.uses?.startsWith("actions/upload-artifact@"))).toMatchObject({
      if: "${{ !cancelled() }}", with: { name: "trunkr-verify-evidence", path: "${{ steps.evidence.outputs.directory }}" },
    });
  });

  test("the pinned action reads only the committed default config and passes multiline values as data", async () => {
    const action = await loadAction("verify-config/action.yml");
    expect(action.runs.steps[0]?.["working-directory"]).toBe("${{ github.action_path }}/..");
    expect(action.runs.steps[0]?.run).toContain('--no-env-file --config=/dev/null src/verify-config.ts "$GITHUB_WORKSPACE"');
    const path = ".trunkr/config.json";
    const command = "npm ci\nnpm test\n# ${{ never interpolated }}";
    const repo = await makeRepo({ [path]: JSON.stringify({ verify: { command, evidencePaths: ["reports/**", "a.xml"] } }) });
    const base = (await repo.git("rev-parse", "HEAD")).trim();
    await repo.write(path, "{}");
    const invoke = (dir: string) => run([process.execPath, "--no-env-file", "--config=/dev/null", "src/verify-config.ts", dir],
      { cwd: root, env: { ...testEnv, GITHUB_OUTPUT: dir + "/outputs" }, allowFailure: true });
    expect((await invoke(repo.dir)).code).toBe(0);
    const output = await Bun.file(repo.dir + "/outputs").text();
    expect(output).toContain("base=" + base + "\n");
    expect(output).toContain("\n" + command + "\n");
    expect(output).toContain("\nreports/**\na.xml\n");
    for (const verify of [null, {}, { command: "  " }, { command: true }, { command, setupPaths: "bad" },
      { command, evidencePaths: [1] }, { command, evidencePaths: ["../outside"] }]) {
      const bad = await makeRepo(verify ? { [path]: JSON.stringify({ verify }) } : undefined);
      expect((await invoke(bad.dir)).code).not.toBe(0);
    }
  }, subprocessTimeout);

  test("Bash propagates failures through tee and the staged ZIP passes the actual verdict reader", async () => {
    const { workflow } = await verifier("verify-run.yml");
    const verify = steps(workflow).find(step => step.id === "verify");
    const evidence = steps(workflow).find(step => step.id === "evidence");
    if (!verify?.run || !evidence?.run) throw Error("missing verification scripts");
    const head = "a".repeat(40), base = "b".repeat(40);
    for (const [command, code] of [
      ["printf 'ok\\n'", 0],
      ["head -c 70000 /dev/zero; echo failure >&2; (exit 42) | cat; echo unreachable", 42],
    ] as const) {
      const dir = await tempDir();
      const cwd = dir + "/checkout";
      await mkdir(cwd + "/reports", { recursive: true });
      await Bun.write(cwd + "/json.py", "raise RuntimeError('workspace import')");
      await Bun.write(cwd + "/reports/result.txt", "report");
      await Bun.write(cwd + "/reports/evidence.json", "duplicate");
      await symlink(dir + "/outputs", cwd + "/reports/link");
      await run(["truncate", "-s", "4M", "first.bin", "second.bin"], { cwd });
      const env = { ...testEnv, RUNNER_TEMP: dir, GITHUB_OUTPUT: dir + "/outputs", VERIFY_COMMAND: command };
      const result = await run(["bash", "-eo", "pipefail", "-c", verify.run], { cwd, env, allowFailure: true });
      expect(result.code).toBe(code);
      const outputs = Object.fromEntries((await Bun.file(env.GITHUB_OUTPUT).text()).trim().split("\n").map(line => line.split("=")));
      await run(["bash", "-eo", "pipefail", "-c", evidence.run], { cwd, env: {
        ...env, HEAD_SHA: head, BASE_SHA: base, EVIDENCE_PATHS: "reports/*\nreports/result.txt\n../outputs\nfirst.bin\nsecond.bin",
        STARTED_AT: outputs.started, FINISHED_AT: outputs.finished, EXIT_CODE: outputs.exit_code,
      } });
      const directory = (await Bun.file(env.GITHUB_OUTPUT).text()).split("\n").find(line => line.startsWith("directory="));
      if (!directory) throw Error("missing evidence directory");
      const staged = directory.slice("directory=".length);
      expect((await readdir(staged)).sort()).toEqual(["evidence.json", "first.bin", "reports"]);
      expect(await readdir(staged + "/reports")).toEqual(["result.txt"]);
      await run(["python3", "-I", "-m", "zipfile", "-c", "../evidence.zip", "evidence.json", "first.bin", "reports"], { cwd: staged });
      const zip = await Bun.file(dir + "/evidence.zip").bytes();
      expect(zip.length).toBeLessThan(zipLimit);
      const artifact = { id: 1, name: "trunkr-verify-evidence", expired: false, size_in_bytes: zip.length,
        workflow_run: { id: 2, head_sha: head }, digest: new Bun.CryptoHasher("sha256").update(zip).digest("hex") };
      const parsed = await readEvidence([artifact], 2, head, async () => zip);
      expect(parsed?.data).toMatchObject({ head, base, command, exitCode: code });
      expect(parsed?.data.logTail).toMatch(code ? /failure\n$/ : /^ok\n$/);
    }
  }, subprocessTimeout);

  test("only the default branch and pinned verdict action receive the posting job's permissions", async () => {
    const { workflow, job } = await verifier("verify-post.yml");
    const enabled = new Function("github", "vars", "inputs", `return Boolean(${job.if})`);
    const repo = "octo/app";
    const path = ".github/workflows/trunkr-verify.yml";
    const trigger = { event: "pull_request", head_repository: { full_name: repo }, path, conclusion: "success" };
    const github = { event_name: "workflow_run", repository: repo, event: { action: "completed", workflow_run: trigger } };
    const check = (run = {}, vars = {}) => enabled({
      ...github, event: { ...github.event, workflow_run: { ...trigger, ...run } },
    }, vars, { "verify-workflow-path": path });
    expect(check()).toBe(true);
    expect(check({ conclusion: "failure" })).toBe(true);
    expect(check({ conclusion: "cancelled" })).toBe(false);
    expect(check({ event: "push" })).toBe(false);
    expect(check({ head_repository: { full_name: "fork/app" } })).toBe(false);
    expect(check({ path: ".github/workflows/other.yml" })).toBe(false);
    expect(check({}, { TRUNKR_ENABLED: "false" })).toBe(false);
    expect(job.concurrency).toEqual({
      group: "trunkr-verdict-${{ github.repository }}-${{ github.event.workflow_run.head_sha }}", "cancel-in-progress": false,
    });
    expect(job.permissions).toEqual({ actions: "read", contents: "read" });
    const [checkout, app, identity, verdict] = steps(workflow);
    expect(steps(workflow).length).toBe(4);
    expect(identity?.if).toBe("steps.app.outputs.app-slug != inputs.app-slug");
    expect(identity?.run).toContain("exit 1");
    expect(checkout?.uses).toMatch(/^actions\/checkout@/);
    expect(checkout?.with).toEqual({ ref: "refs/heads/${{ github.event.repository.default_branch }}", "fetch-depth": 0, "persist-credentials": false });
    expect(app?.uses).toMatch(/^actions\/create-github-app-token@/);
    expect(app?.with).toEqual({
      "client-id": "${{ inputs.app-client-id }}", "private-key": "${{ secrets.app-private-key }}",
      "permission-pull-requests": "write", "permission-checks": "write",
    });
    expect(verdict?.uses).toMatch(/^dhruvkelawala\/trunkr\/verdict@v0\.0\.\d+$/);
    expect(verdict?.env).toEqual({
      TRUNKR_TRY_VERIFY: "1", GITHUB_TOKEN: "${{ github.token }}", TRUNKR_APP_TOKEN: "${{ steps.app.outputs.token }}",
      TRUNKR_APP_SLUG: "${{ steps.app.outputs.app-slug }}", TRUNKR_CHECK_NAME: "${{ inputs.check-name }}",
      TRUNKR_VERIFY_WORKFLOW_PATH: "${{ inputs.verify-workflow-path }}",
      TRUNKR_VERIFY_BASE_BRANCH: "${{ github.event.repository.default_branch }}",
      TRUNKR_RUNS_ON_VAR: "${{ vars.TRUNKR_RUNS_ON }}",
    });
    expect(verdict?.if).toBe(undefined);
    const action = await loadAction("verdict/action.yml");
    expect(action.runs.steps.length).toBe(1);
    expect(action.runs.steps[0]?.["working-directory"]).toBe("${{ github.action_path }}/..");
    expect(action.runs.steps[0]?.run).toContain('--no-env-file --config=/dev/null src/cli.ts verdict --repo "$GITHUB_WORKSPACE"');
  });

  test("the completed workflow trigger matches the PR caller and neither caller adds permissions", async () => {
    const example = async (name: string) => Bun.YAML.parse(await Bun.file(`${root}/examples/trunkr-${name}.yml`).text()) as Workflow & { name: string; permissions: object };
    const verify = await example("verify"), verdict = await example("verdict");
    expect(JSON.stringify([verify, verdict])).not.toMatch(/verify-command|setup-paths|evidence-paths/);
    expect(verify.name).toBe("trunkr verify");
    expect(verify.on).toEqual({ pull_request: { types: ["opened", "synchronize", "reopened", "ready_for_review"] } });
    expect(JSON.stringify(verify)).not.toContain("secrets");
    expect(verdict.on).toEqual({ workflow_run: { workflows: [verify.name], types: ["completed"] } });
    expect(verify.permissions).toEqual((await verifier("verify-run.yml")).job.permissions);
    expect(verdict.permissions).toEqual((await verifier("verify-post.yml")).job.permissions);
    expect(verify.jobs?.verify?.uses).toMatch(/^dhruvkelawala\/trunkr\/\.github\/workflows\/verify-run\.yml@v0\.0\.\d+$/);
    expect(verdict.jobs?.verdict?.uses).toBe(verify.jobs?.verify?.uses?.replace("verify-run", "verify-post"));
  });
});

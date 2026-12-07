import { describe, expect, test } from "bun:test";

type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Job = { "runs-on"?: unknown; if?: string; steps?: Step[]; uses?: string };
type Workflow = { on?: unknown; jobs?: Record<string, Job> };

const root = `${import.meta.dir}/..`;
const workflowDir = `${root}/.github/workflows`;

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

describe("every workflow", () => {
  test("pins each third-party action to a full commit SHA", async () => {
    const unpinned = (await loadWorkflows()).flatMap(({ file, workflow }) =>
      usesRefs(workflow)
        .filter((ref) => !ref.startsWith("./") && !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(ref))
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
    const banned = (await loadWorkflows()).flatMap(({ file, workflow }) =>
      usesRefs(workflow)
        .filter((ref) => /^(oven-sh\/setup-bun|actions\/cache)[@/]/.test(ref))
        .map((ref) => `${file}: ${ref}`),
    );
    expect(banned).toEqual([]);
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
    expect(commands).toMatch(/^zizmor\b/m);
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

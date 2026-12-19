import { expect, test } from "bun:test";
import { passSchemas, strictError, strictSchema, walkthroughSchema, parseWalkthrough } from "../src/report.ts";
import { config, engineOptions, responsesEndpoint, fakeClock, fakeEngine, localChange, recordingSink, report, subprocessTimeout, trunkrHome } from "./support.ts";
import { Pipeline } from "../src/pipeline.ts";
import { codexEngine } from "../src/codex-engine.ts";
import { piEngine } from "../src/pi-engine.ts";
import { modelEndpoint, piOptions, piTimeout, toolResults } from "./pi-support.ts";

test("v0.0.5 calibrated prompt bytes and review/verify schemas stay frozen in both modes", async () => {
  const hash = (value: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
  const prompts = await Promise.all(["review", "verify", "pi-system"].map(name => Bun.file(`${trunkrHome}/prompts/${name}.md`).bytes()));
  expect(prompts.map(hash)).toEqual([
    "634cd2ec78ab4431bba2ea4915f21d4280bcca5266d32830cd52eb781b5e94c5",
    "51cc2186e2aa2d9637f6a66c2497622ce903c57e4a5ed18c0d3f53ea2171dab0",
    "1f2b63aff5093094de0879b9a1352a34c2582b2258b20dba5bd391f29479b6f4",
  ]);
  const schemas = [false, true].flatMap(flag => {
    const { review, verify } = passSchemas(flag);
    return [review, strictSchema(review), verify, strictSchema(verify)];
  });
  expect(schemas.map(schema => hash(JSON.stringify(schema)))).toEqual([
    "922978be41801b09cdfb1e2ec34e1990664bcee8448f62f27af2db4522f6a023",
    "34ceac6b1587f8c9cd78f631b4d607f25d74263bb10c5567d58a17d9b1b1823a",
    "2863fd23cc995afff881c05d6d40e1a209b60c7a42f890f6eb676d178d0f15cd",
    "815101ec6df202a97b03325e069eafc427256d2bfa4c06c059c4099a6f910745",
    "77db1123b44f9f001d474adb42c0f20201ade150a18793635a29a44487ba49a3",
    "dad2d90d11552aaa42eccea63af7450fcf54ccff7077f25045e004e3aece2b1d",
    "fc13fffcd63a55d0b26077cf36496549fbbc2dfbf6ca2bdb1f07974206b0940d",
    "36fc7ba5350fe0ea8ed186a5a7789e82f899575935b6c033bcc0a3c1adbf85f2",
  ]);
});

const row = { area: "App", files: ["src/app.ts"], what: "Updates a default." };
const valid = { summary: "Starts at two.", changes: [row] };

test("the strict walkthrough schema permits eight areas, optional flow and no findings", () => {
  expect(strictSchema(walkthroughSchema)).toMatchObject({ additionalProperties: false, required: ["summary", "changes", "flow"] });
  expect(parseWalkthrough(JSON.stringify({ ...valid, flow: null }))).toEqual(valid);
  expect(parseWalkthrough(JSON.stringify({ ...valid, changes: Array(8).fill(row) })).changes.length).toBe(8);
  for (const invalid of [
    { ...valid, findings: [] }, { ...valid, changes: Array(9).fill(row) },
    { ...valid, changes: [{ ...row, files: [1] }] }, { ...valid, changes: [{ ...row, finding: "bad" }] },
    { changes: [row] }, { ...valid, flow: 1 },
  ]) {
    expect(strictError(invalid, walkthroughSchema)).not.toBe(null);
    expect(() => parseWalkthrough(JSON.stringify(invalid))).toThrow();
  }
  expect(() => parseWalkthrough("not JSON")).toThrow();
  expect(() => parseWalkthrough(JSON.stringify({ ...valid, summary: " " }))).toThrow();
});

test("only plain bounded flowcharts survive, keeping the rest of the walkthrough", () => {
  const chain = Array.from({ length: 12 }, (_, i) => "N" + i).join(" --> ");
  const flow = "flowchart TD\n" + chain;
  expect(parseWalkthrough(JSON.stringify({ ...valid, flow })).flow).toBe(flow);
  for (const bad of [
    "graph TD\nA --> B", flow + " --> Z", flow + "\nclick N0 callback", flow + "\nstyle N1 fill:red",
    "flowchart LR\nA[<b>HTML</b>] --> B", "flowchart TD\nA[https://bad] --> B", flow + "\n%%{init: {}}%%",
    "flowchart TD\nA --> B; click B href", "flowchart TD\nA[@user] --> B", "flowchart LR\nA[#60;] --> B",
  ]) expect(parseWalkthrough(JSON.stringify({ ...valid, flow: bad }))).toEqual(valid);
});

test("a shorter clock stops only the walkthrough and ignores a late result", async () => {
  const { change, source } = await localChange();
  const stopped = Promise.withResolvers<void>();
  const engine = fakeEngine({ review: async () => { await stopped.promise; return report([]); } });
  engine.walkthrough = async (_, signal) => {
    signal.addEventListener("abort", () => stopped.resolve());
    await stopped.promise;
    return JSON.stringify(valid);
  };
  const sink = recordingSink();
  const pr = { ...sink, walkthrough: true };
  const clock = fakeClock();
  const delays: number[] = [];
  clock.sleep = (ms) => {
    delays.push(ms);
    return delays.length === 1 ? new Promise(() => {}) : Promise.resolve();
  };
  const result = await Pipeline.run({ resolve: async () => change, dispose: source.dispose }, config({ deadlineMs: 5000 }), engine, pr, clock);
  expect(result.status).toBe("complete");
  expect(delays[1]!).toBeGreaterThan(0);
  expect(delays[1]!).toBeLessThan(5000);
  expect(sink.delivered[0]?.outcome.walkthrough).toBe(null);
  expect(sink.delivered[0]?.outcome.timings.map(t => t.pass)).toContain("walkthrough");
}, subprocessTimeout);

test("Pi uses verify settings in a fresh sandbox that cannot read the findings sessions", async () => {
  const { runDir, change } = await localChange();
  const path = `${runDir}/findings/private.txt`;
  await Bun.write(path, "FINDING-MARKER");
  const endpoint = modelEndpoint((_, n) => n === 0
    ? { calls: [["bash", { command: `cat ${path}` }]] }
    : { calls: [["submit_output", { ...valid, flow: null }]] });
  try {
    const engine = piEngine(piOptions({ runDir, baseUrl: endpoint.url, verifyModel: "claude-opus-5-5" }));
    const text = await engine.walkthrough({ prompt: "summarise", schema: walkthroughSchema, change }, new AbortController().signal);
    expect(parseWalkthrough(text)).toEqual(valid);
    expect(endpoint.requests[0]?.body).toMatchObject({ model: "claude-opus-5-5", output_config: { effort: "medium" } });
    expect(toolResults(endpoint.requests[1])[0]).toMatch(/No such file|Permission denied|Operation not permitted/);
    expect(engine.usage?.()[0]?.pass).toBe("walkthrough");
  } finally {
    endpoint.stop();
  }
}, piTimeout);

test("Codex uses verify effort and the strict walkthrough schema in an isolated session", async () => {
  const { runDir, change } = await localChange();
  const path = `${runDir}/findings/private.txt`;
  await Bun.write(path, "FINDING-MARKER");
  const endpoint = responsesEndpoint(() => endpoint.requests.length === 1 ? { shell: `cat ${path}` } : JSON.stringify(valid));
  try {
    const engine = codexEngine(engineOptions({ runDir, baseUrl: endpoint.url }));
    const text = await engine.walkthrough({ prompt: "summarise", schema: walkthroughSchema, change }, new AbortController().signal);
    expect(parseWalkthrough(text)).toEqual(valid);
    expect(endpoint.requests[0]?.body).toMatchObject({ reasoning: { effort: "medium" }, text: { format: { schema: strictSchema(walkthroughSchema) } } });
    expect(JSON.stringify(endpoint.requests[1]?.body)).not.toContain("FINDING-MARKER");
    expect(engine.usage?.()[0]?.pass).toBe("walkthrough");
  } finally {
    endpoint.stop();
  }
}, subprocessTimeout);

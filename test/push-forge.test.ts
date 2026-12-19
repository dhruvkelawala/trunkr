import { expect, test } from "bun:test";
import { githubPushForge } from "../src/push-forge.ts";
import { dummyKey } from "./support.ts";

const options = { repo: "example/app", appId: 7, botId: 33, token: dummyKey, label: "findings", checkName: "records" };
const a = "a".repeat(40);
const b = "b".repeat(40);
const page = (nodes: unknown[], endCursor: string | null = null) => ({ nodes, pageInfo: { endCursor, hasNextPage: !!endCursor } });
const bot = { __typename: "Bot", databaseId: 33 };
const human = { __typename: "User" };

function fake(...responses: unknown[]) {
  const requests: { query: string; variables: Record<string, unknown> }[] = [];
  const forge = githubPushForge({ ...options, fetch: async (_url, init) => {
    if (init?.method !== "POST" || !init.body) throw new Error("expected a GraphQL query");
    requests.push(JSON.parse(init.body));
    return Response.json({ data: responses.shift() });
  } });
  return { forge, requests };
}

test("push checks batch object aliases, page both connections and discard another App's suite", async () => {
  const check = { name: options.checkName, startedAt: "2026-01-01T00:00:00Z", externalId: "record", text: "text" };
  const suite = { id: "suite", app: { databaseId: 7 }, checkRuns: page([{ ...check, id: "1" }], "runs") };
  const { forge, requests } = fake(
    { repository: {
      c0: { oid: a, checkSuites: page([suite], "suites") },
      c1: { oid: b, checkSuites: page([{ ...suite, app: { databaseId: 9 } }]) },
    } },
    { node: { checkRuns: page([{ ...check, id: "2" }]) } },
    { repository: { c0: { oid: a, checkSuites: page([{ ...suite, checkRuns: page([{ ...check, id: "3" }]) }]) } } },
  );
  const checks = await forge.checks([a, b]);
  expect(checks.map(({ id }) => id)).toEqual(["1", "2", "3"]);
  expect(checks[0]).toMatchObject({ appId: 7, sha: a, text: "text", externalId: "record" });
  const query = requests[0]!.query;
  expect(query).toContain("c0: object(oid:");
  expect(query).toContain("c1: object(oid:");
  expect(query).toContain("appId: $app");
  expect(query).toContain("checkType: ALL, checkName: $check");
  expect(requests.map(({ variables }) => variables.cursor)).toEqual([null, "runs", "suites"]);
});

test("label lookup includes closed issues, pages by bot ID and preserves human or unavailable editors on parts", async () => {
  const issue = { id: "issue", number: 19, author: bot, editor: null, lastEditedAt: null, body: "mirror" };
  const { forge, requests } = fake(
    { repository: { issues: page([{ ...issue, author: human }], "issues") } },
    { repository: { issues: page([issue]) } },
    { node: { comments: page([{ ...issue, fullDatabaseId: "55", editor: human }], "comments") } },
    { node: { comments: page([{ ...issue, fullDatabaseId: "56", editor: bot }, { ...issue, fullDatabaseId: "57", lastEditedAt: "yesterday" }]) } },
  );
  expect(await forge.mirror()).toMatchObject({
    number: 19, author: 33, editor: null, body: "mirror", comments: [
      { id: 55, editor: -1 }, { id: 56, editor: 33 }, { id: 57, editor: -1 },
    ],
  });
  expect(requests[0]!.query).toContain("states: [OPEN, CLOSED]");
  expect(requests[0]!.query).toContain("... on Bot { databaseId }");
  expect(requests.map(({ variables }) => variables.cursor)).toEqual([null, "issues", null, "comments"]);
});

test("a partial GraphQL response cannot be mistaken for expired checks", async () => {
  const forge = githubPushForge({ ...options, fetch: async () => Response.json({ data: { repository: {} }, errors: [{}] }) });
  expect(await forge.checks([a]).catch(String)).toMatch(/GraphQL/);
});

test("check writes use node IDs, finish neutral and attach annotations only on create", async () => {
  const { forge, requests } = fake(
    { repository: { id: "R" } }, { createCheckRun: { checkRun: { id: "C" } } }, { updateCheckRun: { checkRun: { id: "C" } } },
  );
  const output = { title: "review", summary: "findings", text: "hidden" };
  const annotation = { path: "a.ts", location: { startLine: 1, endLine: 3 }, annotationLevel: "WARNING" as const, message: "off by one" };
  const write = { sha: a, externalId: "example", output };
  const signal = AbortSignal.timeout(5000);
  const id = await forge.writeCheck(null, { ...write, output: { ...output, annotations: [annotation] } }, signal);
  expect(id).toBe("C");
  await forge.writeCheck(id, write, signal);
  expect(requests[1]?.variables.input).toMatchObject({
    repositoryId: "R", headSha: a, externalId: "example", status: "COMPLETED", conclusion: "NEUTRAL",
    output: { ...output, annotations: [annotation] },
  });
  expect(requests[2]?.variables.input).toMatchObject({ checkRunId: "C", output });
});

test("creates the labelled issue, reopens by number, and returns numeric part IDs", async () => {
  const requests: unknown[] = [];
  const forge = githubPushForge({ ...options, fetch: async (url, init) => {
    requests.push([url.split("/repos/")[1], init?.method, JSON.parse(init!.body!)]);
    return Response.json({ number: 19, id: 20 });
  } });
  const signal = AbortSignal.timeout(5000);
  const number = await forge.writeIssue(null, "review", signal);
  expect(number).toBe(19);
  await forge.writeIssue(number, "updated", signal);
  expect(await forge.comment(number, "state", signal)).toBe(20);
  expect(requests).toMatchObject([
    ["example/app/issues", "POST", { body: "review", labels: ["findings"] }],
    ["example/app/issues/19", "PATCH", { body: "updated", state: "open" }],
    ["example/app/issues/19/comments", "POST", { body: "state" }],
  ]);
});

test("network errors are eligible for the same GitHub retry as server errors", async () => {
  const forge = githubPushForge({ ...options, fetch: async () => { throw Error("network disconnected"); } });
  expect(await forge.mirror().catch(error => error.status)).toBe(503);
});

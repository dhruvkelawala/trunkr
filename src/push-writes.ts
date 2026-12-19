import { createHash } from "node:crypto";
import { GitHubRequestError, retryGitHub } from "./forge.ts";
import type { CheckWrite, PushForge } from "./push-forge.ts";
import { annotations, limit, pushSummary, span, type Review } from "./push-output.ts";
import { assertOnBranch, type PushOptions } from "./push-range.ts";
import { checkRecord, externalId, pushMarker, type Attempt, type Checkpoint, type PushState, type StatePart } from "./push-record.ts";

function parts(head: string, generation: number, json: string) {
  const part: StatePart = { kind: "part", head, generation, number: 1, count: 1, data: "" };
  const chunks: string[] = [];
  for (let i = 0; i < json.length;) {
    // Measure the outer JSON too. Quotes, angle brackets and backslashes expand inside the marker.
    let end = Math.min(i + limit, json.length);
    while (pushMarker({ ...part, data: json.slice(i, end) }).length > limit - 32) end = i + Math.floor((end - i) / 2);
    chunks.push(json.slice(i, end));
    i = end;
  }
  return chunks.map((data, i) => pushMarker({ ...part, number: i + 1, count: chunks.length, data }));
}

/** Every retry of a create starts with a read. In particular, never replay an annotation append. */
export function pushWrites(input: PushOptions & { forge: PushForge }, signal: AbortSignal) {
  const { forge, repo } = input;
  const current = (sha: string) => assertOnBranch(input, sha, signal);
  const retry = <T>(request: () => Promise<T>) => retryGitHub(request, signal);
  const mirror = () => forge.mirror(signal);

  function check(write: CheckWrite, replace = false) {
    let ambiguous = false;
    return retry(async () => {
      const found = (await forge.checks([write.sha], signal)).find(c =>
        c.appId === forge.appId && c.sha === write.sha && c.externalId === write.externalId);
      if (found && (!replace || found.text === write.output.text && write.output.text !== undefined)) return found.id;
      // A successful mutation can take a moment to appear on the read replica. Spend
      // the next retry on reconciliation alone before permitting another create.
      if (!found && ambiguous) {
        ambiguous = false;
        throw new GitHubRequestError("waiting for GitHub check visibility", 503);
      }
      await current(write.sha);
      ambiguous = !found;
      return forge.writeCheck(found?.id ?? null, write, signal);
    });
  }

  function issue(sha: string, body: string, createOnly = false) {
    if (body.length > limit) throw Error("push issue exceeds GitHub's limit");
    return retry(async () => {
      const found = await mirror();
      if (found && createOnly) return found.number;
      await current(sha);
      return forge.writeIssue(found?.number ?? null, body, signal);
    });
  }

  async function store(record: Checkpoint, state: PushState) {
    // The same marker has to fit on the issue alongside its visible summary.
    if (pushMarker(record).length <= limit - 2048) return record;
    const { head } = record;
    const generation = Date.now();
    const number = await issue(head, `Storing open findings at ${head}.`, true);
    const json = JSON.stringify(state);
    const ids: number[] = [];
    for (const body of parts(head, generation, json)) {
      const id = await retry(async () => {
        const existing = (await mirror())?.comments.find(c => c.author === forge.botId &&
          (c.editor === null || c.editor === forge.botId) && c.body === body);
        if (existing) return existing.id;
        await current(head);
        return forge.comment(number, body, signal);
      });
      ids.push(id);
    }
    return { ...record, state: { generation, ids, count: ids.length, digest: createHash("sha256").update(json).digest("hex") } };
  }

  function attempt(record: Attempt, id?: string, summary?: string) {
    const write = {
      sha: record.base, externalId: externalId(record), inProgress: record.outcome === "in_progress",
      output: {
        title: `trunkr · ${record.outcome}`, text: pushMarker(record),
        summary: summary ?? `Review ${span(record)} · ${record.outcome}`,
      },
    };
    if (!id) return check(write);
    return retry(async () => {
      await current(record.base);
      return forge.writeCheck(id, write, signal);
    });
  }

  async function checkpoint(record: Checkpoint, state: PushState, replace = false) {
    const saved = await store(record, state);
    const text = pushMarker(saved);
    if (text.length > limit - 2048) throw Error("checkpoint manifest exceeds GitHub's limit");
    await check({
      sha: saved.head, externalId: externalId(saved),
      output: { title: `trunkr · ${saved.outcome}`, text, summary: `Checkpoint ${span(saved)} · ${saved.outcome}` },
    }, replace);
    return saved;
  }

  function findings(head: string, state: PushState, summary: string) {
    return check({
      sha: head, externalId: "trunkr:v1:findings:" + head,
      output: { title: "trunkr · Findings", summary, annotations: annotations(state) },
    });
  }

  /** A crash after the commit point can leave publication unfinished on both ends of the range. */
  async function reconcile(record: Checkpoint, state: PushState) {
    if (record.outcome !== "complete" || record.head === record.base) return;
    const checks = await retry(() => forge.checks([record.base], signal));
    for (const item of checks) {
      const prior = checkRecord(item, forge.appId);
      if (prior?.kind === "attempt" && prior.outcome === "in_progress" && prior.head === record.head && prior.base === record.base) {
        await attempt({ ...prior, outcome: "succeeded" }, item.id);
      }
    }
    await findings(record.head, state, pushSummary(repo, record, state, false));
  }

  async function publish(record: Checkpoint, state: PushState, freshLoss: boolean, review?: Review, notice = "", tip?: string) {
    const { head } = record;
    const summary = pushSummary(repo, record, state, freshLoss, "", notice, review);
    if (review) {
      await findings(head, state, summary);
    } else if (tip || freshLoss) {
      await check({
        sha: tip ?? head, externalId: "trunkr:v1:status:" + (tip ?? head) + ":" + input.runId,
        output: { title: "trunkr · Review status", summary },
      });
    }
    await issue(head, pushSummary(repo, record, state, freshLoss, pushMarker(record), notice, review));
  }
  return { check, issue, attempt, checkpoint, reconcile, publish };
}

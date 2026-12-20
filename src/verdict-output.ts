import type { PrComment } from "./pr-forge.ts";
import { reviewLayout } from "./pr-output.ts";
import type { Evidence } from "./verdict-evidence.ts";

const { blocks, fold, pathCode, prose, unlinked } = reviewLayout;
const encoder = new TextEncoder();
const prefix = "<!-- ship-verdict:v1 ";
type Verdict = {
  verdict: "PASS" | "FAIL"; head: string; base: string; mergeBase: string; patchId: string;
  by: "trunkr-review"; evidence?: { artifact: string; digest: string }; runId: number; reasons: string[];
};

export function renderVerdict(record: Verdict, url: string, paths: string[], data?: Evidence, note = "") {
  const marker = prefix + JSON.stringify(record) + " -->";
  const alert = record.verdict === "PASS" ? "TIP" : "CAUTION";
  const sections = [
    `> [!${alert}]\n> **${record.verdict}**`,
    record.reasons.map(reason => "- " + prose(reason)).join("\n"),
    note && prose(note),
    data ? `**Reported command** ${pathCode(data.command.slice(0, 1024))}${data.command.length > 1024 ? "…" : ""}` : "",
    `[View run ${record.runId}](${url})`,
  ];
  // Leave room for the marker and keep every fence and HTML tag intact.
  let space = 65_000 - encoder.encode(blocks(marker, ...sections)).length;
  for (const path of paths) {
    const item = "- " + pathCode(path);
    const size = encoder.encode(item).length + 2;
    if (size > space) {
      sections.push("Additional setup paths omitted.");
      break;
    }
    sections.push(item);
    space -= size;
  }
  if (data) {
    // Break every pair so even truncation in a long run cannot expose a closing fence.
    const log = encoder.encode(unlinked(data.logTail).replaceAll("<", "<\u200b").replaceAll("``", "`\u200b`"));
    const tail = (log.length > space ? "…\n" : "") + new TextDecoder().decode(log.subarray(Math.max(0, log.length - space)));
    sections.push(fold("Log tail (untrusted)", "```text\n" + tail + "\n```"));
  }
  const summary = blocks(...sections);
  return { body: blocks(marker, summary), summary };
}

export function alreadyPosted(comments: PrComment[], bot: number, record: Verdict) {
  const latest = comments.findLast(c => c.author === bot && (c.editor === null || c.editor === bot) && c.body.startsWith(prefix));
  const line = latest?.body.split("\n", 1)[0]?.trimEnd();
  if (!line?.endsWith(" -->")) return false;
  try {
    const previous = JSON.parse(line.slice(prefix.length, -4)) as Verdict;
    return previous.head === record.head && previous.base === record.base &&
      previous.patchId === record.patchId && previous.verdict === record.verdict;
  } catch {
    return false;
  }
}

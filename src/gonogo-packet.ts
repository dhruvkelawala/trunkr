// Dhruv's blind labelling packet for the go/no-go gate: one self-contained HTML page that saves his
// answers as a JSON file. The page never names the tool behind a finding and shows findings in a
// shuffled order under opaque ids; the private model keeps the mapping back to the tools.
import type { GateSnapshot } from "./gonogo-corpus.ts";
import { candidatePairs, earlierOptions, type Answers, type Label, type TrunkrFinding } from "./gonogo-score.ts";

export type PageItem = { id: string; title: string; text: string; where: string; url: string; label: boolean };
/** `merge`: a yes joins the two into one finding to label. */
export type PagePair = { id: string; left: string; right: string; merge: boolean };
export type PageData = { packetId: string; items: PageItem[]; pairs: PagePair[]; earlier: { item: string; options: string[] }[] };
export type PageAnswers = {
  packetId: string;
  pairs: Record<string, "yes" | "no">;
  /** Keyed by a label group's name: its smallest item id, compared as strings. */
  labels: Record<string, Label>;
  earlier: Record<string, string[]>;
};

/** The private side of the packet: which tool and finding each page id stands for. */
export type PacketModel = {
  packetId: string;
  createdAt: string;
  items: Record<string, { tool: "trunkr" | "codex"; id: string }>;
  pairs: Record<string, string>;
  snapshots: GateSnapshot[];
  replayed: string[];
  trunkr: TrunkrFinding[];
  failed: { snapshot: string; run: 1 | 2 }[];
  page: PageData;
};

function shuffle<T>(values: T[], random: () => number): T[] {
  const out = [...values];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [out[index], out[other]] = [out[other] as T, out[index] as T];
  }
  return out;
}

const lines = (start: number | null, end: number | null) => (start === null ? "" : end === null || end === start ? `${start}` : `${start}-${end}`);

export function buildPacket(input: {
  snapshots: GateSnapshot[];
  replayed: string[];
  trunkr: TrunkrFinding[];
  failed: { snapshot: string; run: 1 | 2 }[];
  random?: () => number;
}): { model: PacketModel; page: PageData } {
  const random = input.random ?? Math.random;
  const replayed = new Set(input.replayed);
  const pairs = candidatePairs(input.snapshots, input.trunkr);
  const earlier = earlierOptions(input.snapshots, input.trunkr);
  const referenced = new Set([...pairs.map(({ b }) => b), ...Object.values(earlier).flat()]);

  type Source = { tool: "trunkr" | "codex"; id: string; title: string; text: string; path: string; start: number | null; end: number | null; snapshot: GateSnapshot; label: boolean };
  const byId = new Map(input.snapshots.map((snapshot) => [snapshot.id, snapshot]));
  const sources: Source[] = input.trunkr.map((finding) => ({
    tool: "trunkr",
    id: finding.id,
    title: finding.title,
    text: finding.text,
    path: finding.path,
    start: finding.startLine,
    end: finding.endLine,
    snapshot: byId.get(finding.snapshot) as GateSnapshot,
    label: true,
  }));
  for (const snapshot of input.snapshots) {
    for (const finding of snapshot.codex?.findings ?? []) {
      const label = replayed.has(snapshot.id);
      if (!label && !referenced.has(finding.id)) continue;
      sources.push({ tool: "codex", id: finding.id, title: finding.title, text: finding.text, path: finding.path, start: finding.startLine, end: finding.endLine, snapshot, label });
    }
  }

  const packetId = crypto.randomUUID();
  const items: PacketModel["items"] = {};
  const pageId = new Map<string, string>();
  const pageItems = shuffle(sources, random).map((source, index): PageItem => {
    const id = `F${index + 1}`;
    items[id] = { tool: source.tool, id: source.id };
    pageId.set(source.id, id);
    const { repo, pr, head } = source.snapshot;
    const span = lines(source.start, source.end);
    const anchor = source.start === null ? "" : `#L${source.start}${source.end !== null && source.end !== source.start ? `-L${source.end}` : ""}`;
    return {
      id,
      title: source.title,
      text: source.text,
      where: `${repo} #${pr} ${source.path}${span ? `:${span}` : ""}`,
      url: `https://github.com/${repo}/blob/${head}/${source.path}${anchor}`,
      label: source.label,
    };
  });
  const modelPairs: Record<string, string> = {};
  const pagePairs = shuffle(pairs, random).map((pair, index): PagePair => {
    const id = `Q${index + 1}`;
    modelPairs[id] = pair.id;
    const [left, right] = random() < 0.5 ? [pair.a, pair.b] : [pair.b, pair.a];
    return { id, left: pageId.get(left) as string, right: pageId.get(right) as string, merge: pair.kind === "shared" };
  });
  const pageEarlier = shuffle(Object.entries(earlier), random).map(([id, options]) => ({
    item: pageId.get(id) as string,
    options: options.map((option) => pageId.get(option) as string),
  }));
  const page: PageData = { packetId, items: pageItems, pairs: pagePairs, earlier: pageEarlier };
  const model: PacketModel = {
    packetId,
    createdAt: new Date().toISOString(),
    items,
    pairs: modelPairs,
    snapshots: input.snapshots,
    replayed: input.replayed,
    trunkr: input.trunkr,
    failed: input.failed,
    page,
  };
  return { model, page };
}

/**
 * What the page asks next, from the answers so far. It is copied into the page as is, so it must
 * not use anything outside its own body.
 */
export function pageState(page: PageData, answers: PageAnswers) {
  const parent: Record<string, string> = {};
  const root = (id: string): string => {
    let at = id;
    while (parent[at] !== undefined && parent[at] !== at) at = parent[at] as string;
    return at;
  };
  for (const pair of page.pairs) {
    if (!pair.merge || answers.pairs[pair.id] !== "yes") continue;
    const a = root(pair.left);
    const b = root(pair.right);
    if (a !== b) parent[a < b ? b : a] = a < b ? a : b;
  }
  const groups: Record<string, string[]> = {};
  const order: string[] = [];
  for (const item of page.items) {
    if (!item.label) continue;
    const name = root(item.id);
    if (!groups[name]) {
      groups[name] = [];
      order.push(name);
    }
    (groups[name] as string[]).push(item.id);
  }
  const matched: Record<string, boolean> = {};
  for (const pair of page.pairs) {
    if (pair.merge || answers.pairs[pair.id] !== "yes") continue;
    matched[root(pair.left)] = true;
    matched[root(pair.right)] = true;
  }
  const offered: Record<string, string[]> = {};
  for (const entry of page.earlier) {
    const name = root(entry.item);
    const list = offered[name] ?? [];
    for (const option of entry.options) if (!list.includes(option)) list.push(option);
    offered[name] = list;
  }
  const earlierQuestions = order
    .filter((name) => (offered[name] ?? []).length > 0 && !matched[name])
    .map((name) => ({ name, group: groups[name] as string[], options: offered[name] as string[] }));
  return {
    pairsLeft: page.pairs.filter((pair) => answers.pairs[pair.id] === undefined).length,
    labelGroups: order.map((name) => groups[name] as string[]),
    labelsLeft: order.filter((name) => answers.labels[name] === undefined).length,
    earlierQuestions,
    earlierLeft: earlierQuestions.filter(({ name }) => answers.earlier[name] === undefined).length,
  };
}

/** Dhruv's page answers in the scorer's terms. */
export function toAnswers(model: PacketModel, page: PageAnswers): Answers {
  if (page.packetId !== model.packetId) throw new Error("these answers are for another packet");
  const finding = (id: string) => {
    const entry = model.items[id];
    if (!entry) throw new Error(`the answers name an unknown finding ${id}`);
    return entry;
  };
  const pairs: Answers["pairs"] = {};
  for (const [id, answer] of Object.entries(page.pairs)) {
    const pair = model.pairs[id];
    if (pair !== undefined) pairs[pair] = answer;
  }
  const state = pageState(model.page, page);
  const nameOf = (group: string[]) => group.map((id) => finding(id).id).sort()[0] as string;
  const labels: Answers["labels"] = {};
  for (const group of state.labelGroups) {
    const label = page.labels[[...group].sort()[0] as string];
    if (label !== undefined) labels[nameOf(group)] = label;
  }
  const earlier: Answers["earlier"] = {};
  for (const question of state.earlierQuestions) {
    const answer = page.earlier[question.name];
    if (answer !== undefined) earlier[nameOf(question.group)] = answer.filter((id) => question.options.includes(id)).map((id) => finding(id).id);
  }
  return { pairs, labels, earlier };
}

const style = `
body{font:15px/1.5 system-ui,sans-serif;max-width:980px;margin:0 auto;padding:16px;color:#1d1d1f;background:#fafafa}
header{position:sticky;top:0;background:#fafafa;padding:8px 0;border-bottom:1px solid #ddd;z-index:1}
h1{font-size:20px;margin:4px 0}
nav button,.actions button,label.file{margin-right:6px;padding:6px 12px;border:1px solid #888;border-radius:6px;background:#fff;cursor:pointer;font:inherit}
nav button[aria-current=true]{background:#1d1d1f;color:#fff}
nav button:disabled{opacity:.4;cursor:not-allowed}
.card{background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px;margin:12px 0}
.done{border-left:6px solid #2a7}
.todo{border-left:6px solid #d93}
.finding{border:1px solid #eee;border-radius:6px;padding:8px;margin:6px 0}
.finding h3{font-size:15px;margin:0 0 4px}
.where{font:12px ui-monospace,monospace;color:#555}
.text{white-space:pre-wrap}
.choices label{margin-right:16px}
.side{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.help{color:#444}
`;

const script = `
const page = JSON.parse(document.getElementById("data").textContent);
const key = "gonogo-answers-" + page.packetId;
const empty = () => ({ packetId: page.packetId, pairs: {}, labels: {}, earlier: {} });
let answers = JSON.parse(localStorage.getItem(key) || "null") || empty();
let step = 1;
const items = Object.fromEntries(page.items.map((item) => [item.id, item]));
const el = (tag, attrs, ...children) => {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs || {})) {
    if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else if (value !== false && value !== undefined) node.setAttribute(name, value === true ? "" : value);
  }
  for (const child of children.flat()) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
};
function save() {
  answers.savedAt = new Date().toISOString();
  localStorage.setItem(key, JSON.stringify(answers));
}
function finding(id) {
  const item = items[id];
  return el("div", { class: "finding" },
    el("div", { class: "where" }, id + " · " + item.where + " · ", el("a", { href: item.url, target: "_blank", rel: "noreferrer" }, "open the code")),
    el("h3", {}, item.title),
    el("div", { class: "text" }, item.text));
}
function choices(name, options, current, onPick) {
  return el("div", { class: "choices" }, options.map(([value, text]) =>
    el("label", {}, el("input", { type: "radio", name, checked: current === value, onchange: () => onPick(value) }), " " + text)));
}
function render() {
  const state = pageState(page, answers);
  const ready = [true, state.pairsLeft === 0, state.pairsLeft === 0 && state.labelsLeft === 0];
  if (!ready[step - 1]) step = 1;
  document.getElementById("progress").textContent =
    "Left to answer: " + state.pairsLeft + " pair questions, " + state.labelsLeft + " labels, " + state.earlierLeft + " earlier-finding questions." +
    (state.pairsLeft + state.labelsLeft + state.earlierLeft === 0 ? " All done: press Save answers." : "");
  const nav = document.getElementById("steps");
  nav.replaceChildren(...[["1. Same defect?", 1], ["2. Real or not?", 2], ["3. Seen earlier?", 3]].map(([text, number]) =>
    el("button", { "aria-current": step === number ? "true" : "false", disabled: !ready[number - 1], onclick: () => { step = number; render(); } }, text)));
  const main = document.getElementById("main");
  if (step === 1) {
    main.replaceChildren(
      el("p", { class: "help" }, "Each card shows two findings. Answer yes when both describe the same defect, even in different words or on lines a little apart. Labels open once every pair is answered."),
      ...(page.pairs.length ? [] : [el("p", {}, "No pairs to compare. Go on to step 2.")]),
      ...page.pairs.map((pair) => el("div", { class: "card " + (answers.pairs[pair.id] ? "done" : "todo") },
        el("div", { class: "side" }, finding(pair.left), finding(pair.right)),
        el("strong", {}, pair.id + ": the same defect?"),
        choices(pair.id, [["yes", "Yes"], ["no", "No"]], answers.pairs[pair.id], (value) => { answers.pairs[pair.id] = value; save(); render(); }))));
  } else if (step === 2) {
    main.replaceChildren(
      el("p", { class: "help" }, "Is each finding a real problem in the code at that point? Real: a defect worth fixing. Not real: wrong, or not worth acting on. Unsure: you can't tell. A card with several findings is one defect reported more than once; label it once."),
      ...state.labelGroups.map((group) => {
        const name = [...group].sort()[0];
        return el("div", { class: "card " + (answers.labels[name] ? "done" : "todo") },
          ...group.map(finding),
          choices("label-" + name, [["real", "Real"], ["not-real", "Not real"], ["unsure", "Unsure"]], answers.labels[name], (value) => { answers.labels[name] = value; save(); render(); }));
      }));
  } else {
    main.replaceChildren(
      el("p", { class: "help" }, "Each card shows a finding and the findings reported earlier on the same pull request. Tick every earlier one that is the same defect (its lines may have moved), or tick None."),
      ...(state.earlierQuestions.length ? [] : [el("p", {}, "No questions here. Press Save answers.")]),
      ...state.earlierQuestions.map((question) => {
        const picked = answers.earlier[question.name];
        const toggle = (id, on) => {
          const list = (answers.earlier[question.name] || []).filter((other) => other !== id);
          answers.earlier[question.name] = on ? [...list, id] : list;
          save(); render();
        };
        return el("div", { class: "card " + (picked ? "done" : "todo") },
          ...question.group.map(finding),
          el("strong", {}, "Same defect as any of these earlier findings?"),
          ...question.options.map((id) => el("div", {},
            el("label", {}, el("input", { type: "checkbox", checked: !!picked && picked.includes(id), onchange: (event) => toggle(id, event.target.checked) }), " same defect"),
            finding(id))),
          el("label", {}, el("input", { type: "checkbox", checked: !!picked && picked.length === 0, onchange: (event) => { if (event.target.checked) answers.earlier[question.name] = []; else delete answers.earlier[question.name]; save(); render(); } }), " None of these"));
      }));
  }
}
document.getElementById("save").addEventListener("click", () => {
  save();
  const link = el("a", { href: URL.createObjectURL(new Blob([JSON.stringify(answers, null, 2)], { type: "application/json" })), download: "gonogo-answers.json" });
  document.body.append(link);
  link.click();
  link.remove();
});
document.getElementById("load").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  const loaded = JSON.parse(await file.text());
  if (loaded.packetId !== page.packetId) { alert("That file is for a different packet."); return; }
  answers = { ...empty(), ...loaded };
  save(); render();
});
render();
`;

/** The packet as one HTML file. Data goes in a JSON script block with every "<" escaped. */
export function renderPage(page: PageData): string {
  const data = JSON.stringify(page).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Go/no-go labelling</title>
<style>${style}</style>
</head>
<body>
<header>
<h1>Go/no-go labelling</h1>
<p class="help">Your answers save in this browser as you go. Press Save answers to download <code>gonogo-answers.json</code>; Load answers picks up a saved file.</p>
<div class="actions"><button id="save">Save answers</button><label class="file">Load answers <input id="load" type="file" accept="application/json" hidden></label></div>
<p id="progress"></p>
<nav id="steps"></nav>
</header>
<main id="main"></main>
<script type="application/json" id="data">${data}</script>
<script>
${pageState.toString()}
${script}
</script>
</body>
</html>
`;
}

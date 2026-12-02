// The selector gate's command line. Corpus and report are private data and stay in <dir>,
// which must be outside this repo; only counts are printed.
//
//   bun src/selector-gate-cli.ts corpus <dir> --pr-repo <owner/name>... --push-repo <owner/name>...
//   bun src/selector-gate-cli.ts run <dir> --ocr <path to the pinned ocr binary>
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { git } from "./git.ts";
import { buildCorpus, storeFor, type CorpusManifest } from "./selector-corpus.ts";
import { approvedDeviations, gateSnapshot, sha256, summarize, type SnapshotResult } from "./selector-gate.ts";

/** sha256 of the pinned OCR release binaries, as ci/install-ocr.sh installs them (v1.14.7). */
const pinnedOcr: Record<string, string> = {
  fbf27b38d4f1afa68fa9a30d001dfa18131edcd315b64d08ef332c6ae8732c99: "opencodereview-linux-amd64",
  "21e93ecf62633b13826ed52854b0531c1273cf9b18d8cda75a09840221717fdd": "opencodereview-linux-arm64",
};

const text = async (path: string) => new TextDecoder().decode(await readFile(path));

async function ocrVersion(path: string, home: string): Promise<string> {
  await mkdir(home, { recursive: true });
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", OCR_HOME: home, HOME: home };
  const child = Bun.spawn([path, "version"], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error(`${path} version failed (${code})`);
  return stdout.split("\n")[0]?.trim() ?? "";
}

async function gate(dir: string, ocrPath: string): Promise<boolean> {
  const manifestText = await text(`${dir}/manifest.json`);
  const frozen = (await text(`${dir}/manifest.json.sha256`)).split(/\s/)[0];
  if (sha256(manifestText) !== frozen) throw new Error("manifest.json doesn't match manifest.json.sha256; the corpus changed after it was frozen");
  const manifest = JSON.parse(manifestText) as CorpusManifest;
  const startedAt = new Date().toISOString();
  const runDir = `${dir}/runs/${startedAt.replace(/[:.]/g, "-")}`;
  await mkdir(`${runDir}/work`, { recursive: true });
  const ocrSha256 = sha256(await Bun.file(ocrPath).bytes());
  if (!pinnedOcr[ocrSha256]) throw new Error(`${ocrPath} isn't the pinned OCR release; install it with ci/install-ocr.sh`);
  const ocr = { path: ocrPath, version: await ocrVersion(ocrPath, `${runDir}/ocr-version-home`), sha256: ocrSha256 };

  const results: SnapshotResult[] = [];
  for (const [index, snapshot] of manifest.snapshots.entries()) {
    results.push(await gateSnapshot({ snapshot, store: storeFor(dir, snapshot.repo), ocr, workDir: `${runDir}/work` }));
    process.stderr.write(`\r${index + 1}/${manifest.snapshots.length} snapshots`);
  }
  process.stderr.write("\n");
  const summary = summarize(results);
  const report = { startedAt, finishedAt: new Date().toISOString(), manifestSha256: frozen, ocr, approvedDeviations, summary, results };
  await writeFile(`${runDir}/report.json`, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(`${runDir}/summary.json`, `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return summary.pass;
}

/** Every value given for `--name` in `args`. */
const values = (args: string[], name: string) => args.flatMap((arg, index) => (arg === name && args[index + 1] !== undefined ? [args[index + 1] as string] : []));

function usage(message: string): never {
  process.stderr.write(`${message}\nusage: selector-gate-cli.ts corpus <absolute dir> --pr-repo <owner/name>... --push-repo <owner/name>...\n       selector-gate-cli.ts run <absolute dir> --ocr <path>\n`);
  process.exit(2);
}

const [command, dir, ...rest] = process.argv.slice(2);
if (!dir?.startsWith("/")) usage("the corpus directory must be an absolute path");
// The corpus is private data, so it may not sit in any git work tree, this repo's included.
const insideRepo = await mkdir(dir, { recursive: true })
  .then(() => git(["rev-parse", "--is-inside-work-tree"], { cwd: dir }))
  .then(() => true, () => false);
if (insideRepo) usage(`${dir} is inside a git work tree; keep the corpus outside every repository`);
if (command === "corpus") {
  const manifest = await buildCorpus({ dir, prRepos: values(rest, "--pr-repo"), pushRepos: values(rest, "--push-repo") });
  const count = (kind: string) => manifest.snapshots.filter((snapshot) => snapshot.kind === kind).length;
  process.stdout.write(`${JSON.stringify({ snapshots: manifest.snapshots.length, prs: count("pr"), pushes: count("push") })}\n`);
} else if (command === "run") {
  const [ocr] = values(rest, "--ocr");
  if (!ocr) usage("run needs --ocr <path>");
  process.exit((await gate(dir, ocr)) ? 0 : 1);
} else {
  usage(`unknown command ${command ?? ""}`);
}

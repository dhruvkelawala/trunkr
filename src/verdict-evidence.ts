import { crc32, inflateRawSync } from "node:zlib";
import { isGitHubSha } from "./pull-request.ts";

export const zipLimit = 8 * 1024 * 1024;
const jsonLimit = 256 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type Artifact = {
  id: number; name: string; expired: boolean; size_in_bytes: number; digest: string;
  workflow_run?: { id: number; head_sha: string };
};

export type Evidence = {
  head: string; base: string; command: string; exitCode: number;
  startedAt: string; finishedAt: string; logTail: string;
};

// Actions streams ZIP entries, so sizes may be absent in the local headers.
// Read the central directory, never materialise paths, and inflate only the
// root evidence file under a hard output cap independent of declared sizes.
function extract(zip: Uint8Array) {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.length);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  let end = zip.length - 22;
  while (end >= 0 && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== zip.length)) end--;
  if (end < 0 || u32(end + 4) !== 0 || u16(end + 8) !== u16(end + 10)) return null;
  let at = u32(end + 16);
  if (at + u32(end + 12) !== end) return null;
  let data: Uint8Array | undefined;
  for (let i = 0; i < u16(end + 10); i++) {
    if (u32(at) !== 0x02014b50) return null;
    const length = u16(at + 28);
    const name = utf8.decode(zip.subarray(at + 46, at + 46 + length));
    const local = u32(at + 42);
    if (u32(local) !== 0x04034b50 || u16(local + 26) !== length ||
        utf8.decode(zip.subarray(local + 30, local + 30 + length)) !== name) return null;
    const path = name.endsWith("/") ? name.slice(0, -1) : name;
    if (/[\\:\0]/.test(name) || path.split("/").some(part => !part || part === "." || part === "..")) return null;
    if (name === "evidence.json") {
      const method = u16(at + 10);
      const size = u32(at + 24);
      const start = local + 30 + length + u16(local + 28);
      const stop = start + u32(at + 20);
      const kind = u16(at + 40) & 0xf000;
      // Stored entries need an explicit cap. For deflate, cap the actual output even if the size lies.
      if (data || (method === 0 && size > jsonLimit) || stop > u32(end + 16) || (kind && kind !== 0x8000) ||
          ((u16(at + 8) | u16(local + 6)) & 1) || u16(local + 8) !== method || (method !== 0 && method !== 8)) return null;
      const bytes = zip.subarray(start, stop);
      data = method === 0 ? bytes : inflateRawSync(bytes, { maxOutputLength: jsonLimit });
      if (data.length !== size || crc32(data) !== u32(at + 16)) return null;
    } else if (path === "evidence.json" || path.endsWith("/evidence.json")) return null;
    at += 46 + length + u16(at + 30) + u16(at + 32);
  }
  return at === end && data ? utf8.decode(data) : null;
}

export async function readEvidence(artifacts: Artifact[], runId: number, head: string, download: (id: number) => Promise<Uint8Array | null>) {
  const matches = artifacts.filter(a => a.name === "trunkr-verify-evidence");
  const item = matches[0];
  if (matches.length !== 1 || !item || !Number.isSafeInteger(item.id) || item.id < 1 || item.expired !== false ||
      !Number.isSafeInteger(item.size_in_bytes) || item.size_in_bytes < 1 || item.size_in_bytes > zipLimit ||
      item.workflow_run?.id !== runId || item.workflow_run.head_sha !== head ||
      typeof item.digest !== "string" || !/^(sha256:)?[0-9a-f]{64}$/i.test(item.digest)) return null;
  const hex = item.digest.slice(-64).toLowerCase();
  const zip = await download(item.id);
  if (!zip || zip.length !== item.size_in_bytes || new Bun.CryptoHasher("sha256").update(zip).digest("hex") !== hex) return null;
  try {
    const json = extract(zip);
    if (!json) return null;
    const data = JSON.parse(json) as Evidence;
    if (!data || Object.keys(data).length !== 7 || !isGitHubSha(data.head) || !isGitHubSha(data.base) ||
        typeof data.command !== "string" || !data.command.trim() || !Number.isSafeInteger(data.exitCode) || data.exitCode < 0 || data.exitCode > 255 ||
        typeof data.logTail !== "string" || new TextEncoder().encode(data.logTail).length > 64 * 1024 ||
        ![data.startedAt, data.finishedAt].every(time => typeof time === "string" && /^\d{4}-\d{2}-\d{2}T/.test(time) && Number.isFinite(Date.parse(time))) ||
        Date.parse(data.finishedAt) < Date.parse(data.startedAt)) return null;
    return { data, reference: { artifact: `artifact:${item.id}`, digest: `sha256:${hex}` } };
  } catch {
    return null;
  }
}

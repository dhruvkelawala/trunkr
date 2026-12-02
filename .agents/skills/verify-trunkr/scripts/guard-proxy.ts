#!/usr/bin/env bun
// The verify run's GitHub guard. trunkr replay talks to this loopback proxy instead of GitHub, holding
// no token of its own. The proxy forwards only reads (GET and HEAD, GraphQL documents holding exactly
// one operation, a query, and git-upload-pack), only for requests addressed to 127.0.0.1:<its port>,
// adds the token itself, refuses every other request with 403, and logs one line per request with
// no token, query string or body.
//
// usage: guard-proxy.ts --run <id> --ports <first>-<last> --log <file>
// Prints "READY <port>" on stdout once it listens on 127.0.0.1. Exit 1 when no port in the range is free.
// Upstreams default to https://api.github.com and https://github.com; VERIFY_UPSTREAM_API and
// VERIFY_UPSTREAM_GIT replace them (the script's tests point them at a local fake).
import { appendFileSync } from "node:fs";

function arg(name: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index > 0 ? process.argv[index + 1] : undefined;
  if (!value) {
    process.stderr.write(`guard-proxy: missing --${name}\n`);
    process.exit(2);
  }
  return value;
}

const run = arg("run");
const [first, last] = arg("ports").split("-").map(Number) as [number, number];
const log = arg("log");
const api = process.env.VERIFY_UPSTREAM_API ?? "https://api.github.com";
const gitHost = process.env.VERIFY_UPSTREAM_GIT ?? "https://github.com";

async function token(): Promise<string | null> {
  const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    const child = Bun.spawn(["gh", "auth", "token", "--hostname", "github.com"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return code === 0 && text.trim() ? text.trim() : null;
  } catch {
    return null;
  }
}

const auth = await token();

function record(verdict: "ALLOW" | "REFUSE", method: string, path: string, status: number): void {
  appendFileSync(log, `${new Date().toISOString()} ${verdict} ${method} ${path} ${status}\n`);
}

function refuse(method: string, path: string, why: string): Response {
  record("REFUSE", method, path, 403);
  return new Response(`verify guard: refused ${method} ${path}: ${why}\n`, { status: 403 });
}

async function forward(request: Request, target: string, path: string, body?: Uint8Array): Promise<Response> {
  const headers = new Headers();
  for (const name of ["accept", "content-type", "content-encoding", "git-protocol", "x-github-api-version", "user-agent"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (auth) headers.set("authorization", target.startsWith(api) ? `Bearer ${auth}` : `Basic ${btoa(`x-access-token:${auth}`)}`);
  const init: RequestInit = { method: request.method, headers, redirect: "manual", decompress: false } as RequestInit;
  if (body) init.body = body;
  const upstream = await fetch(target, init);
  record("ALLOW", request.method, path, upstream.status);
  const out = new Headers(upstream.headers);
  out.delete("content-length");
  out.delete("transfer-encoding");
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

/**
 * True only for a GraphQL body that can't write: one document with exactly one operation, a query,
 * and no operationName. Comments and string literals are removed first, so neither can hide a keyword.
 */
function readOnlyGraphql(text: string): boolean {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const { query, operationName } = body as { query?: unknown; operationName?: unknown };
  if (typeof query !== "string" || (operationName !== undefined && operationName !== null)) return false;
  const bare = query.replace(/"""[\s\S]*?"""|"(?:[^"\\]|\\.)*"|#[^\n]*/g, " ");
  const keywords = bare.match(/\b(query|mutation|subscription)\b/g) ?? [];
  const shorthand = /^\s*\{/.test(bare);
  return keywords.length === 1 && keywords[0] === "query" && /^\s*query\b/.test(bare) && !shorthand;
}

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  // A page in a local browser can reach loopback through DNS rebinding; its Host header gives it away.
  if (request.headers.get("host") !== `127.0.0.1:${port}`) return refuse(method, path, "wrong Host");
  if (path === "/__verify/health") return Response.json({ run, pid: process.pid });
  const isApi = path.startsWith("/api/v3/") || path === "/api/graphql";
  const target = path === "/api/graphql" ? `${api}/graphql` : isApi ? `${api}${path.slice("/api/v3".length)}${url.search}` : `${gitHost}${path}${url.search}`;
  if (method === "GET" || method === "HEAD") return forward(request, target, path);
  if (method !== "POST") return refuse(method, path, "only reads pass");
  const body = new Uint8Array(await request.arrayBuffer());
  if (path === "/api/graphql") {
    if (!readOnlyGraphql(new TextDecoder().decode(body))) return refuse(method, path, "only a single GraphQL query passes");
    return forward(request, target, path, body);
  }
  if (/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/git-upload-pack$/.test(path) && url.search === "" && !request.url.includes("%")) {
    return forward(request, target, path, body);
  }
  return refuse(method, path, "only reads pass");
}

let port = 0;
for (let candidate = first; candidate <= last; candidate += 1) {
  try {
    Bun.serve({ hostname: "127.0.0.1", port: candidate, fetch: handle, idleTimeout: 120 });
    port = candidate;
    process.stdout.write(`READY ${port}\n`);
    break;
  } catch {
    if (candidate === last) {
      process.stderr.write(`guard-proxy: no free port in ${first}-${last}\n`);
      process.exit(1);
    }
  }
}

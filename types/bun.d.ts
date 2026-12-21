// The subset of Bun's API this repo uses. @types/bun would be a second dev
// dependency, and the spec allows only TypeScript.

declare module "bun:test" {
  interface Matchers {
    not: Matchers;
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toContain(expected: unknown): void;
    toMatch(expected: string | RegExp): void;
    toBeGreaterThan(expected: number): void;
    toMatchObject(expected: object): void;
    toBeLessThan(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toThrow(expected?: string | RegExp): void;
  }
  export function describe(name: string, body: () => void): void;
  export function test(name: string, body: () => void | Promise<void>, timeoutMs?: number): void;
  export function setDefaultTimeout(timeoutMs: number): void;
  export function expect(actual: unknown): Matchers;
  export function afterAll(body: () => void | Promise<void>): void;
}

declare namespace Bun {
  interface BunFile {
    text(): Promise<string>;
    bytes(): Promise<Uint8Array>;
    exists(): Promise<boolean>;
    json(): Promise<unknown>;
  }
}

declare const Bun: {
  file(path: string): Bun.BunFile;
  write(path: string, data: string): Promise<number>;
  sleep(ms: number): Promise<void>;
  which(command: string): string | null;
  listen(options: { unix: string; socket: { data(): void } }): { stop(force?: boolean): void };
  serve(options: { port: number; hostname?: string; fetch(request: Request): Response | Promise<Response> }): {
    readonly port: number;
    stop(force?: boolean): void;
  };
  spawn(
    cmd: string[],
    options: {
      cwd: string;
      env: Record<string, string>;
      stdin: "ignore" | "pipe" | Blob;
      stdout: "pipe";
      stderr: "pipe";
      detached?: boolean;
    },
  ): { pid: number; stdin?: { end(): void }; stdout: ReadableStream; stderr: ReadableStream; exited: Promise<number>; kill(signal?: string): void };
  serve(options: {
    port: number;
    fetch(request: Request): Promise<Response> | Response;
  }): { readonly port: number; stop(): void };
  YAML: { parse(text: string): unknown };
  Transpiler: new (options: { loader: "ts" | "tsx" | "jsx" }) => { scanImports(code: string): { path: string; kind: string }[] };
  CryptoHasher: new (algorithm: "sha256") => { update(data: string | Uint8Array): { digest(encoding: "hex"): string } };
  Glob: new (pattern: string) => {
    scan(options: { cwd: string; onlyFiles?: boolean }): AsyncIterable<string>;
    match(path: string): boolean;
  };
};

interface ImportMeta {
  readonly dir: string;
}

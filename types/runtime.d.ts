// The web and node APIs this repo uses, as Bun provides them. @types/node would
// be a second dev dependency, and the spec allows only TypeScript.

interface ReadableStream {
  getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> };
}
declare var ReadableStream: { new (source: { start(): void }): ReadableStream };
declare class Blob {
  constructor(parts: (string | Uint8Array)[]);
}
declare class Headers {
  get(name: string): string | null;
}
declare class Response {
  constructor(body: ReadableStream | Uint8Array | string, init?: { status?: number; headers?: Record<string, string> });
  static json(body: unknown, init?: { status?: number }): Response;
  readonly ok: boolean;
  readonly body: ReadableStream | null;
  readonly status: number;
  readonly headers: Headers;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  json(): Promise<unknown>;
}
declare class Request {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  text(): Promise<string>;
  json(): Promise<any>;
}
declare class URL {
  constructor(url: string, base?: string);
  readonly pathname: string;
  readonly origin: string;
  readonly hostname: string;
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly hash: string;
  readonly search: string;
  toString(): string;
}
declare function fetch(
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: "error" | "manual" },
): Promise<Response>;
declare class TextDecoder {
  constructor(encoding?: string, options?: { fatal?: boolean; ignoreBOM?: boolean });
  decode(bytes: Uint8Array): string;
}
declare class TextEncoder {
  encode(text: string): Uint8Array;
}
interface AbortSignal {
  readonly aborted: boolean;
  throwIfAborted(): void;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}
declare const AbortSignal: { timeout(ms: number): AbortSignal; any(signals: AbortSignal[]): AbortSignal };
declare class AbortController {
  readonly signal: AbortSignal;
  abort(): void;
}
declare function setTimeout(callback: () => void, ms: number): number;
declare function clearTimeout(timer: number): void;
declare function btoa(binary: string): string;

declare const process: {
  readonly platform: string;
  env: Record<string, string | undefined>;
  execPath: string;
  pid: number;
  argv: string[];
  cwd(): string;
  exit(code: number): never;
  umask(mask: number): number;
  kill(pid: number, signal: string): void;
  stdout: { write(text: string): void };
  stderr: { write(text: string): void };
};

declare module "node:fs" {
  export const constants: { O_RDONLY: number; O_NOFOLLOW: number; O_NONBLOCK: number };
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function readFileSync(fd: number): Uint8Array;
  export function realpathSync(path: string): string;
  export function statSync(path: string): { isFile(): boolean };
  export function openSync(path: string, flags: number): number;
  export function closeSync(fd: number): void;
  export function fstatSync(fd: number): { isFile(): boolean; size: number };
  export function readdirSync(path: string, options: { withFileTypes: true }): { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[];
  export function lstatSync(path: string): { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean };
  export function writeFileSync(path: string, data: string, options?: { flag: "wx" }): void;
}

declare module "node:fs/promises" {
  export interface Stats {
    mode: number;
    size: number;
    mtimeMs: number;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }
  interface FileHandle {
    sync(): Promise<void>;
    readFile(): Promise<Uint8Array>;
    close(): Promise<void>;
  }
  interface Dirent {
    name: string;
    parentPath: string;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }
  export function lstat(path: string): Promise<Stats>;
  export function readdir(path: string, options: { recursive?: true; withFileTypes: true }): Promise<Dirent[]>;
  export function readdir(path: string): Promise<string[]>;
  export function readFile(path: string): Promise<Uint8Array>;
  export function writeFile(path: string, data: string | Uint8Array, options?: { flag?: "wx"; mode?: number }): Promise<void>;
  export function appendFile(path: string, data: string): Promise<void>;
  export function readlink(path: string): Promise<string>;
  export function readlink(path: string, options: { encoding: "buffer" }): Promise<Uint8Array>;
  export function realpath(path: string): Promise<string>;
  export function open(path: string, flags: number): Promise<FileHandle>;
  export function mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function rename(oldPath: string, newPath: string): Promise<void>;
  export function chmod(path: string, mode: number): Promise<void>;
  export function link(existingPath: string, newPath: string): Promise<void>;
  export function symlink(target: string, path: string): Promise<void>;
  export function rm(path: string, options: { recursive?: true; force: true }): Promise<void>;
  export function symlink(target: string, path: string): Promise<void>;
  export function chmod(path: string, mode: number): Promise<void>;
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
  export function relative(from: string, to: string): string;
  export function dirname(path: string): string;
}

declare module "node:child_process" {
  interface Readable {
    on(event: "data", listener: (chunk: string) => void): void;
    setEncoding(encoding: "utf8"): void;
  }
  interface Writable {
    readonly writableEnded: boolean;
    write(data: string): boolean;
    end(data?: string): void;
    on(event: "error", listener: (error: Error) => void): void;
  }
  interface ChildProcess {
    readonly pid?: number;
    stdin: Writable;
    stdout: Readable;
    stderr: Readable;
    kill(signal?: string): boolean;
    on(event: "error", listener: (error: Error) => void): void;
    on(event: "close", listener: (code: number | null) => void): void;
  }
  export function spawn(
    command: string,
    args: string[],
    options: { cwd: string; env: Record<string, string>; stdio: ["pipe", "pipe", "pipe"]; detached?: boolean },
  ): ChildProcess;
}

declare module "node:crypto" {
  interface Hash {
    update(data: string): Hash;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: "sha256"): Hash;
}
declare module "node:util" {
  export function isDeepStrictEqual(a: unknown, b: unknown): boolean;
}

declare module "node:os" {
  export function tmpdir(): string;
}

interface ArrayConstructor {
  fromAsync<T>(items: AsyncIterable<T>): Promise<T[]>;
}

declare const crypto: { randomUUID(): string };

declare module "node:zlib" {
  export function inflateRawSync(data: Uint8Array, options: { maxOutputLength: number }): Uint8Array;
  export function crc32(data: Uint8Array): number;
}

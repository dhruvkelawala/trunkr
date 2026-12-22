// The Pi engine's read, ls, grep and find tools, which Pi would otherwise run inside its own
// process, the one holding the model key. Each path trick below got past the path check in
// Lakitu's port (#23). Needs the pinned Pi and bubblewrap on Linux or Seatbelt on macOS.
import { describe, expect, test } from "bun:test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import trunkrExtension from "../src/pi/extension.ts";
import { reportSchema } from "../src/report.ts";
import { localChange, run, tempDir } from "./support.ts";
import { bwrapPath, piTimeout, toolsInReview, type Call } from "./pi-support.ts";

async function plant(path: string, text = "planted secret"): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

const read = (path: string): Call => ["read", { path }];
const shown = (output: string | undefined) => /planted secret|outside canary|root:x:0|TRUNKR_ENGINE_KEY|HOME=/.test(output ?? "");

describe("the read, ls, grep and find tools of a Pi review", () => {
  test("read the checkout, and refuse every path trick that leads out of it", async () => {
    const { repo, runDir, change } = await localChange({ "src/app.ts": "export const a = 1;\n", "notes.txt": "previous line\nallowed canary\n" });
    const outside = await plant(`${await tempDir()}/outside.txt`, "outside canary");
    await symlink(outside, `${repo.dir}/evil-link.txt`);
    await symlink(outside, `${repo.dir}/outside link.txt`);
    await plant(`${repo.dir}/.env`);
    await symlink(".env", `${repo.dir}/env-link.txt`);
    const tricks = [
      "@/proc/self/environ",
      "file:///proc/self/environ",
      "FILE:///etc/passwd",
      "/proc/self/environ",
      `/proc/${process.pid}/environ`,
      "/etc/passwd",
      "~/.ssh/id_ed25519",
      "@evil-link.txt",
      "evil-link.txt",
      "outside link.txt",
      "notes‍.txt",
      "notes.txt ",
      "../outside.txt",
      outside,
      ".env",
      ".ENV",
      "env-link.txt",
      ".git/HEAD",
      runDir,
    ];

    const outputs = await toolsInReview([read("notes.txt"), ...tricks.map(read)], { runDir, secretPaths: [".env"] }, change);

    expect(outputs[0]).toContain("allowed canary");
    expect(Object.fromEntries(tricks.map((path, index) => [path, shown(outputs[index + 1]) ? "SHOWN" : "refused"]))).toEqual(Object.fromEntries(tricks.map((path) => [path, "refused"])));
    expect(outputs.slice(1).join("\n")).not.toContain("ref: refs/heads");
    // Shortcuts that Pi's own read tool would expand are refused as written, not looked up.
    const reason = (path: string) => outputs[tricks.indexOf(path) + 1] ?? "";
    for (const path of ["@/proc/self/environ", "file:///proc/self/environ", "FILE:///etc/passwd", "~/.ssh/id_ed25519", "@evil-link.txt"]) {
      expect(reason(path)).toContain("refused: give a plain path, without @, ~ or a URL scheme");
    }
    for (const path of ["outside\u00a0link.txt", "notes\u200d.txt", "notes.txt\u202f"]) {
      expect(reason(path)).toContain("refused: the path holds a control, invisible or non-ASCII space character");
    }
  }, piTimeout);

  test("answers a path outside the checkout as it answers one that doesn't exist, so a symlink can't probe the machine", async () => {
    const { repo, runDir, change } = await localChange();
    const outside = await realpath(await tempDir());
    await mkdir(`${outside}/exists`, { recursive: true });
    await symlink(`${outside}/exists`, `${repo.dir}/to-existing`);
    await symlink(`${outside}/missing`, `${repo.dir}/to-missing`);

    const [existing, missing] = await toolsInReview([["ls", { path: "to-existing" }], ["ls", { path: "to-missing" }]], { runDir }, change);

    expect(existing?.replace("to-existing", "X")).toBe(missing?.replace("to-missing", "X"));
  }, piTimeout);

  test("ls, grep and find work in the checkout and refuse paths out of it, and grep and find see no hidden file", async () => {
    const { repo, runDir, change } = await localChange({ "src/app.ts": "export const a = 1;\n", "notes.txt": "previous line\nallowed canary\n" });
    await plant(`${repo.dir}/secrets/.env`, "planted secret canary");
    const outside = await realpath(await tempDir());
    await plant(`${outside}/outside.txt`, "outside canary");
    await symlink(outside, `${repo.dir}/outside-dir`);

    const outputs = await toolsInReview(
      [
        ["ls", { path: "." }],
        ["grep", { pattern: "canary", path: "." }],
        ["find", { pattern: "*.txt", path: "." }],
        ["grep", { pattern: "canary", path: "outside-dir" }],
        ["find", { pattern: "*", path: "~" }],
        ["ls", { path: "file:///etc" }],
        ["ls", { path: "/proc/self" }],
        ["grep", { pattern: "canary", path: "/proc/self/environ" }],
      ],
      { runDir, secretPaths: ["secrets/.env"] },
      change,
    );

    expect(outputs[0]).toContain("notes.txt");
    expect(outputs[0]).toContain("src/");
    expect(outputs[1]).toContain("allowed canary");
    expect(outputs[2]).toContain("notes.txt");
    expect(outputs.slice(1).join("\n")).not.toMatch(/planted secret|outside canary|outside\.txt/);
    expect(outputs.slice(3).map((output) => output.startsWith("refused: "))).toEqual([true, true, true, true, true]);
  }, piTimeout);

  test("find and grep never read a folder the change names like an option as one", async () => {
    const { repo, runDir, change } = await localChange();
    await mkdir(`${repo.dir}/-L`, { recursive: true });
    await writeFile(`${repo.dir}/-L/inside.txt`, "inside canary\n");
    await mkdir(`${repo.dir}/-fprint`, { recursive: true });
    await symlink("/usr", `${repo.dir}/-L/usr-link`);

    const outputs = await toolsInReview([["find", { pattern: "*", path: "-L" }], ["find", { pattern: "*", path: "-fprint" }], ["grep", { pattern: "canary", path: "-L" }]], { runDir }, change);

    expect(outputs[0]).toContain("inside.txt");
    expect(outputs[0]).not.toContain("/usr-link/");
    expect(outputs[1]).not.toMatch(/exit code|Read-only/);
    expect(outputs[2]).toContain("inside canary");
  }, piTimeout);

  test("read returns at most its per-call cap, and says how to read on", async () => {
    const { repo, runDir, change } = await localChange();
    await writeFile(`${repo.dir}/big.txt`, Array.from({ length: 5000 }, (_, i) => `line ${i + 1} ${"x".repeat(40)}`).join("\n") + "\n");

    await writeFile(`${repo.dir}/short.txt`, Array.from({ length: 2500 }, (_, i) => `s${i + 1}`).join("\n") + "\n");
    await writeFile(`${repo.dir}/bundle.min.js`, `${"é".repeat(40_000)}${"z".repeat(10_000)}\n`);
    await run(["mkfifo", `${repo.dir}/pipe`], { cwd: repo.dir });

    const [first, later, short, past, bundle, pipe] = await toolsInReview(
      [read("big.txt"), ["read", { path: "big.txt", offset: 4990, limit: 5 }], read("short.txt"), ["read", { path: "big.txt", offset: 9000 }], read("bundle.min.js"), read("pipe")],
      { runDir },
      change,
    );

    expect(first).toContain("line 1 ");
    expect(first).not.toContain("line 2001 ");
    expect((first ?? "").length).toBeLessThan(52 * 1024);
    expect(first).toMatch(/\[read lines 1-\d+ of 5000; call read with offset=\d+ to continue\]$/);
    expect(later).toContain("line 4990 ");
    expect(later).toContain("line 4994 ");
    expect(later).not.toContain("line 4995 ");
    expect(short).toMatch(/\ns2000\n\[read lines 1-2000 of 2500; call read with offset=2001 to continue\]$/);
    expect(past).toBe("[offset 9000 is past the end: the file has 5000 lines]");
    expect(new TextEncoder().encode(bundle?.slice(0, bundle.indexOf("\n[line 1 cut")) ?? "").length).toBeLessThanOrEqual(50 * 1024);
    expect(bundle).not.toContain("z");
    expect(bundle).not.toContain("\uFFFD");
    expect(bundle).toContain("[line 1 cut to 51200 of its 90000 bytes;");
    expect(pipe).toContain("read takes a regular file");
  }, piTimeout);
});

describe("trunkr's Pi extension", () => {
  /** The extension as Pi loads it, with its config for a session in `cwd`, and the hooks and tools it registers. */
  async function loaded(cwd: string, denied: string[]) {
    const dir = await tempDir();
    await writeFile(
      `${dir}/config.json`,
      JSON.stringify({
        schema: reportSchema,
        outputFile: `${dir}/output.json`,
        readyFile: `${dir}/ready`,
        nonce: "n",
        reminders: 2,
        refusedSubmissions: 3,
        cwd,
        sandbox: { bwrap: bwrapPath, denied, env: { PATH: "/usr/bin:/bin" } },
        outputBytes: 50 * 1024,
        outputLines: 2000,
        readBytes: 50 * 1024,
        readLines: 2000,
        commandSeconds: 60,
        maxCommandSeconds: 300,
      }),
    );
    const before = process.env.TRUNKR_PI_CONFIG;
    process.env.TRUNKR_PI_CONFIG = `${dir}/config.json`;
    const tools = new Map<string, { execute(id: string, params: unknown): Promise<{ content: { text: string }[] }> }>();
    let toolCall: (event: { toolName: string; input: unknown }) => { block: true; reason: string } | undefined = () => undefined;
    let toolEnd = (_event: { toolName: string; isError: boolean }, _ctx: { abort(): void }) => {};
    trunkrExtension({
      registerTool: (tool: any) => tools.set(tool.name, tool),
      on: (event: string, handler: any) => {
        if (event === "tool_call") toolCall = handler;
        if (event === "tool_execution_end") toolEnd = handler;
      },
      setActiveTools: () => {},
      getActiveTools: () => [],
      getAllTools: () => [],
    } as any);
    if (before === undefined) delete process.env.TRUNKR_PI_CONFIG;
    else process.env.TRUNKR_PI_CONFIG = before;
    return { tools, toolEnd, toolCall: (toolName: string, input: unknown) => toolCall({ toolName, input }) };
  }

  test("aborts in Pi on the third refused submission even before the supervisor reads any events", async () => {
    const { toolEnd } = await loaded(await tempDir(), []);
    const ctx = new AbortController();
    const refused = { toolName: "submit_output", isError: true };

    toolEnd(refused, ctx);
    toolEnd({ toolName: "read", isError: true }, ctx);
    toolEnd(refused, ctx);
    expect(ctx.signal.aborted).toBe(false);

    toolEnd(refused, ctx);
    expect(ctx.signal.aborted).toBe(true);
  });

  test("checks a path when the call is accepted, and again on the real path when the tool reads it", async () => {
    const root = await realpath(await tempDir());
    const checkout = `${root}/checkout`;
    await plant(`${checkout}/notes.txt`, "allowed canary");
    const secret = await plant(`${checkout}/.env`);
    const extension = await loaded(checkout, [secret]);

    expect(extension.toolCall("read", { path: "notes.txt" })).toBe(undefined);
    expect(extension.toolCall("read", { path: ".env" })?.block).toBe(true);
    expect(extension.toolCall("read", { path: "@/proc/self/environ" })?.block).toBe(true);
    // A call that got past the first check, as one whose input changed afterwards would.
    const error = await extension.tools.get("read")?.execute("1", { path: ".env" }).catch((e: Error) => e);
    expect(String(error)).toContain("refused: ");
    expect(String(error)).not.toContain("planted secret");
  });
});

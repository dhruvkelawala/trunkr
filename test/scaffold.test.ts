import { describe, expect, test } from "bun:test";

const repo = `${import.meta.dir}/..`;
// A missing file reads as empty, so the test fails on what the file must say.
async function read(path: string): Promise<string> {
  const file = Bun.file(`${repo}/${path}`);
  return (await file.exists()) ? file.text() : "";
}

describe("licensing", () => {
  test("LICENSE is the Apache License 2.0", async () => {
    const license = await read("LICENSE");
    expect(license).toContain("Apache License");
    expect(license).toContain("Version 2.0, January 2004");
    expect(license).toContain("http://www.apache.org/licenses/");
  });

  test("NOTICE credits Argent Labs for Lakitu and Alibaba for open-code-review", async () => {
    const notice = await read("NOTICE");
    expect(notice).toMatch(/Argent Labs/);
    expect(notice).toMatch(/Lakitu/);
    expect(notice).toMatch(/with permission/);
    expect(notice).toMatch(/Alibaba/);
    expect(notice).toMatch(/open-code-review/);
  });
});

describe("toolchain", () => {
  test("package.json pins Bun 1.4.x, has TypeScript as its only dev dependency and no runtime dependencies", async () => {
    const pkg = JSON.parse((await read("package.json")) || "{}");
    expect(pkg.packageManager).toMatch(/^bun@1\.4\.\d+$/);
    expect(pkg.engines?.bun).toMatch(/^1\.4\./);
    expect(Object.keys(pkg.devDependencies ?? {})).toEqual(["typescript"]);
    expect(pkg.dependencies).toBe(undefined);
    expect(pkg.optionalDependencies).toBe(undefined);
    expect(pkg.peerDependencies).toBe(undefined);
    expect(pkg.scripts?.test).toBe("bun test --parallel");
    expect(pkg.scripts?.typecheck).toMatch(/tsc --noEmit/);
  });
});

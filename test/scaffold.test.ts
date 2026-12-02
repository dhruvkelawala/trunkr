import { describe, expect, test } from "bun:test";

const repo = new URL("../", import.meta.url);
// A missing file reads as empty, so the test fails on what the file must say.
async function read(path: string): Promise<string> {
  const file = Bun.file(new URL(path, repo));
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

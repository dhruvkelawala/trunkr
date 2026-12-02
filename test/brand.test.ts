import { describe, expect, test } from "bun:test";
import * as brand from "../src/brand.ts";
import * as markers from "../src/markers.ts";

const src = `${import.meta.dir}/../src`;

describe("brand", () => {
  test("the display name is trunkr", () => {
    expect(brand.displayName).toBe("trunkr");
  });
});

describe("comment markers", () => {
  test("are the fixed internal IDs the spec names", () => {
    expect(markers.markers).toEqual({
      summary: "trunkr:summary",
      state: "trunkr:state",
      finding: "trunkr:finding",
    });
  });

  // Hidden state already posted on GitHub carries these IDs, so a rebrand
  // must not change them. The cheapest guard is that markers.ts reads nothing.
  test("do not depend on the brand module", async () => {
    const source = await Bun.file(`${src}/markers.ts`).text();
    expect(source).not.toMatch(/\bimport\b/);
  });
});

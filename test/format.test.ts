import { expect, test } from "bun:test";
import { format, type Outcome } from "../src/format.ts";
import type { Report } from "../src/report.ts";

function summary(coverage: Partial<Report["coverage"]>): string {
  const outcome: Outcome = {
    status: "complete", reason: null, head: null, base: null, engine: "fake", model: null,
    findings: [], fix_count: 0, fixed: [], since: null, score: null, state: null, verify_ran: false, dropped: 0,
    coverage: { status: "incomplete", all_changed_files: 3, selected_files: 3, reviewed_files: 1, ...coverage },
    selection: {
      selected: [{ path: "app.ts", status: "M" }, { path: "lib.ts", status: "A" }, { path: "a\nb.ts", status: "A" }],
      leftOut: [],
    },
    snapshot: null, usage: [], timings: [],
  };
  return format(outcome).summary;
}

test("lists skipped files with quoted paths, reasons and context limits", () => {
  const text = summary({
    skipped: [{ path: "lib.ts", reason: "Too large" }, { path: "a\nb.ts", reason: "Diff unavailable" }],
    context_limits: ["No build logs", "Missing schema"],
  });
  expect(text).toContain('Not reviewed (2):\n\n- `lib.ts`: Too large\n- `"a\\nb.ts"`: Diff unavailable');
  expect(text).toContain("Context limits:\n\n- No build logs\n- Missing schema");
  expect(text).not.toContain("gave no reason");
});

test("counts files without reasons when skipped entries are missing", () => {
  const text = summary({ context_limits: [] });
  expect(text).toContain("The reviewer gave no reason for 2 files.");
  expect(text).not.toContain("Not reviewed (");
  expect(text).not.toContain("Context limits:");
});

test("ignores skipped paths outside the selection when counting reasons", () => {
  const text = summary({
    skipped: [{ path: "lib.ts", reason: "Too large" }, { path: "other.ts", reason: "Unknown file" }],
  });
  expect(text).toContain("Not reviewed (1):\n\n- `lib.ts`: Too large");
  expect(text).not.toContain("other.ts");
  expect(text).not.toContain("Unknown file");
  expect(text).toContain("The reviewer gave no reason for 1 file.");
});

test("keeps the complete review summary byte-for-byte unchanged", () => {
  expect(summary({ status: "complete", reviewed_files: 3, skipped: [], context_limits: [] })).toBe(
    '<!-- trunkr:summary -->\n# trunkr review\n\n' +
    '- Engine: fake\n- Coverage: 3 of 3 selected files reviewed (3 changed), complete\n' +
    '- Findings: 0 to act on, 0 to consider (0 dropped by verify)\n\n' +
    '## Files\n\nSelected (3):\n\n- `app.ts`\n- `lib.ts`\n- `"a\\nb.ts"`\n',
  );
});

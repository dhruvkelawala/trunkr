// The review report and verify verdicts, ported from Lakitu's report.schema.json
// and codex-review.mjs (Argent Labs, with permission; see NOTICE).

import { plainFlowchart } from "./flowchart.ts";

type Schema =
  | { type: "string"; enum?: readonly string[] }
  | { type: "integer" }
  | { type: "array"; items: Schema; maxItems?: number }
  | { type: "object"; required?: readonly string[]; properties: Record<string, Schema> };

const severity = ["critical", "high", "medium", "low"] as const;
const category = ["security", "performance", "concurrency", "correctness", "data", "operations", "tests"] as const;
const confidence = ["high", "medium", "low"] as const;
const tiers = ["fix", "note"] as const;
const frequencies = ["common", "plausible", "rare"] as const;
const frequencyField = { type: "string", enum: frequencies } as const;

export const reportSchema = {
  type: "object",
  required: ["change_model", "findings", "coverage"],
  properties: {
    change_model: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["path", "severity", "category", "confidence", "title", "input", "operation", "consequence"],
        properties: {
          path: { type: "string" },
          start_line: { type: "integer" },
          end_line: { type: "integer" },
          severity: { type: "string", enum: severity },
          category: { type: "string", enum: category },
          confidence: { type: "string", enum: confidence },
          title: { type: "string" },
          input: { type: "string" },
          operation: { type: "string" },
          consequence: { type: "string" },
          suggestion: { type: "string" },
        },
      },
    },
    coverage: {
      type: "object",
      required: ["status", "all_changed_files", "selected_files", "reviewed_files"],
      properties: {
        status: { type: "string", enum: ["complete", "incomplete", "nothing-selected"] },
        all_changed_files: { type: "integer" },
        selected_files: { type: "integer" },
        reviewed_files: { type: "integer" },
        skipped: {
          type: "array",
          items: {
            type: "object",
            required: ["path", "reason"],
            properties: { path: { type: "string" }, reason: { type: "string" } },
          },
        },
        context_limits: { type: "array", items: { type: "string" } },
      },
    },
  },
} as const satisfies Schema;

export const walkthroughSchema = {
  type: "object",
  required: ["summary", "changes"],
  properties: {
    summary: { type: "string" },
    changes: {
      type: "array", maxItems: 8,
      items: {
        type: "object",
        required: ["area", "files", "what"],
        properties: {
          area: { type: "string" },
          files: { type: "array", items: { type: "string" } },
          what: { type: "string" },
        },
      },
    },
    flow: { type: "string" },
  },
} as const satisfies Schema;

export type Walkthrough = {
  summary: string;
  changes: { area: string; files: string[]; what: string }[];
  flow?: string;
};

const reviewFindingSchema = reportSchema.properties.findings.items;
const savedFindingSchema = {
  ...reviewFindingSchema,
  properties: { ...reviewFindingSchema.properties, tier: { type: "string", enum: tiers }, frequency: frequencyField },
} as const satisfies Schema;

function reportWith(items: Schema) {
  return { ...reportSchema, properties: { ...reportSchema.properties, findings: { type: "array", items } } } as const;
}

function withFrequency(schema: Extract<Schema, { type: "object" }>, required: boolean) {
  return {
    ...schema,
    required: [...(schema.required ?? []), ...(required ? ["frequency"] : [])],
    properties: { ...schema.properties, frequency: frequencyField },
  };
}

const savedReportSchema = reportWith(savedFindingSchema);
const frequencyReportSchema = reportWith(withFrequency(reviewFindingSchema, true));

const answer = ["yes", "no", "unclear"] as const;

export const verdictSchema = {
  type: "object",
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        required: ["index", "new_in_change", "intended", "premise", "matters", "reason"],
        properties: {
          index: { type: "integer" },
          new_in_change: { type: "string", enum: answer },
          intended: { type: "string", enum: answer },
          premise: { type: "string", enum: ["holds", "fails", "unclear"] },
          matters: { type: "string", enum: answer },
          reason: { type: "string" },
        },
      },
    },
  },
} as const satisfies Schema;

function verdictsWithFrequency(required: boolean) {
  const verdicts = verdictSchema.properties.verdicts;
  return {
    ...verdictSchema,
    properties: { verdicts: { ...verdicts, items: withFrequency(verdicts.items, required) } },
  };
}

const savedVerdictSchema = verdictsWithFrequency(false);
const frequencyVerdictSchema = verdictsWithFrequency(true);

export function passSchemas(frequencyChecks: boolean): { review: object; verify: object } {
  return frequencyChecks ? { review: frequencyReportSchema, verify: frequencyVerdictSchema } : { review: reportSchema, verify: verdictSchema };
}

export const frequencyChecksEnabled = (env: Record<string, string | undefined>): boolean => env.TRUNKR_TRY_FINDING_TIERS === "1";

export type Finding = {
  path: string;
  start_line?: number;
  end_line?: number;
  severity: (typeof severity)[number];
  category: (typeof category)[number];
  confidence: (typeof confidence)[number];
  title: string;
  input: string;
  operation: string;
  consequence: string;
  suggestion?: string;
  tier?: (typeof tiers)[number];
  frequency?: (typeof frequencies)[number];
};

export type TieredFinding = Finding & Required<Pick<Finding, "tier">>;

export function withTier<T extends Finding>(finding: T): T & TieredFinding {
  return { ...finding, tier: finding.tier ?? "fix" };
}

export type Report = {
  change_model: string;
  findings: Finding[];
  coverage: {
    status: "complete" | "incomplete" | "nothing-selected";
    all_changed_files: number;
    selected_files: number;
    reviewed_files: number;
    skipped?: { path: string; reason: string }[];
    context_limits?: string[];
  };
};

export type Verdict = {
  index: number;
  new_in_change: (typeof answer)[number];
  intended: (typeof answer)[number];
  premise: "holds" | "fails" | "unclear";
  matters: (typeof answer)[number];
  reason: string;
  frequency?: (typeof frequencies)[number];
};

export class InvalidOutput extends Error {
  override name = "InvalidOutput";
}

function check(value: unknown, schema: Schema, at: string, strict = false): void {
  const fail = (what: string) => {
    throw new InvalidOutput(`${at} ${what}`);
  };
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") fail("is not a string");
      if (schema.enum && !schema.enum.includes(value as string)) fail(`is not one of ${schema.enum.join(", ")}`);
      return;
    case "integer":
      if (!Number.isInteger(value)) fail("is not an integer");
      return;
    case "array":
      if (!Array.isArray(value)) fail("is not an array");
      if (schema.maxItems !== undefined && (value as unknown[]).length > schema.maxItems) fail("has too many items");
      (value as unknown[]).forEach((item, index) => check(item, schema.items, `${at}[${index}]`, strict));
      return;
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) fail("is not an object");
      const record = value as Record<string, unknown>;
      for (const name of schema.required ?? []) if (!(name in record)) fail(`is missing ${name}`);
      if (strict) for (const name of Object.keys(record)) if (!Object.hasOwn(schema.properties, name)) fail(`has ${name}, which the schema doesn't name`);
      for (const [name, property] of Object.entries(schema.properties)) {
        if (record[name] !== undefined && record[name] !== null) check(record[name], property, `${at}.${name}`, strict);
      }
    }
  }
}

/**
 * Why `value` breaks `schema` read strictly, or null when it conforms: a null property counts
 * as absent, and a property the schema doesn't name is an error.
 */
export function strictError(value: unknown, schema: object): string | null {
  try {
    check(withoutNulls(value), schema as Schema, "output", true);
    return null;
  } catch (error) {
    if (error instanceof InvalidOutput) return error.message;
    throw error;
  }
}

type JsonSchema = {
  readonly type?: unknown;
  readonly enum?: readonly unknown[];
  readonly items?: object;
  readonly properties?: Readonly<Record<string, object>>;
  readonly required?: readonly string[];
};

/**
 * The schema as OpenAI's strict structured output needs it: every property required and no
 * extra properties. Optional properties become nullable instead.
 */
export function strictSchema(input: object): Record<string, unknown> {
  const schema = input as JsonSchema;
  const copy: Record<string, unknown> = { ...schema };
  if (schema.properties) {
    const required = new Set(schema.required ?? []);
    copy.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, property]) => {
        const strict = strictSchema(property);
        if (required.has(name)) return [name, strict];
        const values = strict.enum as unknown[] | undefined;
        return [name, { ...strict, type: [strict.type, "null"], ...(values ? { enum: [...values, null] } : {}) }];
      }),
    );
    copy.required = Object.keys(schema.properties);
    copy.additionalProperties = false;
  }
  if (schema.items) copy.items = strictSchema(schema.items);
  return copy;
}

function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== null)
      .map(([name, item]) => [name, withoutNulls(item)]),
  );
}

function parse(text: string, schema: Schema, what: string, strict = false): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new InvalidOutput(`${what} is not valid JSON`);
  }
  value = withoutNulls(value);
  check(value, schema, what, strict);
  return value;
}

export function parseWalkthrough(text: string): Walkthrough {
  if (text.length > 128 * 1024) throw new InvalidOutput("walkthrough is too large");
  const result = parse(text, walkthroughSchema, "walkthrough", true) as Walkthrough;
  const { summary, changes } = result;
  if (!summary.trim() || changes.some(row => !row.area.trim() || !row.what.trim() || !row.files.length || row.files.some(path => !path.trim()))) {
    throw new InvalidOutput("walkthrough contains an empty field");
  }
  const flow = plainFlowchart(result.flow);
  return { summary, changes, ...(flow ? { flow } : {}) };
}

export function parseReport(text: string): Omit<Report, "findings"> & { findings: TieredFinding[] } {
  const report = parse(text, savedReportSchema, "review report") as Report;
  const findings = report.findings.map((finding) => {
    const fields = Object.entries(finding).filter(([name]) => Object.hasOwn(savedFindingSchema.properties, name));
    return withTier(Object.fromEntries(fields) as Finding);
  });
  return { ...report, findings };
}

/** One verdict per finding, in the findings' order. Throws InvalidOutput unless every finding has exactly one. */
export function parseVerdicts(findings: Finding[], text: string): Verdict[] {
  const { verdicts } = parse(text, savedVerdictSchema, "verify verdicts") as { verdicts: Verdict[] };
  const byIndex = new Map<number, Verdict>();
  for (const verdict of verdicts) {
    if (verdict.index < 0 || verdict.index >= findings.length) {
      throw new InvalidOutput(`verdict for unknown finding ${verdict.index}`);
    }
    if (byIndex.has(verdict.index)) throw new InvalidOutput(`more than one verdict for finding ${verdict.index}`);
    byIndex.set(verdict.index, verdict);
  }
  return findings.map((_, index) => {
    const verdict = byIndex.get(index);
    if (!verdict) throw new InvalidOutput(`no verdict for finding ${index}`);
    return verdict;
  });
}

/**
 * The pairs the same-problem check confirmed. A missing answer, or two that disagree, confirms nothing: the
 * finding is then shown as new, which is safer than losing the whole review over it.
 */
export function confirmedIndexes(text: string): Set<number> {
  const { verdicts } = parse(text, savedVerdictSchema, "same-problem verdicts") as { verdicts: Verdict[] };
  const denied = new Set(verdicts.filter(({ premise }) => premise !== "holds").map(({ index }) => index));
  return new Set(verdicts.map(({ index }) => index).filter(index => !denied.has(index)));
}

/**
 * Splits findings by their verdicts, keeping order. A finding survives only when no check
 * fails, and an unsettled check keeps it only at high or critical severity.
 */
export function applyVerdicts(findings: Finding[], verdicts: Verdict[], frequencyChecks = false, interaction = false): { kept: Finding[]; dropped: Finding[] } {
  const kept: Finding[] = [];
  const dropped: Finding[] = [];
  findings.forEach((finding, index) => {
    const verdict = verdicts[index] as Verdict;
    // An interaction must be attributable to both changes, even at high severity.
    if ((interaction && verdict.new_in_change !== "yes") || !keeps(finding, verdict)) {
      dropped.push(finding);
      return;
    }
    const frequency = frequencyChecks ? verdict.frequency ?? finding.frequency : undefined;
    if (frequency === undefined) {
      kept.push(finding);
      return;
    }
    const needsFix = finding.severity === "high" || finding.severity === "critical" || frequencyExempt.has(finding.category);
    kept.push({ ...finding, frequency, tier: frequency === "rare" && !needsFix ? "note" : "fix" });
  });
  return { kept, dropped };
}

const frequencyExempt = new Set<Finding["category"]>(["security", "data", "concurrency"]);

function keeps(finding: Finding, verdict: Verdict): boolean {
  if (verdict.new_in_change === "no" || verdict.intended === "yes" || verdict.premise === "fails" || verdict.matters === "no") {
    return false;
  }
  const unsettled = [verdict.new_in_change, verdict.intended, verdict.premise, verdict.matters].includes("unclear");
  return !unsettled || finding.severity === "high" || finding.severity === "critical";
}

/** Whether `value` is a finding as the report schema defines it. Extra properties are allowed. */
export function isFinding(value: unknown): value is Finding {
  try {
    check(value, savedFindingSchema, "finding");
    return true;
  } catch {
    return false;
  }
}

// The Codex engine: each pass is one fresh, sandboxed `codex exec` session against a
// Responses API endpoint. Ported from Lakitu's scripts/codex-review.mjs (Argent Labs,
// with permission; see NOTICE).
import type { Change } from "./change.ts";
import { openSession, type LaunchOptions } from "./codex-launch.ts";
import type { Engine, PassUsage } from "./engine.ts";
import { renderVerifyPrompt } from "./prompt.ts";

export type CodexEngineOptions = LaunchOptions & { effort: string; verifyEffort: string };

const hostNote = (what: string) =>
  [
    "",
    "",
    "## Host note",
    "",
    "This run has a shell and no other tools. Read files with `cat`, `sed -n` or `git show`, and search with `rg` or `git grep`; pipes are fine.",
    `Do not modify any file. Your final message is the structured ${what}.`,
  ].join("\n");

type JsonSchema = { type?: unknown; enum?: unknown[]; properties?: Record<string, JsonSchema>; required?: readonly string[]; [key: string]: unknown };

/**
 * The schema as OpenAI's strict structured output needs it: every property required and no
 * extra properties. Optional properties become nullable instead.
 */
export function strictSchema(schema: JsonSchema): JsonSchema {
  const copy: JsonSchema = { ...schema };
  if (schema.properties) {
    const required = new Set(schema.required ?? []);
    copy.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, property]) => {
        const strict = strictSchema(property);
        if (required.has(name)) return [name, strict];
        return [name, strict.enum ? { ...strict, enum: [...strict.enum, null] } : { ...strict, type: [strict.type, "null"] }];
      }),
    );
    copy.required = Object.keys(schema.properties);
    copy.additionalProperties = false;
  }
  if (schema.items) copy.items = strictSchema(schema.items as JsonSchema);
  return copy;
}

export function codexEngine(options: CodexEngineOptions): Engine {
  const usage: PassUsage[] = [];

  async function pass(name: PassUsage["pass"], change: Change, prompt: string, schema: object, effort: string): Promise<string> {
    const session = await openSession(options, change);
    try {
      const result = await session.exec({ prompt, schema: strictSchema(schema as JsonSchema), effort });
      usage.push(...result.usage.map((tokens) => ({ pass: name, ...tokens })));
      if (result.code !== 0) throw new Error(`codex exited ${result.code} in the ${name} pass${result.error ? `: ${result.error}` : ""}`);
      if (result.lastMessage === null) throw new Error(`codex left no final message in the ${name} pass`);
      return result.lastMessage;
    } finally {
      await session.close();
    }
  }

  return {
    name: "codex",
    async preflight() {
      return { ok: true };
    },
    review: ({ prompt, schema, change }) => pass("review", change, prompt + hostNote("report"), schema, options.effort),
    verify: ({ findings, schema, change }) =>
      pass("verify", change, renderVerifyPrompt(change, findings) + hostNote("list of verdicts"), schema, options.verifyEffort),
    usage: () => [...usage],
  };
}

// trunkr's extension for Pi, loaded into the Pi process with `-e`. It registers the only tools a
// review may use, blocks every other tool call, takes the structured output through
// `submit_output` checked against the strict schema, and reminds a model that stops without it.
// Its settings come from the JSON file named by TRUNKR_PI_CONFIG, written by the engine.
import { readFileSync, writeFileSync } from "node:fs";
import { strictError, strictSchema } from "../report.ts";

export type ExtensionConfig = {
  /** The pass's output schema, as the pipeline gave it. */
  schema: object;
  /** Where a valid submission is written. */
  outputFile: string;
  /** Written with `nonce` once the tools are registered and active, so the engine knows this extension loaded. */
  readyFile: string;
  nonce: string;
  /** How many times a model that stops without a valid submission is told to submit. */
  reminders: number;
};

/** The tools a review may use. Any other tool call is blocked here and stops the session in the engine. */
export const reviewTools = ["submit_output"] as const;

type ToolResult = { content: { type: "text"; text: string }[]; details: unknown; terminate?: boolean };

/** The part of Pi's ExtensionAPI this extension uses. */
type PiApi = {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: object;
    constrainedSampling?: { type: "json_schema"; strict: "prefer" };
    executionMode?: "sequential";
    execute(id: string, params: unknown): Promise<ToolResult>;
  }): void;
  on(event: "tool_call", handler: (event: { toolName: string; input: unknown }) => { block: true; reason: string } | undefined): void;
  on(event: "agent_before_settle", handler: (event: { outcome: string; entries: unknown[] }) => { entries: unknown[]; continue: true } | undefined): void;
  on(event: "session_start", handler: () => void): void;
  setActiveTools(names: string[]): void;
  getActiveTools(): string[];
  getAllTools(): { name: string; sourceInfo?: { source?: string } }[];
};

export default function trunkrExtension(pi: PiApi): void {
  const config = JSON.parse(readFileSync(process.env.TRUNKR_PI_CONFIG ?? "", "utf8")) as ExtensionConfig;
  const allowed = new Set<string>(reviewTools);
  let submitted = false;
  let reminded = 0;

  pi.registerTool({
    name: "submit_output",
    label: "Submit output",
    description: "Submit the final structured JSON output. Call it once, as your last action, with the complete object the schema describes.",
    promptSnippet: "Submit the final structured output and finish.",
    promptGuidelines: ["When the work is done, call submit_output once with the complete JSON object; pass null for an optional field you leave out."],
    parameters: strictSchema(config.schema),
    // Strict function calling where the model's API allows it; Pi leaves it off for Claude.
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    executionMode: "sequential",
    async execute(_id, params) {
      // Pi has already checked `params` against the strict schema, coercing loose types; this
      // check is trunkr's own, against the pipeline's schema, so nothing else reaches the output.
      const error = strictError(params, config.schema);
      if (error) throw new Error(`${error}. Fix it and call submit_output again with the whole object.`);
      writeFileSync(config.outputFile, JSON.stringify(params));
      submitted = true;
      return { content: [{ type: "text", text: "Output recorded." }], details: undefined, terminate: true };
    },
  });

  pi.on("tool_call", (event) => (allowed.has(event.toolName) ? undefined : { block: true, reason: `${event.toolName} is not a tool this review may use` }));

  pi.on("agent_before_settle", (event) => {
    if (submitted || event.outcome !== "completed" || reminded >= config.reminders) return undefined;
    reminded += 1;
    const reminder = {
      type: "custom_message",
      customType: "trunkr-submit-output",
      content: "You stopped without a valid submission. Call submit_output now with the complete JSON object the schema describes.",
      display: false,
    };
    return { entries: [...event.entries, reminder], continue: true };
  });

  pi.on("session_start", () => {
    const ours = new Set(pi.getAllTools().filter((tool) => tool.sourceInfo?.source !== "builtin").map((tool) => tool.name));
    const missing = reviewTools.filter((name) => !ours.has(name));
    if (missing.length > 0) throw new Error(`trunkr's tools did not register: ${missing.join(", ")}`);
    pi.setActiveTools([...reviewTools]);
    const active = pi.getActiveTools();
    if (active.length !== reviewTools.length || !active.every((name) => allowed.has(name))) {
      throw new Error(`Pi activated ${active.join(", ")} instead of trunkr's tools`);
    }
    writeFileSync(config.readyFile, config.nonce, { flag: "wx" });
  });
}

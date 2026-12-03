// trunkr's extension for Pi, loaded into the Pi process with `-e`. It registers the only tools a
// review may use, blocks every other tool call, takes the structured output through
// `submit_output` checked against the strict schema, and reminds a model that stops without it.
// Pi has no sandbox of its own: `bash` runs each command in bubblewrap after the restricted
// shell check passes. Its settings come from the JSON file named by TRUNKR_PI_CONFIG, written by
// the engine.
import { readFileSync, writeFileSync } from "node:fs";
import { strictError, strictSchema } from "../report.ts";
import { runSandboxed, type Sandbox } from "./sandbox.ts";
import { shellRefusal } from "./shell.ts";
import { OutputTail } from "./tail.ts";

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
  /** The folder the session's tools work in: the checkout, or an empty folder. */
  cwd: string;
  sandbox: Sandbox;
  /** How much of a command's output reaches the model, from its end. */
  outputBytes: number;
  outputLines: number;
  /** How long a command may run, by default and at most. */
  commandSeconds: number;
  maxCommandSeconds: number;
};

/** The tools a review may use. Any other tool call is blocked here and stops the session in the engine. */
export const reviewTools = ["bash", "submit_output"] as const;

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
    execute(id: string, params: any, signal?: AbortSignal): Promise<ToolResult>;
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

  pi.registerTool({
    name: "bash",
    label: "bash",
    description:
      "Run a read-only command in a sandbox with no network and a read-only filesystem. Allowed: git diff, show, log, grep, blame, status, " +
      "ls-files, ls-tree, cat-file, rev-parse, merge-base; rg, grep, cat, head, tail, sed -n 'N,Mp', wc, sort, uniq, cut, tr, nl, jq, ls, stat, " +
      "file, diff and echo, joined with |, ;, && or ||. No variables, globs, redirections other than 2>/dev/null, or subshells. " +
      `Output is cut to its last ${config.outputLines} lines or ${config.outputBytes / 1024} KiB.`,
    promptSnippet: "Run read-only commands such as git diff, git show, git log and rg in a sandbox.",
    parameters: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string", description: "The read-only command to run." },
        timeout: { type: "number", description: `Seconds before the command is stopped; default ${config.commandSeconds}, at most ${config.maxCommandSeconds}.` },
      },
      additionalProperties: false,
    },
    async execute(_id, params: { command: string; timeout?: number }, signal) {
      // Checked again where it runs, whatever happened to the call since it was accepted.
      const refusal = shellRefusal(params.command);
      if (refusal) throw new Error(`refused: ${refusal}`);
      const seconds = Math.min(Math.max(1, params.timeout ?? config.commandSeconds), config.maxCommandSeconds);
      const tail = new OutputTail(config.outputBytes, config.outputLines);
      const ran = await runSandboxed(config.sandbox, config.cwd, ["/bin/bash", "-c", params.command], { tail, timeoutMs: seconds * 1000, ...(signal ? { signal } : {}) });
      const output = tail.text() || "(no output)";
      if (ran.timedOut) throw new Error(`${output}\n[stopped after ${seconds} s]`);
      if (ran.code !== 0) throw new Error(`${output}\n[exit code ${ran.code}]`);
      return { content: [{ type: "text", text: output }], details: undefined };
    },
  });

  pi.on("tool_call", (event) => {
    if (!allowed.has(event.toolName)) return { block: true, reason: `${event.toolName} is not a tool this review may use` };
    if (event.toolName === "bash") {
      const command = (event.input as { command?: unknown }).command;
      const refusal = typeof command === "string" ? shellRefusal(command) : "the command is not text";
      if (refusal) return { block: true, reason: `refused: ${refusal}` };
    }
    return undefined;
  });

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

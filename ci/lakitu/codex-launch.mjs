// Builds the Codex CLI command line and environment for a run inside a pull
// request's checkout, so that nothing the pull request adds, and nothing from
// this machine's own Codex or home setup, reaches the model as instructions,
// tools or credentials. Used by codex-review.mjs and the bench judges.
//
// The checkout is data. Codex starts in it, because the review prompt runs
// git and ocr from the repository root, but:
// - HOME and CODEX_HOME are fresh empty directories, so no personal skills,
//   config, rules or sign-in load;
// - project instructions (AGENTS.md and friends) and every skill are off,
//   including each SKILL.md the checkout carries, by path;
// - apps, plugins, hooks, agents, web search and similar surfaces are off;
// - the model's shell inherits only core variables, never the broker key;
// - the sandbox has no network and can read the filesystem except CODEX_HOME
//   and, under the home directory, everything but the paths a run needs
//   (its run directory and the Node install that holds ocr). That keeps out
//   dependency caches a CI runner would not have, personal config, the
//   benchmark's answers and other runs.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";

export const FEATURES_OFF = [
  "apps", "browser_use", "browser_use_external", "computer_use", "goals", "hooks",
  "image_generation", "multi_agent", "plugin_sharing", "plugins", "remote_plugin",
  "shell_snapshot", "skill_mcp_dependency_install", "skill_search", "sleep_tool",
  "tool_suggest", "workspace_dependencies", "worktrees",
];

// Event items a review or judge run may produce. Anything else stops the run.
export const ALLOWED_ITEMS = new Set(["agent_message", "command_execution", "reasoning"]);

const toml = (value) => JSON.stringify(value);

// Every SKILL.md under the checkout's skill directories, at any depth.
export function checkoutSkills(checkout) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 6 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.name === "SKILL.md") found.push(path);
    }
  };
  for (const root of [".agents/skills", ".codex/skills", ".claude/skills"]) walk(join(checkout, root), 0);
  return found;
}

// The Node install that holds ocr, e.g. ~/.nvm/versions/node/v24.22.1.
export function ocrNodeRoot() {
  const which = spawnSync("sh", ["-c", "command -v ocr"], { encoding: "utf8" }).stdout?.trim();
  return which ? dirname(dirname(which)) : undefined;
}

// On macOS /usr/bin/git is a shim that needs a writable temp directory, which
// the read-only sandbox denies, and OCR then fails. Put the real binary first,
// then the Node install that holds ocr, so its node is the one that runs it.
function reviewPath() {
  const execPath = spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout?.trim();
  const gitBin = execPath && join(dirname(dirname(execPath)), "bin");
  const nodeRoot = ocrNodeRoot();
  const first = [gitBin && existsSync(join(gitBin, "git")) && gitBin, nodeRoot && join(nodeRoot, "bin")].filter(Boolean);
  return [...first, process.env.PATH].join(delimiter);
}

// Filesystem access for the sandbox: read everything, except CODEX_HOME and,
// under home, every entry that is not on the way to a readable path. Ancestors
// stay readable, because node and git stat each component of a path.
export function filesystemPolicy({ codexHome, readable = [], home = homedir() }) {
  const realHome = realpathSync(home);
  const under = readable.map((path) => realpathSync(resolve(path))).filter((path) => path.startsWith(realHome + sep));
  // A path inside another readable path is already readable; walking down to
  // it would deny its readable parent's other entries.
  const keep = under.filter((path) => !under.some((other) => path.startsWith(other + sep)));
  const policy = { "/": "read" };
  for (const target of keep) {
    let dir = realHome;
    for (const part of relative(realHome, target).split(sep)) {
      for (const child of readdirSync(dir)) {
        const path = join(dir, child);
        // Bubblewrap cannot mount over a symlink (seen with ~/.ghcup on
        // WarpBuild runners), and denying one hides nothing: a target under
        // home is its own entry here, and one outside home is readable anyway.
        if (lstatSync(path).isSymbolicLink()) continue;
        if (!keep.some((kept) => kept === path || kept.startsWith(path + sep))) policy[path] = "none";
      }
      dir = join(dir, part);
    }
  }
  if (keep.length === 0) policy[realHome] = "none";
  policy[codexHome] = "none";
  return policy;
}

// Config overrides shared by `codex exec` and `codex debug prompt-input`.
export function launchConfig({ checkout, codexHome, model, effort, baseUrl, keyEnv, readable = [], home }) {
  const filesystem = Object.entries(filesystemPolicy({ codexHome, readable, home }))
    .map(([path, access]) => `${toml(path)}=${toml(access)}`).join(",");
  const skills = checkoutSkills(checkout).map((path) => `{path=${toml(path)},enabled=false}`);
  const settings = [
    `model=${toml(model)}`,
    "model_provider=broker",
    "model_providers.broker.name=broker",
    `model_providers.broker.base_url=${toml(baseUrl)}`,
    `model_providers.broker.env_key=${toml(keyEnv)}`,
    "model_providers.broker.wire_api=responses",
    `model_reasoning_effort=${toml(effort)}`,
    "project_doc_max_bytes=0",
    "project_root_markers=[]",
    "skills.include_instructions=false",
    "skills.bundled.enabled=false",
    `skills.config=[${skills.join(",")}]`,
    "agents.enabled=false",
    'web_search="disabled"',
    'approval_policy="never"',
    'approvals_reviewer="user"',
    'cli_auth_credentials_store="ephemeral"',
    'shell_environment_policy.inherit="core"',
    "shell_environment_policy.ignore_default_excludes=false",
    `shell_environment_policy.exclude=[${toml(keyEnv)}]`,
    'shell_environment_policy.set={OCR_NO_UPDATE="1"}',
    "allow_login_shell=false",
    'default_permissions="review_ro"',
    `permissions.review_ro={filesystem={${filesystem}},network={enabled=false}}`,
  ];
  return [
    ...settings.flatMap((setting) => ["-c", setting]),
    ...FEATURES_OFF.flatMap((feature) => ["--disable", feature]),
  ];
}

// Fresh HOME and CODEX_HOME, and the only environment Codex itself gets.
export function launchEnv({ keyEnv }) {
  const home = mkdtempSync(join(tmpdir(), "ready-reviewer-home-"));
  const codexHome = mkdtempSync(join(tmpdir(), "ready-reviewer-codex-"));
  const env = {
    PATH: reviewPath(),
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    CODEX_HOME: codexHome,
    [keyEnv]: process.env[keyEnv],
  };
  const cleanup = () => {
    rmSync(home, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
  };
  return { env, home, codexHome, cleanup };
}

// Full `codex exec` argument list for a structured-output run.
export function execArgs(options, { schemaFile, lastMessage, prompt }) {
  return [
    "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--strict-config",
    "--skip-git-repo-check",
    ...launchConfig(options),
    "--output-schema", schemaFile, "-o", lastMessage,
    prompt,
  ];
}

// Item types in a run's event stream that are not allowed. Top-level error
// events are Codex's own reconnect notices ("Reconnecting... 1/5"); a run
// that gives up exits non-zero instead.
export function unexpectedItems(eventsText) {
  const bad = new Set();
  for (const line of eventsText.split("\n")) {
    if (!line) continue;
    let event;
    try { event = JSON.parse(line); } catch { bad.add("unparsed-line"); continue; }
    const item = event.item;
    if (!item?.type || ALLOWED_ITEMS.has(item.type)) continue;
    // Name the server and tool, so a stopped run says what the model reached for.
    bad.add(item.type === "mcp_tool_call" ? `mcp_tool_call(${item.server}/${item.tool})` : item.type);
  }
  return [...bad];
}

// Runs codex and stops it at the first event item outside ALLOWED_ITEMS.
export function runCodex(args, { cwd, env }) {
  return new Promise((resolvePromise) => {
    const child = spawn("codex", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let pending = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) {
        let type;
        try { type = JSON.parse(line).item?.type; } catch { continue; }
        if (type && !ALLOWED_ITEMS.has(type)) child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => resolvePromise({ code: 1, stdout, stderr: `${stderr}${stderr ? "\n" : ""}${error.message}` }));
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

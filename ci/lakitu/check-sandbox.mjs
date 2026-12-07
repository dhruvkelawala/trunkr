// Proves Codex's shell sandbox starts on this machine before any model call.
// Runs `true` under the same permissions profile a review uses and exits with
// the sandbox's status, printing its stderr on failure. On Linux the sandbox
// is bubblewrap, which needs unprivileged user namespaces.
import { spawnSync } from "node:child_process";
import { launchConfig, launchEnv } from "./codex-launch.mjs";

const KEY_ENV = "READY_REVIEWER_SANDBOX_CHECK_KEY";
const launch = launchEnv({ keyEnv: KEY_ENV });
try {
  const all = launchConfig({
    checkout: process.cwd(),
    codexHome: launch.codexHome,
    model: "unused",
    effort: "low",
    baseUrl: "http://127.0.0.1:9/v1",
    keyEnv: KEY_ENV,
    readable: [process.cwd()],
  });
  const permissions = all.flatMap((arg, index) =>
    arg === "-c" && /^(default_permissions|permissions\.)/.test(all[index + 1]) ? ["-c", all[index + 1]] : [],
  );
  const result = spawnSync("codex", ["sandbox", ...permissions, "--", "true"], { env: launch.env, encoding: "utf8" });
  if (result.status !== 0) process.stderr.write(result.stderr || result.error?.message || "sandbox check failed\n");
  process.exitCode = result.status ?? 1;
} finally {
  launch.cleanup();
}

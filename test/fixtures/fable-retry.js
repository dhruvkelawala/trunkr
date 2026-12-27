// Only the CLI subprocess loads this. Keep the real Claude CLI transport and
// error classification, recording each call and skipping the retry delay.
import { mock } from "bun:test";
import { appendFile } from "node:fs/promises";
import * as judges from "../../src/gonogo-judges.ts";

const real = { ...judges };
const record = (event) => appendFile(process.env.HOME + "/calls", event + "\n");
mock.module("../../src/gonogo-judges.ts", () => ({
  ...real,
  claudeJudge(options) {
    const judge = real.claudeJudge(options);
    return {
      ...judge,
      async ask(...args) {
        const reserved = await Bun.file(process.env.HOME + "/.trunkr-calibration-31/20").exists();
        await record(reserved ? "dispatch" : "unreserved dispatch");
        return judge.ask(...args);
      },
    };
  },
  waitForJudgeRetry: () => record("retry"),
}));

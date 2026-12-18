// Preloaded only in the calibration test subprocess. Run trunkr's real range
// replay with the saved engine, and make every judge dispatch observable.
import { mock } from "bun:test";
import { appendFile } from "node:fs/promises";

const spawn = Bun.spawn;
Bun.spawn = (args, options) => {
  if (args[0].endsWith("/bin/trunkr")) args = [...args, "--saved-report", process.env.SAVED];
  return spawn(args, options);
};

function judge(name) {
  return {
    tools: () => "",
    async ask({ prompt, checkout }) {
      await appendFile(process.env.HOME + "/calls", name + "\n");
      const row = (await Bun.file(checkout + "/src/app.ts").text()).trim();
      if (row === "excluded" && name === "neon") throw new Error("isolated failure");
      const defects = [...prompt.matchAll(/^(F\d+)\. /gm)].map(([, id]) => {
        let label = "real";
        if (row === "first" && id === (name === "opus" ? "F1" : "F2")) label = "not-real";
        if (row === "second" && name === "neon" && id === "F1") label = "unsure";
        return { findings: [id], label, worth_fixing: label === "real" ? "yes" : "not-applicable", reason: "" };
      });
      return { answer: { defects } };
    },
  };
}
mock.module("../../src/gonogo-judges.ts", () => ({
  claudeJudge: ({ model }) => judge(model.includes("opus") ? "opus" : "fable"),
  JudgeModelMismatch: class extends Error {}, JudgeToolError: class extends Error {}, waitForJudgeRetry: async () => {},
}));
mock.module("../../src/gonogo-neon-judge.ts", () => ({ neonJudge: () => judge("neon") }));

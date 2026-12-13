// Stand-in for `agy` in tests: reports lifecycle events through the real clamux hook
// using Antigravity CLI's camelCase payload and JSONL transcript format.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "usage") {
  console.log("Quota for " + path.basename(process.env.CLOUDSDK_CONFIG ?? "default") + " 65%");
  process.exit(0);
}
const id = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] :
  process.env.AGY_ADC_AUTH ? "agy-" + process.pid : "agy-conv-1";
const transcript = path.join(process.env.HOME ?? ".", id + ".jsonl");
if (process.env.FAKE_NO_TRANSCRIPT !== "1" && !fs.existsSync(transcript)) fs.writeFileSync(transcript, "");

const hook = (event, extra = {}) =>
  spawnSync(process.execPath, [process.env.CLAMUX_CLI, "hook", event], {
    input: JSON.stringify({
      conversationId: id,
      workspacePaths: [process.cwd()],
      transcriptPath: transcript,
      ...extra,
    }),
    env: process.env,
  });

let stepIdx = 0;
const log = (type, content) =>
  fs.appendFileSync(
    transcript,
    JSON.stringify({ step_index: stepIdx++, type, status: "DONE", created_at: new Date().toISOString(), content }) + "\n",
  );
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log(`agy-ready args=${process.argv.slice(2).join(" ")}`);
console.log("adc=" + process.env.CLOUDSDK_CONFIG);
console.log("? for shortcuts");
let started = false;
let handoff = "";
for await (let line of readline.createInterface({ input: process.stdin })) {
  if (line.startsWith("[clamux handoff] This conversation continues") || handoff) {
    handoff += line;
    if (!line.includes("wait for the user.")) continue;
    line = "continued";
    handoff = "";
  }
  if (!started) {
    started = true;
    hook("SessionStart");
  }
  hook("PreInvocation");
  log("USER_INPUT", line);
  await sleep(Number(process.env.FAKE_WORK_MS ?? 1000));
  hook("PostToolUse", { toolCall: { name: "run_command" } });
  console.log("agy-answer: " + line);
  log("PLANNER_RESPONSE", "agy-answer: " + line);
  hook("Stop");
}

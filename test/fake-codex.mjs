// Exercise the installed hook commands, including Codex's snake_case payload and rollout layout.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const id = args[0] === "resume" ? args[1] : randomUUID();
const home = process.env.CODEX_HOME;
const dir = path.join(home, "sessions", "2026", "04", "13");
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `rollout-2026-04-13T12-00-00-${id}.jsonl`);
const { hooks } = JSON.parse(fs.readFileSync(path.join(home, "hooks.json"), "utf8"));
function hook(event, extra = {}) {
  const input = JSON.stringify({ hook_event_name: event, session_id: id, cwd: process.cwd(), transcript_path: file, ...extra });
  const r = spawnSync(hooks[event][0].hooks[0].command, { shell: true, input });
  if (r.status !== 0) throw new Error(String(r.stderr));
}
function log(type, payload) {
  fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n");
}
if (process.env.FAKE_CODEX_KEYS) {
  process.stdin.setRawMode(true);
  // Main and alternate screens have separate flags. Split the alternate push
  // across writes, as can happen on the way from the PTY to the host.
  process.stdout.write("\x1b[>7u\x1b[?1049h\x1b[>5");
  await new Promise(resolve => setTimeout(resolve, 40));
  process.stdout.write("u\x1b[>1u\x1b[<u\x1b[?1003h\x1b[?1006h");
  console.log("select this text");
  hook("SessionStart");
  let input = "";
  process.stdin.on("data", chunk => {
    input += chunk;
    if (input.includes("\x1b[99;9u")) {
      process.stdout.write("copy shortcut received\x1b[=2;2u");
      input = "";
    }
  });
  await new Promise(() => {});
}
console.log("codex args=" + args.join(" "));
hook("SessionStart", { source: args[0] === "resume" ? "resume" : "startup" });
let pending;
let handoff = "";
for await (let line of readline.createInterface({ input: process.stdin })) {
  if (line.startsWith("[clamux handoff] This conversation continues") || handoff) {
    handoff += line;
    if (!line.includes("wait for the user.")) continue;
    line = "continued";
    handoff = "";
  }
  if (!pending) {
    if (!fs.existsSync(file)) log("session_meta", { id, cwd: process.cwd() });
    hook("UserPromptSubmit");
    log("event_msg", { type: "user_message", message: line });
    hook("PreToolUse", { tool_name: "Bash" });
    if (line === "ask first") {
      pending = line;
      hook("PermissionRequest", { tool_name: "Bash" });
      continue;
    }
  }
  hook("PostToolUse", { tool_name: "Bash" });
  log("event_msg", { type: "agent_message", phase: "commentary", message: "thinking" });
  const text = "codex-answer: " + (pending ?? line);
  pending = null;
  log("turn_context", { model: line === "again" ? "gpt-5.4" : "gpt-test" });
  const info = { last_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 12 }, total_token_usage: { total_tokens: fs.statSync(file).size }, model_context_window: 1000 };
  for (let i = 0; i < 2; i++) log("event_msg", { type: "token_count", info, rate_limits: {
    primary: { window_minutes: 300, used_percent: 22, resets_at: Math.floor(Date.now() / 1000) + 7200 },
  } });
  log("response_item", { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text }] });
  if (line === "no rollout") fs.unlinkSync(file);
  hook("Stop", { last_assistant_message: text });
}

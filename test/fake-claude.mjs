// Stand-in for `claude` in tests: reports lifecycle events through the real clamux hook,
// the way Claude Code would, so the SDK can be tested without a model or a subscription.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

// Like Claude, the transcript exists once a conversation does (FAKE_NO_TRANSCRIPT=1 simulates one that never started).
// FAKE_OWN_TRANSCRIPT=1: one transcript per session, as Claude Code has (sessions running side by side don't share one).
const transcript = path.join(process.env.HOME ?? ".", process.env.FAKE_OWN_TRANSCRIPT === "1" ? `fake-${process.env.CLAMUX_NAME ?? process.pid}.jsonl` : "fake.jsonl");
if (process.env.FAKE_NO_TRANSCRIPT !== "1") fs.writeFileSync(transcript, "");

// A session started by the remote link has no CLAMUX_* from the test (the link scrubs them): use this tree's build.
const cli = process.env.CLAMUX_CLI ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
// FAKE_ENV_DIR: write this process's environment there (the clean-environment test of remote `create`).
if (process.env.FAKE_ENV_DIR) {
  fs.writeFileSync(path.join(process.env.FAKE_ENV_DIR, `${process.env.CLAMUX_NAME ?? process.pid}.json`), JSON.stringify(process.env));
}
// --fork-session: like Claude, the forked conversation gets an id of its own; /clear starts another one.
let sessionId = process.argv.includes("--fork-session") ? `fake-fork-${process.pid}` : "fake-1";
const hook = (event, extra = {}) =>
  spawnSync(process.execPath, [cli, "hook"], {
    input: JSON.stringify({
      hook_event_name: event, session_id: sessionId, cwd: process.cwd(),
      tool_name: "Bash", transcript_path: transcript, ...extra,
    }),
    env: process.env,
  });
const log = (type, content) =>
  fs.appendFileSync(transcript, JSON.stringify({ type, timestamp: new Date().toISOString(), message: { role: type, content } }) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Drawn before SessionStart reports idle, so a test that waits for idle always finds the screen.
console.log(`ready args=${process.argv.slice(2).join(" ")}`);
console.log(`config=${process.env.CLAUDE_CONFIG_DIR ?? "-"}`);
hook("SessionStart");
// FAKE_BRACKETED=1: like Claude Code, ask for bracketed paste and take a prompt as pasted text + Enter
// (a newline inside a paste is part of the prompt; Enter outside one submits it).
async function* bracketedPrompts() {
  process.stdin.setRawMode?.(true);
  process.stdout.write("\x1b[?2004h");
  let buf = "", text = "", pasting = false;
  for await (const chunk of process.stdin) {
    buf += chunk.toString("utf8");
    for (;;) {
      if (pasting) {
        const end = buf.indexOf("\x1b[201~");
        if (end < 0) { text += buf; buf = ""; break; }
        text += buf.slice(0, end); buf = buf.slice(end + 6); pasting = false;
        process.stdout.write(`[pasted ${text.length} chars]`);
      } else if (buf.startsWith("\x1b[200~")) {
        buf = buf.slice(6); pasting = true;
      } else if (buf.startsWith("\r")) {
        buf = buf.slice(1);
        process.stdout.write("\r\n");
        yield text.replace(/\r/g, "\n");
        text = "";
      } else if (buf) {
        const next = buf.search(/\x1b\[200~|\r/);
        const typed = next < 0 ? buf : buf.slice(0, next);
        text += typed; buf = buf.slice(typed.length);
        process.stdout.write(typed);
        if (next < 0) break;
      } else break;
    }
  }
}

// A clamux pipeline stage: reply with the JSON block the runner asks for. $HOME/fake-pipeline/<stage>.jsonl holds
// the replies in order (the last one repeats); <stage>.write, if there, is written to fake-<stage>.txt in the folder.
// A reply "raw:<text>" is sent as <text>, as is; one with "_nostop": true never reports Stop (the session stays working).
function pipelineReply(prompt) {
  const m = /\[clamux pipeline task=\S+ stage=([\w-]+)\]/.exec(prompt);
  const retry = prompt.startsWith("[clamux pipeline] Your reply did not end") || prompt.startsWith("[clamux pipeline] Nobody can answer menus");
  if (!m && !retry) return null;
  const stage = m ? m[1] : lastStage;
  lastStage = stage;
  const dir = path.join(process.env.HOME ?? ".", "fake-pipeline");
  const n = (counts[stage] = (counts[stage] ?? 0) + 1);
  let json = { status: "done", verdict: "APPROVE", summary: `fake ${stage} round ${n}` };
  try {
    const lines = fs.readFileSync(path.join(dir, `${stage}.jsonl`), "utf8").split("\n").filter(Boolean);
    json = JSON.parse(lines[Math.min(n, lines.length) - 1]);
  } catch { /* the default */ }
  try {
    fs.writeFileSync(path.join(process.cwd(), `fake-${stage}.txt`), `${fs.readFileSync(path.join(dir, `${stage}.write`), "utf8")} round ${n}\n`);
  } catch { /* nothing to write */ }
  fs.appendFileSync(path.join(process.env.HOME ?? ".", "fake-pipeline-prompts.txt"), `--- ${stage} ${n}\n${prompt}\n`);
  if (json === "none") return "I forgot the block";
  if (typeof json === "string" && json.startsWith("raw:")) return json.slice(4);
  if (json && json._nostop) { noStop = true; delete json._nostop; }
  return "Here is my result.\n```json\n" + JSON.stringify(json) + "\n```";
}
let lastStage = "";
const backgroundDone = new Set();
let noStop = false;
const counts = {};

// $HOME/fake-pipeline/<stage>.menu: the first prompt of that stage opens a question menu (AskUserQuestion) and
// waits, like Claude Code, instead of replying.
const menus = new Set();
function pipelineMenu(prompt) {
  const m = /\[clamux pipeline task=\S+ stage=([\w-]+)\]/.exec(prompt);
  if (!m || menus.has(m[1]) || !fs.existsSync(path.join(process.env.HOME ?? ".", "fake-pipeline", `${m[1]}.menu`))) return false;
  menus.add(m[1]);
  lastStage = m[1];
  console.log("☐ Approach\nWhich one?\n❯ 1. a\n  2. b\nEnter to select · ↑/↓ to navigate · Esc to cancel");
  hook("PermissionRequest", { tool_name: "AskUserQuestion" });
  return true;
}

const prompts = process.env.FAKE_BRACKETED === "1" ? bracketedPrompts() : readline.createInterface({ input: process.stdin });
for await (const raw of prompts) {
  // The Escape that closed a menu arrives in front of the next prompt.
  const line = raw.replace(/^\x1b+/, "");
  // Slash commands clamux types during a handoff: /clear starts a new conversation (SessionStart, source "clear"),
  // whose hook output is saved next to the transcript for the test to read; /model only answers.
  if (line.trim() === "/clear") {
    sessionId = `fake-clear-${Date.now()}`;
    const r = hook("SessionStart", { source: "clear" });
    fs.writeFileSync(path.join(process.env.HOME ?? ".", `clear-${process.env.CLAMUX_NAME ?? "x"}.json`), r.stdout ?? "");
    console.log("conversation cleared");
    continue;
  }
  if (line.startsWith("/model ")) { console.log(`model set to ${line.slice(7).trim()}`); continue; }
  hook("UserPromptSubmit");
  // The handoff prompt: write the document where it asks, like a real session would.
  const to = /Write it to (.+?) \(create the file/.exec(line);
  if (line.includes("[clamux handoff]") && to) {
    fs.writeFileSync(to[1], "# Handoff\n\n## Goal\nfinish the fake task\n\n## Next\n- write the tests\n");
  }
  log("user", line);
  // $HOME/fake-pipeline/<stage>.background (milliseconds): the first turn of that stage starts a background agent
  // the hook does not see, ends without the JSON block while Claude Code shows it running, and goes on when it is done.
  const bgStage = /\[clamux pipeline task=\S+ stage=([\w-]+)\]/.exec(line)?.[1];
  const bgFile = bgStage && path.join(process.env.HOME ?? ".", "fake-pipeline", `${bgStage}.background`);
  if (bgFile && !backgroundDone.has(bgStage) && fs.existsSync(bgFile)) {
    backgroundDone.add(bgStage);
    const text = "I started a background agent for the audit; I will go on when it reports back.";
    log("assistant", [{ type: "text", text }]);
    console.log(text);
    hook("Stop");
    console.log("\u273b Waiting for 1 background agent to finish");
    console.log("\u25ef general-purpose  Writing the audit report");
    await sleep(Number(fs.readFileSync(bgFile, "utf8")) || 3000);
    process.stdout.write("\x1b[2J\x1b[H");
    console.log("background agent finished");
    log("user", "<task-notification>\n<task-id>ag1</task-id>\n<status>completed</status>\n</task-notification>");
  }
  hook("PreToolUse");
  if (pipelineMenu(line)) continue;
  log("assistant", [{ type: "text", text: "thinking out loud" }, { type: "tool_use", name: "Bash" }]);
  log("user", [{ type: "tool_result", content: "ok" }]);
  await sleep(Number(process.env.FAKE_WORK_MS ?? 1000));
  // A pipeline test holds a session busy while $HOME/fake-pipeline/<session>.hold exists.
  const hold = path.join(process.env.HOME ?? ".", "fake-pipeline", `${process.env.CLAMUX_NAME ?? "x"}.hold`);
  while (fs.existsSync(hold)) await sleep(100);
  // FAKE_WIN32_INPUT=1: like ConPTY when the app reconfigures input, ask the terminal for win32-input-mode
  // (split in two writes, as can happen).
  if (process.env.FAKE_WIN32_INPUT === "1") { process.stdout.write("\x1b[?90"); await sleep(20); process.stdout.write("01h"); }
  // FAKE_BARE_LF=1: draw like Antigravity CLI, with output processing off: a bare "\n" moves down without
  // going back to column 0, and CSI n D moves sideways from there.
  if (process.env.FAKE_BARE_LF === "1") {
    spawnSync("stty", ["-opost"], { stdio: ["inherit", "ignore", "ignore"] });
    process.stdout.write("   ABC\n\x1b[3DXYZ\r\n");
    spawnSync("stty", ["opost"], { stdio: ["inherit", "ignore", "ignore"] });
  }
  const reply = pipelineReply(line) ?? "answer: " + line;
  console.log(reply);
  log("assistant", [{ type: "thinking", thinking: "" }]);
  log("assistant", [{ type: "text", text: reply }]);
  hook("PostToolUse");
  if (noStop) { noStop = false; continue; }
  hook("Stop");
}
hook("SessionEnd");

// Stand-in for `claude` in tests: reports lifecycle events through the real clamux hook,
// the way Claude Code would, so the SDK can be tested without a model or a subscription.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

// Like Claude, the transcript exists once a conversation does (FAKE_NO_TRANSCRIPT=1 simulates one that never started).
const transcript = path.join(process.env.HOME ?? ".", "fake.jsonl");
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

const prompts = process.env.FAKE_BRACKETED === "1" ? bracketedPrompts() : readline.createInterface({ input: process.stdin });
for await (const line of prompts) {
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
  hook("PreToolUse");
  log("assistant", [{ type: "text", text: "thinking out loud" }, { type: "tool_use", name: "Bash" }]);
  log("user", [{ type: "tool_result", content: "ok" }]);
  await sleep(Number(process.env.FAKE_WORK_MS ?? 1000));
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
  console.log("answer: " + line);
  log("assistant", [{ type: "thinking", thinking: "" }]);
  log("assistant", [{ type: "text", text: "answer: " + line }]);
  hook("PostToolUse");
  hook("Stop");
}
hook("SessionEnd");

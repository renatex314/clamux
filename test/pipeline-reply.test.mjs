import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { extractJson, turnLooksOver } from "../dist-test/pipeline.js";

test("extractJson takes the fenced block, or else a bare object at the end", () => {
  assert.deepEqual(extractJson('ok\n```json\n{"status":"done"}\n```'), { status: "done" });
  assert.deepEqual(extractJson('Done.\n{"status":"done","summary":"s"}'), { status: "done", summary: "s" });
  assert.deepEqual(extractJson('```json {"status":"done"}```'), { status: "done" }, "a fence on one line");
  assert.equal(extractJson("no json here { not this }"), null);
});

test("extractJson ignores braces inside strings", () => {
  const v = { status: "done", summary: 'fixed {a} and "}" and \\ too' };
  assert.deepEqual(extractJson(`All good.\n${JSON.stringify(v)}\n`), v);
  assert.deepEqual(extractJson(`text\n${JSON.stringify(v, null, 2)}`), v, "pretty-printed");
});

test("extractJson with a key: the last object holding it, fenced or not", () => {
  const text = 'Format:\n```json\n{"status":"<done|blocked>"}\n```\nI ran {"cmd":"ls"}.\n{"status":"done","summary":"bare, last"}\nThanks.';
  assert.deepEqual(extractJson(text, "status"), { status: "done", summary: "bare, last" });
  assert.deepEqual(extractJson('{"status":"done"} then {"cmd":"ls"}', "status"), { status: "done" });
  assert.equal(extractJson('{"cmd":"ls"}', "status"), null);
  assert.deepEqual(extractJson('{"cmd":"ls"}'), { cmd: "ls" }, "without a key, any object");
  // A fenced object later than a bare one wins, and braces inside a fence are not scanned as bare text.
  assert.deepEqual(extractJson('{"status":"old"}\n```json\n{"status":"new","x":"{"}\n```', "status"), { status: "new", x: "{" });
});

test("turnLooksOver: a final text reply ends the turn, a pending tool call or tool result does not", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clr-"));
  try {
    const file = path.join(dir, "t.jsonl");
    const at = new Date().toISOString();
    const entry = (type, content, extra = {}) => JSON.stringify({ type, timestamp: at, message: { role: type, content }, ...extra });
    const write = (...lines) => fs.writeFileSync(file, lines.join("\n") + "\n");
    write(entry("user", "go"), entry("assistant", [{ type: "text", text: "done" }]), JSON.stringify({ type: "system" }));
    assert.equal(turnLooksOver(file), true);
    write(entry("user", "go"), entry("assistant", [{ type: "text", text: "next" }, { type: "tool_use", name: "Bash" }]));
    assert.equal(turnLooksOver(file), false);
    write(entry("user", "go"), entry("assistant", [{ type: "tool_use", name: "Bash" }]), entry("user", [{ type: "tool_result", content: "ok" }]));
    assert.equal(turnLooksOver(file), false);
    write(entry("user", "go"), entry("assistant", [{ type: "thinking", thinking: "" }]));
    assert.equal(turnLooksOver(file), false);
    write(entry("user", "go"), entry("assistant", [{ type: "text", text: "done" }]), entry("assistant", [{ type: "tool_use" }], { isSidechain: true }));
    assert.equal(turnLooksOver(file), true, "sub-agent traffic is not the turn");
    write(entry("user", "go"), entry("assistant", [{ type: "text", text: "old" }]));
    assert.equal(turnLooksOver(file, Date.now() + 60_000), false, "a reply from before the prompt");
    write(JSON.stringify({ type: "event_msg", timestamp: at, payload: { type: "task_complete", last_agent_message: "x" } }));
    assert.equal(turnLooksOver(file), true, "codex");
    assert.equal(turnLooksOver(path.join(dir, "missing.jsonl")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

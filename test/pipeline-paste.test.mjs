// A paste on the pipeline tab of the real dashboard (in a pty, read back through a headless terminal): it goes to the
// field being typed in (the new-task form, the reject and retry notes, the answer), on one line, and never to the session selected on the
// sessions tab. Outside a field it does nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as pty from "node-pty";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist", "cli.js");
const { Terminal } = (await import("@xterm/headless")).default;

// Short path: unix socket paths are limited to ~100 chars.
const tmp = fs.mkdtempSync(process.platform === "win32" ? path.join(process.env.TEMP, "clx-") : "/tmp/clx-");
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
const fake = path.join(root, "test/fake-claude.mjs");
if (process.platform === "win32") fs.writeFileSync(path.join(bin, "claude.cmd"), `@"${process.execPath}" "${fake}" %*\r\n`);
else fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });

// Nothing of a parent session gets in: CLAUDE_CONFIG_DIR would point the dashboard's usage views at the real Claude
// Code data, and the CLAMUX_* at the real clamux.
for (const k of Object.keys(process.env)) if (/^(CLAUDE|CLAMUX|ANTHROPIC)/i.test(k)) delete process.env[k];
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.CLAMUX_CLI = cli;
process.env.FAKE_BRACKETED = "1";
process.env.FAKE_WORK_MS = "200";

const { Clamux } = await import("../dist/index.js");
const cx = new Clamux();

const COLS = 100;
const ROWS = 30;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const paste = (s) => `\x1b[200~${s}\x1b[201~`;

let term;
let xt;

function screen() {
  const b = xt.buffer.active;
  const out = [];
  for (let y = 0; y < ROWS; y++) out.push(b.getLine(b.viewportY + y)?.translateToString(true) ?? "");
  return out;
}
const text = () => screen().join("\n");

async function waitFor(pred, what, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    if (pred(text())) return text();
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}; the screen:\n${text()}`);
    await sleep(50);
  }
}
/** Types keys, then waits for the screen to settle (two reads 150 ms apart the same). */
async function press(keys) {
  term.write(keys);
  let last = "";
  for (let i = 0; i < 60; i++) {
    await sleep(150);
    const now = text();
    if (now === last) return now;
    last = now;
  }
  return last;
}
/** The session got no paste: the fake shows one as "[pasted N chars]". */
async function sessionUntouched() {
  await sleep(500);
  assert.doesNotMatch(await cx.screen("s1"), /pasted/, "nothing reached the session");
  assert.doesNotMatch(text(), /pasted into/);
}

describe("pipeline tab: paste", () => {
  before(async () => {
    const project = path.join(tmp, "proj");
    fs.mkdirSync(project);
    // A running session, the one selected on the sessions tab: where the paste used to go.
    await cx.create("s1", { cwd: project });
    const tasks = path.join(tmp, ".clamux", "pipeline", "tasks");
    fs.mkdirSync(tasks, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(path.join(tasks, "t1.json"), JSON.stringify({
      id: "t1", project, pipeline: "default", inputs: { demand: "x" }, status: "awaiting", stage: 0,
      visits: {}, gotos: {}, feedback: null, results: {}, history: [], sessions: {}, flags: [], cost: 0, costs: {},
      denials: {}, createdAt: now, updatedAt: now,
    }));
    xt = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
    term = pty.spawn(process.execPath, [cli], { env: { ...process.env, TERM: "xterm-256color" }, cols: COLS, rows: ROWS, cwd: project, name: "xterm-256color" });
    term.onData((d) => xt.write(d));
    await waitFor((s) => s.includes("s1"), "the dashboard with the session");
    for (let i = 0; i < 8 && !/runner (on|off)/.test(text()); i++) {
      await press("\t");
      if (/runner (on|off)/.test(text())) break;
      await sleep(300);
    }
    await waitFor((s) => /runner (on|off)/.test(s) && s.includes("t1"), "the pipeline tab with the task");
  });

  after(async () => {
    try { term?.kill(); } catch {}
    try { await cx.kill("s1"); } catch {}
    await sleep(300);
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  });

  test("outside a field a paste does nothing (not even as keys)", async () => {
    const before = text();
    // "x" would ask to delete the task, "n" open the form, if the paste were read as keys.
    await press(paste("xn"));
    assert.equal(text(), before);
    await sessionUntouched();
  });

  test("the reject note takes the paste, newlines as spaces, and typing goes on after it", async () => {
    await press("r");
    await waitFor((s) => s.includes("note ›"), "the reject note");
    await press("a ");
    await press(paste("primeira linha\r\nsegunda\nterceira"));
    await press("!");
    await waitFor((s) => s.includes("note › a primeira linha segunda terceira!"), "the pasted note");
    await sessionUntouched();
    await press("\x1b");
    await waitFor((s) => !s.includes("note ›"), "the note closed");
  });

  test("the answer to an agent's questions takes the paste", async () => {
    const file = path.join(tmp, ".clamux", "pipeline", "tasks", "t1.json");
    const t = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...t, status: "asking", message: "1. Qual banco?", updatedAt: Date.now() }));
    await waitFor((s) => s.includes("Qual banco?"), "the question");
    await press("A");
    await waitFor((s) => s.includes("answer ›"), "the answer prompt");
    await press(paste("1: mysql\n2: sim"));
    await waitFor((s) => s.includes("answer › 1: mysql 2: sim"), "the pasted answer");
    await sessionUntouched();
    await press("\x1b");
    await waitFor((s) => !s.includes("answer ›"), "the answer closed");
  });

  const taskFile = path.join(tmp, ".clamux", "pipeline", "tasks", "t1.json");
  const readTask = () => JSON.parse(fs.readFileSync(taskFile, "utf8"));
  const stopTask = async (message, more = "") => {
    fs.writeFileSync(taskFile, JSON.stringify({ ...readTask(), status: "needs-you", message: message + more, feedback: null, updatedAt: Date.now() }));
    await waitFor((s) => s.includes(message), "the stopped task");
  };

  test("R on a stopped task asks for a note, takes a paste, and esc leaves the task as it was", async () => {
    await stopTask("impl: no reply");
    await press("R");
    await waitFor((s) => s.includes("note ›") && s.includes("impl: no reply") && /⏎ retry\s+esc cancel/.test(s), "the retry note");
    await press(paste("primeira\r\nsegunda"));
    await waitFor((s) => s.includes("note › primeira segunda"), "the pasted note");
    await sessionUntouched();
    await press("\x1b");
    await waitFor((s) => !s.includes("note ›"), "the note closed");
    assert.equal(readTask().status, "needs-you");
    assert.equal(readTask().feedback, null);
  });

  test("q and Tab typed in the retry note stay in it: the dashboard neither quits nor changes tab", async () => {
    await stopTask("STOPPED-AGAIN");
    await press("R");
    await waitFor((s) => s.includes("note ›"), "the retry note");
    await press("q");
    await press("\t");
    await press("x");
    await waitFor((s) => /note › q\s*x/.test(s), "the note with the q");
    await press("\x1b");
    await waitFor((s) => !s.includes("note ›"), "the note closed");
  });

  test("a long retry note wraps and stays whole on screen, under a long reason", async () => {
    await stopTask("impl: it ended with", Array.from({ length: 30 }, (_, i) => `\nreason ${i}`).join(""));
    await press("R");
    await press(paste(`${"palavra ".repeat(30)}FIM`));
    await waitFor((s) => s.includes("note ›") && s.includes("FIM"), "the end of the long note");
    await press("\x1b");
  });

  test("⏎ sends the retry note to the task; an empty one is a plain retry", async () => {
    await stopTask("impl: parou");
    await press("R");
    await waitFor((s) => s.includes("note ›"), "the retry note");
    await press("tente de novo");
    await press("\r");
    await waitFor((s) => s.includes("t1 queued again; your note"), "the answer");
    let t = readTask();
    assert.equal(t.status, "queued");
    assert.match(t.feedback, /^This stage stopped before: impl: parou\n[^]*with this note:\ntente de novo$/);

    // Not stopped any more: the refusal, and no note.
    await press("R");
    await waitFor((s) => s.includes("only a stopped task (needs-you) can be retried"), "the refusal");
    assert.doesNotMatch(text(), /note ›/);

    await stopTask("impl: outra vez");
    await press("R");
    await waitFor((s) => s.includes("note ›"), "the retry note");
    await press("\r");
    await waitFor(() => readTask().status === "queued", "the plain retry");
    t = readTask();
    assert.equal(t.feedback, null);
    assert.equal(t.history.at(-1).text, "retry");
  });

  test("a field of the new-task form takes the paste", async () => {
    await press("n");
    await waitFor((s) => s.includes("new task"), "the form");
    await press(paste("minha-tarefa\n"));
    await waitFor((s) => /› id\s+minha-tarefa/.test(s), "the pasted id");
    await sessionUntouched();
    await press("\x1b");
  });
});

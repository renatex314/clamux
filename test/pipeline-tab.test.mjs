// The pipeline tab of the real dashboard in a pty, read back through a headless terminal: the task details wrap long
// lines and scroll by screen rows; w turns the wrap off, and then ←→ h/l 0 $ scroll sideways.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as pty from "node-pty";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist", "cli.js");
const { Terminal } = (await import("@xterm/headless")).default;

const COLS = 80;
const ROWS = 24;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let tmp;
let term;
let xt;

const LONG = "  " + Array.from({ length: 40 }, (_, i) => `palavra${i}`).join(" ") + " FIM-DA-LINHA";
// The "x" puts the wide characters on odd columns: the window's edge, which moves 8 at a time, cuts one in half.
const WIDE = "  x日本語のテキストとアクセント ação çãõ " + "x".repeat(90) + " FIM-LARGO";
const SUMMARY = ["Resumo", LONG, WIDE, ...Array.from({ length: 40 }, (_, i) => `linha ${i}`), "ÚLTIMA-LINHA-DO-RESUMO"].join("\n");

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
/** The hint line under the pane. */
const footer = () => screen().find((r) => /w wrap/.test(r)) ?? "";
/** Every row of the pane has its right border in the same cell (nothing shifted by a wide character). */
function bordersAligned() {
  const b = xt.buffer.active;
  const line = (y) => b.getLine(b.viewportY + y);
  const rows = screen();
  const topY = rows.findIndex((r) => r.includes("╭"));
  const bottomY = rows.findIndex((r, y) => y > topY && r.includes("╰"));
  let x = 0;
  for (let i = 0; i < COLS; i++) if (line(topY).getCell(i)?.getChars() === "╮") x = i;
  for (let y = topY + 1; y < bottomY; y++) {
    if (line(y).getCell(x)?.getChars() !== "│") return `row ${y}: no border at cell ${x}: ${rows[y]}`;
  }
  return null;
}

describe("pipeline tab: task details", () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clx-"));
    const project = path.join(tmp, "proj");
    fs.mkdirSync(project);
    const tasks = path.join(tmp, ".clamux", "pipeline", "tasks");
    fs.mkdirSync(tasks, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(path.join(tasks, "t1.json"), JSON.stringify({
      id: "t1", project, pipeline: "default", inputs: { demand: "show long answers" }, status: "awaiting", stage: 0,
      visits: {}, gotos: {}, feedback: null,
      results: { impl: { outcome: "done", at: now, ms: 1000, round: 1, summary: SUMMARY } },
      history: [{ t: now, stage: "impl", text: "ÚLTIMO-EVENTO" }], sessions: {}, flags: [], cost: 0, costs: {}, denials: {},
      createdAt: now, updatedAt: now,
    }));
    // Nothing of a parent session gets in: CLAUDE_CONFIG_DIR would point the dashboard's usage views at the real
    // Claude Code data, and the CLAMUX_* at the real clamux.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CLAMUX|ANTHROPIC)/i.test(k)));
    Object.assign(env, { HOME: tmp, USERPROFILE: tmp, TERM: "xterm-256color" });
    xt = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
    term = pty.spawn(process.execPath, [cli], { env, cols: COLS, rows: ROWS, cwd: project, name: "xterm-256color" });
    term.onData((d) => xt.write(d));
    // Tab until the pipeline tab is up (a busy machine may still be drawing the first screen when a key comes).
    await waitFor((s) => s.includes("sessions"), "the dashboard");
    for (let i = 0; i < 8 && !/runner:/.test(text()); i++) {
      await press("\t");
      if (/runner:/.test(text())) break;
      await sleep(300);
    }
    await waitFor((s) => s.includes("runner:") && s.includes("t1"), "the pipeline tab with the task");
    await press("\r");
    await waitFor((s) => s.includes("w wrap"), "the details");
  });

  after(() => {
    try { term?.kill(); } catch {}
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  });

  test("long lines wrap by default, the hint line has w wrap and ←→ scroll", async () => {
    const s = text();
    assert.match(footer(), /←→ scroll  w wrap/);
    assert.doesNotMatch(footer(), /col \d+\//, "no column while the lines wrap");
    await press("\x1b[C");
    assert.match(text(), /the lines wrap: w turns that off to scroll sideways/);
    assert.equal(bordersAligned(), null);
    // The long line's start and its end (past column 80) are both on screen, on rows of their own.
    assert.match(s, /palavra0 palavra1/);
    assert.match(s, /FIM-DA-LINHA/);
    // A continuation row keeps the line's indentation: 4 (the summary's 2 and the line's own 2), after the border and
    // the pane's padding, like the first row.
    const cont = screen().find((r) => /│\s+palavra\d+/.test(r) && !r.includes("palavra0 "));
    assert.ok(cont, "a continuation row");
    assert.match(cont, /^│ {5}palavra/);
    assert.match(screen().find((r) => r.includes("palavra0 ")), /^│ {5}palavra0/);
  });

  test("scrolling counts the wrapped rows: the end of the text lands on the last row and stops there", async () => {
    for (let i = 0; i < 6; i++) await press(" ");
    let s = await waitFor((t) => t.includes("ÚLTIMO-EVENTO"), "the end of the details");
    const rows = screen();
    const last = rows.findIndex((r) => r.includes("ÚLTIMO-EVENTO"));
    // The pane is rows 0..ROWS-2 (the footer is the last one): the end sits just above its bottom border.
    assert.match(rows[last + 1], /╰/, `the last line is the pane's last row:\n${s}`);
    const before = text();
    await press("jjj ");
    assert.equal(text(), before, "past the end nothing moves");
    // And back to the top with PgUp/k.
    for (let i = 0; i < 8; i++) await press("\x1b[5~");
    s = await press("k");
    assert.match(s, /t1 · proj/);
  });

  test("w turns the wrap off: rows are cut at the edge with a ›, ←→ h/l scroll 8 columns, 0 back, $ to the end", async () => {
    await press("w");
    let s = await waitFor(() => /^col 1\/\d+ · /.test(footer()), "wrap off");
    assert.match(s, /wrap off · ←→ scroll sideways/);
    assert.doesNotMatch(s, /FIM-DA-LINHA/, "the end of the long line is past the edge");
    const longRow = screen().find((r) => r.includes("palavra0"));
    assert.ok(longRow, s);
    assert.match(longRow, /› │\s*$/, "a › at the right edge says the line goes on");

    await press("l");
    assert.match(footer(), /col 9\//);
    await press("\x1b[C");
    assert.match(footer(), /col 17\//);
    s = text();
    assert.match(screen().find((r) => r.includes("palavra")) ?? "", /^│ ‹/, "a ‹ says there is more to the left");
    await press("h");
    assert.match(footer(), /col 9\//);
    await press("0");
    assert.match(footer(), /col 1\//);

    s = await press("$");
    // $ goes as far as the widest line (the long one): its end is in view, with no › after it.
    const end = screen().find((r) => r.includes("FIM-DA-LINHA"));
    assert.ok(end, `the widest line's end is in view:\n${s}`);
    assert.match(end, /FIM-DA-LINHA\s*│\s*$/);
    assert.equal(bordersAligned(), null);
    await press("0");

    // At 8 and 16 the left edge cuts a wide character in half: that half shows as a space, nothing shifts.
    for (const col of [9, 17]) {
      s = await press("l");
      assert.match(footer(), new RegExp(`col ${col}/`));
      assert.equal(bordersAligned(), null, s);
    }
    const cutRow = screen().find((r) => r.includes("ação"));
    assert.ok(cutRow, s);
    await press("w");
    await waitFor(() => !/col \d+\//.test(footer()) && text().includes("FIM-DA-LINHA"), "wrap on again");
  });
});

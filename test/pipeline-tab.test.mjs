// The pipeline tab of the real dashboard in a pty, read back through a headless terminal: a table of the tasks on top
// (columns that give way on a narrow screen), the selected task's detail in tabs below (Summary, Stages, Outputs,
// History, Diff), keys that follow the task's status, and the text views that wrap (w turns that off, then ←→ h/l 0 $
// scroll sideways).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
process.env.FAKE_WORK_MS = "200";

const { Clamux } = await import("../dist/index.js");
const cx = new Clamux();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

const LONG = "  " + Array.from({ length: 40 }, (_, i) => `palavra${i}`).join(" ") + " FIM-DA-LINHA";
// The "x" puts the wide characters on odd columns: the window's edge, which moves 8 at a time, cuts one in half.
const WIDE = "  x日本語のテキストとアクセント ação çãõ " + "x".repeat(90) + " FIM-LARGO";
const SUMMARY = ["Resumo", LONG, WIDE, ...Array.from({ length: 40 }, (_, i) => `linha ${i}`), "ÚLTIMA-LINHA-DO-RESUMO"].join("\n");
const ASK = "Marcar a demanda como pronta? " + Array.from({ length: 30 }, (_, i) => `motivo${i}`).join(" ") + " FIM-DA-PERGUNTA";

const proj = path.join(tmp, "proj");
const other = path.join(tmp, "outro");

/** A dashboard in a pty of `cols` x `rows`, on the pipeline tab. */
async function dashboard(cols, rows) {
  const xt = new Terminal({ cols, rows, allowProposedApi: true });
  const env = { ...process.env, TERM: "xterm-256color" };
  const term = pty.spawn(process.execPath, [cli], { env, cols, rows, cwd: proj, name: "xterm-256color" });
  term.onData((d) => xt.write(d));
  const d = {
    term,
    screen() {
      const b = xt.buffer.active;
      const out = [];
      for (let y = 0; y < rows; y++) out.push(b.getLine(b.viewportY + y)?.translateToString(true) ?? "");
      return out;
    },
    text: () => d.screen().join("\n"),
    async waitFor(pred, what, ms = 10_000) {
      const end = Date.now() + ms;
      for (;;) {
        if (pred(d.text())) return d.text();
        if (Date.now() > end) assert.fail(`timed out waiting for ${what}; the screen:\n${d.text()}`);
        await sleep(50);
      }
    },
    /** Types keys, then waits for the screen to settle (two reads 150 ms apart the same). */
    async press(keys) {
      term.write(keys);
      let last = "";
      for (let i = 0; i < 60; i++) {
        await sleep(150);
        const now = d.text();
        if (now === last) return now;
        last = now;
      }
      return last;
    },
    /** The key line: the last one that is not empty above the dashboard's message line. */
    footer: () => d.screen().find((r) => /esc back|↑↓ task/.test(r)) ?? "",
    tabBar: () => d.screen().find((r) => /1-5 \[ \] tabs/.test(r)) ?? "",
    row: (re) => d.screen().find((r) => re.test(r)),
    /** Moves the table's selection to the task `id` (↑ to the top, then ↓). */
    async select(id) {
      for (let i = 0; i < 6; i++) await d.press("k");
      for (let i = 0; i < 6 && !(d.row(new RegExp(`^› .*${id}`))); i++) await d.press("j");
      assert.ok(d.row(new RegExp(`^› .*${id}`)), `${id} selected:\n${d.text()}`);
    },
  };
  await d.waitFor((s) => s.includes("sessions"), "the dashboard");
  for (let i = 0; i < 8 && !/runner (on|off)/.test(d.text()); i++) {
    await d.press("\t");
    if (/runner (on|off)/.test(d.text())) break;
    await sleep(300);
  }
  await d.waitFor((s) => /runner (on|off)/.test(s) && s.includes("t1"), "the pipeline tab with the tasks");
  return d;
}

before(async () => {
  fs.mkdirSync(proj);
  fs.mkdirSync(other);
  // The project is a git repository; t1's "worktree" is the project itself, so its diff is what changed since then.
  git(proj, "init", "-q");
  git(proj, "config", "user.email", "t@t");
  git(proj, "config", "user.name", "t");
  git(proj, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(proj, "a.txt"), "one\n");
  fs.writeFileSync(path.join(proj, "b.txt"), "two\n");
  fs.mkdirSync(path.join(proj, ".clamux", "pipelines"), { recursive: true });
  fs.writeFileSync(path.join(proj, ".clamux", "pipelines", "p.yaml"), `name: p
inputs:
  demand: { type: text, label: demand, required: true }
workspace: dir
stages:
  - id: impl
    type: agent
    prompt: do it
  - id: checks
    type: run
    run: [npm test]
  - id: pronta
    type: human
    ask: "${ASK}"
`);
  git(proj, "add", "-A");
  git(proj, "commit", "-q", "-m", "base");
  const base = git(proj, "rev-parse", "HEAD");
  // On the task's branch: a long change to a.txt (so the diff scrolls), a short one to b.txt.
  fs.writeFileSync(path.join(proj, "a.txt"), ["one", "A-CHANGED", ...Array.from({ length: 60 }, (_, i) => `a${i}`)].join("\n") + "\n");
  fs.writeFileSync(path.join(proj, "b.txt"), "two\nB-CHANGED\n");
  git(proj, "commit", "-q", "-am", "work");
  const head = git(proj, "rev-parse", "HEAD");

  // A running session: t3's, the one the live view shows.
  await cx.create("s1", { cwd: proj });

  const tasks = path.join(tmp, ".clamux", "pipeline", "tasks");
  fs.mkdirSync(tasks, { recursive: true });
  const now = Date.now();
  const t = (o) => ({
    project: proj, pipeline: "p", inputs: { demand: "#1" }, visits: {}, gotos: {}, feedback: null, results: {}, history: [],
    sessions: {}, flags: [], cost: 0, costs: {}, denials: {}, createdAt: now - 3 * 3600_000, updatedAt: now, ...o,
  });
  const write = (o) => fs.writeFileSync(path.join(tasks, `${o.id}.json`), JSON.stringify(t(o)));
  write({
    id: "t1", status: "awaiting", stage: 2, visits: { impl: 1, checks: 1, pronta: 1 }, cost: 5.26,
    results: {
      impl: { outcome: "done", at: now - 60_000, ms: 125_000, round: 1, summary: SUMMARY },
      checks: { outcome: "pass", at: now - 30_000, ms: 3200, round: 1, checks: [{ cmd: "npm test", ok: true, ms: 3200, tail: "ok" }] },
    },
    history: [{ t: now - 200_000, stage: "impl", text: "started (round 1)" }, { t: now - 1000, stage: "pronta", text: "ÚLTIMO-EVENTO" }],
    base: "main", baseCommit: base, branch: "feat/x", head, worktree: proj, sessions: { impl: "t1-impl" },
  });
  fs.mkdirSync(path.join(other, ".clamux", "pipelines"), { recursive: true });
  fs.copyFileSync(path.join(proj, ".clamux", "pipelines", "p.yaml"), path.join(other, ".clamux", "pipelines", "p.yaml"));
  write({ id: "t2", project: other, status: "asking", stage: 0, visits: { impl: 1 }, message: "1. Qual banco?", createdAt: now - 4 * 3600_000 });
  // A long id: on a narrow screen the columns give way to it.
  write({ id: "demanda-107-correcao", status: "queued", stage: 0, createdAt: now - 2 * 3600_000 });
  write({ id: "t3", status: "running", stage: 0, visits: { impl: 1 }, sessions: { impl: "s1" }, history: [{ t: now - 90_000, stage: "impl", text: "started (round 1)" }] });
});

after(async () => {
  try { await cx.kill("s1"); } catch {}
  await sleep(300);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
});

describe("pipeline tab: table and tabs (100x30)", () => {
  let d;
  before(async () => { d = await dashboard(100, 30); });
  after(() => { try { d?.term.kill(); } catch {} });

  test("the table: every column, the tasks by project, progress, the runner on the rule under it", async () => {
    const s = d.text();
    assert.match(s, /STATUS\s+TASK\s+STAGE\s+PROGRESS\s+COST\s+AGE/);
    assert.match(s, /▾ outro \(1\)/);
    assert.match(s, /▾ proj \(3\)/);
    assert.match(d.row(/t1/), /◆ needs you\s+t1\s+pronta\s+███████▒▒▒  2\/3\s+\$5\.26\s+3h/);
    assert.match(d.row(/ t2 /), /\? asks you\s+t2\s+impl\s+▒/);
    assert.match(s, /── runner off \(p starts it\) ─/);
    assert.match(d.tabBar(), /\[Summary\]\s+Stages\s+Outputs\s+History\s+Diff/);
  });

  test("Summary: what it waits on you for, whole and wrapped; the fields in two columns; the last result", async () => {
    await d.select("t1");
    const s = await d.press("1");
    assert.match(s, /◆ Waiting for you at "pronta"/);
    assert.match(s, /Marcar a demanda como pronta\? motivo0/);
    assert.match(s, /FIM-DA-PERGUNTA/, "the ask is not cut");
    assert.match(s, /a approve · r reject with a note/);
    assert.match(d.row(/^ Demand /), /Demand\s+#1\s+Base\s+main @ [0-9a-f]{7}/, "two columns");
    assert.match(s, /Branch\s+feat\/x @ [0-9a-f]{7}/);
    assert.match(s, /Account\s+default/);
    assert.match(s, /Cost\s+\$5\.26 · 1 session/);
    assert.match(s, /Last result · impl \(round 1\) → done/);
    assert.match(s, /⏎ reads it all/);
  });

  test("the key line shows only the keys the task's status takes", async () => {
    await d.select("t1");
    let f = d.footer();
    assert.match(f, /a approve/);
    assert.match(f, /r reject/);
    assert.doesNotMatch(f, /A answer|R retry|t attach/);
    await d.select("t2");
    f = d.footer();
    assert.match(f, /A answer/);
    assert.match(f, /R retry/);
    assert.doesNotMatch(f, /a approve/);
    assert.match(d.text(), /\? Questions for you at "impl"/);
    assert.match(d.text(), /1\. Qual banco\?/);
    await d.select("t3");
    f = d.footer();
    assert.doesNotMatch(f, /a approve|A answer|r reject|R retry/);
    await d.waitFor(() => /t attach/.test(d.footer()), "t attach for the running task");
  });

  test("a running task's Summary shows its session live", async () => {
    await d.select("t3");
    await d.press("1");
    await d.waitFor((s) => /live · s1/.test(s), "the live view");
    assert.match(d.text(), /◐ Running "impl" · round 1/);
  });

  test("Stages: one per line with outcome, round and time, the checks under theirs; ⏎ reads one", async () => {
    await d.select("t1");
    let s = await d.press("2");
    assert.match(d.tabBar(), /\[Stages\]/);
    assert.match(d.row(/✓ impl/), /✓ impl\s+done\s+round 1\s+2m05s/);
    assert.match(d.row(/✓ checks/), /✓ checks\s+pass\s+round 1\s+3s/);
    assert.match(d.row(/npm test/), /✓ npm test\s+3s/);
    assert.match(d.row(/◆ pronta/), /◆ pronta\s+needs you\s+round 1/);
    // ⏎ goes into the list, at the current stage; ↑↑ to impl, ⏎ opens its text.
    await d.press("\r");
    assert.match(d.row(/◆ pronta/), /^ ›/);
    assert.match(d.footer(), /↑↓ stage  ⏎ read  esc back/);
    await d.press("k");
    await d.press("k");
    s = await d.press("\r");
    assert.match(s, /impl \(round 1\) → done · 2m05s/);
    assert.match(s, /palavra0 palavra1/);
    await d.press("\x1b");
    assert.match(d.footer(), /↑↓ stage/, "esc: back to the list");
    await d.press("\x1b");
    assert.match(d.footer(), /↑↓ task/, "esc again: back to the table");
  });

  test("[ ] and 1-5 change the tab; Outputs steps through the summaries; History opens at its end", async () => {
    await d.select("t1");
    await d.press("2");
    await d.press("]");
    assert.match(d.tabBar(), /\[Outputs\]/);
    assert.match(d.text(), /‹ 1\/1 ›  impl \(round 1\) → done/);
    await d.press("]");
    assert.match(d.tabBar(), /\[History\]/);
    assert.match(d.text(), /ÚLTIMO-EVENTO/);
    await d.press("[");
    assert.match(d.tabBar(), /\[Outputs\]/);
    await d.press("5");
    assert.match(d.tabBar(), /\[Diff\]/);
    await d.press("1");
    assert.match(d.tabBar(), /\[Summary\]/);
    // ⏎ goes into the Summary: it scrolls, down to the end of the last result.
    await d.press("\r");
    assert.match(d.footer(), /^↑↓ scroll  esc back/);
    for (let i = 0; i < 5; i++) await d.press(" ");
    await d.waitFor((s) => s.includes("ÚLTIMA-LINHA-DO-RESUMO"), "the end of the last result");
    assert.match(d.tabBar(), /\[Summary\]/);
    await d.press("\x1b");
    assert.match(d.footer(), /↑↓ task/);
  });

  test("Diff: in its tab; inside it [ ] go from file to file, and 1-5 still change the tab", async () => {
    await d.select("t1");
    await d.press("5");
    await d.waitFor((s) => /diff against main · 2 files/.test(s), "the diff");
    assert.match(d.text(), /A-CHANGED/);
    await d.press("\r");
    assert.match(d.footer(), /\[ \] file/);
    await d.press("]");
    assert.match(d.tabBar(), /\[Diff\]/, "] did not change the tab");
    await d.waitFor((s) => s.includes("B-CHANGED") && !s.includes("A-CHANGED"), "the second file at the top");
    await d.press("[");
    await d.waitFor((s) => s.includes("A-CHANGED"), "back to the first file");
    await d.press("4");
    assert.match(d.tabBar(), /\[History\]/);
    await d.press("\x1b");
    // d from the table opens the diff too.
    await d.press("1");
    await d.press("d");
    assert.match(d.tabBar(), /\[Diff\]/);
    await d.press("\x1b");
  });
});

describe("pipeline tab: a narrow screen (64x24)", () => {
  let d;
  before(async () => { d = await dashboard(64, 24); });
  after(() => { try { d?.term.kill(); } catch {} });

  test("AGE and COST give way; the rest fits", async () => {
    const s = d.text();
    assert.match(s, /STATUS\s+TASK\s+STAGE\s+PROGRESS/);
    assert.doesNotMatch(s, /\bCOST\b|\bAGE\b/);
    for (const r of d.screen()) assert.ok(r.length <= 64, r);
    assert.match(d.row(/t1/), /2\/3/);
  });
});

describe("pipeline tab: the text views wrap (80x24)", () => {
  let d;
  let footerY;
  /** Nothing moved down a row: a wide character cut wrong would push every row after it. */
  const inPlace = () => assert.equal(d.screen().findIndex((r) => /esc back|↑↓ task/.test(r)), footerY, d.text());
  before(async () => {
    d = await dashboard(80, 24);
    await d.select("t1");
    // Stages, into the list, up to impl, read it.
    await d.press("2");
    await d.press("\r");
    await d.press("k");
    await d.press("k");
    await d.press("\r");
    await d.waitFor((s) => s.includes("w wrap") && s.includes("Resumo"), "impl's text");
    footerY = d.screen().findIndex((r) => /esc back/.test(r));
  });
  after(() => { try { d?.term.kill(); } catch {} });

  test("long lines wrap by default, the key line has w wrap and ←→ scroll", async () => {
    const s = d.text();
    assert.match(d.footer(), /←→ scroll  w wrap/);
    assert.doesNotMatch(d.footer(), /col \d+\//, "no column while the lines wrap");
    await d.press("\x1b[C");
    assert.match(d.text(), /the lines wrap: w turns that off to scroll sideways/);
    inPlace();
    // The long line's start and its end (past column 80) are both on screen, on rows of their own.
    assert.match(s, /palavra0 palavra1/);
    assert.match(s, /FIM-DA-LINHA/);
    // A continuation row keeps the line's indentation (2), after the pane's padding, like the first row.
    const cont = d.screen().find((r) => /^\s+palavra\d+/.test(r) && !r.includes("palavra0 "));
    assert.ok(cont, "a continuation row");
    assert.match(cont, /^ {3}palavra/);
    assert.match(d.row(/palavra0 /), /^ {3}palavra0/);
  });

  test("scrolling counts the wrapped rows: the end of the text lands on the last row and stops there", async () => {
    for (let i = 0; i < 6; i++) await d.press(" ");
    let s = await d.waitFor((t) => t.includes("ÚLTIMA-LINHA-DO-RESUMO"), "the end of the text");
    const rows = d.screen();
    assert.equal(rows.findIndex((r) => r.includes("ÚLTIMA-LINHA-DO-RESUMO")), footerY - 1, `the last line is the view's last row:\n${s}`);
    const before = d.text();
    for (const k of ["j", "j", " "]) await d.press(k);
    assert.equal(d.text(), before, "past the end nothing moves");
    for (let i = 0; i < 8; i++) await d.press("\x1b[5~");
    s = await d.press("k");
    assert.match(s, /impl \(round 1\) → done/);
  });

  test("w turns the wrap off: rows are cut at the edge with a ›, ←→ h/l scroll 8 columns, 0 back, $ to the end", async () => {
    await d.press("w");
    let s = await d.waitFor(() => /^col 1\/\d+ · /.test(d.footer()), "wrap off");
    assert.match(s, /wrap off · ←→ scroll sideways/);
    assert.doesNotMatch(s, /FIM-DA-LINHA/, "the end of the long line is past the edge");
    const longRow = d.row(/palavra0/);
    assert.ok(longRow, s);
    assert.match(longRow, /›\s*$/, "a › at the right edge says the line goes on");
    // The dashboard's last column: where the tab bar ends.
    const edge = d.tabBar().trimEnd().length - 1;
    assert.equal(longRow.indexOf("›"), edge, `at the last column inside the padding:\n${JSON.stringify(longRow)}`);

    await d.press("l");
    assert.match(d.footer(), /col 9\//);
    await d.press("\x1b[C");
    assert.match(d.footer(), /col 17\//);
    assert.match(d.row(/palavra/) ?? "", /^ ‹/, "a ‹ says there is more to the left");
    await d.press("h");
    assert.match(d.footer(), /col 9\//);
    await d.press("0");
    assert.match(d.footer(), /col 1\//);

    s = await d.press("$");
    // $ goes as far as the widest line (the long one): its end is in view, with no › after it.
    const end = d.row(/FIM-DA-LINHA/);
    assert.ok(end, `the widest line's end is in view:\n${s}`);
    assert.match(end, /FIM-DA-LINHA\s*$/);
    inPlace();
    await d.press("0");

    // At 8 and 16 the left edge cuts a wide character in half: that half shows as a space, nothing shifts.
    for (const col of [9, 17]) {
      s = await d.press("l");
      assert.match(d.footer(), new RegExp(`col ${col}/`));
      inPlace();
      const cut = d.row(/ação/);
      assert.ok(cut, s);
      // The screen column of the › (the Japanese characters take two each).
      const at = cut.indexOf("›");
      const column = at + (cut.slice(0, at).match(/[\u3000-\u9fff]/g) ?? []).length;
      assert.ok(at < 0 || column === d.tabBar().trimEnd().length - 1, `the › stays at the edge: ${cut}`);
    }
    await d.press("w");
    await d.waitFor(() => !/col \d+\//.test(d.footer()) && d.text().includes("palavra0"), "wrap on again");
  });
});

describe("clamux pipeline show", () => {
  test("still prints the task as text, its stages on one line", () => {
    const out = execFileSync(process.execPath, [cli, "pipeline", "show", "t1"], { cwd: proj, encoding: "utf8" });
    assert.match(out, /^t1 · proj · awaiting you/);
    assert.match(out, /stages {4}✓ impl ── ✓ checks ── ◆ pronta/);
    assert.match(out, /impl \(round 1\) → done/);
    assert.match(out, /history\n/);
  });
});

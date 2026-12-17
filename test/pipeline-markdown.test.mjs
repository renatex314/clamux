// What the agents write is markdown: drawn with styles in the pipeline tab (Summary, Stages, Outputs, the questions)
// and by `clamux pipeline show` on a terminal, raw when show's output goes to a pipe or a file or NO_COLOR is set.
// Unit tests of the renderer and of the wrap with its SGR codes, then the CLI and the dashboard in a pty (80 columns),
// read back through a headless terminal that keeps each cell's style.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as pty from "node-pty";

const { renderMarkdown, markdownRows, wantsMarkdown } = await import("../dist/pipeline-markdown.js");
const { wrapLine, cropLine, layoutRows, textWidth } = await import("../dist/pipeline-text.js");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist", "cli.js");
const { Terminal } = (await import("@xterm/headless")).default;

const SGR = /\x1b\[[0-9;:]*m/g;
const strip = (s) => s.replace(SGR, "");
const plain = (src, w = 80) => renderMarkdown(src, w).map((l) => strip(l.text));

const MD = [
  "# Resultado da **revisão**",
  "",
  "Texto com **negrito**, _itálico_, `npm test` e [a doc](https://example.com/doc).",
  "",
  "1. primeiro item com um texto comprido o bastante para quebrar em oitenta colunas sem nenhuma dúvida FIM-ITEM",
  "   - aninhado **um**",
  "2. segundo",
  "",
  "```ts",
  "const ok = true;",
  "```",
  "",
  "| Arquivo | Linhas |",
  "|:--|--:|",
  "| src/a.ts | 12 |",
  "| b.ts | 3 |",
].join("\n");

describe("markdown renderer", () => {
  test("bold, italic, strike and code become styles; the symbols go", () => {
    const [l] = renderMarkdown("a **b** _c_ ~~d~~ `e`");
    assert.equal(strip(l.text), "a b c d e");
    assert.ok(l.text.includes("\x1b[1mb\x1b[22m"), "bold");
    assert.ok(l.text.includes("\x1b[3mc\x1b[23m"), "italic");
    assert.ok(l.text.includes("\x1b[9md\x1b[29m"), "strikethrough");
    assert.ok(l.text.includes("\x1b[36me\x1b[39m"), "inline code in its own colour");
  });

  test("headings stand out without their #; a style inside one opens the heading's again", () => {
    const ls = renderMarkdown("# Um **dois** três\n## Sub\n### Menor");
    assert.deepEqual(ls.map((l) => strip(l.text)), ["Um dois três", "Sub", "Menor"]);
    assert.ok(ls[0].text.startsWith("\x1b[1;4;35m"), "h1: bold, underlined, magenta");
    assert.ok(ls[0].text.includes("\x1b[22m\x1b[1;4;35m três"), "after the bold inside, the heading's style is back");
    assert.ok(ls[1].text.startsWith("\x1b[1;35m"));
    assert.ok(ls[2].text.startsWith("\x1b[1m"));
  });

  test("lists: bullets by depth, numbers aligned, tasks, and a hang so wrapped rows go under the text", () => {
    const ls = renderMarkdown("- a\n  - b\n    - c\n\n1. um\n   - dois\n2. três\n\n- [x] feito\n- [ ] aberto");
    assert.deepEqual(ls.map((l) => strip(l.text)), ["• a", "  ◦ b", "    ▪ c", "", "1. um", "   ◦ dois", "2. três", "", "• [x] feito", "• [ ] aberto"]);
    assert.deepEqual(ls.slice(0, 3).map((l) => l.hang), [2, 4, 6]);
    assert.equal(ls[5].hang, 5);
    const ten = renderMarkdown(Array.from({ length: 10 }, (_, i) => `${i + 1}. x`).join("\n")).map((l) => strip(l.text));
    assert.equal(ten[0], " 1. x", "numbers are right-aligned");
    assert.equal(ten[9], "10. x");
  });

  test("code blocks: a gutter, the language, the code in its colour, nothing parsed inside", () => {
    const ls = renderMarkdown("```ts\nconst a = **b**;\n  indented\n```");
    assert.deepEqual(ls.map((l) => strip(l.text)), ["▎ ts", "▎ const a = **b**;", "▎   indented"]);
    assert.ok(ls[1].text.includes("\x1b[36mconst a = **b**;\x1b[39m"));
    assert.equal(ls[1].hang, 2);
  });

  test("links show their text and their address; a bare address once", () => {
    assert.deepEqual(plain("[a doc](https://e.com/x) and <https://e.com/y> and https://e.com/z"),
      ["a doc (https://e.com/x) and https://e.com/y and https://e.com/z"]);
    assert.ok(renderMarkdown("[a doc](https://e.com/x)")[0].text.includes("\x1b[4m\x1b[34ma doc"), "the text underlined, in blue");
  });

  test("pipe tables are aligned, with their columns' alignment", () => {
    const ls = plain("| Arquivo | N | Nota |\n|:--|--:|:-:|\n| src/a.ts | 12 | **nova** |\n| b.ts | 3 | ok |");
    assert.deepEqual(ls, [
      "Arquivo  │  N │ Nota",
      "─────────┼────┼─────",
      "src/a.ts │ 12 │ nova",
      "b.ts     │  3 │  ok",
    ]);
  });

  test("quotes, rules, entities, escapes; a line break inside a paragraph stays one", () => {
    assert.deepEqual(plain("> citado\n\n---\n\na &amp; b \\*c\\*\nlinha 2", 20), ["│ citado", "", "─".repeat(20), "", "a & b *c*", "linha 2"]);
  });

  test("escape sequences in the source are dropped, not obeyed", () => {
    const [l] = renderMarkdown("a\x1b[2Jb\x1b]0;title\x07c");
    assert.ok(!l.text.includes("\x1b[2J") && !l.text.includes("\x1b]"), JSON.stringify(l.text));
  });

  test("plain text comes out as it went in", () => {
    assert.deepEqual(plain("just a line\nand another"), ["just a line", "and another"]);
    assert.deepEqual(plain(""), [""]);
  });
});

describe("markdown and the wrap", () => {
  test("widths ignore the SGR codes; every wrapped row fits; nothing is lost", () => {
    for (const w of [20, 33, 80]) {
      const rows = markdownRows(MD, w, "  ");
      for (const r of rows) assert.ok(textWidth(r) <= w, `"${strip(r)}" is wider than ${w}`);
      assert.ok(rows.some((r) => strip(r).includes("FIM-ITEM")));
    }
  });

  test("a quote keeps its bar on every wrapped row, nested and inside a list too", () => {
    const long = "uma citação comprida o bastante para quebrar em várias linhas de vinte e poucas colunas FIM";
    for (const [src, bar] of [[`> ${long}`, "│ "], [`> > ${long}`, "│ │ "], [`- item\n\n  > ${long}`, "  │ "]]) {
      const rows = markdownRows(src, 30, "  ").map(strip).filter((r) => r.trim() && !r.includes("item"));
      assert.ok(rows.length > 2, rows.join("\n"));
      for (const r of rows) {
        assert.ok(r.startsWith(`  ${bar}`) && r[2 + bar.length] !== " ", `${JSON.stringify(src)}: "${r}"`);
        assert.ok(textWidth(r) <= 30);
      }
      assert.match(rows.at(-1), /FIM$/);
      assert.equal(rows.join(" ").replace(/[│ ]+/g, " ").trim(), long);
    }
    // The bar keeps its own style (dim, not italic) on the wrapped rows; the text stays italic after it.
    const row = markdownRows(`> ${long}`, 30)[1];
    assert.ok(row.startsWith("\x1b[2m│\x1b[22m \x1b[3m"), JSON.stringify(row));
    // The text views wrap a rendered line the same way (Line.lead through layoutRows).
    const [l] = renderMarkdown(`> ${long}`);
    const rows = layoutRows([l.text], 30, true, [l.hang], [l.lead]).map((r) => strip(r.text));
    assert.ok(rows.length > 2 && rows.every((r) => r.startsWith("│ ")), rows.join("\n"));
  });

  test("a list item wraps under its text, not under its marker", () => {
    const rows = markdownRows(MD, 80, "  ").map(strip);
    const i = rows.findIndex((r) => r.startsWith("  1. primeiro"));
    assert.ok(i >= 0, rows.join("\n"));
    assert.match(rows[i + 1], /^ {5}\S/, "the second row starts at the item's text");
    assert.match(rows[i + 1], /FIM-ITEM$/);
  });

  test("a style cut by the wrap is closed at the row's end and opened again on the next", () => {
    const rows = wrapLine(`x \x1b[1mbold words that go on\x1b[22m y`, 12);
    assert.deepEqual(rows.map(strip), ["x bold words", "that go on y"]);
    assert.ok(rows[0].endsWith("\x1b[0m"));
    assert.ok(rows[1].startsWith("\x1b[1m"));
    // After the close code nothing is open: the last row needs no reset of its own after "y".
    assert.ok(!rows[1].slice(rows[1].indexOf("\x1b[22m") + 5).includes("\x1b["));
  });

  test("only the styles still open carry over: a closed one is not replayed", () => {
    const rows = wrapLine(`\x1b[1ma\x1b[22m \x1b[3mb\x1b[23m \x1b[36mcode goes on\x1b[39m`, 8);
    assert.ok(rows[1].startsWith("\x1b[36m"), JSON.stringify(rows));
    assert.ok(!rows[1].startsWith("\x1b[1m") && !rows[1].includes("\x1b[3m"), JSON.stringify(rows));
  });

  test("sideways crop keeps the style in effect at the window's edge", () => {
    const s = `abc \x1b[1;35mheading text\x1b[22;39m end`;
    const c = cropLine(s, 8, 6);
    assert.equal(strip(c), "ing te");
    assert.ok(c.startsWith("\x1b[1;35m"), JSON.stringify(c));
    // Cut inside the styled part, the row closes what is still open.
    const mid = cropLine(s, 6, 4);
    assert.equal(strip(mid), "adin");
    assert.ok(mid.startsWith("\x1b[1;35m") && mid.endsWith("\x1b[0m") || mid.endsWith("\x1b[22;39m"), JSON.stringify(mid));
  });

  test("layoutRows takes the hangs of the lines", () => {
    const ls = renderMarkdown("- " + "palavra ".repeat(12).trim());
    const rows = layoutRows(ls.map((l) => l.text), 30, true, ls.map((l) => l.hang));
    assert.ok(rows.length > 1);
    for (const r of rows.slice(1)) assert.match(strip(r.text), /^ {2}palavra/);
  });

  test("show renders only on a terminal, without NO_COLOR, not on TERM=dumb", () => {
    assert.equal(wantsMarkdown({ isTTY: true }, {}), true);
    assert.equal(wantsMarkdown({ isTTY: false }, {}), false);
    assert.equal(wantsMarkdown({}, {}), false);
    assert.equal(wantsMarkdown({ isTTY: true }, { NO_COLOR: "1" }), false);
    assert.equal(wantsMarkdown({ isTTY: true }, { TERM: "dumb" }), false);
  });
});

// ---- the CLI and the dashboard ----

const tmp = fs.mkdtempSync(process.platform === "win32" ? path.join(process.env.TEMP, "clx-") : "/tmp/clx-");
const bin = path.join(tmp, "bin");
const proj = path.join(tmp, "proj");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QUESTIONS = "**Duas perguntas:**\n\n1. Qual `banco`? Postgres ou SQLite\n2. Pode remover a rota _antiga_?";

/** The environment of the work build: this temp HOME, a fake claude, nothing of a parent session. */
function env(extra = {}) {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (/^(CLAUDE|CLAMUX|ANTHROPIC|NO_COLOR|FORCE_COLOR)/i.test(k)) delete e[k];
  return { ...e, HOME: tmp, USERPROFILE: tmp, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CLAMUX_CLI: cli, TERM: "xterm-256color", ...extra };
}

/**
 * Runs `node dist/cli.js args` in a pty `cols` wide, read back through a headless terminal (ConPTY rewrites the SGR
 * codes on Windows, so styles are checked per cell): resolves to its rows and the style of a text on screen.
 */
function ptyRun(args, cols, extra = {}) {
  const rows = 80;
  const xt = new Terminal({ cols, rows, allowProposedApi: true });
  return new Promise((resolve) => {
    let raw = "";
    const term = pty.spawn(process.execPath, [cli, ...args], { env: env(extra), cols, rows, cwd: proj, name: "xterm-256color" });
    term.onData((d) => { raw += d; xt.write(d); });
    // On Windows the ConPTY stays open after its process ends, and would keep the test running: close it.
    term.onExit(() => setTimeout(() => xt.write("", () => {
      try { term.kill(); } catch {}
      const b = xt.buffer.active;
      const lines = Array.from({ length: rows }, (_, y) => b.getLine(y)?.translateToString(true) ?? "");
      resolve({ raw, lines, text: lines.join("\n"), style: (str) => cellStyle(xt, rows, str) });
    }), 200));
  });
}

/** The style of the first cell where `s` starts on the terminal's screen, or null. */
function cellStyle(xt, rows, s) {
  const b = xt.buffer.active;
  for (let y = 0; y < rows; y++) {
    const line = b.getLine(b.viewportY + y);
    const x = line?.translateToString(true).indexOf(s) ?? -1;
    if (x < 0) continue;
    const c = line.getCell(x);
    return { bold: !!c.isBold(), italic: !!c.isItalic(), underline: !!c.isUnderline(), fg: c.isFgDefault() ? null : c.getFgColor() };
  }
  return null;
}

before(() => {
  fs.mkdirSync(bin);
  const fake = path.join(root, "test/fake-claude.mjs");
  if (process.platform === "win32") fs.writeFileSync(path.join(bin, "claude.cmd"), `@"${process.execPath}" "${fake}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(proj, ".clamux", "pipelines"), { recursive: true });
  fs.writeFileSync(path.join(proj, ".clamux", "pipelines", "p.yaml"), `name: p
inputs:
  demand: { type: text, label: demand, required: true }
workspace: dir
stages:
  - id: impl
    type: agent
    prompt: do it
  - id: review
    type: agent
    prompt: review it
`);
  const tasks = path.join(tmp, ".clamux", "pipeline", "tasks");
  fs.mkdirSync(tasks, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(tasks, "m1.json"), JSON.stringify({
    id: "m1", project: proj, pipeline: "p", inputs: { demand: "#9" }, status: "asking", stage: 1,
    visits: { impl: 1, review: 1 }, gotos: {}, feedback: null, message: QUESTIONS, flags: [], cost: 0, costs: {}, denials: {},
    results: { impl: { outcome: "done", at: now - 60_000, ms: 60_000, round: 1, summary: MD } },
    history: [{ t: now - 120_000, stage: "impl", text: "started (round 1)" }], sessions: {}, createdAt: now - 3600_000, updatedAt: now,
  }));
});

after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
});

describe("clamux pipeline show", () => {
  test("piped (no terminal): the raw markdown, as before, no escape codes", () => {
    const out = execFileSync(process.execPath, [cli, "pipeline", "show", "m1"], { cwd: proj, encoding: "utf8", env: env() });
    assert.ok(!out.includes("\x1b"), "no SGR in piped output");
    assert.match(out, /^ {2}# Resultado da \*\*revisão\*\*$/m);
    assert.match(out, /^ {2}\| src\/a\.ts \| 12 \|$/m);
    assert.match(out, /^ {2}\*\*Duas perguntas:\*\*$/m);
    assert.match(out, /^ {2}1\. primeiro item com um texto comprido .* FIM-ITEM$/m, "a long line is not wrapped");
  });

  test("on a terminal: rendered and wrapped to its width", async () => {
    const { text, lines, style } = await ptyRun(["pipeline", "show", "m1"], 80);
    assert.doesNotMatch(text, /\*\*|^ *# |```/m, "no markdown symbols left");
    assert.match(text, /^ {2}Resultado da revisão$/m);
    assert.deepEqual(style("Resultado da"), { bold: true, italic: false, underline: true, fg: 5 }, "the heading");
    assert.equal(style("negrito")?.bold, true);
    assert.equal(style("itálico")?.italic, true);
    assert.equal(style("npm test")?.fg, 6, "inline code in cyan");
    assert.match(text, /^ {2}Duas perguntas:$/m);
    assert.equal(style("Duas perguntas")?.bold, true);
    assert.match(text, /^ {2}2\. Pode remover a rota antiga\?$/m);
    assert.match(text, /^ {2}Arquivo +│ +Linhas$/m);
    assert.match(text, /^ {2}src\/a\.ts │ +12$/m);
    assert.match(text, /^ {2}▎ const ok = true;$/m);
    const i = lines.findIndex((l) => /^ {2}1\. primeiro item/.test(l));
    assert.ok(i >= 0, text);
    assert.match(lines[i + 1], /^ {5}\S.*FIM-ITEM$/, "the item wraps under its text");
  });

  test("on a terminal with NO_COLOR: raw, like piped", async () => {
    const { text, style } = await ptyRun(["pipeline", "show", "m1"], 80, { NO_COLOR: "1" });
    assert.match(text, /^ {2}# Resultado da \*\*revisão\*\*$/m);
    assert.deepEqual(style("# Resultado"), { bold: false, italic: false, underline: false, fg: null });
    assert.match(text, /^ {2}\*\*Duas perguntas:\*\*$/m);
  });
});

describe("pipeline tab (80x30)", () => {
  let term;
  let xt;
  const cols = 80;
  const rows = 30;
  const screen = () => {
    const b = xt.buffer.active;
    return Array.from({ length: rows }, (_, y) => b.getLine(b.viewportY + y)?.translateToString(true) ?? "");
  };
  const text = () => screen().join("\n");
  const styleAt = (str) => cellStyle(xt, rows, str);
  const press = async (keys) => {
    term.write(keys);
    let last = "";
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const now = text();
      if (now === last) return now;
      last = now;
    }
    return last;
  };
  const waitFor = async (pred, what, ms = 15_000) => {
    const end = Date.now() + ms;
    for (;;) {
      if (pred(text())) return;
      if (Date.now() > end) assert.fail(`timed out waiting for ${what}; the screen:\n${text()}`);
      await sleep(50);
    }
  };

  before(async () => {
    xt = new Terminal({ cols, rows, allowProposedApi: true });
    term = pty.spawn(process.execPath, [cli], { env: env(), cols, rows, cwd: proj, name: "xterm-256color" });
    term.onData((d) => xt.write(d));
    await waitFor((s) => s.includes("sessions"), "the dashboard");
    for (let i = 0; i < 8 && !/runner (on|off)/.test(text()); i++) { await press("\t"); await sleep(300); }
    await waitFor((s) => /runner (on|off)/.test(s) && s.includes("m1"), "the pipeline tab");
  });
  after(() => { try { term?.kill(); } catch {} });

  test("Summary: the questions and the last result rendered", async () => {
    const s = await press("1");
    assert.match(s, /\? Questions for you at "review"/);
    assert.match(s, /Duas perguntas:/);
    assert.doesNotMatch(s, /\*\*Duas/);
    assert.deepEqual(styleAt("Duas perguntas:")?.bold, true);
    assert.match(s, /1\. Qual banco\? Postgres ou SQLite/);
    assert.equal(styleAt("banco")?.fg, 6, "inline code in cyan");
    assert.equal(styleAt("antiga")?.italic, true);
  });

  test("Outputs: headings, lists, code and tables rendered, wrapped at 80 columns", async () => {
    const s = await press("3");
    assert.match(s, /impl \(round 1\) → done/);
    assert.match(s, /Resultado da revisão/);
    assert.doesNotMatch(s, /# Resultado|\*\*|```/);
    assert.equal(styleAt("Resultado da")?.bold, true);
    assert.equal(styleAt("Resultado da")?.underline, true);
    assert.equal(styleAt("negrito")?.bold, true);
    assert.equal(styleAt("itálico")?.italic, true);
    assert.equal(styleAt("a doc")?.underline, true);
    assert.match(s, /a doc \(https:\/\/example\.com\/doc\)/);
    assert.match(s, /◦ aninhado um/);
    assert.match(s, /▎ const ok = true;/);
    assert.match(s, /Arquivo +│ +Linhas/);
    const lines = screen();
    const i = lines.findIndex((l) => /1\. primeiro item/.test(l));
    assert.ok(i >= 0, s);
    assert.match(lines[i + 1], /^ {4}\S.*FIM-ITEM/, "the item's second row under its text");
    assert.equal(styleAt("FIM-ITEM") !== null, true);
  });

  test("w: no wrap, the item is cut with a ›, and ←→ scroll it with its styles", async () => {
    await press("\r"); // into the tab's text: w and the sideways keys are its
    let s = await press("w");
    const row = screen().find((l) => /1\. primeiro item/.test(l));
    assert.ok(row && row.trimEnd().endsWith("›"), `cut with a ›: ${row}`);
    assert.doesNotMatch(s, /FIM-ITEM/);
    s = await press("$");
    assert.match(s, /FIM-ITEM/);
    s = await press("0");
    assert.match(s, /Resultado da revisão/);
    assert.equal(styleAt("Resultado da")?.bold, true);
    await press("w");
    await press("\x1b");
  });
});

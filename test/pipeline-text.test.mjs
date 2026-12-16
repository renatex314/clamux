import assert from "node:assert/strict";
import { describe, test } from "node:test";

const T = await import("../dist/pipeline-text.js");
const { wrapLine, cropLine, layoutRows, maxWidth, moveView, textWidth, topAfterToggle, H_STEP } = T;

const RED = "\x1b[31m";
const RESET = "\x1b[0m";
const strip = (s) => s.replace(/\x1b\[[0-9;:]*m/g, "");

describe("pipeline text view", () => {
  test("widths are terminal columns: wide characters 2, accents 1, colour codes 0, tabs to the next stop of 4", () => {
    assert.equal(textWidth("ação"), 4);
    assert.equal(textWidth("a\u0301b"), 2); // a + combining acute
    assert.equal(textWidth("日本"), 4);
    assert.equal(textWidth("😀"), 2);
    assert.equal(textWidth(`${RED}red${RESET}`), 3);
    assert.equal(textWidth("ab\tc"), 5);
    assert.equal(textWidth("a\x1b[2Kb\x07c\r"), 3, "other escapes and control characters take no column");
  });

  test("wrap: at the last space that fits, the space dropped; a long word is cut; every row fits", () => {
    assert.deepEqual(wrapLine("the quick brown fox", 10), ["the quick", "brown fox"]);
    assert.deepEqual(wrapLine("abcdefghijkl", 5), ["abcde", "fghij", "kl"]);
    assert.deepEqual(wrapLine("", 10), [""]);
    assert.deepEqual(wrapLine("short", 10), ["short"]);
    assert.deepEqual(wrapLine("aaaa bbbb", 4), ["aaaa", "bbbb"], "a space right at the edge is the break");
    const long = "C:/Users/someone/Documents/a/very/long/path/to/a/file/that/does/not/fit.ts and then | a | table | row |";
    for (const w of [7, 13, 20, 33]) {
      const rows = wrapLine(long, w);
      for (const r of rows) assert.ok(textWidth(r) <= w, `row "${r}" is wider than ${w}`);
      assert.equal(rows.join("").replace(/ /g, ""), long.replace(/ /g, ""), "nothing is lost");
    }
  });

  test("wrap: wide characters never straddle two rows", () => {
    const rows = wrapLine("日本語テキスト", 5);
    assert.deepEqual(rows, ["日本", "語テ", "キス", "ト"]);
    for (const r of rows) assert.ok(textWidth(r) <= 5);
    assert.deepEqual(wrapLine("日本", 1), ["日", "本"], "a character wider than the row still gets a row");
  });

  test("wrap: continuation rows keep the line's indentation", () => {
    assert.deepEqual(wrapLine("  one two three four", 10), ["  one two", "  three", "  four"]);
    assert.deepEqual(wrapLine("      abcdefgh", 10), ["      abcd", "efgh"], "an indent over half the width is not kept");
  });

  test("wrap: colours go on across rows and are closed at the end of each", () => {
    const rows = wrapLine(`ok ${RED}error message here${RESET} done`, 10);
    assert.deepEqual(rows.map(strip), ["ok error", "message", "here done"]);
    assert.ok(rows[0].includes(RED) && rows[0].endsWith(RESET));
    assert.ok(rows[1].startsWith(RED) && rows[1].endsWith(RESET), "the colour opens again on the next row");
    assert.ok(rows[2].startsWith(RED));
  });

  test("crop: a window of columns, wide characters cut by an edge become spaces, colours kept", () => {
    assert.equal(cropLine("0123456789", 0, 4), "0123");
    assert.equal(cropLine("0123456789", 8, 4), "89");
    assert.equal(cropLine("0123456789", 12, 4), "");
    assert.equal(cropLine("ação total", 2, 4), "ão t");
    assert.equal(cropLine("日本語", 1, 4), " 本 ", "half a wide character at each edge");
    assert.equal(textWidth(cropLine("日本語テキスト", 3, 6)), 6);
    const c = cropLine(`abc${RED}defgh${RESET}ij`, 4, 3);
    assert.equal(strip(c), "efg");
    assert.ok(c.startsWith(RED) && c.endsWith(RESET), "the colour that began before the window still applies");
    assert.equal(cropLine("a\tb", 0, 6), "a   b");
  });

  test("layout: rows know their logical line; without wrap one row per line", () => {
    const lines = ["title", "a long line that wraps around", "", "end"];
    const rows = layoutRows(lines, 10, true);
    assert.deepEqual(rows.map((r) => r.text), ["title", "a long", "line that", "wraps", "around", "", "end"]);
    assert.deepEqual(rows.map((r) => r.line), [0, 1, 1, 1, 1, 2, 3]);
    assert.deepEqual(layoutRows(lines, 10, false).map((r) => r.text), lines);
    assert.equal(maxWidth(lines), 29);
  });

  test("scroll keys: rows counted after the wrap, clamped to the last page; sideways only without wrap", () => {
    const opts = { rows: 30, page: 10, wrap: true, cols: 100, width: 40 };
    const at = { top: 0, left: 0 };
    assert.deepEqual(moveView(at, "j", {}, opts), { top: 1, left: 0 });
    assert.deepEqual(moveView(at, "", { downArrow: true }, opts), { top: 1, left: 0 });
    assert.deepEqual(moveView(at, "k", {}, opts), { top: 0, left: 0 });
    assert.deepEqual(moveView(at, " ", {}, opts), { top: 10, left: 0 });
    assert.deepEqual(moveView({ top: 15, left: 0 }, "", { pageDown: true }, opts), { top: 20, left: 0 }, "never past the last page");
    assert.deepEqual(moveView({ top: 20, left: 0 }, "j", {}, opts), { top: 20, left: 0 });
    assert.deepEqual(moveView({ top: 5, left: 0 }, "", { pageUp: true }, opts), { top: 0, left: 0 });
    assert.equal(moveView(at, "", { rightArrow: true }, opts), null, "with wrap ←→ are not the view's");
    assert.equal(moveView(at, "x", {}, opts), null);

    const nw = { ...opts, wrap: false };
    assert.deepEqual(moveView(at, "", { rightArrow: true }, nw), { top: 0, left: H_STEP });
    assert.deepEqual(moveView(at, "l", {}, nw), { top: 0, left: H_STEP });
    assert.deepEqual(moveView({ top: 0, left: 56 }, "l", {}, nw), { top: 0, left: 60 }, "stops where the widest line ends");
    assert.deepEqual(moveView({ top: 0, left: 4 }, "h", {}, nw), { top: 0, left: 0 });
    assert.deepEqual(moveView({ top: 0, left: 40 }, "0", {}, nw), { top: 0, left: 0 });
    assert.deepEqual(moveView({ top: 0, left: 40 }, "", { home: true }, nw), { top: 0, left: 0 });
    assert.deepEqual(moveView(at, "", { end: true }, nw), { top: 0, left: 60 });
    assert.deepEqual(moveView(at, "l", {}, { ...nw, cols: 30 }), { top: 0, left: 0 }, "nothing to scroll when every line fits");
  });

  test("toggling the wrap keeps the same line at the top", () => {
    const lines = ["a b c d e f g h", "x", "y y y y y y y y", "z"];
    const wrapped = layoutRows(lines, 4, true);
    const flat = layoutRows(lines, 4, false);
    const top = wrapped.findIndex((r) => r.line === 2) + 1; // in the middle of line 2
    assert.equal(topAfterToggle(wrapped, top, flat), 2);
    assert.equal(topAfterToggle(flat, 2, wrapped), wrapped.findIndex((r) => r.line === 2));
  });
});

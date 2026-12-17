import stringWidth from "string-width";

/**
 * Scrollable text for the pipeline tab: lines wrapped to the pane's width (the default) or cut to a window that
 * scrolls sideways. Widths are terminal columns, measured with string-width (what ink itself measures with), so a
 * wide character (日本, emoji) takes two columns and an accented letter (ç, ã, or a + combining mark) one. SGR colour
 * codes cost no column and are kept; any other escape sequence is dropped, as are control characters.
 */

/** One row on screen: its text and the logical line it came from (for that line's colour). */
export interface Row {
  text: string;
  line: number;
}

/** Where a text view is: its first visible row, its first visible column (wrap off) and whether it wraps. */
export interface ViewPos {
  top: number;
  left: number;
}

/** Columns one sideways step moves. */
export const H_STEP = 8;

const TAB = 4;
// SGR (colours) is kept; every other CSI, OSC/DCS/APC string or two-byte escape is dropped.
const ESC_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]P^_][\s\S]*?(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/y;
const SGR_RE = /^\x1b\[[0-9;:]*m$/;
const segmenter = new Intl.Segmenter();

type Token = { sgr: string } | { ch: string; w: number };

/** Splits a line into SGR codes and visible graphemes with their widths; tabs become spaces to the next stop. */
function tokens(s: string): Token[] {
  const out: Token[] = [];
  let col = 0;
  let plain = "";
  const flush = () => {
    for (const { segment } of segmenter.segment(plain)) {
      if (segment === "\t") {
        const n = TAB - (col % TAB);
        for (let i = 0; i < n; i++) out.push({ ch: " ", w: 1 });
        col += n;
        continue;
      }
      // Control characters (and a lone CR) would move the cursor: they are not shown.
      const clean = segment.replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g, "");
      if (!clean) continue;
      const w = stringWidth(clean);
      if (w === 0) continue; // a zero-width leftover (a stray joiner): it has no column to live in
      out.push({ ch: clean, w });
      col += w;
    }
    plain = "";
  };
  let i = 0;
  while (i < s.length) {
    if (s.charCodeAt(i) === 0x1b) {
      ESC_RE.lastIndex = i;
      const m = ESC_RE.exec(s);
      if (m) {
        flush();
        if (SGR_RE.test(m[0])) out.push({ sgr: m[0] });
        i += m[0].length;
        continue;
      }
      i++; // a lone ESC
      continue;
    }
    plain += s[i];
    i++;
  }
  flush();
  return out;
}

/** The width a line takes on screen, in columns. */
export function textWidth(s: string): number {
  let w = 0;
  for (const t of tokens(s)) if ("ch" in t) w += t.w;
  return w;
}

/**
 * The styles in effect after a run of SGR codes, by attribute (a close code ends what it closes): what a wrapped or
 * cropped row has to open again at its start, without replaying every code the line had before it.
 */
class SgrState {
  private attrs = new Map<string, string>();
  apply(code: string) {
    const ps = code.slice(2, -1).split(/[;:]/).map((x) => (x === "" ? 0 : Number(x)));
    for (let i = 0; i < ps.length; i++) {
      const n = ps[i]!;
      const set = (k: string, v: string | null) => (v === null ? this.attrs.delete(k) : this.attrs.set(k, v));
      if (n === 0) this.attrs.clear();
      else if (n === 1 || n === 2) set(`i${n}`, String(n));
      else if (n === 22) { set("i1", null); set("i2", null); }
      else if (n >= 3 && n <= 9) set(`a${n}`, String(n));
      else if (n === 21) set("a4", null);
      else if (n >= 23 && n <= 29) set(`a${n - 20}`, null);
      else if ((n === 38 || n === 48) && (ps[i + 1] === 5 || ps[i + 1] === 2)) {
        const len = ps[i + 1] === 5 ? 3 : 5;
        set(n === 38 ? "fg" : "bg", ps.slice(i, i + len).join(";"));
        i += len - 1;
      } else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) set("fg", String(n));
      else if (n === 39) set("fg", null);
      else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) set("bg", String(n));
      else if (n === 49) set("bg", null);
    }
  }
  code(): string {
    return this.attrs.size ? `\x1b[${[...this.attrs.values()].join(";")}m` : "";
  }
}

/** Builds rows out of tokens, carrying the active colours over to the next row and closing them at the end. */
class RowBuilder {
  rows: string[] = [];
  private cur = "";
  private active = "";
  private state = new SgrState();
  sgr(code: string) {
    this.cur += code;
    this.state.apply(code);
    this.active = this.state.code();
  }
  text(ch: string) {
    this.cur += ch;
  }
  /** Ends the row; the next one starts with `lead` (drawn in its own styles), then the styles still open. */
  end(lead = "") {
    this.rows.push(this.active ? `${this.cur}\x1b[0m` : this.cur);
    this.cur = lead + this.active;
  }
  finish(): string[] {
    this.rows.push(this.active ? `${this.cur}\x1b[0m` : this.cur);
    return this.rows;
  }
}

/**
 * Wraps one line to `width` columns: at the last space that fits when there is one, else in the middle of the word.
 * The space a row breaks at is dropped; a wide character never straddles two rows. Rows after the first start with
 * the line's own indentation (when it leaves room for text), so an indented block stays one block; `hang`, when
 * given, is that indentation instead (a list item's rows line up under its text, not under its marker). `lead`,
 * when given, is what those rows show in that indentation instead of spaces (a quote's bar), padded to `hang`.
 */
export function wrapLine(s: string, width: number, hang?: number, lead?: string): string[] {
  const w = Math.max(1, width);
  const toks = tokens(s);
  let indent = 0;
  if (hang !== undefined) indent = Math.max(0, hang);
  else for (const t of toks) {
    if ("sgr" in t) continue;
    if (t.ch !== " ") break;
    indent++;
  }
  if (indent > w / 2) indent = 0;
  let pad = " ".repeat(indent);
  if (lead && indent) {
    const lw = textWidth(lead);
    if (lw <= indent) pad = `${lead}${" ".repeat(indent - lw)}`;
  }
  const rows = new RowBuilder();
  let i = 0;
  let first = true;
  while (i < toks.length) {
    // How far this row goes: up to its width (at least one character, even one wider than that).
    const rowW = first ? w : w - indent;
    first = false;
    let col = 0;
    let j = i;
    let lastSpace = -1;
    let seen = false; // a space in the leading indentation is no place to break
    while (j < toks.length) {
      const t = toks[j]!;
      if ("ch" in t) {
        if (col + t.w > rowW && col > 0) break;
        if (t.ch === " " && seen) lastSpace = j;
        if (t.ch !== " ") seen = true;
        col += t.w;
      }
      j++;
    }
    if (j >= toks.length) {
      for (let k = i; k < toks.length; k++) emit(rows, toks[k]!);
      break;
    }
    // At the space that did not fit, or back to the last space when there is one; that space is dropped.
    const stop = toks[j]!;
    const atSpace = "ch" in stop && stop.ch === " " && seen;
    const breaks = atSpace || lastSpace > i;
    const cutAt = atSpace ? j : breaks ? lastSpace : j;
    for (let k = i; k < cutAt; k++) emit(rows, toks[k]!);
    rows.end(pad);
    i = breaks ? cutAt + 1 : cutAt;
  }
  return rows.finish();
}

function emit(rows: RowBuilder, t: Token) {
  if ("sgr" in t) rows.sgr(t.sgr);
  else rows.text(t.ch);
}

/**
 * The columns [left, left + width) of a line, exactly `width` wide when the line reaches that far: a wide character
 * cut by either edge shows as spaces for its visible half, so nothing on the row shifts. Colours stay right.
 */
export function cropLine(s: string, left: number, width: number): string {
  const rows = new RowBuilder();
  const end = left + Math.max(0, width);
  let col = 0;
  for (const t of tokens(s)) {
    if ("sgr" in t) { rows.sgr(t.sgr); continue; }
    const a = col;
    const b = col + t.w;
    col = b;
    if (b <= left || a >= end) continue;
    if (a >= left && b <= end) rows.text(t.ch);
    else rows.text(" ".repeat(Math.min(b, end) - Math.max(a, left)));
  }
  return rows.finish()[0]!;
}

/**
 * The rows of a text, wrapped to `width` columns, or one row per line (cut later by `cropLine`). `hangs[i]`, when
 * set, is how far the wrapped rows of line i indent, and `leads[i]` what they show there (see `wrapLine`).
 */
export function layoutRows(
  lines: string[],
  width: number,
  wrap: boolean,
  hangs?: Array<number | undefined>,
  leads?: Array<string | undefined>,
): Row[] {
  const rows: Row[] = [];
  lines.forEach((l, line) => {
    if (!wrap) {
      rows.push({ text: l, line });
      return;
    }
    for (const text of wrapLine(l, width, hangs?.[line], leads?.[line])) rows.push({ text, line });
  });
  return rows;
}

/** The widest line, in columns: how far a sideways scroll can go. */
export function maxWidth(lines: string[]): number {
  let m = 0;
  for (const l of lines) m = Math.max(m, textWidth(l));
  return m;
}

/** The keys of a text view, from ink's useInput. */
export interface ViewKey {
  upArrow?: boolean;
  downArrow?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  pageUp?: boolean;
  pageDown?: boolean;
  home?: boolean;
  end?: boolean;
}

/**
 * Moves a text view for a key: ↑↓ j/k a row, PgUp/PgDn (and space, J/K) a page, ←→ h/l a step sideways (wrap off),
 * Home/0 back to the first column, End/$ to the last. `rows` is the number of rows (visual ones, when wrapped),
 * `page` how many show at once, `cols` the widest line and `width` the visible columns. Null when the key is not one
 * of these.
 */
export function moveView(
  pos: ViewPos,
  ch: string,
  key: ViewKey,
  { rows, page, wrap, cols, width }: { rows: number; page: number; wrap: boolean; cols: number; width: number },
): ViewPos | null {
  const maxTop = Math.max(0, rows - page);
  const maxLeft = wrap ? 0 : Math.max(0, cols - width);
  const top = (t: number) => ({ top: Math.max(0, Math.min(maxTop, t)), left: Math.min(pos.left, maxLeft) });
  const left = (l: number) => ({ top: Math.min(pos.top, maxTop), left: Math.max(0, Math.min(maxLeft, l)) });
  if (key.downArrow || ch === "j") return top(pos.top + 1);
  if (key.upArrow || ch === "k") return top(pos.top - 1);
  if (key.pageDown || ch === " " || ch === "J") return top(pos.top + Math.max(1, page));
  if (key.pageUp || ch === "K") return top(pos.top - Math.max(1, page));
  if (wrap) return null;
  if (key.rightArrow || ch === "l") return left(pos.left + H_STEP);
  if (key.leftArrow || ch === "h") return left(pos.left - H_STEP);
  if (key.home || ch === "0") return left(0);
  if (key.end || ch === "$") return left(maxLeft);
  return null;
}

/**
 * The row to show at the top after the wrap is toggled, so the same logical line stays in view: the first row of the
 * line that was at the top.
 */
export function topAfterToggle(before: Row[], top: number, after: Row[]): number {
  const line = before[top]?.line ?? 0;
  const i = after.findIndex((r) => r.line >= line);
  return i < 0 ? Math.max(0, after.length - 1) : i;
}

// Markdown for the terminal: what the agents write (summaries, questions, notes) drawn with SGR styles instead of its
// raw symbols. marked's lexer parses it (CommonMark + GFM, no dependencies); the drawing is ours, because the text
// views of the pipeline tab wrap and scroll sideways by themselves (./textview.ts) and need lines, not a block that a
// renderer already folded to some width. Each line keeps its styles to itself (opened and closed on it), and says how
// far its continuation rows indent when it wraps (`hang`), so a list item or a code block stays one block; a quote's
// rows also repeat its bar (`lead`).
import { Lexer, type Token, type Tokens } from "marked";
import { textWidth, wrapLine } from "./textview.js";

/** A rendered line: text with SGR codes, and the indentation of its wrapped rows. */
export interface MdLine {
  text: string;
  hang: number;
  /** What its wrapped rows show in that indentation instead of spaces (a quote's bar), when not only spaces. */
  lead?: string;
}

const ESC = "\x1b[";
const BOLD = [`${ESC}1m`, `${ESC}22m`] as const;
const DIM = [`${ESC}2m`, `${ESC}22m`] as const;
const ITALIC = [`${ESC}3m`, `${ESC}23m`] as const;
const UNDERLINE = [`${ESC}4m`, `${ESC}24m`] as const;
const STRIKE = [`${ESC}9m`, `${ESC}29m`] as const;
const CYAN = [`${ESC}36m`, `${ESC}39m`] as const;
const BLUE = [`${ESC}34m`, `${ESC}39m`] as const;
const MAGENTA = [`${ESC}35m`, `${ESC}39m`] as const;
const GREEN = [`${ESC}32m`, `${ESC}39m`] as const;
type Style = readonly [string, string];

/**
 * `inner` in a style: opened, closed, and the styles around it (`base`) opened again, since a close code ends more
 * than its own (22 ends bold and dim). Every line break inside closes and reopens it, so each line stands alone.
 */
function styled(s: Style, inner: string, base = ""): string {
  if (!inner) return "";
  return s[0] + inner.split("\n").join(`${s[1]}${base}\n${s[0]}`) + s[1] + base;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff && n !== 0x1b ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });

/** Inline tokens as one string with SGR codes (line breaks kept as \n). `base` is the styles already open. */
function inline(tokens: Token[] | undefined, base: string): string {
  let out = "";
  for (const t of tokens ?? []) {
    switch (t.type) {
      case "strong": out += styled(BOLD, inline(t.tokens, base + BOLD[0]), base); break;
      case "em": out += styled(ITALIC, inline(t.tokens, base + ITALIC[0]), base); break;
      case "del": out += styled(STRIKE, inline(t.tokens, base + STRIKE[0]), base); break;
      case "codespan": out += styled(CYAN, decode(t.text).replace(/\n/g, " "), base); break;
      case "br": out += "\n"; break;
      case "link": {
        const l = t as Tokens.Link;
        const label = inline(l.tokens, base + UNDERLINE[0] + BLUE[0]);
        const bare = l.href.replace(/^mailto:/, "");
        const plain = (l.tokens ?? []).map((x) => ("text" in x ? x.text : "")).join("");
        out += styled(UNDERLINE, styled(BLUE, label, base + UNDERLINE[0]), base);
        // The address too, unless the text is the address already.
        if (plain !== l.href && plain !== bare) out += " " + styled(DIM, `(${l.href})`, base);
        break;
      }
      case "image": {
        const im = t as Tokens.Image;
        out += styled(DIM, `[image${im.text ? `: ${decode(im.text)}` : ""}]`, base) + " " + styled(DIM, `(${im.href})`, base);
        break;
      }
      case "escape": out += t.text; break;
      case "html": out += t.text; break;
      case "checkbox": break; // drawn as the item's marker
      default:
        // text (and anything new): its own inline tokens when it has them, else its text.
        if ("tokens" in t && t.tokens?.length) out += inline(t.tokens, base);
        else out += decode("text" in t ? String(t.text) : t.raw);
    }
  }
  return out;
}

const lines = (s: string, hang = 0): MdLine[] => s.split("\n").map((text) => ({ text, hang }));

/**
 * `ls` under a prefix: `first` on the first line, `rest` (as wide) on the others; hangs move with it, and the wrapped
 * rows of every line show `rest` too when it is more than spaces (a quote's bar).
 */
function prefixed(ls: MdLine[], first: string, rest: string): MdLine[] {
  const w = textWidth(first);
  const shows = rest.trim() !== "";
  return ls.map((l, i) => {
    const out: MdLine = { text: (i === 0 ? first : rest) + l.text, hang: l.hang + w };
    if (shows || l.lead !== undefined) out.lead = rest + (l.lead ?? " ".repeat(l.hang));
    return out;
  });
}

const BULLETS = ["•", "◦", "▪"];

function list(t: Tokens.List, depth: number, width: number): MdLine[] {
  const out: MdLine[] = [];
  const start = typeof t.start === "number" ? t.start : 1;
  const numW = t.ordered ? String(start + t.items.length - 1).length + 1 : 0;
  t.items.forEach((item, i) => {
    let marker = t.ordered ? `${start + i}.`.padStart(numW) : BULLETS[depth % BULLETS.length]!;
    if (item.task) marker += item.checked ? ` ${GREEN[0]}[x]${GREEN[1]}` : ` ${DIM[0]}[ ]${DIM[1]}`;
    const inner = blocks(item.tokens.filter((x) => x.type !== "checkbox"), depth + 1, width - textWidth(marker) - 1);
    while (inner.length && !inner[inner.length - 1]!.text) inner.pop();
    if (!inner.length) inner.push({ text: "", hang: 0 });
    out.push(...prefixed(inner, `${marker} `, " ".repeat(textWidth(marker) + 1)));
    if (t.loose && i < t.items.length - 1) out.push({ text: "", hang: 0 });
  });
  return out;
}

function table(t: Tokens.Table): MdLine[] {
  const head = t.header.map((c) => styled(BOLD, inline(c.tokens, BOLD[0])));
  const rows = t.rows.map((r) => r.map((c) => inline(c.tokens, "")));
  const n = t.header.length;
  const w = Array.from({ length: n }, (_, j) => Math.max(1, textWidth(head[j] ?? ""), ...rows.map((r) => textWidth(r[j] ?? ""))));
  const cell = (s: string, j: number) => {
    const gap = Math.max(0, w[j]! - textWidth(s));
    const a = t.align[j];
    if (a === "right") return " ".repeat(gap) + s;
    if (a === "center") return " ".repeat(Math.floor(gap / 2)) + s + " ".repeat(gap - Math.floor(gap / 2));
    return s + " ".repeat(gap);
  };
  const sep = `${DIM[0]} │ ${DIM[1]}`;
  // Cells are one line each: a line break inside one would break the grid.
  const row = (cs: string[]) => cs.map((c, j) => cell(c.replace(/\n/g, " "), j)).join(sep).trimEnd();
  return [
    { text: row(head), hang: 0 },
    { text: styled(DIM, w.map((x) => "─".repeat(x)).join("─┼─")), hang: 0 },
    ...rows.map((r) => ({ text: row(Array.from({ length: n }, (_, j) => r[j] ?? "")), hang: 0 })),
  ];
}

function blocks(tokens: Token[], depth: number, width: number): MdLine[] {
  const out: MdLine[] = [];
  for (const t of tokens) {
    switch (t.type) {
      case "space":
        // A blank line between blocks (one, however many the source had).
        if (out.length && out[out.length - 1]!.text) out.push({ text: "", hang: 0 });
        break;
      case "heading": {
        const h = t as Tokens.Heading;
        const s: Style = h.depth === 1 ? [`${ESC}1;4;35m`, `${ESC}22;24;39m`] : h.depth === 2 ? [`${ESC}1;35m`, `${ESC}22;39m`] : BOLD;
        out.push(...lines(styled(s, inline(h.tokens, s[0]))));
        break;
      }
      case "paragraph":
      case "text": {
        const p = t as Tokens.Paragraph | Tokens.Text;
        const ls = lines(p.tokens?.length ? inline(p.tokens, "") : decode(p.text));
        // Markdown drops a paragraph line's leading spaces; agents indent plain text on purpose, so they are kept
        // (and its wrapped rows go under them), when the lines still match the source's one for one.
        const src = p.raw.replace(/\n+$/, "").split("\n");
        if (src.length === ls.length) {
          ls.forEach((l, i) => {
            const lead = /^ */.exec(src[i]!)![0].length;
            if (lead && l.text) { l.text = " ".repeat(lead) + l.text.replace(/^ +/, ""); l.hang = lead; }
          });
        }
        out.push(...ls);
        break;
      }
      case "list": out.push(...list(t as Tokens.List, depth, width)); break;
      case "code": {
        const c = t as Tokens.Code;
        const gutter = `${DIM[0]}▎${DIM[1]} `;
        if (c.lang) out.push({ text: `${gutter}${DIM[0]}${c.lang}${DIM[1]}`, hang: 2 });
        for (const l of c.text.split("\n")) out.push({ text: gutter + styled(CYAN, l), hang: 2 });
        break;
      }
      case "blockquote": {
        const q = blocks((t as Tokens.Blockquote).tokens, depth, width - 2);
        while (q.length && !q[q.length - 1]!.text) q.pop();
        const bar = `${DIM[0]}│${DIM[1]} `;
        out.push(...prefixed(q.map((l) => ({ ...l, text: styled(ITALIC, l.text) })), bar, bar));
        break;
      }
      case "hr": out.push({ text: styled(DIM, "─".repeat(Math.max(3, Math.min(40, width)))), hang: 0 }); break;
      case "table": out.push(...table(t as Tokens.Table)); break;
      case "html": out.push(...lines(t.text.replace(/\n$/, ""))); break;
      case "def": break;
      default: if (t.raw) out.push(...lines(t.raw.replace(/\n+$/, "")));
    }
  }
  return out;
}

// Escape sequences in the source would fight the styles (and could move the cursor): only text goes in.
const clean = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

/**
 * The lines of a markdown text, styled with SGR codes. A line break inside a paragraph stays one (agents break
 * lines on purpose). `width` only sizes the rule of a `---`; wrapping is the caller's (each line's `hang` says how).
 */
export function renderMarkdown(src: string, width = 80): MdLine[] {
  const text = clean(src);
  if (!text.trim()) return lines(text);
  try {
    const out = blocks(new Lexer({ gfm: true, breaks: true }).lex(text), 0, width);
    while (out.length && !out[out.length - 1]!.text) out.pop();
    return out.length ? out : [{ text: "", hang: 0 }];
  } catch {
    return lines(text);
  }
}

/** A markdown text for a terminal `width` columns wide: rendered, under `indent`, each line wrapped with its hang. */
export function markdownRows(src: string, width: number, indent = ""): string[] {
  const iw = textWidth(indent);
  return renderMarkdown(src, Math.max(10, width - iw)).flatMap((l) =>
    wrapLine(indent + l.text, width, l.hang + iw, l.lead === undefined ? undefined : " ".repeat(iw) + l.lead),
  );
}

/** Whether `clamux pipeline show` draws markdown: only on a terminal, and not under NO_COLOR or TERM=dumb. */
export function wantsMarkdown(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv = process.env): boolean {
  return !!stream.isTTY && !env.NO_COLOR && env.TERM !== "dumb";
}

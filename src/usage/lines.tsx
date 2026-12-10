import { Box, Text } from "ink";

/**
 * A tiny line model for the dashboard's metric views: each line is a list of styled segments whose widths are
 * known exactly, so boxes, columns and bars line up without relying on flexbox. Every glyph used here is one
 * column wide.
 */
export interface Seg { t: string; c?: string; dim?: boolean; bold?: boolean; inv?: boolean }
export type Line = Seg[];

export const S = (t: string, c?: string, more: Omit<Seg, "t" | "c"> = {}): Seg => ({ t, c, ...more });
export const D = (t: string): Seg => ({ t, dim: true });
export const B = (t: string, c?: string): Seg => ({ t, c, bold: true });

export const width = (l: Line) => l.reduce((n, s) => n + [...s.t].length, 0);

/** Pads (or cuts) a line to exactly `w` columns. */
/** The line without its first `n` columns (horizontal scrolling). */
export function skip(l: Line, n: number): Line {
  if (n <= 0) return l;
  const out: Line = [];
  let left = n;
  for (const s of l) {
    const chars = [...s.t];
    if (left >= chars.length) { left -= chars.length; continue; }
    out.push({ ...s, t: chars.slice(left).join("") });
    left = 0;
  }
  return out;
}

export function pad(l: Line, w: number): Line {
  const out: Line = [];
  let n = 0;
  for (const s of l) {
    const chars = [...s.t];
    if (n + chars.length <= w) { out.push(s); n += chars.length; continue; }
    const room = w - n;
    if (room > 0) out.push({ ...s, t: chars.slice(0, Math.max(0, room - 1)).join("") + "…" });
    n = w;
    break;
  }
  if (n < w) out.push({ t: " ".repeat(w - n) });
  return out;
}

/** A rounded box `w` columns wide around `lines`, with a title and an optional note on the top border. */
export function box(title: string, lines: Line[], w: number, note?: string, color = "gray"): Line[] {
  const inner = w - 4;
  const head = `─ ${title} `;
  const tail = note ? ` ${note} ─` : "";
  const fill = Math.max(0, w - 2 - head.length - tail.length);
  const top: Line = [S("╭", color), S("─ ", color), B(title), S(" " + "─".repeat(fill), color), ...(note ? [D(` ${note} `), S("─", color)] : []), S("╮", color)];
  const fixedTop = width(top) === w ? top : pad(top, w);
  return [
    fixedTop,
    ...lines.map((l) => [S("│ ", color), ...pad(l, inner), S(" │", color)]),
    [S("╰" + "─".repeat(w - 2) + "╯", color)],
  ];
}

/** Puts blocks side by side, each `widths[i]` wide, `gap` columns apart; shorter ones are padded with blank lines. */
export function side(blocks: Line[][], widths: number[], gap = 2): Line[] {
  const h = Math.max(...blocks.map((b) => b.length));
  const out: Line[] = [];
  for (let i = 0; i < h; i++) {
    const row: Line = [];
    blocks.forEach((b, j) => {
      if (j > 0) row.push({ t: " ".repeat(gap) });
      row.push(...pad(b[i] ?? [], widths[j] ?? 0));
    });
    out.push(row);
  }
  return out;
}

/** Splits `total` columns into `n` widths `gap` apart. */
export function split(total: number, n: number, gap = 2): number[] {
  const w = Math.floor((total - gap * (n - 1)) / n);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? total - (w + gap) * (n - 1) : w));
}

/** A bar of `w` cells for value/max: filled in `c`, the rest dim. */
export function hbar(value: number, max: number, w: number, c = "green"): Seg[] {
  const n = max > 0 ? Math.max(0, Math.min(w, Math.round((value / max) * w))) : 0;
  return [S("█".repeat(n), c), D("░".repeat(w - n))];
}

/** Usage meter with the projection to the reset and the 100% mark. */
export function meter(pct: number, projected: number, w: number, warn: boolean): Seg[] {
  const u = Math.max(0, Math.min(w, Math.round((pct / 100) * w)));
  const p = Math.max(u, Math.min(w, Math.round((Math.min(100, projected) / 100) * w)));
  return [S("█".repeat(u), warn ? "yellow" : "green"), S("▒".repeat(p - u), warn ? "yellow" : "green", { dim: true }), D("·".repeat(w - p)), D("│")];
}

const LEVELS = " ▁▂▃▄▅▆▇█";

/** A vertical bar chart `rows` high, one column of `colW` cells per value. */
export function vchart(values: number[], rows: number, colW: number, colorOf: (i: number) => string, gap = 1): Line[] {
  const max = Math.max(...values, 0);
  const out: Line[] = [];
  for (let r = rows - 1; r >= 0; r--) {
    const line: Line = [];
    values.forEach((v, i) => {
      const h = max > 0 ? (v / max) * rows : 0;
      const cell = h >= r + 1 ? 8 : h > r ? Math.max(v > 0 && r === 0 ? 1 : 0, Math.round((h - r) * 8)) : 0;
      if (i > 0) line.push({ t: " ".repeat(gap) });
      line.push(cell ? S((LEVELS[cell] ?? "█").repeat(colW), colorOf(i)) : { t: " ".repeat(colW) });
    });
    out.push(line);
  }
  return out;
}

/** Renders lines as Ink text, one row each. */
export function Lines({ lines }: { lines: Line[] }) {
  return (
    <Box flexDirection="column">
      {lines.map((l, i) => (
        <Text key={i} wrap="truncate-end">
          {l.length === 0 ? " " : l.map((s, j) => (
            <Text key={j} color={s.c} dimColor={s.dim} bold={s.bold} inverse={s.inv}>{s.t}</Text>
          ))}
        </Text>
      ))}
    </Box>
  );
}

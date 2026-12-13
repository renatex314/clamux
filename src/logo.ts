// The clamux logo (a wormhole seen from the side) as terminal art: each cell is
// two pixels, top and bottom, drawn with half-block characters. Generated from
// docs/images/logo-small.svg; see the README for the vector version.

const PALETTE = ["#21d3ed", "#22d3ee", "#27cfee", "#2acbef", "#21d4ee", "#26cfee", "#48aff1", "#49aef1", "#5d9cf2", "#41b6f0", "#6198f2", "#25d0ee", "#6594f2", "#21d3ee", "#6d8df3", "#708af3", "#7e7df4", "#7386f3", "#817af4", "#8f6df5", "#a05df6", "#926af5", "#a25bf7", "#a855f6", "#a954f6", "#a05cf6", "#a558f7", "#9369f6", "#a855f7", "#4cacf1", "#5c9cf2", "#4fa9f1", "#6099f2", "#4aaef1", "#6495f2", "#3abcf0", "#2ec8ef", "#3fb8f0", "#31c5ef", "#3abcef", "#25d0ed", "#20d4ed", "#23d2ee"];

// One string per row, two characters per cell (top pixel, bottom pixel):
// "." is empty, anything else is an index into PALETTE (base 62).
const ROWS = [
  "...........0.0.0.0.0.0.0.0.0.0.0.0.0.0..........",
  ".....1010.0.........................0.0.01.1....",
  "....1.121345.1.1.1.1.1.1.1.1.1.1.1.14513121.....",
  "........6.789abcd.1.1.1.1.1.1.d.bc9a786.........",
  "............e.fghi............hifge.............",
  "................jklm.n.o.o.nlmjk................",
  "................pjqrs.s.s.s.qrpj................",
  ".............egfih............ihgf.e............",
  ".........tuvwxy....0.0.0.0.0.0..y.wxuv.t........",
  ".....5zABCD.E.F.0.0.0.0.0.0.0.0.F.E.D.BCzA.5....",
  "....11G1.1.1.1.1.................1.1.1.1G111....",
  "........1.1.1.1.11111111111111111.1.1.1.........",
];

const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** One drawn character of the logo: its glyph and colors (hex), or a blank. */
export interface LogoCell { ch: string; fg?: string; bg?: string }

const color = (c: string): string | undefined => (c === "." ? undefined : PALETTE[DIGITS.indexOf(c)]);

/** The logo as rows of cells, 24 columns by 12 rows. */
export const LOGO: LogoCell[][] = ROWS.map((row) => {
  const out: LogoCell[] = [];
  for (let i = 0; i < row.length; i += 2) {
    const top = color(row[i]!), bottom = color(row[i + 1]!);
    if (top) out.push({ ch: "▀", fg: top, bg: bottom });
    else if (bottom) out.push({ ch: "▄", fg: bottom });
    else out.push({ ch: " " });
  }
  return out;
});

export const LOGO_WIDTH = LOGO[0]!.length;
export const LOGO_HEIGHT = LOGO.length;

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

// Nearest color in the 256-color cube, for terminals without 24-bit color.
const to256 = ([r, g, b]: [number, number, number]) => {
  const q = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40));
  return 16 + 36 * q(r) + 6 * q(g) + q(b);
};

/**
 * The logo as lines of text with ANSI colors, for printing to a terminal.
 * Uses 24-bit color when the terminal says it supports it (COLORTERM), else 256 colors.
 */
export function logoLines(env: NodeJS.ProcessEnv = process.env): string[] {
  const truecolor = /truecolor|24bit/i.test(env.COLORTERM ?? "") || env.TERM_PROGRAM === "iTerm.app" || env.TERM_PROGRAM === "ghostty" || env.TERM_PROGRAM === "WezTerm";
  const sgr = (hex: string, layer: 38 | 48) => {
    const c = rgb(hex);
    return truecolor ? `${layer};2;${c.join(";")}` : `${layer};5;${to256(c)}`;
  };
  return LOGO.map((row) =>
    row.map((c) => (c.fg ? `\x1b[${[sgr(c.fg, 38), ...(c.bg ? [sgr(c.bg, 48)] : [])].join(";")}m${c.ch}\x1b[0m` : " ")).join("").replace(/\s+$/, ""),
  );
}

/** "clamux" with each letter in the logo's gradient (cyan to violet), for one-line headers. */
export const WORDMARK: { ch: string; color: string }[] = [..."clamux"].map((ch, i) => ({
  ch,
  color: ["#22d3ee", "#2bb5f0", "#3b82f6", "#5b6ef3", "#7c63f4", "#a855f7"][i]!,
}));

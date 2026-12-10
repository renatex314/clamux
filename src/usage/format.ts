/** Number formats and text bars shared by `clamux stats`, the status line, the /clamux card and the dashboard. */

export function fmtUsd(v: number): string {
  if (v >= 1000) return `$${Math.round(v).toLocaleString("en-US")}`;
  if (v >= 100) return `$${v.toFixed(0)}`;
  return `$${v.toFixed(2)}`;
}

export function fmtTok(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${Math.round(n / 1000)}k`;
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M`;
  return `${(n / 1e9).toFixed(1)}B`;
}

/** "1h17", "42m", "0m". */
export function fmtDur(s: number): string {
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
}

/** Time left until an epoch-ms instant: "1h48", "12m", "2d03h". */
export function fmtLeft(at: number, now = Date.now()): string {
  const s = Math.max(0, (at - now) / 1000);
  if (s >= 86400) return `${Math.floor(s / 86400)}d${String(Math.floor((s % 86400) / 3600)).padStart(2, "0")}h`;
  return fmtDur(s);
}

/** Local clock time "17:10". */
export function fmtClock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export const fmtPct = (v: number) => `${Math.round(v)}%`;

/** A horizontal bar of `width` cells for value/max. */
export function bar(value: number, max: number, width: number): string {
  const n = max > 0 ? Math.max(0, Math.min(width, Math.round((value / max) * width))) : 0;
  return "█".repeat(n) + "░".repeat(width - n);
}

/**
 * A usage meter: used (█), projected until the reset (▒), the rest (·). The projection is clipped at 100%.
 * Returns the parts separately so callers can color them.
 */
export function meterParts(pct: number, projected: number, width: number): { used: string; proj: string; rest: string } {
  const u = Math.max(0, Math.min(width, Math.round((pct / 100) * width)));
  const p = Math.max(u, Math.min(width, Math.round((Math.min(100, projected) / 100) * width)));
  return { used: "█".repeat(u), proj: "▒".repeat(p - u), rest: "·".repeat(width - p) };
}

/** Pads or cuts text to exactly `w` columns (wide characters are not used in what this formats). */
export function fit(s: string, w: number): string {
  return s.length > w ? s.slice(0, Math.max(0, w - 1)) + "…" : s.padEnd(w);
}

/** ANSI helpers that turn into plain text when color is off. */
export function painter(color: boolean) {
  const c = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    dim: c("2"), bold: c("1"), red: c("31"), green: c("32"), yellow: c("33"), blue: c("34"), magenta: c("35"),
    cyan: c("36"), amber: c("38;5;214"),
  };
}

import fs from "node:fs";
import path from "node:path";
import { USAGE_DIR } from "../paths.js";

/**
 * Usage limits as Claude Code reports them to the status line (`rate_limits`, Pro/Max plans only, after the
 * first answer of a session). They exist nowhere else, so every report is kept as a snapshot per account, and
 * the projection to the end of the window is made from those snapshots.
 */

export interface Window { pct: number; resetsAt: number }
export interface Snapshot { t: number; five?: Window; seven?: Window }

export interface WindowStatus {
  pct: number;
  /** Epoch ms. */
  resetsAt: number;
  /** Percent expected at the reset at the current pace. */
  projected: number;
  /** When it reaches 100% at the current pace (epoch ms), if before the reset. */
  fullAt: number | null;
  /** The snapshot is from an earlier window: the window has reset since. */
  expired: boolean;
}

export interface LimitStatus { account: string; updatedAt: number; five: WindowStatus | null; seven: WindowStatus | null }

const LIMITS_DIR = () => path.join(USAGE_DIR, "limits");
const limitsFile = (account: string) => path.join(LIMITS_DIR(), `${account}.jsonl`);
const LIVE_DIR = () => path.join(USAGE_DIR, "live");
export const liveFile = (name: string) => path.join(LIVE_DIR(), `${name}.json`);

const FIVE_H = 5 * 3600_000;
const SEVEN_D = 7 * 86400_000;
const MIN_GAP_MS = 60_000;

function atomicWrite(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function lastLine(file: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 4096);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n").filter((l) => l.trim());
    return lines[lines.length - 1] ?? null;
  } finally {
    fs.closeSync(fd);
  }
}

/** Adds a snapshot for the account, unless the last one says the same and is recent. */
export function recordLimits(account: string, s: Snapshot): void {
  if (!s.five && !s.seven) return;
  const file = limitsFile(account);
  const last = lastLine(file);
  if (last) {
    try {
      const p = JSON.parse(last) as Snapshot;
      const same = p.five?.pct === s.five?.pct && p.seven?.pct === s.seven?.pct
        && p.five?.resetsAt === s.five?.resetsAt && p.seven?.resetsAt === s.seven?.resetsAt;
      // Unchanged numbers are kept every 10 minutes, which is enough to tell "idle" from "no data".
      if (same && s.t - p.t < MIN_GAP_MS * 10) return;
    } catch {
      // a torn line: append anyway
    }
  }
  fs.mkdirSync(LIMITS_DIR(), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(s) + "\n");
}

export function readSnapshots(account: string, sinceMs = 0): Snapshot[] {
  let text: string;
  try {
    text = fs.readFileSync(limitsFile(account), "utf8");
  } catch {
    return [];
  }
  const out: Snapshot[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      const s = JSON.parse(l) as Snapshot;
      if (s.t >= sinceMs) out.push(s);
    } catch {
      // skip
    }
  }
  return out;
}

export function limitAccounts(): string[] {
  try {
    return fs.readdirSync(LIMITS_DIR()).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6)).sort();
  } catch {
    return [];
  }
}

/** Pace and projection for one window from the snapshots taken in it. */
export function projectWindow(points: Array<{ t: number; w: Window }>, length: number, now: number): WindowStatus | null {
  const last = points[points.length - 1];
  if (!last) return null;
  const { pct, resetsAt } = last.w;
  if (resetsAt <= now) return { pct, resetsAt, projected: pct, fullAt: null, expired: true };
  const start = resetsAt - length;
  // Recent pace when there is a long enough stretch of it (the last hour), else the average since the window began.
  const same = points.filter((p) => p.w.resetsAt === resetsAt);
  const recent = same.filter((p) => p.t >= now - 3600_000);
  let rate: number; // percent per ms
  const first = recent[0];
  if (first && last.t - first.t >= 10 * 60_000) rate = Math.max(0, (pct - first.w.pct) / (last.t - first.t));
  else rate = last.t > start ? pct / (last.t - start) : 0;
  const projected = Math.min(999, pct + rate * (resetsAt - last.t));
  const fullAt = rate > 0 && projected >= 100 ? last.t + (100 - pct) / rate : null;
  return { pct, resetsAt, projected, fullAt: fullAt !== null && fullAt < resetsAt ? Math.max(now, fullAt) : null, expired: false };
}

export function limitStatus(account: string, now = Date.now()): LimitStatus | null {
  const snaps = readSnapshots(account, now - SEVEN_D - 86400_000);
  const last = snaps[snaps.length - 1];
  if (!last) return null;
  const five = snaps.filter((s) => s.five).map((s) => ({ t: s.t, w: s.five! }));
  const seven = snaps.filter((s) => s.seven).map((s) => ({ t: s.t, w: s.seven! }));
  return { account, updatedAt: last.t, five: projectWindow(five, FIVE_H, now), seven: projectWindow(seven, SEVEN_D, now) };
}

/** Highest 5-hour usage seen on each local day (the "peak" column of the day table). */
export function dailyPeaks(account: string | undefined, sinceMs: number, dayKey: (ms: number) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const a of account ? [account] : limitAccounts()) {
    for (const s of readSnapshots(a, sinceMs)) {
      if (!s.five) continue;
      const k = dayKey(s.t);
      out[k] = Math.max(out[k] ?? 0, s.five.pct);
    }
  }
  return out;
}

/** What the status line last saw of a clamux session. */
export interface Live {
  agent?: "codex" | "agy";
  estimated?: boolean;
  initialCtx?: number;
  t: number;
  name: string;
  account: string;
  model: string;
  /** Tokens in the context window right now. */
  ctx: number;
  ctxSize: number;
  /** Percent of the window, as Claude Code reports it (relative to when it auto-compacts). */
  ctxPct: number;
  /** Session cost so far (USD at API prices, Claude Code's own figure). */
  cost: number;
  sessionId: string | null;
  transcriptPath: string | null;
  group: string | null;
}

export function writeLive(l: Live): void {
  atomicWrite(liveFile(l.name), JSON.stringify(l));
}

export function readLive(name: string): Live | null {
  try {
    return JSON.parse(fs.readFileSync(liveFile(name), "utf8")) as Live;
  } catch {
    return null;
  }
}

export function removeLive(name: string): void {
  fs.rmSync(liveFile(name), { force: true });
}

/** Which clamux session (and group) a conversation belonged to, by session id: lets reports filter by group. */
const OWNERS = () => path.join(USAGE_DIR, "owners.json");
export interface Owner {
  name: string; group: string | null; account: string;
  agent?: "codex" | "agy"; file?: string; cwd?: string;
}

export function readOwners(): Record<string, Owner> {
  try {
    return JSON.parse(fs.readFileSync(OWNERS(), "utf8")) as Record<string, Owner>;
  } catch {
    return {};
  }
}

export function recordOwner(sessionId: string, o: Owner): void {
  const all = readOwners();
  const cur = all[sessionId];
  if (cur && cur.name === o.name && cur.group === o.group && cur.account === o.account && cur.file === o.file) return;
  all[sessionId] = o;
  atomicWrite(OWNERS(), JSON.stringify(all));
}

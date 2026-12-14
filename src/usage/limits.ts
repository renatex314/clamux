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

/**
 * The status line's `rate_limits` are those of the session's *last answer*, not the account's state now: a session
 * that sits idle while others work keeps redrawing an old, lower percent (or a window that has reset since). Within
 * one window usage never goes down, so a reading lower than one already seen in the same window, or from an earlier
 * window, is stale. The two windows are judged apart: one reading can carry an old 5-hour figure and a new weekly one.
 * `resetsAt` may wobble a little between answers; two windows of the same kind are at least their length apart, so
 * anything within an hour is the same window.
 */
const SAME_WINDOW_MS = 3600_000;
const near = (a: number, b: number) => Math.abs(a - b) <= SAME_WINDOW_MS;

/**
 * A later window before the current one has reset is believed only once it holds: at least `CONFIRM_N` readings over
 * `CONFIRM_MS` with no rise in the current window meanwhile. Otherwise a single stray source (another account's
 * readings filed here) whose window resets later would make every real reading look stale and freeze the meter.
 */
const CONFIRM_N = 3;
const CONFIRM_MS = 15 * 60_000;

/** news: shown and worth writing; same: shown; pending: a later window not yet believed (kept, not shown); stale. */
type Verdict = "news" | "same" | "pending" | "stale";

/** Follows the readings of one window kind in the order taken and says what each one is. */
class WindowTracker {
  cur: Window | undefined;
  /** The window left for a later one before it reset: if it still rises, the later one was a stray source. */
  private prev: Window | undefined;
  private cand: { w: Window; since: number; n: number } | undefined;
  /** Windows found to come from a stray source: never believed again. */
  private rejected: number[] = [];

  feed(t: number, w: Window): Verdict {
    const cur = this.cur;
    if (!cur) return this.take(w, "news");
    if (near(w.resetsAt, cur.resetsAt)) {
      if (w.pct < cur.pct) return "stale";
      if (w.pct === cur.pct) return "same";
      this.cand = undefined; // the current window is alive
      return this.take(w, "news");
    }
    if (w.resetsAt < cur.resetsAt) {
      const prev = this.prev;
      if (prev && near(w.resetsAt, prev.resetsAt) && w.pct > prev.pct && t < prev.resetsAt) {
        // Usage went up in the window we left: the later one came from somewhere else.
        this.rejected.push(cur.resetsAt);
        this.prev = undefined;
        this.cand = undefined;
        return this.take(w, "news");
      }
      return "stale";
    }
    // A later window.
    if (this.rejected.some((r) => near(r, w.resetsAt))) return "stale";
    if (t >= cur.resetsAt) {
      // The current window has reset: the next one is expected.
      this.prev = undefined;
      this.cand = undefined;
      return this.take(w, "news");
    }
    const c = this.cand;
    if (!c || !near(c.w.resetsAt, w.resetsAt)) {
      this.cand = { w, since: t, n: 1 };
      return "pending";
    }
    c.n++;
    c.w = w;
    if (c.n < CONFIRM_N || t - c.since < CONFIRM_MS) return "pending";
    this.prev = cur;
    this.cand = undefined;
    return this.take(w, "news");
  }

  private take(w: Window, v: Verdict): Verdict {
    this.cur = w;
    return v;
  }
}

/** A window cannot reset later than its length after a reading: anything else is garbage that would block the rest. */
const sane = (t: number, w: Window, length: number) =>
  Number.isFinite(w.pct) && Number.isFinite(w.resetsAt) && w.resetsAt <= t + length + SAME_WINDOW_MS;

/** The readings of one window kind (in the order taken) without the stale ones. */
export function freshPoints(points: Array<{ t: number; w: Window }>, length: number): Array<{ t: number; w: Window }> {
  return trackPoints(points, length).out;
}

function trackPoints(points: Array<{ t: number; w: Window }>, length: number) {
  const tracker = new WindowTracker();
  const out: Array<{ t: number; w: Window }> = [];
  for (const p of points) {
    if (!sane(p.t, p.w, length)) continue;
    const v = tracker.feed(p.t, p.w);
    if (v === "news" || v === "same") out.push(p);
  }
  return { tracker, out };
}

/** The snapshots in the last `bytes` of the file (enough to know the current windows without reading it all). */
function tailSnapshots(file: string, bytes = 64 * 1024): Snapshot[] {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return [];
  }
  let text: string;
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    text = buf.toString("utf8");
    // The first line is cut unless the read started at the beginning.
    if (len < size) text = text.slice(text.indexOf("\n") + 1);
  } finally {
    fs.closeSync(fd);
  }
  const out: Snapshot[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l) as Snapshot);
    } catch {
      // a torn line
    }
  }
  return out;
}

const pointsOf = (snaps: Snapshot[], key: "five" | "seven") =>
  snaps.flatMap((s) => (s[key] ? [{ t: s.t, w: s[key] }] : []));

/**
 * Adds a snapshot for the account. Stale windows in it are dropped (see `WindowTracker`); what is left is written
 * when it says something new, a later window not yet believed at most once a minute (it is confirmed from the file),
 * and otherwise every 10 minutes, which is enough to tell "idle" from "no data".
 */
export function recordLimits(account: string, s: Snapshot): void {
  if (!s.five && !s.seven) return;
  const file = limitsFile(account);
  const prior = tailSnapshots(file);
  const out: Snapshot = { t: s.t };
  let news = false;
  let pending = false;
  for (const [key, length] of [["five", FIVE_H], ["seven", SEVEN_D]] as const) {
    const w = s[key];
    if (!w || !sane(s.t, w, length)) continue;
    const v = trackPoints(pointsOf(prior, key), length).tracker.feed(s.t, w);
    if (v === "stale") continue;
    out[key] = w;
    if (v === "news") news = true;
    if (v === "pending") pending = true;
  }
  if (!out.five && !out.seven) return;
  const lastT = prior.at(-1)?.t;
  if (!news && lastT !== undefined && s.t - lastT < (pending ? MIN_GAP_MS : MIN_GAP_MS * 10)) return;
  fs.mkdirSync(LIMITS_DIR(), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(out) + "\n");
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

/**
 * Pace and projection for one window from the snapshots taken in it. Stale readings are dropped first, so files
 * written before `recordLimits` filtered them still show the right figure.
 */
export function projectWindow(raw: Array<{ t: number; w: Window }>, length: number, now: number): WindowStatus | null {
  const points = freshPoints(raw, length);
  const last = points[points.length - 1];
  if (!last) return null;
  const { pct, resetsAt } = last.w;
  if (resetsAt <= now) return { pct, resetsAt, projected: pct, fullAt: null, expired: true };
  const start = resetsAt - length;
  // Recent pace when there is a long enough stretch of it (the last hour), else the average since the window began.
  const same = points.filter((p) => Math.abs(p.w.resetsAt - resetsAt) <= SAME_WINDOW_MS);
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
  return {
    account, updatedAt: last.t,
    five: projectWindow(pointsOf(snaps, "five"), FIVE_H, now), seven: projectWindow(pointsOf(snaps, "seven"), SEVEN_D, now),
  };
}

/** Highest 5-hour usage seen on each local day (the "peak" column of the day table). */
export function dailyPeaks(account: string | undefined, sinceMs: number, dayKey: (ms: number) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const a of account ? [account] : limitAccounts()) {
    // Stale readings dropped: an idle session's figure from a window that reset before midnight is not today's peak.
    for (const p of freshPoints(pointsOf(readSnapshots(a, sinceMs), "five"), FIVE_H)) {
      const k = dayKey(p.t);
      out[k] = Math.max(out[k] ?? 0, p.w.pct);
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

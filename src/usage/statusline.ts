import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountOfDir, sameDir } from "../accounts.js";
import { handoffPolicyFor } from "../policy.js";
import { selfName } from "../identity.js";
import { USAGE_DIR, selfPath } from "../paths.js";
import { liveSessions } from "../registry.js";
import { readSaved, type Saved } from "../saved.js";
import { snapshot } from "../status.js";
import { fmtLeft, fmtPct, fmtTok, fmtUsd, painter } from "./format.js";
import { limitStatus, recordLimits, recordOwner, writeLive, type Live, type Snapshot } from "./limits.js";

/** What Claude Code sends the status line command on stdin (only the fields used here). */
export interface StatusInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  model?: { id?: string; display_name?: string };
  cost?: { total_cost_usd?: number };
  context_window?: {
    total_input_tokens?: number;
    context_window_size?: number;
    used_percentage?: number;
    current_usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } | null;
  };
  rate_limits?: {
    five_hour?: { used_percentage?: number; resets_at?: number };
    seven_day?: { used_percentage?: number; resets_at?: number };
  };
}


const SUMMARY = () => path.join(USAGE_DIR, "summary.json");
const REFRESH_LOCK = () => path.join(USAGE_DIR, "refresh.lock");

export interface Summary { t: number; day: string; todayCost: number }

export function readSummary(): Summary | null {
  try {
    return JSON.parse(fs.readFileSync(SUMMARY(), "utf8")) as Summary;
  } catch {
    return null;
  }
}

export function writeSummary(s: Summary): void {
  fs.mkdirSync(USAGE_DIR, { recursive: true });
  const tmp = `${SUMMARY()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s));
  fs.renameSync(tmp, SUMMARY());
}

/** Starts a background scan (at most one at a time) so "today" stays current without slowing the status line. */
function refreshInBackground(now: number): void {
  try {
    const st = fs.statSync(REFRESH_LOCK());
    if (now - st.mtimeMs < 120_000) return;
  } catch {
    // no scan running
  }
  try {
    fs.mkdirSync(USAGE_DIR, { recursive: true });
    fs.writeFileSync(REFRESH_LOCK(), String(process.pid));
    const child = spawn(process.execPath, [selfPath(), "stats", "--refresh"], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  } catch {
    // best effort
  }
}

export function handoffThreshold(group: string | null): number {
  const h = handoffPolicyFor(group);
  return h.mode === "off" ? Infinity : h.at;
}

/**
 * The account whose usage limits this status line shows: the login of the Claude Code that runs it, told by its own
 * `CLAUDE_CONFIG_DIR` (none, or `~/.claude`: the default login; an account's directory: that account). The saved
 * session record is not enough on its own: a process that inherited CLAMUX_NAME/CLAMUX_ID from another session, or a
 * session whose record is gone, would file its readings under the wrong account. Undefined when it cannot be told for
 * sure (a directory that is no account's, with no record saying the session runs on the default login): then the
 * reading is not kept.
 */
export function readingAccount(saved: Pick<Saved, "account"> | null, env = process.env.CLAUDE_CONFIG_DIR): string | undefined {
  if (!env) return "default";
  const account = accountOfDir(env);
  if (account) return account;
  if (sameDir(env, path.join(os.homedir(), ".claude"))) return "default";
  // The user's own CLAUDE_CONFIG_DIR for the default login, as long as the session is known to run on it.
  return saved && !saved.account ? "default" : undefined;
}

/** Records what the status line input says about the session and its account. */
export function recordInput(name: string, inp: StatusInput, now: number): Live {
  const saved = readSaved(name);
  const reading = readingAccount(saved);
  const account = reading ?? (saved?.account || "default");
  // A Claude Code on another login than the session's (it inherited the session's variables): its readings are kept
  // under its own account, but it is not the session, so the session's live file and conversations are left alone.
  const foreign = reading !== undefined && saved !== null && reading !== (saved.account || "default");
  const group = saved?.group ?? null;
  const rl = inp.rate_limits;
  const win = (w?: { used_percentage?: number; resets_at?: number }) =>
    w && typeof w.used_percentage === "number" && typeof w.resets_at === "number"
      ? { pct: w.used_percentage, resetsAt: w.resets_at * 1000 }
      : undefined;
  const snap: Snapshot = { t: now, five: win(rl?.five_hour), seven: win(rl?.seven_day) };
  try {
    if (reading !== undefined) recordLimits(reading, snap);
  } catch {
    // never break the status line
  }
  const cw = inp.context_window ?? {};
  const cu = cw.current_usage;
  const ctx = cu ? (cu.input_tokens ?? 0) + (cu.cache_creation_input_tokens ?? 0) + (cu.cache_read_input_tokens ?? 0) : cw.total_input_tokens ?? 0;
  const ctxSize = cw.context_window_size ?? 200_000;
  const live: Live = {
    t: now, name, account, group,
    model: (inp.model?.id ?? inp.model?.display_name ?? "").replace(/^claude-/, ""),
    ctx, ctxSize, ctxPct: cw.used_percentage ?? (ctxSize ? (ctx / ctxSize) * 100 : 0),
    cost: inp.cost?.total_cost_usd ?? 0,
    sessionId: inp.session_id ?? null, transcriptPath: inp.transcript_path ?? null,
  };
  if (foreign) return live;
  try {
    writeLive(live);
    if (live.sessionId) recordOwner(live.sessionId, { name, group, account });
  } catch {
    // never break the status line
  }
  return live;
}

/** The two lines shown under the prompt of a clamux session. */
export function renderStatusLine(live: Live, color: boolean, now: number): string {
  const paint = painter(color);
  const sep = paint.dim(" · ");
  const bar = paint.dim("  │  ");
  const pct = Math.max(0, Math.min(100, live.ctxPct));
  const filled = Math.round(pct / 10);
  const threshold = handoffThreshold(live.group);
  const hot = live.ctx >= threshold || pct >= 80;
  const ctxBar = (hot ? paint.amber : paint.green)("█".repeat(filled)) + paint.dim("░".repeat(10 - filled));
  const l1: string[] = [
    `${paint.cyan("clamux")} ${paint.bold(live.name)}${sep}${live.model}${sep}ctx ${ctxBar} ${(hot ? paint.amber : (s: string) => s)(fmtPct(pct))}${sep}${fmtUsd(live.cost)}`,
  ];
  const lim = limitStatus(live.account, now);
  if (lim) {
    const parts: string[] = [];
    const w5 = lim.five;
    if (w5 && !w5.expired) {
      const warn = w5.projected >= 90;
      parts.push(`5h ${(warn ? paint.amber : (s: string) => s)(`${fmtPct(w5.pct)} ↻${fmtLeft(w5.resetsAt, now)}`)}`);
    }
    const w7 = lim.seven;
    if (w7 && !w7.expired) parts.push(`week ${(w7.projected >= 90 ? paint.amber : (s: string) => s)(fmtPct(w7.pct))}`);
    if (parts.length) l1.push(parts.join(sep));
  }
  const sum = readSummary();
  const today = new Date(now);
  const dayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  if (sum && sum.day === dayKey) l1.push(`today ${fmtUsd(sum.todayCost)}`);
  if (!sum || now - sum.t > 120_000 || sum.day !== dayKey) refreshInBackground(now);

  // Only this session's group (ungrouped sessions see the other ungrouped ones).
  const rows = snapshot(liveSessions()).filter((r) => r.live && r.group === live.group);
  const col: Record<string, (s: string) => string> = { working: paint.yellow, waiting: paint.red, idle: paint.green, "stale?": paint.magenta };
  const fleet = rows.map((r) => {
    const c = r.unread ? paint.green : col[r.state] ?? paint.dim;
    const label = r.state === "waiting" ? `${r.name} waiting` : r.name;
    return c(`● ${r.name === live.name ? paint.bold(label) : label}`);
  });
  const l2: string[] = [];
  if (fleet.length > 1) l2.push(paint.dim("sessions ") + fleet.join("  "));
  if (live.ctx >= threshold) l2.push(paint.amber(`⇢ ${fmtTok(live.ctx)} in context: /clamux:handoff to continue lighter`));
  return [l1.join(bar), l2.join("    ")].filter(Boolean).join("\n");
}

/** The status line command the user had before clamux sessions replaced it (shown first, so nothing is lost). */
function userStatusLine(): string | null {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as { statusLine?: { command?: unknown } };
    const cmd = s.statusLine?.command;
    return typeof cmd === "string" && cmd.trim() && !/clamux\S*\s+statusline|cli\.js"?\s+statusline/.test(cmd) ? cmd : null;
  } catch {
    return null;
  }
}

/** Entry point for `clamux statusline` (Claude Code runs it with the session state on stdin). */
export function runStatusLine(): void {
  const now = Date.now();
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    // no input
  }
  let inp: StatusInput = {};
  try {
    inp = JSON.parse(raw) as StatusInput;
  } catch {
    // keep going with nothing
  }
  const out: string[] = [];
  const user = userStatusLine();
  if (user) {
    const r = spawnSync(user, { input: raw, shell: true, encoding: "utf8", timeout: 1500, windowsHide: true });
    if (r.stdout?.trim()) out.push(r.stdout.replace(/\s+$/, ""));
  }
  const name = selfName();
  if (name) {
    try {
      const live = recordInput(name, inp, now);
      out.push(renderStatusLine(live, process.env.NO_COLOR === undefined, now));
    } catch {
      out.push(`clamux ${name}`);
    }
  }
  process.stdout.write(out.join("\n") + "\n");
}

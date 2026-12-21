import fs from "node:fs";
import path from "node:path";
import type { Clamux, Session } from "../client.js";
import { readAccounts, stateFile } from "../accounts.js";
import { writeAtomic } from "../atomic.js";
import { readStatus } from "../status.js";
import { lastAnswer, turnLooksOver } from "../transcript.js";
import type { AgentStage, Permissions, Pipeline } from "./defs.js";

export class StageError extends Error {
  constructor(public kind: "start" | "timeout" | "died" | "denials" | "reply" | "aborted", message: string) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The Claude Code config file that records trusted folders, for an account (or the default login). */
function claudeJson(account: string | undefined): string {
  const dir = account ? readAccounts()[account]?.dir : undefined;
  return dir ? path.join(dir, ".claude.json") : stateFile(null);
}

/**
 * Marks a folder as trusted in Claude Code's config, so a session started there doesn't stop on the
 * "do you trust this folder?" prompt. Only for folders the pipeline created itself (its worktrees) or the
 * project you queued the task in. Other keys of the file are kept; the write is atomic.
 */
export function ensureTrusted(dir: string, account: string | undefined): void {
  const file = claudeJson(account);
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return; // unreadable: leave it alone, the prompt fallback answers
  }
  const projects = (data.projects && typeof data.projects === "object" ? data.projects : {}) as Record<string, Record<string, unknown>>;
  let real = dir;
  try { real = fs.realpathSync(dir); } catch { /* not there yet */ }
  let changed = false;
  for (const p of new Set([dir, real])) {
    if (projects[p]?.hasTrustDialogAccepted === true) continue;
    projects[p] = { ...(projects[p] ?? {}), hasTrustDialogAccepted: true };
    changed = true;
  }
  if (!changed) return;
  data.projects = projects;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(data, null, 2), { tmp: `${file}.clamux-${process.pid}.tmp` });
}

const TRUST_RE = /Is this a project you created or one you trust|Do you trust the files in this folder|trust this folder/i;

/** The Claude Code arguments for a stage: model, permission mode, allowed and denied tools. */
export function agentArgs(p: Pipeline, s: AgentStage): string[] {
  const perms: Permissions = {
    mode: s.permissions.mode ?? p.permissions.mode,
    allow: [...(p.permissions.allow ?? []), ...(s.permissions.allow ?? [])],
    deny: [...(p.permissions.deny ?? []), ...(s.permissions.deny ?? [])],
  };
  if (s.readOnly) {
    perms.deny!.push("Edit", "Write", "NotebookEdit");
    if (perms.mode === "acceptEdits" || perms.mode === "bypassPermissions") perms.mode = "default";
  }
  const args: string[] = [];
  const model = s.model ?? p.model;
  if (model) args.push("--model", model);
  if (perms.mode) args.push("--permission-mode", perms.mode);
  if (perms.allow!.length) args.push("--allowedTools", ...perms.allow!);
  if (perms.deny!.length) args.push("--disallowedTools", ...perms.deny!);
  return args;
}

/**
 * Waits until a session can take a prompt. Folders the pipeline uses are pre-trusted; if Claude Code asks
 * anyway, the pipeline created or was given this folder, so it answers yes.
 */
export async function waitReady(cx: Clamux, name: string, timeoutMs = 120_000): Promise<Session> {
  const deadline = Date.now() + timeoutMs;
  let tries = 0;
  while (Date.now() < deadline) {
    const s = cx.get(name);
    if (!s || !s.live || s.state === "dead" || s.state === "ended") throw new StageError("start", `session ${name} exited while starting`);
    if (s.state === "idle") return s;
    if (s.state === "starting" || s.state === "waiting") {
      const screen = await cx.screen(name).catch(() => "");
      if (TRUST_RE.test(screen) && tries < 6) {
        tries++;
        await cx.press(name, /❯\s*(\d\.\s*)?Yes/.test(screen) ? "Enter" : "Up");
      }
    }
    await sleep(500);
  }
  throw new StageError("start", `session ${name} did not become ready in ${Math.round(timeoutMs / 60000)} min`);
}

export interface TurnOptions {
  timeoutMs: number;
  maxDenials: number;
  /** Called with the screen of each permission prompt the runner denies. */
  onDenial?: (screen: string, count: number) => void;
  /**
   * How the stage's agent asks you something: its outcome key and the outcome. With it, a question menu on screen
   * (AskUserQuestion) is closed and the agent is told to put its questions in its reply instead; not a denial.
   */
  question?: { key: string; outcome: string };
  /** Called with the screen of each question menu closed that way. */
  onQuestionMenu?: (screen: string) => void;
  /** Called once each time the turn ends with background work still running (the runner keeps waiting). */
  onBackground?: (what: string) => void;
  /** Called just before the prompt goes out, with the time it is sent (seconds). */
  beforeSend?: (sentAt: number) => void;
  /** Called with a problem that does not stop the turn (it goes to the task's log). */
  onWarn?: (text: string) => void;
  signal?: AbortSignal;
  /** The key the final JSON must have (the stage's outcome): lets a turn end whose session never reported idle. */
  outcome?: string;
  /** Called with what the runner should log about the turn (it is never left waiting in silence). */
  onLog?: (text: string) => void;
}

/**
 * How long a session must stay silent (no status event, transcript unchanged) before its reply is taken without an
 * idle report. CLAMUX_TEST_PIPELINE_QUIET_MS (tests) can only shorten it.
 */
function quietMs(): number {
  const t = Number(process.env.CLAMUX_TEST_PIPELINE_QUIET_MS);
  return Number.isFinite(t) && t > 0 ? Math.min(t, 60_000) : 60_000;
}
const SILENT_NOTE_MS = 10 * 60_000;

/** What changes while a session works: its status file's last event and its transcript's size and time. */
function activity(cx: Clamux, name: string): string {
  const path = cx.get(name)?.transcriptPath;
  let t = "";
  try { if (path) { const st = fs.statSync(path); t = `${st.size}:${st.mtimeMs}`; } } catch { /* not there yet */ }
  const st = readStatus(name);
  return `${st?.state ?? ""}:${st?.updated ?? ""}:${t}`;
}

/**
 * Claude Code's line while the agent's turn is over but background agents it started still run
 * ("✻ Waiting for 1 background agent to finish"), and the footer pill of a running background agent
 * ("◯ general-purpose  Writing the audit report").
 */
const BG_WAIT_RE = /^\s*\S?\s*Waiting for (\d+) background (agents?|tasks?|shells?)\b/im;
const BG_PILL_RE = /^\s*◯\s+[\w:.-]+\s{2,}\S/;

/** What background work the session still has running, or null: its status (from the hook) or its screen. */
export function backgroundWork(bgCount: number, screen: string): string | null {
  const m = BG_WAIT_RE.exec(screen);
  if (m) return `${m[1]} background ${m[2]}`;
  const pills = lastLines(screen, 8).split("\n").filter((l) => BG_PILL_RE.test(l)).length;
  if (pills) return `${pills} background agent${pills > 1 ? "s" : ""}`;
  if (bgCount) return `${bgCount} background task${bgCount > 1 ? "s" : ""}`;
  return null;
}

/**
 * Once background work has gone from the screen, how long an idle session is given to start the turn Claude Code
 * begins when the work reports back. Past that the idle is taken as the end of the turn.
 */
const BG_RESUME_GRACE_MS = 30_000;

const DENIED =
  "[clamux pipeline] That action was denied: this pipeline stage doesn't allow it. Continue the task without it. " +
  'If the task can\'t be finished without it, end your reply with the JSON block and "status": "blocked", saying why.';

const askInReply = (q: { key: string; outcome: string }) =>
  "[clamux pipeline] Nobody can answer menus in this pipeline stage, so that question was closed (it was not declined). " +
  `Stop here and end your reply with the JSON block: "${q.key}": "${q.outcome}", and your questions in "summary", ` +
  "numbered, one line each, with the options and your recommendation. The person's answers come back to you in this session.";

/** A question menu (AskUserQuestion) rather than a permission prompt: the hook names the tool, else the screen. */
export function isQuestionMenu(screen: string, tool: string | null | undefined): boolean {
  if (tool === "AskUserQuestion") return true;
  return !/Do you want to/i.test(screen) && /Enter to select/i.test(screen) && /Esc to cancel/i.test(screen);
}

/** At most this many question menus per turn are turned into a reply; after that they count as denials. */
const MAX_MENUS = 3;

/**
 * Clears the session's unread flag. That flag is only telemetry for the dashboard: a failure to write the status
 * (on Windows the rename can still fail while the hook writes the same file) is reported, never fatal to the stage.
 */
export function markReadQuietly(cx: Pick<Clamux, "markRead">, name: string, onWarn?: (text: string) => void): void {
  try {
    cx.markRead(name);
  } catch (e) {
    onWarn?.(`could not update the status of ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Sends a prompt and waits until the agent finishes the turn. Permission prompts are denied (Escape) and the
 * agent is told why, up to `maxDenials` times; then the stage stops and the task waits for you.
 */
export async function turn(cx: Clamux, name: string, prompt: string, opts: TurnOptions): Promise<{ answer: string | null; denials: number }> {
  markReadQuietly(cx, name, opts.onWarn);
  const sentAt = Date.now() / 1000;
  opts.beforeSend?.(sentAt);
  await cx.send(name, prompt, { force: true });
  return awaitTurn(cx, name, sentAt, opts);
}

/**
 * Whether a turn sent at `sentAt` can still be waited for: the session lives, and it is busy or went idle after the
 * prompt (its reply not read yet). Idle since before the prompt means the prompt never arrived.
 */
export function turnPending(cx: Clamux, name: string, sentAt: number): boolean {
  const s = cx.get(name);
  if (!s || !s.live || s.state === "dead" || s.state === "ended" || s.state === "starting") return false;
  return s.state !== "idle" || (readStatus(name)?.since ?? 0) >= sentAt;
}

/** Waits for the turn sent at `sentAt` to end, denying permission prompts as `turn` does, and reads the reply. */
export async function awaitTurn(cx: Clamux, name: string, sentAt: number, opts: TurnOptions): Promise<{ answer: string | null; denials: number }> {
  const deadline = Date.now() + opts.timeoutMs;
  let denials = 0;
  let menus = 0;
  let started = false;
  // Background work the agent left running when its turn ended: what it was, and when it left the screen.
  let background: string | null = null;
  let backgroundGoneAt = 0;
  let seen = activity(cx, name), quietSince = Date.now(), noted = false;
  for (;;) {
    if (opts.signal?.aborted) throw new StageError("aborted", "stopped");
    if (Date.now() > deadline) {
      throw new StageError("timeout", `the turn took longer than ${fmtMin(opts.timeoutMs)}` +
        (background ? ` (still waiting for ${background} the agent started; raise the stage's timeout if that work is expected to take longer)` : ""));
    }
    await sleep(700);
    const s = cx.get(name);
    if (!s || !s.live || s.state === "dead" || s.state === "ended") throw new StageError("died", `session ${name} stopped (${s?.state ?? "gone"})`);
    const now = activity(cx, name);
    if (now !== seen) { seen = now; quietSince = Date.now(); noted = false; }
    // The turn is over in the transcript (a final reply with the JSON, no tool call pending) but the session never
    // reported idle (a lost Stop event, a background task left over): after a quiet minute, take the reply.
    if ((s.state === "working" || s.state === "stale?") && Date.now() - quietSince >= quietMs() && s.transcriptPath &&
        opts.outcome && turnLooksOver(s.transcriptPath, sentAt * 1000 - 1000)) {
      const a = lastAnswer(s.transcriptPath, sentAt * 1000 - 1000);
      if (a && extractJson(a, opts.outcome)) {
        opts.onLog?.(`the session still says ${s.state}, but its reply is complete; taking it`);
        markReadQuietly(cx, name, opts.onWarn);
        return { answer: a, denials };
      }
    }
    if (!noted && Date.now() - quietSince >= SILENT_NOTE_MS) {
      noted = true;
      opts.onLog?.(`no activity from the session for ${Math.round((Date.now() - quietSince) / 60000)} min (state ${s.state}); still waiting`);
    }
    if (s.state === "working") {
      started = true;
      // The agent took up its work again (Claude Code starts a turn when background work reports back).
      background = null;
      backgroundGoneAt = 0;
    }
    if (s.state === "idle" && (started || background || (readStatus(name)?.since ?? 0) >= sentAt)) {
      // An idle session with background agents still running has not finished: Claude Code brings the agent back
      // when they report, and asking it for the JSON now would make it stop half way. Wait for that next turn.
      const screen = await cx.screen(name).catch(() => "");
      const pending = backgroundWork(readStatus(name)?.bg?.length ?? 0, screen);
      if (pending) {
        if (!background) opts.onBackground?.(pending);
        background = pending;
        backgroundGoneAt = 0;
        started = false;
        sentAt = Date.now() / 1000;
        continue;
      }
      if (background) {
        // The work is gone from the screen: give the agent a moment to start the turn that follows it.
        backgroundGoneAt ||= Date.now();
        if (Date.now() - backgroundGoneAt < BG_RESUME_GRACE_MS && (readStatus(name)?.since ?? 0) < sentAt) continue;
        background = null;
      }
      markReadQuietly(cx, name, opts.onWarn);
      // The reply's last lines can land in the transcript a moment after the session reports idle.
      for (let i = 0; i < 20; i++) {
        const a = cx.lastAnswer(name);
        if (a && extractJson(a, opts.outcome)) return { answer: a, denials };
        await sleep(250);
      }
      return { answer: cx.lastAnswer(name), denials };
    }
    if (s.state === "waiting") {
      const screen = await cx.screen(name).catch(() => "");
      const menu = !!opts.question && menus < MAX_MENUS && isQuestionMenu(screen, readStatus(name)?.tool);
      if (menu) {
        menus++;
        opts.onQuestionMenu?.(screen);
      } else {
        denials++;
        opts.onDenial?.(screen, denials);
        if (denials > opts.maxDenials) throw new StageError("denials", `the agent asked for permission ${denials} times; the last prompt:\n${lastLines(screen, 12)}`);
      }
      await cx.press(name, "Escape");
      await sleep(1500);
      markReadQuietly(cx, name, opts.onWarn);
      sentAt = Date.now() / 1000;
      await cx.send(name, menu ? askInReply(opts.question!) : DENIED, { force: true });
      started = false;
    }
  }
}

const fmtMin = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

export const lastLines = (text: string, n: number) => text.trimEnd().split("\n").slice(-n).join("\n");

type Obj = Record<string, unknown>;
const asObject = (s: string): Obj | null => {
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
  } catch {
    return null;
  }
};

/** The `{...}` objects written in `text` outside any fence, with where each ends: braces inside strings don't count. */
function bareObjects(text: string): Array<{ end: number; value: Obj }> {
  const out: Array<{ end: number; value: Obj }> = [];
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        const value = asObject(text.slice(start, i + 1));
        if (value) { out.push({ end: i + 1, value }); start = i; } // an object found: don't look inside it again
        break;
      }
    }
  }
  return out;
}

/**
 * The reply's final JSON object: a ```json block or, for an agent that left the fence out, a bare {...}; the one
 * that ends last wins. With `key`, only an object holding that key counts, so an example earlier in the reply (or
 * an object quoted in a summary) is never taken for the result.
 */
export function extractJson(text: string, key?: string): Obj | null {
  const found: Array<{ end: number; value: Obj }> = [];
  const fence = /```[^\S\n]*(?:json)?[^\S\n]*\n?([\s\S]*?)```/g;
  let outside = "", last = 0;
  for (const m of text.matchAll(fence)) {
    const value = asObject(m[1]!.trim());
    if (value) found.push({ end: m.index! + m[0].length, value });
    // Keep the positions: blank out the fenced text, so the bare scan sees neither it nor its braces.
    outside += text.slice(last, m.index!) + " ".repeat(m[0].length);
    last = m.index! + m[0].length;
  }
  outside += text.slice(last);
  found.push(...bareObjects(outside));
  found.sort((a, b) => a.end - b.end);
  for (let i = found.length - 1; i >= 0; i--) {
    const v = found[i]!.value;
    if (key === undefined || v[key] !== undefined) return v;
  }
  return null;
}

/** What the runner adds to every agent prompt: the marker and how to reply. */
export function replyFooter(stage: AgentStage, taskId: string): string {
  return [
    "",
    `[clamux pipeline task=${taskId} stage=${stage.id}]`,
    `When you are finished, end your final reply with a fenced \`\`\`json block holding one JSON object as described above; ` +
      `it must have the key "${stage.outcome}" and a short "summary". The pipeline reads only that block.`,
  ].join("\n");
}

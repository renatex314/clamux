import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HANDOFF_DIR } from "./paths.js";
import { liveSessions } from "./registry.js";
import { readSaved, updateSaved } from "./saved.js";
import { lastAnswer } from "./transcript.js";
import { createSession, forgetSession, killSession, renameSession, fail, sendPrompt, type Result } from "./sessions.js";
import { activeJobs, describe, describeJobs, readStatus } from "./status.js";
import { readLive, removeLive, writeLive } from "./usage/limits.js";

/**
 * Handoff: a long conversation continues in a fresh one. Every request re-reads the whole context, so after a
 * handoff the next requests read a short document instead of everything that built up.
 *
 * 1. The session writes the handoff document itself (it knows the work best), to a file clamux names.
 * 2. clamux types /clear: Claude Code starts a new conversation in the same session (same name, same pty).
 * 3. The SessionStart hook (source "clear") finds the pending handoff and gives the new conversation the document
 *    as additional context. The old conversation stays on disk.
 */

export const HANDOFF_CONTEXT = 15_000;

const dirOf = (name: string) => path.join(HANDOFF_DIR, name);
const pendingFile = (name: string) => path.join(dirOf(name), "pending.json");
const historyFile = (name: string) => path.join(dirOf(name), "history.json");
export const docFile = (name: string, gen: number) => path.join(dirOf(name), `${gen}.md`);

const runningFile = (name: string) => path.join(dirOf(name), "running");
/** A handoff marked running for longer than this was abandoned (a closed dashboard, a killed process). */
const RUNNING_MAX_MS = 15 * 60_000;

/**
 * Whether a handoff of the session is under way (from the document request to the resume prompt). The turn that
 * writes the document ends with the old, large context: without this mark it would set off a second handoff.
 */
export function handoffRunning(name: string): boolean {
  try {
    return Date.now() - fs.statSync(runningFile(name)).mtimeMs < RUNNING_MAX_MS;
  } catch {
    return false;
  }
}

/** Ends the running mark: after a handoff, or when the person keeps the conversation after reading the document. */
export function endHandoff(name: string): void {
  fs.rmSync(runningFile(name), { force: true });
}

export interface Pending { doc: string; gen: number; from: string | null; at: number; model?: string }
export interface HandoffRecord { gen: number; doc: string; sessionId: string | null; transcriptPath: string | null; at: number; ctx: number }

export function generation(name: string): number {
  return readSaved(name)?.generation ?? 1;
}

export function readHistory(name: string): HandoffRecord[] {
  try {
    return JSON.parse(fs.readFileSync(historyFile(name), "utf8")) as HandoffRecord[];
  } catch {
    return [];
  }
}

function atomicWrite(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** What the new conversation is told, around the document. */
export function handoffContext(name: string, gen: number, doc: string, jobs = ""): string {
  return [
    `[clamux handoff] This conversation continues clamux session '${name}' (generation ${gen}).`,
    "The previous conversation was cleared to keep requests light; it wrote this handoff document for you.",
    "Treat it as what you already know. Re-read files only when you need their exact current content.",
    "",
    doc.trim(),
    ...(jobs
      ? ["", "# Scheduled jobs still running in this session (they fire into this conversation; CronList / CronDelete manage them)", jobs]
      : []),
  ].join("\n");
}

/**
 * The first prompt of the new conversation. Without it the screen only shows a cleared session (the document is
 * context the user does not see), which looks like the handoff did nothing; this makes the new conversation say
 * where it picks up.
 */
export const RESUME_PROMPT = [
  "[clamux handoff] You continue from the handoff document in your context.",
  "In at most 5 short lines, in the language the user writes in, tell the user where the work stands and what the next step is.",
  "Do not start on it, and do not read files for this: wait for the user.",
].join(" ");

export function handoffPrompt(file: string): string {
  return [
    "[clamux handoff] This conversation will continue in a fresh one that starts from a document you write now.",
    `Write it to ${file} (create the file, replace it if it exists), then reply only "ok". Do nothing else.`,
    "Sections, short and concrete: ## Goal; ## Decisions (with the reason for each); ## Files (paths touched and",
    "their role); ## State (what works, test results, anything not committed); ## Next (next steps, in order);",
    "## Notes (commands, gotchas, the user's preferences, anything the next conversation must know; and any job",
    "scheduled with CronCreate or /loop: its id, schedule and what it is for, since it keeps firing in the new conversation).",
    "At most 1500 words. Paths absolute. No code beyond what the next steps need.",
  ].join(" ");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits for the turn that started after `t0` (seconds) to end. */
async function waitTurn(name: string, t0: number, timeoutMs: number): Promise<Result> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = readStatus(name);
    if (!liveSessions().has(name)) return fail("NOT_FOUND", `'${name}' stopped`);
    if (st?.state === "waiting") return fail("BUSY", `'${name}' is waiting for input (a permission prompt?): answer it, then retry`);
    if (st?.state === "idle" && (st.since ?? 0) >= t0) return { ok: true };
    await sleep(300);
  }
  return fail("TIMEOUT", `'${name}' did not finish writing the handoff document in time`);
}

export type PrepareResult = { ok: true; doc: string; file: string; gen: number; ctx: number } | Extract<Result, { ok: false }>;

/** Step 1: has the session write its handoff document. Leaves the conversation as it was. */
export async function prepareHandoff(name: string, timeoutMs = 10 * 60_000): Promise<PrepareResult> {
  const no = (code: Parameters<typeof fail>[0], msg: string) => fail(code, msg) as Extract<Result, { ok: false }>;
  if (!liveSessions().has(name)) return no("NOT_FOUND", `no live session '${name}'`);
  const row = describe(name, liveSessions());
  if (row.state !== "idle") return no("BUSY", `'${name}' is ${row.state}; a handoff happens between turns`);
  if (handoffRunning(name)) return no("BUSY", `a handoff of '${name}' is already under way`);
  const gen = generation(name);
  const file = docFile(name, gen);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(runningFile(name), String(process.pid));
  const failed = (r: Extract<Result, { ok: false }>) => (endHandoff(name), r);
  fs.rmSync(file, { force: true });
  const t0 = Date.now() / 1000;
  // Let clamux write the file outside the workspace. These agents need no extra filesystem permissions.
  const prompt = row.agent === "claude" ? handoffPrompt(file) : [
    "[clamux handoff] Write a handoff document for a fresh conversation as your final reply. Do not use tools.",
    "Include the goal, decisions and reasons, files and paths, current state and tests, next steps and user preferences.",
    "Use at most 1500 words. Return only the document.",
  ].join(" ");
  const sent = await sendPrompt(name, prompt);
  if (!sent.ok) return failed(sent as Extract<Result, { ok: false }>);
  const done = await waitTurn(name, t0, timeoutMs);
  if (!done.ok) return failed(done as Extract<Result, { ok: false }>);
  let doc = "";
  try {
    if (row.agent === "claude") doc = fs.readFileSync(file, "utf8");
    else {
      const st = readStatus(name);
      for (let attempt = 0; attempt < 20; attempt++) {
        doc = st?.codexReply ?? (st?.transcript_path ? lastAnswer(st.transcript_path, t0 * 1000) : null) ?? "";
        if (doc) break;
        await sleep(100);
      }
      if (doc.trim().length >= 40) atomicWrite(file, doc);
    }
  } catch {
    // checked below
  }
  if (doc.trim().length < 40) return failed(no("HOST_FAILED", `'${name}' did not write the handoff document (${file})`));
  return { ok: true, doc, file, gen, ctx: readLive(name)?.ctx ?? 0 };
}

/** Step 2: clears the conversation; the SessionStart hook hands the document to the new one. */
export async function finishHandoff(name: string, opts: { model?: string; timeoutMs?: number; resume?: boolean } = {}): Promise<{ ok: true; gen: number } | Extract<Result, { ok: false }>> {
  try {
    return await clearAndResume(name, opts);
  } finally {
    endHandoff(name);
  }
}

async function clearAndResume(name: string, opts: { model?: string; timeoutMs?: number; resume?: boolean }): Promise<{ ok: true; gen: number } | Extract<Result, { ok: false }>> {
  const no = (code: Parameters<typeof fail>[0], msg: string) => fail(code, msg) as Extract<Result, { ok: false }>;
  const gen = generation(name);
  const file = docFile(name, gen);
  if (!fs.existsSync(file)) return no("NOT_FOUND", `no handoff document for '${name}' (prepare it first)`);
  const saved = readSaved(name);
  if (saved?.agent === "codex" || saved?.agent === "agy") {
    return replaceConversation(name, file, gen, opts.model, opts.timeoutMs ?? 30_000);
  }
  const pending: Pending = { doc: file, gen: gen + 1, from: saved?.sessionId ?? null, at: Date.now(), ...(opts.model ? { model: opts.model } : {}) };
  atomicWrite(pendingFile(name), JSON.stringify(pending));
  const cleared = await sendPrompt(name, "/clear");
  if (!cleared.ok) {
    fs.rmSync(pendingFile(name), { force: true });
    return cleared as Extract<Result, { ok: false }>;
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  while (fs.existsSync(pendingFile(name)) && Date.now() < deadline) await sleep(200);
  if (fs.existsSync(pendingFile(name))) {
    fs.rmSync(pendingFile(name), { force: true });
    return no("TIMEOUT", `the conversation did not restart after /clear; the document is at ${file}`);
  }
  if (opts.model) {
    await sleep(500);
    const m = await sendPrompt(name, `/model ${opts.model}`);
    if (!m.ok) return m as Extract<Result, { ok: false }>;
  }
  if (opts.resume !== false) {
    await sleep(500);
    const r = await sendPrompt(name, RESUME_PROMPT);
    if (!r.ok) return r as Extract<Result, { ok: false }>;
  }
  return { ok: true, gen: gen + 1 };
}

/**
 * Called by the SessionStart hook. When a handoff is pending for this session, records it and returns the context
 * for the new conversation; otherwise null. Never throws.
 */
export function consumePending(name: string, newSessionId: string | null): { context: string; doc: string; gen: number } | null {
  try {
    const raw = fs.readFileSync(pendingFile(name), "utf8");
    const p = JSON.parse(raw) as Pending;
    fs.rmSync(pendingFile(name), { force: true });
    if (Date.now() - p.at > 10 * 60_000) return null; // left over from a failed handoff
    const doc = fs.readFileSync(p.doc, "utf8");
    const saved = readSaved(name);
    const hist = readHistory(name);
    hist.push({ gen: p.gen - 1, doc: p.doc, sessionId: p.from, transcriptPath: saved?.transcriptPath ?? null, at: p.at, ctx: readLive(name)?.ctx ?? 0 });
    atomicWrite(historyFile(name), JSON.stringify(hist, null, 2));
    updateSaved(name, { generation: p.gen, ...(newSessionId ? { sessionId: newSessionId } : {}) });
    const jobs = activeJobs(readStatus(name)?.jobs);
    return { context: handoffContext(name, p.gen, doc, describeJobs(jobs)), doc: p.doc, gen: p.gen };
  } catch {
    return null;
  }
}

/**
 * What a handoff saves over the next `horizon` requests: continuing re-reads the context as it grows by `growth`
 * per request; after a handoff the same growth starts from HANDOFF_CONTEXT. The handoff itself costs one more
 * read of the context to write the document.
 */
export function estimateHandoff(ctx: number, growth: number, horizon = 30): { keep: number; after: number; cost: number; saving: number } {
  const g = Math.max(0, growth);
  let keep = 0, after = 0;
  for (let i = 1; i <= horizon; i++) {
    keep += ctx + g * i;
    after += HANDOFF_CONTEXT + g * i;
  }
  const cost = ctx + HANDOFF_CONTEXT;
  return { keep, after, cost, saving: keep > 0 ? Math.max(0, 1 - (after + cost) / keep) : 0 };
}

/** Start a replacement alongside the original. A failed startup leaves the original session running. */
async function replaceConversation(name: string, file: string, gen: number, model: string | undefined, timeout: number) {
  const original = readSaved(name)!;
  const initial = readStatus(name);
  const id = randomUUID().slice(0, 12);
  const next = `handoff-${id}`;
  const previous = `previous-${id}`;
  const no = (error: string) => ({ ok: false as const, code: "HOST_FAILED" as const, error });
  const unchanged = () => initial?.state === "idle" && readStatus(name)?.since === initial.since && liveSessions().has(name);
  if (!unchanged()) return no("the source session is no longer idle");
  const args: string[] = [];
  for (let i = 0; i < original.claudeArgs.length; i++) {
    const arg = original.claudeArgs[i]!;
    if (model && (arg === "--model" || (original.agent === "codex" && arg === "-m"))) { i++; continue; }
    if (model && arg.startsWith("--model=")) continue;
    if (original.agent === "codex" && i === 0 && (arg === "resume" || arg === "fork")) {
      return no("use clamux -s to import conversations before handing them off");
    }
    if (original.agent === "agy" && ["--conversation", "--resume", "-r"].includes(arg)) { i++; continue; }
    if (original.agent === "agy" && ["--continue", "-c"].includes(arg)) continue;
    args.push(arg);
  }
  if (model) args.push("--model", model);
  const doc = fs.readFileSync(file, "utf8");
  const oldLive = readLive(name);
  const created = await createSession(next, original.cwd, {
    agent: original.agent, group: original.group ?? undefined, account: original.account ?? "",
    notify: original.notify, claudeArgs: args,
  });
  if (!created.ok) return created;
  try {
    const deadline = Date.now() + timeout;
    while (readStatus(next)?.state === "starting" && liveSessions().has(next) && Date.now() < deadline) await sleep(100);
    if (readStatus(next)?.state !== "idle") return no(`replacement did not become ready; kept '${name}'`);
    if (!unchanged() || (original.sessionId && readSaved(next)?.sessionId === original.sessionId)) {
      return no("source changed or the replacement resumed the source conversation");
    }
    const t0 = Date.now() / 1000;
    const sent = await sendPrompt(next, handoffContext(name, gen + 1, doc) + "\n\n" + RESUME_PROMPT);
    if (!sent.ok) return sent;
    // agy creates the conversation on the first prompt. Wait for the new id before retiring the old host.
    const ready = await waitTurn(next, t0, timeout);
    if (!ready.ok) return no(`replacement did not finish the handoff; kept '${name}'`);
    const newId = readSaved(next)?.sessionId;
    if (!newId || newId === original.sessionId || !liveSessions().has(next) || !unchanged()) {
      return no(`could not confirm a new conversation; kept '${name}'`);
    }
    const moved = await renameSession(name, previous);
    if (!moved.ok) return moved;
    const promoted = await renameSession(next, name);
    if (!promoted.ok) {
      await renameSession(previous, name);
      return promoted;
    }
    updateSaved(name, { generation: gen + 1 });
    const history = readHistory(name);
    history.push({ gen, doc: file, sessionId: original.sessionId, transcriptPath: original.transcriptPath, at: Date.now(), ctx: oldLive?.ctx ?? 0 });
    atomicWrite(historyFile(name), JSON.stringify(history, null, 2));
    const live = readLive(next);
    if (live) writeLive({ ...live, name });
    else if (readLive(name)?.sessionId === original.sessionId) removeLive(name);
    await killSession(previous);
    forgetSession(previous);
    return { ok: true as const, gen: gen + 1 };
  } finally {
    if (liveSessions().has(next)) await killSession(next);
    forgetSession(next);
    removeLive(next);
  }
}

import fs from "node:fs";
import path from "node:path";
import { readConfig } from "./config.js";
import { selfName } from "./identity.js";
import { HANDOFF_DIR, USAGE_DIR } from "./paths.js";
import { readSaved, updateSaved } from "./saved.js";
import { activeJobs, JOB_PROMPT_MAX, readStatus, writeStatus, type BackgroundTask, type HookState, type ScheduledJob, type Status } from "./status.js";

interface Payload {
  // Claude Code fields (snake_case)
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  message?: string;
  notification_type?: string;
  transcript_path?: string;
  agent_id?: string;
  last_assistant_message?: string;
  /** SessionStart: startup, resume, clear, compact. */
  source?: string;
  /** SessionEnd: clear, logout, prompt_input_exit, other... */
  reason?: string;
  /** Stop: set when this stop comes from a hook that already made Claude continue. */
  stop_hook_active?: boolean;
  // Antigravity CLI (agy) fields (camelCase)
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  toolCall?: { name?: string };
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Entry point the agent invokes on each event. Must never fail or block the session. */
export async function runHook(eventArg?: string): Promise<void> {
  const isCodex = eventArg === "codex";
  const isAgy = !isCodex && Boolean(eventArg);
  let output: unknown = null;
  try {
    const name = selfName();
    if (!name) {
      if (isAgy) process.stdout.write("{}\n");
      return;
    }
    const p = JSON.parse(fs.readFileSync(0, "utf8")) as Payload;
    const saved = isCodex ? readSaved(name) : null;
    if (isCodex && (saved?.agent !== "codex" || p.agent_id || p.source === "compact")) return;
    const event = p.hook_event_name ?? eventArg;
    const sessionId = p.session_id ?? p.conversationId ?? null;
    const cwd = p.cwd ?? p.workspacePaths?.[0] ?? null;
    const transcriptPath = p.transcript_path ?? p.transcriptPath ?? (saved && sessionId === saved.sessionId ? saved.transcriptPath : null);
    const toolName = p.tool_name ?? p.toolCall?.name ?? null;
    const cur = readStatus(name);
    let fields: { state: HookState } & Partial<Status>;

    switch (event) {
      // In agy, SessionStart fires when the first prompt creates the conversation (right before PreInvocation).
      case "SessionStart":
        fields = { state: isAgy ? "working" : "idle", tool: null, bg: [] };
        // Scheduled jobs belong to the process: a new one (startup) has none; /clear, /compact and a resume keep them.
        if (p.source === "startup") fields.jobs = [];
        break;
      case "UserPromptSubmit":
      case "PreInvocation": fields = { state: "working", tool: null, unread: false, edited: false }; break;
      case "PreToolUse": fields = { state: "working", tool: toolName, ...(toolName && EDIT_TOOLS.has(toolName) ? { edited: true } : {}) }; break;
      case "PostToolUse": {
        fields = { state: "working", tool: isAgy ? toolName : null };
        if (isAgy || isCodex) break;
        const started = backgroundTask(p, transcriptPath);
        if (started) fields.bg = [...(cur?.bg ?? []), started];
        else if (toolName === "TaskStop" && cur?.bg?.length) fields.bg = withoutStopped(cur.bg, p.tool_input ?? {});
        const jobs = scheduledJobs(toolName, p, cur?.jobs);
        if (jobs) fields.jobs = jobs;
        break;
      }
      case "PermissionRequest":
        fields = { state: "waiting", tool: toolName, message: p.message ?? toolName ?? "Permission requested" };
        break;
      case "Interrupt":
        fields = { state: "idle", tool: null, unread: false };
        break;
      case "Notification":
        // Claude also pings after sitting idle; that is not "needs attention".
        if (cur?.state === "idle" || p.notification_type === "idle_prompt") return;
        fields = { state: "waiting", tool: null, message: p.message ?? null };
        break;
      case "Stop": {
        // A turn that left background tasks running is not done: Claude Code starts a new turn when each one
        // reports back. Until then the session counts as working (for wait/ask, handoff and notifications).
        const bg = cur?.bg?.length ? stillRunning(cur.bg, transcriptPath) : [];
        fields = bg.length
          ? { state: "working", tool: `background (${bg.length})`, unread: true, bg }
          : { state: "idle", tool: null, unread: true, bg: [] };
        break;
      }
      case "SessionEnd":
        fields = { state: "ended", tool: null, bg: [] };
        // /clear ends the conversation, not the process: its scheduled jobs go on.
        if (p.reason !== "clear") fields.jobs = [];
        break;
      default:
        if (isAgy || p.conversationId) process.stdout.write("{}\n");
        return;
    }

    if (isCodex && (event === "UserPromptSubmit" || event === "SessionStart" || event === "Stop")) {
      fields.codexReply = event === "Stop" && typeof p.last_assistant_message === "string" &&
        (!transcriptPath || !fs.existsSync(transcriptPath)) ? p.last_assistant_message : null;
    }
    writeStatus(name, {
      session_id: sessionId, cwd, transcript_path: transcriptPath, ...fields,
    });
    // Keep the saved record pointing at the conversation the CLI currently holds (it changes on /clear).
    if (sessionId) updateSaved(name, { sessionId, transcriptPath });
    if ((isCodex || isAgy) && event === "Stop" && transcriptPath && sessionId) {
      const sv = saved ?? readSaved(name);
      if (sv?.agent === "codex" || sv?.agent === "agy") {
        const { recordAgentUsage } = await import("./usage/scan.js");
        recordAgentUsage(transcriptPath, {
          agent: sv.agent, sessionId, account: sv.account ?? "default", cwd: sv.cwd,
        }, name, sv.group ?? null);
      }
    }
    // Notifications are sent by the session host, which sees this status change: a hook process is gone
    // within milliseconds, before a slow notifier (PowerShell on Windows) has shown anything.
    if (!isAgy && !isCodex) output = await answer(name, event, p, cur);
  } catch {
    // swallow: a status hook must never disturb the session
  }
  if (isAgy) process.stdout.write("{}\n");
  else if (output) process.stdout.write(JSON.stringify(output) + "\n");
}

/** What clamux tells Claude Code back for this event, if anything (context to add, a tool output to replace). */
async function answer(name: string, event: string | undefined, p: Payload, before: Status | null): Promise<unknown> {
  try {
    if (event === "SessionStart") {
      resetReads(name);
      // A handoff in progress: the new conversation gets the document. Checked cheaply before loading anything.
      if (p.source === "clear" && fs.existsSync(path.join(HANDOFF_DIR, name, "pending.json"))) {
        const { consumePending } = await import("./handoff.js");
        const h = consumePending(name, p.session_id ?? null);
        if (h) {
          return {
            // Shown to the user: the document itself is context they do not see.
            systemMessage: `clamux handoff: this conversation continues '${name}' from ${h.doc} (generation ${h.gen}); the previous one is kept.`,
            hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: h.context },
          };
        }
      }
      return null;
    }
    const eco = readConfig().economy ?? {};
    if (event === "PreToolUse" && p.tool_name === "Read" && eco.rereadWarn !== false) {
      const note = rereadNote(name, p.tool_input ?? {});
      if (note) return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: note } };
      return null;
    }
    if (event === "PostToolUse" && p.tool_name === "Bash" && eco.trimBash === true) {
      const out = trimBash(name, p.tool_response, eco.trimAt ?? 20_000);
      if (out) return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: out } };
      return null;
    }
    if (event === "Stop" && !p.stop_hook_active && before?.edited && readSaved(name)?.diagramAuto) {
      return { decision: "block", reason: DIAGRAM_REASON };
    }
  } catch {
    // fall through: no answer
  }
  return null;
}

export const DIAGRAM_REASON = [
  "[clamux diagram] Before finishing: draw what this turn changed, as /clamux:diagram describes.",
  "A text diagram of at most 78 columns, 45 lines and 10 boxes, top to bottom with labelled arrows; each box a header",
  "\"[n] name\", a divider line and up to 5 body lines, one fact per line starting with \"- \", nothing beside the boxes",
  "(heavy borders ┏━┓ for new, dashed ┌╌╌┐ for changed, light ┌─┐ for existing; every line of a box the same width);",
  "one line on the main decision; and save it with a Mermaid version to docs/diagrams/<date>-<topic>.md.",
  "Keep it short. Then stop.",
].join(" ");

// ---------- background tasks ----------

/** A day: past that a task that never reported back is forgotten, so a lost notification cannot pin "working". */
const BG_MAX_AGE_S = 24 * 3600;
/** At most this much of the transcript is scanned for completion notifications. */
const BG_SCAN_BYTES = 32 * 1024 * 1024;

/** The background task a tool call just started, if it started one. */
function backgroundTask(p: Payload, transcriptPath: string | null): BackgroundTask | null {
  const input = p.tool_input ?? {};
  if (input.run_in_background !== true && p.tool_name !== "Monitor" && !asyncAgent(p)) return null;
  const id = typeof p.tool_use_id === "string" && p.tool_use_id ? p.tool_use_id : null;
  const task = taskIdOf(p.tool_response);
  if (!id && !task) return null;
  return { id, task, at: Date.now() / 1000, off: fileSize(transcriptPath) };
}

/**
 * An agent that went on in the background without run_in_background in its input (Claude Code can send one there
 * by itself, or the user can with Ctrl-b): its response says it was launched asynchronously.
 */
function asyncAgent(p: Payload): boolean {
  if (p.tool_name !== "Agent" && p.tool_name !== "Task") return false;
  let text = "";
  try {
    text = typeof p.tool_response === "string" ? p.tool_response : JSON.stringify(p.tool_response ?? "");
  } catch {
    return false;
  }
  return /"status"\s*:\s*"async_launched"|"isAsync"\s*:\s*true|(?:^|"text"\s*:\s*")Async agent launched/i.test(text);
}

/** The task id in a tool's response: a field (Bash, PowerShell, Agent...) or the "with ID: x" of its text. */
function taskIdOf(resp: unknown): string | null {
  let text = "";
  try {
    text = typeof resp === "string" ? resp : JSON.stringify(resp ?? "");
  } catch {
    return null;
  }
  const m = /"(?:backgroundTaskId|taskId|task_id|agentId|shellId|monitorId)"\s*:\s*"([^"]+)"/.exec(text) ?? /\bwith ID:? ([A-Za-z0-9_-]+)/.exec(text);
  return m?.[1] ?? null;
}

/** The tasks left after a TaskStop call (its input names the task; the notification may never come). */
function withoutStopped(bg: BackgroundTask[], input: Record<string, unknown>): BackgroundTask[] {
  const ids = new Set(Object.values(input).filter((v): v is string => typeof v === "string"));
  return bg.filter((t) => !(t.task && ids.has(t.task)) && !(t.id && ids.has(t.id)));
}

/** The tasks that have not reported back: no completion notification for them in the transcript yet. */
function stillRunning(bg: BackgroundTask[], transcriptPath: string | null): BackgroundTask[] {
  const now = Date.now() / 1000;
  const live = bg.filter((t) => now - t.at < BG_MAX_AGE_S);
  // Without the transcript nothing can be checked: let the session be idle rather than stuck in "working".
  if (!live.length || !transcriptPath) return [];
  let text = "";
  try {
    const size = fs.statSync(transcriptPath).size;
    const from = Math.max(Math.min(...live.map((t) => t.off)), size - BG_SCAN_BYTES, 0);
    const buf = Buffer.alloc(size - from);
    const fd = fs.openSync(transcriptPath, "r");
    try {
      fs.readSync(fd, buf, 0, buf.length, from);
    } finally {
      fs.closeSync(fd);
    }
    text = buf.toString("utf8");
  } catch {
    return [];
  }
  const done = new Set<string>();
  for (const m of text.matchAll(/<task-notification>(.*?)<\/task-notification>/g)) {
    const body = m[1] ?? "";
    const status = /<status>([^<]*)<\/status>/.exec(body)?.[1];
    // Progress events (a monitor's output, a running status) do not end the task.
    if (!status || status === "running") continue;
    for (const tag of ["task-id", "tool-use-id"]) {
      const v = new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(body)?.[1];
      if (v) done.add(v);
    }
  }
  return live.filter((t) => !(t.id && done.has(t.id)) && !(t.task && done.has(t.task)));
}

function fileSize(file: string | null): number {
  if (!file) return 0;
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

// ---------- scheduled jobs ----------

/** The session's scheduled jobs after this tool call, or null when the call does not change them. */
function scheduledJobs(tool: string | null, p: Payload, cur: ScheduledJob[] | undefined): ScheduledJob[] | null {
  const input = p.tool_input ?? {};
  const now = Date.now() / 1000;
  const jobs = activeJobs(cur, now);
  const prompt = typeof input.prompt === "string" ? input.prompt.slice(0, JOB_PROMPT_MAX) : "";
  if (tool === "CronCreate") {
    let text = "";
    try {
      text = typeof p.tool_response === "string" ? p.tool_response : JSON.stringify(p.tool_response ?? "");
    } catch {
      // no id then
    }
    // "Scheduled recurring job 23142c27 (Every minute). Next run: ..." (Claude Code 2.1)
    const id = /"(?:id|jobId|job_id)"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? /\bjob ([0-9A-Za-z_-]{4,})\b/.exec(text)?.[1] ?? null;
    const recurring = typeof input.recurring === "boolean" ? input.recurring : !/one-?(shot|time)/i.test(text);
    const schedule = typeof input.cron === "string" ? input.cron : "";
    return [...jobs, { kind: "cron", id, schedule, recurring, prompt, at: now }];
  }
  if (tool === "CronDelete") {
    const ids = new Set(Object.values(input).filter((v): v is string => typeof v === "string"));
    return jobs.filter((j) => !(j.id && ids.has(j.id)));
  }
  if (tool === "ScheduleWakeup") {
    // A /loop keeps one wakeup pending: each one replaces the last; stop ends the loop.
    const rest = jobs.filter((j) => j.kind !== "wakeup");
    if (input.stop === true) return rest;
    const delay = typeof input.delaySeconds === "number" ? input.delaySeconds : 0;
    return [...rest, { kind: "wakeup", id: null, schedule: `in ${delay}s`, recurring: false, prompt, at: now, due: now + delay }];
  }
  return null;
}

// ---------- re-read warnings ----------

const readsFile = (name: string) => path.join(USAGE_DIR, "reads", `${name}.json`);

function resetReads(name: string): void {
  fs.rmSync(readsFile(name), { force: true });
}

/** A note for the model when it reads the same unchanged range of a file it already read in this conversation. */
function rereadNote(name: string, input: Record<string, unknown>): string | null {
  const file = typeof input.file_path === "string" ? input.file_path : null;
  if (!file) return null;
  let mtime = 0;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  const key = `${file}|${String(input.offset ?? "")}|${String(input.limit ?? "")}`;
  let seen: Record<string, number> = {};
  try {
    seen = JSON.parse(fs.readFileSync(readsFile(name), "utf8")) as Record<string, number>;
  } catch {
    // first read in this conversation
  }
  const again = seen[key] === mtime;
  seen[key] = mtime;
  try {
    fs.mkdirSync(path.dirname(readsFile(name)), { recursive: true });
    fs.writeFileSync(readsFile(name), JSON.stringify(seen));
  } catch {
    // best effort
  }
  if (!again) return null;
  countEvent(name, "reread");
  return `clamux: ${path.basename(file)} has not changed since you read it earlier in this conversation; its content is already in your context. Prefer that, or read only the lines you need (offset/limit).`;
}

// ---------- long Bash output ----------

const KEEP_LINES = 60;

/** The Bash result with its middle cut out when it is long; the whole output goes to a file. Null to leave it. */
function trimBash(name: string, resp: unknown, max: number): Record<string, unknown> | null {
  if (!resp || typeof resp !== "object") return null;
  const r = resp as Record<string, unknown>;
  if (typeof r.stdout !== "string" || r.stdout.length <= max) return null;
  const lines = r.stdout.split("\n");
  if (lines.length <= KEEP_LINES * 2 + 5) return null;
  const dir = path.join(USAGE_DIR, "full");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}-${Date.now()}.txt`);
  fs.writeFileSync(file, r.stdout);
  const cut = lines.length - KEEP_LINES * 2;
  const note = `\n[clamux: ${cut} lines cut from the middle (${r.stdout.length} characters in all). Full output: ${file} - grep or read parts of it if you need them.]\n`;
  countEvent(name, "trim", r.stdout.length);
  return { ...r, stdout: lines.slice(0, KEEP_LINES).join("\n") + note + lines.slice(-KEEP_LINES).join("\n") };
}

/** Counts what the economy hooks did, for the measured savings in the dashboard. */
function countEvent(name: string, kind: string, chars = 0): void {
  try {
    fs.mkdirSync(USAGE_DIR, { recursive: true });
    fs.appendFileSync(path.join(USAGE_DIR, "economy.jsonl"), JSON.stringify({ t: Date.now(), name, kind, chars }) + "\n");
  } catch {
    // best effort
  }
}

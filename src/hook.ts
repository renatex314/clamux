import fs from "node:fs";
import path from "node:path";
import { readConfig } from "./config.js";
import { selfName } from "./identity.js";
import { HANDOFF_DIR, USAGE_DIR } from "./paths.js";
import { readSaved, updateSaved } from "./saved.js";
import { readStatus, writeStatus, type HookState, type Status } from "./status.js";

interface Payload {
  // Claude Code fields (snake_case)
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  message?: string;
  notification_type?: string;
  transcript_path?: string;
  /** SessionStart: startup, resume, clear, compact. */
  source?: string;
  /** Stop: set when this stop comes from a hook that already made Claude continue. */
  stop_hook_active?: boolean;
  // Antigravity CLI (agy) fields (camelCase)
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  toolCall?: { name?: string };
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Entry point Claude Code or Antigravity CLI invokes on each event. Must never fail or block the session. */
export async function runHook(eventArg?: string): Promise<void> {
  const isAgy = Boolean(eventArg);
  let output: unknown = null;
  try {
    const name = selfName();
    if (!name) {
      if (isAgy) process.stdout.write("{}\n");
      return;
    }
    const p = JSON.parse(fs.readFileSync(0, "utf8")) as Payload;
    const event = p.hook_event_name ?? eventArg;
    const sessionId = p.session_id ?? p.conversationId ?? null;
    const cwd = p.cwd ?? p.workspacePaths?.[0] ?? null;
    const transcriptPath = p.transcript_path ?? p.transcriptPath ?? null;
    const toolName = p.tool_name ?? p.toolCall?.name ?? null;
    const cur = readStatus(name);
    let fields: { state: HookState } & Partial<Status>;

    switch (event) {
      // In agy, SessionStart fires when the first prompt creates the conversation (right before PreInvocation).
      case "SessionStart": fields = { state: isAgy ? "working" : "idle", tool: null }; break;
      case "UserPromptSubmit":
      case "PreInvocation": fields = { state: "working", tool: null, unread: false, edited: false }; break;
      case "PreToolUse": fields = { state: "working", tool: toolName, ...(toolName && EDIT_TOOLS.has(toolName) ? { edited: true } : {}) }; break;
      case "PostToolUse": fields = { state: "working", tool: isAgy ? toolName : null }; break;
      case "Notification":
        // Claude also pings after sitting idle; that is not "needs attention".
        if (cur?.state === "idle" || p.notification_type === "idle_prompt") return;
        fields = { state: "waiting", tool: null, message: p.message ?? null };
        break;
      case "Stop": fields = { state: "idle", tool: null, unread: true }; break;
      case "SessionEnd": fields = { state: "ended", tool: null }; break;
      default:
        if (isAgy || p.conversationId) process.stdout.write("{}\n");
        return;
    }

    writeStatus(name, {
      session_id: sessionId, cwd, transcript_path: transcriptPath, ...fields,
    });
    // Keep the saved record pointing at the conversation the CLI currently holds (it changes on /clear).
    if (sessionId) updateSaved(name, { sessionId, transcriptPath });
    // Notifications are sent by the session host, which sees this status change: a hook process is gone
    // within milliseconds, before a slow notifier (PowerShell on Windows) has shown anything.
    if (!isAgy) output = await answer(name, event, p, cur);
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
  "A compact text diagram that fits 78 columns and 40 lines (boxes for functions/routes/modules, arrows for calls and data;",
  "heavy borders ┏━┓ for new, dashed ┌╌╌┐ for changed, light ┌─┐ for existing),",
  "one line on the main decision, and save it with a Mermaid version to docs/diagrams/<date>-<topic>.md.",
  "Keep it short. Then stop.",
].join(" ");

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

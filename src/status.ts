import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "./atomic.js";
import { STATUS_DIR } from "./paths.js";
import { readSaved, savedNames, type Agent } from "./saved.js";
import { readDelegations } from "./delegation.js";

export type HookState = "starting" | "working" | "idle" | "waiting" | "ended";
export type DisplayState = HookState | "dead" | "stale?";

export interface Status {
  state: HookState;
  agent?: Agent;
  tool?: string | null;
  message?: string | null;
  since?: number;
  updated?: number;
  cwd?: string | null;
  session_id?: string | null;
  transcript_path?: string | null;
  /** Codex may supply a final reply without a readable rollout. Cleared at the next prompt. */
  codexReply?: string | null;
  /** The agent finished a turn that nobody has looked at yet (attach, dashboard preview, ask). */
  unread?: boolean;
  /** The current turn edited files (for the automatic diagram at its end). */
  edited?: boolean;
  /** Background tasks (run_in_background shells and agents, monitors) that have not reported back yet. */
  bg?: BackgroundTask[];
  /** Jobs scheduled in the session (CronCreate, ScheduleWakeup). They live in the Claude Code process: a /clear
   * (and so a handoff) keeps them firing, into a conversation that does not know them. */
  jobs?: ScheduledJob[];
}

export interface ScheduledJob {
  kind: "cron" | "wakeup";
  /** The job id Claude Code gave it (CronCreate's 8 characters); null for a wakeup. */
  id: string | null;
  /** The cron expression, or "in <n>s" for a wakeup. */
  schedule: string;
  recurring: boolean;
  /** The prompt it fires, cut to JOB_PROMPT_MAX characters. */
  prompt: string;
  /** When it was scheduled (seconds). */
  at: number;
  /** A wakeup's firing time (seconds). */
  due?: number;
}

export const JOB_PROMPT_MAX = 200;
/** Claude Code expires recurring jobs after 30 days. A one-shot cron is kept as long: we never see it fire. */
const JOB_MAX_AGE_S = 30 * 24 * 3600;
/** A wakeup past its time by this much has fired; a /loop that goes on schedules the next one. */
const WAKEUP_GRACE_S = 10 * 60;

/** The jobs that may still fire. */
export function activeJobs(jobs: ScheduledJob[] | undefined, now = Date.now() / 1000): ScheduledJob[] {
  return (jobs ?? []).filter((j) => (j.kind === "wakeup" ? (j.due ?? j.at) + WAKEUP_GRACE_S > now : now - j.at < JOB_MAX_AGE_S));
}

/** One line per job, for the handoff document's context. */
export function describeJobs(jobs: ScheduledJob[]): string {
  return jobs.map((j) => {
    const when = j.kind === "wakeup"
      ? `/loop wakeup at ${new Date((j.due ?? j.at) * 1000).toISOString()}`
      : `cron ${j.id ?? "(id unknown)"} "${j.schedule}" ${j.recurring ? "recurring" : "one-shot, may have fired already"}`;
    return `- ${when}: ${JSON.stringify(j.prompt)}`;
  }).join("\n");
}

export interface BackgroundTask {
  /** The tool_use id that started it; Claude Code repeats it in the task's completion notification. */
  id: string | null;
  /** The task id Claude Code gave it (backgroundTaskId, agentId...). */
  task: string | null;
  /** When it started (seconds). */
  at: number;
  /** Size of the transcript then: its completion notification can only come after this point. */
  off: number;
}

export interface Row {
  name: string;
  agent: Agent;
  state: DisplayState;
  detail: string;
  ageS: number;
  cwd: string;
  live: boolean;
  sessionId: string | null;
  transcriptPath: string | null;
  /** The group the session belongs to, if any. */
  group: string | null;
  /** The Claude Code account it runs under; null for the default one. */
  account: string | null;
  /** Not running, but a saved record exists, so `resume` can bring it back. */
  resumable: boolean;
  /** Idle with a reply nobody has seen yet (cleared by attaching, previewing it in the dashboard, or `markRead`). */
  unread: boolean;
  /** Sessions this one is waiting on through `ask` / `wait_for_session`; while there are any it shows as working. */
  waitingOn: string[];
}

/** A "working" status that has not been refreshed for this long is flagged. */
export const STALE_AFTER_S = 15 * 60;

const file = (name: string) => path.join(STATUS_DIR, `${name}.json`);
const nowS = () => Date.now() / 1000;

export function readStatus(name: string): Status | null {
  try {
    return JSON.parse(fs.readFileSync(file(name), "utf8")) as Status;
  } catch {
    return null;
  }
}

/** Merges fields into the session's status file atomically. Returns the previous state. */
export function writeStatus(name: string, fields: Partial<Status>): HookState | undefined {
  fs.mkdirSync(STATUS_DIR, { recursive: true });
  const cur: Partial<Status> = readStatus(name) ?? {};
  const prev = cur.state;
  const now = nowS();
  const next: Partial<Status> = { ...cur, ...fields, updated: now };
  if (fields.state !== undefined && fields.state !== prev) next.since = now;
  // The hook and the pipeline runner can write the same status at once: on Windows the rename then fails for a
  // moment, and writeAtomic retries it. Its temp name is not *.json, so listings never see it.
  writeAtomic(file(name), JSON.stringify(next));
  return prev;
}

/** Marks the session's latest reply as seen. */
export function markSeen(name: string): void {
  if (readStatus(name)?.unread) writeStatus(name, { unread: false });
}

export function removeStatus(name: string): void {
  fs.rmSync(file(name), { force: true });
}

export function statusNames(): string[] {
  try {
    return fs.readdirSync(STATUS_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
  } catch {
    return [];
  }
}

export function describe(name: string, live: Set<string>, delegations = readDelegations(live)): Row {
  const st = readStatus(name);
  const now = nowS();
  const sv = readSaved(name);
  const base = {
    name,
    agent: st?.agent ?? sv?.agent ?? "claude",
    cwd: st?.cwd ?? sv?.cwd ?? "",
    live: live.has(name),
    sessionId: st?.session_id ?? sv?.sessionId ?? null,
    transcriptPath: st?.transcript_path ?? sv?.transcriptPath ?? null,
    group: sv?.group ?? null,
    account: sv?.account ?? null,
    resumable: !live.has(name) && sv !== null,
    unread: false,
    waitingOn: [] as string[],
  };
  if (!base.live) {
    const state: DisplayState = st && st.state !== "ended" ? "dead" : "ended";
    return { ...base, state, detail: base.resumable ? "resumable" : "", ageS: st?.since ? now - st.since : 0 };
  }
  if (!st) return { ...base, state: "starting", detail: "", ageS: 0 };
  let state: DisplayState = st.state;
  let detail = st.tool ?? "";
  let ageS = now - (st.since ?? now);
  if (state === "waiting") detail = (st.message ?? "").slice(0, 50);
  // Waiting on a background task sends no events for as long as the task runs: that is not a stale status.
  if (state === "working" && st.updated && now - st.updated > STALE_AFTER_S && !st.bg?.length) {
    state = "stale?";
    detail = `no event for ${fmtAge(now - st.updated)}`;
  }
  const deleg = delegations.get(name);
  // Waiting on another session is still work - unless it needs a key itself, which must stay visible.
  if (deleg && (state === "idle" || state === "working" || state === "stale?")) {
    if (state !== "working") ageS = now - deleg.since / 1000;
    state = "working";
    detail = `waiting on ${deleg.to.join(", ")}`;
    return { ...base, state, detail, ageS, waitingOn: deleg.to };
  }
  return { ...base, state, detail, ageS, unread: state === "idle" && st.unread === true };
}

export function snapshot(live: Set<string>): Row[] {
  const names = [...new Set([...live, ...statusNames(), ...savedNames()])].sort();
  const delegations = readDelegations(live);
  return names.map((n) => describe(n, live, delegations));
}

export function fmtAge(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  // At most 6 characters up to 999 days: the dashboard gives the age a fixed-width column.
  const d = Math.floor(s / 86400);
  return d < 100 ? `${d}d${String(Math.floor((s % 86400) / 3600)).padStart(2, "0")}h` : `${d}d`;
}

import fs from "node:fs";
import path from "node:path";
import { HOME_DIR } from "../paths.js";

export const PIPE_DIR = () => path.join(HOME_DIR, "pipeline");
const TASK_DIR = () => path.join(PIPE_DIR(), "tasks");
export const taskFile = (id: string) => path.join(TASK_DIR(), `${id}.json`);
export const worktreeDir = (id: string) => path.join(PIPE_DIR(), "worktrees", id);
export const EVENTS_FILE = () => path.join(PIPE_DIR(), "events.jsonl");
export const RUNNER_FILE = () => path.join(PIPE_DIR(), "runner.json");
export const RUNNER_LOG = () => path.join(PIPE_DIR(), "runner.log");
/** What you ask of the runner while it runs: its parallel limit. Only the CLI writes it; the runner reads it. */
export const CONTROL_FILE = () => path.join(PIPE_DIR(), "control.json");
/** One empty file per task to start now, outside the parallel limit; the runner removes each one it reads. */
export const KICK_DIR = () => path.join(PIPE_DIR(), "kick");

/**
 * queued: waiting for the runner. running: in a stage. awaiting: at a human stage, waiting for you.
 * needs-you: stopped (a limit was reached, an agent was blocked, a merge failed); retry or reject it.
 * asking: an agent asked you something (an outcome in questions:); `answer` runs the same stage again with it.
 * merged / done / rejected: finished.
 */
export type TaskStatus = "queued" | "running" | "awaiting" | "asking" | "needs-you" | "merged" | "done" | "rejected";
export const FINISHED: TaskStatus[] = ["merged", "done", "rejected"];

export interface Check { cmd: string; ok: boolean; ms: number; tail: string }

export interface StageResult {
  outcome: string;
  at: number;
  ms: number;
  round: number;
  summary?: string;
  /** The JSON an agent stage replied with. */
  json?: Record<string, unknown>;
  checks?: Check[];
  session?: string;
}

export interface TaskEvent { t: number; stage?: string; text: string }

/**
 * An agent turn the runner sent and has not finished reading: a runner that stopped meanwhile leaves the session
 * working, and the next one resumes the turn instead of starting the stage over.
 */
export interface PendingTurn {
  session: string;
  round: number;
  /** When the prompt was sent, in seconds (like a session's `since`). */
  sentAt: number;
  /** Set once this agent is done, while the other agents of a parallel stage still work. */
  result?: StageResult;
}

export interface Task {
  id: string;
  /** The project folder (a git repository for worktree pipelines). */
  project: string;
  pipeline: string;
  /**
   * The account its sessions run under, fixed when it was queued (`default`: the default login), so a pipeline
   * changed later does not move a task in progress. Absent in tasks queued before it existed: they use the pipeline's.
   */
  account?: string;
  inputs: Record<string, string | string[]>;
  status: TaskStatus;
  /** Index of the current top-level stage. */
  stage: number;
  /** Times each stage has started. */
  visits: Record<string, number>;
  /** Times each goto (`<from>-><to>`) has been taken. */
  gotos: Record<string, number>;
  /** What the next agent stage should fix: check output, the reviewer's notes, your reject note. */
  feedback: string | null;
  results: Record<string, StageResult>;
  history: TaskEvent[];
  /** Every session the task started, by stage. */
  sessions: Record<string, string>;
  base?: string;
  baseCommit?: string;
  branch?: string;
  worktree?: string;
  /** The last commit the pipeline made on the branch. */
  head?: string;
  /** Scope and safety flags on the latest changes (not failures). */
  flags: string[];
  /** USD at API prices, summed over the task's sessions. */
  cost: number;
  /** USD per session. */
  costs: Record<string, number>;
  /** Why the task stopped, when it needs you; the agent's questions, when it is asking. */
  message?: string;
  /** Permission prompts denied so far, per stage. */
  denials: Record<string, number>;
  /** Agent turns in progress, by agent stage id (see PendingTurn). */
  turns?: Record<string, PendingTurn>;
  createdAt: number;
  updatedAt: number;
}

export const validTaskId = (id: string) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/.test(id);

export function readTask(id: string): Task | null {
  try {
    return JSON.parse(fs.readFileSync(taskFile(id), "utf8")) as Task;
  } catch {
    return null;
  }
}

/** The account a task's sessions run under; undefined is the default login. */
export function taskAccount(t: Task, pipelineAccount: string | undefined): string | undefined {
  const a = t.account ?? pipelineAccount;
  return a && a !== "default" ? a : undefined;
}

export function writeTask(t: Task): void {
  t.updatedAt = Date.now();
  fs.mkdirSync(TASK_DIR(), { recursive: true });
  const tmp = `${taskFile(t.id)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(t, null, 2));
  fs.renameSync(tmp, taskFile(t.id));
}

export function removeTask(id: string): void {
  fs.rmSync(taskFile(id), { force: true });
}

export function listTasks(): Task[] {
  let names: string[];
  try {
    names = fs.readdirSync(TASK_DIR()).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  return names.map((f) => readTask(f.slice(0, -5))).filter((t): t is Task => !!t).sort((a, b) => a.createdAt - b.createdAt);
}

export function newTask(id: string, project: string, pipeline: string, inputs: Task["inputs"], account?: string): Task {
  const now = Date.now();
  return {
    id, project, pipeline, ...(account ? { account } : {}), inputs, status: "queued", stage: 0, visits: {}, gotos: {}, feedback: null, results: {},
    history: [{ t: now, text: `queued (pipeline ${pipeline})` }], sessions: {}, flags: [], cost: 0, costs: {}, denials: {},
    createdAt: now, updatedAt: now,
  };
}

/** Records something that happened to the task, in its history and in the runner's event log. */
export function logEvent(t: Task, text: string, stage?: string): void {
  const e: TaskEvent = { t: Date.now(), stage, text };
  t.history.push(e);
  if (t.history.length > 200) t.history.splice(0, t.history.length - 200);
  try {
    fs.mkdirSync(PIPE_DIR(), { recursive: true });
    fs.appendFileSync(EVENTS_FILE(), JSON.stringify({ ...e, task: t.id }) + "\n");
  } catch { /* the history in the task is enough */ }
}

export interface RunnerInfo { pid: number; startedAt: number; parallel: number; paused?: string | null }

export function readRunner(): RunnerInfo | null {
  try {
    const r = JSON.parse(fs.readFileSync(RUNNER_FILE(), "utf8")) as RunnerInfo;
    process.kill(r.pid, 0);
    return r;
  } catch {
    return null;
  }
}

export function writeRunner(r: RunnerInfo | null): void {
  fs.mkdirSync(PIPE_DIR(), { recursive: true });
  if (!r) return void fs.rmSync(RUNNER_FILE(), { force: true });
  // The CLI and the dashboard read it every second: never let them see half a file.
  const tmp = `${RUNNER_FILE()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(r));
  fs.renameSync(tmp, RUNNER_FILE());
}

export interface RunnerControl { parallel: number }

export function readControl(): RunnerControl | null {
  try {
    const c = JSON.parse(fs.readFileSync(CONTROL_FILE(), "utf8")) as RunnerControl;
    return Number.isInteger(c.parallel) && c.parallel >= 1 ? c : null;
  } catch {
    return null;
  }
}

export function writeControl(c: RunnerControl | null): void {
  fs.mkdirSync(PIPE_DIR(), { recursive: true });
  if (!c) return void fs.rmSync(CONTROL_FILE(), { force: true });
  const tmp = `${CONTROL_FILE()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c));
  fs.renameSync(tmp, CONTROL_FILE());
}

/**
 * Asks the runner to start a queued task now, even with every slot taken. A file of its own, not a field in the
 * task: the runner may be starting the task at the same moment, and writing the task here could undo that.
 */
export function kickTask(id: string): void {
  fs.mkdirSync(KICK_DIR(), { recursive: true });
  fs.writeFileSync(path.join(KICK_DIR(), id), "");
}

/** Task ids waiting to be kicked. */
export function listKicks(): string[] {
  try {
    return fs.readdirSync(KICK_DIR()).filter((f) => validTaskId(f));
  } catch {
    return [];
  }
}

export function clearKick(id: string): void {
  fs.rmSync(path.join(KICK_DIR(), id), { force: true });
}

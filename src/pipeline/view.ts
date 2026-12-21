// What the pipeline tab shows of a task, as plain data: the table's columns (fitted to the width), the progress bar,
// the stage list, and the lines of the Summary, Outputs and History tabs. No React here, so the tests can check it.
import path from "node:path";
import type { Pipeline, Stage } from "./defs.js";
import type { StageResult, Task, TaskStatus } from "./tasks.js";
import { renderMarkdown } from "./markdown.js";
import { textWidth } from "./textview.js";

/** Outcomes that count as a stage that went well. */
const GOOD = ["done", "pass", "approve", "approved", "ok", "success"];
export const goodOutcome = (o: string) => GOOD.includes(o.toLowerCase());

export const STATUS: Record<TaskStatus, { glyph: string; color: string; word: string }> = {
  queued: { glyph: "○", color: "gray", word: "queued" },
  running: { glyph: "◐", color: "yellow", word: "running" },
  awaiting: { glyph: "◆", color: "magenta", word: "needs you" },
  asking: { glyph: "?", color: "cyan", word: "asks you" },
  "needs-you": { glyph: "!", color: "red", word: "stopped" },
  merged: { glyph: "✓", color: "green", word: "merged" },
  done: { glyph: "✓", color: "green", word: "done" },
  rejected: { glyph: "✗", color: "gray", word: "rejected" },
};

/** The task is at stage `i` and waiting on it (running, or stopped there for you). */
const atStage = (t: Task, i: number) =>
  i === t.stage && (t.status === "running" || t.status === "awaiting" || t.status === "needs-you" || t.status === "asking");

/** The mark of a top-level stage: the task's state where it is, else ✓/✗ by the stage's result, ○ not run yet. */
export function stageMark(t: Task, i: number, id: string): string {
  if (atStage(t, i)) return t.status === "running" ? "◐" : t.status === "awaiting" ? "◆" : t.status === "asking" ? "?" : "✗";
  const r = t.results[id];
  return r ? (goodOutcome(r.outcome) ? "✓" : "✗") : "○";
}

export const markColor = (m: string): string | undefined =>
  m === "✓" ? "green" : m === "✗" ? "red" : m === "◐" ? "yellow" : m === "◆" ? "magenta" : m === "?" ? "cyan" : undefined;

/** The current stage's id, or what stands for it once the task has ended. */
export function currentStage(t: Task, p: Pipeline | null): string {
  if (t.status === "merged" || t.status === "done" || t.status === "rejected") return "—";
  if (t.status === "queued" && !Object.keys(t.visits).length) return "—";
  return p?.stages[t.stage]?.id ?? "?";
}

/** Stages done out of the pipeline's, and the one the task is at (null when it is not at one). */
export function progress(t: Task, p: Pipeline | null): { done: number; total: number; current: number | null } {
  const total = p?.stages.length ?? 0;
  if (!total) return { done: 0, total: 0, current: null };
  if (t.status === "merged" || t.status === "done") return { done: total, total, current: null };
  if (t.status === "queued" && !Object.keys(t.visits).length) return { done: 0, total, current: null };
  const done = Math.max(0, Math.min(total, t.stage));
  return { done, total, current: t.status === "rejected" ? null : Math.min(total - 1, t.stage) };
}

/** A bar of `cells` cells: █ stages done, ▒ the current one, ░ the rest. */
export function progressBar(pr: { done: number; total: number; current: number | null }, cells: number): string {
  if (!pr.total || cells <= 0) return "";
  let out = "";
  for (let i = 0; i < cells; i++) {
    const s = Math.floor((i * pr.total) / cells);
    out += s < pr.done ? "█" : s === pr.current ? "▒" : "░";
  }
  return out;
}

export const age = (ms: number, now = Date.now()) => {
  const s = Math.max(0, (now - ms) / 1000);
  return s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

export const duration = (ms: number) => {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
};

// ---- the table ----

export type ColKey = "status" | "task" | "stage" | "progress" | "cost" | "age";
export interface Col { key: ColKey; title: string; width: number }
/** Columns, widths including the gap after them. The bar is `bar` cells wide. */
export interface Columns { cols: Col[]; bar: number }

const STATUS_W = 12; // "◆ needs you" and a gap
const MARK_W = 2; // "› "

/**
 * The table's columns for `width`: each gets what its longest value needs (within limits); when that does not fit,
 * the task and stage columns shrink, then AGE goes, then COST, then the bar narrows, then the task and stage
 * columns shrink to their least.
 */
export function tableColumns(width: number, ids: string[], stages: string[]): Columns {
  const longest = (xs: string[], min: number) => Math.max(min, ...xs.map((x) => textWidth(x)));
  const want = { task: Math.min(30, longest(ids, 4) + 4), stage: Math.min(18, longest(stages, 5) + 2) };
  let bar = 10;
  const progressW = () => bar + 8; // bar, "  ", "10/10", gap
  let cols: Col[] = [
    { key: "status", title: "STATUS", width: STATUS_W },
    { key: "task", title: "TASK", width: want.task },
    { key: "stage", title: "STAGE", width: want.stage },
    { key: "progress", title: "PROGRESS", width: progressW() },
    { key: "cost", title: "COST", width: 9 },
    { key: "age", title: "AGE", width: 4 },
  ];
  const total = () => MARK_W + cols.reduce((n, c) => n + c.width, 0);
  const col = (k: ColKey) => cols.find((c) => c.key === k);
  const shrink = (k: ColKey, least: number) => {
    const c = col(k);
    if (c && total() > width) c.width = Math.max(Math.min(c.width, least), c.width - (total() - width));
  };
  shrink("task", Math.min(want.task, 16));
  shrink("stage", Math.min(want.stage, 12));
  if (total() > width) cols = cols.filter((c) => c.key !== "age");
  if (total() > width) cols = cols.filter((c) => c.key !== "cost");
  if (total() > width) { bar = 5; col("progress")!.width = progressW(); }
  shrink("task", 10);
  shrink("stage", 8);
  if (total() > width) { bar = 0; col("progress")!.width = 7; }
  return { cols, bar };
}

// ---- the detail ----

/** A line of a tab's text, with how it is drawn. */
export interface Line {
  text: string;
  color?: string;
  bold?: boolean;
  dim?: boolean;
  /** Drawn in parts instead (dim labels), when the line fits on one row: `text` is their concatenation. */
  segs?: Array<{ text: string; dim?: boolean }>;
  /** How far its wrapped rows indent (a list item's text, a code block's gutter); else its leading spaces. */
  hang?: number;
  /** What its wrapped rows show in that indentation instead of spaces (a quote's bar). */
  lead?: string;
}

/** An agent's markdown as lines of a text view, under `indent`, each drawn as `style` says on top of its own SGR. */
export function markdownLines(
  src: string,
  indent = "",
  width = 80,
  style: Omit<Line, "text" | "hang" | "lead"> = {},
): Line[] {
  const iw = textWidth(indent);
  return renderMarkdown(src, Math.max(10, width - iw)).map((l) => ({
    ...style,
    text: indent + l.text,
    hang: l.hang + iw,
    ...(l.lead === undefined ? {} : { lead: " ".repeat(iw) + l.lead }),
  }));
}

const clock = (ms: number, now = Date.now()) => {
  const d = new Date(ms);
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  return new Date(now).toDateString() === d.toDateString() ? hm : `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hm}`;
};

/** When the stage last started, from the history ("started (round n)"). */
function lastStart(t: Task, id: string): number | undefined {
  for (let i = t.history.length - 1; i >= 0; i--) {
    const e = t.history[i]!;
    if (e.stage === id && e.text.startsWith("started")) return e.t;
  }
  return undefined;
}

/** How long a stage took: its result's time, else from the history; for the stage at work, how long it has run. */
export function stageTime(t: Task, id: string, running: boolean, now = Date.now()): string {
  const start = lastStart(t, id);
  if (running) return start ? duration(now - start) : "";
  const r = t.results[id];
  if (r?.ms) return duration(r.ms);
  if (r && start && r.at >= start) return duration(r.at - start);
  return "";
}

/** A row of the Stages tab: a stage (selectable) or a check of one (not). */
export interface StageRow {
  /** The stage id; undefined on a check's row. */
  id?: string;
  depth: number;
  mark: string;
  label: string;
  outcome: string;
  round: string;
  time: string;
}

export function stageRows(t: Task, p: Pipeline | null, now = Date.now()): StageRow[] {
  const rows: StageRow[] = [];
  const checks = (r: StageResult | undefined, depth: number) => {
    for (const c of r?.checks ?? []) {
      rows.push({ depth, mark: c.ok ? "✓" : "✗", label: c.cmd, outcome: "", round: "", time: duration(c.ms) });
    }
  };
  const one = (s: Stage, mark: string, depth: number, here: boolean) => {
    const r = t.results[s.id];
    const outcome = here ? STATUS[t.status].word : r?.outcome ?? "";
    const visits = t.visits[s.id];
    rows.push({
      id: s.id, depth, mark, label: s.label !== s.id ? `${s.id} · ${s.label}` : s.id, outcome,
      round: visits ? `round ${visits}` : "", time: stageTime(t, s.id, here && t.status === "running", now),
    });
    checks(r, depth + 1);
  };
  if (!p) {
    // The pipeline is gone: what the task did is still in its results.
    for (const [id, r] of Object.entries(t.results)) {
      rows.push({ id, depth: 0, mark: goodOutcome(r.outcome) ? "✓" : "✗", label: id, outcome: r.outcome, round: `round ${r.round}`, time: r.ms ? duration(r.ms) : "" });
      checks(r, 1);
    }
    return rows;
  }
  p.stages.forEach((s, i) => {
    const here = atStage(t, i);
    one(s, stageMark(t, i, s.id), 0, here);
    if (s.type === "parallel") {
      for (const a of s.stages) {
        const r = t.results[a.id];
        one(a, here && t.status === "running" && !r ? "◐" : r ? (goodOutcome(r.outcome) ? "✓" : "✗") : "○", 1, false);
      }
    }
  });
  return rows;
}

/** The full text of a stage: its summary (markdown), then each check with the end of its output. */
export function stageText(t: Task, id: string, width = 80): Line[] {
  const r = t.results[id];
  if (!r) return [{ text: `${id} has not run yet`, dim: true }];
  const out: Line[] = [{ text: `${id} (round ${r.round}) → ${r.outcome}${r.ms ? ` · ${duration(r.ms)}` : ""} · ${clock(r.at)}`, bold: true }, { text: "" }];
  if (r.summary) out.push(...markdownLines(r.summary, "", width));
  for (const c of r.checks ?? []) {
    out.push({ text: "" }, { text: `${c.ok ? "✓" : "✗"} ${c.cmd} (${(c.ms / 1000).toFixed(1)}s)`, color: c.ok ? "green" : "red" });
    for (const l of c.tail.split("\n")) if (l.trim()) out.push({ text: `  ${l}`, dim: true });
  }
  if (!r.summary && !r.checks?.length) out.push({ text: "(no summary)", dim: true });
  return out;
}

/** The stages that left a summary, oldest first: what the Outputs tab steps through. */
export function outputs(t: Task): Array<{ id: string; r: StageResult }> {
  return Object.entries(t.results)
    .filter(([, r]) => !!r.summary)
    .map(([id, r]) => ({ id, r }))
    .sort((a, b) => a.r.at - b.r.at);
}

export function historyLines(t: Task, now = Date.now()): Line[] {
  if (!t.history.length) return [{ text: "(nothing yet)", dim: true }];
  return t.history.map((e) => ({
    text: `${clock(e.t, now)}  ${e.stage ? `${e.stage}  ` : ""}${e.text}`,
    color: /^✗|needs you|rejected|denied/.test(e.text) ? "red" : /^asks you/.test(e.text) ? "cyan" : /waiting for you/.test(e.text) ? "magenta" : undefined,
  }));
}

/** What the task waits on you for, if anything: the stage's question, the agent's questions, or why it stopped. */
export function askBlock(t: Task, p: Pipeline | null): { title: string; color: string; body: string[]; hint: string; md: boolean } | null {
  const stage = p?.stages[t.stage];
  const at = stage ? `"${stage.id}"` : "its stage";
  const body = (s: string | undefined) => (s ?? "").split("\n").map((l) => l.trimEnd());
  if (t.status === "awaiting") {
    const ask = stage?.type === "human" && stage.ask ? stage.ask : t.message;
    return {
      title: `◆ Waiting for you at ${at}`, color: "magenta", body: body(ask ?? "Every stage passed: approve to merge, or reject with a note."),
      hint: "a approve · r reject with a note", md: true,
    };
  }
  if (t.status === "asking") {
    return { title: `? Questions for you at ${at}`, color: "cyan", body: body(t.message), hint: `A answer (or: clamux pipeline answer ${t.id} -m "1: a  2: b") · r reject · R run the stage again`, md: true };
  }
  if (t.status === "needs-you") {
    return { title: `! Stopped at ${at}`, color: "red", body: body(t.message ?? "it needs you"), hint: "R retry (with a note, if you like) · r reject with a note", md: false };
  }
  return null;
}

/** The label/value pairs of the Summary tab, in reading order. */
export function summaryFields(t: Task, p: Pipeline | null, account: string, pipelineSource: string | null, fmtUsd: (n: number) => string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(t.inputs)) {
    const label = p?.inputs[k]?.label ?? k;
    const cap = label.charAt(0).toUpperCase() + label.slice(1);
    if (Array.isArray(v)) { if (v.length) out.push([cap, v.length === 1 ? v[0]! : `${v.length} items: ${v.join("; ")}`]); }
    else if (v) out.push([cap, v.replace(/\s*\n\s*/g, " ")]);
  }
  out.push(["Account", account]);
  out.push(["Pipeline", `${t.pipeline}${pipelineSource ? "" : " (not found)"}`]);
  if (t.branch) out.push(["Branch", `${t.branch}${t.head ? ` @ ${t.head.slice(0, 7)}` : ""}`]);
  if (t.base) out.push(["Base", `${t.base}${t.baseCommit ? ` @ ${t.baseCommit.slice(0, 7)}` : ""}`]);
  const sessions = new Set(Object.values(t.sessions)).size;
  out.push(["Cost", `${fmtUsd(t.cost)}${sessions ? ` · ${sessions} session${sessions > 1 ? "s" : ""}` : ""}`]);
  out.push(["Project", path.basename(t.project)]);
  return out;
}

/** The newest stage result that has a summary. */
export function lastOutput(t: Task): { id: string; r: StageResult; index: number } | null {
  const all = outputs(t);
  const last = all[all.length - 1];
  return last ? { ...last, index: all.length - 1 } : null;
}

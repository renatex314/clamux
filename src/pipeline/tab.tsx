import fs from "node:fs";
import path from "node:path";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { Box, Text, useInput, usePaste } from "ink";
import TextInput from "ink-text-input";
import { capturePane, liveSessions } from "../sessions.js";
import { fmtUsd } from "../usage/format.js";
import { LOGO, LOGO_HEIGHT, LOGO_WIDTH } from "../logo.js";
import { expandHome, findPipeline, isBroken, listPipelines, samePath, stageNames, type Broken, type Pipeline } from "./defs.js";
import { diffText } from "./git.js";
import { answerTask, approveTask, rejectTask, removeTaskAll, retryTask } from "./runner.js";
import { queueTask, shownAccount, startRunner, stopRunner, taskAccounts } from "./cli.js";
import { FINISHED, listTasks, readRunner, type Task } from "./tasks.js";
import { cropLine, layoutRows, maxWidth, moveView, textWidth, topAfterToggle, type Row } from "./textview.js";
import {
  STATUS, age, askBlock, currentStage, duration, historyLines, lastOutput, markColor, outputs, progress, progressBar,
  markdownLines, stageRows, stageText, stageTime, summaryFields, tableColumns, type Line,
} from "./view.js";

// Modal screens: a prompt or form that has the keyboard, or a full-screen view. "list" is the table and the tabs.
type Sub =
  | { kind: "list" }
  | { kind: "reject"; discard: boolean }
  | { kind: "answer" }
  | { kind: "retry" }
  | { kind: "confirm-rm" }
  | { kind: "pipelines"; sel: number }
  | { kind: "new"; project: string; pipeline: number; field: number; values: Record<string, string>; accounts: string[] };

/** The detail's tabs. 1-5 pick one; [ ] step through them (in the diff [ ] go to the previous/next file instead). */
const TABS = ["Summary", "Stages", "Outputs", "History", "Diff"] as const;
const T_SUMMARY = 0;
const T_STAGES = 1;
const T_OUTPUTS = 2;
const T_HISTORY = 3;
const T_DIFF = 4;

/**
 * Where you are in the detail. `focus`: the keys go to the tab's content (⏎ enters it, esc leaves) instead of the
 * table. `stage`: the chosen row of the Stages tab, `reading`: its text is open. `output`: the Outputs tab's
 * summary (null: the newest). `top`/`left`: the scroll of the text on screen (Infinity: its end).
 */
interface View { tab: number; focus: boolean; stage: number; reading: boolean; output: number | null; top: number; left: number }
const VIEW0: View = { tab: T_SUMMARY, focus: false, stage: 0, reading: false, output: null, top: 0, left: 0 };

const DAY = 86400_000;

const cut = (s: string, n: number) => (n <= 0 ? "" : s.length > n ? s.slice(0, Math.max(0, n - 1)) + "…" : s);
const padR = (s: string, n: number) => (s.length >= n ? cut(s, n) : s + " ".repeat(n - s.length));

/** Tasks to show: everything not finished, and what finished in the last day. */
function visibleTasks(): Task[] {
  const now = Date.now();
  return listTasks().filter((t) => !FINISHED.includes(t.status) || now - t.updatedAt < DAY);
}

/** Groups tasks by project, unfinished first. */
function ordered(tasks: Task[]): Array<{ project: string; tasks: Task[] }> {
  const by = new Map<string, Task[]>();
  for (const t of tasks) by.set(t.project, [...(by.get(t.project) ?? []), t]);
  const rank = (t: Task) => ["asking", "awaiting", "needs-you", "running", "queued"].indexOf(t.status) + 1 || 9;
  return [...by.entries()].map(([project, ts]) => ({ project, tasks: ts.sort((a, b) => rank(a) - rank(b) || a.createdAt - b.createdAt) }));
}

function lineColor(l: string): string | undefined {
  if (l.startsWith("+++") || l.startsWith("---")) return "white";
  if (l.startsWith("+")) return "green";
  if (l.startsWith("-")) return "red";
  if (l.startsWith("@@")) return "cyan";
  if (l.startsWith("diff --git")) return "yellow";
  return undefined;
}

const usable = (p: Pipeline | Broken | null): Pipeline | null => (p && !isBroken(p) ? p : null);

/** The pipeline tab of the dashboard: a table of the tasks, the selected one's detail in tabs, and what you do to them. */
export function PipelineTab({
  width, height, active, onAttach, onBusy, onMsg,
}: {
  width: number;
  height: number;
  /** The tab has the keyboard. */
  active: boolean;
  onAttach: (session: string) => void;
  /** True while a field or prompt has the keyboard (Tab and q belong to it then). */
  onBusy: (busy: boolean) => void;
  onMsg: (msg: string) => void;
}) {
  const [tasks, setTasks] = useState<Task[]>(visibleTasks);
  const [runner, setRunner] = useState(readRunner);
  const [selId, setSelId] = useState<string | null>(null);
  const [sub, setSubState] = useState<Sub>({ kind: "list" });
  const [view, setView] = useState<View>(VIEW0);
  // The Diff tab's text, for one task; null lines while it loads.
  const [diff, setDiff] = useState<{ id: string; lines: string[] | null } | null>(null);
  const diffReq = useRef(0);
  const [input, setInput] = useState("");
  const [working, setWorking] = useState(false);
  // Long lines wrap in the text views (a stage's text, the outputs, the history, the diff); w turns that off, and
  // then ←→ scroll sideways.
  const [wrap, setWrap] = useState(true);
  // Bumped by a paste: the TextInput is drawn again so its cursor goes to the end of what was pasted (it keeps its
  // own cursor and leaves it where it was when the value changes from outside).
  const [pasted, setPasted] = useState(0);
  const setSub = (s: Sub) => {
    setSubState(s);
    onBusy(s.kind === "reject" || s.kind === "answer" || s.kind === "retry" || s.kind === "new" || s.kind === "confirm-rm");
  };
  useEffect(() => {
    const t = setInterval(() => { setTasks(visibleTasks()); setRunner(readRunner()); }, 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => () => onBusy(false), []);

  const groups = ordered(tasks);
  const flat = groups.flatMap((g) => g.tasks);
  const idx = Math.max(0, flat.findIndex((t) => t.id === selId));
  const sel = flat[idx];
  const say = (m: string) => onMsg(m);
  const act = (p: Promise<{ ok: boolean; message: string }> | { ok: boolean; message: string }) => {
    setWorking(true);
    void Promise.resolve(p).then((r) => { say(r.message); setTasks(visibleTasks()); }, (e) => say(String(e))).finally(() => setWorking(false));
  };

  // Each task's pipeline, read once per drawing.
  const pipes = new Map<string, Pipeline | null>();
  const pipeOf = (t: Task) => {
    if (!pipes.has(t.id)) pipes.set(t.id, usable(findPipeline(t.project, t.pipeline)));
    return pipes.get(t.id)!;
  };

  const pipelinesFor = (project: string): Array<Pipeline | Broken> => {
    const seen = new Set<string>();
    return listPipelines(project).filter((p) => (seen.has(p.name) ? false : (seen.add(p.name), true)));
  };
  const validFor = (project: string) => pipelinesFor(project).filter((p): p is Pipeline => !isBroken(p));

  /**
   * The form with pipeline `i` of `project`'s list chosen. A pipeline with a dir: runs only there, so the project
   * field becomes that folder, and the choice is found again in that folder's list (which may differ). The account
   * field starts at the pipeline's account:.
   */
  const choosePipeline = (s: Extract<Sub, { kind: "new" }>, project: string, i: number): Extract<Sub, { kind: "new" }> => {
    const p = validFor(project)[i];
    const account = p?.account || "default";
    if (p?.dir && !samePath(p.dir, project)) {
      const j = validFor(p.dir).findIndex((x) => x.name === p.name);
      if (j >= 0) return { ...s, project: p.dir, pipeline: j, values: { ...s.values, project: p.dir, account } };
    }
    return { ...s, pipeline: i, values: { ...s.values, account } };
  };

  const openNew = () => {
    const project = sel?.project ?? process.cwd();
    const ps = validFor(project);
    const i = Math.max(0, ps.findIndex((p) => p.name === (sel?.pipeline ?? "code-change")));
    setInput("");
    setSub(choosePipeline({ kind: "new", project, pipeline: i, field: 3, values: { project }, accounts: taskAccounts() }, project, i));
  };

  // The fields of the new-task form: project, pipeline, account, id, then the pipeline's inputs.
  const formFields = (s: Extract<Sub, { kind: "new" }>) => {
    const p = validFor(s.values.project ?? s.project)[s.pipeline];
    return [
      { key: "project", label: "project", type: "text" as const, hint: "folder of the project (a git repository)" },
      { key: "pipeline", label: "pipeline", type: "choice" as const, hint: "←→ to switch" },
      { key: "account", label: "account", type: "choice" as const, hint: "←→ to switch: the account its sessions run under (from the pipeline's account:)" },
      { key: "id", label: "id", type: "text" as const, hint: "letters, digits, - and _" },
      ...Object.entries(p?.inputs ?? {}).map(([k, d]) => ({ key: k, label: d.label, type: d.type, hint: d.type === "list" ? `${d.hint ? d.hint + "; " : ""}separate items with ;` : d.hint, required: d.required })),
    ];
  };

  const submitNew = (s: Extract<Sub, { kind: "new" }>) => {
    const project = path.resolve(expandHome(s.values.project ?? s.project));
    const p = validFor(project)[s.pipeline];
    if (!p) return say("no valid pipeline for that project");
    const inputs: Task["inputs"] = {};
    for (const [k, d] of Object.entries(p.inputs)) {
      const v = (s.values[k] ?? "").trim();
      if (!v) continue;
      inputs[k] = d.type === "list" ? v.split(";").map((x) => x.trim()).filter(Boolean) : v;
    }
    const r = queueTask((s.values.id ?? "").trim(), project, p.name, inputs, s.values.account);
    if (!r.ok) return say(r.error);
    setSelId(r.task.id);
    setSub({ kind: "list" });
    say(`queued ${r.task.id} (${p.name}${r.task.account !== "default" ? ` · account ${r.task.account}` : ""})${readRunner() ? "" : " · the runner is off: p starts it"}`);
  };

  // ---- the layout: the table on top, a rule with the runner, the tab bar, the tab's content, the key line ----
  const footerH = 1;
  const bodyH = Math.max(3, height - footerH);
  const multi = groups.length > 1;
  const tableItems: Array<{ group: string; n: number } | { task: Task }> = groups.flatMap((g) =>
    multi ? [{ group: g.project, n: g.tasks.length }, ...g.tasks.map((task) => ({ task }))] : g.tasks.map((task) => ({ task })));
  // The table takes what it needs, up to about a third of the screen: the rest is the detail's.
  const tableRows = Math.max(1, Math.min(tableItems.length, Math.max(2, Math.floor(bodyH / 3) - 1)));
  const tableH = 1 + tableRows;
  const contentH = Math.max(2, bodyH - tableH - 3);
  const contentW = Math.max(10, width - 2);
  const viewW = Math.max(1, wrap ? contentW : contentW - 2);

  const p = sel ? pipeOf(sel) : null;
  const live = liveSessions();
  const liveName = sel ? [...Object.values(sel.sessions)].reverse().find((n) => live.has(n)) : undefined;
  const hasWorktree = !!(sel?.baseCommit && sel.worktree && fs.existsSync(sel.worktree));
  // The running stage's screen, under the Summary and the Stages.
  const showsPeek = sub.kind === "list" && sel?.status === "running" && !!liveName && (view.tab === T_SUMMARY || (view.tab === T_STAGES && !view.reading));
  const peek = showsPeek ? capturePane(liveName!).split("\n").map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-4) : [];
  const peekH = peek.length ? peek.length + 1 : 0;

  const stages = sel && view.tab === T_STAGES ? stageRows(sel, p) : [];
  const pickable = stages.map((r, i) => (r.id ? i : -1)).filter((i) => i >= 0);
  const stageAt = (n: number) => stages[pickable[Math.max(0, Math.min(pickable.length - 1, n))] ?? -1];
  const outs = sel ? outputs(sel) : [];
  const outIdx = Math.max(0, Math.min(outs.length - 1, view.output ?? outs.length - 1));

  // The text view of the tab, when it shows one: lines, a header above them, and the rows they take.
  // The Summary always wraps (what it asks of you is never cut); the others follow w.
  const text = (() => {
    if (!sel) return null;
    if (view.tab === T_SUMMARY) return { header: null, lines: summaryLines(sel, p, !!runner, contentW), always: true };
    if (view.tab === T_STAGES && view.reading) {
      const s = stageAt(view.stage);
      return s?.id ? { header: null, lines: stageText(sel, s.id, viewW) } : null;
    }
    if (view.tab === T_OUTPUTS) {
      const o = outs[outIdx];
      if (!o) return { header: null, lines: [{ text: "No stage has left a summary yet.", dim: true }] as Line[] };
      const header: Line = { text: `‹ ${outIdx + 1}/${outs.length} ›  ${o.id} (round ${o.r.round}) → ${o.r.outcome}${o.r.ms ? ` · ${duration(o.r.ms)}` : ""}`, bold: true };
      return { header, lines: markdownLines(o.r.summary!, "", viewW) };
    }
    if (view.tab === T_HISTORY) return { header: null, lines: historyLines(sel) };
    if (view.tab === T_DIFF) {
      if (!hasWorktree) return { header: null, lines: [{ text: `${sel.id} has no worktree (yet, or anymore): nothing to compare.`, dim: true }] as Line[] };
      if (!diff || diff.id !== sel.id || !diff.lines) return { header: null, lines: [{ text: "reading the diff...", dim: true }] as Line[] };
      const files = diff.lines.filter((l) => l.startsWith("diff --git")).length;
      return {
        header: { text: `diff against ${sel.base ?? "the base"} · ${files} file${files === 1 ? "" : "s"}`, bold: true } as Line,
        lines: diff.lines.map((l) => ({ text: l, color: lineColor(l) })),
      };
    }
    return null;
  })();
  const textLines = text ? text.lines.map((l) => l.text) : [];
  const textHangs = text ? text.lines.map((l: Line) => l.hang) : [];
  const textLeads = text ? text.lines.map((l: Line) => l.lead) : [];
  const textWrap = text && "always" in text ? true : wrap;
  const textW = textWrap ? contentW : viewW;
  const textRows = text ? layoutRows(textLines, textW, textWrap, textHangs, textLeads) : [];
  const textPage = Math.max(1, contentH - (text?.header ? 1 : 0) - (view.tab === T_SUMMARY ? peekH : 0));
  /** More of the text below the page. */
  const textMore = textRows.length > Math.min(view.top, Math.max(0, textRows.length - textPage)) + textPage;
  const textTop = Math.max(0, Math.min(view.top, textRows.length - textPage));

  // The diff of the selected task, read when the Diff tab shows it (and again on d).
  const loadDiff = (t: Task) => {
    const n = ++diffReq.current;
    setDiff({ id: t.id, lines: null });
    void diffText(t.worktree!, t.baseCommit!).then(
      (out) => { if (n === diffReq.current) setDiff({ id: t.id, lines: out ? out.split("\n") : ["(no changes yet)"] }); },
      (e) => { if (n === diffReq.current) setDiff({ id: t.id, lines: [String(e)] }); },
    );
  };
  useEffect(() => {
    if (view.tab === T_DIFF && sel && hasWorktree && diff?.id !== sel.id) loadDiff(sel);
  }, [view.tab, sel?.id, hasWorktree]);

  /** ←→ (h/l) while the lines wrap: nothing to scroll sideways, so say how. */
  const sideways = (ch: string, key: { leftArrow: boolean; rightArrow: boolean }) =>
    wrap && (key.leftArrow || key.rightArrow || ch === "h" || ch === "l");
  /** Turns the wrap on or off, keeping the same line at the top. */
  const toggleWrap = () => {
    const next = !wrap;
    const after = layoutRows(textLines, Math.max(1, next ? contentW : contentW - 2), next, textHangs, textLeads);
    setWrap(next);
    say(next ? "wrap on" : "wrap off · ←→ scroll sideways");
    setView({ ...view, top: topAfterToggle(textRows, textTop, after), left: 0 });
  };
  /** Another tab: its content keeps the focus if the old one had it. The history opens at its end. */
  const toTab = (tab: number) => setView({ ...view, tab, reading: false, top: tab === T_HISTORY ? Infinity : 0, left: 0 });
  /** Another task: same tab, back to the table's focus... unless asked to keep it. */
  const toTask = (t: Task | undefined) => {
    if (!t) return;
    setSelId(t.id);
    setView({ ...VIEW0, tab: view.tab, top: view.tab === T_HISTORY ? Infinity : 0 });
  };
  /** Into the tab's content. The Summary's ⏎ reads the newest output in full. */
  const enter = () => {
    if (!sel) return;
    if (view.tab === T_STAGES) {
      const at = p?.stages[sel.stage]?.id;
      const n = Math.max(0, pickable.findIndex((i) => stages[i]!.id === at));
      return setView({ ...view, focus: true, stage: n, reading: false });
    }
    setView({ ...view, focus: true });
  };

  // A paste goes to the field being typed in, on one line (a newline would end it), and nowhere else: while this tab
  // is up the dashboard's own paste (into the selected session) is off. With no field open it does nothing, which
  // also keeps a pasted text from being read as keys.
  usePaste((pastedText) => {
    if (working) return;
    const flat1 = pastedText.replace(/\r\n|\r|\n/g, " ").replace(/\t/g, " ");
    if (sub.kind === "reject" || sub.kind === "answer" || sub.kind === "retry") { setInput((v) => v + flat1); return setPasted((n) => n + 1); }
    if (sub.kind === "new") {
      const f = formFields(sub)[sub.field];
      if (!f || f.type === "choice") return;
      const v = input + flat1;
      setInput(v);
      setSub({ ...sub, values: { ...sub.values, [f.key]: v } });
      setPasted((n) => n + 1);
    }
  }, { isActive: active });

  useInput((ch, key) => {
    if (working) return;
    if (sub.kind === "new") {
      const fields = formFields(sub);
      const f = fields[sub.field]!;
      if (key.escape) { setSub({ kind: "list" }); return say("cancelled"); }
      const move = (d: number) => {
        const field = Math.max(0, Math.min(fields.length - 1, sub.field + d));
        setSub({ ...sub, field });
        setInput(fields[field]!.type === "choice" ? "" : (sub.values[fields[field]!.key] ?? ""));
      };
      if (key.upArrow) return move(-1);
      if (key.downArrow || key.tab) return move(1);
      if (f.type === "choice" && f.key === "account") {
        const list = sub.accounts;
        const cur = list.indexOf(sub.values.account ?? "default");
        const n = list.length;
        if (key.leftArrow || key.rightArrow) {
          const next = cur < 0 ? 0 : (cur + (key.leftArrow ? n - 1 : 1)) % Math.max(1, n);
          return setSub({ ...sub, values: { ...sub.values, account: list[next] ?? "default" } });
        }
        if (key.return) return move(1);
        return;
      }
      if (f.type === "choice") {
        const project = sub.values.project ?? sub.project;
        const n = validFor(project).length;
        if (key.leftArrow || key.rightArrow) return setSub(choosePipeline(sub, project, (sub.pipeline + (key.leftArrow ? n - 1 : 1)) % Math.max(1, n)));
        if (key.return) return move(1);
      }
      return; // text fields: the TextInput has the keys
    }
    if (sub.kind === "reject") {
      if (key.escape) { setSub({ kind: "list" }); return say("cancelled"); }
      if (key.tab) return setSub({ ...sub, discard: !sub.discard });
      return;
    }
    if (sub.kind === "answer" || sub.kind === "retry") {
      if (key.escape) { setSub({ kind: "list" }); return say("cancelled"); }
      return;
    }
    if (sub.kind === "confirm-rm") {
      if (ch === "y" && sel) act(removeTaskAll(sel.id));
      return setSub({ kind: "list" });
    }
    if (sub.kind === "pipelines") {
      const ps = pipelinesFor(sel?.project ?? process.cwd());
      if (key.escape || ch === "q" || ch === "P") return setSub({ kind: "list" });
      if (key.upArrow || ch === "k") return setSub({ kind: "pipelines", sel: (sub.sel - 1 + ps.length) % Math.max(1, ps.length) });
      if (key.downArrow || ch === "j") return setSub({ kind: "pipelines", sel: (sub.sel + 1) % Math.max(1, ps.length) });
      return;
    }

    // The tabs: 1-5 from anywhere; [ ] too, but in the diff they go from file to file.
    const inDiff = view.focus && view.tab === T_DIFF;
    if (/^[1-5]$/.test(ch)) return toTab(Number(ch) - 1);
    if ((ch === "[" || ch === "]") && !inDiff) return toTab((view.tab + (ch === "]" ? 1 : TABS.length - 1)) % TABS.length);

    if (!view.focus) {
      if (key.upArrow || ch === "k") return toTask(flat[Math.max(0, idx - 1)]);
      if (key.downArrow || ch === "j") return toTask(flat[Math.min(flat.length - 1, idx + 1)]);
      if (key.return) return enter();
      if (view.tab === T_OUTPUTS && (key.leftArrow || key.rightArrow) && outs.length) {
        return setView({ ...view, output: Math.max(0, Math.min(outs.length - 1, outIdx + (key.leftArrow ? -1 : 1))), top: 0, left: 0 });
      }
    } else if (view.tab === T_STAGES && !view.reading) {
      if (key.escape) return setView({ ...view, focus: false });
      if (key.upArrow || ch === "k") return setView({ ...view, stage: Math.max(0, view.stage - 1) });
      if (key.downArrow || ch === "j") return setView({ ...view, stage: Math.min(pickable.length - 1, view.stage + 1) });
      if (key.return) return setView({ ...view, reading: true, top: 0, left: 0 });
    } else if (text) {
      if (key.escape) return setView(view.tab === T_STAGES ? { ...view, reading: false, top: 0, left: 0 } : { ...view, focus: false });
      if ("always" in text) {
        const moved = moveView({ top: textTop, left: 0 }, ch, key, { rows: textRows.length, page: textPage, wrap: true, cols: 0, width: textW });
        if (moved) return setView({ ...view, ...moved });
        if (ch === "w") return say("the summary always wraps: what it asks of you is never cut");
      }
      if (ch === "w") return toggleWrap();
      if (view.tab === T_OUTPUTS && (key.leftArrow || key.rightArrow)) {
        return setView({ ...view, output: Math.max(0, Math.min(outs.length - 1, outIdx + (key.leftArrow ? -1 : 1))), top: 0, left: 0 });
      }
      const moved = moveView({ top: textTop, left: view.left }, ch, key, { rows: textRows.length, page: textPage, wrap, cols: maxWidth(textLines), width: viewW });
      if (moved) return setView({ ...view, ...moved });
      if (sideways(ch, key)) return say("the lines wrap: w turns that off to scroll sideways");
      if (view.tab === T_DIFF && (ch === "]" || ch === "[") && diff?.lines) {
        // Files start at "diff --git" lines; jump to the row where the next (or previous) one starts.
        const max = Math.max(0, textRows.length - textPage);
        const starts = textRows.map((r, i) => (i === 0 || textRows[i - 1]!.line !== r.line) && textLines[r.line]!.startsWith("diff --git") ? i : -1).filter((i) => i >= 0);
        const next = ch === "]" ? starts.find((i) => i > textTop) : [...starts].reverse().find((i) => i < textTop);
        if (next !== undefined) return setView({ ...view, top: Math.min(max, next) });
        return;
      }
    } else if (key.escape) {
      return setView({ ...view, focus: false });
    }

    // What you do, from the table and from the tabs.
    if (ch === "n") return openNew();
    if (ch === "P") return setSub({ kind: "pipelines", sel: 0 });
    if (ch === "p") {
      if (runner) { stopRunner(); say("runner stopping · tasks keep their sessions; p starts it again"); }
      else { startRunner(2); say("runner started (2 parallel)"); }
      return setTimeout(() => setRunner(readRunner()), 600) && undefined;
    }
    if (!sel) return;
    if (ch === "a") return act(approveTask(sel.id));
    if (ch === "r") {
      if (sel.status !== "awaiting" && sel.status !== "needs-you" && sel.status !== "asking") return say(`'${sel.id}' is ${sel.status}; only a task waiting for you can be rejected`);
      setInput("");
      return setSub({ kind: "reject", discard: false });
    }
    if (ch === "A") {
      if (sel.status !== "asking") return say(`'${sel.id}' is ${sel.status}; only a task that asks you (?) can be answered`);
      setInput("");
      return setSub({ kind: "answer" });
    }
    if (ch === "R") {
      // What cannot be retried is refused right away (retryTask says why), before you type a note.
      if (sel.status !== "needs-you" && sel.status !== "asking") return act(retryTask(sel.id));
      setInput("");
      return setSub({ kind: "retry" });
    }
    if (ch === "x") return setSub({ kind: "confirm-rm" });
    if (ch === "t") return liveName ? onAttach(liveName) : say(`'${sel.id}' has no running session`);
    if (ch === "d") {
      if (!hasWorktree) return say(`'${sel.id}' has no worktree (yet, or anymore)`);
      loadDiff(sel);
      return setView({ ...view, tab: T_DIFF, focus: true, reading: false, top: 0, left: 0 });
    }
  }, { isActive: active });

  // The keys that do something now: for the place you are in, and for the selected task's status.
  const keysLine = (() => {
    switch (sub.kind) {
      case "new": return "↑↓/Tab field  ←→ pipeline/account  type to edit  ⏎ next (on the last field: queue it)  esc cancel";
      case "reject": return "type your note  Tab requeue/discard  ⏎ send  esc cancel";
      case "answer": return "type your answer (e.g. 1: a  2: b)  ⏎ send  esc cancel";
      case "retry": return "type a note for the agent (empty: just retry)  ⏎ retry  esc cancel";
      case "confirm-rm": return `delete ${sel?.id ?? "?"}, its sessions, branch and worktree? y yes, any other key no`;
      case "pipelines": return "↑↓ choose  esc back  ·  edit the YAML files, then: clamux pipeline check  ·  clamux pipeline init <template> to start one";
      default: break;
    }
    const acts = sel ? [
      sel.status === "awaiting" && "a approve",
      sel.status === "asking" && "A answer",
      (sel.status === "awaiting" || sel.status === "needs-you" || sel.status === "asking") && "r reject",
      (sel.status === "needs-you" || sel.status === "asking") && "R retry",
      liveName && "t attach",
      hasWorktree && view.tab !== T_DIFF && "d diff",
      "x delete",
    ].filter(Boolean).join("  ") : "";
    const more = "n new  P pipelines  p runner";
    if (!view.focus) {
      const open = view.tab === T_SUMMARY ? (textMore ? "⏎ read all" : "") : "⏎ open";
      const outNav = view.tab === T_OUTPUTS && outs.length > 1 ? "←→ output  " : "";
      return [`↑↓ task  1-5 [ ] tab  ${outNav}${open}`.trim(), acts, `${more}  ⇥ q`].filter(Boolean).join("  ·  ");
    }
    if (view.tab === T_STAGES && !view.reading) return ["↑↓ stage  ⏎ read  esc back  1-5 [ ] tab", acts].filter(Boolean).join("  ·  ");
    if (view.tab === T_SUMMARY) return ["↑↓ scroll  esc back  1-5 [ ] tab", acts].filter(Boolean).join("  ·  ");
    const col = wrap ? "" : `col ${view.left + 1}/${Math.max(1, maxWidth(textLines))} · `;
    const nav = view.tab === T_OUTPUTS ? `↑↓ scroll  ←→ output  ${wrap ? "" : "h/l scroll  "}w wrap`
      : view.tab === T_DIFF ? "↑↓ scroll  ←→ scroll  w wrap  [ ] file"
      : "↑↓ scroll  ←→ scroll  w wrap";
    return [`${col}${nav}  esc back${view.tab === T_DIFF ? "  1-5 tab" : "  1-5 [ ] tab"}`, acts].filter(Boolean).join("  ·  ");
  })();

  let body: ReactElement;
  if (sub.kind === "pipelines") {
    const ps = pipelinesFor(sel?.project ?? process.cwd());
    const cur = ps[sub.sel];
    const leftW = Math.min(34, Math.floor(width * 0.35));
    body = (
      <Box width={width} height={bodyH} overflow="hidden">
        <Box flexDirection="column" width={leftW} flexShrink={0} borderStyle="round" borderColor="gray" paddingX={1} overflow="hidden">
          {ps.map((p, i) => {
            const head = i === 0 || ps[i - 1]!.scope !== p.scope;
            return (
              <Box key={`${p.scope}:${p.name}`} flexDirection="column">
                {head && <Text dimColor wrap="truncate-end">─ {p.scope === "project" ? "this project" : p.scope === "user" ? "yours · ~/.clamux/pipelines" : "built in"} ─</Text>}
                <Text inverse={i === sub.sel} wrap="truncate-end">
                  {isBroken(p) ? <Text color="red">✗</Text> : <Text color="green">✓</Text>} {padR(p.name, 14)}{isBroken(p) ? `${p.errors.length} error${p.errors.length > 1 ? "s" : ""}` : `${p.stages.length} stages`}
                </Text>
              </Box>
            );
          })}
        </Box>
        <Box flexDirection="column" flexGrow={1} borderStyle="round" borderColor="gray" paddingX={1} overflow="hidden">
          {cur && (isBroken(cur) ? (
            <>
              <Text bold wrap="truncate-end">{cur.name} · {cur.source}</Text>
              {cur.errors.map((e, i) => <Text key={i} color="red" wrap="wrap">✗ {e}</Text>)}
            </>
          ) : (
            <>
              <Text bold wrap="truncate-end">{cur.name} · {cur.source}</Text>
              {cur.description ? <Text dimColor wrap="wrap">{cur.description}</Text> : null}
              <Text> </Text>
              <Text wrap="truncate-end">inputs     {Object.entries(cur.inputs).map(([k, d]) => `${k} ${d.type}${d.required ? "*" : ""}`).join(" · ") || "none"}</Text>
              <Text wrap="truncate-end">workspace  {cur.workspace === "worktree" ? `worktree and branch pipeline/<task> from ${cur.base ?? "the current branch"}` : "the project folder"}</Text>
              {cur.dir ? <Text wrap="truncate-end">dir        {cur.dir} (tasks run only there)</Text> : null}
              <Text wrap="truncate-end">stages     {stageNames(cur)}</Text>
              <Text> </Text>
              {cur.stages.map((s) => (
                <Text key={s.id} wrap="truncate-end">
                  <Text bold>{padR(s.id, 12)}</Text>
                  {s.type === "agent" ? `agent${s.model ? ` · ${s.model}` : ""}${s.readOnly ? " · read-only" : ""} → "${s.outcome}"`
                    : s.type === "run" ? `run · ${s.run.join(" · ")}`
                    : s.type === "human" ? "you: approve or reject"
                    : `parallel · ${s.stages.map((x) => x.id).join(" ∥ ")}`}
                  <Text dimColor>{s.goto.map((g) => `  ${g.on} → ${g.to} (max ${g.max})`).join("")}</Text>
                </Text>
              ))}
              <Text> </Text>
              <Text color="green">✓ valid</Text>
            </>
          ))}
        </Box>
      </Box>
    );
  } else if (sub.kind === "new") {
    const fields = formFields(sub);
    const ps = validFor(sub.values.project ?? sub.project);
    const p = ps[sub.pipeline];
    body = (
      <Box flexDirection="column" width={width} height={bodyH} borderStyle="round" borderColor="gray" paddingX={1} overflow="hidden">
        <Text bold>new task{p ? <Text dimColor> · {stageNames(p)}</Text> : null}</Text>
        <Text> </Text>
        {fields.map((f, i) => {
          const on = i === sub.field;
          const label = padR(`${on ? "›" : " "} ${f.label}${"required" in f && f.required ? "*" : ""}`, 16);
          if (f.type === "choice" && f.key === "account") {
            const cur = sub.values.account ?? "default";
            return (
              <Text key={f.key} wrap="truncate-end">
                <Text bold={on}>{label}</Text>
                {sub.accounts.map((a) => <Text key={a} inverse={a === cur} color={a === cur ? "magenta" : undefined} dimColor={a !== cur}>{` ${a} `}</Text>)}
                {sub.accounts.includes(cur) ? null : <Text color="red">{` ${cur} (no such account) `}</Text>}
              </Text>
            );
          }
          if (f.type === "choice") {
            return (
              <Text key={f.key} wrap="truncate-end">
                <Text bold={on}>{label}</Text>
                {ps.map((x, j) => <Text key={x.name} inverse={j === sub.pipeline} color={j === sub.pipeline ? "magenta" : undefined} dimColor={j !== sub.pipeline}>{` ${x.name} `}</Text>)}
              </Text>
            );
          }
          return (
            <Box key={f.key}>
              <Text bold={on}>{label}</Text>
              {on ? (
                <TextInput
                  key={`in${pasted}`}
                  value={input}
                  onChange={(v) => { setInput(v); setSub({ ...sub, values: { ...sub.values, [f.key]: v } }); }}
                  onSubmit={() => (sub.field === fields.length - 1 ? submitNew(sub) : (setSub({ ...sub, field: sub.field + 1 }), setInput(fields[sub.field + 1]!.type === "choice" ? "" : (sub.values[fields[sub.field + 1]!.key] ?? ""))))}
                />
              ) : (
                <Text dimColor={!sub.values[f.key]} wrap="truncate-end">{sub.values[f.key] || f.hint || ""}</Text>
              )}
            </Box>
          );
        })}
        <Text> </Text>
        <Text dimColor wrap="truncate-end">{fields[sub.field]?.hint ?? ""}</Text>
        <Text dimColor wrap="truncate-end">The pipeline's inputs change with it. "*" is required. The task is saved under ~/.clamux/pipeline/tasks.</Text>
      </Box>
    );
  } else if (!flat.length) {
    body = <Empty width={width} height={bodyH} runner={!!runner} />;
  } else {
    // The table.
    const { cols, bar } = tableColumns(width, flat.map((t) => t.id + (t.flags.length ? " ⚑" : "")), flat.map((t) => currentStage(t, pipeOf(t))));
    const selRow = tableItems.findIndex((it) => "task" in it && it.task.id === sel?.id);
    const tableTop = Math.max(0, Math.min(tableItems.length - tableRows, selRow - Math.floor(tableRows / 2)));
    // A cell is its column's width less one, then the gap.
    const cell = (t: Task, k: string, w: number): ReactElement => {
      const pr = progress(t, pipeOf(t));
      const s = STATUS[t.status];
      const c = w - 1;
      switch (k) {
        case "status": return <Text key={k}><Text color={s.color}>{s.glyph}</Text>{padR(` ${s.word}`, c - 1)} </Text>;
        case "task": return <Text key={k}>{padR(t.id, c - (t.flags.length ? 2 : 0))}{t.flags.length ? <Text color="yellow"> ⚑</Text> : null} </Text>;
        case "stage": return <Text key={k}>{padR(currentStage(t, pipeOf(t)), c)} </Text>;
        case "progress": {
          const label = pr.total ? `${pr.done}/${pr.total}` : "—";
          if (!bar || !pr.total) return <Text key={k}>{padR(label, c)} </Text>;
          return <Text key={k}><Text color={s.color}>{progressBar(pr, bar)}</Text>{padR(`  ${label}`, c - bar)} </Text>;
        }
        case "cost": return <Text key={k}>{padR(t.cost ? fmtUsd(t.cost) : "·", c)} </Text>;
        default: return <Text key={k}>{padR(age(t.createdAt), c)} </Text>;
      }
    };
    const tableEls: ReactElement[] = [
      <Text key="head" dimColor bold wrap="truncate-end">{"  "}{cols.map((c) => padR(c.title, c.width)).join("")}</Text>,
    ];
    for (const it of tableItems.slice(tableTop, tableTop + tableRows)) {
      if ("group" in it) {
        tableEls.push(<Text key={`g:${it.group}`} color="blue" wrap="truncate-end">▾ {path.basename(it.group)} <Text dimColor>({it.n})</Text></Text>);
        continue;
      }
      const t = it.task;
      const on = t.id === sel?.id;
      tableEls.push(
        <Text key={t.id} inverse={on && !view.focus} bold={on && view.focus} dimColor={FINISHED.includes(t.status) && !on} wrap="truncate-end">
          {on ? "› " : "  "}{cols.map((c) => cell(t, c.key, c.width))}
        </Text>,
      );
    }

    // The rule under it, with the runner.
    const run = runner ? `runner on · ${runner.parallel} parallel` : "runner off (p starts it)";
    const more = tableItems.length > tableRows ? ` ${tableTop + tableRows}/${tableItems.length} ` : "";
    const rule = (
      <Text key="rule" wrap="truncate-end">
        <Text dimColor>{"── "}</Text>
        <Text color={runner ? "green" : "yellow"} dimColor={!!runner}>{run}</Text>
        <Text dimColor>{` ${"─".repeat(Math.max(0, width - run.length - more.length - 5))}${more}`}</Text>
      </Text>
    );

    // The tab bar.
    const hint = "1-5 [ ] tabs";
    const tabBar = (
      <Text key="tabs" wrap="truncate-end">
        {TABS.map((name, i) => (
          <Text key={name}>
            {" "}
            {i === view.tab
              ? <Text inverse={!view.focus} bold color={view.focus ? "cyan" : undefined}>{`[${name}]`}</Text>
              : <Text dimColor>{` ${name} `}</Text>}
          </Text>
        ))}
        <Text dimColor>{" ".repeat(Math.max(1, width - TABS.reduce((n, x) => n + x.length + 3, 0) - hint.length - 1))}{hint}</Text>
      </Text>
    );

    // The content.
    let content: ReactElement[];
    if (sub.kind === "answer" && sel) {
      content = [
        <Text key="h" bold color="cyan">answer {sel.id}</Text>,
        <Text key="d" dimColor wrap="truncate-end">the same stage goes on with your answer, in its session if it still runs</Text>,
        <Text key="s"> </Text>,
        ...lineRows(markdownLines(sel.message ?? "", "  ", contentW), contentW, Math.max(1, contentH - 5)),
        <Text key="s2"> </Text>,
        <Box key="in"><Text>answer › </Text><TextInput key={`in${pasted}`} value={input} onChange={setInput} onSubmit={(v) => { if (!v.trim()) return; setSub({ kind: "list" }); act(answerTask(sel.id, v)); }} /></Box>,
      ];
    } else if (sub.kind === "retry" && sel) {
      // The note wraps: its rows come out of the reason's, so what you type stays on screen.
      const noteRows = Math.floor(textWidth(`note › ${input} `) / Math.max(1, contentW)) + 1;
      const why = (sel.message ?? "").split("\n").map((l) => ({ text: `  ${l}` }));
      content = [
        <Text key="h" bold color="cyan">retry {sel.id}</Text>,
        <Text key="d" dimColor wrap="truncate-end">the same stage runs again; its agent gets your note and why it stopped:</Text>,
        ...lineRows(why, contentW, Math.max(1, contentH - 3 - noteRows)),
        <Text key="s"> </Text>,
        <Box key="in"><Text>note › </Text><TextInput key={`in${pasted}`} value={input} onChange={setInput} onSubmit={(v) => { setSub({ kind: "list" }); act(retryTask(sel.id, v)); }} /></Box>,
      ];
    } else if (sub.kind === "reject" && sel) {
      content = [
        <Text key="h" bold color="red">reject {sel.id}</Text>,
        <Text key="d" dimColor wrap="truncate-end">{sub.discard ? "discard: delete its branch and worktree; the task ends as rejected" : "requeue: your note goes to the agent, on the same branch"}</Text>,
        <Text key="s"> </Text>,
        <Box key="in"><Text>note › </Text><TextInput key={`in${pasted}`} value={input} onChange={setInput} onSubmit={(v) => { setSub({ kind: "list" }); act(rejectTask(sel.id, v.trim(), sub.discard)); }} /></Box>,
        <Text key="s2"> </Text>,
        <Text key="t" dimColor>Tab: {sub.discard ? "requeue instead" : "discard instead"}</Text>,
      ];
    } else if (!sel) {
      content = [];
    } else if (view.tab === T_SUMMARY && text) {
      content = viewRows(textRows, textTop, textPage, 0, contentW, true, (r) => text.lines[r.line] ?? {}, text.lines);
      // Out of focus the last row says there is more (⏎ goes in to scroll it).
      if (textMore && !view.focus && content.length) content[content.length - 1] = <Text key="more" dimColor>{"  … ⏎ reads it all"}</Text>;
    } else if (view.tab === T_STAGES && !view.reading) {
      const labelW = Math.min(28, Math.max(8, ...stages.map((r) => 2 * r.depth + textWidth(r.label) + 2)));
      const page = Math.max(1, contentH - peekH);
      const selIdx = pickable[Math.max(0, Math.min(pickable.length - 1, view.stage))] ?? -1;
      const first = Math.max(0, Math.min(stages.length - page, selIdx - Math.floor(page / 2)));
      content = stages.slice(first, first + page).map((r, i) => {
        const on = view.focus && first + i === selIdx;
        const indent = "  ".repeat(r.depth);
        if (!r.id) {
          return (
            <Text key={i} dimColor wrap="truncate-end">
              {"  "}{indent}<Text color={markColor(r.mark)}>{r.mark}</Text> {padR(r.label, Math.max(1, labelW + 20 - indent.length))}{r.time}
            </Text>
          );
        }
        return (
          <Text key={i} inverse={on} wrap="truncate-end">
            {on ? "› " : "  "}{indent}<Text color={markColor(r.mark)}>{r.mark}</Text> <Text bold={r.mark !== "○"} dimColor={r.mark === "○"}>{padR(r.label, labelW - indent.length)}</Text>
            {padR(r.outcome, 12)}<Text dimColor>{padR(r.round, 10)}{r.time}</Text>
          </Text>
        );
      });
      if (!stages.length) content = [<Text key="none" dimColor>The pipeline {sel.pipeline} is not found: no stages to show.</Text>];
    } else if (text) {
      content = [
        ...(text.header ? [<Text key="hd" bold={text.header.bold} wrap="truncate-end">{text.header.text}</Text>] : []),
        ...viewRows(textRows, textTop, textPage, view.left, viewW, wrap, (r) => text.lines[r.line] ?? {}),
      ];
    } else {
      content = [];
    }

    body = (
      <Box flexDirection="column" width={width} height={bodyH} overflow="hidden">
        <Box flexDirection="column" height={tableH} flexShrink={0} overflow="hidden">{tableEls}</Box>
        {rule}
        {tabBar}
        <Text> </Text>
        <Box flexDirection="column" height={contentH} paddingX={1} flexShrink={0} overflow="hidden">
          {content}
          {peek.length > 0 && sub.kind === "list" && (
            <>
              <Text color="yellow" wrap="truncate-end">live · {liveName}{sel ? <Text dimColor> · {stageTime(sel, p?.stages[sel.stage]?.id ?? "", true)}</Text> : null}</Text>
              {peek.map((l, i) => <Text key={`p${i}`} dimColor wrap="truncate-end">  {l}</Text>)}
            </>
          )}
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={width} height={height}>
      {body}
      <Text dimColor wrap="truncate-end">{working ? "working..." : keysLine}</Text>
    </Box>
  );
}

/** Lines, wrapped to `width`, at most `max` rows; each row drawn as its line says. */
function lineRows(lines: Line[], width: number, max: number, key = "l"): ReactElement[] {
  const rows = layoutRows(lines.map((l) => l.text), width, true, lines.map((l) => l.hang), lines.map((l) => l.lead));
  return rows.slice(0, Math.max(0, max)).map((r, i) => {
    const l = lines[r.line]!;
    return <Text key={`${key}${i}`} color={l.color} bold={l.bold} dimColor={l.dim} wrap="truncate-end">{r.text || " "}</Text>;
  });
}

/**
 * The Summary tab's lines: what the task waits on you for (whole), its fields in two columns, the flags, the feedback
 * for the next round, and the newest output (whole too: ⏎ goes in to scroll it).
 */
function summaryLines(t: Task, p: Pipeline | null, runnerOn: boolean, width: number): Line[] {
  const out: Line[] = [];
  const ask = askBlock(t, p);
  const stage = p?.stages[t.stage];
  if (ask) {
    out.push({ text: ask.title, color: ask.color, bold: true });
    if (ask.md) out.push(...markdownLines(ask.body.join("\n"), "  ", width));
    else for (const l of ask.body) out.push({ text: `  ${l}` });
    out.push({ text: `  ${ask.hint}`, dim: true });
  } else {
    const s = STATUS[t.status];
    const where = t.status === "running" && stage ? ` "${stage.id}"${t.visits[stage.id] ? ` · round ${t.visits[stage.id]}` : ""}` : "";
    const why = t.status === "queued" && !runnerOn ? " · the runner is off: p starts it" : t.message && FINISHED.includes(t.status) ? ` · ${t.message.split("\n")[0]}` : "";
    out.push({ text: `${s.glyph} ${s.word.charAt(0).toUpperCase()}${s.word.slice(1)}${where}${why}`, color: s.color, bold: true });
  }
  out.push({ text: "" });

  // The fields, two columns when there is room (one under the other on a narrow screen). Each row fits the width.
  const fields = summaryFields(t, p, shownAccount(t, p), p ? p.source : null, fmtUsd);
  const two = width >= 64;
  const half = two ? Math.ceil(fields.length / 2) : fields.length;
  const colW = two ? Math.floor(width / 2) : width;
  const labelW = (fs: Array<[string, string]>) => Math.max(0, ...fs.map(([l]) => l.length)) + 2;
  const lw1 = labelW(fields.slice(0, half));
  const lw2 = labelW(fields.slice(half));
  for (let i = 0; i < half; i++) {
    const a = fields[i]!;
    const b = two ? fields[half + i] : undefined;
    const segs = [{ text: padR(a[0], lw1), dim: true }, { text: b ? padR(a[1], colW - lw1 - 1) + " " : cut(a[1], width - lw1) }];
    if (b) segs.push({ text: padR(b[0], lw2), dim: true }, { text: cut(b[1], width - colW - lw2) });
    out.push({ text: segs.map((x) => x.text).join(""), segs });
  }

  if (t.flags.length) { out.push({ text: "" }); for (const f of t.flags) out.push({ text: `⚑ ${f}`, color: "yellow" }); }
  if (t.feedback && (t.status === "running" || t.status === "queued")) {
    out.push({ text: "" }, { text: "Feedback for the next round", bold: true });
    out.push(...markdownLines(t.feedback, "  ", width, { dim: true }));
  }
  const last = lastOutput(t);
  if (last) {
    out.push({ text: "" }, { text: `Last result · ${last.id} (round ${last.r.round}) → ${last.r.outcome}`, bold: true });
    out.push(...markdownLines(last.r.summary!, "  ", width));
  }
  return out;
}

/**
 * The visible rows of a text view. With wrap they are whole rows; without, each is cut to the window and has a ‹ when
 * there is more to its left and a › when it goes on past the right edge (the indicator column of each side).
 */
function viewRows(
  rows: Row[], top: number, page: number, left: number, width: number, wrap: boolean,
  style: (r: Row) => { color?: string; dim?: boolean; bold?: boolean }, lines?: Line[],
): ReactElement[] {
  const first = Math.max(0, Math.min(top, rows.length - page));
  return rows.slice(first, first + page).map((r, i) => {
    const c = style(r);
    const segs = lines?.[r.line]?.segs;
    if (wrap && segs && rows[first + i - 1]?.line !== r.line && rows[first + i + 1]?.line !== r.line) {
      return <Text key={i} wrap="truncate-end">{segs.map((x, j) => <Text key={j} dimColor={x.dim}>{x.text}</Text>)}</Text>;
    }
    if (wrap) return <Text key={i} color={c.color} dimColor={c.dim} bold={c.bold} wrap="truncate-end">{r.text || " "}</Text>;
    const w = textWidth(r.text);
    return (
      <Text key={i} wrap="truncate-end">
        <Text dimColor>{left > 0 && w > 0 ? "‹" : " "}</Text>
        <Text color={c.color} dimColor={c.dim} bold={c.bold}>{cropLine(r.text, left, width) || " "}</Text>
        {w > left + width ? <Text dimColor>›</Text> : null}
      </Text>
    );
  });
}

function Empty({ width, height, runner }: { width: number; height: number; runner: boolean }) {
  const big = height >= LOGO_HEIGHT + 8;
  return (
    <Box flexDirection="column" alignItems="center" justifyContent="center" width={width} height={height} borderStyle="round" borderColor="gray">
      {big && (
        <Box flexDirection="column" marginBottom={1} width={LOGO_WIDTH}>
          {LOGO.map((row, y) => (
            <Text key={y}>{row.map((c, x) => (c.fg ? <Text key={x} color={c.fg} backgroundColor={c.bg}>{c.ch}</Text> : " "))}</Text>
          ))}
        </Box>
      )}
      <Text bold color="cyan">clamux pipeline</Text>
      <Text dimColor>No tasks yet.</Text>
      <Text> </Text>
      <Text><Text bold>n</Text><Text dimColor> new task, run through one of your pipelines</Text></Text>
      <Text><Text bold>P</Text><Text dimColor> see the pipelines (.clamux/pipelines/*.yaml, or the built-in ones)</Text></Text>
      <Text><Text bold>p</Text><Text dimColor> runner: {runner ? "on" : "off"}</Text></Text>
    </Box>
  );
}

import fs from "node:fs";
import path from "node:path";
import { useEffect, useState, type ReactElement } from "react";
import { Box, Text, useInput, usePaste } from "ink";
import TextInput from "ink-text-input";
import { capturePane, liveSessions } from "../sessions.js";
import { fmtUsd } from "../usage/format.js";
import { LOGO, LOGO_HEIGHT, LOGO_WIDTH } from "../logo.js";
import { expandHome, findPipeline, isBroken, listPipelines, samePath, stageNames, type Broken, type Pipeline } from "./defs.js";
import { diffText } from "./git.js";
import { answerTask, approveTask, rejectTask, removeTaskAll, retryTask } from "./runner.js";
import { queueTask, startRunner, stopRunner, taskAccounts, taskDetails, taskState } from "./cli.js";
import { FINISHED, listTasks, readRunner, type Task } from "./tasks.js";
import { cropLine, layoutRows, maxWidth, moveView, textWidth, topAfterToggle, type Row } from "./textview.js";

type Sub =
  | { kind: "list" }
  | { kind: "detail"; top: number; left: number }
  | { kind: "diff"; lines: string[]; top: number; left: number; file: number }
  | { kind: "reject"; discard: boolean }
  | { kind: "answer" }
  | { kind: "confirm-rm" }
  | { kind: "pipelines"; sel: number }
  | { kind: "new"; project: string; pipeline: number; field: number; values: Record<string, string>; accounts: string[] };

const GLYPH: Record<Task["status"], [string, string]> = {
  queued: ["○", "gray"], running: ["◐", "yellow"], awaiting: ["◆", "magenta"], asking: ["?", "cyan"], "needs-you": ["!", "red"],
  merged: ["✓", "green"], done: ["✓", "green"], rejected: ["✗", "gray"],
};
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

function detailColor(l: string): { color?: string; dim?: boolean; bold?: boolean } {
  if (/^\s*⚑|^flag/.test(l)) return { color: "yellow" };
  if (/✗/.test(l) && !/^stages/.test(l)) return { color: "red" };
  if (/^questions for you/.test(l)) return { color: "cyan", bold: true };
  if (/^\s{2}→ clamux pipeline answer/.test(l)) return { color: "cyan" };
  if (/^(history|feedback for|why it stopped|\w[\w-]* \(round \d+\) →)/.test(l)) return { bold: true };
  if (/^(pipeline|stages|branch|cost)\s/.test(l)) return {};
  if (/^\s{2}\d\d:\d\d /.test(l)) return { dim: true };
  return {};
}

/** The pipeline tab of the dashboard: tasks by project, the selected one's details, and what you do to them. */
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
  const [input, setInput] = useState("");
  const [working, setWorking] = useState(false);
  // Long lines wrap in the details and the diff; w turns that off, and then ←→ scroll sideways.
  const [wrap, setWrap] = useState(true);
  // Bumped by a paste: the TextInput is drawn again so its cursor goes to the end of what was pasted (it keeps its
  // own cursor and leaves it where it was when the value changes from outside).
  const [pasted, setPasted] = useState(0);
  const setSub = (s: Sub) => {
    setSubState(s);
    onBusy(s.kind === "reject" || s.kind === "answer" || s.kind === "new" || s.kind === "confirm-rm");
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

  // The scrollable text views (details, diff). Their size is the pane's inside: border and padding take 2 columns a
  // side. Without wrap a column each side is kept for the ‹ › that say a line goes on past the edge.
  const footerH = 1;
  const bodyH = Math.max(3, height - footerH);
  const full = sub.kind === "detail";
  const leftW = Math.min(width >= 140 ? 60 : 50, Math.max(34, Math.floor(width * 0.4)));
  const viewW = (paneW: number) => Math.max(1, wrap ? paneW : paneW - 2);
  // Only the screens that show the details read them (and the live session's screen).
  const showsDetail = sub.kind === "list" || sub.kind === "detail" || sub.kind === "reject" || sub.kind === "confirm-rm";
  const detailLines = sel && showsDetail ? taskDetails(sel) : [];
  const liveName = sel && showsDetail && sel.status === "running" ? [...Object.values(sel.sessions)].reverse().find((n) => liveSessions().has(n)) : undefined;
  const peek = liveName ? capturePane(liveName).split("\n").map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-4) : [];
  const detailPaneW = (full ? width : width - leftW) - 4;
  const detailW = viewW(detailPaneW);
  const detailRows = layoutRows(detailLines, detailW, wrap);
  const detailPage = Math.max(1, bodyH - 2 - (peek.length ? peek.length + 2 : 0));
  const diffW = viewW(width - 4);
  const diffRows = sub.kind === "diff" ? layoutRows(sub.lines, diffW, wrap) : [];
  const diffPage = Math.max(1, bodyH - 3);
  /** ←→ (h/l) while the lines wrap: nothing to scroll sideways, so say how. */
  const sideways = (ch: string, key: { leftArrow: boolean; rightArrow: boolean }) =>
    wrap && (key.leftArrow || key.rightArrow || ch === "h" || ch === "l");
  /** The top row that keeps the same line in view once the wrap changes, and the change itself. */
  const toggleWrap = (lines: string[], rows: Row[], top: number, paneW: number) => {
    const next = !wrap;
    const after = layoutRows(lines, Math.max(1, next ? paneW : paneW - 2), next);
    setWrap(next);
    say(next ? "wrap on" : "wrap off · ←→ scroll sideways");
    return topAfterToggle(rows, top, after);
  };

  // A paste goes to the field being typed in, on one line (a newline would end it), and nowhere else: while this tab
  // is up the dashboard's own paste (into the selected session) is off. With no field open it does nothing, which
  // also keeps a pasted text from being read as keys.
  usePaste((text) => {
    if (working) return;
    const flat1 = text.replace(/\r\n|\r|\n/g, " ").replace(/\t/g, " ");
    if (sub.kind === "reject" || sub.kind === "answer") { setInput((v) => v + flat1); return setPasted((n) => n + 1); }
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
    if (sub.kind === "answer") {
      if (key.escape) { setSub({ kind: "list" }); return say("cancelled"); }
      return;
    }
    if (sub.kind === "confirm-rm") {
      if (ch === "y" && sel) act(removeTaskAll(sel.id));
      return setSub({ kind: "list" });
    }
    if (sub.kind === "diff") {
      if (key.escape || ch === "q") return setSub({ kind: "list" });
      if (ch === "w") return setSub({ ...sub, top: toggleWrap(sub.lines, diffRows, sub.top, width - 4), left: 0 });
      const moved = moveView(sub, ch, key, { rows: diffRows.length, page: diffPage, wrap, cols: maxWidth(sub.lines), width: diffW });
      if (moved) return setSub({ ...sub, ...moved });
      if (sideways(ch, key)) return say("the lines wrap: w turns that off to scroll sideways");
      if (ch === "]" || ch === "[") {
        // Files start at "diff --git" lines; jump to the row where the next (or previous) one starts.
        const max = Math.max(0, diffRows.length - diffPage);
        const starts = diffRows.map((r, i) => (i === 0 || diffRows[i - 1]!.line !== r.line) && sub.lines[r.line]!.startsWith("diff --git") ? i : -1).filter((i) => i >= 0);
        const next = ch === "]" ? starts.find((i) => i > sub.top) : [...starts].reverse().find((i) => i < sub.top);
        if (next !== undefined) return setSub({ ...sub, top: Math.min(max, next) });
      }
      return;
    }
    if (sub.kind === "pipelines") {
      const ps = pipelinesFor(sel?.project ?? process.cwd());
      if (key.escape || ch === "q" || ch === "P") return setSub({ kind: "list" });
      if (key.upArrow || ch === "k") return setSub({ kind: "pipelines", sel: (sub.sel - 1 + ps.length) % Math.max(1, ps.length) });
      if (key.downArrow || ch === "j") return setSub({ kind: "pipelines", sel: (sub.sel + 1) % Math.max(1, ps.length) });
      return;
    }
    if (sub.kind === "detail") {
      if (key.escape || key.return || ch === "q") return setSub({ kind: "list" });
      if (ch === "w") return setSub({ ...sub, top: toggleWrap(detailLines, detailRows, sub.top, detailPaneW), left: 0 });
      const moved = moveView(sub, ch, key, { rows: detailRows.length, page: detailPage, wrap, cols: maxWidth(detailLines), width: detailW });
      if (moved) return setSub({ ...sub, ...moved });
      if (sideways(ch, key)) return say("the lines wrap: w turns that off to scroll sideways");
    }
    // The list (and the keys that also work from the full-screen details).
    if (key.upArrow && sub.kind === "list") return setSelId(flat[Math.max(0, idx - 1)]?.id ?? null);
    if (key.downArrow && sub.kind === "list") return setSelId(flat[Math.min(flat.length - 1, idx + 1)]?.id ?? null);
    if (key.return && sel) return setSub({ kind: "detail", top: 0, left: 0 });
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
    if (ch === "R") return act(retryTask(sel.id));
    if (ch === "x") return setSub({ kind: "confirm-rm" });
    if (ch === "t") {
      const names = Object.values(sel.sessions);
      const live = liveSessions();
      const name = [...names].reverse().find((n) => live.has(n));
      return name ? onAttach(name) : say(`'${sel.id}' has no running session`);
    }
    if (ch === "d") {
      if (!sel.baseCommit || !sel.worktree || !fs.existsSync(sel.worktree)) return say(`'${sel.id}' has no worktree (yet, or anymore)`);
      setWorking(true);
      void diffText(sel.worktree, sel.baseCommit).then(
        (text) => setSub({ kind: "diff", lines: text ? text.split("\n") : ["(no changes yet)"], top: 0, left: 0, file: 0 }),
        (e) => say(String(e)),
      ).finally(() => setWorking(false));
    }
  }, { isActive: active });

  const keysLine = (() => {
    switch (sub.kind) {
      case "new": return "↑↓/Tab field  ←→ pipeline/account  type to edit  ⏎ next (on the last field: queue it)  esc cancel";
      case "reject": return "type your note  Tab requeue/discard  ⏎ send  esc cancel";
      case "answer": return "type your answer (e.g. 1: a  2: b)  ⏎ send  esc cancel";
      case "confirm-rm": return `delete ${sel?.id ?? "?"}, its sessions, branch and worktree? y yes, any other key no`;
      case "diff": return "↑↓ j/k scroll  ←→ scroll  w wrap  space/PgDn page  [ ] previous/next file  esc back";
      case "pipelines": return "↑↓ choose  esc back  ·  edit the YAML files, then: clamux pipeline check  ·  clamux pipeline init <template> to start one";
      case "detail": return `${wrap ? "" : `col ${sub.left + 1}/${Math.max(1, maxWidth(detailLines))} · `}↑↓ scroll  ←→ scroll  w wrap  a approve  A answer  r reject  R retry  t attach  d diff  ⏎/esc back`;
      default: return "↑↓ move  ⏎ details  a approve  A answer  r reject  R retry  t attach  d diff  n new task  P pipelines  p runner on/off  x delete  ⇥ tabs  q quit";
    }
  })();

  let body: ReactElement;
  if (sub.kind === "diff") {
    body = (
      <Box flexDirection="column" width={width} height={bodyH} borderStyle="round" borderColor="gray" paddingX={1} overflow="hidden">
        <Text bold wrap="truncate-end">{sel?.id} · diff against {sel?.base} ({sub.lines.filter((l) => l.startsWith("diff --git")).length} files) · line {(diffRows[Math.min(sub.top, Math.max(0, diffRows.length - diffPage))]?.line ?? 0) + 1}/{sub.lines.length}{wrap ? "" : ` · col ${sub.left + 1}/${Math.max(1, maxWidth(sub.lines))}`}</Text>
        {viewRows(diffRows, sub.top, diffPage, sub.left, diffW, wrap, (r) => ({ color: lineColor(sub.lines[r.line] ?? "") }))}
      </Box>
    );
  } else if (sub.kind === "pipelines") {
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
    const top = sub.kind === "detail" ? sub.top : 0;
    const left = sub.kind === "detail" ? sub.left : 0;
    const rows: ReactElement[] = [];
    rows.push(<Text key="runner" dimColor wrap="truncate-end">runner: {runner ? <Text color="green">on · {runner.parallel} parallel</Text> : <Text color="yellow">off (p starts it)</Text>}</Text>);
    for (const g of groups) {
      rows.push(<Text key={`g:${g.project}`} color="blue" wrap="truncate-end">▾ {path.basename(g.project)} <Text dimColor>({g.tasks.length})</Text></Text>);
      for (const t of g.tasks) {
        const on = t.id === sel?.id;
        const [glyph, color] = GLYPH[t.status];
        const state = t.status === "awaiting" || t.status === "asking" ? (findPipeline(t.project, t.pipeline) as Pipeline | null)?.stages?.[t.stage]?.id ?? "approve" : taskState(t);
        rows.push(
          <Text key={t.id} inverse={on} wrap="truncate-end" dimColor={FINISHED.includes(t.status)}>
            {on ? "›" : " "} <Text color={color}>{glyph}</Text> {padR(state, 10)} {padR(t.id, 18)}{padR(t.pipeline, 13)}{t.cost ? fmtUsd(t.cost) : "   ·"}{t.flags.length ? <Text color="yellow"> ⚑</Text> : null}
          </Text>,
        );
      }
    }
    rows.push(<Text key="sp"> </Text>);
    rows.push(<Text key="lg" dimColor wrap="truncate-end">○ queued ◐ running ? asks you ◆ waiting for you ! stopped ⚑ flag</Text>);
    body = (
      <Box width={width} height={bodyH} overflow="hidden">
        {!full && (
          <Box flexDirection="column" width={leftW} flexShrink={0} borderStyle="round" borderColor="gray" paddingX={1} overflow="hidden">
            {rows}
          </Box>
        )}
        <Box flexDirection="column" flexGrow={1} borderStyle="round" borderColor="gray" paddingX={1} overflow="hidden">
          {sub.kind === "answer" && sel ? (
            <>
              <Text bold color="cyan">answer {sel.id}</Text>
              <Text dimColor wrap="truncate-end">the same stage goes on with your answer, in its session if it still runs</Text>
              <Text> </Text>
              {(sel.message ?? "").split("\n").slice(0, Math.max(1, bodyH - 9)).map((l, i) => <Text key={i} wrap="truncate-end">{l || " "}</Text>)}
              <Text> </Text>
              <Box><Text>answer › </Text><TextInput key={`in${pasted}`} value={input} onChange={setInput} onSubmit={(v) => { if (!v.trim()) return; setSub({ kind: "list" }); act(answerTask(sel.id, v)); }} /></Box>
            </>
          ) : sub.kind === "reject" && sel ? (
            <>
              <Text bold color="red">reject {sel.id}</Text>
              <Text dimColor wrap="truncate-end">{sub.discard ? "discard: delete its branch and worktree; the task ends as rejected" : "requeue: your note goes to the agent, on the same branch"}</Text>
              <Text> </Text>
              <Box><Text>note › </Text><TextInput key={`in${pasted}`} value={input} onChange={setInput} onSubmit={(v) => { setSub({ kind: "list" }); act(rejectTask(sel.id, v.trim(), sub.discard)); }} /></Box>
              <Text> </Text>
              <Text dimColor>Tab: {sub.discard ? "requeue instead" : "discard instead"}</Text>
            </>
          ) : (
            <>
              {viewRows(detailRows, top, detailPage, left, detailW, wrap, (r) => detailColor(detailLines[r.line] ?? ""))}
              {peek.length > 0 && (
                <>
                  <Text color="yellow" wrap="truncate-end">live · {liveName}</Text>
                  {peek.map((l, i) => <Text key={`p${i}`} dimColor wrap="truncate-end">  {l}</Text>)}
                </>
              )}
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

/**
 * The visible rows of a text view. With wrap they are whole rows; without, each is cut to the window and has a ‹ when
 * there is more to its left and a › when it goes on past the right edge (the indicator column of each side).
 */
function viewRows(
  rows: Row[], top: number, page: number, left: number, width: number, wrap: boolean,
  style: (r: Row) => { color?: string; dim?: boolean; bold?: boolean },
): ReactElement[] {
  const first = Math.max(0, Math.min(top, rows.length - page));
  return rows.slice(first, first + page).map((r, i) => {
    const c = style(r);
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

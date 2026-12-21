import type { EventEmitter } from "node:events";
import { useEffect, useRef, useState } from "react";
import { Box, Text, render, useApp, useInput, usePaste, useStdin, useStdout } from "ink";
import TextInput from "ink-text-input";
import { fmtAge, markSeen, snapshot, type DisplayState, type Row } from "./status.js";
import { attachSession, createPrefixFilter } from "./attach.js";
import { DirPicker } from "./dirpicker.js";
import fs from "node:fs";
import path from "node:path";
import { readConfig, writeConfig } from "./config.js";
import { USAGE_DIR } from "./paths.js";
import { handoffPolicyFor } from "./policy.js";
import { defaultClaudeDir } from "./accounts.js";
import { fmtLeft, fmtPct, fmtTok, fmtUsd } from "./usage/format.js";
import { limitAccounts, limitStatus, type Live } from "./usage/limits.js";
import { Lines, type Line } from "./usage/lines.js";
import { LOGO, LOGO_HEIGHT, LOGO_WIDTH, WORDMARK } from "./logo.js";
import { PipelineTab } from "./pipeline/tab.js";
import { buildReport, type Report } from "./usage/report.js";
import { dayKey } from "./usage/scan.js";
import { saveSummary } from "./usage/commands.js";
import { readSummary } from "./usage/statusline.js";
import { installedPlugins, mcpServers, measureProfile, readMeasure, saveMeasure, type Measured } from "./usage/profile.js";
import { endHandoff, estimateHandoff, finishHandoff, prepareHandoff } from "./handoff.js";
import {
  PERIODS, TABS, diagramLines, economyLines, handoffLines, metricsLines, optimizations, profileLines, tabBar, type ProfileItem, type Tab,
} from "./usage/views.js";
import {
  capturePane, cleanStale, createSession, forgetSession, killSession, liveSessions, moveSession, cloneSession, openInput, pasteInto, readAccounts, renameSession, readFolded,
  readGroups, removeGroup, writeFolded, resumeSession, sendPrompt, setGroup, validName, type Agent, type Group,
} from "./sessions.js";

const COLOR: Record<DisplayState, string> = {
  working: "yellow", waiting: "red", idle: "green", starting: "cyan", dead: "red", ended: "gray", "stale?": "magenta",
};
/** Idle with a reply nobody has looked at yet. */
const UNREAD = "greenBright";
const colorOf = (r: Row) => (r.unread ? UNREAD : COLOR[r.state]);
const stateOf = (r: Row) => (r.unread ? "unread" : r.state);

type Mode =
  | { kind: "list" }
  | { kind: "new-name"; then: "dir" | "id"; group: string | null }
  | { kind: "new-dir"; name: string; group: string | null }
  | { kind: "new-id"; name: string; group: string | null }
  | { kind: "group-name" }
  | { kind: "group-dir"; name: string }
  | { kind: "group-notify"; name: string; dir: string }
  | { kind: "move"; name: string; to: number }
  | { kind: "keys"; name: string }
  | { kind: "send"; name: string }
  | { kind: "rename"; name: string }
  | { kind: "clone"; name: string }
  | { kind: "confirm"; question: string; run: () => void | Promise<void> }
  | { kind: "handoff"; name: string; phase: "ask" | "writing" | "review" | "clearing"; doc: string | null; model: string | null; switchTo: string | null }
  | { kind: "profile"; group: string; items: ProfileItem[]; sel: number; measuring: boolean }
  | { kind: "diagram"; name: string; files: string[]; idx: number; top: number; left: number; full: boolean };

interface Action { attach: string }

/** A line of the session list: a group header, a session (indented under its group), or a label. */
type Item =
  | { kind: "group"; name: string; count: number; folded: boolean }
  | { kind: "session"; row: Row; indent: boolean }
  | { kind: "label"; text: string };

const keyOfItem = (it: Item) => (it.kind === "group" ? `g:${it.name}` : it.kind === "session" ? `s:${it.row.name}` : "");

const snap = () => snapshot(liveSessions());
const home = (p: string) => {
  const h = process.env.HOME;
  return h && (p === h || p.startsWith(h + "/")) ? "~" + p.slice(h.length) : p;
};

function useTick<T>(read: () => T, ms = 1000): [T, () => void] {
  const [v, setV] = useState(read);
  useEffect(() => {
    const t = setInterval(() => setV(read()), ms);
    return () => clearInterval(t);
  }, []);
  return [v, () => setV(read())];
}

function useSize() {
  const stdout = useStdout().stdout as NodeJS.WriteStream;
  const get = () => ({ cols: stdout.columns ?? 100, rows: stdout.rows ?? 30 });
  const [size, setSize] = useState(get);
  useEffect(() => {
    const onResize = () => setSize(get());
    stdout.on("resize", onResize);
    return () => void stdout.off("resize", onResize);
  }, []);
  return size;
}

/** What the status line last recorded for each session (context, cost, model). */
function readLives(): Map<string, Live> {
  const out = new Map<string, Live>();
  const dir = path.join(USAGE_DIR, "live");
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const l = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as Live;
        out.set(f.slice(0, -5), l);
      } catch {
        // being written
      }
    }
  } catch {
    // none yet
  }
  return out;
}

/** What the economy hooks have done so far (cuts, re-read warnings). */
function readEconomyEvents(): { trims: number; trimmedChars: number; rereads: number } {
  const out = { trims: 0, trimmedChars: 0, rereads: 0 };
  try {
    for (const l of fs.readFileSync(path.join(USAGE_DIR, "economy.jsonl"), "utf8").split("\n")) {
      if (!l) continue;
      const e = JSON.parse(l) as { kind: string; chars?: number };
      if (e.kind === "trim") { out.trims++; out.trimmedChars += e.chars ?? 0; }
      if (e.kind === "reread") out.rereads++;
    }
  } catch {
    // none yet
  }
  return out;
}

/** The diagrams under the session's docs/diagrams, newest first. */
function listDiagrams(cwd: string): string[] {
  const dir = path.join(cwd, "docs", "diagrams");
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => path.join(dir, f));
    return files.map((f) => [f, fs.statSync(f).mtimeMs] as const).sort((a, b) => b[1] - a[1]).map(([f]) => f);
  } catch {
    return [];
  }
}

function readText(file: string | undefined): string | null {
  if (!file) return null;
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function exportCsv(r: Report): string {
  const file = path.resolve(`clamux-usage-${r.days[0]?.date ?? "today"}.csv`);
  const rows = ["date,active_min,conversations,requests,tokens,output_tokens,cache_pct,peak_5h_pct,cost_usd"];
  for (const d of r.days) {
    rows.push([d.date, Math.round(d.activeS / 60), d.sessions, d.requests, d.tokens, d.out, d.cachePct.toFixed(1), d.peak5h ?? "", d.cost.toFixed(4)].join(","));
  }
  fs.writeFileSync(file, rows.join("\n") + "\n");
  return file;
}

// Survive attach/detach, which re-renders the app.
let remembered: string | undefined;
let rememberedTab: Tab = "sessions";

function App({ onAction }: { onAction: (a: Action) => void }) {
  const { exit } = useApp();
  const { cols, rows: termRows } = useSize();
  const [rows, refreshRows] = useTick<Row[]>(snap);
  const [groups, refreshGroups] = useTick<Record<string, Group>>(readGroups);
  const refresh = () => { refreshRows(); refreshGroups(); };
  // The selected list line: "s:<session>" or "g:<group>".
  const [selKey, setSelKey] = useState<string | undefined>(remembered);
  useEffect(() => { remembered = selKey; }, [selKey]);
  // Folded groups are saved, so the dashboard reopens the way it was left.
  const [folded, setFolded] = useState(readFolded);
  const toggleFold = (g: string) => setFolded((f) => {
    const n = new Set(f);
    if (n.has(g)) n.delete(g); else n.add(g);
    try { writeFolded(n); } catch { /* the fold still works for this run */ }
    return n;
  });
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const nextAgent = (a: Agent): Agent => a === "claude" ? "codex" : a === "codex" ? "agy" : "claude";
  const [newAgent, setNewAgent] = useState<Agent>("claude");
  // The Claude Code account a new session runs under; null is the default login.
  const [newAccount, setNewAccount] = useState<string | null>(null);
  const [accounts] = useTick(readAccounts);
  const accountNames = Object.keys(accounts).sort();
  const availableAccounts = accountNames.filter(n => (accounts[n]?.agent ?? "claude") === newAgent);
  const selectedAccount = newAccount && availableAccounts.includes(newAccount) ? newAccount : null;
  const [input, setInput] = useState("");
  const [msg, setMsg] = useState("");
  // Tabs: sessions (the list), metrics, economy.
  const [tab, setTabState] = useState<Tab>(rememberedTab);
  const [scroll, setScroll] = useState(0);
  const setTab = (t: Tab) => { rememberedTab = t; setTabState(t); setScroll(0); };
  const [period, setPeriod] = useState(1);
  const [acctFilter, setAcctFilter] = useState<string | null>(null);
  const [groupFilter, setGroupFilter] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(false);
  const [quota, setQuota] = useState<{ account: string | null; text: string } | null>(null);
  const [reportTick, setReportTick] = useState(0);
  const [mSel, setMSel] = useState(0);
  const [eSel, setESel] = useState(0);
  // The pipeline tab has a field or prompt open: Tab and q are its keys then.
  const pipeBusy = useRef(false);
  const [lives] = useTick(readLives, 2000);
  const [cfg, refreshCfg] = useTick(readConfig, 3000);
  const [summary] = useTick(readSummary, 5000);
  const [limits] = useTick(() => limitAccounts().map((a) => limitStatus(a)).filter((l) => l !== null), 5000);
  const [measured, setMeasured] = useState<Measured[] | null>(() => readMeasure(defaultClaudeDir())?.items ?? null);
  useEffect(() => {
    if (tab === "sessions" || tab === "pipeline") return;
    let cancelled = false;
    setLoading(true);
    // Deferred so the tab is drawn first: the first scan of a large history takes a moment.
    const t = setTimeout(() => {
      try {
        const r = buildReport({ period, account: acctFilter, group: groupFilter });
        if (!cancelled) setReport(r);
        if (!acctFilter && !groupFilter) saveSummary(r);
      } catch (e) {
        if (!cancelled) setMsg(`could not read the usage history: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (!cancelled) setLoading(false);
    }, 30);
    const again = setTimeout(() => setReportTick((n) => n + 1), 30_000);
    return () => { cancelled = true; clearTimeout(t); clearTimeout(again); };
  }, [tab, period, acctFilter, groupFilter, reportTick]);
  // Ink keeps the raw key sequences on an internal emitter; key passthrough forwards them byte for byte.
  const keyEvents = (useStdin() as ReturnType<typeof useStdin> & { internal_eventEmitter?: EventEmitter })
    .internal_eventEmitter;

  const groupNames = Object.keys(groups).sort((a, b) => a.localeCompare(b));
  const items: Item[] = [];
  for (const g of groupNames) {
    const members = rows.filter((r) => r.group === g);
    items.push({ kind: "group", name: g, count: members.length, folded: folded.has(g) });
    if (!folded.has(g)) items.push(...members.map((row) => ({ kind: "session", row, indent: true }) as const));
  }
  const loose = rows.filter((r) => !r.group || !groups[r.group]);
  if (groupNames.length && loose.length) items.push({ kind: "label", text: "no group" });
  items.push(...loose.map((row) => ({ kind: "session", row, indent: false }) as const));
  const pickable = items.map((it, i) => (it.kind === "label" ? -1 : i)).filter((i) => i >= 0);

  const found = items.findIndex((it) => it.kind !== "label" && keyOfItem(it) === selKey);
  // When the selected line goes away (deleted, cleaned up, moved out of view), stay at the same place in the
  // list: the line that took its spot, or the one before it if it was the last.
  const lastIdx = useRef(0);
  const idx = found >= 0
    ? found
    : (pickable.find((i) => i >= lastIdx.current) ?? pickable[pickable.length - 1] ?? -1);
  lastIdx.current = Math.max(0, idx);
  useEffect(() => {
    if (found < 0 && idx >= 0) setSelKey(keyOfItem(items[idx] as Item));
  }, [found, idx]);
  const cur = items[idx];
  const sel = cur?.kind === "session" ? cur.row : undefined;
  const selGroup = cur?.kind === "group" ? cur.name : undefined;
  /** The group new sessions go to: the selected group, or the selected session's. */
  const ctxGroup = selGroup ?? (sel?.group && groups[sel.group] ? sel.group : null);
  const setSelName = (name: string) => setSelKey(`s:${name}`);
  const [shown, setShown] = useState("");
  const previewName = sel?.live ? sel.name : undefined;
  // The preview shows its screen, so the reply is no longer news.
  useEffect(() => { if (sel?.unread) { markSeen(sel.name); refreshRows(); } }, [sel?.name, sel?.unread]);
  useEffect(() => {
    const read = () => setShown(previewName ? capturePane(previewName) : "");
    read();
    const t = setInterval(read, mode.kind === "keys" ? 150 : 1000); // typing wants a live preview
    return () => clearInterval(t);
  }, [previewName, mode.kind]);

  const counts = ([["working", COLOR.working], ["waiting", COLOR.waiting], ["unread", UNREAD], ["idle", COLOR.idle]] as const)
    .map(([s, c]) => [s, c, rows.filter((r) => stateOf(r) === s).length] as const)
    .filter(([, , n]) => n > 0);

  const toList = (message = "") => { setMode({ kind: "list" }); setInput(""); setMsg(message); };

  // Key passthrough: every key goes to the session, as if attached, while the dashboard stays on screen.
  // Ctrl-b d stops (as it detaches an attach); Ctrl-b Ctrl-b sends a literal Ctrl-b.
  const keysTo = mode.kind === "keys" ? mode.name : undefined;
  useEffect(() => {
    if (!keysTo) return;
    if (!keyEvents) return toList("key passthrough is not supported by this Ink version");
    let closed = false;
    let channel: { write: (d: string) => void; paste: (d: string) => void; close: () => void } | undefined;
    const queued: string[] = [];
    void openInput(keysTo).then((r) => {
      if (!r.ok) return closed || toList(r.error);
      if (closed) return r.close();
      channel = r;
      for (const d of queued.splice(0)) r.write(d);
    });
    const write = (d: string) => { if (d) (channel ? channel.write(d) : queued.push(d)); };
    const filter = createPrefixFilter();
    const onInput = (data: string) => {
      const { out, detach } = filter(data);
      write(out);
      if (detach) toList(`stopped sending keys to '${keysTo}'`);
    };
    // Pasted text and dropped files arrive whole, and go in as a paste (not as typed keys, where a newline submits).
    const onPaste = (text: string) => { if (channel) channel.paste(text); else queued.push(`\x1b[200~${text}\x1b[201~`); };
    keyEvents.on("input", onInput);
    keyEvents.on("paste", onPaste);
    return () => { closed = true; keyEvents.off("input", onInput); keyEvents.off("paste", onPaste); channel?.close(); };
  }, [keysTo]);
  useEffect(() => {
    if (keysTo && !rows.find((r) => r.name === keysTo)?.live) toList(`'${keysTo}' stopped`);
  }, [keysTo, rows]);

  const move = (d: number) => {
    if (pickable.length === 0) return;
    const at = Math.max(0, pickable.indexOf(idx));
    const next = items[pickable[(at + d + pickable.length) % pickable.length] as number];
    if (next) setSelKey(keyOfItem(next));
  };
  const moveTargets: Array<string | null> = [null, ...groupNames];
  const newSession = (then: "dir" | "id") => {
    setMsg("");
    setNewAgent((ctxGroup && groups[ctxGroup]?.agent) || "claude");
    setNewAccount((ctxGroup && groups[ctxGroup]?.account) || null);
    setMode({ kind: "new-name", then, group: ctxGroup });
  };

  // A paste or a file dropped on the window: into the prompt being typed, or straight into the selected session
  // (as it would be if attached), so you can drop a file and then press i or Enter to go on typing.
  // Bracketed paste is on while this is active, which is how a whole drop is told apart from typing.
  usePaste((text) => {
    if (mode.kind === "send" || mode.kind === "new-name" || mode.kind === "new-id" || mode.kind === "group-name") {
      return setInput((v) => v + (mode.kind === "send" ? text : text.replace(/\s+/g, "")));
    }
    // Only from the sessions tab: on the others the selected session is not on screen (the pipeline tab has its own
    // paste, into its fields).
    if (mode.kind !== "list" || tab !== "sessions" || !sel) return; // in "keys" mode the passthrough forwards it
    if (!sel.live) return setMsg(`'${sel.name}' is not running - nothing pasted`);
    const name = sel.name;
    void pasteInto(name, text).then((r) => setMsg(r.ok ? `pasted into '${name}' - i to keep typing, Enter to attach` : r.error));
  }, { isActive: mode.kind === "keys" || (mode.kind === "list" && tab !== "pipeline") || mode.kind === "send" || mode.kind === "new-name" || mode.kind === "new-id" || mode.kind === "group-name" });

  useInput((ch, key) => {
    if (mode.kind === "keys") return; // everything goes to the session
    if (key.ctrl && ch === "c") return exit();
    if (mode.kind === "new-dir" || mode.kind === "group-dir") return; // the folder picker has the keyboard
    if (mode.kind === "diagram") return diagramKeys(ch, key);
    if (mode.kind === "handoff") return handoffKeys(ch, key);
    if (mode.kind === "profile") return profileKeys(ch, key);
    if (mode.kind === "list" && tab === "pipeline" && pipeBusy.current) return;
    if (mode.kind === "list" && key.tab) return setTab(TABS[(TABS.indexOf(tab) + (key.shift ? TABS.length - 1 : 1)) % TABS.length]!);
    if (mode.kind === "list" && tab === "pipeline") return void (ch === "q" && exit());
    if (mode.kind === "list" && tab !== "sessions") return usageKeys(ch, key);
    if (mode.kind === "list") {
      if (ch === "h" && sel) return openHandoff(sel.name);
      if (ch === "v" && sel) return setMode(openDiagram(sel.name, sel.cwd));
      if (ch === "q") return exit();
      if (key.upArrow || ch === "k") return move(-1);
      if (key.downArrow || ch === "j") return move(1);
      if (key.return && selGroup) return toggleFold(selGroup);
      if (key.return && sel) {
        if (!sel.live) return setMsg(`'${sel.name}' is not running`);
        onAction({ attach: sel.name });
        return exit();
      }
      if (ch === "n") return newSession("dir");
      if (ch === "u") return newSession("id");
      if (ch === "g") { setMsg(""); setNewAgent("claude"); return setMode({ kind: "group-name" }); }
      if (ch === "e" && ctxGroup) {
        setMsg(""); setNewAgent(groups[ctxGroup]?.agent ?? "claude");
        return setMode({ kind: "group-dir", name: ctxGroup });
      }
      if (ch === "m" && sel) {
        if (!groupNames.length) return setMsg("no groups yet - press g to create one");
        setMsg(""); return setMode({ kind: "move", name: sel.name, to: Math.max(0, moveTargets.indexOf(sel.group)) });
      }
      if (ch === "d" && selGroup) {
        const g = selGroup;
        return setMode({
          kind: "confirm", question: `Delete group '${g}'? Its sessions stay, without a group.`,
          run: () => { const r = removeGroup(g); toList(r.ok ? `deleted group '${g}'` : r.error); refresh(); },
        });
      }
      if (ch === "i" && sel) {
        if (!sel.live) return setMsg(`'${sel.name}' is not running`);
        setMsg(""); return setMode({ kind: "keys", name: sel.name });
      }
      if (ch === "C" && sel) {
        if (sel.agent === "agy") return setMsg("agy sessions cannot be cloned");
        setMsg(""); setInput(""); return setMode({ kind: "clone", name: sel.name });
      }
      if (ch === "," && sel) { // tmux's rename key
        setMsg(""); setInput(sel.name); return setMode({ kind: "rename", name: sel.name });
      }
      if (ch === "s" && sel) {
        if (!sel.live) return setMsg(`'${sel.name}' is not running`);
        setMsg(""); return setMode({ kind: "send", name: sel.name });
      }
      if (ch === "x" && sel?.live) {
        const name = sel.name;
        return setMode({
          kind: "confirm", question: `Kill '${name}'?`,
          run: async () => { const r = await killSession(name); toList(r.ok ? `killed '${name}'` : r.error); refresh(); },
        });
      }
      if (ch === "r" && sel) {
        if (sel.live) return setMsg(`'${sel.name}' is already running`);
        if (!sel.resumable) return setMsg(`'${sel.name}' has no saved record`);
        const name = sel.name;
        setMsg(`resuming '${name}'...`);
        void resumeSession(name).then((r) => {
          setMsg(r.ok ? `resumed '${name}'${r.resumed ? "" : " (fresh: no conversation recorded)"} - Enter to attach` : r.error);
          refresh();
        });
        return;
      }
      if (ch === "d" && sel) {
        const { name, live } = sel;
        return setMode({
          kind: "confirm", question: live ? `Kill and delete '${name}'?` : `Delete '${name}' and its saved record?`,
          run: async () => {
            const k = live ? await killSession(name) : { ok: true as const };
            const r = k.ok ? forgetSession(name) : k;
            toList(r.ok ? `deleted '${name}'` : r.error); refresh();
          },
        });
      }
      if (ch === "c") {
        const stale = cleanStale(); refresh();
        return setMsg(`removed ${stale.length} stale entr${stale.length === 1 ? "y" : "ies"}`);
      }
    } else if (mode.kind === "confirm") {
      if (ch === "y") void mode.run();
      else if (ch === "n" || key.escape) toList("cancelled");
    } else if (mode.kind === "group-notify") {
      if (ch !== "y" && ch !== "n") return key.escape ? toList("cancelled") : undefined;
      const r = setGroup(mode.name, { dir: mode.dir, notify: ch === "y", agent: newAgent });
      if (r.ok) setSelKey(`g:${mode.name}`);
      toList(r.ok ? `saved group '${mode.name}' - new sessions in it start in ${home(mode.dir)}` : r.error);
      refresh();
    } else if (mode.kind === "move") {
      const n = moveTargets.length;
      if (key.upArrow || key.leftArrow) return setMode({ ...mode, to: (mode.to - 1 + n) % n });
      if (key.downArrow || key.rightArrow || key.tab) return setMode({ ...mode, to: (mode.to + 1) % n });
      if (key.escape) return toList("cancelled");
      if (key.return) {
        const to = moveTargets[mode.to] ?? null;
        const r = moveSession(mode.name, to);
        toList(r.ok ? (to ? `moved '${mode.name}' to '${to}'` : `took '${mode.name}' out of its group`) : r.error);
        refresh();
      }
    } else {
      if (key.tab && (mode.kind === "new-name" || mode.kind === "new-id")) {
        setNewAgent(nextAgent);
      } else if ((key.upArrow || key.downArrow) && (mode.kind === "new-name" || mode.kind === "new-id") && availableAccounts.length) {
        const choices = [null, ...availableAccounts];
        const at = Math.max(0, choices.indexOf(selectedAccount));
        setNewAccount(choices[(at + (key.upArrow ? -1 : 1) + choices.length) % choices.length] ?? null);
      } else if (key.escape) {
        toList("cancelled");
      }
    }
  });

  type Key = Parameters<Parameters<typeof useInput>[0]>[1];
  const liveRows = rows.filter((r) => r.live);
  const viewH = Math.max(3, termRows - 5);

  const openDiagram = (name: string, cwd: string): Mode => ({ kind: "diagram", name, files: listDiagrams(cwd), idx: 0, top: 0, left: 0, full: false });
  // Set while drawing: how far the diagram on screen can scroll.
  const diagMax = useRef({ top: 0, left: 0, page: 10 });
  const diagramKeys = (ch: string, key: Key) => {
    if (mode.kind !== "diagram") return;
    if (key.escape || ch === "q" || ch === "v") return toList();
    const m = diagMax.current;
    const clamp = (top: number, left: number) => setMode({ ...mode, top: Math.max(0, Math.min(m.top, top)), left: Math.max(0, Math.min(m.left, left)) });
    if (key.upArrow || ch === "k") return clamp(mode.top - 1, mode.left);
    if (key.downArrow || ch === "j") return clamp(mode.top + 1, mode.left);
    if (key.pageUp || ch === "K") return clamp(mode.top - m.page, mode.left);
    if (key.pageDown || ch === "J" || ch === " ") return clamp(mode.top + m.page, mode.left);
    if (key.leftArrow || ch === "h") return clamp(mode.top, mode.left - 8);
    if (key.rightArrow || ch === "l") return clamp(mode.top, mode.left + 8);
    if (ch === "g" || key.home) return clamp(0, 0);
    if (ch === "G" || key.end) return clamp(m.top, mode.left);
    if (ch === "f" || key.return) return setMode({ ...mode, full: !mode.full, top: 0, left: 0 });
    // [ older, ] newer
    if ((ch === "[" || ch === "]") && mode.files.length > 1) {
      const idx = Math.max(0, Math.min(mode.files.length - 1, mode.idx + (ch === "[" ? 1 : -1)));
      return setMode({ ...mode, idx, top: 0, left: 0 });
    }
  };

  const openHandoff = (name: string) => {
    const row = rows.find((r) => r.name === name);
    if (!row?.live) return setMsg(`'${name}' is not running`);
    if (row.state !== "idle") return setMsg(`'${name}' is ${row.state}: a handoff happens between turns`);
    const pol = handoffPolicyFor(row.group);
    setMsg("");
    setMode({ kind: "handoff", name, phase: "ask", doc: null, model: null, switchTo: pol.model ?? (row.agent === "claude" ? "sonnet" : null) });
  };

  const handoffKeys = (ch: string, key: Key) => {
    if (mode.kind !== "handoff") return;
    const name = mode.name;
    if (mode.phase === "ask") {
      if (key.escape || ch === "n" || ch === "q") return toList("handoff: not now");
      if (ch === "h" || ch === "s") {
        const model = ch === "s" ? mode.switchTo : null;
        setMode({ ...mode, phase: "writing", model });
        void prepareHandoff(name).then((r) => {
          if (!r.ok) return toList(r.error);
          setMode({ kind: "handoff", name, phase: "review", doc: r.doc, model, switchTo: null });
        });
      }
      return;
    }
    if (mode.phase === "review") {
      if (ch === "n" || key.escape) {
        endHandoff(name);
        return toList(`kept the conversation; the document stays in ~/.clamux/handoff/${name}`);
      }
      if (ch === "y" || ch === "h") {
        const model = mode.model;
        setMode({ ...mode, phase: "clearing" });
        void finishHandoff(name, { model: model ?? undefined }).then((r) => {
          toList(r.ok ? `handoff done: '${name}' continues on generation ${r.gen}${model ? ` with ${model}` : ""} and is saying where it picks up - the old conversation is kept` : r.error);
          refresh();
        });
      }
    }
  };

  const profileItems = (group: string, measure: Measured[] | null): ProfileItem[] => {
    const g = groups[group];
    const acctDir = (g?.account && readAccounts()[g.account]?.dir) || defaultClaudeDir();
    const tok = (kind: "mcp" | "plugin", n: string) => measure?.find((m) => m.kind === kind && m.name === n);
    const items: ProfileItem[] = mcpServers(acctDir, g?.dir ?? process.cwd()).map((m) => ({
      kind: "mcp", name: m.name, tokens: tok("mcp", m.name)?.tokens ?? null, note: tok("mcp", m.name)?.note ?? "not measured",
      on: !g?.profile?.mcp || g.profile.mcp.includes(m.name),
    }));
    for (const p of installedPlugins(acctDir)) {
      if (!p.enabled) continue;
      items.push({ kind: "plugin", name: p.id, tokens: tok("plugin", p.id)?.tokens ?? null, note: "", on: !g?.profile?.disablePlugins?.includes(p.id) });
    }
    return items;
  };

  const openProfile = (group?: string) => {
    const g = group ?? ctxGroup ?? groupNames[0];
    if (!g) return setMsg("profiles belong to groups: create one first (g on the sessions tab)");
    setMsg("");
    setMode({ kind: "profile", group: g, items: profileItems(g, measured), sel: 0, measuring: false });
  };

  const measureNow = (then?: (m: Measured[]) => void) => {
    setMsg("measuring: starting each MCP server once to read its tool list...");
    const dir = defaultClaudeDir();
    void measureProfile(dir, process.cwd()).then((m) => {
      saveMeasure(dir, process.cwd(), m);
      setMeasured(m);
      setMsg(`measured ${m.length} MCP servers and plugins`);
      then?.(m);
    }).catch((e) => setMsg(`measuring failed: ${e instanceof Error ? e.message : String(e)}`));
  };

  const profileKeys = (ch: string, key: Key) => {
    if (mode.kind !== "profile") return;
    const n = mode.items.length;
    if (key.escape || ch === "q") return toList("profile: cancelled");
    if (key.upArrow || ch === "k") return setMode({ ...mode, sel: n ? (mode.sel - 1 + n) % n : 0 });
    if (key.downArrow || ch === "j") return setMode({ ...mode, sel: n ? (mode.sel + 1) % n : 0 });
    if (key.leftArrow || key.rightArrow) {
      const i = groupNames.indexOf(mode.group);
      const g = groupNames[(i + (key.leftArrow ? groupNames.length - 1 : 1)) % groupNames.length] ?? mode.group;
      return setMode({ ...mode, group: g, items: profileItems(g, measured), sel: 0 });
    }
    if (ch === " ") return setMode({ ...mode, items: mode.items.map((x, i) => (i === mode.sel ? { ...x, on: !x.on } : x)) });
    if (ch === "a") return setMode({ ...mode, items: mode.items.map((x) => ({ ...x, on: true })) });
    if (ch === "m") {
      setMode({ ...mode, measuring: true });
      const g = mode.group;
      return measureNow((m) => setMode({ kind: "profile", group: g, items: profileItems(g, m).map((x) => ({ ...x, on: mode.items.find((y) => y.kind === x.kind && y.name === x.name)?.on ?? x.on })), sel: mode.sel, measuring: false }));
    }
    if (key.return) {
      const mcp = mode.items.filter((x) => x.kind === "mcp");
      const allMcp = mcp.every((x) => x.on);
      const r = setGroup(mode.group, {
        profile: { mcp: allMcp ? undefined : mcp.filter((x) => x.on).map((x) => x.name), disablePlugins: mode.items.filter((x) => x.kind === "plugin" && !x.on).map((x) => x.name) },
      });
      toList(r.ok ? `saved the context profile of '${mode.group}' - it applies to new sessions and the next start or handoff` : r.error);
      return refresh();
    }
  };

  const opts = report ? optimizations(report, cfg, groups) : [];
  const usageKeys = (ch: string, key: Key) => {
    if (ch === "q") return exit();
    if (ch === "r") { setMsg("refreshing..."); return setReportTick((n) => n + 1); }
    if (key.leftArrow || key.rightArrow) {
      const i = PERIODS.indexOf(period);
      return setPeriod(PERIODS[Math.max(0, Math.min(PERIODS.length - 1, i + (key.leftArrow ? -1 : 1)))] ?? 1);
    }
    if (ch === "a") {
      const all = [null, "default", ...accountNames];
      return setAcctFilter(all[(all.indexOf(acctFilter) + 1) % all.length] ?? null);
    }
    if (key.pageDown || ch === "J") return setScroll((v) => v + Math.max(1, viewH - 2));
    if (key.pageUp || ch === "K") return setScroll((v) => Math.max(0, v - Math.max(1, viewH - 2)));
    if (ch === "j") return setScroll((v) => v + 1);
    if (ch === "k") return setScroll((v) => Math.max(0, v - 1));
    if (tab === "metrics") {
      if (ch === "u") {
        setScroll(0);
        setQuota({ account: acctFilter, text: "Checking quotas..." });
        void import("./usage/quota.js").then(async ({ agyQuota }) =>
          setQuota({ account: acctFilter, text: await agyQuota(acctFilter) }));
        return;
      }
      if (ch === "g") {
        const all = [null, ...groupNames];
        return setGroupFilter(all[(all.indexOf(groupFilter) + 1) % all.length] ?? null);
      }
      const n = liveRows.length;
      if (key.upArrow) return setMSel((v) => (n ? (v - 1 + n) % n : 0));
      if (key.downArrow) return setMSel((v) => (n ? (v + 1) % n : 0));
      const cur = liveRows[Math.min(mSel, n - 1)];
      if (key.return && cur) { onAction({ attach: cur.name }); return exit(); }
      if (ch === "h" && cur) return openHandoff(cur.name);
      if (ch === "v" && cur) return setMode(openDiagram(cur.name, cur.cwd));
      if (ch === "e" && report) {
        try { return setMsg(`exported ${exportCsv(report)}`); } catch (e) { return setMsg(e instanceof Error ? e.message : String(e)); }
      }
      return;
    }
    // economy
    const n = opts.length;
    if (key.upArrow) return setESel((v) => (n ? (v - 1 + n) % n : 0));
    if (key.downArrow) return setESel((v) => (n ? (v + 1) % n : 0));
    if (ch === "p") return openProfile();
    if (ch === "m") return measureNow();
    const o = opts[eSel];
    if ((ch === " " || key.return) && o) {
      const h = cfg.handoff ?? {};
      const eco = cfg.economy ?? {};
      if (o.key === "handoff") {
        const next = h.mode === "auto" ? "off" : h.mode === "off" ? "suggest" : "auto";
        writeConfig({ handoff: { ...h, mode: next } });
        setMsg(`handoff for sessions without a group policy: ${next === "auto" ? "automatic" : next}`);
      } else if (o.key === "idle") {
        writeConfig({ handoff: { ...h, idle: !h.idle } });
        setMsg(`handoff after >5 min idle: ${h.idle ? "off" : "on"}`);
      } else if (o.key === "reread") {
        writeConfig({ economy: { ...eco, rereadWarn: eco.rereadWarn === false } });
        setMsg(`re-read warnings: ${eco.rereadWarn === false ? "on" : "off"} (new turns pick it up at once)`);
      } else if (o.key === "trim") {
        writeConfig({ economy: { ...eco, trimBash: !eco.trimBash } });
        setMsg(`cutting long Bash output: ${eco.trimBash ? "off" : "on"}`);
      } else if (o.key === "profile") return openProfile();
      else setMsg(o.action);
      refreshCfg();
    }
  };

  const start = async (name: string, group: string | null, dir: string | undefined, sessionId?: string) => {
    setMsg(`starting '${name}' (${newAgent})...`);
    const notify = (group ? groups[group]?.notify : undefined) ?? true;
    const account = selectedAccount ?? ""; // "" picks the default login over the group's
    const r = await createSession(name, dir, { notify, agent: newAgent, sessionId, group: group ?? undefined, account });
    if (r.ok) setSelName(name);
    toList(r.ok ? `started '${name}' (${newAgent}) - Enter to attach` : r.error);
    refresh();
  };

  const submit = async (value: string) => {
    const v = value.trim();
    if (mode.kind === "new-name") {
      if (!validName(v)) return setMsg("name: letters, digits, - and _ only");
      setInput(""); setMsg("");
      const { group } = mode;
      return setMode(mode.then === "id" ? { kind: "new-id", name: v, group } : { kind: "new-dir", name: v, group });
    }
    if (mode.kind === "new-id") {
      if (!v) return setMsg("paste the session id");
      return start(mode.name, mode.group, undefined, v);
    }
    if (mode.kind === "group-name") {
      if (!validName(v)) return setMsg("group name: letters, digits, - and _ only");
      if (groups[v]) return setMsg(`group '${v}' already exists - select it and press e to edit it`);
      setInput(""); setMsg("");
      return setMode({ kind: "group-dir", name: v });
    }
    if (mode.kind === "clone") {
      const from = mode.name;
      setMsg(`cloning '${from}'...`);
      const r = await cloneSession(from, v || undefined);
      if (r.ok) setSelName(r.name);
      toList(r.ok ? (r.forked ? `cloned '${from}' as '${r.name}' - Enter to attach` : `'${from}' had no conversation yet; started '${r.name}' fresh`) : r.error);
      return refresh();
    }
    if (mode.kind === "rename") {
      if (!v || v === mode.name) return toList();
      const from = mode.name;
      const r = await renameSession(from, v);
      if (r.ok) setSelName(v);
      toList(r.ok ? `renamed '${from}' to '${v}'` : r.error);
      return refresh();
    }
    if (mode.kind === "send") {
      if (!v) return toList();
      const row = rows.find((r) => r.name === mode.name);
      const go = async () => { const r = await sendPrompt(mode.name, v); toList(r.ok ? `sent to '${mode.name}'` : r.error); };
      if (row && (row.state === "working" || row.state === "waiting")) {
        return setMode({ kind: "confirm", question: `'${mode.name}' is ${row.state}. Send anyway?`, run: go });
      }
      return go();
    }
  };

  const accountTag = availableAccounts.length ? ` (account: ${selectedAccount ?? "default"})` : "";
  const accountKeys = availableAccounts.length ? ", ↑↓: account" : "";
  const leftW = Math.min(cols >= 140 ? 62 : 48, Math.max(30, Math.floor(cols * 0.38)));
  // Context and cost columns in the list when it is wide enough.
  const wideList = leftW >= 50;
  const selLive = sel ? lives.get(sel.name) : undefined;
  const bodyH = termRows - 4; // header + footer(2) + slack so Ink never fills the whole screen
  const previewLines = Math.max(1, bodyH - 5);
  const lines = shown.split("\n");
  while (lines.length && !lines[lines.length - 1]?.trim()) lines.pop();
  const tail = lines.slice(-previewLines);
  // Keep the selected line inside the visible part of the list.
  const listH = Math.max(1, bodyH - 2);
  const top = Math.max(0, Math.min(idx - Math.floor(listH / 2), items.length - listH));
  const pickerGroup = mode.kind === "new-dir" && mode.group ? groups[mode.group] : undefined;
  const editing = mode.kind === "group-dir" ? groups[mode.name] : undefined;
  const info = selGroup ? groups[selGroup] : undefined;

  // Header: the tabs, then what is running and how much of the limits is used.
  const header: Line = [...tabBar(tab), { t: `${rows.length} session${rows.length === 1 ? "" : "s"}`, dim: true }];
  for (const [st, c, n] of counts) header.push({ t: `  ${n} ${st}`, c });
  for (const l of limits) {
    if (!l || !l.five || l.five.expired) continue;
    const warn = l.five.projected >= 90;
    header.push({ t: "  │ ", dim: true }, { t: `${l.account} 5h ` }, { t: `${fmtPct(l.five.pct)} ↻${fmtLeft(l.five.resetsAt)}`, c: warn ? "yellow" : undefined });
    if (l.seven && !l.seven.expired) header.push({ t: ` week ${fmtPct(l.seven.pct)}`, c: l.seven.projected >= 90 ? "yellow" : undefined });
  }
  if (summary && summary.day === dayKey(Date.now())) header.push({ t: "  │ today ", dim: true }, { t: fmtUsd(summary.todayCost), bold: true });
  const W = Math.max(60, cols - 1);
  let view: Line[] = [];
  if (tab !== "sessions") {
    if (!report) view = [[{ t: loading ? "reading agent transcripts..." : "no data", dim: true }]];
    else if (tab === "metrics") {
      view = metricsLines({
        report: quota?.account === acctFilter ? { ...report, agyQuota: quota.text } : report, rows, lives, cols: W, now: Date.now(), accounts: accountNames, groups: groupNames,
        threshold: (g) => handoffPolicyFor(g).at, sel: Math.min(mSel, Math.max(0, liveRows.length - 1)),
      });
    } else {
      view = economyLines({ report, cols: W, sel: Math.min(eSel, Math.max(0, opts.length - 1)), opts, measure: measured, events: readEconomyEvents() });
    }
  }
  const top2 = Math.max(0, Math.min(scroll, view.length - bodyH));
  let overlay: Line[] | null = null;
  if (mode.kind === "handoff") {
    const l = lives.get(mode.name) ?? null;
    overlay = handoffLines({
      name: mode.name, live: l, threshold: handoffPolicyFor(rows.find((r) => r.name === mode.name)?.group).at,
      est: estimateHandoff(l?.ctx ?? 0, 1500), phase: mode.phase, doc: mode.doc, model: mode.phase === "ask" ? mode.switchTo : mode.model,
      cols: W, rows: termRows,
    });
  } else if (mode.kind === "profile") {
    overlay = profileLines({ group: mode.group, groups: groupNames, items: mode.items, sel: mode.sel, cols: W, measuring: mode.measuring, baseTokens: report?.econ.baseTokens ?? 0 });
  } else if (mode.kind === "diagram") {
    const file = mode.files[mode.idx] ?? null;
    const h = mode.full ? termRows - 2 : bodyH;
    const v = diagramLines({ file, text: readText(file ?? undefined), cols: mode.full ? cols - 1 : W - 2, rows: h, top: mode.top, left: mode.left, index: mode.idx, count: mode.files.length });
    diagMax.current = { top: v.maxTop, left: v.maxLeft, page: Math.max(1, h - 4) };
    overlay = v.lines;
  }
  const diagramFooter = mode.kind === "diagram"
    ? `↑↓ j/k scroll  PgUp/PgDn  ←→ h/l pan  g/G top/end${mode.files.length > 1 ? "  [ ] older/newer" : ""}  f ${mode.full ? "exit full screen" : "full screen"}  esc back`
    : "";
  if (mode.kind === "diagram" && mode.full && overlay) {
    // Full screen: the diagram alone, with one line of keys.
    return (
      <Box flexDirection="column" height={termRows - 1}>
        <Box height={termRows - 2} flexShrink={0} overflow="hidden">
          <Lines lines={overlay.slice(0, termRows - 2)} />
        </Box>
        <Text dimColor wrap="truncate-end">{diagramFooter}</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" height={termRows - 1}>
      <Box height={1} overflow="hidden">
        <Lines lines={[header]} />
      </Box>

      {overlay ? (
        <Box height={bodyH} flexShrink={0} overflow="hidden" paddingX={1}>
          <Lines lines={overlay.slice(0, bodyH)} />
        </Box>
      ) : tab === "pipeline" ? (
        <Box height={bodyH + 1} flexShrink={0} overflow="hidden">
          <PipelineTab
            width={W} height={bodyH + 1} active={mode.kind === "list"}
            onAttach={(name) => { onAction({ attach: name }); exit(); }}
            onBusy={(b) => { pipeBusy.current = b; }}
            onMsg={setMsg}
          />
        </Box>
      ) : tab !== "sessions" ? (
        <Box height={bodyH} flexShrink={0} overflow="hidden" flexDirection="column">
          <Lines lines={view.slice(top2, top2 + bodyH)} />
        </Box>
      ) : (
        <Box height={bodyH} flexShrink={0} overflow="hidden">
          <Box flexDirection="column" width={leftW} flexShrink={0} borderStyle="round" borderColor="gray" paddingX={1} overflow="hidden">
            {items.length === 0 && <Empty width={leftW - 4} height={bodyH - 2} />}
            {items.slice(top, top + listH).map((it, i) => {
              const on = top + i === idx;
              if (it.kind === "label") return <Box key="label" height={1} flexShrink={0}><Text dimColor wrap="truncate-end">  ─ {it.text} ─</Text></Box>;
              if (it.kind === "group") {
                return (
                  <Box key={`g:${it.name}`} height={1} flexShrink={0}>
                    <Box flexShrink={1}><Text color="blue" bold={on} inverse={on} wrap="truncate-end">{it.folded ? "▸" : "▾"} {it.name}</Text></Box>
                    <Box flexShrink={0}><Text dimColor> ({it.count})</Text></Box>
                  </Box>
                );
              }
              const r = it.row;
              return (
                <Box key={r.name} height={1} flexShrink={0}>
                  <Box flexShrink={0}><Text color={colorOf(r)}>{it.indent ? "  " : ""}{on ? "▸" : " "}● </Text></Box>
                  <Box flexGrow={1} flexShrink={1} marginRight={1}>
                    <Text bold={on || r.unread} wrap="truncate-end">{r.name}</Text>
                  </Box>
                  <Box width={9} flexShrink={0}><Text color={colorOf(r)} bold={r.unread} wrap="truncate">{stateOf(r)}</Text></Box>
                {wideList && (() => {
                  const l = r.live ? lives.get(r.name) : undefined;
                  const hot = !!l && l.ctx >= handoffPolicyFor(r.group).at;
                  return (
                    <>
                      <Box width={5} flexShrink={0} justifyContent="flex-end"><Text color={hot ? "yellow" : undefined} dimColor={!hot} wrap="truncate">{l ? fmtPct(l.ctxPct) : "-"}</Text></Box>
                      <Box width={8} flexShrink={0} justifyContent="flex-end"><Text wrap="truncate">{l ? fmtUsd(l.cost) : ""}</Text></Box>
                    </>
                  );
                })()}
                  <Box width={6} flexShrink={0} justifyContent="flex-end"><Text dimColor wrap="truncate">{fmtAge(r.ageS)}</Text></Box>
                </Box>
              );
            })}
          </Box>

          <Box flexDirection="column" flexGrow={1} flexShrink={1} width={0} borderStyle="round" overflow="hidden"
            borderColor={mode.kind === "keys" ? "magenta" : mode.kind === "new-dir" || mode.kind === "group-dir" ? "cyan" : "gray"}
            paddingX={1}>
            {mode.kind === "new-dir" ? (
              <>
                <Text wrap="truncate-end">
                  <Text bold color="cyan">folder for '{mode.name}'</Text>
                  {mode.group ? <Text color="blue">  in {mode.group}</Text> : null}
                  {selectedAccount ? <Text color="magenta">  as {selectedAccount}</Text> : null}
                  <Text dimColor>  [{newAgent}, Tab: switch]</Text>
                </Text>
                <DirPicker
                  key={`new:${mode.name}`}
                  start={pickerGroup?.dir ?? process.cwd()} height={bodyH - 3} active
                  onPick={(dir) => void start(mode.name, mode.group, dir)}
                  onCancel={() => toList("cancelled")}
                  onTab={() => setNewAgent(nextAgent)}
                />
              </>
            ) : mode.kind === "group-dir" ? (
              <>
                <Text wrap="truncate-end">
                  <Text bold color="cyan">default folder for group '{mode.name}'</Text>
                  <Text dimColor>  [{newAgent}, Tab: switch]</Text>
                </Text>
                <DirPicker
                  key={`group:${mode.name}`}
                  start={editing?.dir ?? process.cwd()} height={bodyH - 3} active
                  onPick={(dir) => { setMode({ kind: "group-notify", name: mode.name, dir }); }}
                  onCancel={() => toList("cancelled")}
                  onTab={() => setNewAgent(nextAgent)}
                />
              </>
            ) : selGroup ? (
              <>
                <Text wrap="truncate-end"><Text bold color="blue">group {selGroup}</Text></Text>
                <Text wrap="truncate-end"><Text dimColor>folder   </Text>{info?.dir ? home(info.dir) : "(current directory)"}</Text>
                <Text><Text dimColor>notify   </Text>{info?.notify === false ? "off" : "on"}</Text>
                <Text><Text dimColor>agent    </Text>{info?.agent ?? "claude"}</Text>
                {info?.account ? <Text><Text dimColor>account  </Text><Text color="magenta">{info.account}</Text></Text> : null}
                {info?.args?.length ? <Text wrap="truncate-end"><Text dimColor>args     </Text>{info.args.join(" ")}</Text> : null}
                <Text> </Text>
                <Text dimColor>sessions</Text>
                {rows.filter((r) => r.group === selGroup).map((r) => (
                  <Text key={r.name} wrap="truncate-end">
                    <Text color={colorOf(r)}>● </Text>{r.name}<Text dimColor>  {stateOf(r)}</Text>
                  </Text>
                ))}
                {!rows.some((r) => r.group === selGroup) && <Text dimColor>none yet - press n to start one here</Text>}
              </>
            ) : sel ? (
              <>
                <Text wrap="truncate-end">
                  <Text bold>{sel.name}</Text>
                  {sel.group ? <Text color="blue">  {sel.group}</Text> : null}
                  <Text dimColor>  [{sel.agent}]</Text>
                  {sel.account ? <Text color="magenta">  {sel.account}</Text> : null}
                  <Text color={COLOR[sel.state]}>  {sel.state}</Text>
                  {sel.detail ? <Text dimColor>  {sel.detail}</Text> : null}
                  <Text dimColor>  {home(sel.cwd)}</Text>
                </Text>
                {selLive && sel.live ? (
                <Lines lines={[[
                  { t: `${selLive.model} · ctx `, dim: true },
                  { t: "█".repeat(Math.round(Math.min(100, selLive.ctxPct) / 10)), c: selLive.ctx >= handoffPolicyFor(sel.group).at ? "yellow" : "green" },
                  { t: "░".repeat(10 - Math.round(Math.min(100, selLive.ctxPct) / 10)), dim: true },
                  { t: ` ${fmtPct(selLive.ctxPct)} (${fmtTok(selLive.ctx)})`, c: selLive.ctx >= handoffPolicyFor(sel.group).at ? "yellow" : undefined },
                  { t: ` · ${fmtUsd(selLive.cost)}`, dim: true },
                  ...(selLive.ctx >= handoffPolicyFor(sel.group).at ? [{ t: "  ⇢ h: handoff", c: "yellow" }] : []),
                ]]} />
              ) : <Text> </Text>}
              {sel.live ? (
                  tail.map((l, i) => <Text key={i} wrap="truncate-end">{l || " "}</Text>)
                ) : (
                  <Text dimColor>{sel.resumable ? "session is not running - press r to resume it" : "session is not running"}</Text>
                )}
              </>
            ) : (
              <Text dimColor>nothing selected</Text>
            )}
          </Box>
        </Box>
      )}

      <Box flexDirection="column">
        {mode.kind === "list" && tab !== "sessions" && tab !== "pipeline" && (
          <Text dimColor wrap="truncate-end">
            {tab === "metrics"
              ? "⇥ tabs  ←→ period  a account  u agy quota  g group  ↑↓ session  ⏎ attach  h handoff  v diagram  j/k PgUp/PgDn scroll  e export CSV  r refresh  q quit"
              : "⇥ tabs  ↑↓ choose  space on/off  p context profiles  m measure MCP/plugins  ←→ period  a account  j/k scroll  r refresh  q quit"}
          </Text>
        )}
        {mode.kind === "profile" && <Text dimColor wrap="truncate-end">↑↓ choose  space on/off  ←→ group  m measure  a all on  ⏎ save  esc cancel</Text>}
        {mode.kind === "handoff" && <Text dimColor wrap="truncate-end">{mode.phase === "review" ? "y clear and continue from the document  n keep the conversation" : mode.phase === "ask" ? "h hand off  s hand off and switch model  esc not now" : "working..."}</Text>}
        {mode.kind === "diagram" && <Text dimColor wrap="truncate-end">{diagramFooter}</Text>}
        {mode.kind === "list" && tab === "sessions" && (
          <Text dimColor wrap="truncate-end">
            {selGroup
              ? "↑↓ select  ⏎ fold  n new session here  u new from id  e edit group  d delete group  g new group  q quit"
              : "↑↓ select  ⏎ attach (Ctrl-b d: back)  ⇥ metrics  i keys  n new  u new from id  r resume  s send  h handoff  v diagram  C clone  , rename  x kill  d delete  m move  g new group  c clean  q quit"}
          </Text>
        )}
        {mode.kind === "group-dir" && (
          <Text dimColor wrap="truncate-end">
            pick the folder new sessions in '{mode.name}' start in:  ↑↓ move  ⏎/→ open  ⏎ on ✓ use it  ←/⌫ parent  Tab agent  Esc cancel
          </Text>
        )}
        {mode.kind === "group-notify" && (
          <Text color="cyan">notify when sessions in '{mode.name}' finish or need input? (y/n)</Text>
        )}
        {mode.kind === "move" && (
          <Text wrap="truncate-end">
            <Text color="cyan">move '{mode.name}' to: </Text>
            {moveTargets.map((g, i) => (
              <Text key={g ?? ""} inverse={i === mode.to} color={g ? "blue" : undefined}> {g ?? "(no group)"} </Text>
            ))}
            <Text dimColor>  ←→ choose  ⏎ move  Esc cancel</Text>
          </Text>
        )}
        {mode.kind === "keys" && (
          <Text color="magenta" bold>
            sending every key to '{mode.name}'  ·  Ctrl-b d: back to the dashboard  ·  Ctrl-b Ctrl-b: a literal Ctrl-b
          </Text>
        )}
        {mode.kind === "new-dir" && (
          <Text dimColor wrap="truncate-end">
            ↑↓ move  ⏎/→ open  ⏎ on ✓ use it  ←/⌫ parent  type to filter  Tab agent  Esc cancel
          </Text>
        )}
        {(mode.kind === "new-name" || mode.kind === "new-id" || mode.kind === "send" || mode.kind === "group-name" || mode.kind === "rename" || mode.kind === "clone") && (
          <Box>
            <Text color="cyan">
              {mode.kind === "group-name"
                ? "new group name: "
                : mode.kind === "rename"
                  ? `rename '${mode.name}' to: `
                : mode.kind === "clone"
                  ? `clone '${mode.name}' as (Enter: ${mode.name}-clone): `
                : mode.kind === "new-name"
                  ? `new ${newAgent} session${mode.group ? ` in '${mode.group}'` : ""}${accountTag}${mode.then === "id" ? ", continuing a conversation" : ""} - name (Tab: agent${accountKeys}): `
                  : mode.kind === "new-id"
                    ? `${newAgent === "agy" ? "agy conversation id" : newAgent === "codex" ? "Codex session id (UUID)" : "Claude session id (UUID)"} for '${mode.name}'${accountTag} (Tab: agent${accountKeys}): `
                    : `prompt for '${mode.name}': `}
            </Text>
            <TextInput value={input} onChange={setInput} onSubmit={submit} />
          </Box>
        )}
        {mode.kind === "confirm" && <Text color="yellow" wrap="truncate-end">{mode.question} (y/n)</Text>}
        <Text color="yellow" wrap="truncate-end">{msg || " "}</Text>
      </Box>
    </Box>
  );
}

const ALT_ON = "\x1b[?1049h";
const ALT_OFF = "\x1b[?1049l";

export async function runTui(): Promise<void> {
  for (;;) {
    let action: Action | undefined;
    process.stdout.write(ALT_ON);
    try {
      // Ctrl-c is handled by the app, so key passthrough can send it to the session.
      const app = render(<App onAction={(a) => { action = a; }} />, { exitOnCtrlC: false });
      await app.waitUntilExit();
    } finally {
      process.stdout.write(ALT_OFF);
    }
    if (!action) return;
    await attachSession((action as Action).attach);
  }
}

/** The empty session list: the logo, centered, when there is room for it, and how to start. */
function Empty({ width, height }: { width: number; height: number }) {
  const hint = <Text dimColor>No sessions. Press n to create one, g for a group.</Text>;
  if (width < LOGO_WIDTH || height < LOGO_HEIGHT + 4) return hint;
  return (
    <Box flexDirection="column" alignItems="center" justifyContent="center" height={height}>
      <Box flexDirection="column" marginBottom={1}>
        {LOGO.map((row, y) => (
          <Text key={y}>
            {row.map((c, x) => (c.fg ? <Text key={x} color={c.fg} backgroundColor={c.bg}>{c.ch}</Text> : " "))}
          </Text>
        ))}
      </Box>
      <Text bold>{WORDMARK.map((l, i) => <Text key={i} color={l.color}>{l.ch}</Text>)}</Text>
      <Text dimColor>No sessions yet.</Text>
      <Text dimColor>Press n to create one, g for a group.</Text>
    </Box>
  );
}

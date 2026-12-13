import path from "node:path";
import { WORDMARK } from "../logo.js";
import type { Config } from "../config.js";
import type { Group } from "../groups.js";
import type { Row } from "../status.js";
import { fmtClock, fmtDur, fmtLeft, fmtPct, fmtTok, fmtUsd } from "./format.js";
import type { Live, LimitStatus, WindowStatus } from "./limits.js";
import { B, D, S, box, hbar, meter, side, skip, split, vchart, width, type Line, type Seg } from "./lines.js";
import type { Measured } from "./profile.js";
import type { Report } from "./report.js";

export type Tab = "sessions" | "metrics" | "economy" | "pipeline";
export const TABS: Tab[] = ["sessions", "metrics", "economy", "pipeline"];
export const PERIODS = [1, 7, 14, 30];

/** The tab bar: "clamux  sessions  metrics  economy". */
export function tabBar(tab: Tab): Seg[] {
  const out: Seg[] = [...WORDMARK.map((l) => B(l.ch, l.color)), S("  ")];
  for (const t of TABS) out.push(t === tab ? S(` ${t} `, "magenta", { inv: true, bold: true }) : D(` ${t} `), S(" "));
  return out;
}

const STATE_COLOR: Record<string, string> = { working: "yellow", waiting: "red", idle: "green", starting: "cyan", dead: "red", ended: "gray", "stale?": "magenta" };

function limitRow(label: string, w: WindowStatus | null, mw: number, now: number): Line[] {
  if (!w) return [[S(label.padEnd(11)), D("no data yet")]];
  if (w.expired) return [[S(label.padEnd(11)), D(`reset since last seen (was ${fmtPct(w.pct)})`)]];
  const warn = w.projected >= 90;
  const head: Line = [S(label.padEnd(11)), ...meter(w.pct, w.projected, mw, warn), S(" "), S(fmtPct(w.pct).padStart(4), warn ? "yellow" : undefined),
    D(`  ↻ ${fmtLeft(w.resetsAt, now)}`), ...(w.fullAt === null && w.projected - w.pct >= 1 ? [D(` · proj. ${fmtPct(Math.min(999, w.projected))}`)] : [])];
  const out = [head];
  if (w.fullAt) out.push([S(" ".repeat(11)), S(`▲ at this pace it runs out at ${fmtClock(w.fullAt)}, ${fmtLeft(w.resetsAt, w.fullAt)} before the reset`, "yellow")]);
  return out;
}

export function limitBox(l: LimitStatus, w: number, now: number): Line[] {
  const mw = Math.max(10, Math.min(30, w - 40));
  const age = now - l.updatedAt;
  const lines = [...limitRow("5h window", l.five, mw, now), ...limitRow("week", l.seven, mw, now)];
  lines.push([S("█", "green"), D(" used  "), S("▒", "green", { dim: true }), D(" projected to the reset  │ 100%")]);
  return box(`Limits · ${l.account}`, lines, w, age > 15 * 60_000 ? `seen ${fmtLeft(now, l.updatedAt)} ago` : undefined);
}

function ctxBar(pct: number, warn: boolean, n = 10): Seg[] {
  const f = Math.max(0, Math.min(n, Math.round((pct / 100) * n)));
  return [S("█".repeat(f), warn ? "yellow" : "green"), D("░".repeat(n - f))];
}

export interface MetricsInput {
  report: Report;
  rows: Row[];
  lives: Map<string, Live>;
  cols: number;
  now: number;
  accounts: string[];
  groups: string[];
  threshold: (group: string | null) => number;
  sel: number;
}

/** The metrics tab, as lines `cols` wide. */
export function metricsLines(m: MetricsInput): Line[] {
  const { report: r, cols, now } = m;
  const W = Math.max(60, cols);
  const out: Line[] = [];
  const periodSegs: Seg[] = [];
  for (const p of PERIODS) {
    const label = p === 1 ? "today" : `${p}d`;
    periodSegs.push(p === r.period ? S(` ${label} `, undefined, { inv: true }) : D(` ${label} `));
  }
  out.push([D("period "), ...periodSegs, D(" │ account "), B(r.account ?? "all"), D(" │ group "), B(r.group ?? "all"),
    D(`   ${fmtClock(r.generatedAt)}`)]);
  out.push([]);

  // Limits, two boxes per row when there is room.
  const lim = r.limits;
  if (r.agyQuota) out.push(...box("Antigravity · " + (r.account ?? "default"), r.agyQuota.split(/\r?\n/).map(line => [S(line)]), W));
  if (lim.length === 0) {
    out.push([D("No usage windows recorded yet. Press u to check Antigravity quotas.")]);
  } else {
    const per = W >= 150 ? 2 : 1;
    for (let i = 0; i < lim.length; i += per) {
      const ws = split(W, Math.min(per, lim.length - i));
      out.push(...side(lim.slice(i, i + per).map((l, j) => limitBox(l, ws[j]!, now)), ws));
    }
  }

  const t = r.total;
  const live = m.rows.filter((x) => x.live);
  const counts = (["working", "waiting", "idle"] as const).map((s) => [s, live.filter((x) => (s === "idle" ? x.state === "idle" : x.state === s)).length] as const);
  const span = r.days.slice(0, 14);
  const span14 = span.reduce((a, d) => a + d.cost, 0);
  const activeDays = span.filter((d) => d.cost > 0).length || 1;
  out.push(...box(r.period === 1 ? "Today" : `Last ${r.period} days`, [
    [S("active "), B(fmtDur(t.activeS)), D(` (${r.today.sessions} conversations)`), S("    cost "), B(fmtUsd(t.cost)), D(` (${t.requests} req)`),
      S("    tokens "), B(fmtTok(t.tokens)), D(` (output ${fmtTok(t.out)})`), S("    cache "), B(fmtPct(t.cachePct)), D(` (saved ~${fmtUsd(t.saved)})`)],
    [S("now    "), ...counts.flatMap(([s, n]) => [S(`${n} ${s}`, STATE_COLOR[s]), S("  ")]), S("    14 days "), B(fmtUsd(span14)),
      D(` · ${fmtDur(span.reduce((a, d) => a + d.activeS, 0))} active · ${fmtUsd(span14 / activeDays)}/active day`)],
  ], W));

  if (r.unpricedTokens) out.push([D(`${fmtTok(r.unpricedTokens)} unpriced Codex/agy tokens · ${fmtTok(r.estimatedTokens)} estimated`)]);

  // Cost per day and tokens by hour today.
  {
    const [w1, w2] = split(W, 2);
    const days = span.slice().reverse();
    const cw = Math.max(1, Math.min(4, Math.floor((w1! - 4) / 14) - 1));
    const costChart = vchart(days.map((d) => d.cost), 7, cw, (i) => (i === days.length - 1 ? "greenBright" : "green"));
    const maxCost = Math.max(...days.map((d) => d.cost), 0);
    const labels: Line = [D(days.map((d, i) => (i === days.length - 1 ? "now" : d.date.slice(8))).map((x) => x.padEnd(cw + 1).slice(0, cw + 1)).join(""))];
    const hours = r.hoursToday;
    const hw = Math.max(1, Math.min(3, Math.floor((w2! - 4) / 24) - 1));
    const nowH = new Date(now).getHours();
    const hourChart = vchart(hours, 7, hw, (i) => (i > nowH - 5 && i <= nowH ? "yellow" : "green"));
    const hl: Line = [D(Array.from({ length: 24 }, (_, h) => (h % 6 === 0 ? String(h).padStart(2, "0") + "h" : "")).map((x) => x.padEnd(hw + 1).slice(0, hw + 1)).join(""))];
    out.push(...side([
      box("Cost per day", [[D(`max ${fmtUsd(maxCost)}`)], ...costChart, labels], w1!, "14 days"),
      box("Tokens by hour today", [[D(`max ${fmtTok(Math.max(...hours, 0))}`)], ...hourChart, hl, [D("last 5 hours (the current window, roughly) in yellow")]], w2!),
    ], [w1!, w2!]));
  }

  // Running sessions.
  {
    const head: Line = [D("  session".padEnd(18)), D("group".padEnd(11)), D("account".padEnd(10)), D("state".padEnd(22)), D("model".padEnd(12)), D("context".padEnd(17)), D("cost".padStart(8)), D("  for")];
    const lines: Line[] = [head];
    live.forEach((x, i) => {
      const l = m.lives.get(x.name);
      const th = m.threshold(x.group);
      const warn = !!l && (l.ctx >= th || l.ctxPct >= 80);
      const st = x.unread ? "idle · unread" : x.state === "waiting" ? `waiting ${x.detail}` : x.state === "working" ? `working ${x.detail}` : x.state;
      const on = i === m.sel;
      lines.push([
        S(on ? "▸ " : "  "), B(x.name.padEnd(16).slice(0, 16)), S((x.group ?? "-").padEnd(11).slice(0, 11)), S((x.account ?? "default").padEnd(10).slice(0, 10)),
        S(("● " + st).padEnd(22).slice(0, 22), x.unread ? "greenBright" : STATE_COLOR[x.state]), S((l?.model ?? "-").padEnd(12).slice(0, 12)),
        ...(l && !l.ctxSize ? [D(`${l.estimated ? "~" : ""}${fmtTok(l.ctx)} tokens`.padEnd(17))] : l ? [...ctxBar(l.ctxPct, warn), S(` ${fmtPct(l.ctxPct)}`.padEnd(7), warn ? "yellow" : undefined)] : [D("-".padEnd(17))]),
        S((l && (!l.agent || l.cost) ? fmtUsd(l.cost) : "-").padStart(8)), D("  " + fmtDur(x.ageS)),
      ]);
    });
    if (live.length === 0) lines.push([D("  no sessions running")]);
    out.push(...box("Running sessions", lines, W, "↑↓ choose · v diagram · h handoff"));
  }

  // By project, by model, tools.
  {
    const per = W >= 140 ? 3 : 1;
    const ws = split(W, per);
    const bw = (w: number) => Math.max(6, Math.min(20, w - 34));
    const pw = ws[0]!;
    const projMax = Math.max(...r.byProject.map((p) => p.cost), 0);
    const proj = r.byProject.slice(0, 8).map((p) => [S(p.name.padEnd(20).slice(0, 20)), ...hbar(p.cost, projMax, bw(pw)), S(" " + (p.cost ? fmtUsd(p.cost) : fmtTok(p.tokens) + "t").padStart(7))]);
    const modMax = Math.max(...r.byModel.map((x) => x.cost), 0);
    const mods: Line[] = [];
    for (const x of r.byModel.slice(0, 4)) {
      mods.push([S(x.model.padEnd(12).slice(0, 12)), ...hbar(x.cost, modMax, bw(ws[1] ?? pw)), S(" " + (x.cost ? fmtUsd(x.cost) : "-").padStart(7))]);
      mods.push([D(`            ${fmtTok(x.tokens)} tokens · cache ${fmtPct(x.cachePct)}`)]);
    }
    if (r.subCost > 0) mods.push([D("subagents   "), B(fmtUsd(r.subCost)), D(` · ${fmtPct(t.cost ? (r.subCost / t.cost) * 100 : 0)} of the cost`)]);
    const toolMax = Math.max(...r.tools.map((x) => x.calls), 0);
    const tools = r.tools.slice(0, 8).map((x) => [S(x.name.replace(/^mcp__/, "").padEnd(20).slice(0, 20)), ...hbar(x.calls, toolMax, bw(ws[2] ?? pw)), S(String(x.calls).padStart(6))]);
    const blocks = [
      box("By project", proj.length ? proj : [[D("nothing yet")]], ws[0]!),
      box("By model", mods.length ? mods : [[D("nothing yet")]], ws[1] ?? pw),
      box("Tools", tools.length ? tools : [[D("nothing yet")]], ws[2] ?? pw, "calls"),
    ];
    if (per === 3) out.push(...side(blocks, ws));
    else for (const b of blocks) out.push(...b);
  }

  // When you use it, last 10 days.
  {
    const per = W >= 140 ? 2 : 1;
    const ws = split(W, per);
    const heatMax = Math.max(...r.heat.flat(), 0);
    const shades = ["··", "░░", "▒▒", "▓▓", "██"];
    const heat: Line[] = [[D("      00    03    06    09    12    15    18    21")]];
    const names = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
    r.heat.forEach((row, i) => {
      const day = new Date(now - (6 - i) * 86400_000).getDay();
      heat.push([D((names[day] ?? "").padEnd(6)), ...row.map((v) => {
        const lv = v > 0 && heatMax > 0 ? Math.min(4, 1 + Math.floor((v / heatMax) * 3.999)) : 0;
        return lv ? S(shades[lv]!, "green") : D(shades[0]!);
      })]);
    });
    heat.push([D("less "), ...shades.map((s, i) => (i ? S(s, "green") : D(s))), D(" more")]);
    const table: Line[] = [[D("day          active  conv.   tokens  cache  5h peak     cost")]];
    const active = r.days.filter((d, i) => i === 0 || d.tokens > 0).slice(0, 10);
    for (const d of active) {
      const today = d.date === r.days[0]!.date;
      const peak = d.peak5h === null ? "-" : fmtPct(d.peak5h);
      const row: Line = [
        S(`${d.date.slice(5)}${today ? " today" : ""}`.padEnd(12)), S(fmtDur(d.activeS).padStart(7)), S(String(d.sessions).padStart(7)), S(fmtTok(d.tokens).padStart(9)),
        S((d.tokens ? fmtPct(d.cachePct) : "-").padStart(7)), S(peak.padStart(9), d.peak5h !== null && d.peak5h >= 100 ? "red" : undefined), S(fmtUsd(d.cost).padStart(9)),
      ];
      table.push(today ? row.map((s) => ({ ...s, bold: true })) : row);
    }
    const blocks = [box("When you use it", heat, ws[0]!, "tokens · 7 days"), box("Last 10 active days", table, ws[1] ?? ws[0]!)];
    if (per === 2) out.push(...side(blocks, ws));
    else for (const b of blocks) out.push(...b);
  }

  const att = attention(m);
  if (att.length) out.push(...box("Attention", att, W));
  return out;
}

/** Things worth acting on, derived from the data. */
function attention(m: MetricsInput): Line[] {
  const { report: r, now } = m;
  const out: Line[] = [];
  for (const l of r.limits) {
    if (l.five?.fullAt) out.push([S("▲ ", "yellow"), S(`${l.account}: the 5-hour window runs out at ${fmtClock(l.five.fullAt)}, ${fmtLeft(l.five.resetsAt, l.five.fullAt)} before it resets`)]);
    if (l.seven && !l.seven.expired && l.seven.projected >= 90) out.push([S("▲ ", "yellow"), S(`${l.account}: the weekly limit is projected at ${fmtPct(Math.min(999, l.seven.projected))} by ${new Date(l.seven.resetsAt).toLocaleDateString()}`)]);
  }
  for (const x of m.rows) {
    const l = m.lives.get(x.name);
    if (x.live && l && l.ctx >= m.threshold(x.group)) out.push([S("⇢ ", "yellow"), S(`${x.name} has ${fmtTok(l.ctx)} in context: a handoff (h on the sessions tab) makes its next turns cheaper`)]);
  }
  const top = r.byModel[0];
  if (top && r.total.cost > 0 && r.byModel.length > 1) out.push([S("● ", "green"), S(`${top.model} accounts for ${fmtPct((top.cost / r.total.cost) * 100)} of the cost`)]);
  if (r.econ.rereads > 2) out.push([S("● ", "green"), S(`${r.econ.rereads} reads of a file already read in the same conversation`)]);
  if (r.econ.bigResults > 0) out.push([S("● ", "green"), S(`${r.econ.bigResults} tool results over 5k tokens: each stays in the context and is re-read by every later request`)]);
  void now;
  return out.slice(0, 6);
}

// ---------------------------------------------------------------- economy

export interface Optimization {
  key: "handoff" | "idle" | "profile" | "reread" | "trim" | "skill" | "effort";
  label: string;
  state: string;
  on: boolean;
  /** Estimated saving (fraction of the cost), or null when there is no data for it. */
  saving: number | null;
  /** What Enter/space does, shown at the end of the row. */
  action: string;
}

export function optimizations(r: Report, cfg: Config, groups: Record<string, Group>): Optimization[] {
  const gs = Object.values(groups);
  const hp = cfg.handoff ?? {};
  const eco = cfg.economy ?? {};
  const tool = (re: RegExp) => r.econ.tools.filter((t) => re.test(t.name)).reduce((a, t) => a + t.share, 0) * r.econ.shares.tools;
  const h120 = r.econ.handoff.find((x) => x.threshold === (hp.at ?? 120_000)) ?? r.econ.handoff.find((x) => x.threshold === 120_000);
  const readShare = tool(/^Read$/);
  return [
    {
      key: "handoff", label: `Handoff when a turn ends above ${fmtTok(hp.at ?? 120_000)} tokens`,
      state: hp.mode === "auto" ? "automatic" : hp.mode === "off" ? "off" : "suggest", on: hp.mode !== "off",
      saving: h120 ? h120.saving : null, action: "space: suggest → automatic → off",
    },
    { key: "idle", label: "Handoff when a session sits idle >5 min", state: hp.idle ? "on" : "off", on: hp.idle === true, saving: r.econ.shares.cwIdle, action: "space: on/off" },
    {
      key: "profile", label: "Context profile per group (MCP servers, plugins)",
      state: `${gs.filter((g) => g.profile).length} of ${gs.length} groups`, on: gs.some((g) => g.profile),
      saving: r.econ.shares.base * 0.4, action: "p: edit profiles",
    },
    {
      key: "reread", label: "Warn when a file is read again unchanged", state: eco.rereadWarn === false ? "off" : "on", on: eco.rereadWarn !== false,
      saving: r.econ.reads ? readShare * (r.econ.rereads / r.econ.reads) : null, action: "space: on/off",
    },
    { key: "trim", label: "Cut long Bash output (head + tail, full output in a file)", state: eco.trimBash ? "on" : "off", on: eco.trimBash === true, saving: tool(/^Bash$/) * 0.5, action: "space: on/off" },
    { key: "skill", label: "Delegation reads answers (ask/get_answer), not screens", state: "on", on: true, saving: tool(/clamux__(read_screen|wait_for_session)/), action: "always on (clamux setup)" },
    {
      key: "effort", label: "Lower effort for routine groups", state: `${gs.filter((g) => g.effort && g.effort !== "high" && g.effort !== "xhigh" && g.effort !== "max").length} of ${gs.length} groups`,
      on: gs.some((g) => g.effort === "low" || g.effort === "medium"), saving: null, action: "clamux group set <g> --effort low",
    },
  ];
}

export interface EconomyInput {
  report: Report;
  cols: number;
  sel: number;
  opts: Optimization[];
  measure: Measured[] | null;
  events: { trims: number; trimmedChars: number; rereads: number };
}

export function economyLines(e: EconomyInput): Line[] {
  const { report: r, cols } = e;
  const W = Math.max(60, cols);
  const out: Line[] = [];
  const est = e.opts.filter((o) => o.saving !== null).reduce((a, o) => a + (o.saving ?? 0), 0);
  out.push([S(`account ${r.account ?? "all"}`), D(` · ${r.period === 1 ? "today" : `last ${r.period} days`} · ${r.econ.requests} requests`),
    D(" │ all of it on: "), S(`~${fmtPct(Math.min(0.6, est * 0.8) * 100)} less`, "green"), D(" (estimated)")]);
  out.push([]);

  const sh = r.econ.shares;
  const parts: Array<[string, number, string, string]> = [
    ["fixed context", sh.base, "blue", "system prompt, tools, MCP tool lists, skills, plugins, CLAUDE.md, memory: re-read by every request"],
    ["tool results", sh.tools, "yellow", "what Bash, Read and MCP tools returned and stayed in the context, re-read by later requests"],
    ["conversation", sh.conv, "cyan", "your messages, answers and edits as they pile up"],
    ["cache writes", sh.cw + sh.cwIdle, "magenta", `new content entering the context; ${fmtPct(sh.cwIdle * 100)} is the whole context written again after >5 min idle`],
    ["model output", sh.out, "green", "text, tool arguments and thinking"],
  ];
  const bw = W - 4;
  const stack: Line = [];
  let used = 0;
  parts.forEach(([, v, c], i) => {
    const n = i === parts.length - 1 ? bw - used : Math.round(v * bw);
    used += n;
    if (n > 0) stack.push(S("█".repeat(n), c));
  });
  const legend: Line[] = parts.map(([n, v, c, d]) => [S("■ ", c), B(`${n.padEnd(14)}${fmtPct(v * 100).padStart(5)}`), D("  " + d)]);
  out.push(...box("Where the limit goes", r.econ.total ? [stack, [], ...legend, [], [D("Shares of the cost at API prices (a cache read costs a tenth of input). How a plan weighs them against its limit is not public.")]] : [[D("no requests in this period")]], W, "share of cost"));

  const per = W >= 140 ? 2 : 1;
  const ws = split(W, per);
  const fixed: Line[] = [];
  if (e.measure?.length) {
    const max = Math.max(...e.measure.map((x) => x.tokens ?? 0), 0);
    for (const x of e.measure.slice(0, 10)) {
      fixed.push([S(`${x.kind === "mcp" ? "mcp " : "plugin "}${x.name}`.padEnd(34).slice(0, 34)), ...(x.tokens !== null ? hbar(x.tokens, max, 16, "blue") : [D("".padEnd(16))]),
        S((x.tokens !== null ? fmtTok(x.tokens) : "-").padStart(7)), D(x.tokens === null ? "  " + x.note : "")]);
    }
    fixed.push([D(`total measured ${fmtTok(e.measure.reduce((a, x) => a + (x.tokens ?? 0), 0))} · whole fixed context ~${fmtTok(r.econ.baseTokens)} (first request of a conversation)`)]);
  } else {
    fixed.push([S(`~${fmtTok(r.econ.baseTokens)} tokens`, undefined, { bold: true }), D(" at the start of a typical conversation, re-read by every request")]);
    fixed.push([]);
    fixed.push([D("Press m to measure what each MCP server and plugin adds (starts each server once).")]);
  }
  const toolMax = Math.max(...r.econ.tools.map((t) => t.share), 0);
  const tools: Line[] = [[D("tool".padEnd(30) + "calls".padStart(7) + "   share of re-reads")]];
  for (const t of r.econ.tools.slice(0, 7)) {
    tools.push([S(t.name.replace(/^mcp__/, "").padEnd(30).slice(0, 30)), S(String(t.calls).padStart(7)), S("   "), ...hbar(t.share, toolMax, 14, t.share >= 0.2 ? "yellow" : "green"), S(fmtPct(t.share * 100).padStart(5))]);
  }
  tools.push([]);
  if (r.econ.bigResults) tools.push([S("▲ ", "yellow"), S(`${r.econ.bigResults} results over 5k tokens`)]);
  if (r.econ.rereads) tools.push([S("▲ ", "yellow"), S(`${r.econ.rereads} of ${r.econ.reads} reads were of a file already read`)]);
  if (e.events.trims || e.events.rereads) tools.push([S("✓ ", "green"), D(`so far: ${e.events.trims} outputs cut (${fmtTok(e.events.trimmedChars / 3.5)} tokens), ${e.events.rereads} re-reads flagged`)]);
  const blocks = [box("Fixed context per session", fixed, ws[0]!, "tokens"), box("Tool results that weigh most", tools, ws[1] ?? ws[0]!, "re-read")];
  if (per === 2) out.push(...side(blocks, ws));
  else for (const b of blocks) out.push(...b);

  const rows: Line[] = [[D("     optimization".padEnd(66) + "state".padEnd(18) + "saving est.".padStart(11) + "   action")]];
  e.opts.forEach((o, i) => {
    const on = i === e.sel;
    const row: Line = [
      S(on ? "▸ " : "  "), S(o.on ? "[✓] " : "[ ] ", o.on ? "green" : "gray"), S(o.label.padEnd(61).slice(0, 61)),
      S(o.state.padEnd(18).slice(0, 18), o.on ? "green" : undefined, { dim: !o.on }), B((o.saving === null ? "n/a" : `~${fmtPct(o.saving * 100)}`).padStart(11)), D("   " + o.action),
    ];
    rows.push(on ? row.map((s) => ({ ...s, inv: true })) : row);
  });
  rows.push([]);
  rows.push([D("Estimates from your own transcripts. They overlap (each one shrinks what the others save), so they do not simply add up.")]);
  out.push(...box("Optimizations", rows, W, "estimated with your data"));
  return out;
}

// ---------------------------------------------------------------- profile editor

export interface ProfileItem { kind: "mcp" | "plugin"; name: string; tokens: number | null; note: string; on: boolean }

export function profileLines(p: { group: string; groups: string[]; items: ProfileItem[]; sel: number; cols: number; measuring: boolean; baseTokens: number }): Line[] {
  const W = Math.min(Math.max(60, p.cols), 110);
  const lines: Line[] = [];
  lines.push([D("group  "), ...p.groups.flatMap((g) => [g === p.group ? S(` ${g} `, "blue", { inv: true }) : D(` ${g} `), S(" ")]), D("  ←→ change")]);
  lines.push([]);
  lines.push([B("What the group's sessions load"), D("  (re-read by every request)")]);
  const max = Math.max(...p.items.map((x) => x.tokens ?? 0), 0);
  p.items.forEach((x, i) => {
    const on = i === p.sel;
    const row: Line = [
      S(on ? "▸ " : "  "), S(x.on ? "[✓] " : "[ ] ", x.on ? "green" : "gray"),
      S(`${x.kind === "mcp" ? "mcp" : "plugin"} ${x.name}`.padEnd(42).slice(0, 42), undefined, { dim: !x.on }),
      ...(x.tokens !== null ? hbar(x.tokens, max, 16, x.on ? "green" : "gray") : [D("·".repeat(16))]),
      S((x.tokens !== null ? `${fmtTok(x.tokens)}` : "-").padStart(7)), D("  " + (x.tokens === null ? x.note : "")),
    ];
    lines.push(on ? row.map((s) => ({ ...s, inv: true })) : row);
  });
  if (!p.items.length) lines.push([D("  no MCP servers or plugins configured for this account")]);
  const all = p.items.reduce((a, x) => a + (x.tokens ?? 0), 0);
  const kept = p.items.filter((x) => x.on).reduce((a, x) => a + (x.tokens ?? 0), 0);
  lines.push([]);
  if (all > 0) {
    lines.push([S("measured  "), D("all "), ...hbar(all, all, 20, "gray"), S(` ${fmtTok(all)}   `), S("kept ", "green"), ...hbar(kept, all, 20, "green"), S(` ${fmtTok(kept)}`, "green")]);
    lines.push([S(`−${fmtTok(all - kept)} tokens on every request`, "green"), D(` · fixed context is ~${fmtTok(p.baseTokens)} · applies to new sessions and to the next start or handoff`)]);
  } else {
    lines.push([D(p.measuring ? "measuring (starting each MCP server once)..." : "not measured yet: press m")]);
  }
  lines.push([D("Unmeasured servers (they need a login) still count: their tool lists are in the context too.")]);
  lines.push([]);
  lines.push([S(" space ", "magenta", { inv: true }), S(" on/off   "), S(" m ", "magenta", { inv: true }), S(" measure   "), S(" a ", "magenta", { inv: true }), S(" all on   "),
    S(" ⏎ ", "magenta", { inv: true }), S(" save   "), S(" esc ", "magenta", { inv: true }), S(" cancel")]);
  return box(`context profile · ${p.group}`, lines, W, undefined, "cyan");
}

// ---------------------------------------------------------------- handoff

export function handoffLines(h: {
  name: string; live: Live | null; threshold: number; est: { keep: number; after: number; cost: number; saving: number };
  phase: "ask" | "writing" | "review" | "clearing"; doc: string | null; model: string | null; cols: number; rows: number;
}): Line[] {
  const W = Math.min(Math.max(60, h.cols), 104);
  const lines: Line[] = [];
  const ctx = h.live?.ctx ?? 0;
  const bw = 40;
  lines.push([S("context "), ...ctxBar(h.live?.ctxPct ?? 0, ctx >= h.threshold, 20), S(` ${fmtTok(ctx)}`, ctx >= h.threshold ? "yellow" : undefined),
    D(`  ·  threshold ${fmtTok(h.threshold)}${h.live ? `  ·  ${h.live.model}` : ""}`)]);
  lines.push([]);
  lines.push([D("Every new request re-reads the whole context. Over the next 30 requests:")]);
  const max = Math.max(h.est.keep, 1);
  lines.push([S("  as it is     "), ...hbar(h.est.keep, max, bw, "yellow"), S(` ~${fmtTok(h.est.keep)}`, undefined, { bold: true }), D(" tokens re-read")]);
  lines.push([S("  handoff      "), ...hbar(h.est.after, max, bw, "green"), S(` ~${fmtTok(h.est.after)}`, "green"), D(`  + ~${fmtTok(h.est.cost)} for the handoff itself`)]);
  lines.push([S("  saving       "), S(`≈ ${fmtPct(h.est.saving * 100)} over that stretch`, "green")]);
  lines.push([]);
  if (h.phase === "writing") lines.push([S(`'${h.name}' is writing its handoff document...`, "cyan")]);
  if (h.phase === "clearing") lines.push([S("starting the new conversation...", "cyan")]);
  if (h.phase === "review" && h.doc) {
    const docLines = h.doc.trim().split(/\r?\n/);
    lines.push([B("Handoff document"), D(`  ~${fmtTok(h.doc.length / 3.5)} tokens`)]);
    lines.push([D("┄".repeat(W - 6))]);
    const room = Math.max(4, h.rows - 22);
    for (const l of docLines.slice(0, room)) lines.push([S(l.startsWith("#") ? l : "  " + l, l.startsWith("#") ? "cyan" : undefined)]);
    if (docLines.length > room) lines.push([D(`  ... ${docLines.length - room} more lines`)]);
    lines.push([D("┄".repeat(W - 6))]);
    lines.push([]);
    lines.push([S(" y ", "magenta", { inv: true }), S(" clear and continue from it   "), S(" n ", "magenta", { inv: true }), S(" keep the conversation (the document stays)")]);
  }
  if (h.phase === "ask") {
    lines.push([S(" h ", "magenta", { inv: true }), S(" hand off   "), ...(h.model ? [S(" s ", "magenta", { inv: true }), S(` hand off and continue on ${h.model}   `)] : []),
      S(" esc ", "magenta", { inv: true }), S(" not now")]);
    lines.push([D(`The session writes the document itself; you see it before anything is cleared. Same session name; the old conversation is kept.`)]);
  }
  return box(`handoff · ${h.name}`, lines, W, undefined, "yellow");
}

/**
 * A diagram file as lines to show: every text diagram, the headings, legend and decision; not the Mermaid version,
 * which is for other viewers (a section whose heading names Mermaid, or a ```mermaid block).
 */
export function diagramContent(text: string): Line[] {
  const out: Line[] = [];
  let fence: string | null = null;
  let skipSection = false;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.replace(/\t/g, "    ");
    if (fence !== null) {
      if (l.startsWith("```")) { fence = null; continue; }
      if (fence !== "mermaid" && !skipSection) out.push([S(l)]);
      continue;
    }
    if (l.startsWith("```")) { fence = l.slice(3).trim().toLowerCase(); continue; }
    const h = /^(#{1,6})\s+(.*)$/.exec(l);
    if (h) {
      skipSection = /mermaid/i.test(h[2]!);
      if (skipSection) continue;
      if (out.length && out[out.length - 1]!.length) out.push([]);
      out.push([B(h[2]!.replace(/`/g, ""), h[1]!.length === 1 ? "magenta" : "cyan")]);
      continue;
    }
    if (skipSection) continue;
    if (!l.trim()) { if (out.length && out[out.length - 1]!.length) out.push([]); continue; }
    out.push([D(l.replace(/`/g, ""))]);
  }
  while (out.length && !out[out.length - 1]!.length) out.pop();
  return out;
}

export interface DiagramView { lines: Line[]; maxTop: number; maxLeft: number }

/** The diagram viewer: a box `cols` x `rows` showing the part of the diagram at (top, left). */
export function diagramLines(d: { file: string | null; text: string | null; cols: number; rows: number; top: number; left: number; index: number; count: number }): DiagramView {
  if (!d.file || d.text === null) {
    const lines = box("diagram", [[D("No diagram for this session yet.")], [], [S("Ask for one in the session with "), B("/clamux:diagram"), S(", or turn on the automatic one:")],
      [D("  clamux diagram auto on <session>")]], Math.min(d.cols, 100), undefined, "magenta");
    return { lines, maxTop: 0, maxLeft: 0 };
  }
  const content = diagramContent(d.text);
  const innerW = Math.max(10, d.cols - 4);
  const innerH = Math.max(3, d.rows - 2);
  const widest = Math.max(0, ...content.map(width));
  const maxTop = Math.max(0, content.length - innerH);
  const maxLeft = Math.max(0, widest - innerW);
  const top = Math.min(d.top, maxTop), left = Math.min(d.left, maxLeft);
  const shown = content.slice(top, top + innerH).map((l) => skip(l, left));
  while (shown.length < innerH) shown.push([]);
  const pos: string[] = [];
  if (maxTop) pos.push(`lines ${top + 1}-${Math.min(content.length, top + innerH)} of ${content.length}`);
  if (maxLeft) pos.push(`cols ${left + 1}-${Math.min(widest, left + innerW)} of ${widest}`);
  const title = `diagram · ${path.basename(d.file)}${d.count > 1 ? ` (${d.index + 1}/${d.count})` : ""}`;
  return { lines: box(title, shown, Math.min(d.cols, Math.max(60, widest + 4)), pos.join(" · ") || undefined, "magenta"), maxTop, maxLeft };
}

export { width };

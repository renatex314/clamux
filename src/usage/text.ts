import { bar, fit, fmtClock, fmtDur, fmtLeft, fmtPct, fmtTok, fmtUsd, meterParts, painter } from "./format.js";
import type { Live, LimitStatus, WindowStatus } from "./limits.js";
import type { Report } from "./report.js";

type Paint = ReturnType<typeof painter>;

/** One limit line: "5h window  ███▒▒····  62%  resets in 1h48  ▲ runs out at 17:10". */
export function limitLine(label: string, w: WindowStatus | null, paint: Paint, now: number, width = 30): string {
  if (!w) return `${label.padEnd(11)}${paint.dim("no data yet")}`;
  if (w.expired) return `${label.padEnd(11)}${paint.dim(`reset since the last report (was ${fmtPct(w.pct)})`)}`;
  const warn = w.projected >= 90;
  const m = meterParts(w.pct, w.projected, width);
  const color = warn ? paint.amber : paint.green;
  const meter = color(m.used) + paint.dim(m.proj) + paint.dim(m.rest) + paint.dim("│");
  let tail = paint.dim(`  resets in ${fmtLeft(w.resetsAt, now)}`);
  if (w.fullAt) tail += "  " + paint.amber(`▲ runs out at ${fmtClock(w.fullAt)}, ${fmtLeft(w.resetsAt, w.fullAt)} before the reset`);
  else if (w.projected - w.pct >= 1) tail += paint.dim(` · proj. ${fmtPct(w.projected)}`);
  return `${label.padEnd(11)}${meter} ${(warn ? paint.amber : (s: string) => s)(fmtPct(w.pct).padStart(4))}${tail}`;
}

export function limitLines(l: LimitStatus, paint: Paint, now: number): string[] {
  const age = now - l.updatedAt;
  const head = `${paint.bold("Limits")} ${paint.dim(`· ${l.account}${age > 15 * 60_000 ? ` · last seen ${fmtLeft(now, l.updatedAt)} ago` : ""}`)}`;
  return [head, "  " + limitLine("5h window", l.five, paint, now), "  " + limitLine("week", l.seven, paint, now)];
}

/** `clamux stats`: the metrics view as plain text. */
export function renderStats(r: Report, color: boolean): string {
  const paint = painter(color);
  const out: string[] = [];
  const now = r.generatedAt;
  const scope = [r.account ? `account ${r.account}` : "all accounts", r.group ? `group ${r.group}` : null].filter(Boolean).join(" · ");
  const periodName = r.period === 1 ? "today" : `last ${r.period} days`;
  out.push(`${paint.cyan("clamux")} usage · ${periodName} · ${scope}`);
  out.push("");
  if (r.agyQuota) out.push("Antigravity · " + (r.account ?? "default"), r.agyQuota);
  if (r.limits.length === 0 && !r.agyQuota) {
    out.push(paint.dim("No usage windows recorded yet."));
  }
  for (const l of r.limits) out.push(...limitLines(l, paint, now));
  out.push("");
  const t = r.total;
  out.push(`${paint.bold(r.period === 1 ? "Today" : "Period")}  active ${fmtDur(t.activeS)} · cost ${fmtUsd(t.cost)} (${t.requests} requests) · tokens ${fmtTok(t.tokens)} (output ${fmtTok(t.out)}) · cache ${fmtPct(t.cachePct)}`);
  out.push(paint.dim("Dollar totals use standard API pricing for supported models."));
  if (r.unpricedTokens) out.push(paint.dim(`${fmtTok(r.unpricedTokens)} Codex/agy tokens excluded from dollar totals · ${fmtTok(r.estimatedTokens)} estimated from transcript text`));
  out.push("");
  out.push(paint.bold("Last active days"));
  out.push(paint.dim("day          active  sessions   tokens  cache  5h peak      cost"));
  // Today always, then only days with activity: a row of zeros says nothing.
  for (const d of r.days.filter((x, i) => i === 0 || x.tokens > 0).slice(0, 10)) {
    const label = d.date === r.days[0]!.date ? `${d.date.slice(5)} today` : d.date.slice(5);
    const peak = d.peak5h === null ? "-" : fmtPct(d.peak5h);
    out.push(`${label.padEnd(12)} ${fmtDur(d.activeS).padStart(6)} ${String(d.sessions).padStart(9)} ${fmtTok(d.tokens).padStart(8)} ${(d.tokens ? fmtPct(d.cachePct) : "-").padStart(6)} ${(d.peak5h !== null && d.peak5h >= 100 ? paint.red(peak.padStart(8)) : peak.padStart(8))} ${fmtUsd(d.cost).padStart(9)}`);
  }
  const top = (rows: Array<{ label: string; v: number; note?: string }>, fmt: (v: number) => string) => {
    const max = Math.max(...rows.map((x) => x.v), 0);
    return rows.map((x) => `${fit(x.label, 22)} ${paint.green(bar(x.v, max, 20))} ${fmt(x.v).padStart(7)}${x.note ? paint.dim("  " + x.note) : ""}`);
  };
  out.push("");
  out.push(paint.bold("By project"));
  out.push(...top(r.byProject.slice(0, 8).map((p) => ({ label: p.name, v: p.cost, note: `${fmtTok(p.tokens)} tokens` })), fmtUsd));
  out.push("");
  out.push(paint.bold("By model"));
  out.push(...top(r.byModel.slice(0, 6).map((m) => ({ label: m.model, v: m.cost, note: `${fmtTok(m.tokens)} tokens · cache ${fmtPct(m.cachePct)}` })), fmtUsd));
  if (r.subCost > 0) out.push(paint.dim(`subagents ${fmtUsd(r.subCost)} · ${fmtPct(t.cost ? (r.subCost / t.cost) * 100 : 0)} of the cost`));
  out.push("");
  out.push(paint.bold("Tools"));
  out.push(...top(r.tools.slice(0, 8).map((x) => ({ label: x.name, v: x.calls })), (v) => String(v)));
  out.push("");
  out.push(...renderEconSummary(r, paint));
  return out.join("\n");
}

export function renderEconSummary(r: Report, paint: Paint): string[] {
  const e = r.econ;
  if (!e.total) return [paint.dim("Where the limit goes: no requests in this period.")];
  const s = e.shares;
  const lines = [
    paint.bold("Where the limit goes"),
    `  fixed context    ${fmtPct(s.base * 100).padStart(4)}  ${paint.dim(`system prompt, tools, MCP servers, skills, CLAUDE.md: ~${fmtTok(e.baseTokens)} tokens re-read every request`)}`,
    `  tool results     ${fmtPct(s.tools * 100).padStart(4)}  ${paint.dim("what Bash, Read and MCP tools returned, re-read by the requests after it")}`,
    `  conversation     ${fmtPct(s.conv * 100).padStart(4)}  ${paint.dim("your messages, answers and edits")}`,
    `  cache writes     ${fmtPct((s.cw + s.cwIdle) * 100).padStart(4)}  ${paint.dim(`new content; ${fmtPct(s.cwIdle * 100)} is context written again after >5 min idle`)}`,
    `  model output     ${fmtPct(s.out * 100).padStart(4)}  ${paint.dim("text, tool arguments and thinking")}`,
  ];
  const h = e.handoff.find((x) => x.threshold === 120_000);
  if (h && h.handoffs > 0) lines.push(paint.dim(`  a handoff above 120k tokens would have saved ~${fmtPct(h.saving * 100)} (${h.handoffs} handoffs) · economy tab in the clamux dashboard`));
  return lines;
}

/** The /clamux card shown inside a Claude Code session. */
export function renderCard(opts: {
  me: Live | null; name: string | null; limits: LimitStatus | null; report: Report | null;
  fleet: Array<{ name: string; state: string; detail: string }>; color: boolean; now: number; threshold: number;
}): string {
  const paint = painter(opts.color);
  const out: string[] = [];
  if (opts.limits) out.push(...limitLines(opts.limits, paint, opts.now));
  else out.push(paint.dim("Limits: no data yet (they appear after the first answer, on Pro/Max plans)."));
  out.push("");
  const me = opts.me;
  if (me) {
    out.push(`${paint.bold("This session")} ${paint.dim(`· ${opts.name} · ${me.model}`)}`);
    out.push(`  cost ${fmtUsd(me.cost)} · context ${fmtTok(me.ctx)} of ${fmtTok(me.ctxSize)} (${fmtPct(me.ctxPct)})`);
    if (me.ctx >= opts.threshold) out.push("  " + paint.amber(`⇢ context above ${fmtTok(opts.threshold)}: a handoff would make the next turns cheaper (/clamux:handoff)`));
  } else if (opts.name) {
    out.push(`${paint.bold("This session")} ${paint.dim(`· ${opts.name} · no status line data yet`)}`);
  } else {
    out.push(paint.dim("This session is not a clamux session."));
  }
  if (opts.fleet.length) {
    out.push("");
    const today = opts.report ? ` · today ${fmtUsd(opts.report.today.cost)}` : "";
    out.push(`${paint.bold("Sessions")} ${paint.dim(`· ${opts.fleet.length} running${today}`)}`);
    const col: Record<string, (s: string) => string> = { working: paint.yellow, waiting: paint.red, idle: paint.green, unread: paint.green };
    for (const f of opts.fleet) {
      const c = col[f.state] ?? paint.dim;
      const you = f.name === opts.name ? paint.dim(" · you are here") : "";
      out.push(`  ${c("●")} ${f.name.padEnd(16)} ${c(f.state)}${f.detail ? paint.dim(" · " + f.detail) : ""}${you}`);
    }
  }
  return out.join("\n");
}

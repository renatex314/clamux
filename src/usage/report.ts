import path from "node:path";
import { dailyPeaks, limitAccounts, limitStatus, readOwners, type LimitStatus } from "./limits.js";
import { dayKey, scan, type DayAgg, type FileEntry, type Index } from "./scan.js";

/** Everything the metrics and economy views show, for one period. */
export interface Report {
  agyQuota?: string;
  /** Usage without a matching price table. Excluded from dollar totals. */
  unpricedTokens: number;
  estimatedTokens: number;
  generatedAt: number;
  /** Days covered by the per-project / per-model / per-tool breakdowns (1 = today). */
  period: number;
  account: string | null;
  group: string | null;
  /** The last 14 days, newest first. */
  days: DayRow[];
  today: DayRow;
  /** Totals over the period. */
  total: Totals;
  byProject: Array<{ name: string; cost: number; tokens: number }>;
  byModel: Array<{ model: string; cost: number; tokens: number; cachePct: number }>;
  tools: Array<{ name: string; calls: number }>;
  /** Cost of subagents over the period. */
  subCost: number;
  /** Tokens by weekday (0 = 6 days ago ... 6 = today) and hour, over the last 7 days. */
  heat: number[][];
  /** Tokens by hour today. */
  hoursToday: number[];
  econ: EconReport;
  limits: LimitStatus[];
}

export interface Totals { cost: number; tokens: number; out: number; cachePct: number; activeS: number; requests: number; saved: number }

export interface DayRow extends Totals { date: string; sessions: number; peak5h: number | null }

export interface EconReport {
  total: number;
  shares: { base: number; tools: number; conv: number; cwIdle: number; cw: number; out: number };
  tools: Array<{ name: string; calls: number; reread: number; share: number }>;
  bigResults: number;
  reads: number;
  rereads: number;
  /** Median prompt size of a conversation's first request (the fixed part of every request). */
  baseTokens: number;
  /** Estimated savings (fraction of the period's cost) of a handoff at each threshold. */
  handoff: Array<{ threshold: number; handoffs: number; saving: number }>;
  requests: number;
}

const emptyTotals = (): Totals => ({ cost: 0, tokens: 0, out: 0, cachePct: 0, activeS: 0, requests: 0, saved: 0 });

function addDay(t: Totals & { cr?: number; prompt?: number }, d: DayAgg): void {
  for (const m of Object.values(d.models)) {
    t.cost += m.cost;
    t.tokens += m.input + m.cw + m.cr + m.out;
    t.out += m.out;
    t.requests += m.req;
    t.cr = (t.cr ?? 0) + m.cr;
    if (m.cost) t.saved += m.saved ?? (m.cr * 1.9 / 1e6);
    t.prompt = (t.prompt ?? 0) + m.input + m.cw + m.cr;
  }
  t.activeS += d.activeS;
}

function finish(t: Totals & { cr?: number; prompt?: number }): Totals {
  const { cr = 0, prompt = 0, ...rest } = t;
  return { ...rest, cachePct: prompt ? (cr / prompt) * 100 : 0, saved: t.saved };
}

export interface ReportOptions { period?: number; account?: string | null; group?: string | null; now?: number; index?: Index }

/**
 * Builds the report. `period` is in days (1 = today only). Scans first unless an index is given.
 * The cache "saved" figure is what cache reads would have cost as plain input (about 0.9 of the input price).
 */
export function buildReport(opts: ReportOptions = {}): Report {
  const now = opts.now ?? Date.now();
  const period = Math.max(1, opts.period ?? 1);
  const idx = opts.index ?? scan(now);
  const owners = opts.group ? readOwners() : {};
  const files = Object.entries(idx.files).filter(([, e]) => {
    if (opts.account && e.account !== opts.account) return false;
    if (opts.group) {
      const o = e.sessionId ? owners[e.sessionId] : undefined;
      if (o?.group !== opts.group) return false;
    }
    return true;
  });

  const keys: string[] = [];
  for (let i = 0; i < Math.max(14, period); i++) keys.push(dayKey(now - i * 86400_000));
  const inPeriod = new Set(keys.slice(0, period));
  const last7 = keys.slice(0, 7);

  const dayTotals = new Map<string, Totals & { cr?: number; prompt?: number; sessions: Set<string> }>();
  const total: Totals & { cr?: number; prompt?: number } = emptyTotals();
  const proj = new Map<string, { cost: number; tokens: number }>();
  const models = new Map<string, { cost: number; tokens: number; cr: number; prompt: number }>();
  const tools = new Map<string, number>();
  const heat = last7.map(() => new Array<number>(24).fill(0)).reverse();
  let hoursToday = new Array<number>(24).fill(0);
  let subCost = 0, unpricedTokens = 0, estimatedTokens = 0;
  const econ = { base: 0, tools: new Map<string, number>(), conv: 0, cwIdle: 0, cw: 0, out: 0 };
  let big = 0, reads = 0, rereads = 0;
  const bases: number[] = [];

  for (const [file, e] of files) {
    let touched = false;
    for (const [k, d] of Object.entries(e.days)) {
      const dt = dayTotals.get(k) ?? { ...emptyTotals(), sessions: new Set<string>() };
      addDay(dt, d);
      if (!e.sub) dt.sessions.add(file);
      dayTotals.set(k, dt);
      const wd = last7.indexOf(k);
      if (wd >= 0) d.hours.forEach((v, h) => { const row = heat[6 - wd]; if (row) row[h] = (row[h] ?? 0) + v; });
      if (k === keys[0]) hoursToday = hoursToday.map((v, h) => v + (d.hours[h] ?? 0));
      if (!inPeriod.has(k)) continue;
      touched = true;
      addDay(total, d);
      let dayCost = 0;
      for (const [m, a] of Object.entries(d.models)) {
        unpricedTokens += a.unpriced ?? 0;
        estimatedTokens += a.estimated ?? 0;
        const cur = models.get(m) ?? { cost: 0, tokens: 0, cr: 0, prompt: 0 };
        cur.cost += a.cost; cur.tokens += a.input + a.cw + a.cr + a.out; cur.cr += a.cr; cur.prompt += a.input + a.cw + a.cr;
        models.set(m, cur);
        dayCost += a.cost;
      }
      if (e.sub) subCost += dayCost;
      const pn = projectName(e);
      const p = proj.get(pn) ?? { cost: 0, tokens: 0 };
      p.cost += dayCost;
      for (const a of Object.values(d.models)) p.tokens += a.input + a.cw + a.cr + a.out;
      proj.set(pn, p);
      for (const [t, n] of Object.entries(d.tools)) tools.set(t, (tools.get(t) ?? 0) + n);
      econ.base += d.econ.base; econ.conv += d.econ.conv; econ.cwIdle += d.econ.cwIdle; econ.cw += d.econ.cw; econ.out += d.econ.out;
      for (const [t, v] of Object.entries(d.econ.tools)) econ.tools.set(t, (econ.tools.get(t) ?? 0) + v);
      big += d.big; reads += d.reads; rereads += d.rereads;
    }
    if (touched && !e.sub && e.base) bases.push(e.base);
  }

  const peaks = dailyPeaks(opts.account ?? undefined, now - 15 * 86400_000, dayKey);
  const days: DayRow[] = keys.slice(0, Math.max(14, period)).map((k) => {
    const dt = dayTotals.get(k);
    const base = dt ? finish(dt) : emptyTotals();
    return { ...base, date: k, sessions: dt?.sessions.size ?? 0, peak5h: peaks[k] ?? null };
  });

  const econTotal = econ.base + econ.conv + econ.cwIdle + econ.cw + econ.out + [...econ.tools.values()].reduce((a, b) => a + b, 0);
  const toolRe = [...econ.tools.values()].reduce((a, b) => a + b, 0);
  const share = (v: number) => (econTotal ? v / econTotal : 0);
  bases.sort((a, b) => a - b);

  // The simulation weighs only context re-reads; scale it to the share of the cost they are.
  const readShare = econTotal ? (econ.base + toolRe + econ.conv) / econTotal : 0.65;
  const sims = [80_000, 120_000, 160_000].map((threshold) => {
    const s = simulateHandoff(files.map(([, e]) => e), threshold);
    return { threshold, handoffs: s.handoffs, saving: s.saving * readShare };
  });

  const accounts = opts.account === "default" ? ["default", "codex.default"] : opts.account ? [opts.account] : limitAccounts();
  return {
    generatedAt: now, unpricedTokens, estimatedTokens,
    period,
    account: opts.account ?? null,
    group: opts.group ?? null,
    days,
    today: days[0]!,
    total: finish(total),
    byProject: [...proj.entries()].map(([name, v]) => ({ name, ...v })).filter((p) => p.tokens > 0).sort((a, b) => b.cost - a.cost),
    byModel: [...models.entries()]
      .map(([model, v]) => ({ model, cost: v.cost, tokens: v.tokens, cachePct: v.prompt ? (v.cr / v.prompt) * 100 : 0 }))
      .sort((a, b) => b.cost - a.cost),
    tools: [...tools.entries()].map(([name, calls]) => ({ name, calls })).sort((a, b) => b.calls - a.calls),
    subCost,
    heat,
    hoursToday,
    econ: {
      total: econTotal,
      shares: {
        base: share(econ.base), tools: share(toolRe), conv: share(econ.conv), cwIdle: share(econ.cwIdle), cw: share(econ.cw), out: share(econ.out),
      },
      tools: [...econ.tools.entries()]
        .map(([name, reread]) => ({ name, calls: tools.get(name) ?? 0, reread, share: toolRe ? reread / toolRe : 0 }))
        .filter((t) => t.name !== "?")
        .sort((a, b) => b.reread - a.reread),
      bigResults: big,
      reads,
      rereads,
      baseTokens: bases.length ? bases[Math.floor(bases.length / 2)]! : 0,
      handoff: sims,
      requests: total.requests,
    },
    limits: accounts.map((a) => limitStatus(a, now)).filter((l): l is LimitStatus => l !== null),
  };
}

function projectName(e: FileEntry): string {
  return path.isAbsolute(e.project) ? path.basename(e.project) : e.project;
}

/** Context left after a handoff (the handoff document plus the fixed context of a new conversation). */
export const HANDOFF_CONTEXT = 15_000;
/** Tokens the model writes for the handoff document. */
const SUMMARY_OUT = 3000;

/**
 * Replays each conversation's request sizes as if a handoff had happened at the first turn boundary where the
 * context passed `threshold`: from there every request reads `HANDOFF_CONTEXT` instead of what had built up.
 * Costs are weighed like API prices relative to input (cache read 0.1, cache write 1.25, output 5), so the result
 * does not depend on the model. Returns the fraction of the total that would be saved.
 */
export function simulateHandoff(entries: FileEntry[], threshold: number): { handoffs: number; saving: number } {
  const CR = 0.1, CW = 1.25, OUT = 5;
  let total = 0, saved = 0, handoffs = 0;
  for (const e of entries) {
    if (e.sub) continue;
    let offset = 0; // tokens no longer in the context thanks to the handoffs so far
    for (const raw of e.ctx) {
      const ctx = Math.abs(raw) * 1000;
      total += ctx * CR;
      const now = ctx - offset;
      if (raw < 0 && now > threshold) {
        // The session writes the document (reads the context once more, writes the summary), then the new
        // conversation writes its smaller context to the cache.
        saved -= now * CR + SUMMARY_OUT * OUT + HANDOFF_CONTEXT * CW;
        offset = ctx - HANDOFF_CONTEXT;
        handoffs++;
      }
      if (offset > 0) saved += Math.min(offset, ctx) * CR;
    }
  }
  return { handoffs, saving: total > 0 ? Math.max(0, saved / total) : 0 };
}

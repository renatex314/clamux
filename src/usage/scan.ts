import { agentLine, type AgentUsage } from "./agents.js";
import { readOwners, recordLimits, recordOwner, writeLive, type Owner } from "./limits.js";
import { codexHome } from "../codex.js";
import { createHash } from "node:crypto";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { defaultClaudeDir, readAccounts } from "../accounts.js";
import { USAGE_DIR } from "../paths.js";
import { costOf, priceFor, shortModel } from "./pricing.js";

/**
 * Reads Claude Code transcripts (`<config dir>/projects/<project>/<session>.jsonl`) and keeps daily totals per file
 * in an index, so a later scan only reads what was appended since. The transcript format is Claude Code's own and
 * undocumented: every field is read defensively, and a line that does not parse is skipped.
 */

export interface ModelAgg { unpriced?: number; estimated?: number; saved?: number; req: number; input: number; cw: number; cr: number; out: number; cost: number }

/** Where the cost of a day went (USD at API prices). */
export interface Econ {
  /** Re-reading the fixed part of the context (system prompt, tools, MCP tool lists, skills, CLAUDE.md, memory). */
  base: number;
  /** Re-reading tool results left in the context, by tool. */
  tools: Record<string, number>;
  /** Re-reading the rest of the conversation, plus uncached input. */
  conv: number;
  /** Cache writes right after the session sat idle past the cache lifetime (the whole context written again). */
  cwIdle: number;
  /** Other cache writes (new content entering the context). */
  cw: number;
  out: number;
}

export interface DayAgg {
  models: Record<string, ModelAgg>;
  /** Tool calls by tool name. */
  tools: Record<string, number>;
  /** Seconds with activity (gaps up to IDLE_GAP_S between events count as active). */
  activeS: number;
  /** Tokens (prompt + output) by local hour. */
  hours: number[];
  econ: Econ;
  /** Tool results larger than BIG_RESULT tokens. */
  big: number;
  /** Read calls on a path this conversation had already read. */
  rereads: number;
  reads: number;
}

export interface FileEntry {
  agent?: AgentUsage;
  account: string;
  /** The project directory the conversation ran in (from the transcript), or the folder name Claude Code gave it. */
  project: string;
  sessionId: string | null;
  /** A subagent's own transcript. */
  sub: boolean;
  size: number;
  offset: number;
  mtimeMs: number;
  /** Last event time (ms), for active time. */
  lastTs: number;
  /** Last request time (ms), for idle cache rewrites. */
  lastReqTs: number;
  /** Recent request keys, so a request written over several lines is counted once. */
  seen: string[];
  /** Recent tool_use ids -> tool name. */
  ids: Record<string, string>;
  /** Estimated tokens of tool results in the context right now, by tool. */
  pending: Record<string, number>;
  /** Prompt size of the conversation's first request: the fixed part of the context. */
  base: number;
  /** Paths read so far (for re-reads), capped. */
  readPaths: string[];
  /** Context size (thousands of tokens) of each request; negative marks the first request of a user turn. */
  ctx: number[];
  /** The next request starts a user turn. */
  turnStart: boolean;
  lastModel: string;
  lastCtx: number;
  days: Record<string, DayAgg>;
}

export interface Index {
  v: number;
  files: Record<string, FileEntry>;
  scannedAt: number;
}

const INDEX_VERSION = 4;
const INDEX_FILE = () => path.join(USAGE_DIR, "index.json");
/** Gaps between events up to this long count as active time; the prompt cache also lives this long. */
export const IDLE_GAP_S = 5 * 60;
export const BIG_RESULT = 5000;
/** Transcripts untouched for longer than this are not read. */
const MAX_AGE_DAYS = 120;
const CHUNK = 4 * 1024 * 1024;

export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const emptyDay = (): DayAgg => ({
  models: {}, tools: {}, activeS: 0, hours: new Array(24).fill(0),
  econ: { base: 0, tools: {}, conv: 0, cwIdle: 0, cw: 0, out: 0 }, big: 0, rereads: 0, reads: 0,
});

/** Rough token count of a tool result: the API does not report it, the transcript has the text. */
function resultTokens(content: unknown): number {
  if (typeof content === "string") return content.length / 3.5;
  if (!Array.isArray(content)) return 0;
  let t = 0;
  for (const b of content) {
    if (b && typeof b === "object") {
      const o = b as { type?: string; text?: string };
      if (o.type === "image") t += 1500;
      else if (typeof o.text === "string") t += o.text.length / 3.5;
      else t += JSON.stringify(o).length / 3.5;
    }
  }
  return t;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function newEntry(account: string, file: string, sub: boolean): FileEntry {
  return {
    account, project: path.basename(path.dirname(sub ? path.dirname(path.dirname(file)) : file)), sessionId: null, sub,
    size: 0, offset: 0, mtimeMs: 0, lastTs: 0, lastReqTs: 0, seen: [], ids: {}, pending: {}, base: 0, readPaths: [],
    ctx: [], turnStart: true, lastModel: "", lastCtx: 0, days: {},
  };
}

/** Applies one transcript line to the file's entry. */
export function applyLine(e: FileEntry, line: string): void {
  // Cheap filter before parsing: most of a transcript is not needed.
  if (!e.agent && !line.includes('"assistant"') && !line.includes('"user"') && !line.includes("compact_boundary")) return;
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  if (!ev || typeof ev !== "object") return;
  const ts = Date.parse(String(ev.timestamp ?? ev.created_at ?? "")) || 0;
  if (!e.sessionId && typeof ev.sessionId === "string") e.sessionId = ev.sessionId;
  if (typeof ev.cwd === "string" && ev.cwd && (e.project === "" || !path.isAbsolute(e.project))) e.project = ev.cwd;
  if (ev.type === "system" && ev.subtype === "compact_boundary") {
    e.pending = {}; // the conversation was summarized: old tool results left the context
    e.turnStart = true;
    return;
  }
  const sidechain = ev.isSidechain === true;
  if (ts) {
    const d = day(e, ts);
    if (e.lastTs && ts > e.lastTs && ts - e.lastTs <= IDLE_GAP_S * 1000) d.activeS += (ts - e.lastTs) / 1000;
    if (ts > e.lastTs) e.lastTs = ts;
  }
  if (e.agent) {
    if (ts) agentLine(e, e.agent, ev, ts, day(e, ts));
    return;
  }
  const msg = (ev.message ?? {}) as { id?: string; model?: string; content?: unknown; usage?: Record<string, unknown> };
  const content = msg.content;

  if (ev.type === "user") {
    if (sidechain || ev.isMeta === true) return;
    if (ev.isCompactSummary === true) { e.pending = {}; e.turnStart = true; return; }
    const typed = typeof content === "string"
      || (Array.isArray(content) && content.some((b) => b && typeof b === "object" && (b as { type?: string }).type === "text"));
    if (typed) e.turnStart = true;
    if (Array.isArray(content)) {
      for (const b of content) {
        const o = b as { type?: string; tool_use_id?: string; content?: unknown };
        if (!o || o.type !== "tool_result") continue;
        const name = (o.tool_use_id && e.ids[o.tool_use_id]) || "?";
        const t = resultTokens(o.content);
        e.pending[name] = (e.pending[name] ?? 0) + t;
        if (t > BIG_RESULT && ts) day(e, ts).big++;
      }
    }
    return;
  }
  if (ev.type !== "assistant") return;

  if (Array.isArray(content) && ts) {
    for (const b of content) {
      const o = b as { type?: string; id?: string; name?: string; input?: { file_path?: unknown } };
      if (!o || o.type !== "tool_use" || !o.name) continue;
      if (o.id) e.ids[o.id] = o.name;
      const d = day(e, ts);
      d.tools[o.name] = (d.tools[o.name] ?? 0) + 1;
      if (o.name === "Read" && typeof o.input?.file_path === "string") {
        d.reads++;
        if (e.readPaths.includes(o.input.file_path)) d.rereads++;
        else e.readPaths.push(o.input.file_path);
        if (e.readPaths.length > 400) e.readPaths.splice(0, 100);
      }
    }
    const ids = Object.keys(e.ids);
    if (ids.length > 400) for (const k of ids.slice(0, 100)) delete e.ids[k];
  }

  const u = msg.usage;
  const model = msg.model ?? "";
  if (!u || !ts || !model || model === "<synthetic>") return;
  const key = `${msg.id ?? ""}:${String(ev.requestId ?? "")}`;
  if (e.seen.includes(key)) return;
  e.seen.push(key);
  if (e.seen.length > 64) e.seen.shift();

  const cc = (u.cache_creation ?? {}) as Record<string, unknown>;
  const t = {
    input: num(u.input_tokens), cacheWrite: num(u.cache_creation_input_tokens),
    cw1h: num(cc.ephemeral_1h_input_tokens), cacheRead: num(u.cache_read_input_tokens), output: num(u.output_tokens),
  };
  const prompt = t.input + t.cacheWrite + t.cacheRead;
  const cost = costOf(model, t);
  const d = day(e, ts);
  const m = shortModel(model);
  const agg = (d.models[m] ??= { req: 0, input: 0, cw: 0, cr: 0, out: 0, cost: 0 });
  agg.req++; agg.input += t.input; agg.cw += t.cacheWrite; agg.cr += t.cacheRead; agg.out += t.output; agg.cost += cost;
  const h = new Date(ts).getHours();
  d.hours[h] = (d.hours[h] ?? 0) + prompt + t.output;

  if (!sidechain && !e.sub) {
    // Split the request's cost by where its tokens came from (see Econ).
    const pr = priceFor(model, prompt);
    if (!e.base) e.base = prompt;
    const crCost = (t.cacheRead * pr.cacheRead) / 1e6;
    const base = Math.min(e.base, t.cacheRead);
    let toolTok = 0;
    for (const v of Object.values(e.pending)) toolTok += v;
    const toolPart = Math.min(toolTok, Math.max(0, t.cacheRead - base));
    const ec = d.econ;
    if (t.cacheRead > 0) {
      ec.base += (crCost * base) / t.cacheRead;
      if (toolPart > 0) {
        for (const [name, v] of Object.entries(e.pending)) {
          ec.tools[name] = (ec.tools[name] ?? 0) + (crCost * toolPart * (v / toolTok)) / t.cacheRead;
        }
      }
      ec.conv += (crCost * Math.max(0, t.cacheRead - base - toolPart)) / t.cacheRead;
    }
    ec.conv += (t.input * pr.input) / 1e6;
    const cwCost = cost - crCost - (t.input * pr.input) / 1e6 - (t.output * pr.output) / 1e6;
    const idle = e.lastReqTs > 0 && ts - e.lastReqTs > IDLE_GAP_S * 1000;
    if (idle) ec.cwIdle += cwCost; else ec.cw += cwCost;
    ec.out += (t.output * pr.output) / 1e6;
    // A large drop means the context was cleared or compacted: what was pending is gone.
    if (e.lastCtx && prompt < e.lastCtx * 0.5) e.pending = {};
    const k = Math.max(1, Math.round(prompt / 1000));
    e.ctx.push(e.turnStart ? -k : k);
    e.turnStart = false;
    e.lastReqTs = ts;
    e.lastCtx = prompt;
  }
  e.lastModel = m;
}

function day(e: FileEntry, ts: number): DayAgg {
  return (e.days[dayKey(ts)] ??= emptyDay());
}

/** The config directories to read: the default login and every account clamux knows. */
export function accountDirs(): Array<{ account: string; dir: string }> {
  const out = [{ account: "default", dir: defaultClaudeDir() }];
  for (const [name, a] of Object.entries(readAccounts())) if (!a.agent || a.agent === "claude") out.push({ account: name, dir: a.dir });
  return out;
}

function listTranscripts(dir: string): Array<{ file: string; sub: boolean }> {
  const projects = path.join(dir, "projects");
  const out: Array<{ file: string; sub: boolean }> = [];
  let names: string[];
  try {
    names = fs.readdirSync(projects);
  } catch {
    return out;
  }
  for (const p of names) {
    const pd = path.join(projects, p);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(pd, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isFile() && ent.name.endsWith(".jsonl")) out.push({ file: path.join(pd, ent.name), sub: false });
      else if (ent.isDirectory()) {
        const sd = path.join(pd, ent.name, "subagents");
        try {
          for (const f of fs.readdirSync(sd)) if (f.endsWith(".jsonl")) out.push({ file: path.join(sd, f), sub: true });
        } catch {
          // no subagents
        }
      }
    }
  }
  return out;
}

export function readIndex(): Index {
  try {
    const v = JSON.parse(fs.readFileSync(INDEX_FILE(), "utf8")) as Index;
    if (v.v === INDEX_VERSION && v.files) return v;
  } catch {
    // first scan, or an older format: start over
  }
  return { v: INDEX_VERSION, files: {}, scannedAt: 0 };
}

function writeIndex(idx: Index): void {
  fs.mkdirSync(USAGE_DIR, { recursive: true });
  const tmp = `${INDEX_FILE()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(idx));
  fs.renameSync(tmp, INDEX_FILE());
}

/** Reads the new part of one transcript into its entry. */
function scanFile(e: FileEntry, file: string, st: fs.Stats): void {
  if (st.size < e.offset) Object.assign(e, newEntry(e.account, file, e.sub)); // rewritten: start over
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(CHUNK);
    let pos = e.offset;
    let rest = "";
    while (pos < st.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, st.size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const text = rest + buf.toString("utf8", 0, n);
      const lines = text.split("\n");
      rest = lines.pop() ?? "";
      for (const l of lines) if (l) applyLine(e, l);
    }
    // A line still being written stays for the next scan.
    e.offset = pos - Buffer.byteLength(rest, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  e.size = st.size;
  e.mtimeMs = st.mtimeMs;
}

/** Brings the index up to date with every transcript and returns it. */
export function scan(now = Date.now()): Index {
  const idx = readIndex();
  const seen = new Set<string>();
  for (const { account, dir } of accountDirs()) {
    for (const { file, sub } of listTranscripts(dir)) {
      let st: fs.Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (now - st.mtimeMs > MAX_AGE_DAYS * 86400_000) continue;
      seen.add(file);
      const e = (idx.files[file] ??= newEntry(account, file, sub));
      e.account = account;
      if (st.size === e.size && st.mtimeMs === e.mtimeMs) continue;
      try {
        scanFile(e, file, st);
      } catch {
        // unreadable right now: try again next time
      }
    }
  }
  scanOtherAgents(idx, seen, now);
  for (const f of Object.keys(idx.files)) if (!seen.has(f)) delete idx.files[f];
  idx.scannedAt = now;
  try {
    writeIndex(idx);
  } catch {
    // a read-only home still gets a report
  }
  return idx;
}

/** What one transcript cost (USD at API prices), read from the file now. */
export function transcriptCost(file: string): number {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return 0;
  }
  const e = newEntry("", file, false);
  for (const line of text.split("\n")) if (line) applyLine(e, line);
  let cost = 0;
  for (const d of Object.values(e.days)) for (const m of Object.values(d.models)) cost += m.cost;
  return cost;
}

type Source = { agent: "codex" | "agy"; account: string; sessionId: string; cwd?: string };

function readAgentFile(file: string, source: Source, st: fs.Stats, prior?: FileEntry): FileEntry {
  const e = prior?.agent?.kind === source.agent && st.size >= prior.size && prior.sessionId === source.sessionId
    ? prior : newEntry(source.account, file, false);
  e.agent ??= { kind: source.agent };
  e.account = source.account;
  e.sessionId = source.sessionId;
  if (source.cwd) e.project = source.cwd;
  if (st.size !== e.size || st.mtimeMs !== e.mtimeMs) scanFile(e, file, st);
  return e;
}

/** A hook updates only its own file, independent of the dashboard's full history scan. */
export function recordAgentUsage(file: string, source: Source, name: string, group: string | null): void {
  const owner: Owner = { name, group, file, agent: source.agent, cwd: source.cwd, account: source.account };
  recordOwner(source.sessionId, owner);
  const dir = path.join(USAGE_DIR, "agents");
  const cache = path.join(dir, createHash("sha256").update(file).digest("hex") + ".json");
  let prior: FileEntry | undefined;
  try { prior = JSON.parse(fs.readFileSync(cache, "utf8")) as FileEntry; } catch { /* first turn */ }
  const e = readAgentFile(file, source, fs.statSync(file), prior);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = cache + "." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(e));
  fs.renameSync(tmp, cache);
  const size = e.agent?.window ?? 0;
  writeLive({
    t: Date.now(), name, group, account: source.account, agent: source.agent, model: e.lastModel || source.agent,
    ctx: e.lastCtx, initialCtx: e.base, ctxSize: size, ctxPct: size ? 100 * e.lastCtx / size : 0, cost: e.agent?.cost ?? 0,
    sessionId: source.sessionId, transcriptPath: file, estimated: e.agent?.estimated,
  });
  if (e.agent?.limits) recordLimits(source.account === "default" ? "codex.default" : source.account, e.agent.limits);
}

function scanOtherAgents(idx: Index, seen: Set<string>, now: number): void {
  const sources = new Map<string, Source>();
  const homes = new Map([[codexHome(), "default"]]);
  for (const [account, a] of Object.entries(readAccounts())) if (a.agent === "codex") homes.set(a.dir, account);
  for (const [home, account] of homes) {
    const root = path.join(home, "sessions");
    if (!fs.existsSync(root)) continue;
    try {
      for (const rel of fs.readdirSync(root, { recursive: true, encoding: "utf8" })) {
        const id = /^rollout-.*-([a-f0-9-]{36})\.jsonl$/i.exec(path.basename(rel))?.[1];
        if (id) sources.set(path.join(root, rel), { agent: "codex", account, sessionId: id });
      }
    } catch { /* unreadable account */ }
  }
  const brain = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  if (fs.existsSync(brain)) {
    try {
      for (const id of fs.readdirSync(brain)) {
        const file = path.join(brain, id, ".system_generated", "logs", "transcript.jsonl");
        sources.set(file, { agent: "agy", account: "default", sessionId: id });
      }
    } catch { /* unreadable history */ }
  }
  for (const [sessionId, o] of Object.entries(readOwners())) {
    if (o.agent && o.file) sources.set(o.file, { agent: o.agent, account: o.account, cwd: o.cwd, sessionId });
  }
  for (const [file, source] of sources) {
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || now - st.mtimeMs > MAX_AGE_DAYS * 86400_000) continue;
      idx.files[file] = readAgentFile(file, source, st, idx.files[file]);
      seen.add(file);
    } catch { /* missing or unreadable transcript */ }
  }
}

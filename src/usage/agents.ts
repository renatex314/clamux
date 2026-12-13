import type { FileEntry, DayAgg } from "./scan.js";
import type { Snapshot } from "./limits.js";

// Standard text API rates per million tokens (input, cached input, output).
// https://developers.openai.com/api/docs/pricing and https://ai.google.dev/gemini-api/docs/pricing
const rates = new Map<string, [number, number, number]>([
  ["gpt-5.2", [1.75, 0.175, 14]], ["gpt-5.3-codex", [1.75, 0.175, 14]],
  ["gpt-5.4", [2.5, 0.25, 15]], ["gpt-5.4-mini", [0.75, 0.075, 4.5]],
  ["gpt-5.5", [5, 0.5, 30]], ["gpt-6.3-astra", [8, 0.4, 40]],
  ["gpt-6.2-sol", [2, 0.1, 10]], ["gpt-6.1-terra", [1, 0.05, 5]],
  ["gemini-3-flash-preview", [0.5, 0.05, 3]],
]);

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v && typeof v === "object" ? v as Obj : {};
const count = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;

export interface AgentUsage {
  kind: "codex" | "agy";
  window?: number;
  limits?: Snapshot;
  estimated?: boolean;
  textTokens?: number;
  total?: number;
  cost?: number;
}

function windows(v: unknown, t: number): Snapshot {
  const result: Snapshot = { t };
  for (const key of ["primary", "secondary"]) {
    const w = obj(obj(v)[key]);
    if (!count(w.resets_at) || typeof w.used_percent !== "number") continue;
    const value = { pct: count(w.used_percent), resetsAt: count(w.resets_at) * 1000 };
    if (w.window_minutes === 300) result.five = value;
    if (w.window_minutes === 10080) result.seven = value;
  }
  return result;
}

/** Codex includes cache hits in input and reasoning in output. Never apply Claude prices here. */
export function agentLine(e: FileEntry, state: AgentUsage, ev: Obj, ts: number, d: DayAgg): void {
  let input = 0, output = 0, cached = 0, estimated = false;
  if (state.kind === "codex") {
    const p = obj(ev.payload);
    if (ev.type === "session_meta") {
      if (typeof p.cwd === "string") e.project = p.cwd;
      if (typeof p.id === "string") e.sessionId = p.id;
      return;
    }
    if (ev.type === "turn_context" && typeof p.model === "string") e.lastModel = p.model;
    if (ev.type === "response_item" && (p.type === "function_call" || p.type === "custom_tool_call") && typeof p.name === "string") {
      d.tools[p.name] = count(d.tools[p.name]) + 1;
    }
    if (ev.type !== "event_msg") return;
    if (p.type === "user_message") e.turnStart = true;
    if (p.type !== "token_count") return;
    if (p.rate_limits) {
      const limits = windows(p.rate_limits, ts);
      if (limits.five || limits.seven) state.limits = limits;
    }
    const info = obj(p.info);
    const last = obj(info.last_token_usage);
    const total = count(obj(info.total_token_usage).total_tokens);
    // The same token_count can be repeated when the rate-limit window updates.
    if (total && state.total === total) return;
    if (total) state.total = total;
    input = count(last.input_tokens);
    output = count(last.output_tokens);
    cached = Math.min(input, count(last.cached_input_tokens));
    state.window = count(info.model_context_window);
  } else {
    const size = typeof ev.content === "string" ? Math.ceil(ev.content.length / 4) : 0;
    const prior = state.textTokens ?? 0;
    state.textTokens = prior + size;
    if (ev.type === "USER_INPUT") e.turnStart = true;
    if (ev.type === "GENERIC" && typeof ev.tool_name === "string") d.tools[ev.tool_name] = count(d.tools[ev.tool_name]) + 1;
    if (ev.type !== "PLANNER_RESPONSE") return;
    if (typeof ev.model === "string") e.lastModel = ev.model;
    const usage = obj(ev.usageMetadata ?? ev.usage_metadata ?? ev.usage);
    input = count(usage.promptTokenCount ?? usage.prompt_token_count ?? usage.input_tokens);
    output = count(usage.candidatesTokenCount ?? usage.candidates_token_count ?? usage.output_tokens) + count(usage.thoughtsTokenCount ?? usage.thoughts_token_count);
    cached = Math.min(input, count(usage.cachedContentTokenCount ?? usage.cached_content_token_count));
    if (!input && !output) {
      state.estimated = estimated = true;
      input = prior;
      output = size;
    }
  }
  if (!input && !output) return;
  const model = e.lastModel || state.kind;
  if (Object.hasOwn(Object.prototype, model)) return;
  const m = d.models[model] ??= { req: 0, input: 0, cw: 0, cr: 0, out: 0, cost: 0 };
  const rate = rates.get(model.toLowerCase());
  if (rate && !estimated) {
    const [fresh, hit, out] = rate;
    const promptCost = ((input - cached) * fresh + cached * hit) / 1e6;
    const outputCost = output * out / 1e6;
    m.cost += promptCost + outputCost;
    m.saved = (m.saved ?? 0) + cached * (fresh - hit) / 1e6;
    d.econ.conv += promptCost;
    d.econ.out += outputCost;
    state.cost = (state.cost ?? 0) + promptCost + outputCost;
  } else {
    m.unpriced = (m.unpriced ?? 0) + input + output;
    if (estimated) m.estimated = (m.estimated ?? 0) + input + output;
  }
  m.req++;
  m.input += input - cached;
  m.cr += cached;
  m.out += output;
  const hour = new Date(ts).getHours();
  d.hours[hour] = (d.hours[hour] ?? 0) + input + output;
  e.base ||= input;
  e.lastCtx = input + output;
  e.lastReqTs = ts;
  e.ctx.push((e.turnStart ? -1 : 1) * Math.max(1, Math.round(e.lastCtx / 1000)));
  e.turnStart = false;
}

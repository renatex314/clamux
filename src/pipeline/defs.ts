import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { HOME_DIR } from "../paths.js";
import { TEMPLATES } from "./templates.js";

/** One input a task of this pipeline asks for: a line of text, or a list. */
export interface InputDef {
  type: "text" | "list";
  label: string;
  required: boolean;
  hint?: string;
}

/** Where a stage's outcome sends the task instead of the next stage, and how many times it may. */
export interface Goto {
  on: string;
  to: string;
  max: number;
}

export interface Permissions {
  /** Claude Code permission mode for the session: acceptEdits, default, plan, auto or bypassPermissions. */
  mode?: string;
  /** Tools allowed without asking (Claude Code rules, e.g. "Bash(npm test *)"). */
  allow?: string[];
  /** Tools never allowed. */
  deny?: string[];
}

interface StageBase {
  id: string;
  /** What the stage shows as while the task is in it (default: the id). */
  label: string;
  goto: Goto[];
  /** Outcomes that mean "the agent asked you something" (agent and parallel stages); unset: the pipeline's. */
  questions?: string[];
}

export interface AgentStage extends StageBase {
  type: "agent";
  prompt: string;
  model?: string;
  /** No edits: Edit, Write and NotebookEdit are denied. */
  readOnly: boolean;
  /** The key of the reply's JSON that holds the outcome (default "status"). */
  outcome: string;
  /** Minutes the stage may run (default 60). */
  timeout: number;
  permissions: Permissions;
  /** Reuse the stage's session when the task comes back to it (default true): it keeps what it learned. */
  keepSession: boolean;
}

export interface RunStage extends StageBase {
  type: "run";
  run: string[];
  /** Minutes each command may run (default 20). */
  timeout: number;
}

export interface HumanStage extends StageBase {
  type: "human";
  /** Shown to you while the task waits here. */
  ask?: string;
}

export interface ParallelStage extends StageBase {
  type: "parallel";
  stages: AgentStage[];
}

export type Stage = AgentStage | RunStage | HumanStage | ParallelStage;

export interface Pipeline {
  name: string;
  description: string;
  /** Where it was read from: a file, or "template:<name>" for a built-in one. */
  source: string;
  /** "project", "user" or "template". */
  scope: "project" | "user" | "template";
  inputs: Record<string, InputDef>;
  /** worktree: each task gets its own branch and worktree, merged when you approve. dir: work in the project folder. */
  workspace: "worktree" | "dir";
  /**
   * The project folder every task of this pipeline runs in (absolute, ~ expanded). Set it when the pipeline only
   * works there (its .mcp.json, its CLAUDE.md): tasks queued without a folder get it, and another folder is refused.
   */
  dir?: string;
  /** Branch tasks start from and merge into (default: the project's current branch). */
  base?: string;
  account?: string;
  model?: string;
  permissions: Permissions;
  /** Permission prompts denied before the task stops and waits for you (default 3). */
  maxDenials: number;
  /** Pause new agent stages while the 5-hour limit is projected over this percent (default 90; 0 turns it off). */
  pauseAt: number;
  /**
   * Outcomes that mean "the agent asked you something" (default question, pergunta): the task waits for
   * `clamux pipeline answer`, then the same stage runs again with your answer. A stage's questions: replaces it.
   */
  questions: string[];
  stages: Stage[];
  /** What `clamux pipeline check` warns about without failing: keys nothing reads (see `stageWarnings`). */
  warnings?: string[];
}

/** A pipeline that failed to load, with every problem found. */
export interface Broken {
  name: string;
  source: string;
  scope: Pipeline["scope"];
  errors: string[];
  warnings?: string[];
}

// The keys a stage may have, by type. Anything else is ignored by the runner, so `clamux pipeline check` warns about
// it: a `deny:` written on the stage instead of under `permissions:` would otherwise be dropped without a word.
const COMMON_KEYS = ["id", "type", "label", "goto"];
const STAGE_KEYS: Record<string, string[]> = {
  agent: [...COMMON_KEYS, "prompt", "model", "readOnly", "read-only", "outcome", "timeout", "permissions", "keepSession"],
  run: [...COMMON_KEYS, "run", "timeout"],
  human: [...COMMON_KEYS, "ask"],
  parallel: [...COMMON_KEYS, "stages"],
};
const PERMISSION_KEYS = ["mode", "allow", "deny"];
const GOTO_KEYS = ["on", "to", "max"];

/** Letters to change, add or drop to turn `a` into `b` (for "did you mean"). */
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/** Why `key` is not one of `known`, with where it belongs or what it may be a typo of, when that is clear. */
function unknownKey(where: string, key: string, known: string[], type?: string): string {
  const base = `${where}: unknown key "${key}" (ignored)`;
  if (type === "agent" && PERMISSION_KEYS.includes(key)) return `${base}: it goes under permissions:, e.g. permissions: { ${key}: ... }`;
  if (type) {
    const other = Object.keys(STAGE_KEYS).find((t) => t !== type && STAGE_KEYS[t]!.includes(key));
    if (other) return `${base}: it is for ${other} stages, and this is a${type === "agent" ? "n" : ""} ${type} stage`;
  }
  const near = known.filter((k) => distance(key.toLowerCase(), k.toLowerCase()) <= (key.length > 4 ? 2 : 1));
  return near.length ? `${base}: did you mean "${near[0]}"?` : base;
}

/**
 * Keys of the stages (and of their goto and permissions) that nothing reads: mistakes the parse itself lets through.
 * Stages too broken to parse are left to the errors.
 */
export function stageWarnings(stages: unknown): string[] {
  const out: string[] = [];
  const walk = (list: unknown[]) => list.forEach((s, i) => {
    if (!isObj(s) || typeof s.type !== "string" || !STAGE_KEYS[s.type]) return;
    const where = `stage "${typeof s.id === "string" && s.id ? s.id : i + 1}"`;
    const known = STAGE_KEYS[s.type]!;
    for (const k of Object.keys(s)) if (!known.includes(k)) out.push(unknownKey(where, k, known, s.type));
    for (const g of Array.isArray(s.goto) ? s.goto : [s.goto]) {
      if (isObj(g)) for (const k of Object.keys(g)) if (!GOTO_KEYS.includes(k)) out.push(unknownKey(`${where}: goto`, k, GOTO_KEYS));
    }
    if (s.type === "agent" && isObj(s.permissions)) {
      for (const k of Object.keys(s.permissions)) {
        if (!PERMISSION_KEYS.includes(k)) out.push(unknownKey(`${where}: permissions`, k, PERMISSION_KEYS));
      }
    }
    if (s.type === "parallel" && Array.isArray(s.stages)) walk(s.stages);
  });
  if (Array.isArray(stages)) walk(stages);
  return out;
}

/** Outcomes that move a task on to the next stage. */
export const SUCCESS = new Set(["done", "pass", "ok", "approve", "approved", "success"]);
export const isSuccess = (outcome: string) => SUCCESS.has(outcome.toLowerCase());

/** The default questions: outcomes. */
export const QUESTIONS = ["question", "pergunta"];

/** The outcomes that mean a stage's agent asked you something. */
export const stageQuestions = (p: Pipeline, s: Stage): string[] => s.questions ?? p.questions;

/** Whether an outcome of a stage is a question for you. */
export const isQuestion = (p: Pipeline, s: Stage, outcome: string | undefined): boolean =>
  !!outcome && stageQuestions(p, s).some((q) => q.toLowerCase() === outcome.toLowerCase());

/** Expands a leading ~ (alone, or followed by / or \\) to the home folder. */
export const expandHome = (p: string): string => p.replace(/^~(?=$|[\\/])/, os.homedir());

/** Whether two folders are the same (case-insensitive on Windows, where the file system is). */
export function samePath(a: string, b: string): boolean {
  const x = path.resolve(a), y = path.resolve(b);
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export const userPipelineDir = () => path.join(HOME_DIR, "pipelines");
export const projectPipelineDir = (project: string) => path.join(project, ".clamux", "pipelines");

const ID = /^[A-Za-z0-9_-]+$/;
const STAGE_TYPES = ["agent", "run", "human", "parallel"];

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const strList = (v: unknown): string[] | null =>
  v === undefined || v === null ? [] : typeof v === "string" ? [v] : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;

/** Reads "45", "45m", "2h" or "90s" as minutes. */
function minutes(v: unknown, dflt: number): number | null {
  if (v === undefined) return dflt;
  if (typeof v === "number" && v > 0) return v;
  const m = typeof v === "string" ? /^(\d+(?:\.\d+)?)\s*(s|m|h)?$/.exec(v.trim()) : null;
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] === "h" ? n * 60 : m[2] === "s" ? n / 60 : n;
}

function parseGoto(v: unknown, where: string, errors: string[]): Goto[] {
  if (v === undefined || v === null) return [];
  const items = Array.isArray(v) ? v : [v];
  const out: Goto[] = [];
  for (const g of items) {
    if (!isObj(g)) { errors.push(`${where}: each goto is { on, to, max }`); continue; }
    const on = typeof g.on === "string" || typeof g.on === "number" ? String(g.on) : null;
    const to = typeof g.to === "string" ? g.to : null;
    if (!on) errors.push(`${where}: goto needs "on" (the outcome that triggers it)`);
    if (!to) errors.push(`${where}: goto needs "to" (a stage id)`);
    if (g.max === undefined) errors.push(`${where}: goto "${to ?? "?"}" has no limit (add max)`);
    else if (typeof g.max !== "number" || g.max < 1 || !Number.isInteger(g.max)) errors.push(`${where}: goto max must be a whole number of at least 1`);
    if (on && to && typeof g.max === "number") out.push({ on, to, max: g.max });
  }
  return out;
}

/** A questions: list: outcomes (strings), none of them a success outcome. */
function parseQuestions(v: unknown, where: string, errors: string[]): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  const list = typeof v === "string" ? [v] : Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim()) ? (v as string[]) : null;
  if (!list) { errors.push(`${where}: questions is a list of outcomes, e.g. [question, pergunta]`); return undefined; }
  for (const q of list) if (isSuccess(q)) errors.push(`${where}: questions: "${q}" is a success outcome (it moves the task on)`);
  return list.map((q) => q.trim());
}

function parsePermissions(v: unknown, where: string, errors: string[]): Permissions {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) { errors.push(`${where}: permissions is { mode, allow, deny }`); return {}; }
  const allow = strList(v.allow), deny = strList(v.deny);
  if (!allow) errors.push(`${where}: permissions.allow must be a list of tool rules`);
  if (!deny) errors.push(`${where}: permissions.deny must be a list of tool rules`);
  if (v.mode !== undefined && typeof v.mode !== "string") errors.push(`${where}: permissions.mode must be a string`);
  return { mode: typeof v.mode === "string" ? v.mode : undefined, allow: allow ?? [], deny: deny ?? [] };
}

function parseStage(s: unknown, i: number, errors: string[], nested = false): Stage | null {
  if (!isObj(s)) { errors.push(`stage ${i + 1}: must be a mapping`); return null; }
  const id = typeof s.id === "string" ? s.id : "";
  const where = `stage "${id || i + 1}"`;
  if (!id) errors.push(`stage ${i + 1}: needs an id`);
  else if (!ID.test(id)) errors.push(`${where}: id may only contain letters, digits, - and _`);
  const type = typeof s.type === "string" ? s.type : "";
  if (!STAGE_TYPES.includes(type)) { errors.push(`${where}: type must be one of ${STAGE_TYPES.join(", ")}`); return null; }
  if (nested && type !== "agent") { errors.push(`${where}: a parallel stage can only hold agent stages`); return null; }
  const label = typeof s.label === "string" ? s.label : id;
  const goto = parseGoto(s.goto, where, errors);
  const questions = parseQuestions(s.questions, where, errors);
  if (questions && (type === "run" || type === "human")) errors.push(`${where}: questions: only agent and parallel stages ask`);
  if (questions && nested) errors.push(`${where}: questions: belongs on the parallel stage, not inside it`);
  if (type === "agent") {
    if (typeof s.prompt !== "string" || !s.prompt.trim()) errors.push(`${where}: an agent stage needs a prompt`);
    const timeout = minutes(s.timeout, 60);
    if (timeout === null) errors.push(`${where}: timeout is minutes, or e.g. "45m" / "2h"`);
    return {
      id, label, goto, ...(questions ? { questions } : {}), type, prompt: typeof s.prompt === "string" ? s.prompt : "",
      model: typeof s.model === "string" ? s.model : undefined,
      readOnly: s.readOnly === true || s["read-only"] === true,
      outcome: typeof s.outcome === "string" ? s.outcome : "status",
      timeout: timeout ?? 60,
      permissions: parsePermissions(s.permissions, where, errors),
      keepSession: s.keepSession !== false,
    };
  }
  if (type === "run") {
    const run = strList(s.run);
    if (!run || !run.length) errors.push(`${where}: a run stage needs "run": a command or a list of commands`);
    const timeout = minutes(s.timeout, 20);
    if (timeout === null) errors.push(`${where}: timeout is minutes, or e.g. "45m" / "2h"`);
    return { id, label, goto, type, run: run ?? [], timeout: timeout ?? 20 };
  }
  if (type === "human") return { id, label, goto, type, ask: typeof s.ask === "string" ? s.ask : undefined };
  if (!Array.isArray(s.stages) || s.stages.length < 2) { errors.push(`${where}: a parallel stage needs "stages" with at least two agent stages`); return null; }
  const inner = s.stages.map((x, j) => parseStage(x, j, errors, true)).filter((x): x is AgentStage => !!x);
  for (const x of inner) if (x.goto.length) errors.push(`stage "${x.id}": goto belongs on the parallel stage "${id}", not inside it`);
  return { id, label, goto, ...(questions ? { questions } : {}), type: "parallel", stages: inner };
}

/** Parses and checks a pipeline. Returns every problem, not just the first. */
export function parsePipeline(text: string, source: string, scope: Pipeline["scope"], fallbackName: string): Pipeline | Broken {
  const errors: string[] = [];
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    const msg = e instanceof YAMLParseError ? e.message.split("\n")[0] : String(e);
    return { name: fallbackName, source, scope, errors: [`not valid YAML: ${msg}`] };
  }
  if (!isObj(raw)) return { name: fallbackName, source, scope, errors: ["the file must be a mapping (name, inputs, stages, ...)"] };
  const name = typeof raw.name === "string" ? raw.name : fallbackName;
  if (!ID.test(name)) errors.push(`name "${name}" may only contain letters, digits, - and _`);

  const inputs: Record<string, InputDef> = {};
  if (raw.inputs !== undefined) {
    if (!isObj(raw.inputs)) errors.push("inputs is a mapping: name -> { type: text|list, label, required }");
    else {
      for (const [k, v] of Object.entries(raw.inputs)) {
        if (!ID.test(k)) { errors.push(`input "${k}": names may only contain letters, digits, - and _`); continue; }
        const d = typeof v === "string" ? { type: v } : isObj(v) ? v : null;
        if (!d) { errors.push(`input "${k}": must be text, list, or { type, label, required }`); continue; }
        const type = d.type ?? "text";
        if (type !== "text" && type !== "list") { errors.push(`input "${k}": type must be text or list`); continue; }
        inputs[k] = {
          type, label: typeof d.label === "string" ? d.label : k, required: d.required === true,
          hint: typeof d.hint === "string" ? d.hint : undefined,
        };
      }
    }
  }

  const workspace = raw.workspace ?? "worktree";
  if (workspace !== "worktree" && workspace !== "dir") errors.push('workspace must be "worktree" or "dir"');
  let dir: string | undefined;
  if (raw.dir !== undefined && raw.dir !== null) {
    const given = typeof raw.dir === "string" ? raw.dir.trim() : "";
    const full = given ? expandHome(given) : "";
    if (!given) errors.push("dir must be the path of a folder (absolute, or starting with ~)");
    else if (!path.isAbsolute(full)) errors.push(`dir "${given}" must be an absolute path (or start with ~)`);
    else if (!fs.statSync(full, { throwIfNoEntry: false })?.isDirectory()) errors.push(`dir "${given}" is not an existing folder`);
    else dir = path.resolve(full);
  }
  const maxDenials = raw.maxDenials ?? 3;
  if (typeof maxDenials !== "number" || maxDenials < 0) errors.push("maxDenials must be a number");
  const pauseAt = raw.pauseAt ?? 90;
  if (typeof pauseAt !== "number" || pauseAt < 0 || pauseAt > 100) errors.push("pauseAt is a percent (0 turns the pause off)");
  const questions = parseQuestions(raw.questions, "pipeline", errors) ?? QUESTIONS;

  if (!Array.isArray(raw.stages) || !raw.stages.length) errors.push("stages: a pipeline needs at least one stage");
  const stages = (Array.isArray(raw.stages) ? raw.stages : []).map((s, i) => parseStage(s, i, errors)).filter((s): s is Stage => !!s);
  const ids = new Set<string>();
  for (const s of [...stages, ...stages.flatMap((s) => (s.type === "parallel" ? s.stages : []))]) {
    if (ids.has(s.id)) errors.push(`stage id "${s.id}" is used twice`);
    ids.add(s.id);
  }
  const top = new Set(stages.map((s) => s.id));
  for (const s of stages) {
    for (const g of s.goto) if (!top.has(g.to)) errors.push(`stage "${s.id}": goto "${g.to}" is not a stage of this pipeline`);
    // A question waits for your answer, so a goto on the same outcome would never be taken.
    if (s.type !== "agent" && s.type !== "parallel") continue;
    const qs = (s.questions ?? questions).map((q) => q.toLowerCase());
    for (const g of s.goto) {
      if (qs.includes(g.on.toLowerCase())) errors.push(`stage "${s.id}": goto on "${g.on}", which is in questions: (a question waits for your answer); remove one of them`);
    }
  }
  // A prompt may only use inputs and the variables the runner fills in.
  const known = new Set([...Object.keys(inputs), ...PROMPT_VARS]);
  for (const s of [...stages, ...stages.flatMap((s) => (s.type === "parallel" ? s.stages : []))]) {
    if (s.type !== "agent") continue;
    for (const v of templateVars(s.prompt)) {
      if (!known.has(v.split(".")[0]!)) errors.push(`stage "${s.id}": the prompt uses {{${v}}}, which is not an input or a pipeline variable`);
    }
  }

  const warnings = stageWarnings(raw.stages);
  if (errors.length) return { name, source, scope, errors, ...(warnings.length ? { warnings } : {}) };
  return {
    ...(warnings.length ? { warnings } : {}),
    name, source, scope, inputs, workspace: workspace as Pipeline["workspace"], dir,
    description: typeof raw.description === "string" ? raw.description.trim() : "",
    base: typeof raw.base === "string" ? raw.base : undefined,
    account: typeof raw.account === "string" ? raw.account : undefined,
    model: typeof raw.model === "string" ? raw.model : undefined,
    permissions: parsePermissions(raw.permissions, "pipeline", errors),
    maxDenials: maxDenials as number, pauseAt: pauseAt as number, questions, stages,
  };
}

export const isBroken = (p: Pipeline | Broken): p is Broken => "errors" in p;

function readDir(dir: string, scope: Pipeline["scope"]): Array<Pipeline | Broken> {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
  } catch {
    return [];
  }
  return names.map((f) => {
    const file = path.join(dir, f);
    return parsePipeline(fs.readFileSync(file, "utf8"), file, scope, f.replace(/\.ya?ml$/, ""));
  });
}

/** Built-in pipelines: usable by name, and the starting point for `clamux pipeline init`. */
export function templates(): Pipeline[] {
  return Object.entries(TEMPLATES).map(([name, text]) => parsePipeline(text, `template:${name}`, "template", name) as Pipeline);
}

/**
 * Every pipeline a project can use: its own (.clamux/pipelines), yours (~/.clamux/pipelines), then the built-in
 * templates. A name defined in more than one place resolves to the first; the others are listed as shadowed.
 */
export function listPipelines(project: string | null): Array<Pipeline | Broken> {
  return [
    ...(project ? readDir(projectPipelineDir(project), "project") : []),
    ...readDir(userPipelineDir(), "user"),
    ...templates(),
  ];
}

/** The pipeline a name resolves to for a project, or why it can't be used. */
export function findPipeline(project: string | null, name: string): Pipeline | Broken | null {
  return listPipelines(project).find((p) => p.name === name) ?? null;
}

/** Reads a pipeline from a file path (for `clamux pipeline check <file>`). */
export function loadPipelineFile(file: string): Pipeline | Broken {
  const name = path.basename(file).replace(/\.ya?ml$/, "");
  return parsePipeline(fs.readFileSync(file, "utf8"), path.resolve(file), "project", name);
}

/** Variables the runner fills in, besides the pipeline's inputs. */
export const PROMPT_VARS = ["task", "project", "branch", "base", "round", "feedback", "changes", "stages", "previous"];

function templateVars(t: string): string[] {
  return [...t.matchAll(/\{\{\s*[#^/]?\s*([\w.-]+)\s*\}\}/g)].map((m) => m[1]!);
}

export type Vars = Record<string, string | string[] | Record<string, string> | undefined>;

function lookup(vars: Vars, key: string): string | string[] | undefined {
  const [head, ...rest] = key.split(".");
  const v = vars[head!];
  if (!rest.length) return typeof v === "object" && !Array.isArray(v) ? undefined : v;
  return v && typeof v === "object" && !Array.isArray(v) ? v[rest.join(".")] : undefined;
}

const filled = (v: string | string[] | undefined) => (Array.isArray(v) ? v.length > 0 : !!v && v.trim() !== "");

/**
 * Fills a prompt: {{name}} is the value (a list becomes numbered lines), {{#name}}...{{/name}} is kept only when
 * the value is set, {{^name}}...{{/name}} only when it is not. {{previous.<stage>}} is that stage's summary.
 */
export function render(template: string, vars: Vars): string {
  const sections = /\{\{\s*([#^])\s*([\w.-]+)\s*\}\}([\s\S]*?)\{\{\s*\/\s*\2\s*\}\}/g;
  let out = template;
  for (let i = 0; i < 5 && sections.test(out); i++) {
    sections.lastIndex = 0;
    out = out.replace(sections, (_m, kind: string, key: string, body: string) => (filled(lookup(vars, key)) === (kind === "#") ? body : ""));
  }
  out = out.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_m, key: string) => {
    const v = lookup(vars, key);
    return Array.isArray(v) ? v.map((x, i) => `${i + 1}. ${x}`).join("\n") : (v ?? "");
  });
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** Stage ids in order, with the stages of a parallel stage inside it. */
export function stageNames(p: Pipeline): string {
  return p.stages.map((s) => (s.type === "parallel" ? `${s.id} (${s.stages.map((x) => x.id).join(" ∥ ")})` : s.id)).join(" → ");
}

/** Whether a prompt shows the feedback: `{{feedback}}` or a `{{#feedback}}...{{/feedback}}` section. */
export function usesFeedback(prompt: string): boolean {
  return /\{\{\s*#?\s*feedback\s*\}\}/.test(prompt);
}

export const FEEDBACK_HEADING = "## Feedback from the previous round";

/**
 * The prompt an agent gets: the template filled in, plus the feedback in its own section when there is some and the
 * template does not show it. Without this a reject note (or a reviewer's notes) sent to a stage whose prompt has no
 * `{{feedback}}` would be lost without a word.
 */
export function stagePrompt(template: string, vars: Vars): string {
  const text = render(template, vars);
  const fb = typeof vars.feedback === "string" ? vars.feedback.trim() : "";
  return fb && !usesFeedback(template) ? `${text}\n\n${FEEDBACK_HEADING}\n\n${fb}` : text;
}

/**
 * Agent stages a task can be sent back to with feedback (the target of a goto, or of a reject: the stage's `reject`
 * goto or, without one, the first agent stage) whose prompt does not show it. Not an error: the runner appends the
 * feedback to those prompts. Each entry is a line for `clamux pipeline check`.
 */
export function feedbackNotes(p: Pipeline): string[] {
  const from = new Map<string, string[]>();
  const add = (to: string, by: string) => from.set(to, [...(from.get(to) ?? []), by]);
  for (const s of p.stages) for (const g of s.goto) add(g.to, `${s.id} on ${g.on}`);
  // A reject from a stage without a reject goto lands on the first agent stage.
  const first = p.stages.find((s) => s.type === "agent" || s.type === "parallel");
  if (first && !(from.get(first.id) ?? []).some((b) => / on reject$/i.test(b))) add(first.id, "a reject");
  const notes: string[] = [];
  for (const s of p.stages) {
    const by = from.get(s.id);
    if (!by) continue;
    const agents = s.type === "agent" ? [s] : s.type === "parallel" ? s.stages : [];
    for (const a of agents) {
      if (usesFeedback(a.prompt)) continue;
      notes.push(`stage "${a.id}" gets feedback (${by.join(", ")}) but its prompt has no {{feedback}}: it is appended at the end, under "${FEEDBACK_HEADING}"`);
    }
  }
  return notes;
}

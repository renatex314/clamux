import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { readAccounts } from "../accounts.js";
import { selfPath } from "../paths.js";
import { fmtUsd } from "../usage/format.js";
import {
  feedbackNotes, findPipeline, isBroken, listPipelines, loadPipelineFile, projectPipelineDir, samePath, stageNames, userPipelineDir,
  type Broken, type Pipeline,
} from "./defs.js";
import { diffText } from "./git.js";
import { Runner, answerTask, approveTask, rejectTask, removeTaskAll, retryTask } from "./runner.js";
import {
  EVENTS_FILE, PIPE_DIR, RUNNER_LOG, kickTask, listTasks, newTask, readRunner, readTask, validTaskId, writeControl, writeRunner, writeTask,
  type Task,
} from "./tasks.js";
import { TEMPLATES } from "./templates.js";
import { markdownRows, wantsMarkdown } from "./markdown.js";
import { stageMark } from "./view.js";

export const PIPELINE_HELP = `clamux pipeline - run tasks through pipelines of agents, checks and your approval

  clamux pipeline ls [--all]                 tasks (--all: finished ones too)
  clamux pipeline new <id> [-p <pipeline>] [--dir <project>] [-A <account>] [--goal <text>] [--set <input>=<value>]...
                                             queue a task; list inputs take --set more than once; --dir defaults
                                             to the pipeline's dir:, else this folder; --account to the
                                             pipeline's account:, else the default login ("default")
  clamux pipeline add <task.yaml>            queue a task from a file (id, pipeline, dir, account, inputs; dir
                                             defaults to the pipeline's dir:, else the file's folder)
  clamux pipeline show <id>                  stages, checks, review, flags, cost and history
  clamux pipeline diff <id>                  the task's changes against its base
  clamux pipeline approve <id>               approve (at the end: merge into the base branch; nothing is pushed)
  clamux pipeline answer <id> -m <text> | -m - | -F <file>
                                             answer the questions of a task that asks you (?): the same stage
                                             goes on with your answer (-m -: read it from stdin)
  clamux pipeline reject <id> [-m <note>] [--discard]
                                             send it back with your note, or end it and delete its branch
  clamux pipeline retry <id> [-m <note>]     run the stage a stopped task stopped at again; its agent gets your
                                             note, with the reason it stopped
  clamux pipeline rm <id>                    delete a task, its sessions and its worktree
  clamux pipeline attach <id> [<stage>]      open the session of a stage (detach with Ctrl-b d)
  clamux pipeline run [--parallel N] [--until-idle]
                                             run the queue in this terminal, printing what happens
  clamux pipeline start [--parallel N] | stop | status
                                             the same runner in the background; stop leaves the stage sessions
                                             working, and the next start resumes them (no new round)
  clamux pipeline parallel [<N>]             show or change how many tasks the runner runs at once, while it
                                             runs: more starts queued tasks now, fewer stops none
  clamux pipeline kick <id>                  start a queued task now, even with every slot taken
  clamux pipeline log [-f]                   what the runner did (-f: keep following)
  clamux pipeline pipelines [--dir <project>]
                                             pipelines this project can use, and whether they are valid
  clamux pipeline check [<file>...]          validate pipeline files (default: the project's and yours)
  clamux pipeline init <template> [--as <name>] [--user]
                                             copy a built-in pipeline into .clamux/pipelines (or ~/.clamux/pipelines)

Pipelines are YAML files in .clamux/pipelines/ (the project's) or ~/.clamux/pipelines/ (yours); the built-in
ones are ${Object.keys(TEMPLATES).join(", ")}.`;

function die(msg: string): never {
  console.error(`clamux pipeline: ${msg}`);
  process.exit(1);
}

const age = (ms: number) => {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  return s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

/** What a task is doing, in a word or two: the stage it is in, or how it ended. */
export function taskState(t: Task): string {
  if (t.status === "running") return Object.keys(t.visits).length ? lastStage(t) : "starting";
  return t.status === "awaiting" ? "awaiting you" : t.status === "asking" ? "? asks you" : t.status;
}

function lastStage(t: Task): string {
  const p = findPipeline(t.project, t.pipeline);
  return p && !isBroken(p) ? (p.stages[t.stage]?.label ?? "finishing") : "running";
}

/** The account a task runs under, by name ("default": the default login). */
export function shownAccount(t: Task, p?: Pipeline | Broken | null): string {
  if (t.account) return t.account;
  const def = p === undefined ? findPipeline(t.project, t.pipeline) : p;
  return (def && !isBroken(def) ? def.account : undefined) || "default";
}

/** The accounts a task can run under: "default" and the Claude Code accounts (pipeline stages are Claude Code). */
export function taskAccounts(): string[] {
  const named = Object.entries(readAccounts()).filter(([, a]) => (a.agent ?? "claude") === "claude").map(([n]) => n).sort();
  return ["default", ...named.filter((n) => n !== "default")];
}

const pad = (s: string, n: number) => (s.length >= n ? s.slice(0, n - 1) + " " : s + " ".repeat(n - s.length));

function printTasks(all: boolean): void {
  const tasks = listTasks().filter((t) => all || !["merged", "done", "rejected"].includes(t.status));
  if (!tasks.length) return void console.log(all ? "no tasks" : "no tasks (clamux pipeline new <id> to queue one; --all shows finished ones)");
  console.log(`${pad("ID", 19)}${pad("PROJECT", 16)}${pad("PIPELINE", 14)}${pad("ACCOUNT", 12)}${pad("STATUS", 16)}${pad("ROUND", 7)}${pad("FLAGS", 7)}${pad("COST", 9)}AGE`);
  for (const t of tasks) {
    const round = Math.max(0, ...Object.values(t.visits));
    console.log(
      `${pad(t.id, 19)}${pad(path.basename(t.project), 16)}${pad(t.pipeline, 14)}${pad(shownAccount(t), 12)}${pad(taskState(t), 16)}${pad(round ? String(round) : "-", 7)}` +
        `${pad(t.flags.length ? String(t.flags.length) : "-", 7)}${pad(t.cost ? fmtUsd(t.cost) : "-", 9)}${age(t.createdAt)}`,
    );
  }
  const r = readRunner();
  console.log(r ? `\nrunner: on (pid ${r.pid}, ${r.parallel} parallel)` : "\nrunner: off (clamux pipeline start, or run to watch it)");
}

/** A path as people read it: relative inside the project, ~ under the home folder. */
function shortPath(file: string, project: string): string {
  if (file.startsWith(project + path.sep)) return path.relative(project, file);
  const h = process.env.HOME;
  return h && file.startsWith(h + path.sep) ? "~" + file.slice(h.length) : file;
}

/**
 * A task's details, as lines of text (`clamux pipeline show`; the dashboard draws them from ./view.ts). With
 * `markdown` (a terminal), what the agents wrote is drawn styled and wrapped to `width`; else it is the raw text, as
 * it is copied and as scripts read it.
 */
export function taskDetails(t: Task, opts: { markdown?: boolean; width?: number } = {}): string[] {
  const p = findPipeline(t.project, t.pipeline);
  const out: string[] = [];
  const text = (s: string) => {
    if (opts.markdown) out.push(...markdownRows(s, Math.max(20, opts.width ?? 80), "  "));
    else for (const l of s.split("\n")) out.push(`  ${l}`);
  };
  const head = t.status === "asking" ? " · questions below" : t.message ? ` · ${t.message.split("\n")[0]}` : "";
  out.push(`${t.id} · ${path.basename(t.project)} · ${taskState(t)}${head}`);
  if (t.status === "asking") {
    out.push("", `questions for you (${p && !isBroken(p) ? p.stages[t.stage]?.id ?? "?" : "?"})`);
    text(t.message ?? "");
    out.push(`  → clamux pipeline answer ${t.id} -m "1: a  2: b"`);
  }
  const defs = p && !isBroken(p) ? p.inputs : {};
  for (const [k, v] of Object.entries(t.inputs)) {
    const label = defs[k]?.label ?? k;
    if (Array.isArray(v)) { if (v.length) { out.push(`${label}:`); v.forEach((x, i) => out.push(`  ${i + 1}. ${x}`)); } }
    else if (v) out.push(`${label}: ${v}`);
  }
  out.push("");
  out.push(`pipeline  ${t.pipeline}${p ? ` · ${shortPath(p.source, t.project)}` : " (not found)"}`);
  out.push(`account   ${shownAccount(t, p)}`);
  if (p && !isBroken(p)) {
    out.push(`stages    ${p.stages.map((s, i) => `${stageMark(t, i, s.id)} ${s.id}`).join(" ── ")}`);
  }
  if (t.branch) out.push(`branch    ${t.branch}${t.head ? ` @ ${t.head.slice(0, 7)}` : ""} (from ${t.base}${t.baseCommit ? ` @ ${t.baseCommit.slice(0, 7)}` : ""})`);
  for (const r of Object.entries(t.results)) {
    const [id, res] = r;
    if (res.checks) out.push(`${pad(id, 10)}${res.checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.cmd} ${(c.ms / 1000).toFixed(1)}s`).join("  ")}`);
  }
  for (const f of t.flags) out.push(`flag      ⚑ ${f}`);
  out.push(`cost      ${fmtUsd(t.cost)}${Object.keys(t.sessions).length ? ` · sessions ${[...new Set(Object.values(t.sessions))].join(" ")}` : ""}`);
  for (const [id, res] of Object.entries(t.results)) {
    if (!res.summary) continue;
    out.push("", `${id} (round ${res.round}) → ${res.outcome}`);
    text(res.summary);
  }
  if (t.feedback) { out.push("", "feedback for the next round"); text(t.feedback.split("\n").slice(0, 12).join("\n")); }
  if (t.status !== "asking" && t.message && t.message.includes("\n")) { out.push("", "why it stopped"); for (const l of t.message.split("\n")) out.push(`  ${l}`); }
  out.push("", "history");
  for (const e of t.history.slice(-14)) out.push(`  ${new Date(e.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} ${e.stage ? `${e.stage} ` : ""}${e.text}`);
  return out;
}

/** Turns `--set k=v` and named flags into the pipeline's inputs; list inputs collect every value. */
function buildInputs(p: Pipeline, sets: string[], extra: Record<string, string | undefined>): Task["inputs"] {
  const inputs: Task["inputs"] = {};
  const put = (k: string, v: string) => {
    const def = p.inputs[k];
    if (!def) die(`${p.name} has no input "${k}" (it has: ${Object.keys(p.inputs).join(", ") || "none"})`);
    if (def.type === "list") inputs[k] = [...((inputs[k] as string[] | undefined) ?? []), v];
    else inputs[k] = v;
  };
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) put(k, v);
  for (const s of sets) {
    const i = s.indexOf("=");
    if (i < 1) die(`--set takes <input>=<value>, got "${s}"`);
    put(s.slice(0, i), s.slice(i + 1));
  }
  return inputs;
}

/** Why a pipeline with a dir: can't run in another folder. */
export const pinnedError = (p: Pipeline, project: string) =>
  `pipeline "${p.name}" runs only in ${p.dir} (its dir:), not in ${project}; leave the folder out to use it`;

/**
 * The folder a task runs in and the pipeline it resolves to there: the folder given, else the pipeline's dir:,
 * else `fallback`. A folder given that is not the pipeline's dir: is refused.
 */
export function resolveProject(name: string, given: string | undefined, fallback: string):
  { ok: true; project: string; pipeline: Pipeline } | { ok: false; error: string } {
  const look = (dir: string): { ok: true; pipeline: Pipeline } | { ok: false; error: string } => {
    const p = findPipeline(dir, name);
    if (!p) return { ok: false, error: `no pipeline "${name}" (clamux pipeline pipelines)` };
    if (isBroken(p)) return { ok: false, error: `pipeline "${name}" has errors:\n  ${p.errors.join("\n  ")}` };
    return { ok: true, pipeline: p };
  };
  const start = given ?? fallback;
  const here = look(start);
  if (!here.ok) return here;
  const pin = here.pipeline.dir;
  if (!pin || samePath(pin, start)) return { ok: true, project: start, pipeline: here.pipeline };
  if (given !== undefined) return { ok: false, error: pinnedError(here.pipeline, given) };
  // Looked up again from its own folder, where the runner will look for it (a project pipeline there may shadow it).
  const there = look(pin);
  if (!there.ok) return there;
  if (there.pipeline.dir && !samePath(there.pipeline.dir, pin)) return { ok: false, error: pinnedError(there.pipeline, pin) };
  return { ok: true, project: pin, pipeline: there.pipeline };
}

/** Checks a task's inputs against the pipeline and queues it. Shared with the dashboard. */
export function queueTask(
  id: string, project: string, pipelineName: string, inputs: Task["inputs"], account?: string,
): { ok: true; task: Task } | { ok: false; error: string } {
  if (!validTaskId(id)) return { ok: false, error: "the id may only contain letters, digits, - and _ (max 24, starting with a letter or digit)" };
  if (readTask(id)) return { ok: false, error: `a task '${id}' already exists` };
  if (!fs.existsSync(project) || !fs.statSync(project).isDirectory()) return { ok: false, error: `not a directory: ${project}` };
  const p = findPipeline(project, pipelineName);
  if (!p) return { ok: false, error: `no pipeline "${pipelineName}" (clamux pipeline pipelines)` };
  if (isBroken(p)) return { ok: false, error: `pipeline "${pipelineName}" has errors: ${p.errors.join("; ")}` };
  if (p.dir && !samePath(p.dir, project)) return { ok: false, error: pinnedError(p, project) };
  for (const [k, d] of Object.entries(p.inputs)) {
    const v = inputs[k];
    if (d.required && (!v || (Array.isArray(v) && !v.length))) return { ok: false, error: `${p.name} needs "${k}"` };
  }
  // Fixed in the task now, so a later change to the pipeline's account: does not move it.
  const acct = account || p.account || "default";
  const valid = taskAccounts();
  if (!valid.includes(acct)) {
    const from = account ? "" : ` (the account: of pipeline "${p.name}")`;
    return { ok: false, error: `no account "${acct}"${from}; the accounts are: ${valid.join(", ")} (clamux account ls)` };
  }
  const t = newTask(id, project, p.name, inputs, acct);
  writeTask(t);
  return { ok: true, task: t };
}

function printPipelines(project: string): void {
  const all = listPipelines(project);
  const seen = new Set<string>();
  let scope = "";
  for (const p of all) {
    if (p.scope !== scope) {
      scope = p.scope;
      console.log(scope === "project" ? `─ this project · ${projectPipelineDir(project)}` : scope === "user" ? `─ yours · ${userPipelineDir()}` : "─ built in (clamux pipeline init <name> to copy and change one)");
    }
    const shadowed = seen.has(p.name);
    seen.add(p.name);
    if (isBroken(p)) {
      console.log(`  ✗ ${pad(p.name, 14)}${p.errors.length} error${p.errors.length > 1 ? "s" : ""}`);
      for (const e of p.errors) console.log(`      ${e}`);
    } else {
      console.log(`  ✓ ${pad(p.name, 14)}${stageNames(p)}${shadowed ? "  (shadowed by the one above)" : ""}`);
      if (p.description) console.log(`    ${" ".repeat(14)}${p.description}`);
      if (p.dir) console.log(`    ${" ".repeat(14)}runs in ${p.dir}`);
    }
  }
}

function startBackground(parallel: number | undefined): Promise<void> | void {
  const r = readRunner();
  if (r) return parallel === undefined || parallel === r.parallel
    ? void console.log(`the runner is already on (pid ${r.pid}, ${r.parallel} parallel)`)
    : setParallel(parallel);
  const n = parallel ?? 2;
  const pid = startRunner(n);
  console.log(`runner started (pid ${pid}, ${n} parallel) · clamux pipeline log -f to follow it`);
}

/** A --parallel value: a whole number from 1. */
function parallelArg(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) die(`--parallel takes a whole number from 1, not "${v}"`);
  return n;
}

/** Changes the running runner's limit; it reads it within a second, without stopping any task. */
async function setParallel(n: number): Promise<void> {
  const r = readRunner();
  if (!r) die(`the runner is off; start it with: clamux pipeline start --parallel ${n}`);
  if (r.parallel === n) return void console.log(`the runner already runs ${n} parallel`);
  writeControl({ parallel: n });
  let taken = false;
  for (let i = 0; i < 50 && !taken; i++) {
    await new Promise((res) => setTimeout(res, 100));
    const now = readRunner();
    if (!now) die("the runner stopped before it took the new limit");
    taken = now.parallel === n;
  }
  // A runner from before this command never reads the control file.
  if (!taken) die(`the runner (pid ${r.pid}) has not taken the new limit; if it is from an older clamux, stop and start it`);
  const running = listTasks().filter((t) => t.status === "running").length;
  const queued = listTasks().filter((t) => t.status === "queued").length;
  const note = n < running ? ` · the ${running} running keep going; no new task starts until fewer than ${n} run`
    : queued ? " · queued tasks start in the free slots" : "";
  console.log(`parallel: ${r.parallel} -> ${n}${note}`);
}

export function stopRunner(): boolean {
  const r = readRunner();
  if (!r) return false;
  try { process.kill(r.pid, "SIGTERM"); } catch { writeRunner(null); }
  return true;
}

/** Starts the runner in the background (its output goes to ~/.clamux/pipeline/runner.log). */
export function startRunner(parallel = 2): number | undefined {
  const r = readRunner();
  if (r) return r.pid;
  fs.mkdirSync(PIPE_DIR(), { recursive: true });
  const log = fs.openSync(RUNNER_LOG(), "a");
  const child = spawn(process.execPath, [selfPath(), "pipeline", "run", "--parallel", String(parallel), "--quiet"], { detached: true, stdio: ["ignore", log, log], env: process.env });
  child.unref();
  fs.closeSync(log);
  return child.pid;
}

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function printEvent(line: string): void {
  try {
    const e = JSON.parse(line) as { t: number; task: string; stage?: string; text: string };
    console.log(`${clock(e.t)}  ${pad(e.task, 18)}${pad(e.stage ?? "", 11)}${e.text}`);
  } catch { /* partial line */ }
}

async function followLog(follow: boolean): Promise<void> {
  const file = EVENTS_FILE();
  let pos = 0;
  try {
    const text = fs.readFileSync(file, "utf8");
    text.split("\n").slice(-40).forEach((l) => l && printEvent(l));
    pos = Buffer.byteLength(text);
  } catch { if (!follow) return void console.log("nothing yet"); }
  while (follow) {
    await new Promise((r) => setTimeout(r, 1000));
    let size = 0;
    try { size = fs.statSync(file).size; } catch { continue; }
    if (size <= pos) { pos = Math.min(pos, size); continue; }
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - pos);
    fs.readSync(fd, buf, 0, buf.length, pos);
    fs.closeSync(fd);
    pos = size;
    buf.toString("utf8").split("\n").forEach((l) => l && printEvent(l));
  }
}

export async function runPipeline(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case undefined:
    case "-h":
    case "--help":
    case "help":
      return void console.log(PIPELINE_HELP);
    case "ls": {
      const { values } = parseArgs({ args: rest, options: { all: { type: "boolean", short: "a" }, json: { type: "boolean" } } });
      if (values.json) return void console.log(JSON.stringify(listTasks(), null, 2));
      return printTasks(!!values.all);
    }
    case "new": {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true,
        options: {
          pipeline: { type: "string", short: "p" }, dir: { type: "string", short: "d" }, goal: { type: "string", short: "g" },
          set: { type: "string", short: "s", multiple: true }, account: { type: "string", short: "A" },
        },
      });
      const id = positionals[0] ?? die("usage: clamux pipeline new <id> [-p <pipeline>] [--goal <text>] [--set <input>=<value>]...");
      const name = values.pipeline ?? "code-change";
      const where = resolveProject(name, values.dir === undefined ? undefined : path.resolve(values.dir), path.resolve("."));
      if (!where.ok) die(where.error);
      const { project, pipeline: p } = where;
      const r = queueTask(id, project, name, buildInputs(p, values.set ?? [], { goal: values.goal }), values.account);
      if (!r.ok) die(r.error);
      const acct = r.task.account !== "default" ? ` · account ${r.task.account}` : "";
      console.log(`queued ${id} (${name}: ${stageNames(p)})${p.dir ? ` in ${project}` : ""}${acct}${readRunner() ? "" : " · the runner is off: clamux pipeline start"}`);
      return;
    }
    case "add": {
      const file = rest[0] ?? die("usage: clamux pipeline add <task.yaml>");
      const raw = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      if (!raw || typeof raw !== "object") die("the task file must be a mapping (id, pipeline, dir, account, inputs)");
      const id = String(raw.id ?? path.basename(file).replace(/\.ya?ml$/, ""));
      const given = raw.dir ?? raw.project;
      const name = String(raw.pipeline ?? "code-change");
      const where = resolveProject(name, given === undefined || given === null ? undefined : path.resolve(path.dirname(file), String(given)), path.resolve(path.dirname(file)));
      if (!where.ok) die(where.error);
      const project = where.project;
      const inputs: Task["inputs"] = {};
      const fields = (raw.inputs && typeof raw.inputs === "object" ? raw.inputs : {}) as Record<string, unknown>;
      for (const [k, v] of Object.entries(fields)) inputs[k] = Array.isArray(v) ? v.map(String) : String(v);
      if (raw.account !== undefined && raw.account !== null && typeof raw.account !== "string") die("account must be the name of an account");
      const r = queueTask(id, project, name, inputs, typeof raw.account === "string" ? raw.account : undefined);
      if (!r.ok) die(r.error);
      return void console.log(`queued ${id}${r.task.account !== "default" ? ` (account ${r.task.account})` : ""}`);
    }
    case "show": {
      const t = readTask(rest[0] ?? die("usage: clamux pipeline show <id>")) ?? die(`no task '${rest[0]}'`);
      const markdown = wantsMarkdown(process.stdout);
      return void taskDetails(t, { markdown, width: process.stdout.columns }).forEach((l) => console.log(l));
    }
    case "diff": {
      const t = readTask(rest[0] ?? die("usage: clamux pipeline diff <id>")) ?? die(`no task '${rest[0]}'`);
      if (!t.baseCommit || !t.worktree || !fs.existsSync(t.worktree)) die(`'${t.id}' has no worktree (yet, or anymore)`);
      return void process.stdout.write(await diffText(t.worktree, t.baseCommit));
    }
    case "approve": {
      const r = await approveTask(rest[0] ?? die("usage: clamux pipeline approve <id>"));
      console.log(r.message);
      if (!r.ok) process.exit(1);
      return;
    }
    case "answer": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { message: { type: "string", short: "m" }, file: { type: "string", short: "F" } } });
      const usage = 'usage: clamux pipeline answer <id> -m "1: a  2: b" (or -m - for stdin, -F <file>)';
      const id = positionals[0] ?? die(usage);
      if (values.message !== undefined && values.file !== undefined) die("give the answer with -m or -F, not both");
      const text = values.file !== undefined ? fs.readFileSync(values.file, "utf8")
        : values.message === "-" ? fs.readFileSync(0, "utf8")
        : values.message ?? die(usage);
      const r = answerTask(id, text);
      console.log(r.message);
      if (!r.ok) process.exit(1);
      return;
    }
    case "reject": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { message: { type: "string", short: "m" }, discard: { type: "boolean" } } });
      const r = await rejectTask(positionals[0] ?? die("usage: clamux pipeline reject <id> [-m <note>] [--discard]"), values.message ?? "", !!values.discard);
      console.log(r.message);
      if (!r.ok) process.exit(1);
      return;
    }
    case "retry": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { message: { type: "string", short: "m" } } });
      const r = retryTask(positionals[0] ?? die("usage: clamux pipeline retry <id> [-m <note>]"), values.message);
      console.log(r.message);
      if (!r.ok) process.exit(1);
      return;
    }
    case "rm": {
      const r = await removeTaskAll(rest[0] ?? die("usage: clamux pipeline rm <id>"));
      console.log(r.message);
      if (!r.ok) process.exit(1);
      return;
    }
    case "attach": {
      const t = readTask(rest[0] ?? die("usage: clamux pipeline attach <id> [<stage>]")) ?? die(`no task '${rest[0]}'`);
      const names = Object.entries(t.sessions);
      if (!names.length) die(`'${t.id}' has not started a session yet`);
      const name = rest[1] ? t.sessions[rest[1]] ?? die(`no session for stage "${rest[1]}" (${names.map(([k]) => k).join(", ")})`) : names[names.length - 1]![1];
      const { attachSession } = await import("../attach.js");
      const r = await attachSession(name);
      if (!r.ok) die(r.error);
      return;
    }
    case "run": {
      const { values } = parseArgs({ args: rest, options: { parallel: { type: "string", short: "n" }, "until-idle": { type: "boolean" }, quiet: { type: "boolean" } } });
      const other = readRunner();
      if (other && other.pid !== process.pid) die(`a runner is already on (pid ${other.pid}); clamux pipeline stop first`);
      const parallel = parallelArg(values.parallel) ?? 2;
      const ac = new AbortController();
      const stop = () => { if (!ac.signal.aborted) { ac.abort(); if (!values.quiet) console.log("\nrunner stopping · tasks in progress keep their sessions; the next run picks them up"); } };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      if (!values.quiet) console.log(`runner: ${parallel} parallel · Ctrl-C stops the runner, not the tasks' sessions`);
      const runner = new Runner({
        parallel, signal: ac.signal,
        log: (task, stage, text) => console.log(`${clock(Date.now())}  ${pad(task, 18)}${pad(stage === "-" ? "" : stage, 11)}${text}`),
      });
      await runner.loop(!!values["until-idle"]);
      return;
    }
    case "start": {
      const { values } = parseArgs({ args: rest, options: { parallel: { type: "string", short: "n" } } });
      return startBackground(parallelArg(values.parallel));
    }
    case "parallel": {
      if (rest.length > 1) die("usage: clamux pipeline parallel [<N>]");
      if (rest[0] === undefined) {
        const r = readRunner();
        return void console.log(r ? `${r.parallel} parallel` : "the runner is off (clamux pipeline start --parallel N)");
      }
      return setParallel(parallelArg(rest[0])!);
    }
    case "kick": {
      const id = rest[0] ?? die("usage: clamux pipeline kick <id>");
      const t = readTask(id) ?? die(`no task '${id}'`);
      if (t.status !== "queued") die(`'${id}' is ${taskState(t)}, not queued; kick starts a queued task`);
      kickTask(id);
      const r = readRunner();
      return void console.log(r ? `${id} starts now (outside the ${r.parallel} parallel)` : `${id} starts as soon as the runner is on: clamux pipeline start`);
    }
    case "stop":
      return void console.log(stopRunner() ? "runner stopping (tasks keep their sessions; start picks them up)" : "the runner is not on");
    case "status": {
      const r = readRunner();
      console.log(r ? `runner: on · pid ${r.pid} · ${r.parallel} parallel · since ${clock(r.startedAt)}` : "runner: off");
      const ts = listTasks();
      const n = (s: Task["status"]) => ts.filter((t) => t.status === s).length;
      return void console.log(`tasks: ${n("running")} running · ${n("asking")} asking you · ${n("awaiting")} awaiting you · ${n("needs-you")} need you · ${n("queued")} queued`);
    }
    case "log": {
      const { values } = parseArgs({ args: rest, options: { follow: { type: "boolean", short: "f" } } });
      return followLog(!!values.follow);
    }
    case "pipelines": {
      const { values } = parseArgs({ args: rest, options: { dir: { type: "string", short: "d" } } });
      return printPipelines(path.resolve(values.dir ?? "."));
    }
    case "check": {
      const files = rest.length ? rest : [];
      const items = files.length ? files.map((f) => loadPipelineFile(f)) : listPipelines(path.resolve(".")).filter((p) => p.scope !== "template");
      if (!items.length) return void console.log("no pipeline files here (.clamux/pipelines) or in ~/.clamux/pipelines");
      let bad = 0;
      for (const p of items) {
        if (isBroken(p)) { bad++; console.log(`✗ ${p.name} (${p.source})`); p.errors.forEach((e) => console.log(`    ${e}`)); }
        else {
          console.log(`✓ ${p.name} (${p.source}): ${stageNames(p)}`);
          for (const n of feedbackNotes(p)) console.log(`    note: ${n}`);
        }
        for (const w of p.warnings ?? []) console.log(`    warning: ${w}`);
      }
      if (bad) process.exit(1);
      return;
    }
    case "init": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { as: { type: "string" }, user: { type: "boolean" } } });
      const tpl = positionals[0] ?? die(`usage: clamux pipeline init <template> [--as <name>] [--user] (templates: ${Object.keys(TEMPLATES).join(", ")})`);
      const text = TEMPLATES[tpl] ?? die(`no template "${tpl}" (${Object.keys(TEMPLATES).join(", ")})`);
      const name = values.as ?? tpl;
      const dir = values.user ? userPipelineDir() : projectPipelineDir(path.resolve("."));
      const file = path.join(dir, `${name}.yaml`);
      if (fs.existsSync(file)) die(`${file} already exists`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, text.replace(/^name: .*$/m, `name: ${name}`));
      return void console.log(`wrote ${file} · change it, then: clamux pipeline check`);
    }
    default:
      die(`unknown subcommand '${sub}'\n\n${PIPELINE_HELP}`);
  }
}

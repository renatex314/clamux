import { Clamux } from "../client.js";
import { readGroups, setGroup } from "../sessions.js";
import { limitStatus } from "../usage/limits.js";
import { transcriptCost } from "../usage/scan.js";
import { StageError, agentArgs, awaitTurn, ensureTrusted, extractJson, lastLines, replyFooter, turn, turnPending, waitReady } from "./agent.js";
import {
  findPipeline, isBroken, isQuestion, isSuccess, stagePrompt, stageQuestions, type AgentStage, type Pipeline, type Stage, type Vars,
} from "./defs.js";
import {
  changes, commitAll, currentBranch, ensureWorktree, git, isRepo, mergeInto, removeWorktree, run, scopeFlags,
} from "./git.js";
import {
  FINISHED, clearKick, listKicks, listTasks, logEvent, readControl, readTask, removeTask, taskAccount, worktreeDir, writeControl, writeRunner, writeTask,
  type Check, type StageResult, type Task,
} from "./tasks.js";

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((r) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true });
});

/** Group the pipeline's sessions go in, so they fold away on the sessions tab. */
export const SESSION_GROUP = "pipeline";

/** A session name for a task's stage: `<task>-<stage>`, within clamux's 32 characters. */
export function sessionName(taskId: string, stageId: string): string {
  return `${taskId}-${stageId}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 32);
}

const listOf = (v: string | string[] | undefined) => (Array.isArray(v) ? v : v ? [v] : []);

function needsYou(t: Task, message: string, stage?: string): void {
  t.status = "needs-you";
  t.message = message;
  logEvent(t, `needs you: ${message.split("\n")[0]}`, stage);
}

/** What a permission prompt on screen asks for: the line above "Do you want to ...", e.g. the command. */
export function deniedAction(screen: string): string {
  const lines = screen.split("\n").map((l) => l.replace(/[│╭╮╰╯─]/g, "").trim());
  const ask = lines.findIndex((l) => /^Do you want to/i.test(l));
  for (let i = ask - 1; ask > 0 && i >= Math.max(0, ask - 6); i--) {
    const l = lines[i]!;
    if (l && !/^(Bash command|Edit file|Create file|Read file|Fetch|Tool use)$/i.test(l) && !/^This command/i.test(l)) return l;
  }
  return ask >= 0 ? lines[ask]! : "a permission prompt";
}

/** Feedback still waiting for an agent, then the new one: neither is lost. */
const joinFeedback = (pending: string | null, next: string) => (pending?.trim() ? `${pending.trimEnd()}\n\n${next}` : next);

/** Feedback for the stage a goto sends the task back to. */
function feedbackFrom(stage: Stage, r: StageResult): string {
  if (stage.type === "run") {
    const bad = r.checks?.find((c) => !c.ok);
    return bad ? `The check \`${bad.cmd}\` failed:\n${bad.tail}` : "The checks failed.";
  }
  const parts = [r.summary ?? ""];
  const crit = r.json?.criteria;
  if (Array.isArray(crit)) {
    for (const c of crit) {
      if (c && typeof c === "object" && (c as { met?: unknown }).met === false) parts.push(`- criterion ${String((c as { criterion?: unknown }).criterion ?? "?")}: ${String((c as { note?: unknown }).note ?? "not met")}`);
    }
  }
  return `${stage.label} said:\n${parts.filter(Boolean).join("\n")}`;
}

/**
 * Runs queued tasks through their pipelines, `parallel` at a time. Stopping the runner (its signal) leaves running
 * tasks as they are; their sessions keep going, and the next runner picks them up where they were.
 *
 * The limit can change while it runs (`clamux pipeline parallel N` writes the control file, read every cycle): a
 * higher one takes from the queue at once, a lower one stops nothing and only takes again once below it.
 * `clamux pipeline kick <id>` starts a queued task outside the limit (it still counts while it runs).
 */
export class Runner {
  private cx = new Clamux();
  private active = new Map<string, Promise<void>>();
  private parallel: number;
  private startedAt = Date.now();
  constructor(
    private opts: { parallel: number; signal: AbortSignal; log: (task: string, stage: string, text: string) => void },
  ) {
    this.parallel = opts.parallel;
  }

  async loop(untilIdle = false): Promise<void> {
    // The limit given to this runner wins over one left by an earlier runner.
    writeControl({ parallel: this.parallel });
    writeRunner({ pid: process.pid, startedAt: this.startedAt, parallel: this.parallel });
    try {
      while (!this.opts.signal.aborted) {
        this.readLimit();
        const tasks = listTasks();
        for (const id of listKicks()) {
          clearKick(id);
          const t = tasks.find((x) => x.id === id);
          if (!t || t.status !== "queued" || this.active.has(id)) continue;
          this.opts.log(id, "-", `started now, outside the ${this.parallel} parallel`);
          this.start(id);
        }
        // Tasks left running by a runner that stopped come first, then the queue in order.
        const next = [...tasks.filter((t) => t.status === "running"), ...tasks.filter((t) => t.status === "queued")];
        for (const t of next) {
          if (this.active.size >= this.parallel) break;
          if (!this.active.has(t.id)) this.start(t.id);
        }
        if (untilIdle && !this.active.size && !listTasks().some((t) => t.status === "queued" || t.status === "running")) break;
        await sleep(1000, this.opts.signal);
      }
      await Promise.allSettled([...this.active.values()]);
    } finally {
      writeRunner(null);
      writeControl(null);
      for (const id of listKicks()) clearKick(id);
    }
  }

  /** Takes a new limit from the control file, if you set one. */
  private readLimit(): void {
    const c = readControl();
    if (!c || c.parallel === this.parallel) return;
    this.opts.log("-", "-", `parallel: ${this.parallel} -> ${c.parallel}${c.parallel < this.active.size ? ` (${this.active.size} running keep going)` : ""}`);
    this.parallel = c.parallel;
    writeRunner({ pid: process.pid, startedAt: this.startedAt, parallel: this.parallel });
  }

  private start(id: string): void {
    const p = this.work(id).catch((e) => this.opts.log(id, "-", `runner error: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => this.active.delete(id));
    this.active.set(id, p);
  }

  private log(t: Task, text: string, stage?: string): void {
    logEvent(t, text, stage);
    this.opts.log(t.id, stage ?? "-", text);
  }

  /** Moves one task forward until it waits for you, stops, or finishes. */
  private async work(id: string): Promise<void> {
    let t = readTask(id);
    if (!t) return;
    const signal = this.opts.signal;
    const found = findPipeline(t.project, t.pipeline);
    if (!found) { needsYou(t, `no pipeline named "${t.pipeline}" for ${t.project}`); return writeTask(t); }
    if (isBroken(found)) { needsYou(t, `pipeline "${t.pipeline}" has errors: ${found.errors[0]}`); return writeTask(t); }
    const p: Pipeline = found;
    if (t.status === "queued") {
      t.status = "running";
      t.message = undefined;
      writeTask(t);
    }
    try {
      await this.prepare(t, p);
    } catch (e) {
      needsYou(t, `could not prepare the workspace: ${e instanceof Error ? e.message : String(e)}`);
      return writeTask(t);
    }
    writeTask(t);
    while (!signal.aborted) {
      // Re-read: you may have cancelled the task meanwhile.
      const fresh = readTask(id);
      if (!fresh || fresh.status !== "running") return;
      t = fresh;
      const stage = p.stages[t.stage];
      if (!stage) return this.finish(t, p);
      let result: StageResult;
      try {
        result = await this.runStage(t, p, stage);
      } catch (e) {
        if (e instanceof StageError && e.kind === "aborted") return; // the runner stopped: pick up later
        const msg = e instanceof Error ? e.message : String(e);
        const cur = readTask(id);
        if (!cur) return;
        // The session the stage started (kept after a timeout, so you can look at it) must stay known to the task:
        // cancel, retry and rm stop sessions by that list.
        cur.sessions = { ...cur.sessions, ...t.sessions };
        // The stage logged into our copy (a retry, a denial...): keep that, it says how it came to this.
        const known = new Set(cur.history.map((e) => `${e.t}\0${e.text}`));
        cur.history.push(...t.history.filter((e) => !known.has(`${e.t}\0${e.text}`)));
        cur.history.sort((a, b) => a.t - b.t);
        needsYou(cur, `${stage.id}: ${msg}`, stage.id);
        return writeTask(cur);
      }
      const cur = readTask(id);
      if (!cur || cur.status !== "running") return;
      // Nothing else changes a running task (approve and reject need it waiting), so ours is current.
      t.results[stage.id] = result;
      if (stage.type !== "human") this.route(t, p, stage, result);
      writeTask(t);
      if (t.status !== "running") return;
    }
  }

  /** The task's branch and worktree (worktree pipelines), and the folder trusted for its sessions. */
  private async prepare(t: Task, p: Pipeline): Promise<void> {
    if (p.workspace === "dir") {
      t.worktree = t.project;
      ensureTrusted(t.project, taskAccount(t, p.account));
      return;
    }
    if (!(await isRepo(t.project))) throw new Error(`${t.project} is not a git repository (worktree pipelines need one)`);
    if (!t.base) t.base = p.base ?? (await currentBranch(t.project)) ?? undefined;
    if (!t.base) throw new Error("the project has no branch checked out; set base: in the pipeline");
    if (!t.baseCommit) t.baseCommit = (await git(t.project, "rev-parse", t.base)).trim();
    t.branch ??= `pipeline/${t.id}`;
    t.worktree ??= worktreeDir(t.id);
    await ensureWorktree(t.project, t.worktree, t.branch, t.baseCommit);
    ensureTrusted(t.worktree, taskAccount(t, p.account));
  }

  /**
   * The round of this stage's turns a stopped runner left in progress, when one can be resumed: its result is kept,
   * or its session still works on it (or finished and was not read). Turns that cannot be resumed are dropped.
   */
  private resumableRound(t: Task, stage: Stage): number | null {
    if (stage.type !== "agent" && stage.type !== "parallel") return null;
    const agents = stage.type === "parallel" ? stage.stages : [stage];
    const round = t.visits[stage.id] ?? 0;
    let any = false;
    for (const a of agents) {
      const pt = t.turns?.[a.id];
      if (!pt) continue;
      if (pt.round === round && pt.session === sessionName(t.id, a.id) && (pt.result || turnPending(this.cx, pt.session, pt.sentAt))) any = true;
      else delete t.turns![a.id];
    }
    return any && round > 0 ? round : null;
  }

  private clearTurns(t: Task, stage: Stage): void {
    if (!t.turns) return;
    for (const a of stage.type === "parallel" ? stage.stages : [stage]) delete t.turns[a.id];
    if (!Object.keys(t.turns).length) delete t.turns;
  }

  private async runStage(t: Task, p: Pipeline, stage: Stage): Promise<StageResult> {
    try {
      const r = await this.stage(t, p, stage);
      this.clearTurns(t, stage);
      return r;
    } catch (e) {
      // A runner that stops leaves its turns for the next one; anything else ends them (retry starts over).
      if (!(e instanceof StageError && e.kind === "aborted")) {
        this.clearTurns(t, stage);
        writeTask(t);
      }
      throw e;
    }
  }

  private async stage(t: Task, p: Pipeline, stage: Stage): Promise<StageResult> {
    const resumed = this.resumableRound(t, stage);
    if (resumed === null) t.visits[stage.id] = (t.visits[stage.id] ?? 0) + 1;
    const round = t.visits[stage.id]!;
    const start = Date.now();
    if (stage.type === "human") {
      t.status = "awaiting";
      t.message = stage.ask;
      this.log(t, "waiting for you", stage.id);
      writeTask(t);
      return { outcome: "awaiting", at: Date.now(), ms: 0, round };
    }
    this.log(t, resumed === null ? `started (round ${round})` : `resumed (round ${round}): the runner restarted while it ran`, stage.id);
    writeTask(t);
    if (stage.type === "run") {
      const checks: Check[] = [];
      for (const cmd of stage.run) {
        const r = await run(cmd, [], { cwd: t.worktree!, shell: true, timeoutMs: stage.timeout * 60_000 });
        const ok = r.code === 0 && !r.timedOut;
        checks.push({ cmd, ok, ms: r.ms, tail: lastLines(r.out, 40) + (r.timedOut ? `\n(stopped after ${stage.timeout} min)` : "") });
        this.log(t, `${ok ? "✓" : "✗"} ${cmd} (${(r.ms / 1000).toFixed(1)}s)`, stage.id);
        if (!ok) break;
      }
      const outcome = checks.every((c) => c.ok) ? "pass" : "fail";
      return { outcome, at: Date.now(), ms: Date.now() - start, round, checks };
    }
    const agents = stage.type === "parallel" ? stage.stages : [stage];
    const results = await Promise.all(agents.map((a) => this.runAgent(t, p, stage, a, round)));
    for (const [i, a] of agents.entries()) if (stage.type === "parallel") t.results[a.id] = results[i]!;
    t.feedback = null; // consumed
    if (p.workspace === "worktree" && agents.some((a) => !a.readOnly)) await this.commit(t, stage, round);
    const bad = results.find((r) => !isSuccess(r.outcome));
    const r0 = results[0]!;
    return stage.type === "parallel"
      ? { outcome: bad ? bad.outcome : "done", at: Date.now(), ms: Date.now() - start, round, summary: results.map((r, i) => `${agents[i]!.id}: ${r.summary ?? ""}`).join("\n") }
      : { ...r0, ms: Date.now() - start };
  }

  /** Commits what the agents changed and recomputes the scope flags. */
  private async commit(t: Task, stage: Stage, round: number): Promise<void> {
    const head = await commitAll(t.worktree!, `${t.id}: ${stage.id} round ${round}\n\n${String(t.inputs.goal ?? t.inputs.question ?? "").slice(0, 500)}`);
    if (head) {
      t.head = head;
      this.log(t, `committed ${head.slice(0, 7)}`, stage.id);
    }
    const files = await changes(t.worktree!, t.baseCommit!);
    t.flags = scopeFlags(files, listOf(t.inputs.allowedPaths));
  }

  private async waitForUsage(t: Task, p: Pipeline): Promise<void> {
    if (!p.pauseAt) return;
    let said = false;
    for (;;) {
      const st = limitStatus(taskAccount(t, p.account) ?? "default");
      const five = st?.five;
      if (!five || five.expired || five.projected < p.pauseAt || this.opts.signal.aborted) break;
      if (!said) this.log(t, `paused: the 5-hour limit is projected at ${Math.round(five.projected)}% (pauses over ${p.pauseAt}%)`);
      said = true;
      await sleep(60_000, this.opts.signal);
    }
  }

  private async vars(t: Task, round: number): Promise<Vars> {
    let changed = "";
    if (t.baseCommit && t.worktree && t.worktree !== t.project) {
      const files = await changes(t.worktree, t.baseCommit).catch(() => []);
      changed = files.map((f) => `${f.file} +${f.add} -${f.del}`).join("\n") || "(nothing yet)";
    }
    const previous: Record<string, string> = {};
    for (const [k, r] of Object.entries(t.results)) previous[k] = r.summary ?? r.outcome;
    return {
      ...t.inputs, task: t.id, project: t.project, branch: t.branch ?? "", base: t.base ?? "", round: String(round),
      feedback: t.feedback ?? "", changes: changed, previous,
    };
  }

  private async runAgent(t: Task, p: Pipeline, top: Stage, s: AgentStage, round: number): Promise<StageResult> {
    const name = sessionName(t.id, s.id);
    const cx = this.cx;
    // What a stopped runner left: this agent's result, or its turn still in progress in a live session.
    const left = t.turns?.[s.id];
    if (left?.result && left.round === round) return left.result;
    const resume = left && left.round === round && left.session === name && turnPending(cx, name, left.sentAt) ? left : null;
    const record = (sentAt: number) => {
      (t.turns ??= {})[s.id] = { session: name, round, sentAt };
      writeTask(t);
    };
    const onDenial = (screen: string, n: number) => {
      const what = deniedAction(screen);
      this.log(t, `denied ${what.slice(0, 80)} (${n}/${p.maxDenials}); the agent was told why`, s.id);
    };
    const question = stageQuestions(p, top)[0];
    const onLog = (text: string) => this.log(t, text, s.id);
    const callbacks = {
      outcome: s.outcome, onLog, onWarn: onLog,
      ...(question ? {
        question: { key: s.outcome, outcome: question },
        onQuestionMenu: () => this.log(t, `closed a question menu; asked the agent to put its questions in the reply ("${question}")`, s.id),
      } : {}),
      onBackground: (what: string) => this.log(t, `the turn ended with ${what} still running; waiting for the agent to pick up again`, s.id),
    };
    const start = Date.now();
    let answer: string | null;
    let denials: number;
    if (resume) {
      // No new prompt and no new round: wait for the session to end the turn it is on, then read its reply.
      this.log(t, `session ${name} still on round ${round}; waiting for its reply`, s.id);
      const remaining = s.timeout * 60_000 - (Date.now() - resume.sentAt * 1000);
      ({ answer, denials } = await awaitTurn(cx, name, resume.sentAt, {
        timeoutMs: Math.max(60_000, remaining), maxDenials: p.maxDenials, signal: this.opts.signal, ...callbacks, onDenial,
      }));
    } else {
      await this.waitForUsage(t, p);
      t.sessions[s.id] = name;
      if (!readGroups()[SESSION_GROUP]) setGroup(SESSION_GROUP, {});
      const prompt = stagePrompt(s.prompt, await this.vars(t, round)) + "\n" + replyFooter(s, t.id);
      const asked = isQuestion(p, top, t.results[s.id]?.outcome);
      const reuse = (s.keepSession || asked) && round > 1;
      if (!cx.get(name)?.live || !reuse) {
        await cx.create(name, { dir: t.worktree!, claudeArgs: agentArgs(p, s), account: taskAccount(t, p.account) ?? "", notify: false, group: SESSION_GROUP }).catch(async (e) => {
          // A session left over from an earlier attempt: replace it.
          if (!(e instanceof Error) || !/exists|saved/.test(e.message)) throw e;
          await cx.kill(name).catch(() => {});
          try { cx.forget(name); } catch { /* gone */ }
          await cx.create(name, { dir: t.worktree!, claudeArgs: agentArgs(p, s), account: taskAccount(t, p.account) ?? "", notify: false, group: SESSION_GROUP });
        });
      }
      await waitReady(cx, name);
      this.log(t, `session ${name}`, s.id);
      ({ answer, denials } = await turn(cx, name, prompt, {
        timeoutMs: s.timeout * 60_000, maxDenials: p.maxDenials, signal: this.opts.signal, ...callbacks, onDenial, beforeSend: record,
      }));
    }
    let json = answer ? extractJson(answer, s.outcome) : null;
    if (!json) {
      // Once: the agent may only have forgotten the format. A second miss stops the task for you.
      this.log(t, answer ? `the reply has no JSON with "${s.outcome}"; asking the session for it again` : "the session ended its turn without a reply; asking it for the JSON", s.id);
      const again = await turn(cx, name, `[clamux pipeline] Your reply did not end with the \`\`\`json block. Reply with only that block now, with the key "${s.outcome}" and a "summary".`, {
        timeoutMs: 5 * 60_000, maxDenials: 0, signal: this.opts.signal, beforeSend: record, ...callbacks,
      });
      answer = again.answer;
      json = answer ? extractJson(answer, s.outcome) : null;
      denials += again.denials;
    }
    t.denials[s.id] = (t.denials[s.id] ?? 0) + denials;
    const path = cx.get(name)?.transcriptPath;
    if (path) {
      t.costs[name] = transcriptCost(path);
      t.cost = Object.values(t.costs).reduce((a, b) => a + b, 0);
    }
    const outcome = json && json[s.outcome] !== undefined ? String(json[s.outcome]) : undefined;
    // A session that asked stays for the answer.
    if (!s.keepSession && !isQuestion(p, top, outcome)) { await cx.kill(name).catch(() => {}); try { cx.forget(name); } catch { /* gone */ } }
    if (!json || outcome === undefined) {
      throw new StageError("reply", `the agent's reply had no JSON with "${s.outcome}", also after being asked again` +
        (answer ? `; it ended with:\n${lastLines(answer, 6)}` : " (no reply)"));
    }
    const summary = typeof json.summary === "string" ? json.summary : undefined;
    this.log(t, `→ ${outcome}${summary ? `: ${summary.split("\n")[0]!.slice(0, 100)}` : ""}`, s.id);
    const result: StageResult = { outcome, at: Date.now(), ms: Date.now() - start, round, summary, json, session: name };
    // Kept until the whole stage is done, so a restart in the middle of a parallel stage does not run this agent again.
    (t.turns ??= {})[s.id] = { session: name, round, sentAt: t.turns?.[s.id]?.sentAt ?? 0, result };
    writeTask(t);
    return result;
  }

  /** After a stage: the next stage on success, a goto on a matching outcome, or stop and wait for you. */
  private route(t: Task, p: Pipeline, stage: Stage, r: StageResult): void {
    if (isSuccess(r.outcome)) {
      t.stage++;
      return;
    }
    if (isQuestion(p, stage, r.outcome)) {
      t.status = "asking";
      t.message = r.summary?.trim() || `(the agent answered "${r.outcome}" without saying what it asks; attach to its session to see)`;
      this.log(t, `asks you: ${t.message.split("\n")[0]!.slice(0, 100)} · clamux pipeline answer ${t.id} -m "..."`, stage.id);
      return;
    }
    const g = stage.goto.find((x) => x.on.toLowerCase() === r.outcome.toLowerCase());
    if (!g) return needsYou(t, `${stage.id} ended with "${r.outcome}"${r.summary ? `: ${r.summary}` : ""}`, stage.id);
    const key = `${stage.id}->${g.to}`;
    const used = t.gotos[key] ?? 0;
    if (used >= g.max) {
      return needsYou(t, `${stage.id} ended with "${r.outcome}" again; going back to ${g.to} has reached its limit (${g.max})`, stage.id);
    }
    t.gotos[key] = used + 1;
    // An agent stage has consumed its feedback by now; a run stage has not (a retry note given at it, say).
    t.feedback = joinFeedback(t.feedback, feedbackFrom(stage, r));
    t.stage = p.stages.findIndex((s) => s.id === g.to);
    this.log(t, `${r.outcome} → back to ${g.to} (${used + 1}/${g.max})`, stage.id);
  }

  /** Past the last stage: worktree tasks wait for your approval to merge; others are done. */
  private finish(t: Task, p: Pipeline): void {
    if (p.workspace === "worktree") {
      t.status = "awaiting";
      t.message = "every stage passed; approve to merge";
      this.log(t, "every stage passed; waiting for you to approve the merge");
    } else {
      t.status = "done";
      this.log(t, "done");
    }
    writeTask(t);
  }
}

// --- Actions: what you do to a task (the CLI and the dashboard both use these) ---

async function stopSessions(t: Task): Promise<void> {
  const cx = new Clamux();
  for (const name of new Set(Object.values(t.sessions))) {
    if (cx.get(name)?.live) await cx.kill(name).catch(() => {});
    try { cx.forget(name); } catch { /* not saved */ }
  }
}

export type ActionResult = { ok: true; message: string } | { ok: false; message: string };
const ok = (message: string): ActionResult => ({ ok: true, message });
const no = (message: string): ActionResult => ({ ok: false, message });

function load(id: string): { t: Task; p: Pipeline } | ActionResult {
  const t = readTask(id);
  if (!t) return no(`no task '${id}'`);
  const p = findPipeline(t.project, t.pipeline);
  if (!p || isBroken(p)) return no(`the task's pipeline "${t.pipeline}" is ${p ? "broken: " + p.errors[0] : "gone"}`);
  return { t, p };
}

/**
 * Approves a task waiting for you: at a human stage that isn't the last, it moves on; at the end of a worktree
 * pipeline, the task's branch is merged into its base (fast-forward, rebasing first if the base moved) and the
 * worktree and sessions go away. Nothing is pushed.
 */
export async function approveTask(id: string): Promise<ActionResult> {
  const l = load(id);
  if ("ok" in l) return l;
  const { t, p } = l;
  if (t.status !== "awaiting") return no(`'${id}' is ${t.status}, not waiting for your approval`);
  const stage = p.stages[t.stage];
  if (stage) {
    t.results[stage.id] = { outcome: "approve", at: Date.now(), ms: 0, round: t.visits[stage.id] ?? 1 };
    logEvent(t, "approved", stage.id);
    t.stage++;
  }
  if (t.stage < p.stages.length) {
    t.status = "queued";
    t.message = undefined;
    writeTask(t);
    return ok(`✓ ${id} approved; it goes on to ${p.stages[t.stage]!.id}`);
  }
  if (p.workspace === "dir") {
    t.status = "done";
    writeTask(t);
    await stopSessions(t);
    return ok(`✓ ${id} done`);
  }
  try {
    await commitAll(t.worktree!, `${t.id}: last changes`);
    const head = await mergeInto(t.project, t.worktree!, t.branch!, t.base!);
    t.head = head;
    t.status = "merged";
    t.message = undefined;
    logEvent(t, `merged ${t.branch} into ${t.base} (${head.slice(0, 7)})`);
    writeTask(t);
    await stopSessions(t);
    await removeWorktree(t.project, t.worktree!, t.branch, true);
    return ok(`✓ merged ${t.branch} into ${t.base} (${head.slice(0, 7)}) · nothing pushed · worktree and sessions removed`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    t.message = `merge failed: ${msg}`;
    logEvent(t, t.message);
    writeTask(t);
    return no(t.message);
  }
}

/**
 * Rejects a task waiting for you (or stopped): with `discard` it ends there (branch and worktree deleted);
 * otherwise it goes back to the stage the human stage's reject goto names (or the first agent stage), with your
 * note as the feedback, after any feedback no agent has consumed yet.
 */
export async function rejectTask(id: string, note: string, discard = false): Promise<ActionResult> {
  const l = load(id);
  if ("ok" in l) return l;
  const { t, p } = l;
  if (t.status !== "awaiting" && t.status !== "needs-you" && t.status !== "asking") return no(`'${id}' is ${t.status}; only a task waiting for you can be rejected`);
  if (discard) {
    t.status = "rejected";
    logEvent(t, `rejected and discarded${note ? `: ${note}` : ""}`);
    writeTask(t);
    await stopSessions(t);
    if (p.workspace === "worktree" && t.worktree) await removeWorktree(t.project, t.worktree, t.branch, true);
    return ok(`✗ ${id} rejected · branch and worktree deleted`);
  }
  const stage = p.stages[t.stage];
  const g = stage?.goto.find((x) => x.on.toLowerCase() === "reject");
  const to = g?.to ?? p.stages.find((s) => s.type === "agent" || s.type === "parallel")?.id;
  if (!to) return no(`${t.pipeline} has no stage to send the task back to; reject with --discard`);
  if (stage && g) t.gotos[`${stage.id}->${g.to}`] = (t.gotos[`${stage.id}->${g.to}`] ?? 0) + 1;
  t.feedback = joinFeedback(t.feedback, note ? `Your reviewer (a person) rejected it:\n${note}` : "Rejected by a person, without a note: look again at the goal and the criteria.");
  t.stage = p.stages.findIndex((s) => s.id === to);
  t.status = "queued";
  t.message = undefined;
  logEvent(t, `rejected → back to ${to}${note ? `: ${note.split("\n")[0]}` : ""}`, stage?.id);
  writeTask(t);
  return ok(`↻ ${id} requeued at ${to}; your note goes to its agent`);
}

/** The feedback an answer becomes: the questions (in case the session is gone) and your answer. */
export const answerFeedback = (questions: string, answer: string) =>
  `You asked:\n${questions}\n\nThe user (a person) answered:\n${answer}`;

/**
 * Answers a task whose agent asked you something: it is queued again at the same stage (no goto is counted), with
 * the questions and your answer as its feedback; the stage's session, kept when it asked, gets them if it still runs.
 */
export function answerTask(id: string, text: string): ActionResult {
  const l = load(id);
  if ("ok" in l) return l;
  const { t, p } = l;
  if (t.status !== "asking") return no(`'${id}' is ${t.status}; only a task whose agent asked you something can be answered`);
  const answer = text.replace(/\r\n?/g, "\n").trim();
  if (!answer) return no("the answer is empty");
  const stage = p.stages[t.stage];
  t.feedback = answerFeedback(t.message ?? "", answer);
  t.status = "queued";
  t.message = undefined;
  logEvent(t, `answered: ${answer.replace(/\s*\n\s*/g, " · ")}`, stage?.id);
  writeTask(t);
  return ok(`↻ ${id} answered; ${stage?.id ?? "its stage"} goes on with your answer`);
}

/**
 * The feedback a retry note becomes: why the stage stopped (a new session does not know) and the note. `stage` names
 * the stage when it runs no agent, as the note is then read by an agent of a later (or earlier) one.
 */
export const retryFeedback = (message: string, note: string, stage?: string) =>
  `${stage ? `The stage "${stage}"` : "This stage"} stopped before: ${message}\n\n` +
  (stage ? "A person had it run again (not a rejection), with this note:" : "A person asks you to try again (a new attempt at the same stage, not a rejection), with this note:") +
  `\n${note}`;

/**
 * Runs the stage a stopped task stopped at again. A note goes to its agent as feedback, after any feedback it has not
 * consumed yet; at a stage without an agent (checks) it waits for the next agent that runs.
 */
export function retryTask(id: string, note = ""): ActionResult {
  const t = readTask(id);
  if (!t) return no(`no task '${id}'`);
  if (t.status !== "needs-you" && t.status !== "asking") return no(`'${id}' is ${t.status}; only a stopped task (needs-you) can be retried`);
  const text = note.replace(/\r\n?/g, "\n").trim();
  const p = text ? findPipeline(t.project, t.pipeline) : null;
  const stage = p && !isBroken(p) ? p.stages[t.stage] : undefined;
  const noAgent = stage && stage.type !== "agent" && stage.type !== "parallel" ? stage.id : undefined;
  if (text) t.feedback = joinFeedback(t.feedback, retryFeedback(t.message ?? "(no reason recorded)", text, noAgent));
  t.status = "queued";
  t.message = undefined;
  t.denials = {};
  delete t.turns; // a retry runs the stage again from a new prompt
  logEvent(t, text ? `retry: ${text.replace(/\s*\n\s*/g, " · ")}` : "retry", text ? stage?.id : undefined);
  writeTask(t);
  if (!text) return ok(`↻ ${id} queued again`);
  return ok(`↻ ${id} queued again; ${noAgent ? `${noAgent} runs no agent, so your note goes to the next one that runs` : "your note goes to its agent"}`);
}

/** Deletes a task: its sessions, worktree and branch go too (unless it was merged). */
export async function removeTaskAll(id: string): Promise<ActionResult> {
  const t = readTask(id);
  if (!t) return no(`no task '${id}'`);
  removeTask(id); // first, so a runner working on it stops
  await stopSessions(t);
  if (t.worktree && t.worktree !== t.project && !FINISHED.includes(t.status)) await removeWorktree(t.project, t.worktree, t.branch, true);
  return ok(`removed ${id}`);
}

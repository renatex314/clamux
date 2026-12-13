import { spawn } from "node:child_process";
import readline from "node:readline";
import { parseArgs } from "node:util";
import { defaultClaudeDir, readAccounts } from "../accounts.js";
import { childEnv } from "../env.js";
import { selfName } from "../identity.js";
import { selfPath } from "../paths.js";
import { liveSessions } from "../registry.js";
import { readSaved, updateSaved } from "../saved.js";
import { readGroups } from "../groups.js";
import { grewSinceStart, handoffPolicyFor } from "../policy.js";
import { readStatus, snapshot } from "../status.js";
import { fmtTok, painter } from "./format.js";
import { limitStatus, readLive } from "./limits.js";
import { installedPlugins, mcpServers, measureProfile, readMeasure, saveMeasure } from "./profile.js";
import { buildReport, type Report } from "./report.js";
import { handoffThreshold, writeSummary } from "./statusline.js";
import { renderCard, renderStats } from "./text.js";

function die(msg: string): never {
  console.error(`clamux: ${msg}`);
  process.exit(1);
}

/** Keeps the "today" figure of the status line current. */
export function saveSummary(r: Report): void {
  try {
    writeSummary({ t: r.generatedAt, day: r.today.date, todayCost: r.today.cost });
  } catch {
    // read-only home
  }
}

export async function runStats(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      days: { type: "string" },
      account: { type: "string", short: "A" },
      group: { type: "string", short: "g" },
      json: { type: "boolean" },
      refresh: { type: "boolean" },
      "agy-quota": { type: "boolean" },
    },
  });
  const days = values.days ? Number(values.days) : 1;
  if (!Number.isInteger(days) || days < 1 || days > 120) die("--days takes a number from 1 to 120");
  if (values.account && values.account !== "default" && !readAccounts()[values.account]) die(`no account '${values.account}' (clamux account ls)`);
  if (values.group && !readGroups()[values.group]) die(`no group '${values.group}'`);
  const r = buildReport({ period: days, account: values.account ?? null, group: values.group ?? null });
  if (values["agy-quota"]) r.agyQuota = await (await import("./quota.js")).agyQuota(values.account);
  if (!values.account && !values.group) saveSummary(r);
  if (values.refresh) return; // run in the background by the status line
  if (values.json) return void console.log(JSON.stringify(r, null, 2));
  console.log(renderStats(r, Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined));
}

/** `clamux card`: the /clamux:status card for the session it runs in (the plugin command calls it). */
export function runCard(args: string[]): void {
  const { values } = parseArgs({ args, options: { color: { type: "boolean" } } });
  const name = selfName() ?? null;
  const me = name ? readLive(name) : null;
  const account = (name && readSaved(name)?.account) || (me?.agent === "codex" ? "codex.default" : "default");
  const now = Date.now();
  let report: Report | null = null;
  try {
    report = buildReport({ period: 1 });
    saveSummary(report);
  } catch {
    // the card still shows limits and sessions
  }
  const fleet = snapshot(liveSessions()).filter((r) => r.live).map((r) => ({
    name: r.name, state: r.unread ? "unread" : r.state, detail: r.state === "waiting" ? r.detail : r.unread ? "reply not read" : r.detail,
  }));
  console.log(renderCard({
    me, name, limits: limitStatus(account, now), report, fleet, color: values.color === true, now,
    threshold: handoffThreshold(name ? readSaved(name)?.group ?? null : null),
  }));
}

export async function runProfile(args: string[]): Promise<void> {
  const [sub = "ls", ...rest] = args;
  const { values } = parseArgs({ args: rest, options: { account: { type: "string", short: "A" }, dir: { type: "string" } } });
  const acct = values.account && values.account !== "default" ? readAccounts()[values.account] : undefined;
  if (values.account && values.account !== "default" && !acct) die(`no account '${values.account}' (clamux account ls)`);
  if (acct?.agent && acct.agent !== "claude") die("context profiles require a Claude account");
  const configDir = acct?.dir ?? defaultClaudeDir();
  const cwd = values.dir ?? process.cwd();
  const paint = painter(Boolean(process.stdout.isTTY));
  if (sub === "measure") {
    console.log(paint.dim("starting each MCP server to read its tool list..."));
    const m = await measureProfile(configDir, cwd);
    saveMeasure(configDir, cwd, m);
    printMeasure(m, paint);
    return;
  }
  if (sub !== "ls") die(`unknown profile command '${sub}' (ls, measure)`);
  const measured = readMeasure(configDir);
  const servers = mcpServers(configDir, cwd);
  const plugins = installedPlugins(configDir);
  console.log(paint.bold("MCP servers") + paint.dim(`  (${configDir})`));
  for (const s of servers) {
    const m = measured?.items.find((x) => x.kind === "mcp" && x.name === s.name);
    console.log(`  ${s.name.padEnd(28)} ${s.scope.padEnd(8)} ${m ? (m.tokens !== null ? `${fmtTok(m.tokens)} tokens` : m.note) : paint.dim("not measured")}`);
  }
  if (!servers.length) console.log(paint.dim("  none configured"));
  console.log(paint.bold("Plugins"));
  for (const p of plugins) console.log(`  ${p.id.padEnd(40)} ${p.enabled ? "on" : paint.dim("off")}`);
  if (!plugins.length) console.log(paint.dim("  none installed"));
  console.log("");
  console.log(paint.dim("clamux profile measure  - measure them;  clamux group set <group> --mcp a,b --disable-plugin <id>  - set a group's profile"));
}

function printMeasure(m: Awaited<ReturnType<typeof measureProfile>>, paint: ReturnType<typeof painter>): void {
  let total = 0;
  for (const x of m) {
    total += x.tokens ?? 0;
    console.log(`  ${x.kind.padEnd(6)} ${x.name.padEnd(40)} ${x.tokens !== null ? `${fmtTok(x.tokens)} tokens`.padStart(13) : paint.dim("-".padStart(13))}  ${paint.dim(x.note)}`);
  }
  console.log(paint.dim(`  ${fmtTok(total)} tokens in all, re-read by every request of every session that loads them`));
}

async function confirm(q: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = await new Promise<string>((r) => rl.question(q, r));
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

export async function runHandoff(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      model: { type: "string" }, yes: { type: "boolean", short: "y" }, auto: { type: "boolean" },
      detach: { type: "boolean" }, "wait-idle": { type: "boolean" },
    },
  });
  // From inside the session (/clamux:handoff): the name is this session's, a positional is the model.
  const inside = values.detach === true;
  const name = inside ? selfName() : positionals[0] ?? selfName();
  if (!name) die(inside ? "/clamux:handoff works in sessions started by clamux" : "usage: clamux handoff <name> [--model <model>] [--yes]");
  if (inside) {
    // This runs inside the session's own turn: hand off from a separate process once the turn has ended.
    const model = values.model ?? positionals[0];
    const child = spawn(process.execPath, [selfPath(), "handoff", name, "--yes", "--wait-idle", ...(model ? ["--model", model] : [])], {
      detached: true, stdio: "ignore", windowsHide: true, env: childEnv(),
    });
    child.unref();
    return void console.log(`clamux: the handoff of '${name}' starts when this reply ends${model ? `, then it continues on ${model}` : ""}.`);
  }
  if (values["wait-idle"]) {
    const deadline = Date.now() + 5 * 60_000;
    // Wait for the turn that ran /clamux:handoff to end (it may not have started being "working" yet).
    await new Promise((r) => setTimeout(r, 1500));
    while (Date.now() < deadline && readStatus(name)?.state !== "idle") await new Promise((r) => setTimeout(r, 500));
  }
  const { endHandoff, estimateHandoff, finishHandoff, handoffRunning, prepareHandoff } = await import("../handoff.js");
  const saved = readSaved(name);
  const policy = handoffPolicyFor(saved?.group);
  if (values.auto) {
    // Started by the session host: only when the policy asks for it, no handoff is under way, and the conversation
    // is still large and grew since it started.
    const live = readLive(name);
    if (policy.mode === "off" || (policy.mode !== "auto" && !policy.idle)) return;
    if (handoffRunning(name) || !live || live.ctx < policy.at / 2) return;
    if (!grewSinceStart(live.ctx, policy.at, readStatus(name)?.transcript_path ?? live.transcriptPath, live.initialCtx)) return;
  }
  const live = readLive(name);
  if (live && !values.auto) {
    const e = estimateHandoff(live.ctx, 1500);
    console.log(`'${name}': ${fmtTok(live.ctx)} tokens in context. Over the next 30 requests: ~${fmtTok(e.keep)} re-read as is, ~${fmtTok(e.after + e.cost)} after a handoff (−${Math.round(e.saving * 100)}%).`);
  }
  console.log(`asking '${name}' to write its handoff document...`);
  const prep = await prepareHandoff(name);
  if (!prep.ok) die(prep.error);
  if (!values.yes && !values.auto) {
    console.log("\n" + prep.doc.trim() + "\n");
    if (!(await confirm(`clear the conversation and continue from this document (${prep.file})? [y/N] `))) {
      endHandoff(name);
      return void console.log(`not done; the document stays at ${prep.file}`);
    }
  }
  const model = values.model ?? policy.model;
  const fin = await finishHandoff(name, { model });
  if (!fin.ok) die(fin.error);
  console.log(`handoff done: '${name}' is on generation ${fin.gen}${model ? `, now on ${model}` : ""}. It is now saying where it picks up. The previous conversation is kept (${prep.file}).`);
}

export function runDiagram(args: string[]): void {
  const [sub, value, who] = args;
  if (sub !== "auto" || (value !== "on" && value !== "off")) die("usage: clamux diagram auto on|off [<name>]");
  const name = who ?? selfName();
  if (!name) die("which session? clamux diagram auto on|off <name>");
  if (!readSaved(name)) die(`no saved session '${name}'`);
  updateSaved(name, { diagramAuto: value === "on" });
  console.log(value === "on"
    ? `'${name}' now draws a diagram of what changed at the end of every turn that edits files (costs a little more per turn)`
    : `'${name}' no longer draws diagrams on its own (/clamux:diagram still does)`);
}


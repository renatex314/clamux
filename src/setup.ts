import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { childEnv } from "./env.js";
import { createRequire } from "node:module";
import { HOME_DIR, selfPath } from "./paths.js";
import { MARKETPLACE, PLUGIN, writePlugin } from "./plugin.js";
import { readAccounts } from "./accounts.js";
import { updateCodexHooks } from "./codex.js";
import { hookCommand, agyHooksFile, removeAgyHooks, writeAgyHooks } from "./sessions.js";
import { SKILL_MD } from "./skill.js";

const SERVER = "clamux";
const win = process.platform === "win32";

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
const skillFile = () => path.join(claudeDir(), "skills", SERVER, "SKILL.md");
/** Where setup writes the plugin marketplace it installs. */
const pluginDir = () => path.join(HOME_DIR, "plugin");
const codexSkillFile = () => path.join(os.homedir(), ".agents", "skills", SERVER, "SKILL.md");
const agySkillFile = () => path.join(os.homedir(), ".gemini", "config", "skills", SERVER, "SKILL.md");

function runCli(bin: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(bin, args, { encoding: "utf8", env: childEnv(), shell: win, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error) return { ok: false, out: (r.error as NodeJS.ErrnoException).code === "ENOENT" ? `the \`${bin}\` command was not found on PATH` : r.error.message };
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

function claude(args: string[]): { ok: boolean; out: string } {
  return runCli("claude", args);
}

function onPath(cmd: string): boolean {
  const exts = win ? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")] : [""];
  const dirs = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean);
  return dirs.some((d) => exts.some((e) => {
    try {
      return fs.statSync(path.join(d, cmd + e)).isFile();
    } catch {
      return false;
    }
  }));
}

/** `clamux` if it resolves on PATH (a global install), otherwise this exact install by absolute path. */
function serverCommand(): string[] {
  return onPath(SERVER) ? [SERVER, "mcp"] : [process.execPath, selfPath(), "mcp"];
}

/** Registers the MCP server for every project and installs the skill that explains how to use it. */
export function setup(): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;

  const cmd = serverCommand();
  if (onPath("claude") || !onPath("codex")) ok = setupClaude(cmd, lines);
  if (onPath("codex")) {
    const added = runCli("codex", ["mcp", "add", SERVER, "--", ...cmd]);
    if (added.ok) lines.push(`registered the MCP server in Codex: ${cmd.join(" ")}`);
    else {
      ok = false;
      lines.push(`could not register the MCP server in Codex: ${added.out}`);
    }
    try {
      updateCodexHooks(hookCommand("codex"));
      fs.mkdirSync(path.dirname(codexSkillFile()), { recursive: true });
      fs.writeFileSync(codexSkillFile(), SKILL_MD);
      lines.push("installed the Codex skill and status hooks. Review and trust the clamux commands in /hooks, then restart Codex.");
    } catch (e) {
      ok = false;
      lines.push(`could not install Codex integration: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (onPath("agy")) {
    runCli("agy", ["mcp", "remove", SERVER]);
    const agyAdded = runCli("agy", ["mcp", "add", SERVER, "--", ...cmd]);
    if (agyAdded.ok) lines.push(`registered the MCP server in agy: ${cmd.join(" ")}`);
    else lines.push(`could not register the MCP server in agy: ${agyAdded.out}`);
    fs.mkdirSync(path.dirname(agySkillFile()), { recursive: true });
    fs.writeFileSync(agySkillFile(), SKILL_MD);
    lines.push(`installed the agy usage skill: ${agySkillFile()}`);
    try {
      writeAgyHooks();
      lines.push(`installed the agy status hooks: ${agyHooksFile()}`);
    } catch (e) {
      ok = false;
      lines.push(`could not install the agy status hooks: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (ok) lines.push("restart your agent CLI (or run /mcp) to pick it up.");
  return { ok, lines };
}

function setupClaude(cmd: string[], lines: string[]): boolean {
  let ok = true;
  claude(["mcp", "remove", SERVER, "--scope", "user"]); // replace any earlier registration; "not found" is fine
  const added = claude(["mcp", "add", "--scope", "user", SERVER, "--", ...cmd]);
  if (added.ok) {
    lines.push(`registered the MCP server for all projects: ${cmd.join(" ")}`);
  } else {
    ok = false;
    lines.push(`could not register the MCP server: ${added.out}`);
    lines.push(`  register it yourself: claude mcp add --scope user ${SERVER} -- ${cmd.join(" ")}`);
  }

  fs.mkdirSync(path.dirname(skillFile()), { recursive: true });
  fs.writeFileSync(skillFile(), SKILL_MD);
  lines.push(`installed the usage skill: ${skillFile()}`);

  // The Claude Code plugin (/clamux:status, /clamux:stats, /clamux:diagram, /clamux:handoff), as a local marketplace
  // whose commands run this install. Re-added each time so an upgrade replaces the old copy.
  const pluginCmd = onPath(SERVER) ? [SERVER] : [process.execPath, selfPath()];
  const version = (createRequire(import.meta.url)("../package.json") as { version: string }).version;
  writePlugin(pluginDir(), pluginCmd, version);
  claude(["plugin", "uninstall", `${PLUGIN}@${MARKETPLACE}`, "--scope", "user"]);
  claude(["plugin", "marketplace", "remove", MARKETPLACE]);
  const market = claude(["plugin", "marketplace", "add", pluginDir()]);
  const inst = market.ok ? claude(["plugin", "install", `${PLUGIN}@${MARKETPLACE}`, "--scope", "user"]) : market;
  if (inst.ok) {
    lines.push(`installed the Claude Code plugin (/clamux:status, /clamux:stats, /clamux:diagram, /clamux:handoff)`);
  } else {
    ok = false;
    lines.push(`could not install the Claude Code plugin: ${inst.out}`);
    lines.push(`  install it yourself: claude plugin marketplace add ${pluginDir()} && claude plugin install ${PLUGIN}@${MARKETPLACE}`);
  }

  return ok;
}

/** Undoes `setup`. */
export function unsetup(): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  const removed = claude(["mcp", "remove", SERVER, "--scope", "user"]);
  lines.push(removed.ok ? "removed the MCP server registration" : `MCP server: ${removed.out || "nothing to remove"}`);
  const uninst = claude(["plugin", "uninstall", `${PLUGIN}@${MARKETPLACE}`, "--scope", "user"]);
  claude(["plugin", "marketplace", "remove", MARKETPLACE]);
  lines.push(uninst.ok ? "removed the Claude Code plugin" : "plugin: nothing to remove");
  fs.rmSync(pluginDir(), { recursive: true, force: true });
  const dir = path.dirname(skillFile());
  const had = fs.existsSync(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  lines.push(had ? `removed the skill: ${dir}` : "skill: nothing to remove");

  if (onPath("agy")) {
    const agyRemoved = runCli("agy", ["mcp", "remove", SERVER]);
    if (agyRemoved.ok) lines.push("removed the agy MCP server registration");
  }
  const agyDir = path.dirname(agySkillFile());
  if (fs.existsSync(agyDir)) {
    fs.rmSync(agyDir, { recursive: true, force: true });
    lines.push(`removed the agy skill: ${agyDir}`);
  }
  if (removeAgyHooks()) lines.push(`removed the agy status hooks from ${agyHooksFile()}`);
  let ok = true;
  if (onPath("codex")) {
    const result = runCli("codex", ["mcp", "remove", SERVER]);
    ok = result.ok;
    lines.push(result.ok ? "removed the Codex MCP server registration" : `Codex MCP server: ${result.out}`);
  }
  try {
    for (const a of Object.values(readAccounts())) {
      if (a.agent === "codex") updateCodexHooks(hookCommand("codex"), true, a.dir);
    }
    if (updateCodexHooks(hookCommand("codex"), true)) lines.push("removed the Codex status hooks");
    if (fs.existsSync(codexSkillFile()) && fs.readFileSync(codexSkillFile(), "utf8") === SKILL_MD) {
      fs.unlinkSync(codexSkillFile());
      lines.push("removed the Codex skill");
    }
  } catch (e) {
    ok = false;
    lines.push(`could not remove Codex integration: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { ok, lines };
}

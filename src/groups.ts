import fs from "node:fs";
import path from "node:path";
import { HOME_DIR } from "./paths.js";
import type { Agent } from "./saved.js";

/** Defaults for the sessions created in a group; anything left out falls back to the usual default. */
export interface Group {
  /** Directory new sessions start in. */
  dir?: string;
  /** Desktop notification when a session finishes or needs input. */
  notify?: boolean;
  agent?: Agent;
  /** Extra arguments for the agent CLI. */
  args?: string[];
  /** Claude Code account new sessions run under. */
  account?: string;
  /** Reasoning effort for Claude Code sessions (`--effort`), applied at every start and resume. */
  effort?: Effort;
  /** When to hand a long conversation over to a fresh one (see handoff.ts). */
  handoff?: HandoffPolicy;
  /** What the group's Claude Code sessions load into their context (see profile.ts). */
  profile?: ContextProfile;
}

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export interface HandoffPolicy {
  /** Context size (tokens) from which a handoff is suggested or done. Default 120,000. */
  at?: number;
  /** "suggest" (default): shown in the status line and dashboard; "auto": done when a turn ends above `at`. */
  mode?: "suggest" | "auto" | "off";
  /** Also hand off a session left idle past the prompt cache lifetime (5 min) with a large context. */
  idle?: boolean;
  /** Model to continue with after the handoff (e.g. a cheaper one); unset keeps the current one. */
  model?: string;
}

export interface ContextProfile {
  /** MCP servers the sessions load; every other one is left out. Unset loads them all. */
  mcp?: string[];
  /** Plugins turned off for these sessions ("name@marketplace"). */
  disablePlugins?: string[];
}

const GROUPS = path.join(HOME_DIR, "groups.json");

export function readGroups(): Record<string, Group> {
  try {
    const v = JSON.parse(fs.readFileSync(GROUPS, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Group>) : {};
  } catch {
    return {};
  }
}

export function writeGroups(groups: Record<string, Group>): void {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  const tmp = `${GROUPS}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(groups, null, 2));
  fs.renameSync(tmp, GROUPS);
}

const UI = path.join(HOME_DIR, "ui.json");

/** Groups folded in the dashboard. Only groups that still exist are returned. */
export function readFolded(): Set<string> {
  const groups = readGroups();
  try {
    const v = (JSON.parse(fs.readFileSync(UI, "utf8")) as { folded?: unknown }).folded;
    return new Set(Array.isArray(v) ? v.filter((g): g is string => typeof g === "string" && g in groups) : []);
  } catch {
    return new Set();
  }
}

/** Remembers which groups are folded in the dashboard (groups that no longer exist are dropped). */
export function writeFolded(folded: Iterable<string>): void {
  const groups = readGroups();
  let ui: Record<string, unknown> = {};
  try {
    ui = JSON.parse(fs.readFileSync(UI, "utf8")) as Record<string, unknown>;
  } catch {
    // first write
  }
  ui.folded = [...new Set(folded)].filter((g) => g in groups).sort();
  fs.mkdirSync(HOME_DIR, { recursive: true });
  const tmp = `${UI}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ui, null, 2));
  fs.renameSync(tmp, UI);
}

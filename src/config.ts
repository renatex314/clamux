import fs from "node:fs";
import path from "node:path";
import type { HandoffPolicy } from "./groups.js";
import { HOME_DIR } from "./paths.js";

/** Settings that apply to every session. */
export interface Config {
  /** Start every Claude Code session with --dangerously-skip-permissions (agy sessions always skip them). */
  skipPermissions?: boolean;
  /** Hooks that keep sessions from spending their limit on avoidable context (see hook.ts). */
  economy?: Economy;
  /** Handoff policy for sessions whose group does not set one. */
  handoff?: HandoffPolicy;
}

export interface Economy {
  /** Tell the model when it reads a file it already read, unchanged, in the same conversation. Default on. */
  rereadWarn?: boolean;
  /** Cut long Bash output to its head and tail, keeping the whole output in a file. Default off. */
  trimBash?: boolean;
  /** Output length (characters) above which Bash output is cut. Default 20,000 (about 5,000 tokens). */
  trimAt?: number;
}

const CONFIG = path.join(HOME_DIR, "config.json");

export function readConfig(): Config {
  try {
    const v = JSON.parse(fs.readFileSync(CONFIG, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Config) : {};
  } catch {
    return {};
  }
}

export function writeConfig(fields: Partial<Config>): Config {
  const next = { ...readConfig(), ...fields };
  fs.mkdirSync(HOME_DIR, { recursive: true });
  const tmp = `${CONFIG}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, CONFIG);
  return next;
}

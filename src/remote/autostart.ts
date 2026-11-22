/**
 * `clamux remote enable --autostart` / `disable` (ADR 0002 §5): start the link at login, opt-in. A launchd agent
 * (macOS), a systemd --user unit (Linux) or a Task Scheduler task (Windows), named per CLAMUX_HOME so two clamux
 * homes do not collide. The file goes under the user's home; the activation command (`launchctl`, `systemctl`,
 * `schtasks`) is a parameter, so tests write the files into a temporary HOME and record the commands instead of
 * running them: nothing is ever installed on the real system by the test suite.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOME_DIR, LINK_DIR, selfPath } from "../paths.js";
import { RemoteError } from "./errors.js";
import { ensurePrivateDir } from "./secure-fs.js";
import { system32 } from "./windows.js";

export type CommandRunner = (file: string, args: string[]) => { status: number | null };

export const defaultCommandRunner: CommandRunner = (file, args) =>
  spawnSync(file, args, { stdio: "ignore", windowsHide: true });

export interface AutostartEnv {
  platform: NodeJS.Platform;
  /** The user's home (where LaunchAgents / ~/.config live). */
  home: string;
  /** The clamux data directory this link serves ($CLAMUX_HOME or ~/.clamux). */
  clamuxHome: string;
  /** What runs: node and the CLI entry of this installation. */
  node: string;
  cli: string;
  /** XDG_CONFIG_HOME, if set (Linux). */
  xdgConfigHome?: string;
  uid?: number;
  run: CommandRunner;
}

export function currentEnv(run: CommandRunner = defaultCommandRunner): AutostartEnv {
  return {
    platform: process.platform, home: os.homedir(), clamuxHome: HOME_DIR, node: process.execPath, cli: selfPath(),
    ...(process.env.XDG_CONFIG_HOME ? { xdgConfigHome: process.env.XDG_CONFIG_HOME } : {}),
    ...(typeof process.getuid === "function" ? { uid: process.getuid() } : {}),
    run,
  };
}

const idOf = (clamuxHome: string) => crypto.createHash("sha1").update(path.resolve(clamuxHome)).digest("hex").slice(0, 8);
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * systemd unit-file quoting: double quotes, with \\, " escaped, the specifier % as %% and the variable expansion $
 * as $$. Control characters (a newline would start a new directive) are refused.
 */
function systemdArg(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(s)) throw new RemoteError("INVALID", "cannot set up autostart for a path with control characters");
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

/** A path that can go into a cmd.exe script and a schtasks /TR line without being re-parsed. */
function cmdSafe(s: string): string {
  if (/["%!^&|<>\r\n]/.test(s)) throw new RemoteError("INVALID", `cannot set up autostart for a path with special characters: ${s}`);
  return s;
}

/** Set by the generated service files; the link reads it before it scrubs its environment (see link.ts). */
export const LINK_SERVICE_ENV = "CLAMUX_LINK_SERVICE";
/** `link run` exit code for "needs a login" (not logged in, session ended, access cut) when not run by the service. */
export const LINK_EXIT_NEEDS_LOGIN = 3;

export interface AutostartPlan {
  /** Files to write: absolute path -> contents. */
  files: Record<string, string>;
  /** Commands to run after writing, in order. */
  activate: [string, string[]][];
  /** Commands to run before removing the files, in order (errors ignored). */
  deactivate: [string, string[]][];
  name: string;
}

export function plan(env: AutostartEnv): AutostartPlan {
  const id = idOf(env.clamuxHome);
  const logFile = path.join(LINK_DIR, "link.log"); // inside the 0700 link directory
  const P = env.platform === "win32" ? path.win32 : path.posix; // the target's path rules, not the host's
  const needsHome = P.resolve(env.clamuxHome) !== P.resolve(env.home, ".clamux");
  if (env.platform === "darwin") {
    const label = `dev.clamux.link.${id}`;
    const file = path.join(env.home, "Library", "LaunchAgents", `${label}.plist`);
    const args = [env.node, env.cli, "remote", "link", "run"].map((a) => `    <string>${xml(a)}</string>`).join("\n");
    // CLAMUX_LINK_SERVICE=1: the link knows it runs as the service, so it may exit 0 for "needs a login" (no restart).
    const envBlock = `  <key>EnvironmentVariables</key>\n  <dict>\n${needsHome
      ? `    <key>CLAMUX_HOME</key>\n    <string>${xml(env.clamuxHome)}</string>\n` : ""}    <key>${LINK_SERVICE_ENV}</key>\n    <string>1</string>\n  </dict>\n`;
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
${envBlock}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${xml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logFile)}</string>
</dict>
</plist>
`;
    const domain = `gui/${env.uid ?? 0}`;
    return {
      name: label, files: { [file]: plist },
      activate: [["/bin/launchctl", ["bootstrap", domain, file]]],
      deactivate: [["/bin/launchctl", ["bootout", `${domain}/${label}`]]],
    };
  }
  if (env.platform === "win32") {
    const name = `clamux-link-${id}`;
    const script = path.win32.join(env.clamuxHome, "link", "autostart.cmd");
    const lines = ["@echo off", ...(needsHome ? [`set "CLAMUX_HOME=${cmdSafe(env.clamuxHome)}"`] : []), `set "${LINK_SERVICE_ENV}=1"`,
      `"${cmdSafe(env.node)}" "${cmdSafe(env.cli)}" remote link run`, ""];
    const schtasks = system32("schtasks.exe");
    return {
      name, files: { [script]: lines.join("\r\n") },
      activate: [[schtasks, ["/Create", "/TN", name, "/SC", "ONLOGON", "/RL", "LIMITED", "/F", "/TR", `"${cmdSafe(script)}"`]]],
      deactivate: [[schtasks, ["/Delete", "/TN", name, "/F"]]],
    };
  }
  // Linux and the other unixes with systemd.
  const unit = `clamux-link-${id}.service`;
  const file = path.join(env.xdgConfigHome || path.join(env.home, ".config"), "systemd", "user", unit);
  const service = `[Unit]
Description=clamux remote link (${env.clamuxHome.replace(/[\r\n]/g, "")})
After=network-online.target

[Service]
ExecStart=${[env.node, env.cli, "remote", "link", "run"].map(systemdArg).join(" ")}
${needsHome ? `Environment=${systemdArg(`CLAMUX_HOME=${env.clamuxHome}`)}\n` : ""}Environment=${LINK_SERVICE_ENV}=1
Restart=on-failure
RestartPreventExitStatus=${LINK_EXIT_NEEDS_LOGIN}
RestartSec=30

[Install]
WantedBy=default.target
`;
  return {
    name: unit, files: { [file]: service },
    activate: [["systemctl", ["--user", "daemon-reload"]], ["systemctl", ["--user", "enable", "--now", unit]]],
    deactivate: [["systemctl", ["--user", "disable", "--now", unit]]],
  };
}

/** Writes the files (0644: they hold paths, no secret) and activates; undoes the files if activation fails. */
export function install(env: AutostartEnv): AutostartPlan {
  const p = plan(env);
  for (const [file, contents] of Object.entries(p.files)) {
    // Windows: the script lives in link/, which must get its restricted ACL like every other use of it.
    if (env.platform === "win32") ensurePrivateDir(path.dirname(file));
    else fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, { mode: 0o644 });
  }
  for (const [cmd, args] of p.activate) {
    if (env.run(cmd, args).status !== 0) {
      for (const file of Object.keys(p.files)) fs.rmSync(file, { force: true });
      throw new RemoteError("INVALID", `could not register the autostart (${path.basename(cmd)} failed)`);
    }
  }
  return p;
}

/** Deactivates (ignoring "not loaded") and removes the files; false (and nothing run) if it was not installed. */
export function uninstall(env: AutostartEnv): boolean {
  const p = plan(env);
  const present = Object.keys(p.files).some((f) => fs.existsSync(f));
  if (!present) return false; // nothing of ours installed: do not touch the service manager at all
  for (const [cmd, args] of p.deactivate) env.run(cmd, args);
  for (const file of Object.keys(p.files)) fs.rmSync(file, { force: true });
  if (env.platform === "linux") env.run("systemctl", ["--user", "daemon-reload"]);
  return present;
}

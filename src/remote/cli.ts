/**
 * `clamux remote ...` (ADR 0002 §2). Loaded with `await import()` from src/cli.ts only, so nothing here (nor the
 * Noise module) costs anything to clamux users who never log in.
 */
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { LINK_DIR } from "../paths.js";
import { loadRemoteConfig } from "./config.js";
import { RemoteError } from "./errors.js";
import { b64u, forgetIdentity, loadIdentity, loadOrCreateIdentity, loginNonce } from "./identity.js";
import { idTokenClaims, loopbackLogin } from "./oauth.js";
import { relayLogin, relayLogout } from "./relay.js";
import { clearSession, loadSession, saveSession, withSessionLock } from "./session.js";
import { printable } from "./text.js";

export const REMOTE_HELP = `clamux remote - use this computer's clamux from the clamux-mobile app (opt-in; nothing changes without it).

  clamux remote login [--no-browser]   log in with Google (--no-browser: open the link on another device and paste
                                       back the address it ends on)
  clamux remote logout [--forget-instance [--yes]]
                                       end the remote session; --forget-instance also deletes this instance's key
                                       (paired phones will have to pair again)
  clamux remote link run [--takeover]  connect this computer to the relay for the paired phones (foreground; Ctrl-c
                                       stops it). --takeover: take the instance over from another computer (3/day)
  clamux remote link status|stop       show or stop the running link`;

const print = (line: string) => console.log(line);

async function login(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { "no-browser": { type: "boolean" } } });
  const cfg = loadRemoteConfig();
  for (const w of cfg.warnings) console.error(`clamux: warning: ${w}`);
  // The identity exists before the login (created under the lock, so two first logins agree on one); its public
  // key leaves this machine only in the relay login below.
  const identity = await withSessionLock(LINK_DIR, async () => loadOrCreateIdentity(LINK_DIR).identity);
  const publicKey = b64u(identity.keyPair.publicKey);
  const nonce = loginNonce("instance", identity.clientId, identity.keyPair.publicKey);
  const idToken = await loopbackLogin({ google: cfg.google, nonce, print, noBrowser: Boolean(values["no-browser"]) });
  const claim = idTokenClaims(idToken).email;
  const email = typeof claim === "string" ? printable(claim, 254) : undefined;
  await withSessionLock(LINK_DIR, async () => {
    // The browser step can take minutes: the key may have been forgotten or replaced meanwhile. Register only the
    // key whose private half is still on disk and that the nonce was computed for.
    const now = loadIdentity(LINK_DIR);
    if (!now || now.clientId !== identity.clientId || b64u(now.keyPair.publicKey) !== publicKey) {
      throw new RemoteError("LOGIN_FAILED", "this instance's key changed during the login (was it forgotten?); run `clamux remote login` again");
    }
    const tokens = await relayLogin(cfg.relayUrl, { idToken, clientId: identity.clientId, publicKey });
    saveSession(LINK_DIR, cfg.relayUrl, tokens, email);
  });
  print(`Logged in${email ? ` as ${email}` : ""}. Remote access is set up for this computer.`);
}

async function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^(y|yes|s|sim)$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

async function logout(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { "forget-instance": { type: "boolean" }, yes: { type: "boolean" } } });
  const forget = Boolean(values["forget-instance"]);
  if (forget && !values.yes) {
    if (!process.stdin.isTTY) throw new RemoteError("INVALID", "--forget-instance needs confirmation: run it in a terminal, or add --yes");
    const ok = await confirm("Delete this instance's key? Paired phones will have to pair again. [y/N] ");
    if (!ok) return print("Nothing changed.");
  }
  let warning: string | null = null;
  await withSessionLock(LINK_DIR, async () => {
    const s = loadSession(LINK_DIR);
    if (s) {
      try {
        await relayLogout(s.relayUrl, s.refreshToken);
      } catch (e) {
        // The local tokens go anyway: nobody keeps the refresh token after this.
        if (!(e instanceof RemoteError) || e.code !== "SESSION_ENDED") {
          // A login with the same key revokes the old session; after --forget-instance the next login is a new
          // instance, so the old session just expires (30 days without use).
          warning = forget
            ? "could not reach the relay to end the session there; it is deleted here and expires on the relay after 30 days unused"
            : "could not reach the relay to end the session there; it is deleted here and the next login revokes it";
        }
      }
      clearSession(LINK_DIR);
    }
    if (forget) forgetIdentity(LINK_DIR);
  });
  if (warning) console.error(`clamux: warning: ${warning}`);
  print(forget ? "Logged out, and this instance's key was deleted." : "Logged out. (This instance's key is kept for the next login.)");
}

async function link(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const { linkStatus, runLink, stopLink } = await import("./link.js");
  switch (sub) {
    case "run": {
      const { values } = parseArgs({ args: rest, options: { takeover: { type: "boolean" } } });
      const code = await runLink({ takeover: Boolean(values.takeover), print });
      if (code !== 0) process.exit(code);
      return;
    }
    case "status": {
      const s = await linkStatus();
      if (!s) return print("link: not running");
      return print(`link: running (pid ${s.pid}), ${s.connected ? "connected" : "not connected"}, ` +
        `${s.channels} phone channel(s) open, run ${s.runId}${s.leaseExpiresAt ? `, lease until ${s.leaseExpiresAt}` : ""}`);
    }
    case "stop":
      return print((await stopLink()) ? "link: stopped" : "link: not running");
    default:
      throw new RemoteError("INVALID", "usage: clamux remote link run [--takeover] | status | stop");
  }
}

export async function runRemote(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  try {
    switch (sub) {
      case "login":
        return await login(rest);
      case "logout":
        return await logout(rest);
      case "link":
        return await link(rest);
      case undefined:
      case "help":
      case "-h":
      case "--help": {
        print(REMOTE_HELP);
        const s = (() => {
          try {
            return loadSession(LINK_DIR);
          } catch {
            return null;
          }
        })();
        const id = (() => {
          try {
            return loadIdentity(LINK_DIR);
          } catch {
            return null;
          }
        })();
        print(`\nstatus: ${s ? `logged in${s.email ? ` as ${printable(s.email, 254)}` : ""} (relay ${new URL(s.relayUrl).host})` : "not logged in"}` +
          `${id ? `, instance ${id.clientId}` : ""}`);
        return;
      }
      default:
        throw new RemoteError("INVALID", `unknown remote command '${sub}' (login, logout, link)`);
    }
  } catch (e) {
    if (e instanceof RemoteError) {
      console.error(`clamux: ${e.message}`);
      process.exit(1);
    }
    // Anything else may carry data we did not write (a URL, a body): show only its type.
    console.error(`clamux: remote ${sub ?? ""} failed (${e instanceof Error ? e.name : "error"})`);
    process.exit(1);
  }
}

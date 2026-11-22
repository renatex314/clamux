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
                                       exit codes: 0 stopped, 1 error, 3 needs a login (not logged in, session ended,
                                       access cut); the autostart service exits 0 there so it is not restarted
  clamux remote link status|stop       show or stop the running link
  clamux remote pair                   pair a phone: shows a QR code for the clamux app, then asks you to confirm
  clamux remote pair --show-link       also print the pairing link (for a phone without a camera; it holds a secret)
  clamux remote devices                the paired phones
  clamux remote devices revoke <id> [--everywhere]
                                       unpair a phone from this computer (--everywhere: from the whole account)
  clamux remote instances              your computers and which are online
  clamux remote instances release <id> free another computer's online slot
  clamux remote account delete [--no-browser | --local-only]
                                       delete your remote account for good: the relay's data, every registered
                                       computer and phone, the subscription (canceled, unused part refunded), and
                                       this computer's remote key and login. Asks you to type DELETE and to sign in
                                       with Google again. --local-only: only this computer's side (for an account
                                       that is already gone), no sign-in
  clamux remote enable [--autostart]   start the link in the background (--autostart: also at every login)
  clamux remote disable                stop the link and remove the autostart
  clamux remote subscribe [basic|pro] [--no-browser]
                                       subscribe (Stripe Checkout in the browser); remote access needs it
  clamux remote subscribe --manage [--no-browser]
                                       card, invoices and cancellation (Stripe Customer Portal; its link is a
                                       personal, short-lived login: printed only with --no-browser)
  clamux remote subscribe --plan basic|pro
                                       change the plan of your subscription`;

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

/** `clamux remote enable [--autostart]`: the link in the background now, and at every login with --autostart. */
async function enable(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { autostart: { type: "boolean" } } });
  const { linkStatus } = await import("./link.js");
  if (!loadSession(LINK_DIR)) throw new RemoteError("NOT_LOGGED_IN", "not logged in; run `clamux remote login`");
  if (values.autostart) {
    const a = await import("./autostart.js");
    // A link started by hand would make the service's link exit at once; stop it so the service owns the link.
    const { stopLink } = await import("./link.js");
    await stopLink();
    const p = a.install(a.currentEnv()); // the service manager starts the link right away
    print(`Autostart on (${p.name}): the link starts at every login.`);
  } else if (!(await linkStatus())) {
    const { spawn } = await import("node:child_process");
    const { selfPath } = await import("../paths.js");
    spawn(process.execPath, [selfPath(), "remote", "link", "run"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  }
  for (let i = 0; i < 50 && !(await linkStatus()); i++) await new Promise((r) => setTimeout(r, 200));
  print((await linkStatus()) ? "The link is running." : "The link did not start; run `clamux remote link run` to see why.");
}

/** `clamux remote disable`: removes the autostart (if any) and stops the link. */
async function disable(): Promise<void> {
  const a = await import("./autostart.js");
  const { stopLink } = await import("./link.js");
  const removed = a.uninstall(a.currentEnv());
  const stopped = await stopLink();
  print(`${removed ? "Autostart removed. " : ""}${stopped ? "The link was stopped." : "The link was not running."}`);
}

async function link(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const { linkStatus, runLink, stopLink } = await import("./link.js");
  switch (sub) {
    case "run": {
      const { values } = parseArgs({ args: rest, options: { takeover: { type: "boolean" } } });
      // Already running is not a failure: exit 0, or launchd/systemd would restart us in a loop.
      if (await linkStatus()) return print("link: already running (`clamux remote link status`)");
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

/** Tests: a shorter checkout poll; at least 1 s (the relay allows 30 a minute), anything invalid means the default. */
function testPollMs(): number | undefined {
  const n = Number(process.env.CLAMUX_TEST_SUBSCRIBE_POLL_MS);
  return Number.isFinite(n) && n > 0 ? Math.max(1000, n) : undefined;
}

export async function runRemote(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  try {
    switch (sub) {
      case "login":
        return await login(rest);
      case "logout":
        return await logout(rest);
      case "pair": {
        const { values } = parseArgs({ args: rest, options: { "show-link": { type: "boolean" } } });
        const { pair } = await import("./commands.js");
        const code = await pair(print, { showLink: Boolean(values["show-link"]) });
        if (code !== 0) process.exit(code);
        return;
      }
      case "devices": {
        const c = await import("./commands.js");
        const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { everywhere: { type: "boolean" } } });
        if (positionals[0] === undefined) return await c.devices(print);
        if (positionals[0] === "revoke" && positionals[1]) return await c.revokeDevice(positionals[1], Boolean(values.everywhere), print);
        throw new RemoteError("INVALID", "usage: clamux remote devices [revoke <id> [--everywhere]]");
      }
      case "instances": {
        const c = await import("./commands.js");
        if (rest[0] === undefined) return await c.instances(print);
        if (rest[0] === "release" && rest[1]) return await c.releaseInstance(rest[1], print);
        throw new RemoteError("INVALID", "usage: clamux remote instances [release <id>]");
      }
      case "subscribe": {
        const { values, positionals } = parseArgs({
          args: rest, allowPositionals: true,
          options: { manage: { type: "boolean" }, plan: { type: "string" }, "no-browser": { type: "boolean" } },
        });
        const { subscribe } = await import("./commands.js");
        const code = await subscribe({
          ...(positionals[0] !== undefined ? { plan: positionals[0] } : {}), manage: Boolean(values.manage),
          ...(values.plan !== undefined ? { change: values.plan } : {}), noBrowser: Boolean(values["no-browser"]),
          ...(testPollMs() !== undefined ? { pollMs: testPollMs() as number } : {}),
        }, print);
        if (code !== 0) process.exit(code);
        return;
      }
      case "account": {
        if (rest[0] !== "delete") throw new RemoteError("INVALID", "usage: clamux remote account delete [--no-browser | --local-only]");
        const { values } = parseArgs({ args: rest.slice(1), options: { "no-browser": { type: "boolean" }, "local-only": { type: "boolean" } } });
        const { deleteAccount } = await import("./account.js");
        const code = await deleteAccount({ noBrowser: Boolean(values["no-browser"]), localOnly: Boolean(values["local-only"]) }, print);
        if (code !== 0) process.exit(code);
        return;
      }
      case "enable":
        return await enable(rest);
      case "disable":
        return await disable();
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
        throw new RemoteError("INVALID", `unknown remote command '${sub}' (login, logout, link, pair, devices, instances, enable, disable, subscribe)`);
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

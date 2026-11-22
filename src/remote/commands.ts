/**
 * `clamux remote pair | devices | instances` (ADR 0002 §2). They talk to the relay with this instance's access
 * token, and to the running link through its control socket.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import readline from "node:readline";
import { readMessages, send as sendLine, type Msg } from "../ipc.js";
import { LINK_DIR, selfPath } from "../paths.js";
import { loadRemoteConfig } from "./config.js";
import { askLink, connectLink, MAX_CONTROL_LINE } from "./control.js";
import { loadPinnedDevices, updatePinnedDevices } from "./devices.js";
import { RemoteError } from "./errors.js";
import { b64u, loadIdentity } from "./identity.js";
import { linkStatus, stopLink } from "./link.js";
import { fingerprint, type PairingRequest } from "./pairing.js";
import { RelayHttpError, relayCall } from "./relay.js";
import { getAccessToken } from "./session.js";
import { printable } from "./text.js";

type Print = (line: string) => void;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function setup() {
  const cfg = loadRemoteConfig();
  const identity = loadIdentity(LINK_DIR);
  if (!identity) throw new RemoteError("NOT_LOGGED_IN", "not logged in; run `clamux remote login`");
  const token = () => getAccessToken(LINK_DIR, cfg.relayUrl);
  return { cfg, identity, token };
}

/** The pairing link (protocol v1 §2): `r` percent-encoded, the psk only inside it. */
export function pairingUrl(instanceId: string, publicKey: Uint8Array, psk: Uint8Array, relayUrl: string): string {
  return `clamux://pair?v=1&i=${instanceId}&k=${b64u(publicKey)}&s=${b64u(psk)}&r=${encodeURIComponent(relayUrl)}`;
}

export const PAIR_SHOW_LINK_IN_AGENT_MESSAGE =
  "`clamux remote pair --show-link` does not run inside Claude Code (the link holds a secret and would end up in the conversation); run it in a normal terminal";
export const PAIR_IN_SESSION_MESSAGE =
  "`clamux remote pair` does not run inside a clamux session: the QR code (with its one-time secret) would end up " +
  "in the session's screen file, which `read_screen` can show to agents. Run it in a normal terminal.";

/**
 * `clamux remote pair`: opens a pairing window, shows the QR, hands window + psk to the link (starting a temporary
 * one if none is running: the link owns the only relay connection this instance may have), asks the user when a
 * phone answers, and reports the result.
 */
export async function pair(print: Print, opts: { input?: NodeJS.ReadableStream; tty?: boolean; showLink?: boolean } = {}): Promise<number> {
  if (process.env.CLAMUX_NAME) throw new RemoteError("INVALID", PAIR_IN_SESSION_MESSAGE);
  // Inside Claude Code (its Bash tool) the output goes to the model and the transcript: no secret link there.
  if (opts.showLink && process.env.CLAUDECODE) throw new RemoteError("INVALID", PAIR_SHOW_LINK_IN_AGENT_MESSAGE);
  const input: NodeJS.ReadableStream = opts.input ?? process.stdin;
  // Anything typed before the question (a stray "y" + Enter while waiting) must not answer it: drop it.
  const discard = () => {};
  input.on("data", discard);
  if (!(opts.tty ?? (process.stdin.isTTY && process.stdout.isTTY))) {
    throw new RemoteError("INVALID", "`clamux remote pair` needs an interactive terminal (it shows a QR code and asks you to confirm)");
  }
  const { cfg, identity, token } = setup();

  // 1. A link to pair through.
  let temporary = false;
  if (!(await linkStatus())) {
    temporary = true;
    print("Starting the link for the pairing...");
    const child = spawn(process.execPath, [selfPath(), "remote", "link", "run"], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !(await linkStatus())?.connected) await new Promise((r) => setTimeout(r, 200));
    if (!(await linkStatus())?.connected) {
      await stopLink().catch(() => false);
      throw new RemoteError("UNREACHABLE", "the link could not connect to the relay; run `clamux remote link run` to see why");
    }
  }

  let windowOpen = false;
  const psk = crypto.randomBytes(32);
  let sock: import("node:net").Socket | null = null;
  try {
    // 2. Ask the link first: a pairing already in progress fails here, before any window or QR (QA M1 B4).
    sock = await connectLink(LINK_DIR);
    if (!sock) throw new RemoteError("UNREACHABLE", "the link stopped; run `clamux remote link run` and try again");
    const s = sock;
    const inbox: Msg[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    s.on("close", () => { closed = true; wake?.(); });
    readMessages(s, (m) => { inbox.push(m); wake?.(); }, MAX_CONTROL_LINE);
    const next = async (): Promise<Msg> => {
      while (inbox.length === 0) {
        if (closed) return { t: "pair-failed", reason: "the link stopped" };
        await new Promise<void>((r) => (wake = r));
        wake = null;
      }
      return inbox.shift() as Msg;
    };
    sendLine(s, { t: "pair-begin" });
    const reserved = await next();
    if (reserved.t !== "pair-reserved") {
      print(`Not paired: ${printable(String(reserved.reason ?? "the link refused"), 200)}`);
      return 1;
    }

    // 3. The window, handed to the link; the QR only once the link holds it.
    const w = (await relayCall(cfg.relayUrl, "/v1/instances/me/pairing-window", { method: "POST", token: await token() })).json as { windowId?: unknown; expiresAt?: unknown };
    if (typeof w?.windowId !== "string" || !UUID.test(w.windowId) || typeof w.expiresAt !== "string") throw new RemoteError("UNREACHABLE", "the relay sent an unexpected pairing window");
    windowOpen = true;
    const link = pairingUrl(identity.clientId, identity.keyPair.publicKey, psk, cfg.relayUrl);
    sendLine(s, { t: "pair", windowId: w.windowId, psk: b64u(psk), expiresAt: w.expiresAt });
    psk.fill(0);
    let result = await next();
    if (result.t === "pair-ready") {
      const { renderUnicodeCompact } = await import("uqr");
      print("Scan this code with the clamux app (valid for 5 minutes, once):");
      print("");
      print(renderUnicodeCompact(link, { border: 2 }));
      if (opts.showLink) {
        print("No camera? In the app, choose \"Paste the link\" and paste this. It holds a one-time secret valid for 5 minutes:");
        print("do not share it, paste it only into your own clamux app.");
        print(`  ${link}`);
      }
      print(`This computer's key: ${fingerprint(identity.keyPair.publicKey)}  (the app shows the same)`);
      print("Waiting for the phone...");
      // 4. Wait for a phone.
      for (;;) {
        result = await next();
        if (result.t === "pair-request") {
          void confirm(result as unknown as PairingRequest, input, print, Date.parse(String(w.expiresAt)), discard).then((yes) => sendLine(s, { t: "pair-answer", accept: yes }));
        } else if (result.t === "pair-done" || result.t === "pair-failed") break;
      }
    }
    if (result.t === "pair-done") {
      windowOpen = false; // the relay closed it when it recorded the pairing
      print(`Paired with "${printable(String(result.label), 64)}". The app can now see this computer's sessions.`);
      return 0;
    }
    const reason = printable(String(result.reason), 200);
    print(reason === "refused" ? "Not paired." : reason === "timeout" ? "No phone paired in time; run `clamux remote pair` again." : `Not paired: ${reason}`);
    return 1;
  } finally {
    input.removeListener("data", discard);
    input.pause(); // a flowing stdin would keep the process alive
    psk.fill(0);
    if (windowOpen) {
      // Refused, timed out or failed: close the window so the scanned QR is worth nothing any more. The link
      // connection (our reservation) stays open until this is done, so no other `pair` opens a window meanwhile.
      await (async () => relayCall(cfg.relayUrl, "/v1/instances/me/pairing-window", { method: "DELETE", token: await token() }))().catch(() => {});
    }
    sock?.destroy();
    if (temporary) await stopLink().catch(() => false);
  }
}

/** "Pair 'Pixel 8' (android, key ab12 ...)? [y/N]", answered before the window ends; no answer = no. */
function confirm(req: PairingRequest, input: NodeJS.ReadableStream, print: Print, deadline: number, discard: () => void): Promise<boolean> {
  return new Promise((resolve) => {
    input.removeListener("data", discard); // stop discarding: from here on, input answers this question
    const rl = readline.createInterface({ input, terminal: false });
    const finish = (yes: boolean) => {
      clearTimeout(timer);
      rl.close();
      resolve(yes);
    };
    const timer = setTimeout(() => {
      print("\nNo answer in time.");
      finish(false);
    }, Math.max(0, deadline - Date.now()));
    print(`Pair "${printable(req.label, 64)}" (${printable(req.platform, 16)}, key ${printable(req.fingerprint, 19)})? [y/N] `);
    rl.once("line", (line) => finish(/^(y|yes|s|sim)$/i.test(line.trim())));
  });
}

interface RelayDevice { id: string; platform?: string; pairedAt?: string; lastSeenAt?: string | null }

/** `clamux remote devices`: the phones paired with this computer (relay list + the local pinned keys). */
export async function devices(print: Print): Promise<void> {
  const { cfg, token } = setup();
  const local = loadPinnedDevices(LINK_DIR);
  const r = (await relayCall(cfg.relayUrl, "/v1/devices", { method: "GET", token: await token() })).json as { devices?: RelayDevice[] };
  const remote = new Map((Array.isArray(r?.devices) ? r.devices : []).filter((d) => typeof d?.id === "string" && UUID.test(d.id)).map((d) => [d.id, d]));
  const ids = [...new Set([...local.keys(), ...remote.keys()])];
  if (!ids.length) return print("No paired phones (pair one with `clamux remote pair`).");
  for (const id of ids) {
    const l = local.get(id);
    const d = remote.get(id);
    const label = l?.label ? printable(l.label, 64) : "(no name)";
    const status = l?.relayUnknown
      ? "pinned here, but the relay does not recognize this pairing (no notifications; `devices revoke` to remove it)"
      : l && d ? "paired" : l ? "pinned here only (not on the relay)" : "on the relay only (not trusted here)";
    const seen = d?.lastSeenAt ? `, last seen ${printable(d.lastSeenAt, 40)}` : "";
    print(`${id}  ${label}  ${status}${l ? `, key ${fingerprint(l.publicKey)}` : ""}${seen}`);
  }
}

/**
 * `clamux remote devices revoke <id> [--everywhere]`: this computer is the authority (ADR 0004), so the local pin
 * goes first, then the running link drops the open channel at once, then the relay is told. `--everywhere` revokes
 * the phone for the whole account (all its pairings) instead of only this pairing.
 */
export async function revokeDevice(id: string, everywhere: boolean, print: Print): Promise<void> {
  if (!UUID.test(id)) throw new RemoteError("INVALID", "usage: clamux remote devices revoke <device id> [--everywhere]");
  const { cfg, identity, token } = setup();
  const wasPinned = await updatePinnedDevices(LINK_DIR, (pinned) => pinned.delete(id));
  const ack = await askLink(LINK_DIR, { t: "revoked", deviceId: id });
  try {
    const path = everywhere ? `/v1/devices/${id}` : `/v1/pairings/${identity.clientId}/${id}`;
    await relayCall(cfg.relayUrl, path, { method: "DELETE", token: await token() });
  } catch (e) {
    if (e instanceof RelayHttpError && e.status === 404) {
      if (!wasPinned) throw new RemoteError("INVALID", `no paired phone ${id}`);
    } else {
      print(`clamux: warning: revoked here, but the relay could not be told (${e instanceof RemoteError ? e.code : "error"}); run it again later`);
    }
  }
  print(`Revoked ${id}${everywhere ? " for the whole account" : ""}.${ack?.t === "ok" ? " Its open connection was closed." : ""}`);
}

interface RelayInstance { id: string; online?: boolean; lastSeenAt?: string | null; self?: boolean; paired?: boolean }

/** `clamux remote instances`: the computers of the account (online = holds a lease). */
export async function instances(print: Print): Promise<void> {
  const { cfg, token } = setup();
  const r = (await relayCall(cfg.relayUrl, "/v1/instances", { method: "GET", token: await token() })).json as { instances?: RelayInstance[] };
  const list = (Array.isArray(r?.instances) ? r.instances : []).filter((i) => typeof i?.id === "string" && UUID.test(i.id));
  if (!list.length) return print("No instances.");
  for (const i of list) {
    const seen = i.lastSeenAt ? `, last seen ${printable(i.lastSeenAt, 40)}` : "";
    print(`${i.id}${i.self ? "  (this computer)" : ""}  ${i.online ? "online" : "offline"}${seen}`);
  }
}

/** `clamux remote instances release <id>`: frees another computer's online slot (protocol v1 §3.2). */
export async function releaseInstance(id: string, print: Print): Promise<void> {
  if (!UUID.test(id)) throw new RemoteError("INVALID", "usage: clamux remote instances release <instance id>");
  const { cfg, token } = setup();
  try {
    await relayCall(cfg.relayUrl, `/v1/instances/${id}/lease`, { method: "DELETE", token: await token() });
  } catch (e) {
    if (!(e instanceof RelayHttpError)) throw e;
    const later = e.retryAfterSeconds === null ? "later" : `in ${Math.max(1, Math.ceil(e.retryAfterSeconds / 60))} min`;
    switch (e.errorCode) {
      case "use_takeover":
        throw new RemoteError("INVALID", "that is this computer: to move it here from another one, use `clamux remote link run --takeover` there");
      case "takeover_limit":
        throw new RemoteError("REJECTED", `that computer's limit of takeovers for today is used up; try again ${later}`);
      case "run_blocked":
        throw new RemoteError("REJECTED", `that computer was released a moment ago; try again ${later}`);
      case "not_found":
        throw new RemoteError("INVALID", `no instance ${id} in your account`);
      default:
        throw e;
    }
  }
  print(`Released ${id}: its slot is free now (its link was disconnected).`);
}

// ---- subscription (protocol v1 §0.2) ----

const PLANS = new Set(["basic", "pro"]);
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Billing pages come from the relay: only Stripe's own https host for that page (checkout.stripe.com for Checkout,
 * billing.stripe.com for the Customer Portal), default port, is opened or printed.
 */
function stripeUrl(v: unknown, what: string, host: "checkout.stripe.com" | "billing.stripe.com"): string {
  let u: URL;
  try {
    u = new URL(String(v));
  } catch {
    throw new RemoteError("UNREACHABLE", `the relay sent an invalid ${what} address`);
  }
  const h = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || u.port !== "" || h !== host || u.username !== "" || u.password !== "") {
    throw new RemoteError("UNREACHABLE", `the relay sent a ${what} address that is not Stripe's`);
  }
  return u.toString();
}

/**
 * `personal`: the address itself signs you in (the Customer Portal link is a short-lived login to your billing
 * account), so it is printed only when asked (--no-browser), with a warning, and never when a browser is opened.
 */
async function show(url: string, noBrowser: boolean, what: string, print: Print, personal = false): Promise<void> {
  if (noBrowser) {
    print(`Open this address in a browser to ${what}:`);
    print(`  ${url}`);
    if (personal) print("This link is personal and valid for a short time: it opens your billing account. Do not share it.");
    return;
  }
  const { openBrowser } = await import("./oauth.js");
  openBrowser(url);
  if (personal) {
    print(`Opening the billing portal in your browser to ${what}.`);
    print("If it does not open, run `clamux remote subscribe --manage --no-browser` to get the (personal, short-lived) link.");
    return;
  }
  print(`Opening your browser to ${what}. If it does not open, visit:`);
  print(`  ${url}`);
}

export interface SubscribeOptions {
  plan?: string;
  manage?: boolean;
  /** `--plan <p>`: change the plan of a live subscription. */
  change?: string;
  noBrowser?: boolean;
  /** For tests: the status poll interval. */
  pollMs?: number;
}

/**
 * `clamux remote subscribe [basic|pro] [--no-browser]`: Stripe Checkout, then "processing..." until the relay sees
 * the subscription, then a token refresh (the new token carries the plan). `--manage`: the Customer Portal (card,
 * invoices, cancellation). `--plan <p>`: change plan. Only the computer buys (ADR 0001): the app never does.
 */
export async function subscribe(o: SubscribeOptions, print: Print): Promise<number> {
  const { cfg, token } = setup();
  const call = async (path: string, init: { method: string; body?: unknown }) =>
    (await relayCall(cfg.relayUrl, path, { ...init, token: await token() })).json as Record<string, unknown> | null;
  const refresh = () => getAccessToken(LINK_DIR, cfg.relayUrl, Number.POSITIVE_INFINITY).catch(() => "");
  const billingDown = "billing is unavailable right now (Stripe); try again in a few minutes";

  if (o.manage) {
    try {
      const r = await call("/v1/billing/portal", { method: "POST" });
      await show(stripeUrl(r?.url, "billing portal", "billing.stripe.com"), Boolean(o.noBrowser), "manage your subscription (card, invoices, cancellation)", print, true);
      return 0;
    } catch (e) {
      if (!(e instanceof RelayHttpError)) throw e;
      if (e.errorCode === "no_customer") throw new RemoteError("INVALID", "no subscription yet: run `clamux remote subscribe`");
      if (e.errorCode === "billing_unavailable") throw new RemoteError("UNREACHABLE", billingDown);
      throw e;
    }
  }

  if (o.change !== undefined) {
    if (!PLANS.has(o.change)) throw new RemoteError("INVALID", "usage: clamux remote subscribe --plan basic|pro");
    try {
      const r = await call("/v1/billing/plan", { method: "POST", body: { plan: o.change } });
      const plan = printable(String(r?.plan ?? o.change), 16);
      if (r?.status === "upgraded") {
        await refresh();
        print(`Plan changed to ${plan} now (the difference was charged).`);
      } else if (r?.status === "scheduled") {
        print(`Plan changes to ${plan} on ${printable(String(r.effectiveAt ?? "the end of the period"), 40)}; nothing changes until then.`);
      } else {
        print(`You are already on ${plan}.`);
      }
      return 0;
    } catch (e) {
      if (!(e instanceof RelayHttpError)) throw e;
      const why: Record<string, string> = {
        payment_failed: "the card was declined: the plan did not change. Update it with `clamux remote subscribe --manage`",
        no_entitlement: "the subscription does not give access right now (suspended or past due): see `clamux remote subscribe --manage`",
        no_subscription: "no live subscription: run `clamux remote subscribe`",
        change_pending: "a plan change is already pending; wait for it or sort it out in `clamux remote subscribe --manage`",
        billing_unavailable: billingDown,
      };
      throw new RemoteError("REJECTED", why[e.errorCode] ?? `the relay refused (${e.errorCode})`);
    }
  }

  const plan = o.plan ?? "basic";
  if (!PLANS.has(plan)) throw new RemoteError("INVALID", "usage: clamux remote subscribe [basic|pro] [--no-browser] | --manage | --plan basic|pro");
  let session: { id: string; url: string; expiresAt: number };
  try {
    const r = await call("/v1/billing/checkout", { method: "POST", body: { plan } });
    const id = String(r?.sessionId ?? "");
    if (!/^cs_[A-Za-z0-9_]{1,200}$/.test(id)) throw new RemoteError("UNREACHABLE", "the relay sent an unexpected checkout");
    const exp = Date.parse(String(r?.expiresAt ?? ""));
    session = { id, url: stripeUrl(r?.url, "checkout", "checkout.stripe.com"), expiresAt: Number.isNaN(exp) ? Date.now() + 24 * 3600_000 : exp };
  } catch (e) {
    if (!(e instanceof RelayHttpError)) throw e;
    if (e.errorCode === "already_subscribed") {
      throw new RemoteError("INVALID", "this account already has a subscription: manage it (card, cancellation) with `clamux remote subscribe --manage`, or change the plan with `--plan basic|pro`");
    }
    if (e.errorCode === "billing_unavailable") throw new RemoteError("UNREACHABLE", billingDown);
    throw e;
  }
  await show(session.url, Boolean(o.noBrowser), `subscribe (plan ${plan})`, print);
  print("Waiting for the payment... (Ctrl-c to stop waiting; paying later still works)");

  // "processing...": the relay asks Stripe on every call (C5), so this does not wait for the webhook.
  const every = o.pollMs ?? 1500;
  let failures = 0;
  while (Date.now() < session.expiresAt) {
    let wait = every;
    try {
      const r = await call(`/v1/billing/checkout/${session.id}`, { method: "GET" });
      failures = 0;
      const ent = (r?.entitlement ?? null) as { plan?: unknown; until?: unknown } | null;
      if (r?.status === "complete" && ent && typeof ent.plan === "string") {
        await refresh(); // the new access token carries the plan
        const until = typeof ent.until === "string" ? ` until ${printable(ent.until, 40)}` : "";
        print(`Subscription active: ${printable(ent.plan, 16)}${until}. Remote access is on.`);
        return 0;
      }
      if (r?.status === "expired") {
        print("The checkout link expired before the payment; run `clamux remote subscribe` again.");
        return 1;
      }
    } catch (e) {
      if (e instanceof RelayHttpError && e.status === 429) wait = Math.max(every, (e.retryAfterSeconds ?? 5) * 1000);
      else if ((e instanceof RelayHttpError && e.status >= 500) || (e instanceof RemoteError && e.code === "UNREACHABLE")) {
        failures++;
        wait = Math.min(30_000, every * 2 ** failures);
      } else throw e;
    }
    await sleepMs(wait);
  }
  print("The checkout link expired; run `clamux remote subscribe` again.");
  return 1;
}

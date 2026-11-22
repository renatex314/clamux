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

export const PAIR_IN_SESSION_MESSAGE =
  "`clamux remote pair` does not run inside a clamux session: the QR code (with its one-time secret) would end up " +
  "in the session's screen file, which `read_screen` can show to agents. Run it in a normal terminal.";

/**
 * `clamux remote pair`: opens a pairing window, shows the QR, hands window + psk to the link (starting a temporary
 * one if none is running: the link owns the only relay connection this instance may have), asks the user when a
 * phone answers, and reports the result.
 */
export async function pair(print: Print, opts: { input?: NodeJS.ReadableStream; tty?: boolean } = {}): Promise<number> {
  if (process.env.CLAMUX_NAME) throw new RemoteError("INVALID", PAIR_IN_SESSION_MESSAGE);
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
  try {
    // 2. The window, then the QR.
    const w = (await relayCall(cfg.relayUrl, "/v1/instances/me/pairing-window", { method: "POST", token: await token() })).json as { windowId?: unknown; expiresAt?: unknown };
    if (typeof w?.windowId !== "string" || !UUID.test(w.windowId) || typeof w.expiresAt !== "string") throw new RemoteError("UNREACHABLE", "the relay sent an unexpected pairing window");
    windowOpen = true;
    const { renderUnicodeCompact } = await import("uqr");
    print("Scan this code with the clamux app (valid for 5 minutes, once):");
    print("");
    print(renderUnicodeCompact(pairingUrl(identity.clientId, identity.keyPair.publicKey, psk, cfg.relayUrl), { border: 2 }));
    print(`This computer's key: ${fingerprint(identity.keyPair.publicKey)}  (the app shows the same)`);
    print("Waiting for the phone...");

    // 3. Hand it to the link and wait for a phone.
    const sock = await connectLink(LINK_DIR);
    if (!sock) throw new RemoteError("UNREACHABLE", "the link stopped; run `clamux remote link run` and try again");
    sendLine(sock, { t: "pair", windowId: w.windowId, psk: b64u(psk), expiresAt: w.expiresAt });
    psk.fill(0);
    const result = await new Promise<Msg>((resolve) => {
      sock.on("close", () => resolve({ t: "pair-failed", reason: "the link stopped" }));
      readMessages(sock, (m) => {
        if (m.t === "pair-request") {
          void confirm(m as unknown as PairingRequest, input, print, Date.parse(String(w.expiresAt)), discard).then((yes) => sendLine(sock, { t: "pair-answer", accept: yes }));
        } else if (m.t === "pair-done" || m.t === "pair-failed") resolve(m);
      }, MAX_CONTROL_LINE);
    });
    sock.destroy();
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
      // Refused, timed out or failed: close the window so the scanned QR is worth nothing any more.
      await relayCall(cfg.relayUrl, "/v1/instances/me/pairing-window", { method: "DELETE", token: await token() }).catch(() => {});
    }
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
    const status = l && d ? "paired" : l ? "pinned here only (not on the relay)" : "on the relay only (not trusted here)";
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

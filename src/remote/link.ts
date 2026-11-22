/**
 * The link process (`clamux remote link run`, ADR 0001 "Componentes", protocol v1 §3/§3.1/§3.2): holds the online
 * lease, keeps one WebSocket `mode=link` to the relay for all paired devices (frames prefixed with the 16-byte
 * device id), runs one Noise KK channel per device and answers the read-only RPC with this tree's SDK.
 *
 * Logs (stdout) carry metadata only: states, device ids, error codes. Never tokens, keys, frames or RPC content.
 */
import crypto from "node:crypto";
import type WebSocketT from "ws";
import { LINK_DIR } from "../paths.js";
import { Channels } from "./channels.js";
import { loadFirebaseConfig, loadRemoteConfig, type FirebaseConfig, type RemoteConfig } from "./config.js";
import { Pusher } from "./push.js";
import { startWakeListener, type WakeListener } from "./wake.js";
import type net from "node:net";
import { send as sendLine, type Msg } from "../ipc.js";
import { askLink, startControl } from "./control.js";
import { PairingSession } from "./pairing.js";
import { RelayHttpError, relayCall } from "./relay.js";
import { RemoteError } from "./errors.js";
import { loadIdentity, type InstanceIdentity } from "./identity.js";
import { LeaseError, acquireLease, releaseLease, type Lease } from "./lease.js";
import { MAX_MESSAGE, uuidBytes } from "./noise/index.js";
import { safeCode } from "./oauth.js";
import { getAccessToken } from "./session.js";
import { LINK_EXIT_NEEDS_LOGIN, LINK_SERVICE_ENV } from "./autostart.js";

const PREFIX = 16;
/** ADR 0001: with the doorbell, the WebSocket closes after this long without any device. */
export const IDLE_CLOSE_MS = 2 * 60_000;
/** Without a subscription (402/4402) the link waits this long before trying again (after a token refresh). */
export const NO_ENTITLEMENT_WAIT_MS = 15 * 60_000;
/** connectOnce's result when the link itself closed an idle connection. */
const IDLE = -1;
const SUBSCRIBE_MESSAGE = "a subscription is needed for remote access: run `clamux remote subscribe`; waiting";
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** A connection that stayed up this long resets the backoff. */
const STABLE_MS = 60_000;

export interface LinkState {
  pid: number;
  runId: string;
  startedAt: string;
  connected: boolean;
  channels: number;
  leaseExpiresAt: string | null;
}

/**
 * ADR 0002 §4: the link runs the SDK in-process, so it must not look like a clamux session: no CLAMUX_* variables
 * (CLAMUX_NAME/ID would make created sessions inherit that session's account and record waits as its delegations;
 * CLAMUX_TEST_* are test hooks). CLAMUX_HOME stays: it is which clamux this is, and sessions it starts need it.
 */
export function scrubEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const k of Object.keys(env)) if (k.startsWith("CLAMUX_") && k !== "CLAMUX_HOME") delete env[k];
}

const uuidOf = (b: Uint8Array) => {
  const h = Buffer.from(b).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

export interface RunOptions {
  takeover?: boolean;
  /** One line for the user (stdout). */
  print?: (line: string) => void;
}

/** A test knob's value: a finite number above zero, else `undefined` (the default applies). */
export function positiveFinite(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Said after the reasons that stop the link until the person logs in again (exit 3, or 0 under the service). */
const AFTER_LOGIN = " (then `clamux remote enable --autostart` if it ran as a service; it is not restarted by itself)";

/** Runs the link until SIGINT/SIGTERM (or a refusal that cannot be retried). Resolves with the exit code. */
export async function runLink(opts: RunOptions = {}): Promise<number> {
  const print = opts.print ?? ((l: string) => console.log(l));
  const cfg = loadRemoteConfig(); // read before scrubbing: it may come from CLAMUX_RELAY_URL etc.
  let firebase: FirebaseConfig | null = null;
  try {
    firebase = loadFirebaseConfig();
  } catch (e) {
    if (!(e instanceof RemoteError) || e.code !== "NOT_CONFIGURED" || !/not configured/.test(e.message)) throw e;
    print("link: the doorbell is not configured: keeping the relay connection open all the time");
  }
  // Test-only knob, read before the environment is scrubbed (like every CLAMUX_* setting).
  // Only ever shorter: a stray value in the environment cannot keep idle connections open longer.
  const idleMs = Math.min(IDLE_CLOSE_MS, Number(process.env.CLAMUX_TEST_LINK_IDLE_MS) || IDLE_CLOSE_MS);
  const pushGroupMs = positiveFinite(process.env.CLAMUX_TEST_PUSH_GROUP_MS); // invalid: default; capped by Pusher
  // Tests only, and only lower: the 5 s between remote creates would make a test suite crawl.
  const gapEnv = Number(process.env.CLAMUX_TEST_REMOTE_CREATE_INTERVAL_MS);
  const createIntervalMs = Number.isFinite(gapEnv) && gapEnv >= 0 && process.env.CLAMUX_TEST_REMOTE_CREATE_INTERVAL_MS !== "" ? gapEnv : undefined;
  // Read before the scrub (which drops every CLAMUX_* but CLAMUX_HOME), so it never reaches a session's environment.
  // The generated service files set it: only then may "needs a login" exit 0 (a service manager restarts a failed
  // exit every 30 s for ever). Run by hand or by a script, it exits LINK_EXIT_NEEDS_LOGIN (3).
  const needsLoginCode = process.env[LINK_SERVICE_ENV] === "1" ? 0 : LINK_EXIT_NEEDS_LOGIN;
  scrubEnv();
  const identity = loadIdentity(LINK_DIR);
  // Not logged in, session over, access cut: only the person can fix these, and a service manager that restarts a
  // failed link (launchd KeepAlive/SuccessfulExit=false, systemd Restart=on-failure) would start it again every
  // 30 s for ever. So: say why, then exit 0, which neither restarts.
  if (!identity) {
    print(`link: not logged in; run \`clamux remote login\`${AFTER_LOGIN}`);
    return needsLoginCode;
  }
  try {
    await getAccessToken(LINK_DIR, cfg.relayUrl); // fails early with a clear message if the session is over
  } catch (e) {
    // No stored login (identity but no tokens) is "not logged in" too: same answer, same exit code.
    if (!(e instanceof RemoteError) || (e.code !== "SESSION_ENDED" && e.code !== "NOT_LOGGED_IN")) throw e;
    print(`link: ${e.message}${AFTER_LOGIN}`);
    return needsLoginCode;
  }

  const runId = crypto.randomUUID();
  const link = new Link(cfg, identity, runId, print, firebase, idleMs, pushGroupMs, createIntervalMs, needsLoginCode);
  // One link per CLAMUX_HOME, and how `link status|stop` reach it (control.ts).
  const control = await startControl(LINK_DIR, {
    status: () => ({ ...link.state() }),
    stop: () => link.stop(),
    other: (m, sock) => link.onLocal(m, sock),
  });
  const stop = () => link.stop();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    return await link.run(Boolean(opts.takeover));
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    control.close();
  }
}

class Link {
  private readonly abort = new AbortController();
  private ws: WebSocketT | null = null;
  private lease: Lease | null = null;
  private renewTimer: NodeJS.Timeout | undefined;
  private fatal: { code: number; message: string } | null = null;
  private readonly channels: Channels;
  private readonly startedAt = new Date().toISOString();
  private pairing: { session: PairingSession; sock: net.Socket; answer: ((yes: boolean) => void) | null } | null = null;
  /** `clamux remote pair` that asked first (`pair-begin`), before it opens a window and draws a QR. */
  private pairReserved: net.Socket | null = null;
  /** DELETEs of a pairing window in flight (the `pair` went away): no new pairing until they are done. */
  private pairWindowClosing = 0;
  /** Aborted when the lease is ours no more (or the link stops): the doorbell and the pushes end with it. */
  private readonly leaseAbort = new AbortController();
  private wake: WakeListener | null = null;
  /** With the doorbell: whether the WebSocket should be open now (a ring, a pairing, a device). */
  private wanted = true;
  private wakeUp: (() => void) | null = null;
  /** Devices with a `peer up` on the current connection. */
  private readonly devicesUp = new Set<string>();
  private idleTimer: NodeJS.Timeout | undefined;
  private idleClosing = false;
  /** Set by a 402 / 4402 from the relay: no subscription. */
  private noEntitlement = false;
  /** The relay said REVOKED (access cut: dispute, refund, cancellation). */
  private revoked = false;

  constructor(
    private readonly cfg: RemoteConfig,
    private readonly identity: InstanceIdentity,
    private readonly runId: string,
    private readonly print: (line: string) => void,
    private readonly firebase: FirebaseConfig | null = null,
    private readonly idleMs = IDLE_CLOSE_MS,
    private readonly pushGroupMs: number | undefined = undefined,
    createIntervalMs: number | undefined = undefined,
    private readonly needsLoginCode = LINK_EXIT_NEEDS_LOGIN,
  ) {
    this.channels = new Channels(LINK_DIR, identity.clientId, identity.keyPair, {
      send: (deviceId, message) => this.sendFrame(deviceId, message),
      log: (event, deviceId) => {
        this.print(`link: ${event.replace(/_/g, " ")} (device ${deviceId})`);
      },
      audit: (line, deviceId) => this.print(`link: ${line} (device ${deviceId})`),
      ...(createIntervalMs !== undefined ? { rpc: { createIntervalMs } } : {}),
    });
  }

  stop(): void {
    if (this.abort.signal.aborted) return;
    this.print("link: stopping");
    this.abort.abort();
    this.leaseAbort.abort();
    this.wakeUp?.();
    this.ws?.close(1000);
  }

  /** Something needs the WebSocket open (a ring, a pairing). */
  private want(why: string): void {
    if (!this.firebase) return;
    if (!this.wanted) this.print(`link: ${why}; connecting`);
    this.wanted = true;
    this.wakeUp?.();
  }

  /** With the doorbell, an open connection with no device and no pairing closes after idleMs. */
  private armIdle(): void {
    clearTimeout(this.idleTimer);
    if (!this.firebase || this.devicesUp.size > 0 || this.pairing || this.ws?.readyState !== 1) return;
    this.idleTimer = setTimeout(() => {
      if (this.devicesUp.size > 0 || this.pairing) return;
      this.print(`link: no device for ${Math.round(this.idleMs / 1000)} s; closing the connection, listening to the doorbell`);
      this.idleClosing = true;
      this.ws?.close(1000);
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private token(): Promise<string> {
    return getAccessToken(LINK_DIR, this.cfg.relayUrl);
  }

  state(): LinkState {
    return {
      pid: process.pid, runId: this.runId, startedAt: this.startedAt, connected: this.ws?.readyState === 1,
      channels: this.channels.openCount, leaseExpiresAt: this.lease?.expiresAt ?? null,
    };
  }

  async run(takeover: boolean): Promise<number> {
    const signal = this.abort.signal;
    // 1. The lease (retrying only what can be retried: the instance limit, and no answer at all).
    let backoff = BACKOFF_MIN_MS;
    let triedTakeover = false;
    while (!signal.aborted && !this.lease) {
      try {
        // --takeover is for the first attempt only: retries (instance limit, no answer) must not spend another one.
        const first = takeover && !triedTakeover;
        triedTakeover = true;
        this.lease = await this.acquire(first);
      } catch (e) {
        if (e instanceof LeaseError && e.retryAfterSeconds !== null) {
          this.print(`link: ${e.message}`);
          await sleep(e.retryAfterSeconds * 1000, signal);
          // A subscription bought meanwhile shows only in a new access token.
          if (e.reason === "no_entitlement" && !signal.aborted) await getAccessToken(LINK_DIR, this.cfg.relayUrl, Number.POSITIVE_INFINITY).catch(() => {});
          continue;
        }
        if (e instanceof RemoteError && e.code === "UNREACHABLE") {
          this.print(`link: ${e.message}; retrying`);
          await sleep(backoff, signal);
          backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
          continue;
        }
        throw e;
      }
    }
    if (signal.aborted) return 0;
    this.print(`link: lease acquired (run ${this.runId})${takeover ? " by takeover" : ""}`);
    this.scheduleRenew();
    this.startDoorbell();
    void new Pusher({
      linkDir: LINK_DIR, relayUrl: this.cfg.relayUrl, instanceId: this.identity.clientId, staticKey: this.identity.keyPair,
      runId: this.runId, getAccessToken: (force) => getAccessToken(LINK_DIR, this.cfg.relayUrl, force ? Number.POSITIVE_INFINITY : undefined),
      isConnected: (id) => this.channels.isOpen(id), onNoLease: () => void this.reacquire(),
      log: (l) => this.print(l), signal: this.leaseAbort.signal,
      ...(this.pushGroupMs !== undefined ? { groupMs: this.pushGroupMs } : {}),
    }).run();

    // 2. The WebSocket, reconnecting with backoff until stopped or refused for good. With the doorbell it opens only
    //    when wanted (a ring, a pairing) and closes again after IDLE_CLOSE_MS without devices.
    backoff = BACKOFF_MIN_MS;
    while (!signal.aborted && !this.fatal) {
      if (this.firebase && !this.wanted) {
        await new Promise<void>((r) => (this.wakeUp = r));
        this.wakeUp = null;
        continue;
      }
      const openedAt = Date.now();
      const code = await this.connectOnce();
      this.channels.reset();
      this.devicesUp.clear();
      clearTimeout(this.idleTimer);
      if (signal.aborted || this.fatal) break;
      if (code === IDLE) {
        this.wanted = false;
        backoff = BACKOFF_MIN_MS;
        continue;
      }
      if (this.revoked) {
        this.giveUp("access to this account was cut by the relay (REVOKED); run `clamux remote login` to see its state", false);
        break;
      }
      if (this.noEntitlement) {
        this.noEntitlement = false;
        this.print(`link: ${SUBSCRIBE_MESSAGE} (next try in ${Math.round(NO_ENTITLEMENT_WAIT_MS / 60_000)} min)`);
        await sleep(NO_ENTITLEMENT_WAIT_MS, signal);
        if (signal.aborted) break;
        await getAccessToken(LINK_DIR, this.cfg.relayUrl, Number.POSITIVE_INFINITY).catch((e) => {
          if (e instanceof RemoteError && e.code === "SESSION_ENDED") this.giveUp(e.message, false);
        });
        continue;
      }
      if (Date.now() - openedAt > STABLE_MS) backoff = BACKOFF_MIN_MS;
      const wait = code === 4430 ? 10 * 60_000 : backoff + Math.floor(Math.random() * backoff * 0.2);
      this.print(`link: disconnected (${code}); reconnecting in ${Math.round(wait / 1000)} s`);
      await sleep(wait, signal);
      backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
      if (code === 4409) await this.reacquire();
    }

    // 3. Leave cleanly: give the lease back so the slot is free at once (U11).
    this.leaseAbort.abort();
    await this.wake?.done;
    clearTimeout(this.renewTimer);
    if (this.lease) {
      try {
        await releaseLease(this.cfg.relayUrl, await this.token(), this.runId);
      } catch {
        this.print("link: could not release the lease; it expires on its own in 15 min");
      }
    }
    if (this.fatal) {
      this.print(`link: ${this.fatal.message}`);
      return this.fatal.code;
    }
    this.print("link: stopped");
    return 0;
  }

  private scheduleRenew(): void {
    clearTimeout(this.renewTimer);
    if (!this.lease || this.abort.signal.aborted) return;
    this.renewTimer = setTimeout(() => void this.renew(), this.lease.renewAfterSeconds * 1000);
    this.renewTimer.unref();
  }

  private async renew(): Promise<void> {
    try {
      this.lease = await this.acquire();
    } catch (e) {
      if (e instanceof LeaseError && e.reason !== "instance_limit" && e.reason !== "no_entitlement") return this.giveUp(e.message);
      if (e instanceof RemoteError && e.code === "SESSION_ENDED") return this.giveUp(e.message, false);
      this.print(`link: lease renewal failed (${e instanceof RemoteError ? e.code : "error"}); trying again`);
    }
    this.scheduleRenew();
  }

  /**
   * The lease call, with the one retry `plan_changed` asks for (protocol v1 §3.2): the access token predates a
   * plan change, so refresh it and try once more with the new one.
   */
  private async acquire(takeover = false): Promise<Lease> {
    try {
      return await acquireLease(this.cfg.relayUrl, await this.token(), this.runId, takeover);
    } catch (e) {
      if (!(e instanceof LeaseError) || e.reason !== "plan_changed") throw e;
      const fresh = await getAccessToken(LINK_DIR, this.cfg.relayUrl, Number.POSITIVE_INFINITY);
      return acquireLease(this.cfg.relayUrl, fresh, this.runId, takeover);
    }
  }

  /** After 4409 NO_LEASE: the lease is gone (expired while offline, or taken over). Same runId, never a takeover. */
  private async reacquire(): Promise<void> {
    try {
      this.lease = await this.acquire();
      this.scheduleRenew();
    } catch (e) {
      if (e instanceof LeaseError && e.reason === "no_entitlement") this.noEntitlement = true; // the loop waits
      else if (e instanceof LeaseError && e.reason !== "instance_limit") this.giveUp(e.message);
      else if (e instanceof RemoteError && e.code === "SESSION_ENDED") this.giveUp(e.message, false);
    }
  }

  /**
   * The link ends. `restart: false` for what only the person can fix (access cut, session over): exit 0, which the
   * service managers do not restart; anything else exits 1 and may be tried again by them.
   */
  private giveUp(message: string, restart = true): void {
    this.lease = null; // nothing to release: it is not ours any more
    this.fatal = { code: restart ? 1 : this.needsLoginCode, message: restart ? message : `${message}${AFTER_LOGIN}` };
    this.abort.abort();
    this.leaseAbort.abort();
    this.wakeUp?.();
    this.ws?.close(1000);
  }

  /** The doorbell (protocol v1 §3.2), if configured: a ring opens the WebSocket. Ends with the lease. */
  private startDoorbell(): void {
    if (!this.firebase) return;
    this.wanted = false; // listen to the doorbell; connect on a ring
    this.wake = startWakeListener({
      relayUrl: this.cfg.relayUrl, instanceId: this.identity.clientId, runId: this.runId, firebase: this.firebase,
      getAccessToken: () => this.token(), lease: this.leaseAbort.signal,
      onRing: () => this.want("the doorbell rang"),
      onLog: (l) => this.print(l),
      onNoLease: () => void this.reacquire(),
      onFatal: (e) => this.giveUp(e.message),
    });
  }

  /** One WebSocket connection, until it closes. Resolves with the close code. */
  private async connectOnce(): Promise<number> {
    const { default: WebSocket } = await import("ws");
    let token: string;
    try {
      token = await this.token();
    } catch (e) {
      if (e instanceof RemoteError && e.code === "SESSION_ENDED") this.giveUp(e.message, false);
      return 1006;
    }
    const url = new URL(`${this.cfg.relayUrl}/v1/connect`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("mode", "link");
    url.searchParams.set("instance", this.identity.clientId);
    url.searchParams.set("run", this.runId);
    return new Promise<number>((resolve) => {
      const ws = new WebSocket(url, {
        headers: { authorization: `Bearer ${token}` },
        maxPayload: PREFIX + MAX_MESSAGE,
        handshakeTimeout: 15_000,
        followRedirects: false,
        perMessageDeflate: false,
      });
      this.ws = ws;
      ws.on("open", () => {
        this.print("link: online");
        this.armIdle();
      });
      ws.on("message", (data, isBinary) => {
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        if (isBinary) this.onFrame(buf);
        else this.onControl(buf.toString("utf8"));
      });
      ws.on("unexpected-response", (_req, res) => {
        this.print(`link: the relay refused the connection (HTTP ${res.statusCode ?? "?"})`);
        if (res.statusCode === 401) this.forceRefresh = true;
        if (res.statusCode === 402) this.noEntitlement = true;
        ws.terminate();
      });
      ws.on("error", () => {}); // the close that follows is what matters
      ws.on("close", (code) => {
        if (this.ws === ws) this.ws = null;
        if (code === 4401) this.forceRefresh = true;
        if (code === 4410) this.giveUp("this link was replaced by another connection with the same run");
        if (code === 4402) this.noEntitlement = true;
        if (this.idleClosing) {
          this.idleClosing = false;
          return resolve(IDLE);
        }
        resolve(code);
      });
    }).finally(async () => {
      if (this.forceRefresh) {
        this.forceRefresh = false;
        try {
          await getAccessToken(LINK_DIR, this.cfg.relayUrl, Number.POSITIVE_INFINITY);
        } catch (e) {
          if (e instanceof RemoteError && e.code === "SESSION_ENDED") this.giveUp(e.message, false);
        }
      }
    });
  }

  private forceRefresh = false;

  /**
   * Requests on the local control socket other than status/stop (control.ts): only this user's processes can reach
   * it. `pair` hands over a pairing window and its psk (from `clamux remote pair`, which keeps the connection open
   * to ask the user); `revoked` drops a device's open channel at once after a local revocation.
   */
  onLocal(m: Msg, sock: net.Socket): void {
    const UUIDV = UUID;
    const busy = () => this.pairing !== null || this.pairWindowClosing > 0 ||
      (this.pairReserved !== null && this.pairReserved !== sock && !this.pairReserved.destroyed);
    if (m.t === "pair-begin") {
      // Asked before any window or QR exists, so a second `pair` fails before it shows a code nobody can use.
      if (busy()) return sendLine(sock, { t: "pair-failed", reason: "another pairing is in progress" });
      this.pairReserved = sock;
      sock.once("close", () => { if (this.pairReserved === sock) this.pairReserved = null; });
      return sendLine(sock, { t: "pair-reserved" });
    }
    if (m.t === "pair") {
      const psk = typeof m.psk === "string" ? Buffer.from(m.psk, "base64url") : null;
      const expiresAt = typeof m.expiresAt === "string" ? Date.parse(m.expiresAt) : NaN;
      if (typeof m.windowId !== "string" || !UUIDV.test(m.windowId) || psk?.length !== 32 || Number.isNaN(expiresAt)) {
        psk?.fill(0);
        return sendLine(sock, { t: "pair-failed", reason: "bad request" });
      }
      if (busy()) {
        psk.fill(0);
        return sendLine(sock, { t: "pair-failed", reason: "another pairing is in progress" });
      }
      const p: NonNullable<Link["pairing"]> = { session: null as unknown as PairingSession, sock, answer: null };
      p.session = new PairingSession(LINK_DIR, this.identity.clientId, this.identity.keyPair, m.windowId, psk, Math.min(expiresAt, Date.now() + 5 * 60_000), {
        ask: (req) => new Promise<boolean>((resolve) => {
          p.answer = resolve;
          sendLine(sock, { t: "pair-request", ...req });
        }),
        confirm: (deviceId, key) => this.confirmPairing(m.windowId as string, deviceId, key),
        send: (deviceId, message) => this.sendFrameAsync(deviceId, message),
        finish: (result) => {
          p.answer?.(false);
          if (this.pairing === p) this.pairing = null;
          this.armIdle();
          sendLine(sock, result.ok ? { t: "pair-done", deviceId: result.deviceId, label: result.label } : { t: "pair-failed", reason: result.reason });
          this.print(`link: pairing ${result.ok ? `done (device ${result.deviceId})` : `ended (${result.reason})`}`);
        },
        log: (event, deviceId) => this.print(`link: ${event.replace(/_/g, " ")} (device ${deviceId})`),
      });
      psk.fill(0); // the session keeps its own copy, zeroed when it ends
      this.pairing = p;
      this.want("pairing"); // the phone answers over the relay connection
      // `pair` gone (Ctrl-c, killed, terminal closed) while its pairing runs: end it here and close the window on the
      // relay, so the next `pair` works at once and the QR shown is worth nothing (QA M1 B4).
      sock.once("close", () => {
        if (this.pairing !== p) return; // it already ended; `pair` closed the window itself
        // Still "in progress" until the DELETE is done: a new `pair` must not open its window first (the DELETE
        // would then close the new one; the relay keeps one window per instance).
        this.pairWindowClosing++;
        p.session.end({ ok: false, reason: "cancelled" });
        void this.token()
          .then((token) => relayCall(this.cfg.relayUrl, "/v1/instances/me/pairing-window", { method: "DELETE", token }))
          .then(() => this.print("link: pairing window closed (the pair command went away)"))
          .catch(() => this.print("link: could not close the pairing window; it expires by itself"))
          .finally(() => this.pairWindowClosing--);
      });
      return sendLine(sock, { t: "pair-ready" });
    }
    if (m.t === "pair-answer") {
      if (this.pairing?.sock === sock && this.pairing.answer) {
        const answer = this.pairing.answer;
        this.pairing.answer = null;
        answer(m.accept === true);
      }
      return;
    }
    if (m.t === "revoked" && typeof m.deviceId === "string" && UUIDV.test(m.deviceId)) {
      this.channels.peerDown(m.deviceId);
      this.print(`link: channel closed after a local revocation (device ${m.deviceId})`);
      return sendLine(sock, { t: "ok" });
    }
    sendLine(sock, { t: "error" });
  }

  /** `POST /v1/pairings` with the key the instance pinned from msg1 (ADR 0004 §1). */
  private async confirmPairing(windowId: string, deviceId: string, key: Uint8Array): Promise<void> {
    try {
      await relayCall(this.cfg.relayUrl, "/v1/pairings", {
        method: "POST", token: await this.token(),
        body: { deviceId, windowId, devicePublicKey: Buffer.from(key).toString("base64url") },
      });
    } catch (e) {
      if (!(e instanceof RelayHttpError)) throw e;
      const why: Record<string, string> = {
        device_key_mismatch: "the phone's key is not the one it registered with the relay",
        window_expired: "the pairing window expired",
        window_unclaimed: "the pairing window was not claimed by this phone",
        device_revoked: "this phone was revoked",
        pairing_limit: "this computer has too many paired phones; revoke one first",
        not_found: "the pairing window is gone",
      };
      throw new RemoteError("REJECTED", `the relay refused the pairing: ${why[e.errorCode] ?? e.errorCode}`);
    }
  }

  /** Nothing a frame does may take the link down: at worst it costs that device its channel. */
  private onFrame(buf: Buffer): void {
    if (buf.length <= PREFIX || buf.length > PREFIX + MAX_MESSAGE) return;
    try {
      const deviceId = uuidOf(buf.subarray(0, PREFIX));
      const message = new Uint8Array(buf.subarray(PREFIX));
      if (this.pairing?.session.owns(deviceId)) this.pairing.session.receive(deviceId, message);
      else this.channels.receive(deviceId, message);
    } catch {
      this.print("link: a frame could not be handled (ignored)");
    }
  }

  private sendFrame(deviceId: string, message: Uint8Array): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    ws.send(Buffer.concat([uuidBytes(deviceId), message]), { binary: true });
  }

  /** Like sendFrame, resolving once the frame is written (or rejecting if the link is not connected). */
  private sendFrameAsync(deviceId: string, message: Uint8Array): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return Promise.reject(new RemoteError("UNREACHABLE", "the link is not connected"));
    return new Promise((resolve, reject) =>
      ws.send(Buffer.concat([uuidBytes(deviceId), message]), { binary: true }, (err) => (err ? reject(new RemoteError("UNREACHABLE", "the link lost its connection")) : resolve())));
  }

  /** Control text from the relay. Anything malformed (`null`, an array, a number) is ignored, never thrown. */
  private onControl(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    try {
      this.handleControl(parsed as Record<string, unknown>);
    } catch {
      this.print("link: a control message could not be handled (ignored)");
    }
  }

  private handleControl(m: Record<string, unknown>): void {
    if (m.t === "peer" && typeof m.device === "string" && UUID.test(m.device)) {
      if (m.state === "up") this.devicesUp.add(m.device);
      else if (m.state === "down") this.devicesUp.delete(m.device);
      this.armIdle();
      if (m.state === "up" && m.mode === "device") this.channels.peerUp(m.device);
      else if (m.state === "up" && m.mode === "pair") {
        if (this.pairing) this.pairing.session.peerUp(m.device);
        else this.print(`link: pairing request ignored (device ${m.device}; no \`clamux remote pair\` running)`);
      } else if (m.state === "down") {
        this.channels.peerDown(m.device);
        this.pairing?.session.peerDown(m.device);
      }
    } else if (m.t === "error") {
      this.print(`link: relay error ${safeCode(m.code)}`);
      if (m.code === "REVOKED") this.revoked = true; // the 4401 that follows ends the link (protocol v1 §0.1)
      if (m.code === "NO_ENTITLEMENT") this.noEntitlement = true;
    } else if (m.t === "bye") {
      this.print(`link: relay closing (${safeCode(m.reason)})`);
    }
  }
}

/** `clamux remote link status`: asks the running link (through its control endpoint). */
export async function linkStatus(dir = LINK_DIR): Promise<LinkState | null> {
  const m = await askLink(dir, { t: "status" });
  return m?.t === "status" ? (m as unknown as LinkState) : null;
}

/** `clamux remote link stop`: asks the link to stop (it releases its lease), then waits for it to be gone. */
export async function stopLink(dir = LINK_DIR, waitMs = 15_000): Promise<boolean> {
  if ((await askLink(dir, { t: "stop" }))?.t !== "stopping") return false;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (!(await askLink(dir, { t: "status" }, 500))) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

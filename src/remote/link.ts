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
import { loadRemoteConfig, type RemoteConfig } from "./config.js";
import { askLink, startControl } from "./control.js";
import { RemoteError } from "./errors.js";
import { loadIdentity, type InstanceIdentity } from "./identity.js";
import { LeaseError, acquireLease, releaseLease, type Lease } from "./lease.js";
import { MAX_MESSAGE, uuidBytes } from "./noise/index.js";
import { safeCode } from "./oauth.js";
import { getAccessToken } from "./session.js";

const PREFIX = 16;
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

/** Runs the link until SIGINT/SIGTERM (or a refusal that cannot be retried). Resolves with the exit code. */
export async function runLink(opts: RunOptions = {}): Promise<number> {
  const print = opts.print ?? ((l: string) => console.log(l));
  const cfg = loadRemoteConfig(); // read before scrubbing: it may come from CLAMUX_RELAY_URL etc.
  scrubEnv();
  const identity = loadIdentity(LINK_DIR);
  if (!identity) throw new RemoteError("NOT_LOGGED_IN", "not logged in; run `clamux remote login`");
  await getAccessToken(LINK_DIR, cfg.relayUrl); // fails early with a clear message if the session is over

  const runId = crypto.randomUUID();
  const link = new Link(cfg, identity, runId, print);
  // One link per CLAMUX_HOME, and how `link status|stop` reach it (control.ts).
  const control = await startControl(LINK_DIR, { status: () => ({ ...link.state() }), stop: () => link.stop() });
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

  constructor(
    private readonly cfg: RemoteConfig,
    private readonly identity: InstanceIdentity,
    private readonly runId: string,
    private readonly print: (line: string) => void,
  ) {
    this.channels = new Channels(LINK_DIR, identity.clientId, identity.keyPair, {
      send: (deviceId, message) => this.sendFrame(deviceId, message),
      log: (event, deviceId) => {
        this.print(`link: ${event.replace(/_/g, " ")} (device ${deviceId})`);
      },
    });
  }

  stop(): void {
    if (this.abort.signal.aborted) return;
    this.print("link: stopping");
    this.abort.abort();
    this.ws?.close(1000);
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

    // 2. The WebSocket, reconnecting with backoff until stopped or refused for good.
    backoff = BACKOFF_MIN_MS;
    while (!signal.aborted && !this.fatal) {
      const openedAt = Date.now();
      const code = await this.connectOnce();
      this.channels.reset();
      if (signal.aborted || this.fatal) break;
      if (Date.now() - openedAt > STABLE_MS) backoff = BACKOFF_MIN_MS;
      const wait = code === 4430 ? 10 * 60_000 : backoff + Math.floor(Math.random() * backoff * 0.2);
      this.print(`link: disconnected (${code}); reconnecting in ${Math.round(wait / 1000)} s`);
      await sleep(wait, signal);
      backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
      if (code === 4409) await this.reacquire();
    }

    // 3. Leave cleanly: give the lease back so the slot is free at once (U11).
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
      if (e instanceof LeaseError && e.reason !== "instance_limit") return this.giveUp(e.message);
      if (e instanceof RemoteError && e.code === "SESSION_ENDED") return this.giveUp(e.message);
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
      if (e instanceof LeaseError && e.reason !== "instance_limit") this.giveUp(e.message);
      else if (e instanceof RemoteError && e.code === "SESSION_ENDED") this.giveUp(e.message);
    }
  }

  private giveUp(message: string): void {
    this.lease = null; // nothing to release: it is not ours any more
    this.fatal = { code: 1, message };
    this.abort.abort();
    this.ws?.close(1000);
  }

  /** One WebSocket connection, until it closes. Resolves with the close code. */
  private async connectOnce(): Promise<number> {
    const { default: WebSocket } = await import("ws");
    let token: string;
    try {
      token = await this.token();
    } catch (e) {
      if (e instanceof RemoteError && e.code === "SESSION_ENDED") this.giveUp(e.message);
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
      });
      ws.on("message", (data, isBinary) => {
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        if (isBinary) this.onFrame(buf);
        else this.onControl(buf.toString("utf8"));
      });
      ws.on("unexpected-response", (_req, res) => {
        this.print(`link: the relay refused the connection (HTTP ${res.statusCode ?? "?"})`);
        if (res.statusCode === 401) this.forceRefresh = true;
        ws.terminate();
      });
      ws.on("error", () => {}); // the close that follows is what matters
      ws.on("close", (code) => {
        if (this.ws === ws) this.ws = null;
        if (code === 4401) this.forceRefresh = true;
        if (code === 4410) this.giveUp("this link was replaced by another connection with the same run");
        resolve(code);
      });
    }).finally(async () => {
      if (this.forceRefresh) {
        this.forceRefresh = false;
        try {
          await getAccessToken(LINK_DIR, this.cfg.relayUrl, Number.POSITIVE_INFINITY);
        } catch (e) {
          if (e instanceof RemoteError && e.code === "SESSION_ENDED") this.giveUp(e.message);
        }
      }
    });
  }

  private forceRefresh = false;

  /** Nothing a frame does may take the link down: at worst it costs that device its channel. */
  private onFrame(buf: Buffer): void {
    if (buf.length <= PREFIX || buf.length > PREFIX + MAX_MESSAGE) return;
    try {
      this.channels.receive(uuidOf(buf.subarray(0, PREFIX)), new Uint8Array(buf.subarray(PREFIX)));
    } catch {
      this.print("link: a frame could not be handled (ignored)");
    }
  }

  private sendFrame(deviceId: string, message: Uint8Array): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    ws.send(Buffer.concat([uuidBytes(deviceId), message]), { binary: true });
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
      if (m.state === "up" && m.mode === "device") this.channels.peerUp(m.device);
      else if (m.state === "up" && m.mode === "pair") this.print(`link: pairing request ignored (device ${m.device}; use \`clamux remote pair\`)`);
      else if (m.state === "down") {
        this.channels.peerDown(m.device);
      }
    } else if (m.t === "error") {
      this.print(`link: relay error ${safeCode(m.code)}`);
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

/**
 * The doorbell listener of the link (protocol v1 §3.2, ADR 0002 §3): it tells the link "a paired device rang"
 * without the Firebase SDK and without keeping the relay WebSocket open.
 *
 * 1. With the lease (`runId`), ask the relay for a Firebase custom token (`POST /v1/firebase/token`), trade it for an
 *    ID token (Identity Toolkit `accounts:signInWithCustomToken`); the Secure Token API renews an ID token while the
 *    token's `lease_exp` still lets it open the stream.
 * 2. Hold `GET <rtdb>/wake/<instanceId>.json?auth=<ID token>` as a server-sent event stream. The first `put` is the
 *    current `{n, t}`; every later value with a larger `n` is a ring (`onRing(n)`). A reopened stream that finds a
 *    larger `n` rang while we were away, so nothing is lost across reconnections.
 * 3. `auth_revoked`, `cancel`, a 401/403 on open or the ID token about to expire ("renew"): a new custom token, at
 *    most one per MIN_RENEW_INTERVAL (the relay allows ~20 per hour per instance). A dropped connection ("drop")
 *    reuses the ID token while it still opens the stream, else gets a new one; either way with backoff.
 * 4. More than 5 min without the stream: poll `GET /v1/instances/me/wake?run=&since=` every 60 s (with backoff) until
 *    the stream is back.
 * 5. The caller's lease signal aborts: everything closes (stream, polling, timers, requests in flight).
 *
 * Secrets: the custom token, the ID token and the Firebase refresh token stay in memory only (the refresh token is
 * never persisted: ADR 0002 §3) and are never logged; neither is the stream URL, which carries the ID token. Log
 * lines are fixed text plus sanitized codes. Every request has `redirect: "error"` and a timeout, except the stream
 * itself, which follows at most 2 redirects by hand, and only to another Firebase RTDB host (`streamRedirect`).
 */
import type { FirebaseConfig } from "./config.js";
import { RemoteError } from "./errors.js";
import { safeCode } from "./oauth.js";

export interface WakeTiming {
  /** Timeout of every JSON request (relay, Firebase Auth, polling). */
  httpTimeoutMs: number;
  /** Time for the stream's response headers to arrive. */
  connectTimeoutMs: number;
  /** No byte for this long on an open stream = dead connection (the RTDB sends a keep-alive every ~30 s). */
  idleTimeoutMs: number;
  /** Reopen with a new token this long before the ID token expires. */
  renewMarginMs: number;
  /** At most one new custom token per this interval outside of drops ("at most one per hour", §3.2). */
  minRenewIntervalMs: number;
  /** Without the stream for this long, poll the relay. */
  fallbackAfterMs: number;
  pollIntervalMs: number;
  /** Ceiling of the polling backoff. */
  pollMaxMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** A stream up this long resets the reconnection backoff. */
  stableAfterMs: number;
  /** Wait after the relay says `no_lease` (the link re-acquires the lease meanwhile). */
  noLeaseRetryMs: number;
  /** At most one new custom token per this interval after drops (a flapping network must not drain the ~20/h). */
  minDropMintIntervalMs: number;
  /** After a 402 no_entitlement (token or polling): wait this long, like the link (protocol v1 §0.1). */
  noEntitlementRetryMs: number;
  /** At most one "malformed event" log line per this interval. */
  malformedLogIntervalMs: number;
}

export const WAKE_TIMING: WakeTiming = {
  httpTimeoutMs: 15_000,
  connectTimeoutMs: 15_000,
  idleTimeoutMs: 90_000,
  renewMarginMs: 5 * 60_000,
  // The ID token lives ~1 h and is renewed 5 min early: 55 min keeps that hourly renewal inside the limit.
  minRenewIntervalMs: 55 * 60_000,
  fallbackAfterMs: 5 * 60_000,
  pollIntervalMs: 60_000,
  pollMaxMs: 10 * 60_000,
  backoffBaseMs: 1_000,
  backoffMaxMs: 5 * 60_000,
  stableAfterMs: 30_000,
  noLeaseRetryMs: 30_000,
  minDropMintIntervalMs: 3 * 60_000,
  noEntitlementRetryMs: 15 * 60_000,
  malformedLogIntervalMs: 60_000,
};

/** The RTDB's own hosts (protocol v1 §3.2). */
export const RTDB_HOST_SUFFIXES = [".firebaseio.com", ".firebasedatabase.app"] as const;
export const isRtdbHost = (hostname: string): boolean => {
  const h = hostname.toLowerCase();
  return RTDB_HOST_SUFFIXES.some((s) => h.endsWith(s) && h.length > s.length);
};
/** Redirects the stream may follow, in a row. */
export const MAX_STREAM_REDIRECTS = 2;

/**
 * Where a redirect of the doorbell stream may go (the RTDB moves databases between servers with a 307): the next URL,
 * or null to refuse it. Rules: only 307/302; a Location that parses; https only; the host must be an RTDB host
 * (`*.firebaseio.com`, `*.firebasedatabase.app`, on the parsed, lowercased hostname); only its origin is used, with
 * our own path and query (the `auth` token goes only where we put it). The hop limit and "log only `redirected`"
 * are the caller's; every other request keeps `redirect: "error"`.
 */
export function streamRedirect(status: number, location: string | null, current: URL): URL | null {
  if (status !== 307 && status !== 302) return null;
  if (!location) return null;
  let target: URL;
  try {
    target = new URL(location, current);
  } catch {
    return null;
  }
  if (target.protocol !== "https:") return null;
  if (target.port !== "") return null; // the RTDB serves on 443 only
  if (!isRtdbHost(target.hostname)) return null;
  return new URL(`${current.pathname}${current.search}`, target.origin);
}

export interface WakeOptions {
  relayUrl: string;
  /** This instance's id (the relay `clientId`, UUID): the RTDB node is `/wake/<instanceId>`. */
  instanceId: string;
  /** The lease's `runId` (UUID). */
  runId: string;
  firebase: FirebaseConfig;
  /** A valid relay access token (normally `() => getAccessToken(LINK_DIR, relayUrl)`). */
  getAccessToken: () => Promise<string>;
  /** Aborted when the lease is lost (or the link stops): the listener closes everything. */
  lease: AbortSignal;
  /** A ring: `n` is the doorbell counter. Never awaited; an exception is ignored. */
  onRing: (n: number) => void;
  /** Safe, human-readable status lines (never a token or a URL). */
  onLog?: (line: string) => void;
  /** The relay answered `no_lease` (token or polling): the link should re-acquire the lease. */
  onNoLease?: () => void;
  /** The relay session is over (SESSION_ENDED / NOT_LOGGED_IN): the listener has stopped. */
  onFatal?: (e: RemoteError) => void;
  /** Counter already known to the caller; the first value seen is the baseline otherwise. */
  initialN?: number;
  timing?: Partial<WakeTiming>;
}

export interface WakeStatus {
  /** The stream is open and has delivered the current state. */
  streaming: boolean;
  /** Polling the relay because the stream has been away for too long. */
  polling: boolean;
  lastN: number | null;
  /** Custom tokens requested from the relay so far. */
  tokensMinted: number;
}

export interface WakeListener {
  /** Resolves when the listener has stopped (lease lost, stop(), fatal error). */
  readonly done: Promise<void>;
  stop(): void;
  status(): WakeStatus;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Before lease_exp is this close, the ID token no longer opens the stream (rules check `lease_exp > now`). */
const OPEN_MARGIN_MS = 30_000;
/** Largest token or SSE event we accept (the real ones are ~1-2 KiB and ~100 bytes). */
const MAX_TOKEN = 16 * 1024;
export const MAX_SSE_EVENT = 64 * 1024;

export function startWakeListener(opts: WakeOptions): WakeListener {
  return new Listener(opts);
}

// ---- server-sent events ----

export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Incremental text/event-stream parser (WHATWG "server-sent events" field rules): lines end in CRLF, LF or CR (a CR
 * at the end of one chunk and the LF at the start of the next count once); `:` lines are comments; one optional
 * space after the colon is dropped; several `data:` lines join with LF; a blank line dispatches. An event bigger
 * than MAX_SSE_EVENT throws (the caller drops the connection).
 */
export class SseParser {
  private line = "";
  private skipLF = false;
  private event = "";
  private data: string[] = [];
  private size = 0;

  feed(chunk: string): SseEvent[] {
    const out: SseEvent[] = [];
    let i = 0;
    if (this.skipLF && chunk.charCodeAt(0) === 10) i = 1;
    this.skipLF = false;
    let start = i;
    for (; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      this.line += chunk.slice(start, i);
      this.takeLine(out);
      if (c === 13) {
        if (i + 1 < chunk.length) {
          if (chunk.charCodeAt(i + 1) === 10) i++;
        } else {
          this.skipLF = true;
        }
      }
      start = i + 1;
    }
    this.line += chunk.slice(start);
    if (this.line.length + this.size > MAX_SSE_EVENT) throw new Error("event too large");
    return out;
  }

  private takeLine(out: SseEvent[]): void {
    const line = this.line;
    this.line = "";
    if (line === "") {
      if (this.event !== "" || this.data.length > 0) out.push({ event: this.event || "message", data: this.data.join("\n") });
      this.event = "";
      this.data = [];
      this.size = 0;
      return;
    }
    this.size += line.length;
    if (this.size > MAX_SSE_EVENT) throw new Error("event too large");
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.event = value;
    else if (field === "data") this.data.push(value);
    // id, retry and unknown fields: nothing to do
  }
}

/**
 * The doorbell counter in a `put`/`patch` payload (`{path, data}`), or undefined when it does not touch `n`. A node
 * that does not exist (`data: null` at "/") is 0: never rung, or deleted. Throws on a malformed payload.
 */
export function counterOf(event: "put" | "patch", raw: string): number | undefined {
  const p = JSON.parse(raw) as unknown;
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("not an object");
  const { path, data } = p as { path?: unknown; data?: unknown };
  if (typeof path !== "string") throw new Error("no path");
  let n: unknown;
  if (path === "/") {
    if (data === null) return event === "put" ? 0 : undefined;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("bad data");
    if (!("n" in data)) return undefined;
    n = (data as { n: unknown }).n;
  } else if (path === "/n") {
    if (data === null) return event === "put" ? 0 : undefined;
    n = data;
  } else {
    return undefined; // e.g. "/t"
  }
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error("bad n");
  return n;
}

// ---- HTTP ----

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfterMs: number | null) {
    super(`HTTP ${status} (${code})`);
  }
}
/** No answer (connection failed, reset, timed out, cut off). */
class NetError extends Error {}

interface Request {
  method: "GET" | "POST";
  json?: unknown;
  form?: Record<string, string>;
  bearer?: string;
}

async function request(url: string, init: Request, timeoutMs: number, stop: AbortSignal): Promise<unknown> {
  let r: Response;
  try {
    r = await fetch(url, {
      method: init.method,
      headers: {
        accept: "application/json",
        ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
        ...(init.form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}),
      },
      ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
      ...(init.form ? { body: new URLSearchParams(init.form).toString() } : {}),
      signal: AbortSignal.any([stop, AbortSignal.timeout(timeoutMs)]),
      redirect: "error", // tokens never follow a redirect
    });
  } catch {
    throw new NetError("no answer"); // the cause may name the URL: never kept
  }
  let json: unknown = null;
  try {
    json = await r.json();
  } catch {
    if (r.ok) throw new NetError("cut off");
  }
  if (!r.ok) {
    // relay: {"error": "<code>"}; Google: {"error": {"message": "<CODE>"}}
    const e = json && typeof json === "object" ? (json as { error?: unknown }).error : undefined;
    const code = safeCode(e && typeof e === "object" ? (e as { message?: unknown }).message : e);
    const ra = Number(r.headers.get("retry-after"));
    throw new HttpError(r.status, code, r.headers.has("retry-after") && Number.isFinite(ra) && ra >= 0 ? ra * 1000 : null);
  }
  return json;
}

const describe = (e: unknown): string =>
  e instanceof HttpError ? `HTTP ${e.status} ${e.code}` : e instanceof NetError ? "no answer" : e instanceof RemoteError ? e.code : "error";

const tokenString = (v: unknown): string => {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_TOKEN) throw new NetError("unexpected answer");
  return v;
};

/**
 * GET the event stream, following at most MAX_STREAM_REDIRECTS redirects under `streamRedirect`'s rules (log line:
 * only "redirected"). `fetchFn` is for tests.
 */
export async function openEventStream(
  url: URL, signal: AbortSignal, log: (line: string) => void, fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; res: Response } | { ok: false; why: string }> {
  let target = url;
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await fetchFn(target, { headers: { accept: "text/event-stream", "cache-control": "no-cache" }, redirect: "manual", signal });
    } catch {
      return { ok: false, why: "no answer" };
    }
    if (res.status < 300 || res.status >= 400) return { ok: true, res };
    await res.body?.cancel().catch(() => {});
    const next = hop < MAX_STREAM_REDIRECTS ? streamRedirect(res.status, res.headers.get("location"), target) : null;
    if (!next) return { ok: false, why: `redirect refused (HTTP ${res.status})` };
    log("wake: redirected"); // never the location: the URL carries the ID token
    target = next;
  }
}

// ---- the listener ----

interface Credential {
  idToken: string;
  /** ms */
  idExp: number;
  refreshToken: string | null;
  /** The custom token's `lease_exp` (ms): the ID token opens the stream only before it. */
  leaseExp: number;
}

type EndReason = "renew" | "drop";

class Listener implements WakeListener {
  readonly done: Promise<void>;
  private readonly t: WakeTiming;
  private readonly abort = new AbortController();
  private cred: Credential | null = null;
  private lastN: number | null;
  /** When the last "start"/"renew" custom token was minted (the hourly limit; drops do not count). */
  private lastRenewMint: number | null = null;
  /** When any custom token was last minted (drops wait minDropMintIntervalMs after it). */
  private lastMint: number | null = null;
  private lastMalformedLog = 0;
  private minted = 0;
  private streaming = false;
  private polling = false;
  /** Last moment the stream was known good (start counts: polling begins 5 min after it if the stream never opens). */
  private lastLive = Date.now();

  constructor(private readonly o: WakeOptions) {
    if (!UUID.test(o.instanceId)) throw new RemoteError("INVALID", "the instance id is not a UUID");
    if (!UUID.test(o.runId)) throw new RemoteError("INVALID", "the run id is not a UUID");
    this.t = { ...WAKE_TIMING, ...o.timing };
    this.lastN = o.initialN ?? null;
    const onLost = () => this.stop();
    if (o.lease.aborted) this.abort.abort();
    else o.lease.addEventListener("abort", onLost, { once: true });
    this.done = Promise.all([this.streamLoop(), this.pollLoop()]).then(() => {
      this.cred = null; // the tokens do not outlive the listener
      o.lease.removeEventListener("abort", onLost);
      this.log("wake: listener stopped");
    });
  }

  stop(): void {
    this.abort.abort();
  }

  status(): WakeStatus {
    return { streaming: this.streaming, polling: this.polling, lastN: this.lastN, tokensMinted: this.minted };
  }

  private get stopped(): boolean {
    return this.abort.signal.aborted;
  }

  private log(line: string): void {
    try {
      this.o.onLog?.(line);
    } catch {
      // a broken logger never stops the doorbell
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.stopped) return resolve();
      const done = () => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.abort.signal.addEventListener("abort", done, { once: true });
    });
  }

  private backoff(attempt: number, base = this.t.backoffBaseMs, max = this.t.backoffMaxMs): number {
    const d = Math.min(max, base * 2 ** Math.min(attempt, 20));
    return Math.round(d * (0.5 + Math.random() * 0.5)); // jitter: many instances must not reconnect in step
  }

  /** A new value of the counter, from the stream or the polling. */
  private seen(n: number, from: string): void {
    const prev = this.lastN;
    this.lastN = n;
    if (prev === null) return this.log(`wake: doorbell at ${n} (${from})`);
    if (n <= prev) return;
    this.log(`wake: ring ${n} (${from})`);
    try {
      this.o.onRing(n);
    } catch {
      // the link's problem, not the doorbell's
    }
  }

  /** Errors that end the listener: the relay session is gone. */
  private fatal(e: unknown): boolean {
    if (!(e instanceof RemoteError) || (e.code !== "SESSION_ENDED" && e.code !== "NOT_LOGGED_IN")) return false;
    this.log(`wake: stopping (${e.code})`);
    try {
      this.o.onFatal?.(e);
    } catch {
      // ignore
    }
    this.stop();
    return true;
  }

  private noLease(e: unknown): boolean {
    if (!(e instanceof HttpError && e.status === 409 && e.code === "no_lease")) return false;
    try {
      this.o.onNoLease?.();
    } catch {
      // ignore
    }
    return true;
  }

  /** Delay after a failed request, honoring Retry-After and no_lease. */
  private noEntitlementLogged = false;

  private delayAfter(e: unknown, fallback: number): number {
    if (this.noLease(e)) return Math.max(fallback, this.t.noLeaseRetryMs);
    if (e instanceof HttpError && e.status === 402) {
      if (!this.noEntitlementLogged) this.log("wake: the doorbell needs a subscription (`clamux remote subscribe`); waiting");
      this.noEntitlementLogged = true;
      return Math.max(fallback, this.t.noEntitlementRetryMs);
    }
    if (e instanceof HttpError && e.retryAfterMs !== null) return Math.max(fallback, Math.min(e.retryAfterMs, 3_600_000));
    return fallback;
  }

  // -- tokens --

  /** Custom token from the relay, traded for an ID token. */
  private async mint(): Promise<Credential> {
    const access = await this.o.getAccessToken();
    const r = (await request(
      `${this.o.relayUrl}/v1/firebase/token`,
      { method: "POST", json: { runId: this.o.runId }, bearer: access },
      this.t.httpTimeoutMs,
      this.abort.signal,
    )) as { token?: unknown; leaseExp?: unknown } | null;
    const custom = tokenString(r?.token);
    const leaseExp = r?.leaseExp;
    if (typeof leaseExp !== "number" || !Number.isFinite(leaseExp)) throw new NetError("unexpected answer");
    this.minted++;
    const fb = this.o.firebase;
    const s = (await request(
      `${fb.identityToolkitUrl}/v1/accounts:signInWithCustomToken?key=${fb.apiKey}`,
      { method: "POST", json: { token: custom, returnSecureToken: true } },
      this.t.httpTimeoutMs,
      this.abort.signal,
    )) as { idToken?: unknown; refreshToken?: unknown; expiresIn?: unknown } | null;
    return {
      idToken: tokenString(s?.idToken),
      idExp: Date.now() + seconds(s?.expiresIn) * 1000,
      refreshToken: typeof s?.refreshToken === "string" && s.refreshToken.length <= MAX_TOKEN ? s.refreshToken : null,
      leaseExp,
    };
  }

  /** Secure Token API: a new ID token with the same claims (the same lease_exp). */
  private async refreshId(c: Credential & { refreshToken: string }): Promise<Credential> {
    const fb = this.o.firebase;
    const s = (await request(
      `${fb.secureTokenUrl}/v1/token?key=${fb.apiKey}`,
      { method: "POST", form: { grant_type: "refresh_token", refresh_token: c.refreshToken } },
      this.t.httpTimeoutMs,
      this.abort.signal,
    )) as { id_token?: unknown; refresh_token?: unknown; expires_in?: unknown } | null;
    return {
      idToken: tokenString(s?.id_token),
      idExp: Date.now() + seconds(s?.expires_in) * 1000,
      refreshToken: typeof s?.refresh_token === "string" && s.refresh_token.length <= MAX_TOKEN ? s.refresh_token : null,
      leaseExp: c.leaseExp,
    };
  }

  /** The credential to open the stream with, after a "start", a "drop" or a "renew". */
  private async credentialFor(reason: "start" | EndReason): Promise<Credential | null> {
    const c = this.cred;
    if (reason === "drop" && c && c.leaseExp - Date.now() > OPEN_MARGIN_MS) {
      if (c.idExp - Date.now() > this.t.renewMarginMs) return c;
      if (c.refreshToken !== null) {
        try {
          return (this.cred = await this.refreshId({ ...c, refreshToken: c.refreshToken }));
        } catch {
          if (this.stopped) return null;
          // fall back to a new custom token
        }
      }
    }
    this.cred = null;
    if (reason === "drop" && this.lastMint !== null) {
      const wait = this.lastMint + this.t.minDropMintIntervalMs - Date.now();
      if (wait > 0) {
        this.log(`wake: next token allowed in ${Math.ceil(wait / 1000)} s`);
        await this.sleep(wait);
        if (this.stopped) return null;
      }
    }
    if (reason !== "drop" && this.lastRenewMint !== null) {
      const wait = this.lastRenewMint + this.t.minRenewIntervalMs - Date.now();
      if (wait > 0) {
        this.log(`wake: next token allowed in ${Math.ceil(wait / 1000)} s`);
        await this.sleep(wait);
        if (this.stopped) return null;
      }
    }
    const fresh = await this.mint();
    this.lastMint = Date.now();
    if (reason !== "drop") this.lastRenewMint = Date.now();
    return (this.cred = fresh);
  }

  // -- the stream --

  private async streamLoop(): Promise<void> {
    let reason: "start" | EndReason = "start";
    let attempt = 0;
    while (!this.stopped) {
      let wait: number;
      try {
        const c = await this.credentialFor(reason);
        if (!c || this.stopped) break;
        const end = await this.openStream(c);
        if (end.uptimeMs >= this.t.stableAfterMs) attempt = 0;
        reason = end.reason;
        if (reason === "renew") this.cred = null;
        // A renewal right after a stream that was up for a while needs no backoff (the token interval bounds it).
        wait = reason === "renew" && attempt === 0 ? 0 : this.backoff(attempt++);
      } catch (e) {
        if (this.stopped || this.fatal(e)) break;
        wait = this.delayAfter(e, this.backoff(attempt++));
        if (!(e instanceof HttpError && e.status === 402)) this.log(`wake: could not get a doorbell token (${describe(e)}); trying again in ${Math.ceil(wait / 1000)} s`);
      }
      if (wait > 0) await this.sleep(wait);
    }
  }

  /** Holds one stream until it ends; never throws. */
  private async openStream(c: Credential): Promise<{ reason: EndReason; uptimeMs: number }> {
    const fb = this.o.firebase;
    const q = new URLSearchParams({ ...(fb.rtdbNamespace ? { ns: fb.rtdbNamespace } : {}), auth: c.idToken });
    const url = `${fb.rtdbUrl}/wake/${this.o.instanceId}.json?${q.toString()}`; // carries the ID token: never logged
    const ctl = new AbortController();
    const onStop = () => ctl.abort();
    this.abort.signal.addEventListener("abort", onStop, { once: true });
    let timer = setTimeout(() => ctl.abort(), this.t.connectTimeoutMs);
    const arm = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => ctl.abort(), ms);
    };
    const opened = Date.now();
    let live = false;
    let renewTimer: NodeJS.Timeout | undefined;
    let renewDue = false;
    const end = (reason: EndReason, why: string) => {
      if (!this.stopped) this.log(`wake: stream closed (${why}); ${reason === "renew" ? "renewing the token" : "reconnecting"}`);
      return { reason, uptimeMs: live ? Date.now() - opened : 0 };
    };
    try {
      const opened2 = await openEventStream(new URL(url), ctl.signal, (l) => this.log(l));
      if (!opened2.ok) return end("drop", opened2.why);
      const res = opened2.res;
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => {});
        return end("renew", `HTTP ${res.status}`);
      }
      const type = res.headers.get("content-type") ?? "";
      if (res.status !== 200 || !res.body || !type.toLowerCase().startsWith("text/event-stream")) {
        await res.body?.cancel().catch(() => {});
        return end("drop", res.status === 200 ? "not an event stream" : `HTTP ${res.status}`);
      }
      arm(this.t.idleTimeoutMs);
      // Renew before the ID token expires (the real RTDB closes the stream with auth_revoked when it does).
      renewTimer = setTimeout(() => {
        renewDue = true;
        ctl.abort();
      }, Math.max(0, c.idExp - this.t.renewMarginMs - Date.now()));
      const reader = res.body.getReader();
      const text = new TextDecoder();
      const sse = new SseParser();
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch {
          if (renewDue) return end("renew", "token expiring");
          return end("drop", this.stopped ? "stopped" : "connection lost");
        }
        if (chunk.done) return end("drop", "closed by the server");
        arm(this.t.idleTimeoutMs);
        let events: SseEvent[];
        try {
          events = sse.feed(text.decode(chunk.value, { stream: true }));
        } catch {
          void reader.cancel().catch(() => {});
          return end("drop", "event too large");
        }
        for (const ev of events) {
          switch (ev.event) {
            case "put":
            case "patch": {
              let n: number | undefined;
              try {
                n = counterOf(ev.event, ev.data);
              } catch {
                if (Date.now() - this.lastMalformedLog >= this.t.malformedLogIntervalMs) {
                  this.lastMalformedLog = Date.now();
                  this.log(`wake: ignored a malformed ${ev.event} event`);
                }
                break;
              }
              if (!live && ev.event === "put") {
                live = true;
                this.streaming = true;
                if (this.polling) this.log("wake: stream is back; polling stopped");
                else this.log("wake: listening");
                this.polling = false;
              }
              if (n !== undefined) this.seen(n, "stream");
              break;
            }
            case "keep-alive":
              break;
            case "cancel":
            case "auth_revoked":
              void reader.cancel().catch(() => {});
              return end("renew", ev.event);
            default:
              break; // unknown events are ignored
          }
        }
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(renewTimer);
      ctl.abort(); // closes the connection whatever happened
      this.abort.signal.removeEventListener("abort", onStop);
      if (live) {
        this.streaming = false;
        this.lastLive = Date.now();
      }
    }
  }

  // -- polling fallback --

  private async pollLoop(): Promise<void> {
    let failures = 0;
    while (!this.stopped) {
      const away = this.streaming ? 0 : Date.now() - this.lastLive;
      if (this.streaming || away < this.t.fallbackAfterMs) {
        this.polling = false;
        await this.sleep(this.t.fallbackAfterMs - away);
        continue;
      }
      if (!this.polling) {
        this.polling = true;
        this.log(`wake: no stream for ${Math.round(away / 1000)} s; polling the relay`);
      }
      let wait = this.t.pollIntervalMs;
      try {
        await this.pollOnce();
        failures = 0;
      } catch (e) {
        if (this.stopped || this.fatal(e)) break;
        failures++;
        wait = this.delayAfter(e, Math.min(this.t.pollMaxMs, this.t.pollIntervalMs * 2 ** Math.min(failures, 20)));
        if (!(e instanceof HttpError && e.status === 402)) this.log(`wake: polling failed (${describe(e)}); next in ${Math.ceil(wait / 1000)} s`);
      }
      await this.sleep(wait);
    }
  }

  private async pollOnce(): Promise<void> {
    const q = new URLSearchParams({ run: this.o.runId, ...(this.lastN !== null ? { since: String(this.lastN) } : {}) });
    const r = (await request(
      `${this.o.relayUrl}/v1/instances/me/wake?${q.toString()}`,
      { method: "GET", bearer: await this.o.getAccessToken() },
      this.t.httpTimeoutMs,
      this.abort.signal,
    )) as { n?: unknown } | null;
    const n = r?.n;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new NetError("unexpected answer");
    // The stream may have come back while we waited: it is the authority then.
    if (!this.streaming && !this.stopped) this.seen(n, "polling");
  }
}

/** `expiresIn` ("3600") in seconds, kept to a sane range. */
function seconds(v: unknown): number {
  const s = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(s) || s <= 0) throw new NetError("unexpected answer");
  return Math.min(s, 24 * 3600);
}

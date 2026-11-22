/**
 * Encrypted pushes (protocol v1 §6/§6.1, m3-push-cli): when a session finishes a turn (working -> idle) or asks
 * for permission (-> waiting), every paired device that is not connected right now gets a Noise_K message (prologue
 * `push || instance || device`, sealed for the device's pinned static key) through `POST /v1/push {device, c,
 * runId}`; the relay hands it to FCM as data-only, unable to read it.
 *
 * `seq` = max(last + 1, now in ms) per device, allocated and persisted in devices.json under its lock *before*
 * sending, so it never goes back (not after a crash, not after a re-pairing). A device with an open KK channel is
 * skipped: the app is open and sees the change live.
 */
import { Clamux } from "../client.js";
import type { SessionState } from "../client.js";
import { loadPinnedDevices, updatePinnedDevices } from "./devices.js";
import { RemoteError } from "./errors.js";
import { prologue, sealOneWay, type KeyPair } from "./noise/index.js";
import { RelayHttpError, relayCall } from "./relay.js";

/** At most one push per (session, kind) per this interval. */
export const PUSH_GROUP_MS = 10_000;

/** After a 409 no_fcm_token, at most one more try per this interval unless the device connects (protocol v1 §6.1). */
export const NO_FCM_RETRY_MS = 60 * 60_000;

/** Plaintext is padded with spaces to exactly this (protocol v1 §6). */
export const PUSH_PLAINTEXT = 256;

export type PushKind = "done" | "waiting";

/** The padded plaintext; the session name is cut (never the structure) when the whole does not fit. */
export function pushPlaintext(seq: number, ts: number, kind: PushKind, session: string, group: string | null): Uint8Array {
  const enc = new TextEncoder();
  for (let name = session; ; name = name.slice(0, -1)) {
    const bytes = enc.encode(JSON.stringify({ v: 1, seq, ts, kind, session: name, group }));
    if (bytes.length <= PUSH_PLAINTEXT) {
      const out = new Uint8Array(PUSH_PLAINTEXT).fill(0x20);
      out.set(bytes);
      return out;
    }
    if (name.length === 0) throw new RemoteError("INVALID", "push payload does not fit");
  }
}

/** A transition the phone should hear about, or null. */
export function pushKind(from: SessionState | undefined, to: SessionState): PushKind | null {
  if (from === "working" && to === "idle") return "done";
  if (to === "waiting" && from !== "waiting" && from !== undefined) return "waiting";
  return null;
}

export interface PusherOptions {
  linkDir: string;
  relayUrl: string;
  instanceId: string;
  staticKey: KeyPair;
  runId: string;
  getAccessToken: (force?: boolean) => Promise<string>;
  /** True while the device has an open KK channel (then no push). */
  isConnected: (deviceId: string) => boolean;
  /** The relay said `no_lease`: the link should re-acquire. */
  onNoLease: () => void;
  log: (line: string) => void;
  signal: AbortSignal;
  /** For tests: the session source (default: this tree's SDK). */
  clamux?: Clamux;
  /** Grouping interval (default PUSH_GROUP_MS; tests shorten it). */
  groupMs?: number;
  pollMs?: number;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

export class Pusher {
  /** Per device: no push before this time (Retry-After of a 429). */
  private readonly pausedUntil = new Map<string, number>();
  /** 409 no_fcm_token: no push to that device until it connects again (the app then sends its token) or 1 h passes. */
  private readonly noFcmUntil = new Map<string, number>();
  /** One chain per device keeps its pushes in seq order. */
  private readonly queues = new Map<string, Promise<void>>();
  private noEntitlementLogged = false;
  private readonly lastNotified = new Map<string, number>();

  constructor(private readonly o: PusherOptions) {}

  /**
   * Watches the sessions until the signal aborts. Not `watch()`: comparing states every poll misses a turn that
   * starts and ends between two polls (idle -> working -> idle). Each status also says when its state began, so a
   * session that is idle again with a newer start finished a turn even if "working" was never seen.
   */
  async run(): Promise<void> {
    const cx = this.o.clamux ?? new Clamux();
    const pollMs = this.o.pollMs ?? 500;
    let prev = new Map<string, { state: SessionState; since: number }>();
    /** Start of each session's last idle period: an idle that resumes it (same start) is no new turn. */
    const idleSince = new Map<string, number>();
    let first = true;
    while (!this.o.signal.aborted) {
      try {
        const now = Date.now();
        // A device that connected (KK) since its 409 no_fcm_token has had the chance to send its token: try it again.
        for (const id of [...this.noFcmUntil.keys()]) if (this.o.isConnected?.(id)) this.noFcmUntil.delete(id);
        const next = new Map<string, { state: SessionState; since: number }>();
        for (const s of cx.list()) {
          const cur = { state: s.state, since: now - s.ageS * 1000 };
          next.set(s.name, cur);
          const p = prev.get(s.name);
          if (first || !p) continue;
          let kind = pushKind(p.state, cur.state);
          // Same state, but it began again (> 250 ms later: the age is computed from the clock at each poll).
          if (!kind && p.state === cur.state && cur.since - p.since > 250) {
            if (cur.state === "idle") kind = "done";
            else if (cur.state === "waiting") kind = "waiting";
          }
          // A session shown as "working" only because it waited on another one (a delegation, which moves the age)
          // and is back to the same idle period it was in before did not finish a turn: no "done".
          // (250 ms: the same tolerance as "began again" above, so a quick real turn is never mistaken for it.)
          if (kind === "done" && Math.abs(cur.since - (idleSince.get(s.name) ?? -Infinity)) <= 250) kind = null;
          if (kind) this.notify(kind, s.name, s.group ?? null);
        }
        for (const [name, cur] of next) if (cur.state === "idle") idleSince.set(name, cur.since);
        prev = next;
        first = false;
      } catch {
        // a status file being rewritten: next poll
      }
      await sleep(pollMs, this.o.signal);
    }
  }

  /** Queues one push per paired, not connected device. */
  notify(kind: PushKind, session: string, group: string | null): void {
    // Group: one push per (session, kind) per PUSH_GROUP_MS; a session flapping between states is one notification.
    const key = `${kind}\0${session}`;
    const last = this.lastNotified.get(key) ?? 0;
    if (Date.now() - last < Math.min(PUSH_GROUP_MS, this.o.groupMs ?? PUSH_GROUP_MS)) return;
    this.lastNotified.set(key, Date.now());
    void Promise.resolve()
      .then(() => [...loadPinnedDevices(this.o.linkDir).values()].filter((d) => !d.relayUnknown).map((d) => d.deviceId))
      .then((ids) => {
        for (const id of ids) {
          if (this.o.isConnected(id)) {
            this.noFcmUntil.delete(id); // the app is open: it registers its FCM token, so try again next time
            continue;
          }
          if ((this.noFcmUntil.get(id) ?? 0) > Date.now()) continue;
          const prev = this.queues.get(id) ?? Promise.resolve();
          const next = prev.then(() => this.sendOne(id, kind, session, group)).catch(() => {});
          this.queues.set(id, next);
        }
      })
      .catch(() => this.o.log("link: push skipped (devices.json unreadable)"));
  }

  private async sendOne(deviceId: string, kind: PushKind, session: string, group: string | null): Promise<void> {
    if (this.o.signal.aborted) return;
    if ((this.pausedUntil.get(deviceId) ?? 0) > Date.now()) return; // rate-limited: this one is dropped
    // Allocate seq under the devices.json lock and persist it before sending: it never repeats or goes back.
    const alloc = await updatePinnedDevices(this.o.linkDir, (devices) => {
      const d = devices.get(deviceId);
      if (!d) return null; // revoked meanwhile
      const seq = Math.max((d.pushSeq ?? 0) + 1, Date.now());
      d.pushSeq = seq;
      return { seq, publicKey: d.publicKey };
    });
    if (!alloc) return;
    const plaintext = pushPlaintext(alloc.seq, Math.floor(Date.now() / 1000), kind, session, group);
    const c = Buffer.from(
      sealOneWay({ prologue: prologue("push", this.o.instanceId, deviceId), s: this.o.staticKey, rs: alloc.publicKey }, plaintext),
    ).toString("base64url");

    for (let attempt = 0, forced = false; attempt < 4 && !this.o.signal.aborted; attempt++) {
      try {
        await relayCall(this.o.relayUrl, "/v1/push", {
          method: "POST", token: await this.o.getAccessToken(forced), body: { device: deviceId, c, runId: this.o.runId },
        });
        this.o.log(`link: push sent (${kind}, device ${deviceId})`);
        return;
      } catch (e) {
        if (!(e instanceof RelayHttpError)) {
          if (e instanceof RemoteError && e.code === "UNREACHABLE") { await sleep(2000 * 2 ** attempt, this.o.signal); continue; }
          return;
        }
        switch (e.status === 401 ? "unauthorized" : e.errorCode) {
          case "unauthorized":
            if (forced) return; // revoked: the link's own checks stop it
            forced = true;
            continue;
          case "no_fcm_token":
            this.noFcmUntil.set(deviceId, Date.now() + NO_FCM_RETRY_MS);
            return this.o.log(`link: push skipped (device ${deviceId} has notifications off); not trying again until it connects`);
          case "rate_limited":
            this.pausedUntil.set(deviceId, Date.now() + Math.min(3_600_000, (e.retryAfterSeconds ?? 60) * 1000));
            return this.o.log(`link: push rate-limited (device ${deviceId}); paused`);
          case "no_lease":
            this.o.onNoLease();
            return;
          case "no_entitlement":
            if (!this.noEntitlementLogged) this.o.log("link: pushes need a subscription (`clamux remote subscribe`)");
            this.noEntitlementLogged = true;
            return;
          case "not_found":
            // The relay does not know this pairing (protocol v1 §6.1): mark it and stop pushing; never unpin here
            // (only `devices revoke` does: the computer is the authority). The next successful KK clears the mark.
            await updatePinnedDevices(this.o.linkDir, (devices) => {
              const d = devices.get(deviceId);
              if (d) d.relayUnknown = true;
            }).catch(() => {});
            return this.o.log(`link: the relay does not recognize the pairing with device ${deviceId}; pushes to it stopped`);
          case "push_unavailable":
            await sleep(2000 * 2 ** attempt, this.o.signal);
            continue;
          default:
            return this.o.log(`link: push refused (${e.errorCode})`);
        }
      }
    }
  }
}

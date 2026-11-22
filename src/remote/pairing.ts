/**
 * The instance's side of pairing (protocol v1 §2, §3.1, §4; ADR 0004), run inside the link because the link owns
 * the WebSocket: the phone that scanned the QR opens `mode=pair`, the link gets `peer up` with `mode:"pair"` and
 * answers Noise_IKpsk2 as the responder. With psk2 the instance reads msg1 without knowing whether the phone saw the
 * QR, so (protocol v1 §4, the `ack`): msg1 -> the user says yes -> msg2 `{v:1, ok:true, label}` -> the phone's
 * first transport message `{"v":1,"ack":true}` -> only once it decrypts (proof of the psk) `POST /v1/pairings
 * {deviceId, windowId, devicePublicKey}` -> pin the key in devices.json. The POST happens after the phone already
 * has msg2, so the relay closing the pair connection on confirmation loses nothing.
 * On "no", no ack within 30 s, a bad ack, a timeout or any error: nothing pinned, nothing confirmed. The psk lives
 * only in memory and is zeroed (with the handshake's `destroy()`) whatever happens.
 */
import crypto from "node:crypto";
import os from "node:os";
import { updatePinnedDevices } from "./devices.js";
import { createHandshake, prologue, transportOf, type HandshakeState, type KeyPair, type Transport } from "./noise/index.js";
import { printable } from "./text.js";

export interface PairingRequest {
  deviceId: string;
  label: string;
  platform: string;
  /** SHA-256 of the device's static key, first 8 bytes, as `ab12 cd34 ef56 7890` (protocol v1 §2). */
  fingerprint: string;
}

export type PairingResult = { ok: true; deviceId: string; label: string } | { ok: false; reason: string };

export interface PairingHooks {
  /** The user's answer (true = pair). */
  ask: (req: PairingRequest) => Promise<boolean>;
  /** `POST /v1/pairings`; throws on refusal. */
  confirm: (deviceId: string, devicePublicKey: Uint8Array) => Promise<void>;
  /** Sends a Noise message to the device; resolves once it is handed to the socket. */
  send: (deviceId: string, message: Uint8Array) => Promise<void>;
  finish: (result: PairingResult) => void;
  log: (event: string, deviceId: string) => void;
}

/** 64-bit fingerprint of an X25519 public key (protocol v1 §2). */
export function fingerprint(publicKey: Uint8Array): string {
  const hex = crypto.createHash("sha256").update(publicKey).digest("hex").slice(0, 16);
  return hex.match(/.{4}/g)!.join(" ");
}

/** How long the phone has to send its `ack` after msg2 (protocol v1 §4). */
export const ACK_TIMEOUT_MS = 30_000;

export class PairingSession {
  private hs: HandshakeState | null = null;
  private deviceId: string | null = null;
  private busy = false;
  /** After msg2: waiting for the phone's ack on this transport. */
  private awaitingAck: { transport: Transport; resolve: (ok: boolean) => void } | null = null;
  private transport: Transport | null = null;
  private done = false;
  private readonly psk: Uint8Array;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly linkDir: string,
    private readonly instanceId: string,
    private readonly staticKey: KeyPair,
    readonly windowId: string,
    psk: Uint8Array,
    deadline: number,
    private readonly hooks: PairingHooks,
  ) {
    this.psk = Uint8Array.from(psk);
    this.timer = setTimeout(() => this.end({ ok: false, reason: "timeout" }), Math.max(0, deadline - Date.now()));
    this.timer.unref();
  }

  owns(deviceId: string): boolean {
    return !this.done && this.deviceId === deviceId;
  }

  /** A phone opened the pair connection (the relay lets only the one that claimed the window in). */
  peerUp(deviceId: string): void {
    if (this.done || this.busy) return;
    this.hs?.destroy();
    this.deviceId = deviceId;
    this.hs = createHandshake({
      pattern: "IKpsk2",
      initiator: false,
      prologue: prologue("pair", this.instanceId, deviceId),
      s: this.staticKey,
      psk: this.psk,
    });
  }

  peerDown(deviceId: string): void {
    if (this.done || this.busy || this.deviceId !== deviceId) return;
    this.hs?.destroy();
    this.hs = null;
    this.deviceId = null;
  }

  receive(deviceId: string, message: Uint8Array): void {
    if (this.done || this.deviceId !== deviceId) return;
    if (this.awaitingAck) return this.receiveAck(message);
    if (this.busy || !this.hs) return;
    const hs = this.hs;
    let req: PairingRequest;
    let devicePublicKey: Uint8Array;
    try {
      const p = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(hs.readMessage(message))) as Record<string, unknown>;
      if (!p || typeof p !== "object" || p.v !== 1) throw new Error("payload");
      devicePublicKey = hs.remoteStatic as Uint8Array;
      req = {
        deviceId,
        label: printable(typeof p.label === "string" ? p.label : "", 64) || "unnamed device",
        platform: printable(typeof p.platform === "string" ? p.platform : "", 16) || "unknown",
        fingerprint: fingerprint(devicePublicKey),
      };
    } catch {
      // Not a valid msg1 (wrong instance key, prologue or payload): drop it; the phone may try again until the end.
      this.hooks.log("pairing_handshake_failed", deviceId);
      this.peerDown(deviceId);
      return;
    }
    this.busy = true;
    void this.decide(hs, req, devicePublicKey);
  }

  private async decide(hs: HandshakeState, req: PairingRequest, devicePublicKey: Uint8Array): Promise<void> {
    try {
      if (!(await this.hooks.ask(req))) return this.end({ ok: false, reason: "refused" });
      if (this.done) return; // timed out while asking
      const label = printable(os.hostname(), 64) || "computer";
      const msg2 = hs.writeMessage(new TextEncoder().encode(JSON.stringify({ v: 1, ok: true, label })));
      const transport = transportOf(hs);
      this.transport = transport;
      const acked = new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), ACK_TIMEOUT_MS);
        t.unref();
        this.awaitingAck = { transport, resolve: (ok) => (clearTimeout(t), resolve(ok)) };
      });
      await this.hooks.send(req.deviceId, msg2);
      if (!(await acked)) return this.end({ ok: false, reason: "the phone did not prove it saw the QR code (no valid ack)" });
      if (this.done) return;
      await this.hooks.confirm(req.deviceId, devicePublicKey);
      await updatePinnedDevices(this.linkDir, (devices) => {
        const before = devices.get(req.deviceId)?.pushSeq; // a re-pairing keeps the push counter going up
        devices.set(req.deviceId, {
          deviceId: req.deviceId, publicKey: Uint8Array.from(devicePublicKey), label: req.label, pairedAt: new Date().toISOString(),
          ...(before ? { pushSeq: before } : {}),
        });
      });
      this.end({ ok: true, deviceId: req.deviceId, label: req.label });
    } catch (e) {
      this.end({ ok: false, reason: e instanceof Error && e.name === "RemoteError" ? e.message : "failed" });
    }
  }

  /** The phone's first transport message: exactly `{"v":1,"ack":true}`. Anything else (or failing to decrypt) is no. */
  private receiveAck(message: Uint8Array): void {
    const waiting = this.awaitingAck;
    if (!waiting) return;
    this.awaitingAck = null;
    let ok = false;
    try {
      const v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(waiting.transport.decrypt(message))) as Record<string, unknown>;
      ok = !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 2 && v.v === 1 && v.ack === true;
    } catch {
      ok = false; // wrong psk: the transport keys differ and the AEAD fails
    }
    if (!ok) this.hooks.log("pairing_ack_invalid", this.deviceId ?? "?");
    waiting.resolve(ok);
  }

  /** Ends the session once: zeroes the psk and the handshake, reports the result. */
  end(result: PairingResult): void {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    this.awaitingAck?.resolve(false);
    this.awaitingAck = null;
    this.transport?.destroy(); // the pair channel carries nothing after the ack
    this.transport = null;
    this.hs?.destroy();
    this.hs = null;
    this.psk.fill(0);
    this.hooks.finish(result);
  }
}

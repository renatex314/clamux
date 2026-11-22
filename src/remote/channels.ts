/**
 * One Noise KK channel per device on the multiplexed link (protocol v1 §3.1, §4). The instance is always the
 * responder; the prologue binds `kk || instance_id || device_id` (§1), so a frame delivered to the wrong channel
 * fails its AEAD and breaks only that channel. A broken or dropped channel never resumes: the next `peer up` starts
 * a fresh handshake. Rekey every 10,000 messages is done by the Noise Transport itself.
 */
import { createHandshake, prologue, transportOf, type HandshakeState, type KeyPair, type Transport } from "./noise/index.js";
import { loadPinnedDevices, updatePinnedDevices } from "./devices.js";
import type { Clamux } from "../client.js";
import { RemoteCreates, RpcConnection, type RpcOptions } from "./rpc.js";

type State =
  | { kind: "handshake"; hs: HandshakeState; relayUnknown: boolean }
  | { kind: "open"; transport: Transport; rpc: RpcConnection; queue: Promise<void>; pending: number }
  | { kind: "dead" };

/** Requests a channel may have waiting; more get RATE right away instead of piling up in memory. */
export const MAX_PENDING = 16;

export interface ChannelEvents {
  /** A Noise message for `deviceId` (the link adds the 16-byte prefix). */
  send: (deviceId: string, message: Uint8Array) => void;
  /** Metadata only (no content, no keys): for the link's log and status. */
  log: (event: string, deviceId: string) => void;
  /** The audit line of one RPC (op, session name, outcome: never arguments such as a send's text). */
  audit?: (line: string, deviceId: string) => void;
  /** For tests: options for each channel's RPC (home, event tick). */
  rpc?: Pick<RpcOptions, "home" | "tickMs" | "maxRemoteSessions" | "createIntervalMs" | "now"> & { cx?: Clamux };
}

const dec = new TextDecoder();
const enc = new TextEncoder();

export class Channels {
  private readonly channels = new Map<string, State>();
  /** The remote `create`s of this link, across devices and reconnections. */
  private readonly creates = new RemoteCreates();

  constructor(
    private readonly linkDir: string,
    private readonly instanceId: string,
    private readonly staticKey: KeyPair,
    private readonly events: ChannelEvents,
  ) {}

  /** Whether the device has an open KK channel right now (the app is connected). */
  isOpen(deviceId: string): boolean {
    return this.channels.get(deviceId)?.kind === "open";
  }

  get openCount(): number {
    let n = 0;
    for (const c of this.channels.values()) if (c.kind === "open") n++;
    return n;
  }

  /** `peer up` for a device in mode "device": a new handshake, with the device's pinned key (re-read now). */
  peerUp(deviceId: string): void {
    let pinned;
    try {
      pinned = loadPinnedDevices(this.linkDir).get(deviceId);
    } catch {
      // devices.json corrupt or unsafe (permissions, symlink): no channel for anyone until it is fixed; fail closed.
      this.set(deviceId, { kind: "dead" });
      return this.events.log("devices_file_invalid", deviceId);
    }
    if (!pinned) {
      this.set(deviceId, { kind: "dead" });
      return this.events.log("not_paired_locally", deviceId);
    }
    const hs = createHandshake({
      pattern: "KK",
      initiator: false,
      prologue: prologue("kk", this.instanceId, deviceId),
      s: this.staticKey,
      rs: pinned.publicKey,
    });
    this.set(deviceId, { kind: "handshake", hs, relayUnknown: pinned.relayUnknown === true });
  }

  peerDown(deviceId: string): void {
    this.set(deviceId, undefined);
  }

  /** Everything is gone (the link connection dropped): every device starts over. */
  reset(): void {
    for (const id of [...this.channels.keys()]) this.set(id, undefined);
  }

  /** Replaces a device's channel; an open one that goes away stops its live events (subscribe) at once. */
  private set(deviceId: string, next: State | undefined): void {
    const cur = this.channels.get(deviceId);
    if (cur?.kind === "open" && cur !== next) cur.rpc.close();
    if (next) this.channels.set(deviceId, next);
    else this.channels.delete(deviceId);
  }

  /** A Noise message from `deviceId`. Any failure kills that channel only. */
  receive(deviceId: string, message: Uint8Array): void {
    const ch = this.channels.get(deviceId);
    if (!ch || ch.kind === "dead") return;
    if (ch.kind === "handshake") {
      try {
        const payload = JSON.parse(dec.decode(ch.hs.readMessage(message))) as { v?: unknown };
        if (payload.v !== 1) throw new Error("version");
        this.events.send(deviceId, ch.hs.writeMessage(enc.encode(JSON.stringify({ v: 1, caps: ["rpc1"] }))));
        const transport = transportOf(ch.hs);
        const open: State = { kind: "open", transport, rpc: null as unknown as RpcConnection, queue: Promise.resolve(), pending: 0 };
        const { cx, ...rpcOpts } = this.events.rpc ?? {};
        open.rpc = new RpcConnection(cx, {
          ...rpcOpts,
          creates: this.creates,
          // A live event goes out only while this exact channel is open; encrypt + send together keeps nonce order.
          emit: (plaintext) => {
            if (this.channels.get(deviceId) !== open) return;
            try {
              this.events.send(deviceId, transport.encrypt(plaintext));
            } catch {
              this.set(deviceId, { kind: "dead" });
              this.events.log("channel_broken", deviceId);
            }
          },
          log: (line) => this.events.audit?.(line, deviceId),
        });
        this.channels.set(deviceId, open);
        this.events.log("channel_open", deviceId);
        // A working KK proves the pairing: drop a "the relay does not recognize it" mark left by a push's 404.
        if (ch.relayUnknown) {
          void updatePinnedDevices(this.linkDir, (d) => { const x = d.get(deviceId); if (x) delete x.relayUnknown; })
            .catch(() => this.events.log("relay_unknown_mark_not_cleared", deviceId)); // pushes stay off until the next KK
        }
      } catch {
        // Wrong static key (not the pinned one), wrong prologue, bad payload: no channel, nothing sent back.
        this.channels.set(deviceId, { kind: "dead" });
        this.events.log("handshake_failed", deviceId);
      }
      return;
    }
    let plaintext: Uint8Array;
    try {
      plaintext = ch.transport.decrypt(message);
    } catch {
      this.set(deviceId, { kind: "dead" });
      return this.events.log("channel_broken", deviceId);
    }
    if (ch.pending >= MAX_PENDING) {
      try {
        for (const r of ch.rpc.rate(plaintext)) this.events.send(deviceId, ch.transport.encrypt(r));
      } catch {
        this.set(deviceId, { kind: "dead" });
      }
      return;
    }
    // Requests of one channel are answered in order; replies are encrypted only if the channel is still this one.
    ch.pending++;
    ch.queue = ch.queue.then(async () => {
      const replies = await ch.rpc.handle(plaintext).finally(() => ch.pending--);
      if (this.channels.get(deviceId) !== ch) return;
      try {
        for (const r of replies) this.events.send(deviceId, ch.transport.encrypt(r));
      } catch {
        this.set(deviceId, { kind: "dead" });
        this.events.log("channel_broken", deviceId);
      }
    }).catch(() => {});
  }
}

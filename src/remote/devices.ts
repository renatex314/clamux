/**
 * The devices this instance has paired with: `<link dir>/devices.json` (0600), the instance's own record of each
 * device's static X25519 key. It is the authority for Noise KK (ADR 0001: "the computer is the final authority"):
 * a device that is not here, or whose handshake does not prove this key, gets no channel, whatever the relay says.
 * Written by the pairing (m1-cli-pair) and by local revocation; the link re-reads it for every new channel.
 */
import path from "node:path";
import { RemoteError } from "./errors.js";
import { readPrivateJson, writePrivate } from "./secure-fs.js";
import { withLock } from "./session.js";

export interface PinnedDevice {
  deviceId: string;
  /** X25519 static public key, 32 bytes. */
  publicKey: Uint8Array;
  label?: string;
  pairedAt?: string;
  /** Last push `seq` sent to this device (protocol v1 §6: never goes back). */
  pushSeq?: number;
  /**
   * The relay answered a push with 404: it does not know this pairing (protocol v1 §6.1). Pushes stop; the key stays
   * (only `devices revoke` removes it: the computer is the authority); cleared by the next successful KK.
   */
  relayUnknown?: boolean;
}

interface DevicesFile {
  v: 1;
  devices: { deviceId: string; publicKey: string; label?: string; pairedAt?: string; pushSeq?: number; relayUnknown?: boolean }[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const devicesFile = (dir: string) => path.join(dir, "devices.json");

/** The pinned devices by id. A malformed file is an error (never "no devices": that would hide tampering). */
export function loadPinnedDevices(dir: string): Map<string, PinnedDevice> {
  const f = readPrivateJson<DevicesFile>(devicesFile(dir));
  const out = new Map<string, PinnedDevice>();
  if (f === null) return out;
  if (f.v !== 1 || !Array.isArray(f.devices)) throw new RemoteError("UNSAFE_FILE", `${devicesFile(dir)} is corrupt`);
  for (const d of f.devices) {
    const key = typeof d?.publicKey === "string" ? Buffer.from(d.publicKey, "base64url") : null;
    if (typeof d?.deviceId !== "string" || !UUID.test(d.deviceId) || !key || key.length !== 32 || out.has(d.deviceId)) {
      throw new RemoteError("UNSAFE_FILE", `${devicesFile(dir)} is corrupt`);
    }
    out.set(d.deviceId, {
      deviceId: d.deviceId,
      publicKey: new Uint8Array(key),
      ...(typeof d.label === "string" ? { label: d.label } : {}),
      ...(typeof d.pairedAt === "string" ? { pairedAt: d.pairedAt } : {}),
      ...(Number.isSafeInteger(d.pushSeq) && (d.pushSeq as number) > 0 ? { pushSeq: d.pushSeq as number } : {}),
      ...(d.relayUnknown === true ? { relayUnknown: true } : {}),
    });
  }
  return out;
}

/**
 * Read-modify-write of devices.json under its own lock (`devices.lock`, across processes), re-reading the file
 * inside it: a pairing that pins and a revocation that unpins at the same time can never undo each other.
 */
export async function updatePinnedDevices<T>(dir: string, change: (devices: Map<string, PinnedDevice>) => T | Promise<T>): Promise<T> {
  return withLock(dir, "devices.lock", async () => {
    const devices = loadPinnedDevices(dir);
    const result = await change(devices);
    savePinnedDevices(dir, devices.values());
    return result;
  });
}

export function savePinnedDevices(dir: string, devices: Iterable<PinnedDevice>): void {
  const file: DevicesFile = {
    v: 1,
    devices: [...devices].map((d) => ({
      deviceId: d.deviceId,
      publicKey: Buffer.from(d.publicKey).toString("base64url"),
      ...(d.label ? { label: d.label } : {}),
      ...(d.pairedAt ? { pairedAt: d.pairedAt } : {}),
      ...(d.pushSeq ? { pushSeq: d.pushSeq } : {}),
      ...(d.relayUnknown ? { relayUnknown: true } : {}),
    })),
  };
  writePrivate(devicesFile(dir), JSON.stringify(file));
}

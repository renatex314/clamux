import { NoiseError } from "./errors.js";

export type Use = "pair" | "kk" | "push";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A lowercase UUID string → its 16 bytes. */
export function uuidBytes(id: string): Uint8Array {
  if (!UUID.test(id)) throw new NoiseError("INVALID", "expected a lowercase UUID");
  const hex = id.replace(/-/g, "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Protocol v1 §1: `"clamux-relay/v1/" || use || 0x00 || instance_id (16 bytes) || device_id (16 bytes)`. It binds
 * every handshake to its purpose and to the (instance, device) pair, so one cannot be replayed as another.
 */
export function prologue(use: Use, instanceId: string, deviceId: string): Uint8Array {
  if (use !== "pair" && use !== "kk" && use !== "push") throw new NoiseError("INVALID", "unknown use");
  const head = new TextEncoder().encode(`clamux-relay/v1/${use}`);
  const out = new Uint8Array(head.length + 1 + 32);
  out.set(head);
  out[head.length] = 0;
  out.set(uuidBytes(instanceId), head.length + 1);
  out.set(uuidBytes(deviceId), head.length + 17);
  return out;
}

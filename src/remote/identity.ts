/**
 * The instance's identity: a client id (UUID v4) and an X25519 static key pair, both generated here before the
 * first login. The private key never leaves this machine; the public key leaves it only in `POST /v1/auth/google`,
 * after Google has authenticated the user (protocol v1 §0: it is unique on the relay, so leaking it earlier would let
 * someone register it under another account).
 */
import crypto from "node:crypto";
import path from "node:path";
import { generateKeyPair, keyPairFromSecret, type KeyPair } from "./noise/index.js";
import { RemoteError } from "./errors.js";
import { readPrivate, readPrivateJson, removePrivate, writePrivate } from "./secure-fs.js";

export interface InstanceIdentity {
  clientId: string;
  keyPair: KeyPair;
}

interface IdentityFile {
  v: 1;
  clientId: string;
  /** base64url, for a quick consistency check against the private key. */
  publicKey: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const identityFiles = (dir: string) => ({ meta: path.join(dir, "instance.json"), key: path.join(dir, "instance.key") });

export const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");

export function loadIdentity(dir: string): InstanceIdentity | null {
  const f = identityFiles(dir);
  const meta = readPrivateJson<IdentityFile>(f.meta);
  const secret = readPrivate(f.key);
  // Only the key: a first run stopped between the two writes, before anything was sent. Start over.
  if (!meta) return null;
  if (!secret || meta.v !== 1 || !UUID.test(meta.clientId) || secret.length !== 32) {
    throw new RemoteError("UNSAFE_FILE", `the instance key in ${dir} is incomplete or corrupt`);
  }
  const keyPair = keyPairFromSecret(new Uint8Array(secret));
  if (b64u(keyPair.publicKey) !== meta.publicKey) {
    throw new RemoteError("UNSAFE_FILE", `the instance key in ${dir} does not match its record`);
  }
  return { clientId: meta.clientId, keyPair };
}

export function loadOrCreateIdentity(dir: string): { identity: InstanceIdentity; created: boolean } {
  const existing = loadIdentity(dir);
  if (existing) return { identity: existing, created: false };
  const keyPair = generateKeyPair();
  const clientId = crypto.randomUUID();
  const f = identityFiles(dir);
  // Key first: a crash in between leaves a key without a record, which loadIdentity ignores (nothing was sent).
  writePrivate(f.key, keyPair.secretKey);
  writePrivate(f.meta, JSON.stringify({ v: 1, clientId, publicKey: b64u(keyPair.publicKey) } satisfies IdentityFile));
  return { identity: { clientId, keyPair }, created: true };
}

export function forgetIdentity(dir: string): void {
  const f = identityFiles(dir);
  removePrivate(f.meta);
  removePrivate(f.key);
}

/**
 * Protocol v1 §0: `b64u(SHA-256(kind || 0x00 || clientId || 0x00 || publicKey))`. Sent to Google in the
 * authorization request, so the ID token is bound to this client id and key.
 */
export function loginNonce(kind: "instance" | "device", clientId: string, publicKey: Uint8Array): string {
  return crypto
    .createHash("sha256")
    .update(Buffer.from(kind, "ascii"))
    .update(Buffer.from([0]))
    .update(Buffer.from(clientId, "ascii"))
    .update(Buffer.from([0]))
    .update(publicKey)
    .digest("base64url");
}

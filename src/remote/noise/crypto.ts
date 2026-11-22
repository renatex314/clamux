/**
 * The crypto functions of `Noise_*_25519_ChaChaPoly_SHA256` (Noise spec rev. 34, section 4), thin wrappers over
 * audited primitives from @noble. Nothing here is a primitive of our own.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { NoiseError } from "./errors.js";

export const DHLEN = 32;
export const HASHLEN = 32;
export const KEYLEN = 32;
export const TAGLEN = 16;
/** Largest Noise message (section 3). */
export const MAX_MESSAGE = 65535;

export interface KeyPair {
  /** X25519 private key, 32 bytes. */
  readonly secretKey: Uint8Array;
  /** X25519 public key, 32 bytes. */
  readonly publicKey: Uint8Array;
}

const EMPTY = new Uint8Array(0);

export function keyPairFromSecret(secretKey: Uint8Array): KeyPair {
  if (secretKey.length !== DHLEN) throw new NoiseError("BAD_KEY", "an X25519 private key is 32 bytes");
  const sk = Uint8Array.from(secretKey);
  return { secretKey: sk, publicKey: x25519.getPublicKey(sk) };
}

/** GENERATE_KEYPAIR(): a fresh key pair from the system CSPRNG. */
export function generateKeyPair(): KeyPair {
  return keyPairFromSecret(x25519.utils.randomSecretKey());
}

/** DH(key_pair, public_key). @noble rejects low-order points (all-zero output), which we want: fail closed. */
export function dh(kp: KeyPair, publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== DHLEN) throw new NoiseError("BAD_KEY", "an X25519 public key is 32 bytes");
  try {
    return x25519.getSharedSecret(kp.secretKey, publicKey);
  } catch {
    throw new NoiseError("BAD_KEY", "invalid X25519 public key");
  }
}

/** ChaChaPoly nonce: 32 bits of zeros followed by the little-endian 64-bit counter. */
function nonceBytes(n: bigint): Uint8Array {
  const out = new Uint8Array(12);
  new DataView(out.buffer).setBigUint64(4, n, true);
  return out;
}

export function encrypt(k: Uint8Array, n: bigint, ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
  return chacha20poly1305(k, nonceBytes(n), ad).encrypt(plaintext);
}

/** Throws DECRYPT_FAILED on any authentication failure (the tag check is the AEAD's, in constant time). */
export function decrypt(k: Uint8Array, n: bigint, ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  if (ciphertext.length < TAGLEN) throw new NoiseError("DECRYPT_FAILED", "ciphertext shorter than the tag");
  try {
    return chacha20poly1305(k, nonceBytes(n), ad).decrypt(ciphertext);
  } catch {
    throw new NoiseError("DECRYPT_FAILED", "authentication failed");
  }
}

export function hash(data: Uint8Array): Uint8Array {
  return sha256(data);
}

/**
 * HKDF(chaining_key, input_key_material, num_outputs) of section 4.3. It is exactly RFC 5869 HKDF with
 * salt = chaining_key and empty info, so the @noble implementation is used and the output split in 32-byte parts.
 */
export function hkdfN(ck: Uint8Array, ikm: Uint8Array, outputs: 2 | 3): Uint8Array[] {
  const okm = hkdf(sha256, ikm, ck, EMPTY, HASHLEN * outputs);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < outputs; i++) parts.push(okm.slice(i * HASHLEN, (i + 1) * HASHLEN));
  return parts;
}

export function concat(...arrays: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const a of arrays) len += a.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

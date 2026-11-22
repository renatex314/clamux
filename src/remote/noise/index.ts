/**
 * Noise for clamux-relay protocol v1 (ADR 0002 §1): `Noise_IKpsk2` (pairing), `Noise_KK` (connections) and
 * `Noise_K` (pushes), all `_25519_ChaChaPoly_SHA256`, Noise spec rev. 34. Only for the `clamux remote` commands:
 * load it with `await import()`, never from the hook, the host, the TUI or the SDK.
 *
 * Roles (protocol v1 §1): the device is the initiator of `pair` and `kk`; the instance is the initiator of `push`.
 *
 * Only types and factories are exported: the classes stay internal, so nothing here can be subclassed or built
 * with a chosen ephemeral key (that exists only in the separate test build, see testing.ts).
 */
import { NoiseError } from "./errors.js";
import { HandshakeState, type HandshakeOptions } from "./handshake-state.js";
import { Transport } from "./transport.js";

export { NoiseError, type NoiseErrorCode } from "./errors.js";
export { generateKeyPair, keyPairFromSecret, MAX_MESSAGE, type KeyPair } from "./crypto.js";
export { protocolName, type HandshakeOptions, type PatternName, type SplitResult } from "./handshake-state.js";
export type { HandshakeState } from "./handshake-state.js";
export type { Transport } from "./transport.js";
export { REKEY_EVERY } from "./transport.js";
export { prologue, uuidBytes, type Use } from "./prologue.js";

const OPTION_KEYS = new Set(["pattern", "initiator", "prologue", "s", "rs", "psk"]);
const EPHEMERAL_KEY = /^(e|ephemeral|ephemerals|ephemeralkey|ephemeralsecret|esk)$/i;

/** Refuses an option this API does not have, naming the one that matters: the ephemeral key cannot be chosen. */
function checkOptions(opts: object): void {
  for (const key of Object.keys(opts)) {
    if (OPTION_KEYS.has(key)) continue;
    if (EPHEMERAL_KEY.test(key)) {
      throw new NoiseError("INVALID", "this Noise API offers no way to fix the ephemeral key (only the test build does)");
    }
    throw new NoiseError("INVALID", "unknown handshake option");
  }
}

/** A handshake with fresh ephemeral keys from the system CSPRNG. Options it does not know are an error. */
export function createHandshake(opts: HandshakeOptions): HandshakeState {
  checkOptions(opts);
  return new HandshakeState(opts);
}

/** The transport channel of a completed handshake (once per handshake: a second call throws BAD_STATE). */
export function transportOf(hs: HandshakeState): Transport {
  return new Transport(hs.split());
}

/** Noise_K, sender side (the instance): the single handshake message carrying `payload`, sealed for `rs`. */
export function sealOneWay(opts: Omit<HandshakeOptions, "pattern" | "initiator">, payload: Uint8Array): Uint8Array {
  return createHandshake({ ...opts, pattern: "K", initiator: true }).writeMessage(payload);
}

/** Noise_K, receiver side (the device): the payload, or a NoiseError if it was not sealed by `rs` for us. */
export function openOneWay(opts: Omit<HandshakeOptions, "pattern" | "initiator">, message: Uint8Array): Uint8Array {
  return createHandshake({ ...opts, pattern: "K", initiator: false }).readMessage(message);
}

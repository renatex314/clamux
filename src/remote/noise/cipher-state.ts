import { KEYLEN, decrypt, encrypt } from "./crypto.js";
import { NoiseError } from "./errors.js";

/** 2^64-1: reserved by the spec (section 5.1); reaching it is an error, never a wrap-around. */
export const MAX_NONCE = 0xffff_ffff_ffff_ffffn;
const ZEROS32 = new Uint8Array(32);
const EMPTY = new Uint8Array(0);

/** CipherState (section 5.1): a key and a strictly increasing nonce. */
export class CipherState {
  private k: Uint8Array | null = null;
  private n = 0n;

  /** `nonce` is for tests of the overflow guard only; real use always starts at 0. */
  constructor(key?: Uint8Array, nonce = 0n) {
    if (key) this.initializeKey(key);
    this.n = nonce;
  }

  initializeKey(key: Uint8Array): void {
    if (key.length !== KEYLEN) throw new NoiseError("BAD_KEY", "a cipher key is 32 bytes");
    this.k = Uint8Array.from(key);
    this.n = 0n;
  }

  hasKey(): boolean {
    return this.k !== null;
  }

  /** The next nonce this state will use. */
  get nonce(): bigint {
    return this.n;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (!this.k) return Uint8Array.from(plaintext);
    this.checkNonce();
    const out = encrypt(this.k, this.n, ad, plaintext);
    this.n++;
    return out;
  }

  /** On failure the nonce is not advanced and the error is thrown; callers must treat the channel as dead. */
  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (!this.k) return Uint8Array.from(ciphertext);
    this.checkNonce();
    const out = decrypt(this.k, this.n, ad, ciphertext);
    this.n++;
    return out;
  }

  /** REKEY(k) = first 32 bytes of ENCRYPT(k, 2^64-1, empty, 32 zero bytes) (section 4.2). The nonce is kept. */
  rekey(): void {
    if (!this.k) throw new NoiseError("BAD_STATE", "rekey without a key");
    this.k = encrypt(this.k, MAX_NONCE, EMPTY, ZEROS32).slice(0, KEYLEN);
  }

  /** Zeroes the key (best effort in JS) and leaves the state without one. Idempotent. */
  destroy(): void {
    this.k?.fill(0);
    this.k = null;
  }

  private checkNonce(): void {
    if (this.n >= MAX_NONCE) throw new NoiseError("NONCE_EXHAUSTED", "nonce exhausted; start a new handshake");
  }
}

// Nothing in this process can patch the class afterwards (e.g. swap `generateEphemeral` for a fixed key): the
// prototype and the constructor are frozen. testing.ts subclasses it, which freezing does not prevent.
Object.freeze(CipherState.prototype);
Object.freeze(CipherState);

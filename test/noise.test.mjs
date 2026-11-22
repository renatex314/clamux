// Noise for clamux-relay v1 (src/remote/noise): official vectors, our vectors, negative cases, nonces and rekey.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The test build (dist-test/: the Noise module + the fixed-ephemeral hook, sharing one copy of the classes) for the
// vectors, and the published build (dist/remote/noise.js) for what the CLI really ships.
const noise = await import("../dist-test/noise.js");
const testing = await import("../dist-test/noise-testing.js");
const pub = await import("../dist/remote/noise.js");
const { buildVectors, VECTORS_FILE } = await import("../scripts/gen-noise-vectors.mjs");

const bytes = (h) => new Uint8Array(Buffer.from(h, "hex"));
const hex = (b) => Buffer.from(b).toString("hex");
const utf8 = (s) => new TextEncoder().encode(s);
const PATTERN = { Noise_IKpsk2_25519_ChaChaPoly_SHA256: "IKpsk2", Noise_KK_25519_ChaChaPoly_SHA256: "KK", Noise_K_25519_ChaChaPoly_SHA256: "K" };
const noiseCode = (fn) => {
  try {
    fn();
    return "no error";
  } catch (e) {
    return e?.name === "NoiseError" && typeof e.code === "string" ? e.code : `other: ${e}`;
  }
};

/** A fully paired KK channel with random keys. */
function kkPair() {
  const d = noise.generateKeyPair();
  const i = noise.generateKeyPair();
  const prologue = noise.prologue("kk", "0b5c1e0a-7f3e-4d2a-9c61-3a8f5e2d1b47", "6d2f8a14-3c9b-4e75-8a0d-f1e2c3b4a596");
  const dev = noise.createHandshake({ pattern: "KK", initiator: true, prologue, s: d, rs: i.publicKey });
  const ins = noise.createHandshake({ pattern: "KK", initiator: false, prologue, s: i, rs: d.publicKey });
  ins.readMessage(dev.writeMessage());
  dev.readMessage(ins.writeMessage());
  return { dev: noise.transportOf(dev), ins: noise.transportOf(ins) };
}

describe("official Noise vectors (cacophony, snow)", () => {
  const { vectors } = JSON.parse(fs.readFileSync(path.join(root, "test/vectors/noise-official.json"), "utf8"));

  test("cover the three suites from both sources", () => {
    const seen = new Set(vectors.map((v) => `${v.source} ${PATTERN[v.protocol_name]}`));
    for (const s of ["cacophony IKpsk2", "cacophony KK", "cacophony K", "snow KK", "snow K"]) assert.ok(seen.has(s), s);
  });

  for (const v of vectors) {
    test(`${v.source}: ${v.protocol_name}`, () => {
      const pattern = PATTERN[v.protocol_name];
      const mk = (initiator) => {
        const p = initiator ? "init" : "resp";
        const opts = { pattern, initiator, prologue: bytes(v[`${p}_prologue`]), s: noise.keyPairFromSecret(bytes(v[`${p}_static`])) };
        if (v[`${p}_remote_static`]) opts.rs = bytes(v[`${p}_remote_static`]);
        if (v[`${p}_psks`]?.length) opts.psk = bytes(v[`${p}_psks`][0]);
        const e = v[`${p}_ephemeral`];
        return e ? testing.createHandshakeWithEphemeral(opts, bytes(e)) : noise.createHandshake(opts);
      };
      const init = mk(true);
      const resp = mk(false);
      const hsLen = pattern === "K" ? 1 : 2;
      let ti, tr;
      v.messages.forEach((m, i) => {
        const fromInit = pattern === "K" || i % 2 === 0;
        if (i < hsLen) {
          const [w, r] = fromInit ? [init, resp] : [resp, init];
          assert.equal(hex(w.writeMessage(bytes(m.payload))), m.ciphertext, `handshake message ${i}`);
          assert.equal(hex(r.readMessage(bytes(m.ciphertext))), m.payload, `handshake payload ${i}`);
          if (i === hsLen - 1) {
            if (v.handshake_hash) {
              assert.equal(hex(init.handshakeHash), v.handshake_hash);
              assert.equal(hex(resp.handshakeHash), v.handshake_hash);
            }
            ti = noise.transportOf(init);
            tr = noise.transportOf(resp);
          }
        } else {
          const [w, r] = fromInit ? [ti, tr] : [tr, ti];
          assert.equal(hex(w.encrypt(bytes(m.payload))), m.ciphertext, `transport message ${i}`);
          assert.equal(hex(r.decrypt(bytes(m.ciphertext))), m.payload, `transport payload ${i}`);
        }
      });
    });
  }
});

describe("clamux-relay v1 vectors (test-vectors/clamux-relay-v1.json)", () => {
  const file = JSON.parse(fs.readFileSync(VECTORS_FILE, "utf8"));

  test("the committed file is exactly what the generator produces", async () => {
    assert.deepEqual(file, JSON.parse(JSON.stringify(await buildVectors())));
  });

  /** One side of `h` as the file describes it, the way another implementation would build it. */
  function sideFromFile(h, role, overrides = {}) {
    const isInit = h.initiator === role;
    const p = isInit ? "initiator" : "responder";
    const q = isInit ? "responder" : "initiator";
    const pattern = PATTERN[h.protocol_name];
    const opts = { pattern, initiator: isInit, prologue: bytes(h.prologue), s: noise.keyPairFromSecret(bytes(h[`${p}_static_secret`])) };
    if (pattern !== "IKpsk2" || isInit) opts.rs = bytes(overrides.rs ?? h[`${q}_static_public`]);
    if (h.psk) opts.psk = bytes(h.psk);
    const e = h[`${p}_ephemeral_secret`];
    return e ? testing.createHandshakeWithEphemeral(opts, bytes(e)) : noise.createHandshake(opts);
  }

  for (const name of ["pair", "kk", "push"]) {
    test(`${name}: replaying the file reproduces every message`, () => {
      const h = file.handshakes.find((x) => x.name === name);
      assert.equal(h.prologue, hex(noise.prologue(h.use, file.ids.instance_id, file.ids.device_id)));
      const sides = { [h.initiator]: sideFromFile(h, h.initiator), [h.responder]: sideFromFile(h, h.responder) };
      for (const m of h.messages) {
        const to = m.from === h.initiator ? h.responder : h.initiator;
        assert.equal(hex(sides[m.from].writeMessage(bytes(m.payload))), m.ciphertext);
        assert.equal(hex(sides[to].readMessage(bytes(m.ciphertext))), m.payload);
      }
      assert.equal(hex(sides[h.initiator].handshakeHash), h.handshake_hash);
      const t = { [h.initiator]: noise.transportOf(sides[h.initiator]), [h.responder]: noise.transportOf(sides[h.responder]) };
      for (const m of h.transport) {
        const to = m.from === h.initiator ? h.responder : h.initiator;
        assert.equal(hex(t[m.from].encrypt(bytes(m.payload))), m.ciphertext);
        assert.equal(hex(t[to].decrypt(bytes(m.ciphertext))), m.payload);
      }
    });
  }

  test("payloads follow protocol v1 (push padded to 256 bytes)", () => {
    const push = file.handshakes.find((x) => x.name === "push");
    assert.equal(bytes(push.messages[0].payload).length, 256);
    assert.equal(JSON.parse(push.messages[0].payload_utf8).kind, "done");
    assert.deepEqual(JSON.parse(file.handshakes.find((x) => x.name === "kk").messages[1].payload_utf8), { v: 1, caps: ["rpc1"] });
  });

  test("rekey after 10,000 messages matches the file", () => {
    const h = file.handshakes.find((x) => x.name === "kk");
    const dev = sideFromFile(h, "device");
    const ins = sideFromFile(h, "instance");
    ins.readMessage(dev.writeMessage(bytes(h.messages[0].payload)));
    dev.readMessage(ins.writeMessage(bytes(h.messages[1].payload)));
    const [td, ti] = [noise.transportOf(dev), noise.transportOf(ins)];
    const want = new Map(file.rekey.messages.map((m) => [m.n, m.ciphertext]));
    for (let n = 0; n <= 10_001; n++) {
      const ct = td.encrypt(utf8(`rekey-test-${n}`));
      if (want.has(n)) assert.equal(hex(ct), want.get(n), `n=${n}`);
      assert.equal(new TextDecoder().decode(ti.decrypt(ct)), `rekey-test-${n}`);
    }
  });

  for (const c of file.negative) {
    test(`negative: ${c.name} fails closed`, () => {
      const h = file.handshakes.find((x) => x.name === c.handshake);
      const reader = sideFromFile(h, c.reader, c.reader_overrides);
      const myPayloads = h.messages.filter((m) => m.from === c.reader).map((m) => bytes(m.payload));
      let transport = null;
      c.steps.forEach((s, i) => {
        const run = () => {
          if (s.op === "write") reader.writeMessage(myPayloads.shift());
          else if (s.op === "read") reader.readMessage(bytes(s.message));
          else transport.decrypt(bytes(s.message));
          if (reader.isComplete && !transport) transport = noise.transportOf(reader);
        };
        if (i < c.fail_at) assert.equal(noiseCode(run), "no error", `step ${i} should succeed`);
        else if (i === c.fail_at) assert.notEqual(noiseCode(run), "no error", `step ${i} should fail`);
      });
      // Fail closed: once broken, the object refuses everything.
      assert.equal(noiseCode(() => (transport ? transport.decrypt(new Uint8Array(32)) : reader.readMessage(new Uint8Array(96)))), "BROKEN");
    });
  }
});

describe("nonces, limits and API rules", () => {
  test("a nonce is never reused: identical plaintexts give different ciphertexts", () => {
    const { dev } = kkPair();
    const a = dev.encrypt(utf8("same"));
    const b = dev.encrypt(utf8("same"));
    assert.notEqual(hex(a), hex(b));
  });

  test("replayed, reordered, tampered and truncated transport messages fail, and the channel stays dead", () => {
    for (const mutate of ["replay", "reorder", "tamper", "truncate"]) {
      const { dev, ins } = kkPair();
      const m0 = dev.encrypt(utf8("first"));
      const m1 = dev.encrypt(utf8("second"));
      if (mutate === "replay") {
        ins.decrypt(m0);
        assert.equal(noiseCode(() => ins.decrypt(m0)), "DECRYPT_FAILED");
      } else if (mutate === "reorder") {
        assert.equal(noiseCode(() => ins.decrypt(m1)), "DECRYPT_FAILED");
      } else if (mutate === "tamper") {
        m0[0] ^= 1;
        assert.equal(noiseCode(() => ins.decrypt(m0)), "DECRYPT_FAILED");
      } else {
        assert.equal(noiseCode(() => ins.decrypt(m0.slice(0, m0.length - 1))), "DECRYPT_FAILED");
      }
      // Even the message that would have been valid next is refused now.
      assert.equal(noiseCode(() => ins.decrypt(m1)), "BROKEN", mutate);
    }
  });

  test("the nonce stops at 2^64-1: the last usable one is 2^64-2, then NONCE_EXHAUSTED", () => {
    const key = new Uint8Array(32).fill(7);
    const send = new testing.CipherState(key, testing.MAX_NONCE - 1n);
    const recv = new testing.CipherState(key, testing.MAX_NONCE - 1n);
    const ad = new Uint8Array(0);
    assert.equal(hex(recv.decryptWithAd(ad, send.encryptWithAd(ad, utf8("last")))), hex(utf8("last")));
    assert.equal(send.nonce, testing.MAX_NONCE);
    assert.equal(noiseCode(() => send.encryptWithAd(ad, utf8("one more"))), "NONCE_EXHAUSTED");
    assert.equal(noiseCode(() => recv.decryptWithAd(ad, new Uint8Array(16))), "NONCE_EXHAUSTED");
  });

  test("rekey is REKEY(k) = ENCRYPT(k, 2^64-1, empty, zeros)[0..32], applied after the 10,000th message", async () => {
    // Checked against @noble directly, independently of CipherState.rekey().
    const { chacha20poly1305 } = await import("@noble/ciphers/chacha.js");
    const nonce = (n) => {
      const b = new Uint8Array(12);
      new DataView(b.buffer).setBigUint64(4, n, true);
      return b;
    };
    const key = new Uint8Array(32).fill(3);
    const t = testing.transportFrom(new testing.CipherState(key), null);
    const msg = utf8("m");
    let last;
    for (let n = 0; n <= 10_000; n++) last = t.encrypt(msg);
    const rekeyed = chacha20poly1305(key, nonce(testing.MAX_NONCE), new Uint8Array(0)).encrypt(new Uint8Array(32)).slice(0, 32);
    assert.equal(hex(last), hex(chacha20poly1305(rekeyed, nonce(10_000n), new Uint8Array(0)).encrypt(msg)));
  });

  test("a failed decryption does not advance the nonce (CipherState, spec 5.1)", () => {
    const key = new Uint8Array(32).fill(9);
    const send = new testing.CipherState(key);
    const recv = new testing.CipherState(key);
    const ad = new Uint8Array(0);
    const good = send.encryptWithAd(ad, utf8("x"));
    const bad = Uint8Array.from(good);
    bad[0] ^= 1;
    assert.equal(noiseCode(() => recv.decryptWithAd(ad, bad)), "DECRYPT_FAILED");
    assert.equal(recv.nonce, 0n);
    assert.equal(hex(recv.decryptWithAd(ad, good)), hex(utf8("x")));
  });

  test("messages over 65535 bytes are refused", () => {
    const { dev, ins } = kkPair();
    assert.equal(noiseCode(() => dev.encrypt(new Uint8Array(65535 - 16 + 1))), "BAD_MESSAGE");
    assert.equal(noiseCode(() => ins.decrypt(new Uint8Array(65536))), "BAD_MESSAGE");
    const { dev: d2 } = kkPair();
    assert.equal(d2.encrypt(new Uint8Array(65535 - 16)).length, 65535);
  });

  test("a one-way (K) receiver can open the push, and the sender has nothing to receive", () => {
    const inst = noise.generateKeyPair();
    const dev = noise.generateKeyPair();
    const prologue = noise.prologue("push", "0b5c1e0a-7f3e-4d2a-9c61-3a8f5e2d1b47", "6d2f8a14-3c9b-4e75-8a0d-f1e2c3b4a596");
    const sealed = noise.sealOneWay({ prologue, s: inst, rs: dev.publicKey }, utf8("hello"));
    assert.equal(new TextDecoder().decode(noise.openOneWay({ prologue, s: dev, rs: inst.publicKey }, sealed)), "hello");
    assert.equal(noiseCode(() => noise.openOneWay({ prologue, s: dev, rs: noise.generateKeyPair().publicKey }, sealed)), "DECRYPT_FAILED");
    const hs = noise.createHandshake({ pattern: "K", initiator: true, prologue, s: inst, rs: dev.publicKey });
    hs.writeMessage();
    assert.equal(noiseCode(() => noise.transportOf(hs).decrypt(new Uint8Array(16))), "BAD_STATE");
  });

  test("handshake misuse is refused and breaks the handshake", () => {
    const s = noise.generateKeyPair();
    const prologue = new Uint8Array(0);
    assert.equal(noiseCode(() => noise.createHandshake({ pattern: "IKpsk2", initiator: true, prologue, s, rs: s.publicKey })), "INVALID"); // no psk
    assert.equal(noiseCode(() => noise.createHandshake({ pattern: "KK", initiator: true, prologue, s })), "INVALID"); // no rs
    assert.equal(noiseCode(() => noise.createHandshake({ pattern: "KK", initiator: true, prologue, s, rs: s.publicKey, psk: new Uint8Array(32) })), "INVALID");
    assert.equal(noiseCode(() => noise.createHandshake({ pattern: "XX", initiator: true, prologue, s })), "INVALID");
    const hs = noise.createHandshake({ pattern: "KK", initiator: false, prologue, s, rs: noise.generateKeyPair().publicKey });
    assert.equal(noiseCode(() => hs.writeMessage()), "BAD_STATE"); // the responder writes second
    assert.equal(noiseCode(() => hs.readMessage(new Uint8Array(96))), "BROKEN");
    assert.equal(noiseCode(() => hs.split()), "BROKEN");
  });

  test("a low-order (all-zero) public key is rejected", () => {
    const s = noise.generateKeyPair();
    const hs = noise.createHandshake({ pattern: "KK", initiator: true, prologue: new Uint8Array(0), s, rs: new Uint8Array(32) });
    assert.equal(noiseCode(() => hs.writeMessage()), "BAD_KEY");
  });

  test("random ephemerals: two handshakes with the same keys never produce the same msg1", () => {
    const d = noise.generateKeyPair();
    const i = noise.generateKeyPair();
    const opts = { pattern: "KK", initiator: true, prologue: new Uint8Array(0), s: d, rs: i.publicKey };
    assert.notEqual(hex(noise.createHandshake(opts).writeMessage()), hex(noise.createHandshake(opts).writeMessage()));
  });

  test("prologue layout (protocol v1 §1) and UUID validation", () => {
    const p = noise.prologue("kk", "0b5c1e0a-7f3e-4d2a-9c61-3a8f5e2d1b47", "6d2f8a14-3c9b-4e75-8a0d-f1e2c3b4a596");
    assert.equal(hex(p), hex(utf8("clamux-relay/v1/kk")) + "00" + "0b5c1e0a7f3e4d2a9c613a8f5e2d1b47" + "6d2f8a143c9b4e758a0df1e2c3b4a596");
    assert.equal(noiseCode(() => noise.prologue("kk", "0B5C1E0A-7F3E-4D2A-9C61-3A8F5E2D1B47", "6d2f8a14-3c9b-4e75-8a0d-f1e2c3b4a596")), "INVALID");
    assert.equal(noiseCode(() => noise.prologue("ssh", "0b5c1e0a-7f3e-4d2a-9c61-3a8f5e2d1b47", "6d2f8a14-3c9b-4e75-8a0d-f1e2c3b4a596")), "INVALID");
  });
});

describe("review fixes (security review of m0-noise-ts)", () => {
  const ids = ["0b5c1e0a-7f3e-4d2a-9c61-3a8f5e2d1b47", "6d2f8a14-3c9b-4e75-8a0d-f1e2c3b4a596"];
  const kkOpts = (initiator, s, rs) => ({ pattern: "KK", initiator, prologue: pub.prologue("kk", ...ids), s, rs });

  test("the published module exports only types' factories and helpers: no class, no way to fix an ephemeral", () => {
    assert.deepEqual(Object.keys(pub).sort(), [
      "MAX_MESSAGE", "NoiseError", "REKEY_EVERY", "createHandshake", "generateKeyPair", "keyPairFromSecret",
      "openOneWay", "prologue", "protocolName", "sealOneWay", "transportOf", "uuidBytes",
    ]);
    // The only class exported is the error type.
    for (const [k, v] of Object.entries(pub)) {
      if (typeof v === "function" && k !== "NoiseError") assert.equal(v.prototype?.writeMessage, undefined, k);
    }
    // Extra arguments are ignored: msg1 stays random even when handed a key pair.
    const d = pub.generateKeyPair();
    const i = pub.generateKeyPair();
    const fixed = pub.keyPairFromSecret(new Uint8Array(32).fill(5));
    const m1 = pub.createHandshake(kkOpts(true, d, i.publicKey), [fixed]).writeMessage();
    const m2 = pub.createHandshake(kkOpts(true, d, i.publicKey), [fixed]).writeMessage();
    assert.notEqual(hex(m1), hex(m2));
    assert.notEqual(hex(m1.slice(0, 32)), hex(fixed.publicKey));
  });

  test("the published package has no test build and no fixed-ephemeral code", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    assert.deepEqual(pkg.files, ["dist", "README.md"]);
    const all = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else all.push(f);
      }
    };
    walk(path.join(root, "dist"));
    for (const f of all) {
      assert.ok(!/testing/.test(path.basename(f)), f);
      if (f.endsWith(".js")) assert.ok(!fs.readFileSync(f, "utf8").includes("fixed ephemeral"), f);
    }
  });

  test("split happens once: a second transport of the same handshake is refused", () => {
    const d = pub.generateKeyPair();
    const i = pub.generateKeyPair();
    const dev = pub.createHandshake(kkOpts(true, d, i.publicKey));
    const ins = pub.createHandshake(kkOpts(false, i, d.publicKey));
    ins.readMessage(dev.writeMessage());
    dev.readMessage(ins.writeMessage());
    const t = pub.transportOf(dev);
    assert.equal(noiseCode(() => pub.transportOf(dev)), "BAD_STATE");
    const ti = pub.transportOf(ins);
    assert.equal(new TextDecoder().decode(ti.decrypt(t.encrypt(utf8("ok")))), "ok");
  });

  test("the ephemeral key and the psk are dropped when the handshake completes", () => {
    const d = noise.generateKeyPair();
    const i = noise.generateKeyPair();
    const psk = new Uint8Array(32).fill(1);
    const prologue = noise.prologue("pair", ...ids);
    const dev = testing.createHandshakeWithEphemeral({ pattern: "IKpsk2", initiator: true, prologue, s: d, rs: i.publicKey, psk }, new Uint8Array(32).fill(2));
    const ins = noise.createHandshake({ pattern: "IKpsk2", initiator: false, prologue, s: i, psk });
    ins.readMessage(dev.writeMessage());
    assert.ok(dev.e !== null && dev.psk !== null); // still needed for msg2
    dev.readMessage(ins.writeMessage());
    for (const hs of [dev, ins]) {
      assert.equal(hs.e, null);
      assert.equal(hs.psk, null);
      assert.equal(hs.re, null);
    }
    assert.deepEqual([...psk], new Array(32).fill(1)); // the caller's psk is a copy, left alone
  });

  test("K: the receiver of a push cannot send", () => {
    const inst = pub.generateKeyPair();
    const dev = pub.generateKeyPair();
    const prologue = pub.prologue("push", ...ids);
    const send = pub.createHandshake({ pattern: "K", initiator: true, prologue, s: inst, rs: dev.publicKey });
    const recv = pub.createHandshake({ pattern: "K", initiator: false, prologue, s: dev, rs: inst.publicKey });
    recv.readMessage(send.writeMessage());
    assert.equal(noiseCode(() => pub.transportOf(recv).encrypt(utf8("back"))), "BAD_STATE");
  });

  test("a 16-byte psk is refused", () => {
    const s = pub.generateKeyPair();
    const opts = { pattern: "IKpsk2", prologue: new Uint8Array(0), s };
    assert.equal(noiseCode(() => pub.createHandshake({ ...opts, initiator: true, rs: s.publicKey, psk: new Uint8Array(16) })), "INVALID");
    assert.equal(noiseCode(() => pub.createHandshake({ ...opts, initiator: false, psk: new Uint8Array(16) })), "INVALID");
  });

  test("a handshake message over 65,535 bytes is refused on read", () => {
    const d = pub.generateKeyPair();
    const i = pub.generateKeyPair();
    const ins = pub.createHandshake(kkOpts(false, i, d.publicKey));
    assert.equal(noiseCode(() => ins.readMessage(new Uint8Array(65536))), "BAD_MESSAGE");
  });

  test("a peer static key of the wrong size is refused by the constructor", () => {
    const s = pub.generateKeyPair();
    for (const n of [0, 31, 33]) {
      assert.equal(noiseCode(() => pub.createHandshake(kkOpts(true, s, new Uint8Array(n)))), "INVALID", `KK rs ${n}`);
      assert.equal(noiseCode(() => pub.createHandshake({ pattern: "IKpsk2", initiator: true, prologue: new Uint8Array(0), s, rs: new Uint8Array(n), psk: new Uint8Array(32) })), "INVALID", `IK rs ${n}`);
    }
    // IK responder: the initiator's static arrives in msg1, so giving one in advance is refused too.
    assert.equal(noiseCode(() => pub.createHandshake({ pattern: "IKpsk2", initiator: false, prologue: new Uint8Array(0), s, rs: s.publicKey, psk: new Uint8Array(32) })), "INVALID");
  });

  test("a fixed ephemeral (test build) is consumed, not reused", () => {
    const d = noise.generateKeyPair();
    const i = noise.generateKeyPair();
    const hs = testing.createHandshakeWithEphemeral({ ...kkOpts(true, d, i.publicKey), prologue: noise.prologue("kk", ...ids) }, new Uint8Array(32).fill(4));
    assert.equal(hs.remainingEphemerals, 1);
    hs.writeMessage();
    assert.equal(hs.remainingEphemerals, 0);
  });
});

describe("frozen classes and the ephemeral option (m1-noise-followup)", () => {
  const ids = ["0b5c1e0a-7f3e-4d2a-9c61-3a8f5e2d1b47", "6d2f8a14-3c9b-4e75-8a0d-f1e2c3b4a596"];
  const kk = (initiator, s, rs) => ({ pattern: "KK", initiator, prologue: pub.prologue("kk", ...ids), s, rs });

  test("the prototypes and constructors of every Noise class are frozen, in both builds", () => {
    for (const lib of [pub, noise]) {
      const d = lib.generateKeyPair();
      const i = lib.generateKeyPair();
      const dev = lib.createHandshake(kk(true, d, i.publicKey));
      const ins = lib.createHandshake({ ...kk(false, i, d.publicKey), prologue: lib.prologue("kk", ...ids) });
      ins.readMessage(dev.writeMessage());
      dev.readMessage(ins.writeMessage());
      const tr = lib.transportOf(dev);
      let err;
      try {
        lib.keyPairFromSecret(new Uint8Array(31));
      } catch (e) {
        err = e;
      }
      const targets = {
        HandshakeState: dev, SymmetricState: dev.ss, CipherState: dev.ss.cs, Transport: tr, NoiseError: err,
      };
      for (const [name, obj] of Object.entries(targets)) {
        const proto = Object.getPrototypeOf(obj);
        assert.ok(Object.isFrozen(proto), `${name}.prototype`);
        assert.ok(Object.isFrozen(proto.constructor), `${name} itself`);
        assert.throws(() => { proto.__patched = 1; }, TypeError, name);
        assert.throws(() => Object.defineProperty(proto, "toString", { value: () => "x" }), TypeError, name);
      }
      // The attack the freeze is for: swapping the ephemeral generator for a fixed key.
      const hsProto = Object.getPrototypeOf(dev);
      assert.throws(() => { hsProto.generateEphemeral = () => lib.keyPairFromSecret(new Uint8Array(32).fill(7)); }, TypeError);
      const m1 = lib.createHandshake(kk(true, d, i.publicKey)).writeMessage();
      const m2 = lib.createHandshake(kk(true, d, i.publicKey)).writeMessage();
      assert.notEqual(hex(m1), hex(m2), "still random ephemerals");
    }
  });

  test("freezing does not stop the test build from subclassing (fixed ephemerals still work there)", () => {
    const d = noise.generateKeyPair();
    const i = noise.generateKeyPair();
    const hs = testing.createHandshakeWithEphemeral({ ...kk(true, d, i.publicKey), prologue: noise.prologue("kk", ...ids) }, new Uint8Array(32).fill(4));
    assert.equal(hex(hs.writeMessage().slice(0, 32)), hex(noise.keyPairFromSecret(new Uint8Array(32).fill(4)).publicKey));
  });

  test("an option that tries to fix the ephemeral key is an error that says so; any other unknown option too", () => {
    const d = pub.generateKeyPair();
    const i = pub.generateKeyPair();
    const fixed = pub.keyPairFromSecret(new Uint8Array(32).fill(5));
    for (const key of ["e", "ephemeral", "ephemerals", "ephemeralKey", "ephemeralSecret", "Ephemeral"]) {
      for (const make of [
        (o) => pub.createHandshake(o),
        (o) => pub.sealOneWay({ s: o.s, rs: o.rs, prologue: o.prologue, [key]: fixed }, new Uint8Array(1)),
      ]) {
        let err;
        try {
          make({ ...kk(true, d, i.publicKey), [key]: fixed });
        } catch (e) {
          err = e;
        }
        assert.equal(err?.code, "INVALID", key);
        assert.match(err.message, /offers no way to fix the ephemeral key/, key);
      }
    }
    let err;
    try {
      pub.createHandshake({ ...kk(true, d, i.publicKey), debug: true });
    } catch (e) {
      err = e;
    }
    assert.equal(err?.code, "INVALID");
    assert.equal(err.message, "unknown handshake option");
    // The documented options still work.
    assert.ok(pub.createHandshake(kk(true, d, i.publicKey)));
  });
});

describe("interop: the published build (dist) against the test build (dist-test, fixed ephemerals)", () => {
  const ids = ["0b5c1e0a-7f3e-4d2a-9c61-3a8f5e2d1b47", "6d2f8a14-3c9b-4e75-8a0d-f1e2c3b4a596"];
  const dev = pub.keyPairFromSecret(new Uint8Array(32).fill(11));
  const ins = pub.keyPairFromSecret(new Uint8Array(32).fill(12));
  const psk = new Uint8Array(32).fill(13);
  // Which side comes from which build; the test build's side uses a fixed ephemeral.
  const fixedE = (n) => new Uint8Array(32).fill(n);
  const side = (build, pattern, initiator) => {
    const opts = pattern === "IKpsk2"
      ? { pattern, initiator, prologue: pub.prologue("pair", ...ids), s: initiator ? dev : ins, ...(initiator ? { rs: ins.publicKey } : {}), psk }
      : { pattern, initiator, prologue: pub.prologue("kk", ...ids), s: initiator ? dev : ins, rs: initiator ? ins.publicKey : dev.publicKey };
    return build === "pub" ? pub.createHandshake(opts) : testing.createHandshakeWithEphemeral(opts, fixedE(initiator ? 21 : 22));
  };
  const lib = (build) => (build === "pub" ? pub : noise);

  for (const pattern of ["KK", "IKpsk2"]) {
    for (const [a, b] of [["pub", "test"], ["test", "pub"]]) {
      test(`${pattern}: initiator from ${a}, responder from ${b}: payloads and transport both ways, across the rekey`, () => {
        const init = side(a, pattern, true);
        const resp = side(b, pattern, false);
        assert.equal(new TextDecoder().decode(resp.readMessage(init.writeMessage(utf8("hello")))), "hello");
        assert.equal(new TextDecoder().decode(init.readMessage(resp.writeMessage(utf8("world")))), "world");
        assert.equal(hex(init.handshakeHash ?? new Uint8Array()), hex(resp.handshakeHash ?? new Uint8Array()));
        const ti = lib(a).transportOf(init);
        const tr = lib(b).transportOf(resp);
        // 10,002 messages each way: past the rekey after the 10,000th (REKEY_EVERY).
        for (let n = 0; n < Number(pub.REKEY_EVERY) + 2; n++) {
          const up = utf8(`up-${n}`);
          assert.equal(hex(tr.decrypt(ti.encrypt(up))), hex(up));
          const down = utf8(`down-${n}`);
          assert.equal(hex(ti.decrypt(tr.encrypt(down))), hex(down));
        }
      });
    }
  }

  test("K (push): sealed by one build, opened by the other, both ways; a wrong key fails", () => {
    const opts = (use) => ({ prologue: pub.prologue("push", ...ids), s: use === "send" ? ins : dev, rs: use === "send" ? dev.publicKey : ins.publicKey });
    for (const [seal, open] of [[pub, noise], [noise, pub]]) {
      const m = seal.sealOneWay(opts("send"), utf8("push-payload"));
      assert.equal(new TextDecoder().decode(open.openOneWay(opts("recv"), m)), "push-payload");
      const wrong = { ...opts("recv"), rs: pub.generateKeyPair().publicKey };
      assert.equal(noiseCode(() => open.openOneWay(wrong, m)), "DECRYPT_FAILED");
    }
    // A fixed-ephemeral sender (test build) is opened by the published receiver.
    const fixedSender = testing.createHandshakeWithEphemeral({ pattern: "K", initiator: true, ...opts("send") }, fixedE(23));
    assert.equal(new TextDecoder().decode(pub.openOneWay(opts("recv"), fixedSender.writeMessage(utf8("fixed")))), "fixed");
  });
});

describe("destroy()", () => {
  test("zeroes the psk, the ephemeral and the symmetric state, and breaks the handshake (idempotent)", () => {
    const s = noise.generateKeyPair();
    const r = noise.generateKeyPair();
    const psk = new Uint8Array(32).fill(9);
    const hs = noise.createHandshake({ pattern: "IKpsk2", initiator: true, prologue: new Uint8Array(0), s, rs: r.publicKey, psk });
    hs.writeMessage(); // now it holds an ephemeral, a chaining key and a cipher key
    const kept = { psk: hs.psk, e: hs.e.secretKey, ck: hs.ss.ck, h: hs.ss.h };
    hs.destroy();
    for (const [k, v] of Object.entries(kept)) assert.ok(v.every((b) => b === 0), `${k} zeroed`);
    assert.equal(hs.psk, null);
    assert.equal(hs.e, null);
    assert.equal(noiseCode(() => hs.readMessage(new Uint8Array(96))), "BROKEN");
    hs.destroy();
    assert.deepEqual([...psk], new Array(32).fill(9), "the caller's psk is a copy, left alone");
    assert.ok(s.secretKey.some((b) => b !== 0), "the static key belongs to the caller: untouched");
  });

  test("a completed but not split handshake also zeroes its transport keys", () => {
    const d = noise.generateKeyPair();
    const i = noise.generateKeyPair();
    const dev = noise.createHandshake({ pattern: "KK", initiator: true, prologue: new Uint8Array(0), s: d, rs: i.publicKey });
    const ins = noise.createHandshake({ pattern: "KK", initiator: false, prologue: new Uint8Array(0), s: i, rs: d.publicKey });
    ins.readMessage(dev.writeMessage());
    dev.readMessage(ins.writeMessage());
    const keys = dev.result.map((c) => c.k);
    dev.destroy();
    assert.ok(keys.every((k) => k.every((b) => b === 0)));
    assert.equal(noiseCode(() => noise.transportOf(dev)), "BROKEN");
  });
});

describe("loading", () => {
  /** Files reachable from `entry` through static imports only (dynamic `import()` is what keeps chunks lazy). */
  function staticClosure(entry) {
    const seen = new Set();
    const visit = (file) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = fs.readFileSync(file, "utf8");
      for (const m of src.matchAll(/^\s*(?:import|export)\s[^;]*?from\s*["'](\.[^"']+)["']|^\s*import\s*["'](\.[^"']+)["']/gm)) {
        visit(path.resolve(path.dirname(file), m[1] ?? m[2]));
      }
    };
    visit(entry);
    return [...seen];
  }

  test("the CLI and the SDK never load the Noise module, @noble or the remote login code statically", () => {
    for (const entry of ["dist/cli.js", "dist/index.js"]) {
      for (const f of staticClosure(path.join(root, entry))) {
        const src = fs.readFileSync(f, "utf8");
        assert.ok(!src.includes("@noble/"), `${path.relative(root, f)} (from ${entry}) imports @noble`);
        assert.ok(!/remote\/noise/.test(src), `${path.relative(root, f)} (from ${entry}) imports the Noise module`);
        assert.ok(!src.includes("code_challenge_method"), `${path.relative(root, f)} (from ${entry}) loads the remote login code`);
      }
    }
  });
});

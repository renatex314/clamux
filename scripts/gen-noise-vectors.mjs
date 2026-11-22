// Generates test-vectors/clamux-relay-v1.json (protocol v1 §8) from the built Noise module:
//   npm run vectors   (builds dist-test/, the test build with fixed ephemerals, then runs this)
// Everything is deterministic (fixed keys, ephemerals and psk), so the test suite rebuilds the vectors and checks
// that the committed file matches. The Kotlin implementation (m0-noise-kt) consumes the same file.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const VECTORS_FILE = path.join(root, "test-vectors/clamux-relay-v1.json");

const hex = (b) => Buffer.from(b).toString("hex");
const utf8 = (s) => new TextEncoder().encode(s);
const b64u = (b) => Buffer.from(b).toString("base64url");

export async function buildVectors() {
  const noise = await import(pathToFileURL(path.join(root, "dist-test/noise.js")).href);
  const remote = await import(pathToFileURL(path.join(root, "dist-test/remote.js")).href);
  const testing = await import(pathToFileURL(path.join(root, "dist-test/noise-testing.js")).href);
  const { createHash } = await import("node:crypto");
  const secret = (label) => new Uint8Array(createHash("sha256").update(`clamux-relay/v1 test vector: ${label}`).digest());

  const ids = { instance_id: "0b5c1e0a-7f3e-4d2a-9c61-3a8f5e2d1b47", device_id: "6d2f8a14-3c9b-4e75-8a0d-f1e2c3b4a596" };
  const kp = (label) => noise.keyPairFromSecret(secret(label));
  const instance = kp("instance static");
  const device = kp("device static");
  const otherDevice = kp("other device static");
  const otherInstance = kp("other instance static");
  const psk = secret("pairing psk");
  const wrongPsk = secret("wrong pairing psk");

  // Payloads from protocol v1 §4 and §6.
  const pushJson = JSON.stringify({ v: 1, seq: 1, ts: 1795000000, kind: "done", session: "api", group: null });
  const P = {
    pair: [utf8(JSON.stringify({ v: 1, label: "Pixel 8", platform: "android" })), utf8(JSON.stringify({ v: 1, ok: true, label: "mac-trabalho" }))],
    kk: [utf8(JSON.stringify({ v: 1 })), utf8(JSON.stringify({ v: 1, caps: ["rpc1"] }))],
    push: [utf8(pushJson.padEnd(256, " "))],
  };
  const T = {
    initiator: [utf8('{"id":1,"op":"list","args":{}}'), utf8('{"id":2,"op":"groups","args":{}}')],
    responder: [utf8('{"id":1,"ok":true,"result":[]}'), utf8('{"id":2,"ok":true,"result":[]}')],
  };

  // Who is who (protocol v1 §1): the device initiates pair and kk; the instance initiates push.
  const SPECS = {
    pair: { pattern: "IKpsk2", use: "pair", initiator: "device" },
    kk: { pattern: "KK", use: "kk", initiator: "device" },
    push: { pattern: "K", use: "push", initiator: "instance" },
  };
  const statics = { device, instance };
  const eph = (hs, role) => secret(`${hs} ${role} ephemeral`);

  /** The options of one side; `o` overrides fields for the negative cases. */
  function sideOpts(name, role, o = {}) {
    const spec = SPECS[name];
    const isInit = spec.initiator === role;
    const peer = role === "device" ? "instance" : "device";
    const pre = spec.pattern !== "IKpsk2" || isInit; // IK: only the initiator knows the peer's static in advance
    const opts = {
      pattern: spec.pattern,
      initiator: isInit,
      prologue: o.prologue ?? noise.prologue(spec.use, ids.instance_id, ids.device_id),
      s: o.s ?? statics[role],
    };
    if (pre) opts.rs = o.rs ?? statics[peer].publicKey;
    if (spec.pattern === "IKpsk2") opts.psk = o.psk ?? psk;
    return opts;
  }
  const side = (name, role, o = {}) => testing.createHandshakeWithEphemeral(sideOpts(name, role, o), o.eph ?? eph(name, role));

  const handshakes = [];
  const transports = {};
  for (const [name, spec] of Object.entries(SPECS)) {
    const responderRole = spec.initiator === "device" ? "instance" : "device";
    const init = side(name, spec.initiator);
    const resp = side(name, responderRole);
    const messages = [];
    P[name].forEach((payload, i) => {
      const [w, r, from] = i % 2 === 0 ? [init, resp, spec.initiator] : [resp, init, responderRole];
      const ciphertext = w.writeMessage(payload);
      const back = r.readMessage(ciphertext);
      if (hex(back) !== hex(payload)) throw new Error(`${name}: payload mismatch`);
      messages.push({ from, payload: hex(payload), payload_utf8: new TextDecoder().decode(payload), ciphertext: hex(ciphertext) });
    });
    if (hex(init.handshakeHash) !== hex(resp.handshakeHash)) throw new Error(`${name}: handshake hash mismatch`);
    const ti = noise.transportOf(init);
    const tr = noise.transportOf(resp);
    transports[name] = { ti, tr };
    const transport = [];
    const sendT = (t, peerT, from, payload, n) => {
      const ciphertext = t.encrypt(payload);
      if (hex(peerT.decrypt(ciphertext)) !== hex(payload)) throw new Error(`${name}: transport mismatch`);
      transport.push({ from, n, payload: hex(payload), ciphertext: hex(ciphertext) });
    };
    if (spec.pattern === "K") {
      T.initiator.forEach((p, n) => sendT(ti, tr, spec.initiator, p, n));
    } else {
      for (let n = 0; n < 2; n++) {
        sendT(ti, tr, spec.initiator, T.initiator[n], n);
        sendT(tr, ti, responderRole, T.responder[n], n);
      }
    }
    const s = (role) => statics[role];
    handshakes.push({
      name,
      protocol_name: noise.protocolName(spec.pattern),
      use: spec.use,
      prologue: hex(sideOpts(name, "device").prologue),
      initiator: spec.initiator,
      responder: responderRole,
      initiator_static_secret: hex(s(spec.initiator).secretKey),
      initiator_static_public: hex(s(spec.initiator).publicKey),
      initiator_ephemeral_secret: hex(eph(name, spec.initiator)),
      responder_static_secret: hex(s(responderRole).secretKey),
      responder_static_public: hex(s(responderRole).publicKey),
      responder_ephemeral_secret: spec.pattern === "K" ? null : hex(eph(name, responderRole)),
      psk: spec.pattern === "IKpsk2" ? hex(psk) : null,
      pre_messages: spec.pattern === "IKpsk2" ? "responder static known to the initiator" : "both statics known to both sides",
      messages,
      handshake_hash: hex(init.handshakeHash),
      transport,
      ...(name === "pair" ? { note: "protocol v1 discards the pairing channel after msg2; transport is here only to cross-check split()" } : {}),
      ...(name === "push" ? { note: "one-way pattern: only the initiator (instance) can send transport messages" } : {}),
    });
  }

  // Rekey (protocol v1 §4): after the 10,000th message a CipherState rekeys, so n = 10000 uses the new key.
  const { ti, tr } = (() => {
    const init = side("kk", "device");
    const resp = side("kk", "instance");
    resp.readMessage(init.writeMessage(P.kk[0]));
    init.readMessage(resp.writeMessage(P.kk[1]));
    return { ti: noise.transportOf(init), tr: noise.transportOf(resp) };
  })();
  const rekey = [];
  for (let n = 0; n <= 10_001; n++) {
    const payload = utf8(`rekey-test-${n}`);
    const ct = ti.encrypt(payload);
    if (hex(tr.decrypt(ct)) !== hex(payload)) throw new Error("rekey mismatch");
    if (n === 0 || n >= 9_999) rekey.push({ n, payload: hex(payload), ciphertext: hex(ct) });
  }

  // Negative cases: the reader is set up as in `handshakes[name]` (plus `reader_overrides`), runs `steps` in order,
  // and step `fail_at` must throw; every earlier step must succeed. "write" uses that position's standard payload.
  const wrongPrologue = noise.prologue("pair", ids.device_id, ids.instance_id); // ids swapped
  const msg = (name, role, o, upTo) => {
    // The first `upTo` handshake messages as produced by a misconfigured `role` talking to a correct peer.
    const spec = SPECS[name];
    const responderRole = spec.initiator === "device" ? "instance" : "device";
    const bad = side(name, role, o);
    const good = side(name, role === spec.initiator ? responderRole : spec.initiator);
    const [init, resp] = role === spec.initiator ? [bad, good] : [good, bad];
    const out = [];
    for (let i = 0; i < upTo; i++) {
      const [w, r] = i % 2 === 0 ? [init, resp] : [resp, init];
      const ct = w.writeMessage(P[name][i]);
      out.push(ct);
      if (i < upTo - 1) r.readMessage(ct);
    }
    return out.map(hex);
  };
  const std = Object.fromEntries(handshakes.map((h) => [h.name, h]));
  const flipLast = (h) => h.slice(0, -2) + (Number.parseInt(h.slice(-2), 16) ^ 1).toString(16).padStart(2, "0");
  const kkT = std.kk.transport.filter((t) => t.from === "device");
  const negative = [
    {
      name: "kk_wrong_pinned_device_key",
      description: "the instance has another device's key pinned; the real device's msg1 must be rejected",
      handshake: "kk", reader: "instance", reader_overrides: { rs: hex(otherDevice.publicKey) },
      steps: [{ op: "read", message: std.kk.messages[0].ciphertext }], fail_at: 0,
    },
    {
      name: "kk_impostor_device",
      description: "a device with an unpaired static key sends msg1 to the instance, which has the real device pinned",
      handshake: "kk", reader: "instance", reader_overrides: {},
      steps: [{ op: "read", message: msg("kk", "device", { s: otherDevice }, 1)[0] }], fail_at: 0,
    },
    {
      name: "kk_device_pins_other_instance_key",
      description: "the device has another instance's key pinned; the real instance must reject its msg1",
      handshake: "kk", reader: "instance", reader_overrides: {},
      steps: [{ op: "read", message: msg("kk", "device", { rs: otherInstance.publicKey }, 1)[0] }], fail_at: 0,
    },
    {
      name: "kk_msg2_from_other_handshake",
      description: "a genuine msg2, but answering a msg1 with another ephemeral (replayed from an earlier connection)",
      handshake: "kk", reader: "device", reader_overrides: {},
      steps: [{ op: "write" }, { op: "read", message: msg("kk", "device", { eph: secret("kk device ephemeral, earlier connection") }, 2)[1] }], fail_at: 1,
    },
    {
      name: "pair_wrong_psk",
      description: "the instance answers with a different psk (QR not seen); the device must reject msg2",
      handshake: "pair", reader: "device", reader_overrides: {},
      steps: [{ op: "write" }, { op: "read", message: msg("pair", "instance", { psk: wrongPsk }, 2)[1] }], fail_at: 1,
    },
    {
      name: "pair_prologue_swapped_ids",
      description: "msg1 built with instance_id and device_id swapped in the prologue",
      handshake: "pair", reader: "instance", reader_overrides: {},
      steps: [{ op: "read", message: msg("pair", "device", { prologue: wrongPrologue }, 1)[0] }], fail_at: 0,
    },
    {
      name: "kk_prologue_other_use",
      description: "a pairing-use prologue on a kk handshake",
      handshake: "kk", reader: "instance", reader_overrides: {},
      steps: [{ op: "read", message: msg("kk", "device", { prologue: noise.prologue("pair", ids.instance_id, ids.device_id) }, 1)[0] }], fail_at: 0,
    },
    {
      name: "push_from_other_instance",
      description: "a push sealed by an instance the device is not paired with",
      handshake: "push", reader: "device", reader_overrides: {},
      steps: [{ op: "read", message: msg("push", "instance", { s: otherInstance }, 1)[0] }], fail_at: 0,
    },
    {
      name: "pair_msg1_tampered_tag",
      description: "last byte of msg1 (inside the payload tag) flipped",
      handshake: "pair", reader: "instance", reader_overrides: {},
      steps: [{ op: "read", message: flipLast(std.pair.messages[0].ciphertext) }], fail_at: 0,
    },
    {
      name: "kk_msg2_truncated",
      description: "msg2 missing its last byte",
      handshake: "kk", reader: "device", reader_overrides: {},
      steps: [{ op: "write" }, { op: "read", message: std.kk.messages[1].ciphertext.slice(0, -2) }], fail_at: 1,
    },
    {
      name: "kk_transport_replayed",
      description: "the device's first transport message delivered twice (repeated nonce)",
      handshake: "kk", reader: "instance", reader_overrides: {},
      steps: [
        { op: "read", message: std.kk.messages[0].ciphertext }, { op: "write" },
        { op: "read_transport", message: kkT[0].ciphertext }, { op: "read_transport", message: kkT[0].ciphertext },
      ],
      fail_at: 3,
    },
    {
      name: "kk_transport_reordered",
      description: "the device's second transport message delivered first",
      handshake: "kk", reader: "instance", reader_overrides: {},
      steps: [{ op: "read", message: std.kk.messages[0].ciphertext }, { op: "write" }, { op: "read_transport", message: kkT[1].ciphertext }],
      fail_at: 2,
    },
    {
      name: "kk_transport_tampered",
      description: "the device's first transport message with its last byte flipped",
      handshake: "kk", reader: "instance", reader_overrides: {},
      steps: [{ op: "read", message: std.kk.messages[0].ciphertext }, { op: "write" }, { op: "read_transport", message: flipLast(kkT[0].ciphertext) }],
      fail_at: 2,
    },
    {
      name: "kk_transport_shorter_than_tag",
      description: "a transport message of 15 bytes",
      handshake: "kk", reader: "instance", reader_overrides: {},
      steps: [{ op: "read", message: std.kk.messages[0].ciphertext }, { op: "write" }, { op: "read_transport", message: kkT[0].ciphertext.slice(0, 30) }],
      fail_at: 2,
    },
  ];

  return {
    description: "clamux-relay protocol v1 test vectors (protocol v1 §8). Hex everywhere. Generated by scripts/gen-noise-vectors.mjs; do not edit by hand.",
    protocol: "clamux-relay/v1",
    noise_revision: 34,
    ids,
    keys: {
      instance_static_secret: hex(instance.secretKey), instance_static_public: hex(instance.publicKey),
      device_static_secret: hex(device.secretKey), device_static_public: hex(device.publicKey),
      other_device_static_public: hex(otherDevice.publicKey), other_instance_static_public: hex(otherInstance.publicKey),
      psk: hex(psk),
    },
    handshakes,
    rekey: {
      description: "kk, device to instance: messages n = 0..10001 with payload utf8('rekey-test-<n>'); after the 10,000th message (n = 9999) each side rekeys its CipherState, so n >= 10000 uses REKEY(k).",
      handshake: "kk",
      messages: rekey,
    },
    negative,
    // Protocol v1 §0.3: the nonce the Google sign-in carries for an account deletion. The app and the clamux both
    // compute it; the relay checks it. Inputs are ASCII strings; output is base64url.
    delete_account_nonce: [
      { account_id: "11111111-2222-4333-8444-555555555555", challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
      { account_id: ids.instance_id, challenge: b64u(secret("deletion challenge")) },
    ].map((c) => ({ ...c, nonce: remote.deleteNonce(c.account_id, c.challenge) })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const v = await buildVectors();
  fs.mkdirSync(path.dirname(VECTORS_FILE), { recursive: true });
  fs.writeFileSync(VECTORS_FILE, JSON.stringify(v, null, 2) + "\n");
  console.log(`wrote ${path.relative(root, VECTORS_FILE)}`);
}

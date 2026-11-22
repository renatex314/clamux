// `clamux remote pair | devices | instances | enable/disable` against a fake relay (protocol v1 §2, §3.1, §3.2, §4;
// ADR 0004), with fake phones speaking IKpsk2/KK through the test build of this repo's Noise. `pair` runs in a real
// pty (it needs a terminal); the QR it draws is decoded (jsQR) to get what a phone would scan. Autostart is tested
// through its plan with a fake command runner: nothing is installed on this machine. Everything under a temp HOME.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import jsQR from "jsqr";
import * as pty from "node-pty";
import { WebSocket, WebSocketServer } from "ws";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(process.platform === "win32" ? path.join(process.env.TEMP, "clxp-") : "/tmp/clxp-");
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
const fake = path.join(root, "test/fake-claude.mjs");
fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.CLAMUX_CLI = path.join(root, "dist/cli.js");

const { Clamux } = await import("../dist/index.js");
const internals = await import("../dist-test/remote.js");
const noise = await import("../dist-test/noise.js");
const linkDir = path.join(tmp, ".clamux", "link");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (b) => Buffer.from(b).toString("base64url");
const enc = new TextEncoder();
const dec = new TextDecoder();
const POSIX = process.platform !== "win32";
const uuidHex = (id) => Buffer.from(id.replace(/-/g, ""), "hex");
const uuidOf = (b) => {
  const h = Buffer.from(b).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
async function until(pred, ms = 8000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const within = (p, ms, what) =>
  Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms).unref())]);

// ---- fake relay ----
const ACCESS = `at-${crypto.randomBytes(16).toString("hex")}`;
const REFRESH = `rt_${crypto.randomBytes(24).toString("base64url")}`;
const relay = {
  lease: null,
  windowTtlMs: 5 * 60_000,
  window: null, // {id, expiresAt, claimedBy, closed}
  windowsOpened: 0, windowDeletes: 0,
  registered: new Map(), // deviceId -> b64u static key the device logged in with
  paired: new Set(),
  confirms: [], pairingDeletes: [], deviceDeletes: [], releases: [],
  link: null, devices: new Map(), // deviceId -> {ws, mode}
  instances: [],
  events: [], // order of what reached the relay: ["frame", deviceId] from phones, ["confirm", deviceId]
};
const json = (res, status, obj, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(obj === undefined ? "" : JSON.stringify(obj));
};
const control = (ws, obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));
const windowOpen = () => relay.window && !relay.window.closed && Date.parse(relay.window.expiresAt) > Date.now();
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  if (req.headers.authorization !== `Bearer ${ACCESS}`) return json(res, 401, { error: "unauthorized" });
  const j = body ? JSON.parse(body) : {};
  const u = new URL(req.url, "http://x");
  const route = `${req.method} ${u.pathname}`;
  if (route === "POST /v1/instances/me/lease") {
    relay.lease = { runId: j.runId, expiresAt: new Date(Date.now() + 900_000).toISOString() };
    return json(res, 200, { ...relay.lease, ttlSeconds: 900, renewAfterSeconds: 300, renewed: false });
  }
  if (route === "DELETE /v1/instances/me/lease") {
    if (relay.lease?.runId === j.runId) relay.lease = null;
    res.writeHead(204);
    return res.end();
  }
  if (route === "POST /v1/instances/me/pairing-window") {
    relay.windowsOpened++;
    relay.window = { id: crypto.randomUUID(), expiresAt: new Date(Date.now() + relay.windowTtlMs).toISOString(), claimedBy: null, closed: false };
    return json(res, 201, { windowId: relay.window.id, expiresAt: relay.window.expiresAt });
  }
  if (route === "DELETE /v1/instances/me/pairing-window") {
    relay.windowDeletes++;
    if (relay.deleteDelayMs) await new Promise((r) => setTimeout(r, relay.deleteDelayMs));
    if (relay.window) relay.window.closed = true;
    for (const [, d] of relay.devices) if (d.mode === "pair") d.ws.close(4411);
    res.writeHead(204);
    return res.end();
  }
  if (route === "POST /v1/pairings") {
    relay.confirms.push(j);
    relay.events.push(["confirm", j.deviceId]);
    const w = relay.window;
    if (!w || w.id !== j.windowId || !windowOpen()) return json(res, 409, { error: "window_expired" });
    if (w.claimedBy !== j.deviceId) return json(res, 409, { error: "window_unclaimed" });
    if (relay.registered.get(j.deviceId) !== j.devicePublicKey) {
      w.closed = true; // burnt (ADR 0004 §1)
      return json(res, 409, { error: "device_key_mismatch" });
    }
    relay.paired.add(j.deviceId);
    w.closed = true;
    const d = relay.devices.get(j.deviceId);
    if (d?.mode === "pair") {
      control(d.ws, { t: "bye", reason: "paired" });
      d.ws.close(1000);
    }
    return json(res, 201, { instanceId: instanceId(), deviceId: j.deviceId, pairedAt: new Date().toISOString() });
  }
  if (route === "GET /v1/devices") {
    return json(res, 200, { devices: [...relay.paired].map((id) => ({ id, platform: "android", pairedAt: new Date().toISOString(), lastSeenAt: null })) });
  }
  let m;
  if (req.method === "DELETE" && (m = /^\/v1\/pairings\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/.exec(u.pathname))) {
    relay.pairingDeletes.push([m[1], m[2]]);
    if (!relay.paired.delete(m[2])) return json(res, 404, { error: "not_found" });
    relay.devices.get(m[2])?.ws.close(4401);
    res.writeHead(204);
    return res.end();
  }
  if (req.method === "DELETE" && (m = /^\/v1\/devices\/([0-9a-f-]{36})$/.exec(u.pathname))) {
    relay.deviceDeletes.push(m[1]);
    relay.paired.delete(m[1]);
    res.writeHead(204);
    return res.end();
  }
  if (route === "GET /v1/instances") return json(res, 200, { instances: relay.instances });
  if (req.method === "DELETE" && (m = /^\/v1\/instances\/([0-9a-f-]{36})\/lease$/.exec(u.pathname))) {
    relay.releases.push(m[1]);
    const inst = relay.instances.find((i) => i.id === m[1]);
    if (!inst) return json(res, 404, { error: "not_found" });
    if (inst.self) return json(res, 409, { error: "use_takeover" });
    if (inst.limit) return json(res, 429, { error: "takeover_limit", limit: 3 }, { "retry-after": "3600" });
    if (inst.blocked) return json(res, 409, { error: "run_blocked" }, { "retry-after": "600" });
    inst.online = false;
    res.writeHead(204);
    return res.end();
  }
  json(res, 404, { error: "not_found" });
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 + 65535 });
server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url, "http://x");
  const auth = req.headers.authorization ?? "";
  const mode = u.searchParams.get("mode");
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (mode === "link") {
      if (auth !== `Bearer ${ACCESS}` || relay.lease?.runId !== u.searchParams.get("run")) return ws.close(4409);
      relay.link?.close(4410);
      relay.link = ws;
      for (const [id, d] of relay.devices) {
        control(ws, { t: "peer", state: "up", device: id, mode: d.mode });
        control(d.ws, { t: "peer", state: "up" });
      }
      ws.on("message", (data, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.from(data);
        const d = relay.devices.get(uuidOf(buf.subarray(0, 16)));
        if (d) d.ws.send(buf.subarray(16), { binary: true });
      });
      ws.on("close", () => {
        if (relay.link !== ws) return;
        relay.link = null;
        for (const d of relay.devices.values()) control(d.ws, { t: "peer", state: "down" });
      });
      return;
    }
    const id = /^Bearer dev-(.+)$/.exec(auth)?.[1];
    if (!id) return ws.close(4401);
    if (mode === "device" && !relay.paired.has(id)) return ws.close(4403);
    if (mode === "pair") {
      if (!windowOpen() || (relay.window.claimedBy && relay.window.claimedBy !== id)) return ws.close(4411);
      relay.window.claimedBy = id;
    }
    relay.devices.get(id)?.ws.close(4410);
    const entry = { ws, mode };
    relay.devices.set(id, entry);
    if (relay.link) {
      control(relay.link, { t: "peer", state: "up", device: id, mode });
      control(ws, { t: "peer", state: "up" });
    }
    ws.on("message", (data, isBinary) => {
      if (!isBinary) return;
      relay.events.push(["frame", id]);
      if (relay.link) relay.link.send(Buffer.concat([uuidHex(id), Buffer.from(data)]), { binary: true });
    });
    ws.on("close", () => {
      if (relay.devices.get(id) !== entry) return;
      relay.devices.delete(id);
      if (relay.link) control(relay.link, { t: "peer", state: "down", device: id });
    });
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const relayUrl = `http://127.0.0.1:${server.address().port}`;

// ---- this instance ----
const { identity } = internals.loadOrCreateIdentity(linkDir);
const instanceId = () => identity.clientId;
internals.saveSession(linkDir, relayUrl, {
  accountId: "11111111-2222-4333-8444-555555555555", accessToken: ACCESS,
  accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshToken: REFRESH,
  refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
});
const pinnedFile = path.join(linkDir, "devices.json");
const pinnedIds = () => (fs.existsSync(pinnedFile) ? JSON.parse(fs.readFileSync(pinnedFile, "utf8")).devices.map((d) => d.deviceId) : []);

/** A phone. `pairWith(qr)` does IKpsk2 over mode=pair; `connectKk()` then talks RPC over KK. */
class Phone {
  constructor({ registerKey } = {}) {
    this.id = crypto.randomUUID();
    this.kp = noise.generateKeyPair();
    relay.registered.set(this.id, b64u(registerKey ?? this.kp.publicKey));
    this.msg2 = null;
    this.error = null;
    this.transport = null;
    this.pending = new Map();
    this.nextId = 1;
  }
  open(mode) {
    const ws = new WebSocket(`${relayUrl.replace("http", "ws")}/v1/connect?mode=${mode}&instance=${instanceId()}`, { headers: { authorization: `Bearer dev-${this.id}` } });
    ws.on("close", (code) => (this.closeCode = code));
    this.ws = ws;
    return ws;
  }
  /**
   * Scans `qr` (the decoded pairing link) and pairs; `psk` overrides the scanned one (a phone that did not see the
   * QR). After msg2 it sends the ack (protocol v1 §4): `ack` = "ok" | "none" | "malformed"; with the wrong psk it
   * cannot read msg2 and sends garbage where the ack would go.
   */
  pairWith(qr, { psk, label = "Pixel 8", ack = "ok" } = {}) {
    const u = new URL(qr);
    const k = Buffer.from(u.searchParams.get("k"), "base64url");
    const s = psk ?? Buffer.from(u.searchParams.get("s"), "base64url");
    const ws = this.open("pair");
    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        if (JSON.parse(String(data)).t !== "peer" || this.hs) return;
        this.hs = noise.createHandshake({ pattern: "IKpsk2", initiator: true, prologue: noise.prologue("pair", u.searchParams.get("i"), this.id), s: this.kp, rs: k, psk: s });
        ws.send(this.hs.writeMessage(enc.encode(JSON.stringify({ v: 1, label, platform: "android" }))), { binary: true });
        return;
      }
      if (this.msg2 || this.error) return;
      try {
        this.msg2 = JSON.parse(dec.decode(this.hs.readMessage(new Uint8Array(data))));
      } catch (e) {
        this.error = e.code ?? String(e);
        ws.send(crypto.randomBytes(48), { binary: true }); // what a phone without the psk could send
        return;
      }
      const t = noise.transportOf(this.hs);
      if (ack === "ok") ws.send(t.encrypt(enc.encode(JSON.stringify({ v: 1, ack: true }))), { binary: true });
      else if (ack === "malformed") ws.send(t.encrypt(enc.encode(JSON.stringify({ v: 1, ack: true, extra: 1 }))), { binary: true });
    });
  }
  connectKk() {
    const ws = this.open("device");
    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        if (JSON.parse(String(data)).state !== "up") return;
        this.hs = noise.createHandshake({ pattern: "KK", initiator: true, prologue: noise.prologue("kk", instanceId(), this.id), s: this.kp, rs: identity.keyPair.publicKey });
        this.transport = null;
        ws.send(this.hs.writeMessage(enc.encode(JSON.stringify({ v: 1 }))), { binary: true });
        return;
      }
      if (!this.transport) {
        this.hs.readMessage(new Uint8Array(data));
        this.transport = noise.transportOf(this.hs);
        return;
      }
      const msg = JSON.parse(dec.decode(this.transport.decrypt(new Uint8Array(data))));
      this.pending.get(msg.id)?.(msg);
    });
    return until(() => this.transport, 8000, "KK channel");
  }
  rpc(op, args, timeoutMs = 4000) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), timeoutMs);
      this.pending.set(id, (m) => (clearTimeout(t), resolve(m)));
      this.ws.send(this.transport.encrypt(enc.encode(JSON.stringify({ id, op, args }))), { binary: true });
    });
  }
}

// ---- processes ----
const ENV = {
  PATH: process.env.PATH, HOME: tmp, USERPROFILE: tmp, TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8",
  TERM: "xterm-256color", CLAMUX_RELAY_URL: relayUrl, CLAMUX_GOOGLE_CLIENT_ID: "test-client",
};
const outputs = [];
const children = [];
let qaLink = null;
function startLink() {
  const p = spawn(process.execPath, [path.join(root, "dist/cli.js"), "remote", "link", "run"], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
  const h = { p, out: "", code: undefined };
  children.push(h);
  p.stdout.on("data", (d) => (h.out += d));
  p.stderr.on("data", (d) => (h.out += d));
  h.exited = new Promise((r) => p.on("close", (c) => ((h.code = c), outputs.push(h.out), r(c))));
  h.waitFor = (re, ms = 8000) => until(() => re.test(h.out), ms, String(re));
  return h;
}
function cli(args, { env = ENV, ms = 15_000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(root, "dist/cli.js"), "remote", ...args], { env });
    let out = "";
    let err = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), ms);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => (clearTimeout(timer), outputs.push(out, err), resolve({ code, out, err })));
  });
}
/** `clamux remote pair` in a pty. `onPrompt(out)` is called when it asks to confirm. */
function pairInPty(args = []) {
  const term = pty.spawn(process.execPath, [path.join(root, "dist/cli.js"), "remote", "pair", ...args], { env: ENV, cols: 120, rows: 60, cwd: tmp });
  const h = { term, out: "", code: undefined };
  term.onData((d) => (h.out += d));
  h.exited = new Promise((r) => term.onExit(({ exitCode }) => ((h.code = exitCode), outputs.push(h.out), r(exitCode))));
  h.waitFor = (re, ms = 10_000) => until(() => re.test(h.out), ms, String(re));
  setTimeout(() => term.kill(), 60_000).unref();
  return h;
}
/** Decodes the QR that `pair` drew (half-block characters, two modules per character). */
function decodeQr(out) {
  const text = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
  const start = text.indexOf("Scan this code");
  const end = text.indexOf("This computer's key:");
  const lines = text.slice(start, end).split("\n").slice(1).filter((l) => /[█▀▄]/.test(l));
  const w = Math.max(...lines.map((l) => [...l].length));
  const h = lines.length * 2;
  const S = 4;
  const img = new Uint8ClampedArray(w * S * h * S * 4).fill(255);
  lines.forEach((line, row) => {
    [...line].forEach((ch, col) => {
      const top = ch === "█" || ch === "▀";
      const bottom = ch === "█" || ch === "▄";
      for (const [y, dark] of [[row * 2, top], [row * 2 + 1, bottom]]) {
        if (!dark) continue;
        for (let dy = 0; dy < S; dy++) for (let dx = 0; dx < S; dx++) {
          const i = ((y * S + dy) * w * S + (col * S + dx)) * 4;
          img[i] = img[i + 1] = img[i + 2] = 0;
        }
      }
    });
  });
  return jsQR(img, w * S, h * S, { inversionAttempts: "attemptBoth" })?.data ?? null;
}

describe("clamux remote pair / devices / instances / autostart", { timeout: 240_000 }, () => {
  const cx = new Clamux();
  let link;

  before(async () => {
    await cx.create("s1", { dir: tmp });
    await cx.waitForIdle("s1", { timeoutMs: 8000 });
  });
  after(async () => {
    for (const h of children) if (h.code === undefined) h.p.kill("SIGKILL");
    await cli(["link", "stop"]).catch(() => {});
    for (const s of cx.list().filter((x) => x.live)) await cx.kill(s.name).catch(() => {});
    for (const d of relay.devices.values()) d.ws.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("pair refuses to run inside a clamux session, and without a terminal", async () => {
    const r = await cli(["pair", "--show-link"], { env: { ...ENV, CLAMUX_NAME: "some-session" } });
    assert.ok(!/clamux:\/\/pair/.test(r.out + r.err), "--show-link does not get around the refusal");
    assert.equal(r.code, 1);
    assert.match(r.err, /does not run inside a clamux session: .*read_screen.*normal terminal/);
    assert.equal(relay.windowsOpened, 0);
    const n = await cli(["pair"]);
    assert.equal(n.code, 1);
    assert.match(n.err, /needs an interactive terminal/);
  });

  test("pairing URL and fingerprint (protocol v1 §2)", () => {
    const url = internals.pairingUrl(identity.clientId, identity.keyPair.publicKey, new Uint8Array(32).fill(7), "https://relay.example.com/x?y");
    const u = new URL(url);
    assert.equal(u.protocol, "clamux:");
    assert.deepEqual([...u.searchParams.keys()], ["v", "i", "k", "s", "r"]);
    assert.equal(u.searchParams.get("r"), "https://relay.example.com/x?y");
    assert.ok(url.includes("r=https%3A%2F%2Frelay.example.com%2Fx%3Fy"));
    assert.equal(b64u(new Uint8Array(32).fill(7)), u.searchParams.get("s"));
    const fp = internals.fingerprint(identity.keyPair.publicKey);
    assert.match(fp, /^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);
    assert.equal(fp.replace(/ /g, ""), crypto.createHash("sha256").update(identity.keyPair.publicKey).digest("hex").slice(0, 16));
  });

  test("pair end to end with a running link: QR, prompt, msg2, confirmation with the pinned key, pin", async () => {
    link = startLink();
    await link.waitFor(/link: online/);
    const phone = new Phone();
    const p = pairInPty();
    await p.waitFor(/Waiting for the phone/);
    const qr = decodeQr(p.out);
    assert.ok(qr?.startsWith("clamux://pair?v=1&"), String(qr));
    const u = new URL(qr);
    assert.equal(u.searchParams.get("i"), identity.clientId);
    assert.equal(u.searchParams.get("k"), b64u(identity.keyPair.publicKey));
    assert.equal(u.searchParams.get("r"), relayUrl);
    assert.equal(Buffer.from(u.searchParams.get("s"), "base64url").length, 32);
    assert.ok(!p.out.includes(u.searchParams.get("s")), "the psk is never printed as text");
    assert.ok(p.out.includes(internals.fingerprint(identity.keyPair.publicKey)));
    phone.pairWith(qr);
    await p.waitFor(/Pair "Pixel 8" \(android, key [0-9a-f ]{19}\)\? \[y\/N\]/);
    assert.ok(p.out.includes(internals.fingerprint(phone.kp.publicKey)));
    p.term.write("y\r");
    assert.equal(await within(p.exited, 15_000, "pair to exit"), 0);
    assert.match(p.out, /Paired with "/);
    assert.equal(phone.error, null);
    assert.equal(phone.msg2?.ok, true);
    assert.equal(phone.msg2?.v, 1);
    const c = relay.confirms.at(-1);
    assert.deepEqual(c, { deviceId: phone.id, windowId: relay.window.id, devicePublicKey: b64u(phone.kp.publicKey) });
    // The order the relay saw: msg1, then the ack (the phone's 2nd frame), and only then the confirmation.
    const mine = relay.events.filter(([, id]) => id === phone.id).map(([e]) => e);
    assert.deepEqual(mine, ["frame", "frame", "confirm"]);
    assert.ok(relay.paired.has(phone.id));
    assert.ok(pinnedIds().includes(phone.id));
    if (POSIX) assert.equal((fs.statSync(pinnedFile).mode & 0o777).toString(8), "600");
    // The phone now talks KK and RPC; groups carry their dir (Android request).
    cx.setGroup("g1", { dir: tmp });
    await phone.connectKk();
    const g = await phone.rpc("groups", {});
    assert.deepEqual(g.result, [{ name: "g1", dir: tmp, sessions: [] }]);
    this_phone = phone;
  });

  let this_phone;

  test("devices lists it; revoke unpins first, closes the open channel at once, then tells the relay", async () => {
    const list = await cli(["devices"]);
    assert.equal(list.code, 0, list.err);
    assert.match(list.out, new RegExp(`${this_phone.id}  Pixel 8  paired, key ${internals.fingerprint(this_phone.kp.publicKey)}`));
    assert.equal((await this_phone.rpc("list", {})).ok, true);
    const r = await cli(["devices", "revoke", this_phone.id]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Its open connection was closed/);
    await link.waitFor(new RegExp(`channel closed after a local revocation \\(device ${this_phone.id}\\)`));
    assert.ok(!pinnedIds().includes(this_phone.id));
    assert.deepEqual(relay.pairingDeletes.at(-1), [identity.clientId, this_phone.id]);
    assert.equal(await this_phone.rpc("list", {}, 600), null);
    const again = await cli(["devices", "revoke", this_phone.id]);
    assert.equal(again.code, 1);
    assert.match(again.err, /no paired phone/);
  });

  test("devices revoke --everywhere revokes the phone for the whole account", async () => {
    const id = crypto.randomUUID();
    relay.paired.add(id);
    const r = await cli(["devices", "revoke", id, "--everywhere"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(relay.deviceDeletes.at(-1), id);
  });

  test("refused: no msg2, nothing pinned, the window is closed", async () => {
    const phone = new Phone();
    const p = pairInPty();
    await p.waitFor(/Waiting for the phone/);
    phone.pairWith(decodeQr(p.out));
    await p.waitFor(/\[y\/N\]/);
    const deletes = relay.windowDeletes;
    p.term.write("n\r");
    assert.equal(await within(p.exited, 15_000, "pair to exit"), 1);
    assert.match(p.out, /Not paired\./);
    await sleep(300);
    assert.equal(phone.msg2, null);
    assert.ok(!pinnedIds().includes(phone.id));
    assert.ok(!relay.paired.has(phone.id));
    assert.equal(relay.windowDeletes, deletes + 1);
  });

  test("no answer before the window ends: timeout, no msg2, window closed", async () => {
    relay.windowTtlMs = 2500;
    const phone = new Phone();
    const p = pairInPty();
    await p.waitFor(/Waiting for the phone/);
    phone.pairWith(decodeQr(p.out));
    await p.waitFor(/\[y\/N\]/);
    assert.equal(await within(p.exited, 15_000, "pair to exit"), 1);
    assert.match(p.out, /No answer in time|No phone paired in time/);
    assert.equal(phone.msg2, null);
    assert.ok(!pinnedIds().includes(phone.id));
    relay.windowTtlMs = 5 * 60_000;
  });

  /** Pairs with a misbehaving phone, the user says yes; nothing may be confirmed or pinned. */
  async function refusedAfterYes(opts, ms = 15_000) {
    const phone = new Phone();
    const confirms = relay.confirms.length;
    const p = pairInPty();
    await p.waitFor(/Waiting for the phone/);
    phone.pairWith(decodeQr(p.out), opts);
    await p.waitFor(/\[y\/N\]/);
    p.term.write("y\r");
    assert.equal(await within(p.exited, ms, "pair to exit"), 1);
    assert.match(p.out, /did not prove it saw the QR code/);
    assert.equal(relay.confirms.length, confirms, "no POST /v1/pairings");
    assert.ok(!pinnedIds().includes(phone.id));
    assert.ok(!relay.paired.has(phone.id));
    return phone;
  }

  test("wrong psk: the instance cannot decrypt the ack, so nothing is confirmed or pinned", async () => {
    const phone = await refusedAfterYes({ psk: crypto.randomBytes(32) });
    assert.equal(phone.msg2, null); // and the phone could not read msg2 either
    await link.waitFor(/pairing ack invalid/);
  });

  test("a malformed ack: nothing confirmed or pinned", async () => {
    const phone = await refusedAfterYes({ ack: "malformed" });
    assert.equal(phone.msg2?.ok, true);
  });

  test("no ack within 30 s: nothing confirmed or pinned", async () => {
    await refusedAfterYes({ ack: "none" }, 45_000);
  });

  test("the relay refuses a key that is not the phone's registered one: not pinned (ADR 0004)", async () => {
    const phone = new Phone({ registerKey: noise.generateKeyPair().publicKey });
    const p = pairInPty();
    await p.waitFor(/Waiting for the phone/);
    phone.pairWith(decodeQr(p.out));
    await p.waitFor(/\[y\/N\]/);
    p.term.write("y\r");
    assert.equal(await within(p.exited, 15_000, "pair to exit"), 1);
    assert.match(p.out, /the relay refused the pairing: the phone's key is not the one it registered/);
    assert.ok(!pinnedIds().includes(phone.id));
  });

  test("without a running link, pair starts a temporary one and stops it afterwards", async () => {
    assert.match((await cli(["link", "stop"])).out, /link: stopped/);
    await within(link.exited, 10_000, "the link to exit");
    const phone = new Phone();
    const p = pairInPty();
    await p.waitFor(/Starting the link for the pairing/);
    await p.waitFor(/Waiting for the phone/, 25_000);
    phone.pairWith(decodeQr(p.out));
    await p.waitFor(/\[y\/N\]/);
    p.term.write("y\r");
    assert.equal(await within(p.exited, 20_000, "pair to exit"), 0);
    assert.ok(pinnedIds().includes(phone.id));
    await until(async () => /not running/.test((await cli(["link", "status"])).out), 10_000, "the temporary link to stop");
    assert.equal(relay.lease, null);
  });

  test("B4: a pair killed while waiting does not leave the pairing stuck in the link; the window is closed", async () => {
    qaLink = startLink(); // the B4/B5 tests share it; the last one stops it
    await qaLink.waitFor(/link: online/);
    const deletes = relay.windowDeletes;
    const first = pairInPty();
    await first.waitFor(/Waiting for the phone/);
    first.term.kill("SIGTERM"); // like Ctrl-c
    await within(first.exited, 10_000, "the first pair to exit");
    await until(() => relay.windowDeletes > deletes, 5000, "the window to be closed");
    const second = pairInPty();
    await second.waitFor(/Waiting for the phone/);
    const phone = new Phone();
    phone.pairWith(decodeQr(second.out));
    await second.waitFor(/\[y\/N\]/);
    second.term.write("y\r");
    assert.equal(await within(second.exited, 15_000, "the second pair to exit"), 0, second.out);
    assert.ok(!/another pairing is in progress/.test(second.out));
    assert.ok(pinnedIds().includes(phone.id));
  });

  test("B5: --show-link also prints the clamux://pair link with a warning; without it, no link in the output", async () => {
    const plain = pairInPty();
    await plain.waitFor(/Waiting for the phone/);
    const clean = (o) => o.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
    assert.ok(!/clamux:\/\/pair/.test(clean(plain.out)), "no link without the flag");
    plain.term.kill("SIGTERM");
    await within(plain.exited, 10_000, "pair to exit");
    const shown = pairInPty(["--show-link"]);
    await shown.waitFor(/Waiting for the phone/);
    const out = clean(shown.out);
    assert.match(out, /one-time secret valid for 5 minutes:\ndo not share it/);
    const printed = out.match(/^  (clamux:\/\/pair\?\S+)$/m)?.[1];
    assert.ok(printed, "the link is printed on its own line");
    assert.equal(printed, decodeQr(shown.out), "the same link as the QR");
    // The printed link pairs exactly like the QR.
    const phone = new Phone();
    phone.pairWith(printed);
    await shown.waitFor(/\[y\/N\]/);
    shown.term.write("y\r");
    assert.equal(await within(shown.exited, 15_000, "pair to exit"), 0, shown.out);
    assert.ok(pinnedIds().includes(phone.id));
  });

  test("the pairing stays reserved until the window's DELETE is done (in the link and in pair's own cleanup)", async () => {
    // 1. The link's cleanup (pair killed): a new pair during the DELETE is refused before any window.
    relay.deleteDelayMs = 2500;
    try {
      const deletes = relay.windowDeletes;
      const first = pairInPty();
      await first.waitFor(/Waiting for the phone/);
      first.term.kill("SIGTERM");
      await within(first.exited, 10_000, "the first pair to exit");
      await until(() => relay.windowDeletes > deletes, 5000, "the DELETE to start");
      const windows = relay.windowsOpened;
      const early = pairInPty();
      assert.equal(await within(early.exited, 15_000, "the early pair to exit"), 1);
      assert.match(early.out, /another pairing is in progress/);
      assert.equal(relay.windowsOpened, windows, "no window opened while the old one was being closed");
      // 2. pair's own cleanup (refused): its link connection, the reservation, stays open until the DELETE ends.
      await sleep(2700);
      const second = pairInPty();
      await second.waitFor(/Waiting for the phone/);
      const phone = new Phone();
      phone.pairWith(decodeQr(second.out));
      await second.waitFor(/\[y\/N\]/);
      const d2 = relay.windowDeletes;
      second.term.write("n\r");
      await until(() => relay.windowDeletes > d2, 5000, "pair's DELETE to start");
      const w2 = relay.windowsOpened;
      const third = pairInPty();
      assert.equal(await within(third.exited, 15_000, "the third pair to exit"), 1);
      assert.match(third.out, /another pairing is in progress/);
      assert.equal(relay.windowsOpened, w2);
      assert.equal(await within(second.exited, 15_000, "the second pair to exit"), 1);
    } finally {
      relay.deleteDelayMs = 0;
    }
  });

  test("pair --show-link refuses to run inside Claude Code (CLAUDECODE set); plain pair is not refused for it", async () => {
    const r = await cli(["pair", "--show-link"], { env: { ...ENV, CLAUDECODE: "1" } });
    assert.equal(r.code, 1);
    assert.match(r.err, /--show-link` does not run inside Claude Code/);
    assert.ok(!/clamux:\/\/pair/.test(r.out + r.err));
    const plain = await cli(["pair"], { env: { ...ENV, CLAUDECODE: "1" } });
    assert.ok(!/inside Claude Code/.test(plain.err), "only --show-link is refused for it");
  });

  test("B4: a pairing already in progress is refused before any QR is drawn", async () => {
    const busy = pairInPty();
    await busy.waitFor(/Waiting for the phone/);
    const windows = relay.windowsOpened;
    const second = pairInPty();
    assert.equal(await within(second.exited, 15_000, "the second pair to exit"), 1);
    assert.match(second.out, /another pairing is in progress/);
    assert.ok(!/Scan this code/.test(second.out), "no QR drawn");
    assert.equal(relay.windowsOpened, windows, "no window opened");
    busy.term.kill("SIGTERM");
    await within(busy.exited, 10_000, "the first pair to exit");
    assert.match((await cli(["link", "stop"])).out, /link: stopped/);
    await within(qaLink.exited, 10_000, "the link to exit");
  });

  test("instances lists the account's computers; release explains every refusal", async () => {
    const other = crypto.randomUUID();
    relay.instances = [
      { id: identity.clientId, online: false, lastSeenAt: null, self: true },
      { id: other, online: true, lastSeenAt: new Date().toISOString() },
      { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", online: true, limit: true },
      { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", online: true, blocked: true },
    ];
    const l = await cli(["instances"]);
    assert.match(l.out, new RegExp(`${identity.clientId}  \\(this computer\\)  offline`));
    assert.match(l.out, new RegExp(`${other}  online`));
    const ok = await cli(["instances", "release", other]);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /Released/);
    assert.match((await cli(["instances", "release", identity.clientId])).err, /that is this computer: .*--takeover/);
    assert.match((await cli(["instances", "release", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"])).err, /limit of takeovers .* in 60 min/);
    assert.match((await cli(["instances", "release", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"])).err, /released a moment ago; try again in 10 min/);
    assert.match((await cli(["instances", "release", crypto.randomUUID()])).err, /no instance/);
  });

  test("autostart: launchd, systemd --user and Task Scheduler files and commands (fake runner, temp home)", () => {
    const calls = [];
    const env = (platform, extra = {}) => ({
      platform, home: tmp, clamuxHome: path.join(tmp, ".clamux"), node: "/opt/node dir/bin/node", cli: "/w/dist/cli.js", uid: 501,
      run: (f, a) => (calls.push([f, ...a]), { status: 0 }), ...extra,
    });
    const mac = internals.autostartPlan(env("darwin"));
    const [macFile, plist] = Object.entries(mac.files)[0];
    assert.ok(macFile.startsWith(path.join(tmp, "Library", "LaunchAgents", "dev.clamux.link.")));
    assert.match(plist, /<string>\/opt\/node dir\/bin\/node<\/string>\s*<string>\/w\/dist\/cli.js<\/string>\s*<string>remote<\/string>\s*<string>link<\/string>\s*<string>run<\/string>/);
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
    // The restart rules the link's exit codes rely on: only a FAILED exit restarts it. The link exits 0 for what only
    // the person can fix (not logged in, session over, access cut), so these two must stay exactly as they are.
    assert.match(plist, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
    assert.ok(!plist.includes("CLAMUX_HOME"), "default home: no CLAMUX_HOME");
    assert.match(plist, /<key>EnvironmentVariables<\/key>\s*<dict>\s*<key>CLAMUX_LINK_SERVICE<\/key>\s*<string>1<\/string>\s*<\/dict>/);
    assert.deepEqual(mac.activate, [["/bin/launchctl", ["bootstrap", "gui/501", macFile]]]);
    const macOther = internals.autostartPlan(env("darwin", { clamuxHome: "/data/a&b" }));
    assert.match(Object.values(macOther.files)[0], /<key>CLAMUX_HOME<\/key>\s*<string>\/data\/a&amp;b<\/string>/);

    const lin = internals.autostartPlan(env("linux", { clamuxHome: "/data/50%" }));
    const [linFile, unit] = Object.entries(lin.files)[0];
    assert.ok(linFile.startsWith(path.join(tmp, ".config", "systemd", "user", "clamux-link-")));
    assert.match(unit, /^ExecStart="\/opt\/node dir\/bin\/node" "\/w\/dist\/cli.js" "remote" "link" "run"$/m);
    assert.match(unit, /^Environment="CLAMUX_HOME=\/data\/50%%"$/m);
    assert.match(unit, /^Restart=on-failure$/m);
    assert.match(unit, /^Environment=CLAMUX_LINK_SERVICE=1$/m);
    assert.match(unit, /^RestartPreventExitStatus=3$/m);
    assert.ok(!/^Restart=(always|on-success)$/m.test(unit) && !/^RestartForceExitStatus=/m.test(unit), "a clean exit is never restarted");
    assert.deepEqual(lin.activate, [["systemctl", ["--user", "daemon-reload"]], ["systemctl", ["--user", "enable", "--now", lin.name]]]);

    const win = internals.autostartPlan(env("win32", { clamuxHome: "C:\\Users\\ana\\.clamux", home: "C:\\Users\\ana", node: "C:\\node\\node.exe", cli: "C:\\w\\cli.js" }));
    assert.deepEqual(Object.keys(win.files), ["C:\\Users\\ana\\.clamux\\link\\autostart.cmd"]);
    assert.equal(Object.values(win.files)[0], '@echo off\r\nset "CLAMUX_LINK_SERVICE=1"\r\n"C:\\node\\node.exe" "C:\\w\\cli.js" remote link run\r\n');
    assert.equal(win.activate[0][0], "C:\\Windows\\System32\\schtasks.exe");
    assert.deepEqual(win.activate[0][1].slice(0, 8), ["/Create", "/TN", win.name, "/SC", "ONLOGON", "/RL", "LIMITED", "/F"]);
    assert.throws(() => internals.autostartPlan(env("win32", { clamuxHome: "C:\\a%PATH%", home: "C:\\a", node: "n", cli: "c" })), /special characters/);

    // install / uninstall with the fake runner: files only under the temp home, commands recorded, never run.
    calls.length = 0;
    const p = internals.installAutostart(env("darwin"));
    const file = Object.keys(p.files)[0];
    assert.ok(fs.existsSync(file) && file.startsWith(tmp));
    assert.deepEqual(calls, [["/bin/launchctl", "bootstrap", "gui/501", file]]);
    calls.length = 0;
    assert.equal(internals.uninstallAutostart(env("darwin")), true);
    assert.ok(!fs.existsSync(file));
    assert.deepEqual(calls, [["/bin/launchctl", "bootout", `gui/501/${p.name}`]]);
    calls.length = 0;
    assert.equal(internals.uninstallAutostart(env("darwin")), false);
    assert.deepEqual(calls, [], "nothing installed: the service manager is not touched");
    assert.throws(() => internals.installAutostart(env("linux", { run: () => ({ status: 1 }) })), /could not register/);
    assert.ok(!fs.existsSync(Object.keys(internals.autostartPlan(env("linux")).files)[0]), "a failed activation leaves no file");
  });

  test("control socket: refuses an unsafe directory or a non-socket; per-user runtime dir for long paths", () => {
    if (!POSIX) return;
    const d = fs.mkdtempSync("/tmp/clxp-ctl-");
    fs.chmodSync(d, 0o700);
    internals.checkEndpoint(path.join(d, "link.sock"));
    fs.chmodSync(d, 0o755);
    assert.throws(() => internals.checkEndpoint(path.join(d, "link.sock")), /not a private directory/);
    fs.chmodSync(d, 0o700);
    fs.writeFileSync(path.join(d, "link.sock"), "");
    internals.checkEndpoint(path.join(d, "link.sock")); // a leftover plain file of ours: nothing listens, replaceable
    fs.rmSync(path.join(d, "link.sock"));
    fs.symlinkSync("/tmp/someone-elses.sock", path.join(d, "link.sock"));
    assert.throws(() => internals.checkEndpoint(path.join(d, "link.sock")), /not a socket/);
    const real = fs.mkdtempSync("/tmp/clxp-real-");
    fs.chmodSync(real, 0o700);
    fs.symlinkSync(real, path.join(d, "sym"));
    assert.throws(() => internals.checkEndpoint(path.join(d, "sym", "link.sock")), /not a private directory/);
    const saved = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = "/run/user/501";
    try {
      const ep = internals.controlEndpoint(path.join(tmp, "x".repeat(120)), "/home/a");
      assert.match(ep, /^\/run\/user\/501\/clamux-link-\d+-[0-9a-f]{12}\/link\.sock$/);
    } finally {
      if (saved === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = saved;
    }
    fs.rmSync(d, { recursive: true, force: true });
    fs.rmSync(real, { recursive: true, force: true });
  });

  test("control socket: an endless line is cut off; the link stays up", async () => {
    link = startLink();
    await link.waitFor(/link: online/);
    const sock = net.connect(path.join(linkDir, "link.sock"));
    await new Promise((r) => sock.once("connect", r));
    sock.on("error", () => {}); // EPIPE when the link cuts us off mid-write is the expected outcome
    const closed = new Promise((r) => sock.once("close", r));
    sock.write("x".repeat(40 * 1024));
    await within(closed, 5000, "the link to cut the connection");
    assert.match((await cli(["link", "status"])).out, /link: running/);
    assert.match((await cli(["link", "stop"])).out, /link: stopped/);
    await within(link.exited, 10_000, "the link to exit");
  });

  test("enable/disable without autostart start and stop the link (nothing installed)", async () => {
    const e = await cli(["enable"]);
    assert.match(e.out, /The link is running/);
    const d = await cli(["disable"]);
    assert.match(d.out, /^The link was stopped\./m);
    const agents = (d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.includes("clamux")) : []);
    assert.deepEqual([...agents(path.join(tmp, "Library", "LaunchAgents")), ...agents(path.join(tmp, ".config", "systemd", "user"))], []);
  });

  test("devices.json: a revocation racing a pairing's pin is never undone (lock + re-read), in one process and across processes", async () => {
    const dir = path.join(tmp, "pins");
    const key = () => noise.generateKeyPair().publicKey;
    const revoked = crypto.randomUUID();
    const added = crypto.randomUUID();
    internals.savePinnedDevices(dir, [{ deviceId: revoked, publicKey: key() }]);
    // The pin reads the list, waits (a slow pairing), then writes: without the lock it would write the revoked one back.
    await Promise.all([
      internals.updatePinnedDevices(dir, async (d) => { await sleep(100); d.set(added, { deviceId: added, publicKey: key() }); }),
      (async () => { await sleep(20); return internals.updatePinnedDevices(dir, (d) => d.delete(revoked)); })(),
    ]);
    assert.deepEqual([...internals.loadPinnedDevices(dir).keys()], [added]);

    // Across processes: 6 pins and 6 revocations at once (the file starts with only the 6 to revoke).
    const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
    const gone = Array.from({ length: 6 }, () => crypto.randomUUID());
    internals.savePinnedDevices(dir, gone.map((id) => ({ deviceId: id, publicKey: key() })));
    const mod = JSON.stringify(path.join(root, "dist-test/remote.js"));
    const run = (code) => new Promise((resolve) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", code], { env: ENV });
      let err = "";
      c.stderr.on("data", (d) => (err += d));
      c.on("close", (status) => resolve({ status, err }));
    });
    const results = await Promise.all([
      ...ids.map((id) => run(`const m = await import(${mod}); await m.updatePinnedDevices(${JSON.stringify(dir)}, async (d) => { await new Promise((r) => setTimeout(r, 30)); d.set(${JSON.stringify(id)}, { deviceId: ${JSON.stringify(id)}, publicKey: new Uint8Array(32).fill(1) }); });`)),
      ...gone.map((id) => run(`const m = await import(${mod}); await m.updatePinnedDevices(${JSON.stringify(dir)}, (d) => d.delete(${JSON.stringify(id)}));`)),
    ]);
    assert.deepEqual(results.filter((r) => r.status !== 0), [], "every process finished");
    assert.deepEqual([...internals.loadPinnedDevices(dir).keys()].sort(), [...ids].sort()); // every pin kept, every revocation stuck
  });

  test("systemd unit: $ is doubled and control characters are refused", () => {
    const env = { platform: "linux", home: tmp, clamuxHome: "/data/$HOME", node: "/usr/bin/node", cli: "/w/cli.js", run: () => ({ status: 0 }) };
    const unit = Object.values(internals.autostartPlan(env).files)[0];
    assert.match(unit, /^Environment="CLAMUX_HOME=\/data\/\$\$HOME"$/m);
    assert.throws(() => internals.autostartPlan({ ...env, cli: "/w/cli.js\nExecStartPre=/bin/evil" }), /control characters/);
  });

  test("link run with a link already running exits 0 (no restart loop under launchd/systemd)", async () => {
    link = startLink();
    await link.waitFor(/link: online/);
    const r = await cli(["link", "run"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /already running/);
  });

  test("what was typed before the question does not answer it", async () => {
    const phone = new Phone();
    const p = pairInPty();
    await p.waitFor(/Waiting for the phone/);
    p.term.write("y\r"); // a stray yes, before any phone asked
    await sleep(300);
    phone.pairWith(decodeQr(p.out));
    await p.waitFor(/\[y\/N\]/);
    await sleep(300);
    assert.equal(p.code, undefined, "still waiting for an answer");
    p.term.write("n\r");
    assert.equal(await within(p.exited, 15_000, "pair to exit"), 1);
    assert.match(p.out, /Not paired\./);
    assert.ok(!pinnedIds().includes(phone.id));
    assert.match((await cli(["link", "stop"])).out, /link: stopped/);
    await within(link.exited, 10_000, "the link to exit");
  });

  test("no token, psk or key in anything printed", () => {
    const all = outputs.join("\n");
    for (const s of [ACCESS, REFRESH, b64u(identity.keyPair.secretKey)]) assert.ok(!all.includes(s), `output contains ${s.slice(0, 8)}…`);
  });
});

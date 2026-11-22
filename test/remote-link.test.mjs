// `clamux remote link` against a fake relay that follows protocol v1 §3.1/§3.2, with fake devices that speak
// Noise KK through the test build of this repo's Noise (the link runs the published build: interop dist × dist-test).
// Sessions are real clamux sessions running the fake `claude`. Everything under a temporary HOME.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(process.platform === "win32" ? path.join(process.env.TEMP, "clxl-") : "/tmp/clxl-");
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
const fake = path.join(root, "test/fake-claude.mjs");
if (process.platform === "win32") fs.writeFileSync(path.join(bin, "claude.cmd"), `@"${process.execPath}" "${fake}" %*\r\n`);
else fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.CLAMUX_CLI = path.join(root, "dist/cli.js");
process.env.FAKE_WORK_MS = "300";

const { Clamux } = await import("../dist/index.js");
const internals = await import("../dist-test/remote.js");
const noise = await import("../dist-test/noise.js");
const linkDir = path.join(tmp, ".clamux", "link");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (b) => Buffer.from(b).toString("base64url");
const enc = new TextEncoder();
const dec = new TextDecoder();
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

/** `p`, or a rejection after `ms` (so a regression fails the test instead of hanging the suite). */
const within = (p, ms, what) =>
  Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms).unref())]);

// ---- fake relay (protocol v1 §3.1, §3.2) ----
const ACCESS = `at-${crypto.randomBytes(16).toString("hex")}`;
const REFRESH = `rt_${crypto.randomBytes(24).toString("base64url")}`;
const relay = {
  lease: null, // {runId, expiresAt, renewedAt}
  leaseCalls: [], takeoverCalls: [], releases: [],
  takeoversToday: 0, renewAfter: 300, instanceLimit: false, runBlocked: false,
  planChanged: 0, // answer this many lease calls with 409 plan_changed
  takeoverFails: 0, // answer this many takeover calls with 500 (no answer the client can use)
  tokens: new Set([ACCESS]), refreshCalls: 0, issued: [],
  links: [], // every link connection: {ws, run, query}
  link: null,
  devices: new Map(), // deviceId -> ws
  paired: new Set(),
  linkFramesOut: [], // {to, bytes} from the link
  misrouteNextFromAs: null, // {from, as}: deliver the next frame of `from` with the prefix of `as`
};
const json = (res, status, obj, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(obj === undefined ? "" : JSON.stringify(obj));
};
const leaseValid = () => relay.lease && Date.parse(relay.lease.expiresAt) > Date.now();
const grant = (runId) => {
  const renewed = relay.lease?.runId === runId && leaseValid();
  relay.lease = { runId, expiresAt: new Date(Date.now() + 900_000).toISOString(), renewedAt: new Date().toISOString() };
  return { runId, expiresAt: relay.lease.expiresAt, ttlSeconds: 900, renewAfterSeconds: relay.renewAfter, renewed };
};
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const j = body ? JSON.parse(body) : {};
  if (req.url === "/v1/auth/refresh" && req.method === "POST") {
    relay.refreshCalls++;
    const t = {
      tokenType: "Bearer", accountId: "11111111-2222-4333-8444-555555555555",
      accessToken: `at-${crypto.randomBytes(16).toString("hex")}`, accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      refreshToken: `rt_${crypto.randomBytes(24).toString("base64url")}`, refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
    relay.tokens.add(t.accessToken);
    relay.issued.push(t.accessToken, t.refreshToken);
    return json(res, 200, t);
  }
  if (!relay.tokens.has(/^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1])) return json(res, 401, { error: "unauthorized" });
  if (req.url === "/v1/instances/me/lease" && req.method === "POST") {
    relay.leaseCalls.push(j.runId);
    if (relay.planChanged > 0) {
      relay.planChanged--;
      return json(res, 409, { error: "plan_changed" });
    }
    if (relay.runBlocked) return json(res, 409, { error: "run_blocked" }, { "retry-after": "900" });
    if (leaseValid() && relay.lease.runId !== j.runId) return json(res, 409, { error: "held_by_other_run", renewedAt: relay.lease.renewedAt });
    if (relay.instanceLimit) return json(res, 409, { error: "instance_limit", limit: 3, online: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"] });
    return json(res, 200, grant(j.runId));
  }
  if (req.url === "/v1/instances/me/lease/takeover" && req.method === "POST") {
    relay.takeoverCalls.push(j.runId);
    if (relay.takeoverFails > 0) {
      relay.takeoverFails--;
      return json(res, 500, { error: "internal_error" });
    }
    if (relay.takeoversToday >= 3) return json(res, 429, { error: "takeover_limit", limit: 3 }, { "retry-after": "7200" });
    const takenOver = Boolean(leaseValid() && relay.lease.runId !== j.runId);
    if (takenOver) relay.takeoversToday++;
    return json(res, 200, { ...grant(j.runId), takenOver, takeoversToday: relay.takeoversToday });
  }
  if (req.url === "/v1/instances/me/lease" && req.method === "DELETE") {
    relay.releases.push(j.runId);
    if (relay.lease?.runId === j.runId) relay.lease = null;
    res.writeHead(204);
    return res.end();
  }
  json(res, 404, { error: "not_found" });
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 + 65535 });
const control = (ws, obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));
server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url, "http://x");
  const auth = req.headers.authorization ?? "";
  const mode = u.searchParams.get("mode");
  if (u.pathname !== "/v1/connect") return socket.destroy();
  if (mode === "link" && !relay.tokens.has(/^Bearer (.+)$/.exec(auth)?.[1])) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (mode === "link") {
      const run = u.searchParams.get("run");
      if (!leaseValid() || relay.lease.runId !== run || u.searchParams.get("instance") !== instance.clientId) {
        control(ws, { t: "error", code: "NO_LEASE" });
        return ws.close(4409);
      }
      const entry = { ws, run };
      relay.links.push(entry);
      if (relay.link) relay.link.ws.close(4410);
      relay.link = entry;
      for (const [id, dws] of relay.devices) {
        control(ws, { t: "peer", state: "up", device: id, mode: "device" });
        control(dws, { t: "peer", state: "up" });
      }
      ws.on("message", (data, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.from(data);
        const to = uuidOf(buf.subarray(0, 16));
        relay.linkFramesOut.push({ to, len: buf.length });
        const dws = relay.devices.get(to);
        if (!dws) return control(ws, { t: "error", code: "PEER_OFFLINE", device: to });
        dws.send(buf.subarray(16), { binary: true });
      });
      ws.on("close", () => {
        if (relay.link !== entry) return;
        relay.link = null;
        for (const dws of relay.devices.values()) control(dws, { t: "peer", state: "down" });
      });
    } else if (mode === "device") {
      const id = /^Bearer dev-(.+)$/.exec(auth)?.[1];
      if (!id || !relay.paired.has(id)) return ws.close(4403);
      relay.devices.get(id)?.close(4410);
      relay.devices.set(id, ws);
      if (relay.link) {
        control(relay.link.ws, { t: "peer", state: "up", device: id, mode: "device" });
        control(ws, { t: "peer", state: "up" });
      }
      ws.on("message", (data, isBinary) => {
        if (!isBinary || !relay.link) return;
        let from = id;
        if (relay.misrouteNextFromAs?.from === id) {
          from = relay.misrouteNextFromAs.as;
          relay.misrouteNextFromAs = null;
        }
        relay.link.ws.send(Buffer.concat([uuidHex(from), Buffer.from(data)]), { binary: true });
      });
      ws.on("close", () => {
        if (relay.devices.get(id) !== ws) return;
        relay.devices.delete(id);
        if (relay.link) control(relay.link.ws, { t: "peer", state: "down", device: id });
      });
    } else ws.close(4400);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const relayUrl = `http://127.0.0.1:${server.address().port}`;

// ---- this instance: identity, tokens, paired devices ----
const { identity } = internals.loadOrCreateIdentity(linkDir);
const instance = { clientId: identity.clientId, publicKey: identity.keyPair.publicKey };
internals.saveSession(linkDir, relayUrl, {
  accountId: "11111111-2222-4333-8444-555555555555", accessToken: ACCESS,
  accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshToken: REFRESH,
  refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
});
const pinned = [];
function newDevice({ pin = true, pinKey } = {}) {
  const id = crypto.randomUUID();
  const kp = noise.generateKeyPair();
  relay.paired.add(id);
  if (pin) {
    pinned.push({ deviceId: id, publicKey: pinKey ?? kp.publicKey });
    internals.savePinnedDevices(linkDir, pinned);
  }
  return new FakeDevice(id, kp);
}

/** A phone: connects as `mode=device`, does KK as initiator on every `peer up`, then speaks RPC. */
class FakeDevice {
  constructor(id, kp) {
    this.id = id;
    this.kp = kp;
    this.transport = null;
    this.handshakes = 0;
    this.pending = new Map(); // id -> {resolve, chunks}
    this.nextId = 1;
    this.sentFrames = [];
  }
  connect() {
    this.ws = new WebSocket(`${relayUrl.replace("http", "ws")}/v1/connect?mode=device&instance=${instance.clientId}`, { headers: { authorization: `Bearer dev-${this.id}` } });
    this.ws.on("message", (data, isBinary) => (isBinary ? this.onFrame(new Uint8Array(data)) : this.onControl(JSON.parse(String(data)))));
    return new Promise((r) => this.ws.once("open", r));
  }
  onControl(m) {
    if (m.t !== "peer") return;
    this.transport = null;
    if (m.state !== "up") return;
    this.hs = noise.createHandshake({ pattern: "KK", initiator: true, prologue: noise.prologue("kk", instance.clientId, this.id), s: this.kp, rs: instance.publicKey });
    this.send(this.hs.writeMessage(enc.encode(JSON.stringify({ v: 1 }))));
  }
  send(bytes) {
    this.sentFrames.push(bytes);
    this.ws.send(bytes, { binary: true });
  }
  onFrame(bytes) {
    if (!this.transport) {
      this.welcome = JSON.parse(dec.decode(this.hs.readMessage(bytes)));
      this.transport = noise.transportOf(this.hs);
      this.handshakes++;
      return;
    }
    const msg = JSON.parse(dec.decode(this.transport.decrypt(bytes)));
    this.received = (this.received ?? 0) + 1;
    const p = this.pending.get(msg.id ?? null) ?? this.pending.get("any");
    if (!p) return;
    if ("chunk" in msg) {
      p.chunks.push(msg);
      if (msg.more) return;
      const whole = Buffer.concat(p.chunks.sort((a, b) => a.chunk - b.chunk).map((c) => Buffer.from(c.data, "base64url")));
      this.pending.delete(msg.id);
      return p.resolve({ ...JSON.parse(whole.toString("utf8")), chunks: p.chunks.length, plaintextSizes: p.sizes });
    }
    this.pending.delete(msg.id ?? "any");
    p.resolve(msg);
  }
  ready(ms = 8000) {
    return until(() => this.transport !== null, ms, `KK channel of ${this.id.slice(0, 8)}`);
  }
  /** One request; `id` forced for the repeated-id test. Resolves with the reply, or null after `timeoutMs`. */
  rpc(op, args, { id, timeoutMs = 8000, raw } = {}) {
    const rid = id ?? this.nextId++;
    const plaintext = raw ?? enc.encode(JSON.stringify({ id: rid, op, ...(args === undefined ? {} : { args }) }));
    return new Promise((resolve) => {
      const key = raw ? "any" : rid;
      const timer = setTimeout(() => (this.pending.delete(key), resolve(null)), timeoutMs);
      this.pending.set(key, { resolve: (v) => (clearTimeout(timer), resolve(v)), chunks: [] });
      this.send(this.transport.encrypt(plaintext));
    });
  }
  /** `n` requests in one burst; resolves with all the replies. */
  burst(op, args, n) {
    const ids = Array.from({ length: n }, () => this.nextId++);
    const replies = ids.map((rid) => new Promise((resolve) => this.pending.set(rid, { resolve, chunks: [] })));
    for (const rid of ids) this.send(this.transport.encrypt(enc.encode(JSON.stringify({ id: rid, op, args }))));
    return Promise.all(replies);
  }
  close() {
    this.ws?.close();
  }
}

// ---- the link process ----
const ENV = {
  PATH: process.env.PATH, HOME: tmp, USERPROFILE: tmp, TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8",
  CLAMUX_RELAY_URL: relayUrl, CLAMUX_GOOGLE_CLIENT_ID: "test-client",
  // Session variables a link must drop (ADR 0002 §4): harmless here, checked by the scrubEnv test.
  CLAMUX_NAME: "some-session", CLAMUX_ID: "abc123", CLAMUX_TEST_EXIT_DELAY_MS: "1",
};
const outputs = [];
const links = [];
function startLink(args = []) {
  const p = spawn(process.execPath, [path.join(root, "dist/cli.js"), "remote", "link", "run", ...args], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
  const h = { p, out: "", err: "", code: undefined };
  links.push(h);
  p.stdout.on("data", (d) => (h.out += d));
  p.stderr.on("data", (d) => (h.err += d));
  h.exited = new Promise((r) => p.on("close", (code) => {
    h.code = code;
    outputs.push(h.out, h.err);
    r(code);
  }));
  h.waitFor = (re, ms = 8000) => until(() => re.test(h.out), ms, String(re));
  return h;
}
/** A one-shot `clamux remote ...`; killed after `ms` (a `link run` that should have refused must not hang the suite). */
function cli(args, ms = 15_000) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(root, "dist/cli.js"), "remote", ...args], { env: ENV });
    let out = "";
    let err = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), ms);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => (clearTimeout(timer), outputs.push(out, err), resolve({ code, out, err })));
  });
}

describe("clamux remote link", { timeout: 120_000 }, () => {
  const cx = new Clamux();
  let link;
  let A;
  let B;

  before(async () => {
    await cx.create("s1", { dir: tmp });
    await cx.create("s2", { dir: tmp });
    await cx.waitForIdle("s1", { timeoutMs: 8000 });
    await cx.waitForIdle("s2", { timeoutMs: 8000 });
  });
  after(async () => {
    for (const h of links) if (h.code === undefined) h.p.kill("SIGKILL");
    for (const s of cx.list().filter((x) => x.live)) await cx.kill(s.name).catch(() => {});
    for (const d of relay.devices.values()) d.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("scrubEnv drops every CLAMUX_* but CLAMUX_HOME", () => {
    const env = { CLAMUX_NAME: "x", CLAMUX_ID: "y", CLAMUX_NOTIFY: "1", CLAMUX_TEST_EXIT_DELAY_MS: "5", CLAMUX_HOME: "/h", PATH: "/bin" };
    internals.scrubEnv(env);
    assert.deepEqual(env, { CLAMUX_HOME: "/h", PATH: "/bin" });
  });

  test("starts: takes the lease with a fresh run id and connects as mode=link", async () => {
    link = startLink();
    await link.waitFor(/link: online/);
    assert.match(relay.lease.runId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(relay.links.at(-1).run, relay.lease.runId);
    const st = await cli(["link", "status"]);
    assert.match(st.out, /link: running \(pid \d+\), connected, 0 phone channel\(s\) open/);
  });

  test("a second link for the same CLAMUX_HOME does not start (and exits 0: no restart loop under a service manager)", async () => {
    const leases = relay.leaseCalls.length;
    const r = await cli(["link", "run"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /already running/);
    assert.equal(relay.leaseCalls.length, leases, "it did not even ask for a lease");
  });

  test("KK handshake with a pinned device; read-only RPC over the channel", async () => {
    A = newDevice();
    await A.connect();
    await A.ready();
    assert.deepEqual(A.welcome, { v: 1, caps: ["rpc1"] });
    const list = await A.rpc("list", {});
    assert.equal(list.ok, true);
    assert.deepEqual(list.result.map((s) => s.name).sort(), ["s1", "s2"]);
    assert.ok(!("transcriptPath" in list.result[0]) && !("sessionId" in list.result[0]));
    assert.equal((await A.rpc("get", { name: "s1" })).result.state, "idle");
    assert.deepEqual((await A.rpc("groups", {})).result, []);
    assert.match((await A.rpc("screen", { name: "s1" })).result.text, /ready args=/);
    assert.equal((await A.rpc("lastAnswer", { name: "s1" })).ok, true);
    assert.equal((await A.rpc("get", { name: "nope" })).error.code, "NOT_FOUND");
    // Every frame the link sent carried the prefix of its destination.
    assert.ok(relay.linkFramesOut.length >= 7);
    assert.ok(relay.linkFramesOut.every((f) => f.to === A.id));
  });

  test("ops not enabled yet, unknown ops, bad args and repeated ids are refused", async () => {
    for (const op of ["send", "press", "create", "kill", "resume", "rename", "subscribe", "markRead"]) {
      assert.equal((await A.rpc(op, { name: "s1" })).error.code, "DENIED", op);
    }
    assert.equal((await A.rpc("exec", {})).error.code, "DENIED");
    assert.equal((await A.rpc("get", {})).error.code, "BAD_REQUEST");
    assert.equal((await A.rpc("get", { name: "../x" })).error.code, "BAD_REQUEST");
    assert.equal((await A.rpc("list", { extra: 1 })).error.code, "BAD_REQUEST");
    const id = A.nextId++;
    assert.equal((await A.rpc("list", {}, { id })).ok, true);
    assert.equal((await A.rpc("list", {}, { id })).error.code, "BAD_REQUEST"); // repeated
    assert.equal((await A.rpc("list", {}, { id: id - 1 })).error.code, "BAD_REQUEST"); // going back
    assert.equal((await A.rpc(null, null, { raw: enc.encode("not json") })).error.code, "BAD_REQUEST");
  });

  test("a reply over 60,000 bytes arrives in chunks, each within the limit", async () => {
    const t = cx.get("s1").transcriptPath;
    const big = "z".repeat(150_000);
    fs.appendFileSync(t, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { role: "assistant", content: big } }) + "\n");
    const r = await A.rpc("lastAnswer", { name: "s1" });
    assert.equal(r.ok, true);
    assert.equal(r.result.text, big);
    assert.ok(r.chunks >= 3, String(r.chunks));
    const parts = internals.encodeReply({ id: 9, ok: true, result: { text: big } });
    assert.ok(parts.length >= 3 && parts.every((p) => p.length <= internals.MAX_PLAINTEXT));
  });

  test("two devices at once, each on its own channel", async () => {
    B = newDevice();
    await B.connect();
    await B.ready();
    const [ra, rb] = await Promise.all([A.rpc("list", {}), B.rpc("get", { name: "s2" })]);
    assert.equal(ra.result.length, 2);
    assert.equal(rb.result.name, "s2");
    assert.ok(relay.linkFramesOut.some((f) => f.to === B.id));
  });

  test("a device whose key is not the pinned one gets no channel; the others keep working", async () => {
    const other = noise.generateKeyPair();
    const C = newDevice({ pinKey: other.publicKey }); // pinned with someone else's key
    await C.connect();
    await sleep(800);
    assert.equal(C.transport, null);
    await link.waitFor(/handshake failed \(device /);
    assert.equal((await A.rpc("list", {})).ok, true);
    C.close();
  });

  test("a device the relay pairs but this computer never pinned gets nothing", async () => {
    const D = newDevice({ pin: false });
    await D.connect();
    await sleep(500);
    assert.equal(D.transport, null);
    await link.waitFor(/not paired locally \(device /);
    D.close();
  });

  test("a frame delivered with the wrong prefix breaks only the channel it reached", async () => {
    // A replay of A's last frame, presented by the relay as coming from B: fails B's AEAD (prologue + keys differ).
    relay.misrouteNextFromAs = { from: A.id, as: B.id };
    A.ws.send(A.sentFrames.at(-1), { binary: true });
    await link.waitFor(new RegExp(`channel broken \\(device ${B.id}\\)`));
    assert.equal((await A.rpc("list", {})).ok, true);
    assert.equal(await B.rpc("list", {}, { timeoutMs: 600 }), null);
  });

  test("the lease is renewed with the same run id", async () => {
    // The link renews after renewAfterSeconds from the last answer; this lease said 300 s, so ask for a new one.
    relay.renewAfter = 1;
    link.p.kill("SIGTERM");
    assert.equal(await within(link.exited, 10_000, "the link to exit"), 0);
    link = startLink();
    await link.waitFor(/link: online/);
    const run = relay.lease.runId;
    const n = relay.leaseCalls.length;
    await until(() => relay.leaseCalls.length >= n + 2, 5000, "two renewals");
    assert.ok(relay.leaseCalls.slice(n - 1).every((r) => r === run));
    relay.renewAfter = 300;
  });

  test("the link reconnects after the connection drops, and devices start over from a fresh handshake", async () => {
    A.close();
    B.close();
    A = newDevice();
    await A.connect();
    await A.ready();
    const links = relay.links.length;
    relay.link.ws.terminate();
    await until(() => relay.links.length > links && relay.link, 8000, "a new link connection");
    assert.equal(relay.links.at(-1).run, relay.lease.runId);
    await until(() => A.handshakes >= 2, 8000, "a second handshake");
    assert.equal((await A.rpc("list", {})).ok, true);
  });

  test("stop: releases the lease (same run id), removes its files, exits 0", async () => {
    const run = relay.lease.runId;
    const r = await cli(["link", "stop"]);
    assert.match(r.out, /link: stopped/);
    assert.equal(await within(link.exited, 10_000, "the link to exit"), 0);
    assert.equal(relay.releases.at(-1), run);
    assert.equal(relay.lease, null);
    assert.ok(!fs.existsSync(path.join(linkDir, "link.sock")));
    assert.match((await cli(["link", "status"])).out, /not running/);
  });

  test("held by another run: explains and offers --takeover; --takeover takes it", async () => {
    relay.lease = { runId: crypto.randomUUID(), expiresAt: new Date(Date.now() + 900_000).toISOString(), renewedAt: new Date(Date.now() - 120_000).toISOString() };
    const r = await cli(["link", "run"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /online somewhere else \(seen 2 min ago\).*--takeover/);
    link = startLink(["--takeover"]);
    await link.waitFor(/lease acquired .* by takeover/);
    await link.waitFor(/link: online/);
    assert.equal(relay.takeoverCalls.length, 1);
    assert.equal(relay.takeoversToday, 1);
  });

  test("losing the lease to another computer stops the link (it never takes it back by itself)", async () => {
    const other = crypto.randomUUID();
    relay.lease = { runId: other, expiresAt: new Date(Date.now() + 900_000).toISOString(), renewedAt: new Date().toISOString() };
    relay.link.ws.close(4409);
    assert.equal(await within(link.exited, 10_000, "the link to exit"), 1);
    assert.match(link.out, /online somewhere else/);
    assert.equal(relay.lease.runId, other);
    assert.equal(relay.takeoverCalls.length, 1);
  });

  test("takeover limit, remote release (run_blocked) and the instance limit are explained", async () => {
    relay.takeoversToday = 3;
    const t = await cli(["link", "run", "--takeover"]);
    assert.equal(t.code, 1);
    assert.match(t.err, /limit of takeovers .* try again in 2 h/);
    relay.lease = null;
    relay.runBlocked = true;
    const b = await cli(["link", "run"]);
    assert.equal(b.code, 1);
    assert.match(b.err, /disconnected remotely .* in 15 min/);
    relay.runBlocked = false;
    relay.instanceLimit = true;
    const h = startLink();
    await h.waitFor(/allows 3 instances online .*aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.*Trying again in 5 min/);
    h.p.kill("SIGTERM");
    assert.equal(await within(h.exited, 10_000, "the link to exit"), 0);
    relay.instanceLimit = false;
    assert.equal(relay.lease, null);
  });

  test("--takeover is spent on the first attempt only: retries are plain acquires", async () => {
    relay.lease = { runId: crypto.randomUUID(), expiresAt: new Date(Date.now() + 900_000).toISOString(), renewedAt: new Date().toISOString() };
    relay.takeoversToday = 0;
    relay.takeoverFails = 1; // the takeover gets no usable answer; the link retries
    const takeovers = relay.takeoverCalls.length;
    const r = await cli(["link", "run", "--takeover"]);
    assert.equal(relay.takeoverCalls.length - takeovers, 1);
    assert.equal(r.code, 1); // the retry was a plain acquire: still held by the other run
    assert.match(r.err, /online somewhere else/);
    relay.lease = null;
  });

  test("plan_changed: the access token is renewed and the lease call retried once (acquire and renew)", async () => {
    relay.planChanged = 1;
    relay.renewAfter = 1;
    const refreshes = relay.refreshCalls;
    link = startLink();
    await link.waitFor(/link: online/);
    assert.equal(relay.refreshCalls - refreshes, 1);
    const n = relay.leaseCalls.length;
    relay.planChanged = 1; // the next renewal
    await until(() => relay.leaseCalls.length >= n + 3, 6000, "renewals after plan_changed");
    assert.equal(relay.refreshCalls - refreshes, 2);
    assert.match((await cli(["link", "status"])).out, /link: running/);
    relay.renewAfter = 300;
  });

  test("malformed control messages from the relay are ignored, not fatal", async () => {
    A = newDevice();
    await A.connect();
    await A.ready();
    for (const t of ["null", "[1]", "42", '"x"', '{"t":"peer","state":"up","device":5}', '{"t":"peer","state":"up","device":"not-a-uuid","mode":"device"}', "{"]) {
      relay.link.ws.send(t);
    }
    await sleep(200);
    assert.equal(link.code, undefined);
    assert.equal((await A.rpc("list", {})).ok, true);
  });

  test("a corrupt or unsafe devices.json gives no channel and does not take the link down", async () => {
    const file = path.join(linkDir, "devices.json");
    const good = fs.readFileSync(file);
    fs.writeFileSync(file, "{ not json", { mode: 0o600 });
    const E = newDevice({ pin: false });
    await E.connect();
    await link.waitFor(new RegExp(`devices file invalid \\(device ${E.id}\\)`));
    assert.equal(E.transport, null);
    E.close();
    fs.writeFileSync(file, good, { mode: 0o600 });
    if (process.platform !== "win32") {
      fs.chmodSync(file, 0o644);
      const F = newDevice({ pin: false });
      await F.connect();
      await link.waitFor(new RegExp(`devices file invalid \\(device ${F.id}\\)`));
      F.close();
      fs.chmodSync(file, 0o600);
    }
    assert.equal(link.code, undefined);
    assert.equal((await A.rpc("list", {})).ok, true);
  });

  test("more than 16 requests in flight on one channel: the excess gets BUSY, every request gets an answer", async () => {
    const replies = await within(A.burst("screen", { name: "s1" }, 40), 15_000, "40 replies");
    const busy = replies.filter((r) => r.ok === false && r.error.code === "BUSY");
    assert.ok(busy.length >= 1, "some BUSY");
    assert.ok(replies.filter((r) => r.ok).length >= 16);
    assert.equal(replies.length, 40);
    assert.equal((await A.rpc("list", {})).ok, true);
  });

  test("stop goes through the link's own socket: a reused pid in an old pid file is never signalled", async () => {
    const victim = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    victim.unref();
    try {
      await sleep(100);
      const r1 = await cli(["link", "stop"]);
      assert.match(r1.out, /link: stopped/);
      assert.equal(await within(link.exited, 10_000, "the link to exit"), 0);
      fs.writeFileSync(path.join(linkDir, "link.pid"), JSON.stringify({ pid: victim.pid }), { mode: 0o600 });
      fs.writeFileSync(path.join(linkDir, "link.sock"), ""); // a leftover file, nobody listening
      const r2 = await cli(["link", "stop"]);
      assert.match(r2.out, /link: not running/);
      assert.equal(victim.exitCode, null);
      // A leftover socket file does not stop a new link from starting.
      link = startLink();
      await link.waitFor(/link: online/);
      assert.match((await cli(["link", "stop"])).out, /link: stopped/);
      assert.equal(await within(link.exited, 10_000, "the link to exit"), 0);
      assert.equal(victim.exitCode, null);
    } finally {
      victim.kill();
      fs.rmSync(path.join(linkDir, "link.pid"), { force: true });
    }
  });

  test("no token, key, screen or reply text in anything the link printed", () => {
    const all = outputs.join("\n");
    for (const s of [ACCESS, REFRESH, ...relay.issued, b64u(identity.keyPair.secretKey), "ready args=", "zzzzzzzzzz"]) {
      assert.ok(!all.includes(s), `output contains ${s.slice(0, 8)}…`);
    }
  });
});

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
    if (j.refreshToken === "revoked-refresh") return json(res, 401, { error: "unauthorized" }); // a session the relay ended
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
    if (typeof msg.ev === "string") return (this.events ??= []).push({ ...msg, at: Date.now() });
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
  CLAMUX_NOTIFY: "1", CLAMUX_LEAK_CANARY: "must-not-reach-a-session", CLAUDECODE: "1",
  // Sessions the link creates: slow turns (BUSY tests) and their environment written to envDir.
  FAKE_WORK_MS: "2500", FAKE_ENV_DIR: path.join(tmp, "envs"),
  CLAMUX_LINK_SERVICE: "1", // as the generated service files set it: must not reach the sessions the link starts
  CLAMUX_TEST_REMOTE_CREATE_INTERVAL_MS: "1", // the real 5 s between creates is tested on RpcConnection directly
};
fs.mkdirSync(ENV.FAKE_ENV_DIR);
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

  test("ops outside the allow-list (forget, clean, attach, clone, exec), unknown ops, bad args and repeated ids are refused", async () => {
    for (const op of ["forget", "clean", "attach", "clone", "exec", "setGroup", "addAccount"]) {
      assert.equal((await A.rpc(op, { name: "s1" })).error.code, "DENIED", op);
    }
    assert.ok(cx.get("s1"), "nothing was forgotten");
    assert.equal((await A.rpc("get", {})).error.code, "BAD_REQUEST");
    assert.equal((await A.rpc("get", { name: "../x" })).error.code, "BAD_REQUEST");
    assert.equal((await A.rpc("list", { extra: 1 })).error.code, "BAD_REQUEST");
    const id = A.nextId++;
    assert.equal((await A.rpc("list", {}, { id })).ok, true);
    assert.equal((await A.rpc("list", {}, { id })).error.code, "BAD_REQUEST"); // repeated
    assert.equal((await A.rpc("list", {}, { id: id - 1 })).error.code, "BAD_REQUEST"); // going back
    assert.equal((await A.rpc(null, null, { raw: enc.encode("not json") })).error.code, "BAD_REQUEST");
  });

  // ---- M2 ops ----

  test("create: only name/group/dir/agent; anything else (args, sessionId, account, flags) is BAD_REQUEST", async () => {
    for (const extra of [{ claudeArgs: ["--dangerously-skip-permissions"] }, { args: ["--settings", "/x"] }, { sessionId: crypto.randomUUID() },
      { account: "work" }, { notify: true }, { "--dangerously-skip-permissions": true }, { env: { A: "1" } }]) {
      const r = await A.rpc("create", { name: "bad1", dir: tmp, ...extra });
      assert.equal(r.error.code, "BAD_REQUEST", JSON.stringify(extra));
    }
    assert.equal((await A.rpc("create", { name: "bad1", agent: "bash" })).error.code, "BAD_REQUEST");
    assert.equal(cx.get("bad1"), undefined);
  });

  test("create: dir must be absolute, existing, without . or .., inside the home or the group's folder", async () => {
    const outside = fs.mkdtempSync("/tmp/clxo-");
    const escape = path.join(tmp, "escape");
    fs.symlinkSync(outside, escape);
    try {
      const code = async (dir) => (await A.rpc("create", { name: "bad2", dir })).error?.code;
      assert.equal(await code("relative/dir"), "BAD_REQUEST");
      assert.equal(await code(`${tmp}/bin/../bin`), "BAD_REQUEST");
      assert.equal(await code(`${tmp}/./bin`), "BAD_REQUEST");
      assert.equal(await code(path.join(tmp, "nope")), "BAD_REQUEST");
      assert.equal(await code(outside), "DENIED");
      assert.equal(await code(escape), "DENIED", "a symlink inside the home that points outside");
      assert.equal(await code("/"), "DENIED");
      assert.equal(cx.get("bad2"), undefined);
      // The group's own folder (set locally) is allowed even outside the home; its defaults apply.
      cx.setGroup("ext", { dir: outside, args: ["--model", "opus"] });
      const g = await A.rpc("create", { name: "g1", group: "ext" }, { timeoutMs: 20_000 });
      assert.equal(g.ok, true, JSON.stringify(g.error));
      assert.equal(g.result.group, "ext");
      assert.equal(fs.realpathSync(g.result.cwd), fs.realpathSync(outside));
      await cx.waitForIdle("g1", { timeoutMs: 10_000 });
      assert.match(await cx.screen("g1"), /ready args=.*--model opus/, "the group's args apply");
      assert.equal((await A.rpc("create", { name: "g2", group: "nogroup" })).error.code, "NOT_FOUND");
      await cx.kill("g1");
      cx.forget("g1");
      cx.removeGroup("ext");
    } finally {
      fs.rmSync(escape, { force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("create: a group whose folder is a filesystem root is refused (DENIED), also as the base of dir", async () => {
    cx.setGroup("rootg", { dir: "/" });
    try {
      assert.equal((await A.rpc("create", { name: "root1", group: "rootg" })).error.code, "DENIED");
      assert.equal((await A.rpc("create", { name: "root1", group: "rootg", dir: tmp })).error.code, "DENIED");
      assert.equal((await A.rpc("create", { name: "root1", group: "rootg", dir: "/tmp" })).error.code, "DENIED");
      assert.equal(cx.get("root1"), undefined);
    } finally {
      cx.removeGroup("rootg");
    }
    assert.throws(() => internals.remoteCreateDir(undefined, "/", tmp), /root/);
  });

  test("remote names start with a letter or digit (the local validName is unchanged)", async () => {
    assert.ok(internals.REMOTE_NAME.test("a") && internals.REMOTE_NAME.test("9x_-y") && !internals.REMOTE_NAME.test("x".repeat(33)));
    for (const bad of ["-x", "_x", "-", "_", ".x", "x y"]) {
      assert.equal((await A.rpc("get", { name: bad })).error.code, "BAD_REQUEST", bad);
      assert.equal((await A.rpc("create", { name: bad, dir: tmp })).error.code, "BAD_REQUEST", bad);
      assert.equal((await A.rpc("rename", { name: "s2", to: bad })).error.code, "BAD_REQUEST", bad);
      assert.equal((await A.rpc("create", { name: "ok1", group: bad })).error.code, "BAD_REQUEST", bad);
    }
    assert.ok(cx.get("s2") && !cx.get("-x"));
  });

  test("remote create limits (default constants, on RpcConnection): 20 live per instance, 5 s apart, shared by channels; kill frees, resume and rename follow", async () => {
    assert.equal(internals.MAX_REMOTE_SESSIONS, 20);
    assert.equal(internals.MIN_CREATE_INTERVAL_MS, 5000);
    const home = fs.realpathSync(tmp);
    const sessions = new Map(); // name -> {live}
    const fakeCx = {
      list: () => [], groups: () => [],
      get: (n) => (sessions.has(n) ? { name: n, ...sessions.get(n) } : undefined),
      create: async (n) => (sessions.set(n, { live: true }), { name: n, live: true }),
      kill: async (n) => (sessions.get(n).live = false),
      resume: async (n) => (sessions.get(n).live = true, { session: { name: n, live: true } }),
      rename: async (n, to) => (sessions.set(to, sessions.get(n)), sessions.delete(n), { name: to, live: true }),
    };
    let now = 1_000_000;
    const creates = new internals.RemoteCreates();
    const mk = () => new internals.RpcConnection(fakeCx, { creates, now: () => now, home });
    const one = mk();
    const two = mk(); // another device's channel, same link
    let id = 0;
    const call = async (c, op, args) => JSON.parse(dec.decode((await c.handle(enc.encode(JSON.stringify({ id: ++id, op, args }))))[0]));
    const create = (c, n) => call(c, "create", { name: n });
    assert.equal((await create(one, "n0")).ok, true);
    const fast = (await create(one, "n1")).error;
    assert.deepEqual([fast.code, fast.reason], ["RATE", "create_interval"], "second create inside 5 s");
    assert.equal((await create(two, "n1")).error.reason, "create_interval", "the interval is per instance, not per channel");
    now += 4999;
    assert.equal((await create(one, "n1")).error.code, "RATE");
    now += 1;
    assert.equal((await create(two, "n1")).ok, true);
    for (let i = 2; i < 20; i++) {
      now += 5000;
      assert.equal((await create(i % 2 ? one : two, `n${i}`)).ok, true, `n${i}`);
    }
    assert.equal([...sessions.values()].filter((s) => s.live).length, 20);
    now += 5000;
    const over = await create(one, "n20");
    assert.equal(over.error.code, "RATE");
    assert.equal(over.error.reason, "sessions_cap", "the cap, not the interval (the 5 s had passed)");
    assert.match(over.error.message, /too many sessions/);
    assert.equal(sessions.has("n20"), false);
    // A session made some other way does not count; killing one remote session frees a slot.
    sessions.set("local1", { live: true });
    assert.equal((await call(one, "kill", { name: "n3" })).ok, true);
    now += 5000;
    assert.equal((await create(two, "n20")).ok, true);
    // kill + resume must not get round the cap.
    now += 5000;
    assert.equal((await create(one, "n21")).error.code, "RATE");
    assert.equal((await call(one, "resume", { name: "n3" })).error.reason, "sessions_cap");
    assert.equal(sessions.get("n3").live, false);
    await call(one, "kill", { name: "n4" });
    assert.equal((await call(one, "resume", { name: "n3" })).ok, true);
    // A rename keeps counting under the new name.
    assert.equal((await call(one, "rename", { name: "n5", to: "renamed5" })).ok, true);
    assert.ok(creates.names.has("renamed5") && !creates.names.has("n5"));
    now += 5000;
    assert.equal((await create(one, "n22")).error.code, "RATE");
    // Failures before the limits (bad dir) cost no interval.
    const fresh = new internals.RemoteCreates();
    const c3 = new internals.RpcConnection(fakeCx, { creates: fresh, now: () => now, home });
    assert.equal((await call(c3, "create", { name: "z1", dir: "relative" })).error.code, "BAD_REQUEST");
    assert.equal((await create(c3, "z1")).ok, true);
  });

  test("test knobs: only a finite number above zero counts; anything else is the default", () => {
    for (const bad of [undefined, "", " ", "abc", "-5", "0", "Infinity", "-Infinity", "NaN", "1e999"]) {
      assert.equal(internals.positiveFinite(bad), undefined, JSON.stringify(bad));
    }
    assert.equal(internals.positiveFinite("250"), 250);
    assert.equal(internals.positiveFinite("0.5"), 0.5);
  });

  test("a failure to clear the relayUnknown mark after a KK is logged (pushes stay off until the next KK)", async () => {
    const dir = path.join(tmp, "chan-mark");
    const dev = { id: crypto.randomUUID(), kp: noise.generateKeyPair() };
    internals.savePinnedDevices(dir, [{ deviceId: dev.id, publicKey: dev.kp.publicKey, relayUnknown: true }]);
    const logs = [];
    const out = [];
    const ch = new internals.Channels(dir, identity.clientId, identity.keyPair, {
      send: (_id, m) => out.push(m), log: (event) => logs.push(event), rpc: { cx: { list: () => [], get: () => undefined } },
    });
    ch.peerUp(dev.id); // reads the pin: marked
    // The devices file becomes unwritable for the update (a directory where the file was).
    const file = path.join(dir, "devices.json");
    fs.rmSync(file);
    fs.mkdirSync(file);
    const hs = noise.createHandshake({ pattern: "KK", initiator: true, prologue: noise.prologue("kk", identity.clientId, dev.id), s: dev.kp, rs: identity.keyPair.publicKey });
    ch.receive(dev.id, hs.writeMessage(enc.encode(JSON.stringify({ v: 1 }))));
    await until(() => logs.includes("relay_unknown_mark_not_cleared"), 3000, "the failure to be logged");
    assert.ok(logs.includes("channel_open"), "the channel itself opened");
    fs.rmSync(file, { recursive: true });
  });

  test("the create count is one per link: a second device's channel shares it (Channels)", async () => {
    const dir = path.join(tmp, "chan-share");
    const devs = [crypto.randomUUID(), crypto.randomUUID()].map((id) => ({ id, kp: noise.generateKeyPair() }));
    internals.savePinnedDevices(dir, devs.map((d) => ({ deviceId: d.id, publicKey: d.kp.publicKey })));
    const made = new Set();
    const fakeCx = {
      list: () => [], groups: () => [], get: (n) => (made.has(n) ? { name: n, live: true } : undefined),
      create: async (n) => (made.add(n), { name: n, live: true }),
    };
    const out = new Map();
    const ch = new internals.Channels(dir, identity.clientId, identity.keyPair, {
      send: (id, m) => (out.get(id) ?? out.set(id, []).get(id)).push(m), log: () => {},
      rpc: { cx: fakeCx, home: fs.realpathSync(tmp), maxRemoteSessions: 1, createIntervalMs: 0 },
    });
    const open = (d) => {
      ch.peerUp(d.id);
      const hs = noise.createHandshake({ pattern: "KK", initiator: true, prologue: noise.prologue("kk", identity.clientId, d.id), s: d.kp, rs: identity.keyPair.publicKey });
      ch.receive(d.id, hs.writeMessage(enc.encode(JSON.stringify({ v: 1 }))));
      hs.readMessage(out.get(d.id).shift());
      d.t = noise.transportOf(hs);
    };
    const call = async (d, rid, n) => {
      ch.receive(d.id, d.t.encrypt(enc.encode(JSON.stringify({ id: rid, op: "create", args: { name: n } }))));
      await until(() => out.get(d.id).length > 0, 2000, "a reply");
      return JSON.parse(dec.decode(d.t.decrypt(out.get(d.id).shift())));
    };
    devs.forEach(open);
    assert.equal((await call(devs[0], 1, "share1")).ok, true);
    const second = await call(devs[1], 1, "share2");
    assert.equal(second.error?.code, "RATE", "the other device's create counts against the same cap");
    assert.equal(second.error?.reason, "sessions_cap");
    assert.equal(made.has("share2"), false);
  });

  test("create: the new session runs in a clean environment (no CLAMUX_* of the link or of a parent session)", async () => {
    const r = await A.rpc("create", { name: "r1", dir: tmp }, { timeoutMs: 20_000 });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.result.name, "r1");
    assert.ok(!("transcriptPath" in r.result));
    await cx.waitForIdle("r1", { timeoutMs: 10_000 });
    const env = JSON.parse(fs.readFileSync(path.join(ENV.FAKE_ENV_DIR, "r1.json"), "utf8"));
    const clamuxVars = Object.keys(env).filter((k) => k.startsWith("CLAMUX_")).sort();
    // Only the session's own identity (set by its host); CLAMUX_HOME is not set in this test.
    assert.deepEqual(clamuxVars.filter((k) => !["CLAMUX_ID", "CLAMUX_NAME", "CLAMUX_NOTIFY"].includes(k)), []);
    assert.equal(env.CLAMUX_NAME, "r1", "its own name, not the link's parent session");
    assert.notEqual(env.CLAMUX_ID, "abc123");
    assert.ok(!Object.values(env).includes("must-not-reach-a-session"));
    assert.equal(env.CLAUDECODE, undefined);
    assert.equal(env.CLAMUX_RELAY_URL, undefined);
    assert.equal((await A.rpc("create", { name: "r1", dir: tmp })).error.code, "BAD_REQUEST", "name taken");
  });

  test("send: text rules, BUSY while working, force only when asked; markRead; lastAnswer", async () => {
    const send = (text, extra = {}) => A.rpc("send", { name: "r1", text, ...extra });
    for (const bad of ["", "   \n ", "a\x1b[201~b", "bell\x07", "nul\x00", "del\x7f", "c1\x85", "x".repeat(16_001), "lone\ud800"]) {
      assert.equal((await send(bad)).error.code, "BAD_REQUEST", JSON.stringify(bad.slice(0, 12)));
    }
    assert.equal(cx.get("r1").state, "idle", "nothing was typed");
    assert.equal((await send("SECRET-PROMPT-qwerty\tindent")).ok, true);
    await until(() => cx.get("r1").state === "working", 5000, "working");
    const busy = await send("again");
    assert.equal(busy.error.code, "BUSY");
    assert.equal((await A.rpc("send", { name: "r1", text: "again", force: "yes" })).error.code, "BAD_REQUEST");
    assert.equal((await send("forced", { force: true })).ok, true);
    await until(() => cx.get("r1").state === "idle" && /answer: forced/.test(cx.peek("r1")), 15_000, "both turns done");
    assert.match(await cx.screen("r1"), /answer: SECRET-PROMPT-qwerty {4}indent/, "a tab became four spaces");
    await until(() => cx.get("r1").unread, 5000, "unread");
    assert.equal((await A.rpc("markRead", { name: "r1" })).ok, true);
    assert.equal(cx.get("r1").unread, false);
    assert.equal((await A.rpc("lastAnswer", { name: "r1" })).ok, true);
    assert.equal((await A.rpc("send", { name: "ghost", text: "hi" })).error.code, "NOT_FOUND");
  });

  test("send text normalization: CR LF and CR become LF, tab four spaces, other controls refused", () => {
    assert.equal(internals.normalizeSendText("a\r\nb\rc\td"), "a\nb\nc    d");
    assert.equal(internals.normalizeSendText("ok ünïcødé 🙂"), "ok ünïcødé 🙂");
    for (const bad of ["\x1b", "\x00", "\x08", "\x0b", "\x7f", "\x9b", "\udc00x", "", " \n"]) assert.equal(internals.normalizeSendText(`a${bad}`.slice(bad === "" || bad === " \n" ? 1 : 0)), null, JSON.stringify(bad));
    assert.equal(internals.normalizeSendText("x".repeat(internals.MAX_SEND_CHARS)).length, internals.MAX_SEND_CHARS);
    assert.equal(internals.normalizeSendText("x".repeat(internals.MAX_SEND_CHARS + 1)), null);
  });

  test("press: only the allowed keys, at most 16 per request", async () => {
    assert.equal((await A.rpc("press", { name: "r1", keys: ["Down", "Up", "y", "n", "1", "9", "Space", "BSpace"] })).ok, true);
    for (const keys of [["Home"], ["C-d"], ["ls\r"], ["0"], ["Enter", "rm -rf"], [], Array(17).fill("Up"), "Enter"]) {
      assert.equal((await A.rpc("press", { name: "r1", keys })).error.code, "BAD_REQUEST", JSON.stringify(keys));
    }
    assert.equal((await A.rpc("press", { name: "ghost", keys: ["Enter"] })).error.code, "NOT_FOUND");
  });

  test("live events: state transitions and the subscribed screen (only when it changes, at most 2/s), one screen per channel", async () => {
    A.events = [];
    const sub = await A.rpc("subscribe", { states: true, screen: "r1" });
    assert.deepEqual(sub.result, { states: true, screen: "r1" });
    await until(() => A.events.some((e) => e.ev === "screen"), 3000, "the first screen");
    await sleep(1500);
    assert.equal(A.events.filter((e) => e.ev === "screen").length, 1, "an idle screen that does not change is sent once");
    await A.rpc("send", { name: "r1", text: "go" });
    await until(() => A.events.some((e) => e.ev === "state" && e.name === "r1" && e.to === "working"), 5000, "state working");
    await cx.waitForIdle("r1", { timeoutMs: 15_000 });
    await until(() => A.events.some((e) => e.ev === "state" && e.name === "r1" && e.to === "idle"), 5000, "state idle");
    const st = A.events.find((e) => e.ev === "state" && e.to === "working");
    assert.equal(st.from, "idle");
    assert.ok(st.session && !("transcriptPath" in st.session));
    const screens = A.events.filter((e) => e.ev === "screen");
    assert.ok(screens.length >= 2, "the screen changed while it worked");
    for (let i = 1; i < screens.length; i++) assert.ok(screens[i].at - screens[i - 1].at >= 400, `throttled: ${screens[i].at - screens[i - 1].at} ms`);
    assert.ok(screens.every((e) => e.name === "r1" && typeof e.text === "string"));
    // A new subscribe replaces the old one: screens of s1 only.
    assert.equal((await A.rpc("subscribe", { states: false, screen: "s1" })).ok, true);
    await sleep(800);
    A.events = [];
    await A.rpc("send", { name: "r1", text: "go again" });
    await sleep(1500);
    assert.ok(A.events.every((e) => e.ev === "screen" && e.name === "s1"), JSON.stringify(A.events.map((e) => [e.ev, e.name])));
    assert.equal((await A.rpc("subscribe", { states: true, screen: "ghost" })).error.code, "NOT_FOUND");
    assert.equal((await A.rpc("subscribe", { states: true, screen: ["r1", "s1"] })).error.code, "BAD_REQUEST");
    assert.equal((await A.rpc("unsubscribe", {})).ok, true);
    await cx.waitForIdle("r1", { timeoutMs: 15_000 });
    A.events = [];
    await cx.send("s1", "change the screen");
    await sleep(1500);
    assert.deepEqual(A.events, [], "nothing after unsubscribe");
  });

  test("live events stop when the device disconnects", async () => {
    const D = newDevice();
    await D.connect();
    await D.ready();
    assert.equal((await D.rpc("subscribe", { states: true, screen: "s1" })).ok, true);
    await until(() => (D.events ?? []).length > 0, 3000, "an event");
    D.close();
    await until(() => !relay.devices.has(D.id), 3000, "gone from the relay");
    await sleep(300);
    const before = relay.linkFramesOut.filter((f) => f.to === D.id).length;
    await cx.send("s1", "more screen changes");
    await cx.waitForIdle("s1", { timeoutMs: 8000 });
    await sleep(1200);
    assert.equal(relay.linkFramesOut.filter((f) => f.to === D.id).length, before, "no frame for a device that left");
  });

  test("a channel that goes away (peer down, reset, dead) stops its subscription's polling at once", async () => {
    const dir = path.join(tmp, "chan-unit");
    const kp = noise.generateKeyPair();
    const dev = crypto.randomUUID();
    internals.savePinnedDevices(dir, [{ deviceId: dev, publicKey: kp.publicKey }]);
    let screens = 0;
    const fakeCx = { list: () => [], get: () => ({ name: "s1" }), screen: async () => `t${++screens}` };
    for (const drop of ["peerDown", "reset", "garbage"]) {
      const out = [];
      const ch = new internals.Channels(dir, identity.clientId, identity.keyPair, {
        send: (_id, m) => out.push(m), log: () => {}, rpc: { cx: fakeCx, tickMs: 20 },
      });
      ch.peerUp(dev);
      const hs = noise.createHandshake({ pattern: "KK", initiator: true, prologue: noise.prologue("kk", identity.clientId, dev), s: kp, rs: identity.keyPair.publicKey });
      ch.receive(dev, hs.writeMessage(enc.encode(JSON.stringify({ v: 1 }))));
      hs.readMessage(out.shift());
      const t = noise.transportOf(hs);
      ch.receive(dev, t.encrypt(enc.encode(JSON.stringify({ id: 1, op: "subscribe", args: { states: false, screen: "s1" } }))));
      await until(() => screens > 3, 2000, "polling");
      if (drop === "peerDown") ch.peerDown(dev);
      else if (drop === "reset") ch.reset();
      else ch.receive(dev, new Uint8Array(40)); // fails AEAD: the channel is dead
      await sleep(60);
      const at = screens;
      await sleep(200);
      assert.ok(screens - at <= 1, `${drop}: still polling (${screens - at} more)`);
    }
  });

  test("kill, resume and rename go through the SDK; an action is never repeated by the link", async () => {
    assert.equal((await A.rpc("kill", { name: "r1" })).ok, true);
    await until(() => !cx.get("r1").live, 5000, "killed");
    assert.ok(cx.get("r1").resumable, "kill keeps it saved (never forget)");
    const res = await A.rpc("resume", { name: "r1" }, { timeoutMs: 20_000 });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    assert.equal(res.result.live, true);
    await cx.waitForIdle("r1", { timeoutMs: 10_000 });
    assert.equal((await A.rpc("resume", { name: "r1" })).error.code, "BAD_REQUEST", "already running");
    const ren = await A.rpc("rename", { name: "r1", to: "r2" });
    assert.equal(ren.ok, true, JSON.stringify(ren.error));
    assert.equal(ren.result.name, "r2");
    assert.equal((await A.rpc("rename", { name: "r2", to: "s1" })).error.code, "BAD_REQUEST", "taken");
    assert.equal((await A.rpc("rename", { name: "r2", to: "../x" })).error.code, "BAD_REQUEST");
    // A repeated id is refused and does nothing: the kill is not run twice.
    const id = A.nextId++;
    assert.equal((await A.rpc("kill", { name: "r2" }, { id })).ok, true);
    await until(() => !cx.get("r2").live, 5000, "killed");
    await cx.resume("r2");
    assert.equal((await A.rpc("kill", { name: "r2" }, { id })).error.code, "BAD_REQUEST");
    assert.equal(cx.get("r2").live, true, "the repeated kill did nothing");
    await cx.kill("r2");
  });

  test("audit: the link logs op, session and outcome, never the text of a send", () => {
    const out = links.map((h) => h.out).join("\n");
    assert.match(out, /link: rpc send r1: ok \(device /);
    assert.match(out, /link: rpc send r1: BUSY \(device /);
    assert.match(out, /link: rpc create r1: ok/);
    assert.match(out, /link: rpc press: BAD_REQUEST/);
    assert.match(out, /link: rpc kill r1: ok/);
    assert.ok(!out.includes("SECRET-PROMPT"), "no send text in the log");
    assert.ok(!out.includes("change the screen"));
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
    assert.equal(ra.result.length, cx.list().length);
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

  test("more than 16 requests in flight on one channel: the excess gets RATE (not BUSY), every request gets an answer", async () => {
    const replies = await within(A.burst("screen", { name: "s1" }, 40), 15_000, "40 replies");
    const rate = replies.filter((r) => r.ok === false && r.error.code === "RATE");
    assert.ok(rate.length >= 1, "some RATE");
    assert.ok(rate.every((r) => r.error.reason === "in_flight"), "in_flight");
    // Other errors carry no reason.
    assert.equal((await A.rpc("get", { name: "ghost" })).error.reason, undefined);
    assert.ok(!replies.some((r) => r.ok === false && r.error.code === "BUSY"), "BUSY is only for a busy session");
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

  test("not logged in, or a session that has ended: by hand exit 3; as the service (CLAMUX_LINK_SERVICE=1) exit 0, so nothing restarts it in a loop", async () => {
    const other = fs.mkdtempSync("/tmp/clxe-");
    try {
      const run = (service) => new Promise((resolve) => {
        const env = { ...ENV, HOME: other, USERPROFILE: other };
        if (!service) delete env.CLAMUX_LINK_SERVICE;
        const p = spawn(process.execPath, [path.join(root, "dist/cli.js"), "remote", "link", "run"], { env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        const t = setTimeout(() => p.kill("SIGKILL"), 15_000);
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (out += d));
        p.on("close", (code) => (clearTimeout(t), outputs.push(out), resolve({ code, out })));
      });
      const none = await run(false);
      assert.equal(none.code, internals.LINK_EXIT_NEEDS_LOGIN, none.out);
      assert.equal(internals.LINK_EXIT_NEEDS_LOGIN, 3);
      assert.match(none.out, /link: not logged in; run `clamux remote login`.*not restarted by itself/);
      // Read before the environment is scrubbed, or this would be 3 too.
      assert.equal((await run(true)).code, 0);
      const dir = path.join(other, ".clamux", "link");
      internals.loadOrCreateIdentity(dir);
      internals.saveSession(dir, relayUrl, {
        accountId: "11111111-2222-4333-8444-555555555555", accessToken: "expired-access",
        accessTokenExpiresAt: new Date(Date.now() - 3_600_000).toISOString(), refreshToken: "revoked-refresh",
        refreshTokenExpiresAt: new Date(Date.now() - 1000).toISOString(),
      });
      const ended = await run(false);
      assert.equal(ended.code, 3, ended.out);
      // The ended session was cleared: an identity with no tokens is "not logged in" too, not a plain failure.
      assert.ok(!fs.existsSync(path.join(dir, "tokens.json")));
      const noTokens = await run(false);
      assert.equal(noTokens.code, 3, noTokens.out);
      assert.match(noTokens.out, /link: not logged in; run `clamux remote login`.*not restarted by itself/);
      assert.equal((await run(true)).code, 0, "as the service");
      assert.match(ended.out, /link: your remote session has ended.*not restarted by itself/);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  test("no token, key, screen or reply text in anything the link printed", () => {
    const all = outputs.join("\n");
    for (const s of [ACCESS, REFRESH, ...relay.issued, b64u(identity.keyPair.secretKey), "ready args=", "zzzzzzzzzz", "SECRET-PROMPT"]) {
      assert.ok(!all.includes(s), `output contains ${s.slice(0, 8)}…`);
    }
  });
});

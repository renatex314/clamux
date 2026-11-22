// The link with the doorbell, pushes and the entitlement rules (protocol v1 §0.1, §3.2, §6/§6.1), against one fake
// server playing the relay, Firebase Auth and the RTDB event stream; fake phones use this repo's Noise (dist-test).
// Sessions run the fake `claude`. Everything under a temporary HOME; nothing reaches the network.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync("/tmp/clxw2-");
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, "test/fake-claude.mjs")}" "$@"\n`, { mode: 0o755 });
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

// ---- one fake server: relay + Firebase Auth + RTDB ----
const ACCESS = `at-${crypto.randomBytes(16).toString("hex")}`;
const REFRESH = `rt_${crypto.randomBytes(24).toString("base64url")}`;
const secrets = new Set([ACCESS, REFRESH]);
const remember = (s) => (secrets.add(s), s);
const S = {
  lease: null, leaseCalls: 0, leaseMode: "ok", // "ok" | "no_entitlement"
  tokenCalls: [], idTokens: new Set(),
  streams: new Set(), n: 0, streamMode: "ok", // "ok" | "close-after-put" | "malformed"
  links: [], link: null, upgradeMode: "ok", // "ok" | "402"
  pushes: [], pushModes: new Map(), // deviceId -> queue of answers for /v1/push ("202" when empty)
  devices: new Map(),
};
const json = (res, status, obj, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(obj === undefined ? "" : JSON.stringify(obj));
};
const control = (ws, obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));
const ring = () => {
  S.n++;
  for (const res of S.streams) res.write(`event: put\ndata: ${JSON.stringify({ path: "/", data: { n: S.n, t: Date.now() } })}\n\n`);
};
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const u = new URL(req.url, "http://x");
  const j = body && req.headers["content-type"]?.includes("json") ? JSON.parse(body) : {};
  // Firebase Auth (Identity Toolkit) and RTDB: no relay token.
  if (u.pathname === "/identity/v1/accounts:signInWithCustomToken") {
    const idToken = remember(`id-${crypto.randomBytes(12).toString("hex")}`);
    S.idTokens.add(idToken);
    return json(res, 200, { idToken, refreshToken: remember(`fr-${crypto.randomBytes(8).toString("hex")}`), expiresIn: "3600" });
  }
  if (/^\/wake\/[0-9a-f-]{36}\.json$/.test(u.pathname)) {
    if (!S.idTokens.has(u.searchParams.get("auth"))) return json(res, 401, { error: "Permission denied" });
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (S.streamMode === "malformed") {
      for (let i = 0; i < 5; i++) res.write(`event: put\ndata: {not json ${i}\n\n`);
    }
    res.write(`event: put\ndata: ${JSON.stringify({ path: "/", data: { n: S.n, t: Date.now() } })}\n\n`);
    if (S.streamMode === "close-after-put") return res.end();
    S.streams.add(res);
    res.on("close", () => S.streams.delete(res));
    return;
  }
  if (u.pathname === "/v1/auth/refresh") {
    return json(res, 200, { tokenType: "Bearer", accountId: "11111111-2222-4333-8444-555555555555", accessToken: ACCESS,
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshToken: REFRESH,
      refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  }
  if (req.headers.authorization !== `Bearer ${ACCESS}`) return json(res, 401, { error: "unauthorized" });
  const route = `${req.method} ${u.pathname}`;
  if (route === "POST /v1/instances/me/lease") {
    S.leaseCalls++;
    if (S.leaseMode === "no_entitlement") return json(res, 402, { error: "no_entitlement" });
    S.lease = { runId: j.runId, expiresAt: new Date(Date.now() + 900_000).toISOString() };
    return json(res, 200, { ...S.lease, ttlSeconds: 900, renewAfterSeconds: 300, renewed: false });
  }
  if (route === "DELETE /v1/instances/me/lease") {
    S.lease = null;
    res.writeHead(204);
    return res.end();
  }
  if (route === "POST /v1/firebase/token") {
    S.tokenCalls.push(Date.now());
    if (S.lease?.runId !== j.runId) return json(res, 409, { error: "no_lease" });
    return json(res, 200, { token: remember(`ct-${crypto.randomBytes(12).toString("hex")}`), leaseExp: Date.now() + (S.leaseExpMs ?? 900_000) });
  }
  if (route === "POST /v1/push") {
    S.pushes.push(j);
    const mode = S.pushModes.get(j.device)?.shift() ?? "202";
    if (mode === "202") {
      res.writeHead(202);
      return res.end();
    }
    const [status, error, retry] = mode.split(":");
    return json(res, Number(status), { error }, retry ? { "retry-after": retry } : {});
  }
  json(res, 404, { error: "not_found" });
});
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url, "http://x");
  const auth = req.headers.authorization ?? "";
  const mode = u.searchParams.get("mode");
  if (mode === "link" && S.upgradeMode === "402") return socket.end("HTTP/1.1 402 Payment Required\r\ncontent-length: 0\r\n\r\n");
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (mode === "link") {
      if (auth !== `Bearer ${ACCESS}` || S.lease?.runId !== u.searchParams.get("run")) return ws.close(4409);
      const entry = { ws, openedAt: Date.now(), closedAt: null };
      S.links.push(entry);
      S.link = ws;
      for (const [id, d] of S.devices) {
        control(ws, { t: "peer", state: "up", device: id, mode: "device" });
        control(d, { t: "peer", state: "up" });
      }
      ws.on("message", (data, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.from(data);
        const h = buf.subarray(0, 16).toString("hex");
        const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
        S.devices.get(id)?.send(buf.subarray(16), { binary: true });
      });
      ws.on("close", () => {
        entry.closedAt = Date.now();
        if (S.link !== ws) return;
        S.link = null;
        for (const d of S.devices.values()) control(d, { t: "peer", state: "down" });
      });
      return;
    }
    const id = /^Bearer dev-(.+)$/.exec(auth)?.[1];
    S.devices.set(id, ws);
    if (S.link) {
      control(S.link, { t: "peer", state: "up", device: id, mode: "device" });
      control(ws, { t: "peer", state: "up" });
    }
    ws.on("message", (data, isBinary) => {
      if (isBinary && S.link) S.link.send(Buffer.concat([Buffer.from(id.replace(/-/g, ""), "hex"), Buffer.from(data)]), { binary: true });
    });
    ws.on("close", () => {
      if (S.devices.get(id) !== ws) return;
      S.devices.delete(id);
      if (S.link) control(S.link, { t: "peer", state: "down", device: id });
    });
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---- this instance ----
const { identity } = internals.loadOrCreateIdentity(linkDir);
internals.saveSession(linkDir, base, {
  accountId: "11111111-2222-4333-8444-555555555555", accessToken: ACCESS,
  accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshToken: REFRESH,
  refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
});
const phones = [];
function phone() {
  const p = { id: crypto.randomUUID(), kp: noise.generateKeyPair() };
  phones.push(p);
  internals.savePinnedDevices(linkDir, phones.map((x) => ({ deviceId: x.id, publicKey: x.kp.publicKey, ...(x.pushSeq ? { pushSeq: x.pushSeq } : {}) })));
  return p;
}
/** Opens a KK channel as a phone would; resolves when it is open. */
function connect(p) {
  const ws = new WebSocket(`${base.replace("http", "ws")}/v1/connect?mode=device&instance=${identity.clientId}`, { headers: { authorization: `Bearer dev-${p.id}` } });
  p.ws = ws;
  p.transport = null;
  ws.on("message", (data, isBinary) => {
    if (!isBinary) {
      if (JSON.parse(String(data)).state !== "up") return;
      p.hs = noise.createHandshake({ pattern: "KK", initiator: true, prologue: noise.prologue("kk", identity.clientId, p.id), s: p.kp, rs: identity.keyPair.publicKey });
      ws.send(p.hs.writeMessage(enc.encode(JSON.stringify({ v: 1 }))), { binary: true });
      return;
    }
    if (!p.transport) {
      p.hs.readMessage(new Uint8Array(data));
      p.transport = noise.transportOf(p.hs);
    }
  });
  return until(() => p.transport, 8000, "KK channel");
}
/** The push as the phone decrypts it. */
const openPush = (p, c) => {
  const raw = noise.openOneWay({ prologue: noise.prologue("push", identity.clientId, p.id), s: p.kp, rs: identity.keyPair.publicKey }, Buffer.from(c, "base64url"));
  assert.equal(raw.length, 256);
  return JSON.parse(dec.decode(raw).trimEnd());
};

const FIREBASE = {
  CLAMUX_FIREBASE_API_KEY: "fake-api-key", CLAMUX_FIREBASE_RTDB_URL: base, CLAMUX_FIREBASE_RTDB_NS: "demo-clamux-default-rtdb",
  CLAMUX_FIREBASE_IDENTITY_URL: `${base}/identity`, CLAMUX_FIREBASE_SECURETOKEN_URL: `${base}/securetoken`,
};
const ENV = {
  PATH: process.env.PATH, HOME: tmp, USERPROFILE: tmp, TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8",
  CLAMUX_RELAY_URL: base, CLAMUX_GOOGLE_CLIENT_ID: "test-client",
  CLAMUX_TEST_PUSH_GROUP_MS: "1", // the tests run many turns of one session in a row
};
const outputs = [];
const links = [];
/** Starts a link; any link a previous (failed) test left running is killed first. */
async function startLink(env) {
  for (const old of links) {
    if (old.code !== undefined) continue;
    old.p.kill("SIGKILL");
    await within(old.exited, 10_000, "an old link to exit");
  }
  const p = spawn(process.execPath, [path.join(root, "dist/cli.js"), "remote", "link", "run"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const h = { p, out: "", code: undefined };
  links.push(h);
  p.stdout.on("data", (d) => (h.out += d));
  p.stderr.on("data", (d) => (h.out += d));
  h.exited = new Promise((r) => p.on("close", (c) => ((h.code = c), outputs.push(h.out), r(c))));
  h.waitFor = (re, ms = 8000) => until(() => re.test(h.out), ms, String(re));
  h.stop = async () => {
    if (h.code === undefined) h.p.kill("SIGTERM");
    return within(h.exited, 10_000, "the link to exit");
  };
  return h;
}

describe("link: doorbell, pushes, entitlement", { timeout: 240_000 }, () => {
  const cx = new Clamux();
  before(async () => {
    await cx.create("s1", { dir: tmp });
    await cx.waitForIdle("s1", { timeoutMs: 8000 });
  });
  after(async () => {
    for (const h of links) if (h.code === undefined) h.p.kill("SIGKILL");
    for (const s of cx.list().filter((x) => x.live)) await cx.kill(s.name).catch(() => {});
    for (const d of S.devices.values()) d.terminate();
    for (const r of S.streams) r.destroy();
    wss.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // -- the doorbell --

  test("with the doorbell the link holds the lease, listens, and opens the WebSocket only on a ring", async () => {
    const link = await startLink({ ...ENV, ...FIREBASE, CLAMUX_TEST_LINK_IDLE_MS: "1500" });
    await link.waitFor(/wake: listening/);
    await sleep(500);
    assert.equal(S.links.length, 0, "no WebSocket before a ring");
    ring();
    await until(() => S.link, 8000, "the link to connect");
    await link.waitFor(/the doorbell rang; connecting/);
    // 2 min (here 1.5 s) without a device: closes and keeps listening.
    await until(() => S.links.at(-1).closedAt, 6000, "the idle close");
    assert.ok(S.links.at(-1).closedAt - S.links.at(-1).openedAt >= 1400);
    await link.waitFor(/no device for 2 s; closing the connection, listening to the doorbell/);
    // A ring opens it again; a connected device keeps it open past the idle time.
    const p = phone();
    ring();
    await until(() => S.link, 8000, "the link to reconnect");
    await connect(p);
    await sleep(2500);
    assert.ok(S.link, "a device is connected: no idle close");
    p.ws.close();
    await until(() => !S.link, 6000, "the idle close after the device left");
    assert.equal(await link.stop(), 0);
    await until(() => S.streams.size === 0, 5000, "the stream to close with the link");
  });

  test("redirects of the stream: only 307/302, https, an RTDB host, origin only, at most 2 hops, logged as 'redirected'", async () => {
    const cur = new URL("http://127.0.0.1:1/wake/x.json?ns=n&auth=SECRET");
    const R = internals.streamRedirect;
    // 1. only 307 and 302
    for (const st of [301, 303, 308, 300]) assert.equal(R(st, "https://a.firebaseio.com/", cur), null, String(st));
    assert.ok(R(307, "https://a.firebaseio.com/", cur) && R(302, "https://a.firebaseio.com/", cur));
    // 2. https only
    assert.equal(R(307, "http://a.firebaseio.com/", cur), null);
    // 3. an RTDB host, on the parsed lowercase hostname
    for (const bad of ["https://evil.com/", "https://firebaseio.com/", "https://a.firebaseio.com.evil.com/", "https://evilfirebaseio.com/", "https://a.firebaseio.com@evil.com/"]) {
      assert.equal(R(307, bad, cur), null, bad);
    }
    assert.ok(R(307, "https://A.FIREBASEIO.COM/", cur));
    assert.ok(R(307, "https://db-1.europe-west1.firebasedatabase.app/", cur));
    // 4. origin only: our own path and query; anything in the Location's path, query or userinfo is dropped
    assert.equal(R(307, "https://u:p@b.firebaseio.com/other?auth=EVIL#f", cur).toString(), "https://b.firebaseio.com/wake/x.json?ns=n&auth=SECRET");
    // 8. a missing or unparseable Location
    assert.equal(R(307, null, cur), null);
    assert.equal(R(307, "https://[bad", cur), null);
    // 5 + 6: the loop follows 2 hops, refuses a 3rd, and logs only "redirected"
    const logs = [];
    const fakeFetch = (hops) => {
      const calls = [];
      const f = async (url, init) => {
        calls.push({ url: String(url), redirect: init.redirect });
        if (calls.length <= hops) return new Response(null, { status: 307, headers: { location: `https://h${calls.length}.firebaseio.com/x?auth=LEAK` } });
        return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
      };
      return { f, calls };
    };
    const two = fakeFetch(2);
    const r2 = await internals.openEventStream(cur, new AbortController().signal, (l) => logs.push(l), two.f);
    assert.equal(r2.ok, true);
    assert.deepEqual(two.calls.map((c) => c.url), [cur.toString(), "https://h1.firebaseio.com/wake/x.json?ns=n&auth=SECRET", "https://h2.firebaseio.com/wake/x.json?ns=n&auth=SECRET"]);
    assert.ok(two.calls.every((c) => c.redirect === "manual"));
    assert.deepEqual(logs, ["wake: redirected", "wake: redirected"]);
    const three = fakeFetch(3);
    const r3 = await internals.openEventStream(cur, new AbortController().signal, () => {}, three.f);
    assert.equal(r3.ok, false);
    assert.equal(three.calls.length, 3);
    assert.equal(internals.MAX_STREAM_REDIRECTS, 2);
  });

  test("7. every other request refuses redirects (the relay's token call is not followed)", async () => {
    const other = http.createServer((req, res) => {
      if (req.url === "/v1/firebase/token") {
        res.writeHead(307, { location: `${base}/v1/firebase/token` });
        return res.end();
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => other.listen(0, "127.0.0.1", r));
    const calls = S.tokenCalls.length;
    const ac = new AbortController();
    const logs = [];
    const w = internals.startWakeListener({
      relayUrl: `http://127.0.0.1:${other.address().port}`, instanceId: identity.clientId, runId: crypto.randomUUID(),
      firebase: internals.loadFirebaseConfig({ ...FIREBASE }, "/nonexistent"), getAccessToken: async () => ACCESS,
      lease: ac.signal, onRing: () => {}, onLog: (l) => logs.push(l), timing: { backoffBaseMs: 50, backoffMaxMs: 100 },
    });
    await until(() => logs.some((l) => /could not get a doorbell token/.test(l)), 5000, "the token failure");
    ac.abort();
    await w.done;
    other.close();
    assert.equal(S.tokenCalls.length, calls, "the redirect target was never requested");
  });

  test("D2: the RTDB URL must be https on a Firebase RTDB host (http only for the local emulator, with a namespace)", () => {
    const load = (rtdb, ns) => internals.loadFirebaseConfig({ CLAMUX_FIREBASE_API_KEY: "k", CLAMUX_FIREBASE_RTDB_URL: rtdb, ...(ns ? { CLAMUX_FIREBASE_RTDB_NS: ns } : {}) }, "/nonexistent");
    assert.ok(load("https://clamux-default-rtdb.firebaseio.com"));
    assert.ok(load("https://db.europe-west1.firebasedatabase.app"));
    assert.ok(load("http://127.0.0.1:9100", "demo-clamux-default-rtdb"));
    for (const [u, ns] of [["https://evil.com"], ["http://127.0.0.1:9100"], ["https://firebaseio.com"], ["https://a.firebaseio.com/sub"], ["http://evil.com", "ns"]]) {
      assert.throws(() => load(u, ns), /RTDB URL/, u);
    }
  });

  test("a stream that keeps dropping waits 3 min between new tokens; malformed events log once a minute", async () => {
    assert.equal(internals.WAKE_TIMING.minDropMintIntervalMs, 180_000);
    assert.equal(internals.WAKE_TIMING.malformedLogIntervalMs, 60_000);
    S.streamMode = "close-after-put";
    S.leaseExpMs = 10_000; // under the open margin: every drop needs a new custom token
    const runId = crypto.randomUUID();
    S.lease = { runId, expiresAt: new Date(Date.now() + 900_000).toISOString() };
    const ac = new AbortController();
    const before = S.tokenCalls.length;
    const w = internals.startWakeListener({
      relayUrl: base, instanceId: identity.clientId, runId, firebase: internals.loadFirebaseConfig({ ...FIREBASE }, "/nonexistent"),
      getAccessToken: async () => ACCESS, lease: ac.signal, onRing: () => {}, onLog: () => {},
      timing: { minDropMintIntervalMs: 700, backoffBaseMs: 10, backoffMaxMs: 20 },
    });
    await until(() => S.tokenCalls.length >= before + 3, 8000, "three token requests");
    ac.abort();
    await w.done;
    const t = S.tokenCalls.slice(before);
    for (let i = 1; i < t.length; i++) assert.ok(t[i] - t[i - 1] >= 650, `interval ${t[i] - t[i - 1]} ms`);
    // malformed events: 5 in a row, one log line
    S.streamMode = "malformed";
    S.leaseExpMs = 900_000;
    const ac2 = new AbortController();
    const logs = [];
    const w2 = internals.startWakeListener({
      relayUrl: base, instanceId: identity.clientId, runId, firebase: internals.loadFirebaseConfig({ ...FIREBASE }, "/nonexistent"),
      getAccessToken: async () => ACCESS, lease: ac2.signal, onRing: () => {}, onLog: (l) => logs.push(l),
    });
    await until(() => logs.some((l) => /listening/.test(l)), 5000, "listening");
    ac2.abort();
    await w2.done;
    assert.equal(logs.filter((l) => /malformed/.test(l)).length, 1);
    S.streamMode = "ok";
    S.lease = null;
  });

  // -- pushes --

  test("a finished turn is pushed to every paired phone that is not connected, sealed for its key (Noise_K, 256 bytes)", async () => {
    const away = phone();
    const here = phone();
    const link = await startLink({ ...ENV }); // without the doorbell: connected all the time
    await link.waitFor(/link: online/);
    await connect(here);
    S.pushes.length = 0;
    await cx.send("s1", "hello");
    await until(() => S.pushes.length >= 1, 10_000, "a push");
    await sleep(500);
    const got = S.pushes.map((x) => x.device);
    assert.ok(!got.includes(here.id), "the connected phone gets no push");
    assert.deepEqual(got.sort(), phones.filter((x) => x !== here).map((x) => x.id).sort(), "every other paired phone does");
    const p = S.pushes.find((x) => x.device === away.id);
    assert.deepEqual(Object.keys(p).sort(), ["c", "device", "runId"]);
    assert.equal(p.runId, S.lease.runId);
    assert.equal(p.c.length, 406);
    const m = openPush(away, p.c);
    assert.deepEqual(Object.keys(m), ["v", "seq", "ts", "kind", "session", "group"]);
    assert.equal(m.kind, "done");
    assert.equal(m.session, "s1");
    assert.equal(m.group, null);
    assert.ok(Math.abs(m.ts - Date.now() / 1000) < 30);
    assert.throws(() => openPush(here, p.c), "sealed for the other phone only");
    // waiting (a permission prompt) is pushed too
    await cx.waitForIdle("s1", { timeoutMs: 8000 });
    await sleep(800); // every "done" of that turn is out
    S.pushes.length = 0;
    const hook = (ev) => execFileSync(process.execPath, [path.join(root, "dist/cli.js"), "hook"], { input: JSON.stringify({ hook_event_name: ev, message: "needs permission" }), env: { ...process.env, CLAMUX_NAME: "s1" } });
    hook("UserPromptSubmit"); // a permission prompt comes in the middle of a turn
    await sleep(700);
    hook("Notification");
    await until(() => S.pushes.length >= 1, 10_000, "a waiting push");
    await until(() => S.pushes.some((x) => x.device === away.id), 10_000, "the waiting push to away");
    assert.equal(openPush(away, S.pushes.find((x) => x.device === away.id).c).kind, "waiting");
    hook("Stop");
    await cx.waitForIdle("s1", { timeoutMs: 8000 });
    here.ws.close();
    assert.equal(await link.stop(), 0);
  });

  test("a turn that starts and ends between two polls is still pushed (the state began again)", async () => {
    let rows = [{ name: "q", state: "idle", ageS: 10, group: null }];
    const seen = [];
    const ac = new AbortController();
    const p = new internals.Pusher({ clamux: { list: () => rows }, pollMs: 30, signal: ac.signal, log: () => {} });
    p.notify = (kind, session) => seen.push([kind, session]);
    const run = p.run();
    await sleep(100);
    rows = [{ name: "q", state: "idle", ageS: 0.05, group: null }]; // idle again, since just now: working was never seen
    await sleep(100);
    rows = [{ name: "q", state: "waiting", ageS: 0, group: null }];
    await sleep(100);
    ac.abort();
    await run;
    assert.deepEqual(seen, [["done", "q"], ["waiting", "q"]]);
    assert.deepEqual(internals.pushKind("working", "idle"), "done");
    assert.equal(internals.pushKind("idle", "working"), null);
    assert.equal(internals.pushKind(undefined, "waiting"), null);
  });

  test("one push per (session, kind) per 10 s; a delegation that ends in the same idle period is no 'done'", async () => {
    // Grouping (default 10 s) and marked devices: each notify asks isConnected() once per device it would push to.
    const dir = path.join(tmp, "group-test");
    const keyOf = () => noise.generateKeyPair().publicKey;
    const ok = crypto.randomUUID();
    const marked = crypto.randomUUID();
    internals.savePinnedDevices(dir, [{ deviceId: ok, publicKey: keyOf() }, { deviceId: marked, publicKey: keyOf(), relayUnknown: true }]);
    const asked = [];
    const ac = new AbortController();
    const p = new internals.Pusher({ clamux: { list: () => [] }, signal: ac.signal, log: () => {}, linkDir: dir, isConnected: (id) => (asked.push(id), true) });
    p.notify("done", "q", null);
    p.notify("done", "q", null); // grouped with the first
    p.notify("waiting", "q", null);
    p.notify("done", "r", null);
    await sleep(100);
    ac.abort();
    assert.deepEqual(asked, [ok, ok, ok], "3 notifications (q/done once), and never the device the relay does not recognize");
    // Delegation: idle(since X) -> shown working while it waits on another session -> idle(since X): no done.
    // Rows computed at each poll, like the SDK does: ageS = now - since of the state shown.
    const idleStart = Date.now() - 30_000;
    let shown = { state: "idle", since: idleStart };
    const seen = [];
    const ac2 = new AbortController();
    const q = new internals.Pusher({
      clamux: { list: () => [{ name: "d", state: shown.state, ageS: (Date.now() - shown.since) / 1000, group: null }] },
      pollMs: 30, signal: ac2.signal, log: () => {},
    });
    q.notify = (kind) => seen.push(kind);
    const run = q.run();
    await sleep(100);
    shown = { state: "working", since: Date.now() }; // shown working while it waits on another session
    await sleep(100);
    shown = { state: "idle", since: idleStart }; // back to the same idle period: no turn happened
    await sleep(100);
    // A real quick turn (idle again with a new start, under a second later) still is one.
    shown = { state: "idle", since: Date.now() };
    await sleep(100);
    ac2.abort();
    await run;
    assert.deepEqual(seen, ["done"]);
  });

  test("the redirect target must use the default port; a 402 on the doorbell token logs once and waits", async () => {
    const cur = new URL("http://127.0.0.1:1/wake/x.json?auth=S");
    assert.equal(internals.streamRedirect(307, "https://a.firebaseio.com:8443/", cur), null);
    assert.ok(internals.streamRedirect(307, "https://a.firebaseio.com:443/", cur)); // 443 is the default: normalized away
    const other = http.createServer((req, res) => {
      calls.push(Date.now());
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no_entitlement" }));
    });
    const calls = [];
    await new Promise((r) => other.listen(0, "127.0.0.1", r));
    const ac = new AbortController();
    const logs = [];
    const w = internals.startWakeListener({
      relayUrl: `http://127.0.0.1:${other.address().port}`, instanceId: identity.clientId, runId: crypto.randomUUID(),
      firebase: internals.loadFirebaseConfig({ ...FIREBASE }, "/nonexistent"), getAccessToken: async () => ACCESS,
      lease: ac.signal, onRing: () => {}, onLog: (l) => logs.push(l),
      timing: { noEntitlementRetryMs: 400, backoffBaseMs: 10, backoffMaxMs: 20 },
    });
    await until(() => calls.length >= 3, 5000, "three token tries");
    ac.abort();
    await w.done;
    other.close();
    assert.equal(logs.filter((l) => /needs a subscription/.test(l)).length, 1);
    assert.ok(!logs.some((l) => /could not get a doorbell token/.test(l)), "no per-try noise for a 402");
    for (let i = 1; i < calls.length; i++) assert.ok(calls[i] - calls[i - 1] >= 350, `waited ${calls[i] - calls[i - 1]} ms`);
    assert.equal(internals.WAKE_TIMING.noEntitlementRetryMs, 15 * 60_000);
  });

  test("seq only grows: across pushes, persisted per device, and after a re-pairing that forgets it", async () => {
    const p = phones[0];
    const link = await startLink({ ...ENV });
    await link.waitFor(/link: online/);
    const seqs = [];
    for (const k of [1, 2]) {
      S.pushes.length = 0;
      await cx.send("s1", `turn ${k}`);
      await until(() => S.pushes.some((x) => x.device === p.id), 10_000, "a push");
      seqs.push(openPush(p, S.pushes.find((x) => x.device === p.id).c).seq);
      await cx.waitForIdle("s1", { timeoutMs: 8000 });
    }
    assert.ok(seqs[1] > seqs[0]);
    const stored = JSON.parse(fs.readFileSync(path.join(linkDir, "devices.json"), "utf8")).devices.find((d) => d.deviceId === p.id).pushSeq;
    assert.equal(stored, seqs[1]);
    // Re-paired: the record comes back without a counter; the next seq is still larger (max(last + 1, now ms)).
    internals.savePinnedDevices(linkDir, phones.map((x) => ({ deviceId: x.id, publicKey: x.kp.publicKey })));
    S.pushes.length = 0;
    await cx.send("s1", "after re-pairing");
    await until(() => S.pushes.some((x) => x.device === p.id), 10_000, "a push");
    assert.ok(openPush(p, S.pushes.find((x) => x.device === p.id).c).seq > seqs[1]);
    await cx.waitForIdle("s1", { timeoutMs: 8000 });
    assert.equal(await link.stop(), 0);
  });

  test("push answers: no_fcm_token is not retried, 429 pauses that phone for Retry-After, 503 is retried, 404 marks (never unpins)", async () => {
    const [a, b] = phones;
    const link = await startLink({ ...ENV });
    await link.waitFor(/link: online/);
    const count = (id) => S.pushes.filter((x) => x.device === id).length;
    /** One finished turn with the given answers per phone; waits for `expect` pushes per phone, then a bit more. */
    const turn = async (modes, expect) => {
      S.pushes.length = 0;
      S.pushModes = new Map(Object.entries(modes));
      await cx.send("s1", "go");
      await until(() => Object.entries(expect).every(([id, n]) => count(id) >= n), 15_000, JSON.stringify(expect));
      await cx.waitForIdle("s1", { timeoutMs: 8000 });
      await sleep(500);
    };
    await turn({ [a.id]: ["409:no_fcm_token"] }, { [a.id]: 1, [b.id]: 1 });
    assert.equal(count(a.id), 1, "no_fcm_token: not retried");
    await turn({}, { [b.id]: 1 });
    assert.equal(count(a.id), 0, "no_fcm_token: no new call for that device until it connects (or 1 h)");
    assert.match(link.out, /not trying again until it connects/);
    await connect(a);
    await sleep(1500); // seen connected by the session poll
    a.ws.close();
    await sleep(500);
    await turn({ [a.id]: ["429:rate_limited:3600"] }, { [a.id]: 1, [b.id]: 1 });
    await turn({}, { [b.id]: 1 });
    assert.equal(count(a.id), 0, "a is paused by its Retry-After");
    await turn({ [b.id]: ["503:push_unavailable"] }, { [b.id]: 2 });
    assert.equal(count(b.id), 2, "503: retried once, then accepted");
    await turn({ [b.id]: ["404:not_found"] }, { [b.id]: 1 });
    const rec = () => JSON.parse(fs.readFileSync(path.join(linkDir, "devices.json"), "utf8")).devices.find((d) => d.deviceId === b.id);
    await until(() => rec()?.relayUnknown === true, 5000, "b marked");
    assert.ok(rec().publicKey, "the key stays: only `devices revoke` removes it");
    assert.match(link.out, /the relay does not recognize the pairing with device .*; pushes to it stopped/);
    // No more pushes to b while marked; `devices` shows it.
    await turn({}, { [a.id]: 0 });
    assert.equal(count(b.id), 0);
    // A successful KK clears the mark (and pushes resume).
    await connect(b);
    await until(() => rec()?.relayUnknown === undefined, 5000, "the mark cleared by KK");
    b.ws.close();
    assert.equal(await link.stop(), 0);
  });

  // -- entitlement --

  test("402 no_entitlement on the lease: a clear message, and waiting instead of hammering", async () => {
    S.leaseMode = "no_entitlement";
    const calls = S.leaseCalls;
    const link = await startLink({ ...ENV });
    await link.waitFor(/a subscription is needed for remote access: run `clamux remote subscribe`; trying again in 15 min/);
    await sleep(1500);
    assert.equal(S.leaseCalls - calls, 1);
    assert.equal(link.code, undefined, "still running, waiting");
    assert.equal(await link.stop(), 0);
    S.leaseMode = "ok";
  });

  test("402 on the WebSocket upgrade and 4402 NO_ENTITLEMENT: message and wait, no reconnect loop", async () => {
    S.upgradeMode = "402";
    const link = await startLink({ ...ENV });
    await link.waitFor(/HTTP 402/);
    await link.waitFor(/a subscription is needed .*next try in 15 min/);
    const n = S.links.length;
    await sleep(1500);
    assert.equal(S.links.length, n);
    assert.equal(await link.stop(), 0);
    S.upgradeMode = "ok";
    const l2 = await startLink({ ...ENV });
    await l2.waitFor(/link: online/);
    const before = S.links.length;
    control(S.link, { t: "error", code: "NO_ENTITLEMENT" });
    S.link.close(4402);
    await l2.waitFor(/a subscription is needed .*next try in 15 min/);
    await sleep(1500);
    assert.equal(S.links.length, before, "no reconnect while waiting");
    assert.equal(await l2.stop(), 0);
    // 4402 alone (no control message) is enough.
    const l3 = await startLink({ ...ENV });
    await l3.waitFor(/link: online/);
    const n3 = S.links.length;
    S.link.close(4402);
    await l3.waitFor(/a subscription is needed .*next try in 15 min/);
    await sleep(1500);
    assert.equal(S.links.length, n3);
    assert.equal(await l3.stop(), 0);
  });

  test("4401 with REVOKED: the link stops and asks for a new login", async () => {
    const link = await startLink({ ...ENV });
    await link.waitFor(/link: online/);
    control(S.link, { t: "error", code: "REVOKED" });
    S.link.close(4401);
    // By hand or from a script: its own code, 3 ("needs a login"), not a plain failure.
    assert.equal(await within(link.exited, 10_000, "the link to exit"), 3);
    assert.match(link.out, /REVOKED.*run `clamux remote login`.*not restarted by itself/);
  });

  test("4401 with REVOKED under the autostart service (CLAMUX_LINK_SERVICE=1): exit 0, which launchd and systemd do not restart", async () => {
    const link = await startLink({ ...ENV, CLAMUX_LINK_SERVICE: "1" });
    await link.waitFor(/link: online/);
    control(S.link, { t: "error", code: "REVOKED" });
    S.link.close(4401);
    assert.equal(await within(link.exited, 10_000, "the link to exit"), 0);
    assert.match(link.out, /REVOKED/);
  });

  test("no token (relay, custom, ID, Firebase refresh) in anything the link printed", () => {
    const all = outputs.join("\n");
    assert.ok(secrets.size > 4);
    for (const s of secrets) assert.ok(!all.includes(s), `output contains ${s.slice(0, 6)}…`);
  });
});

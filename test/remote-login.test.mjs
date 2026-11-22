// `clamux remote login | logout` against a fake Google OAuth server and a fake relay, both on 127.0.0.1.
// Everything runs under a temporary HOME; nothing reaches the network or the real ~/.clamux.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist/cli.js");
const internals = await import("../dist-test/remote.js");

const tmp = fs.mkdtempSync(process.platform === "win32" ? path.join(process.env.TEMP, "clxr-") : "/tmp/clxr-");
const linkDir = path.join(tmp, ".clamux", "link");
const b64u = (b) => Buffer.from(b).toString("base64url");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const POSIX = process.platform !== "win32";

/** Every secret either fake server hands out; no output of the CLI may contain any of them. */
const secrets = new Set();
const remember = (s) => (secrets.add(s), s);
const fakeIdToken = (claims) =>
  remember(`${b64u(JSON.stringify({ alg: "none" }))}.${b64u(JSON.stringify(claims))}.${b64u(crypto.randomBytes(16))}`);

function listen(handler) {
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    handler(req, res, body);
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, url: `http://127.0.0.1:${server.address().port}` })));
}
const send = (res, status, obj) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(obj === undefined ? "" : JSON.stringify(obj));
};

// ---- fake Google OAuth ----
const oauth = {
  mode: "ok", // "ok" | "wrong-state" (redirects with a wrong state; the right address is kept in `goodLocation`)
  email: "user@example.com",
  codes: new Map(), // code -> {challenge, nonce, redirectUri}
  authorizeRequests: [],
  tokenCalls: 0,
  goodLocation: null,
};
const oauthServer = await listen((req, res, body) => {
  const u = new URL(req.url, "http://x");
  if (req.method === "GET" && u.pathname === "/authorize") {
    const p = Object.fromEntries(u.searchParams);
    oauth.authorizeRequests.push(p);
    const ok = p.client_id === "test-client" && p.response_type === "code" && p.scope === "openid email" &&
      p.code_challenge_method === "S256" && /^[A-Za-z0-9_-]{43}$/.test(p.code_challenge ?? "") &&
      /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(p.redirect_uri ?? "") && p.state && p.nonce;
    if (!ok) return send(res, 400, { error: "invalid_request" });
    const code = remember(`code-${crypto.randomBytes(12).toString("hex")}`);
    oauth.codes.set(code, { challenge: p.code_challenge, nonce: p.nonce, redirectUri: p.redirect_uri });
    const back = new URL(p.redirect_uri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", p.state);
    oauth.goodLocation = remember(back.toString());
    if (oauth.mode === "wrong-state") back.searchParams.set("state", "not-the-state");
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }
  const form = Object.fromEntries(new URLSearchParams(body));
  if (req.method === "POST" && u.pathname === "/token") {
    oauth.tokenCalls++;
    if (form.client_id !== "test-client" || form.client_secret !== "test-secret-not-real") return send(res, 401, { error: "invalid_client" });
    if (form.grant_type === "authorization_code") {
      const c = oauth.codes.get(form.code);
      oauth.codes.delete(form.code);
      if (!c || c.redirectUri !== form.redirect_uri || b64u(sha256(form.code_verifier ?? "")) !== c.challenge) {
        return send(res, 400, { error: "invalid_grant" });
      }
      return send(res, 200, { id_token: fakeIdToken({ sub: "g-1", email: oauth.email, nonce: c.nonce }) });
    }
  }
  send(res, 404, { error: "not_found" });
});

// ---- fake relay (contract of clamux-back src/http/auth.ts) ----
const relay = {
  logins: [], refreshCalls: 0, refreshDelayMs: 0, logouts: [], accessTtlMs: 15 * 60_000, live: new Set(),
  // "ok" | "revoked" | "error" (500) | "drop-once" (rotates, then cuts the connection once) | "drop-always"
  refreshMode: "ok",
  grace: new Map(), // rotated token -> time of rotation (the relay's 20 s window while the successor is unused)
};
const issue = () => {
  const t = {
    tokenType: "Bearer", accountId: "11111111-2222-4333-8444-555555555555",
    accessToken: remember(`at-${crypto.randomBytes(12).toString("hex")}`),
    accessTokenExpiresAt: new Date(Date.now() + relay.accessTtlMs).toISOString(),
    refreshToken: remember(`rt_${crypto.randomBytes(24).toString("base64url")}`),
    refreshTokenExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  };
  relay.live.add(t.refreshToken);
  return t;
};
const relayServer = await listen(async (req, res, body) => {
  let j = {};
  try {
    j = JSON.parse(body || "{}");
  } catch {
    return send(res, 400, { error: "invalid_body" });
  }
  if (req.url === "/v1/auth/google") {
    const keys = Object.keys(j).sort().join(",");
    if (keys !== "clientId,idToken,kind,publicKey" || j.kind !== "instance") return send(res, 400, { error: "invalid_body" });
    const claims = JSON.parse(Buffer.from(j.idToken.split(".")[1], "base64url").toString());
    const expected = b64u(sha256(Buffer.concat([Buffer.from("instance\0"), Buffer.from(`${j.clientId}\0`), Buffer.from(j.publicKey, "base64url")])));
    if (claims.nonce !== expected) return send(res, 401, { error: "unauthorized" });
    relay.logins.push(j);
    return send(res, 200, issue());
  }
  if (req.url === "/v1/auth/refresh") {
    relay.refreshCalls++;
    if (relay.refreshDelayMs) await sleep(relay.refreshDelayMs);
    if (relay.refreshMode === "revoked") return send(res, 401, { error: "unauthorized" });
    const inGrace = Date.now() - (relay.grace.get(j.refreshToken) ?? -Infinity) < 20_000;
    if (!relay.live.delete(j.refreshToken) && !inGrace) return send(res, 401, { error: "unauthorized" });
    if (relay.refreshMode === "error") return send(res, 500, { error: "internal_error" });
    const next = issue();
    if (relay.refreshMode === "drop-always" || (relay.refreshMode === "drop-once" && !inGrace)) {
      relay.grace.set(j.refreshToken, Date.now());
      return req.socket.destroy(); // rotated, but the answer never arrives
    }
    return send(res, 200, next);
  }
  if (req.url === "/v1/auth/logout") {
    relay.logouts.push(j.refreshToken);
    relay.live.delete(j.refreshToken);
    return send(res, 204);
  }
  send(res, 404, { error: "not_found" });
});

const ENV = {
  PATH: process.env.PATH, HOME: tmp, USERPROFILE: tmp, TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8",
  CLAMUX_BROWSER: "none",
  CLAMUX_RELAY_URL: relayServer.url,
  CLAMUX_GOOGLE_CLIENT_ID: "test-client",
  CLAMUX_GOOGLE_CLIENT_SECRET: "test-secret-not-real",
  CLAMUX_OAUTH_AUTH_URL: `${oauthServer.url}/authorize`,
  CLAMUX_OAUTH_TOKEN_URL: `${oauthServer.url}/token`,
};
const outputs = [];

/** Runs the CLI; `onLine(line, child)` sees each stdout line as it arrives (to drive the browser step). */
function run(args, { env = ENV, onLine } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let buf = "";
    p.stdout.on("data", (d) => {
      out += d;
      buf += d;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        onLine?.(buf.slice(0, i), p);
        buf = buf.slice(i + 1);
      }
    });
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => {
      outputs.push(out, err);
      resolve({ code, out, err });
    });
  });
}

const authLink = (line) => /^\s+(http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+)$/.exec(line)?.[1];
/** Plays Google: the address the browser is sent back to (with code and state). */
const googleAnswer = async (link) => (await fetch(link, { redirect: "manual" })).headers.get("location");

/** Plays the browser: opens the printed authorization URL and follows Google's redirect to the loopback. */
async function browser(line) {
  const link = authLink(line);
  if (!link) return;
  const back = await googleAnswer(link);
  if (back) await (await fetch(back)).text();
}

const mode = (f) => (fs.statSync(f).mode & 0o777).toString(8);
const resetLink = () => fs.rmSync(path.join(tmp, ".clamux"), { recursive: true, force: true });

describe("clamux remote login / logout", () => {
  after(() => {
    oauthServer.server.close();
    relayServer.server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    oauth.mode = "ok";
    relay.refreshMode = "ok";
    relay.refreshDelayMs = 0;
    relay.accessTtlMs = 15 * 60_000;
  });

  test("without configuration it explains what to set and does nothing", async () => {
    resetLink();
    const r = await run(["remote", "login"], { env: { PATH: ENV.PATH, HOME: tmp, USERPROFILE: tmp, CLAMUX_BROWSER: "none" } });
    assert.equal(r.code, 1);
    assert.match(r.err, /remote access is not configured/);
    assert.equal(fs.existsSync(linkDir), false);
    const http = await run(["remote", "login"], { env: { ...ENV, CLAMUX_RELAY_URL: "http://relay.example.com" } });
    assert.equal(http.code, 1);
    assert.match(http.err, /must use https/);
    const query = await run(["remote", "login"], { env: { ...ENV, CLAMUX_RELAY_URL: "https://relay.example.com/?to=elsewhere" } });
    assert.equal(query.code, 1);
    assert.match(query.err, /must not have a query or a fragment/);
  });

  test("a remote.json other users can change is refused", { skip: !POSIX }, async () => {
    resetLink();
    fs.mkdirSync(path.join(tmp, ".clamux"), { recursive: true });
    const file = path.join(tmp, ".clamux", "remote.json");
    fs.writeFileSync(file, JSON.stringify({ relayUrl: relayServer.url, google: { clientId: "test-client" } }));
    fs.chmodSync(file, 0o666);
    const r = await run(["remote", "login"], { env: { PATH: ENV.PATH, HOME: tmp, USERPROFILE: tmp, CLAMUX_BROWSER: "none" } });
    assert.equal(r.code, 1);
    assert.match(r.err, /can be changed by other users/);
    fs.rmSync(file);
  });

  test("loopback + PKCE: logs in, binds the ID token to this instance, stores tokens 0600 in a 0700 dir", async () => {
    resetLink();
    const before = relay.logins.length;
    const r = await run(["remote", "login"], { onLine: browser });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Logged in as user@example\.com/);
    assert.match(r.err, /warning: logging in through a non-default OAuth endpoint \(127\.0\.0\.1:\d+\)/);

    const login = relay.logins.at(-1);
    assert.equal(relay.logins.length, before + 1);
    const inst = JSON.parse(fs.readFileSync(path.join(linkDir, "instance.json"), "utf8"));
    assert.equal(login.clientId, inst.clientId);
    assert.equal(login.publicKey, inst.publicKey);
    assert.match(inst.clientId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // The nonce sent to Google is the protocol v1 §0 hash; the public key itself never went to Google.
    const auth = oauth.authorizeRequests.at(-1);
    assert.equal(auth.nonce, internals.loginNonce("instance", inst.clientId, Buffer.from(inst.publicKey, "base64url")));
    assert.ok(!JSON.stringify(auth).includes(inst.publicKey));

    const stored = JSON.parse(fs.readFileSync(path.join(linkDir, "tokens.json"), "utf8"));
    assert.ok(relay.live.has(stored.refreshToken));
    assert.equal(stored.relayUrl, relayServer.url);
    if (POSIX) {
      assert.equal(mode(linkDir), "700");
      for (const f of ["instance.json", "instance.key", "tokens.json"]) assert.equal(mode(path.join(linkDir, f)), "600", f);
    }
    assert.deepEqual(fs.readdirSync(linkDir).sort(), ["instance.json", "instance.key", "tokens.json"]); // no temp or lock left
  });

  test("a second login keeps the same instance (client id and key)", async () => {
    const inst1 = fs.readFileSync(path.join(linkDir, "instance.json"), "utf8");
    const r = await run(["remote", "login"], { onLine: browser });
    assert.equal(r.code, 0, r.err);
    assert.equal(fs.readFileSync(path.join(linkDir, "instance.json"), "utf8"), inst1);
  });

  test("a callback with the wrong state gets a 400 and is ignored; the right one still completes the login", async () => {
    resetLink();
    oauth.mode = "wrong-state";
    const [tokenCalls, logins] = [oauth.tokenCalls, relay.logins.length];
    let wrong = null;
    const r = await run(["remote", "login"], {
      onLine: async (line) => {
        const link = authLink(line);
        if (!link) return;
        const back = await googleAnswer(link);
        wrong = (await fetch(back)).status;
        assert.equal(oauth.tokenCalls, tokenCalls); // nothing exchanged for the wrong one
        await (await fetch(oauth.goodLocation)).text();
      },
    });
    assert.equal(wrong, 400);
    assert.equal(r.code, 0, r.err);
    assert.equal(oauth.tokenCalls, tokenCalls + 1);
    assert.equal(relay.logins.length, logins + 1);
  });

  test("--no-browser: the user pastes the address the browser ended on; wrong ones are refused, the right one works", async () => {
    resetLink();
    const [logins] = [relay.logins.length];
    const r = await run(["remote", "login", "--no-browser"], {
      onLine: async (line, child) => {
        const link = authLink(line);
        if (!link) return;
        const back = await googleAnswer(link);
        const bad = new URL(back);
        bad.searchParams.set("state", "x");
        child.stdin.write("not a url\n");
        child.stdin.write("http://127.0.0.1:1/callback?code=c&state=s\n");
        child.stdin.write(`${bad}\n`);
        child.stdin.write(`${back}\n`);
      },
    });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Open this address in a browser on any device/);
    assert.equal((r.out.match(/is not the address clamux is waiting for/g) ?? []).length, 2);
    assert.match(r.out, /belongs to another login attempt/);
    assert.equal(relay.logins.length, logins + 1);
  });

  test("forgetting the instance during the browser step aborts the login: the deleted key is never registered", async () => {
    resetLink();
    const logins = relay.logins.length;
    const r = await run(["remote", "login"], {
      onLine: async (line) => {
        if (!authLink(line)) return;
        assert.equal((await run(["remote", "logout", "--forget-instance", "--yes"])).code, 0);
        await browser(line);
      },
    });
    assert.equal(r.code, 1);
    assert.match(r.err, /key changed during the login/);
    assert.equal(relay.logins.length, logins);
  });

  test("two first logins at once end up with one identity (key and record agree)", async () => {
    resetLink();
    const n = oauth.authorizeRequests.length;
    const [a, b] = await Promise.all([run(["remote", "login"], { onLine: browser }), run(["remote", "login"], { onLine: browser })]);
    assert.equal(a.code, 0, a.err);
    assert.equal(b.code, 0, b.err);
    const [na, nb] = oauth.authorizeRequests.slice(n).map((q) => q.nonce);
    assert.equal(na, nb);
    const inst = JSON.parse(fs.readFileSync(path.join(linkDir, "instance.json"), "utf8"));
    assert.equal(na, internals.loginNonce("instance", inst.clientId, Buffer.from(inst.publicKey, "base64url")));
  });

  test("the e-mail shown loses control and bidi characters", async () => {
    resetLink();
    oauth.email = "evil\u202e@\u001b[31mexample.com\u2066";
    const r = await run(["remote", "login"], { onLine: browser });
    oauth.email = "user@example.com";
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Logged in as evil@\[31mexample\.com\./);
    assert.ok(!/[\u001b\u202e\u2066]/.test(r.out));
  });

  test("PKCE pair: 43-character verifier, S256 challenge", () => {
    const { verifier, challenge } = internals.pkcePair();
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(challenge, b64u(sha256(verifier)));
    assert.notEqual(internals.pkcePair().verifier, verifier);
  });

  /** A session whose access token is already expired, with a live refresh token. */
  function expiredSession(dir) {
    relay.accessTtlMs = -1000;
    const t = issue();
    relay.accessTtlMs = 15 * 60_000;
    internals.saveSession(dir, relayServer.url, t);
    return t;
  }

  test("concurrent refreshes in one process make one relay call", async () => {
    const dir = path.join(tmp, "unit-a");
    expiredSession(dir);
    relay.refreshDelayMs = 100;
    const calls = relay.refreshCalls;
    const tokens = await Promise.all(Array.from({ length: 10 }, () => internals.getAccessToken(dir, relayServer.url)));
    assert.equal(relay.refreshCalls - calls, 1);
    assert.equal(new Set(tokens).size, 1);
  });

  test("concurrent refreshes in several processes make one relay call (lock file)", async () => {
    const dir = path.join(tmp, "unit-b");
    expiredSession(dir);
    relay.refreshDelayMs = 300;
    const calls = relay.refreshCalls;
    const script = `import(${JSON.stringify(path.join(root, "dist-test/remote.js"))}).then((m) => m.getAccessToken(${JSON.stringify(dir)}, ${JSON.stringify(relayServer.url)})).then((t) => process.stdout.write(t), (e) => { process.stderr.write(e.code ?? "error"); process.exit(1); })`;
    const results = await Promise.all(Array.from({ length: 5 }, () => new Promise((resolve) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", script], { env: ENV });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("close", (code) => resolve({ code, out }));
    })));
    assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 0, 0]);
    assert.equal(relay.refreshCalls - calls, 1);
    assert.equal(new Set(results.map((r) => r.out)).size, 1);
    assert.equal(fs.existsSync(path.join(dir, "refresh.lock")), false);
  });

  test("a revoked session: clear message, tokens deleted, no retry", async () => {
    const dir = path.join(tmp, "unit-c");
    expiredSession(dir);
    relay.refreshMode = "revoked";
    const calls = relay.refreshCalls;
    await assert.rejects(internals.getAccessToken(dir, relayServer.url), (e) => e.code === "SESSION_ENDED" && /clamux remote login/.test(e.message));
    assert.equal(relay.refreshCalls - calls, 1);
    assert.equal(internals.loadSession(dir), null);
  });

  test("a relay error during refresh keeps the tokens and is not retried", async () => {
    const dir = path.join(tmp, "unit-d");
    const t = expiredSession(dir);
    relay.refreshMode = "error";
    const calls = relay.refreshCalls;
    await assert.rejects(internals.getAccessToken(dir, relayServer.url), (e) => e.code === "UNREACHABLE");
    assert.equal(relay.refreshCalls - calls, 1);
    assert.equal(internals.loadSession(dir)?.refreshToken, t.refreshToken);
  });

  test("a lost refresh answer: one immediate retry with the same token (the relay's grace window answers it)", async () => {
    const dir = path.join(tmp, "unit-f");
    expiredSession(dir);
    relay.refreshMode = "drop-once";
    const calls = relay.refreshCalls;
    const token = await internals.getAccessToken(dir, relayServer.url);
    assert.equal(relay.refreshCalls - calls, 2);
    assert.equal(internals.loadSession(dir)?.accessToken, token);
    assert.equal(internals.REFRESH_TIMEOUT_MS, 8000);
  });

  test("lost twice: no third try, the tokens stay as they were", async () => {
    const dir = path.join(tmp, "unit-g");
    const t = expiredSession(dir);
    relay.refreshMode = "drop-always";
    const calls = relay.refreshCalls;
    await assert.rejects(internals.getAccessToken(dir, relayServer.url), (e) => e.code === "UNREACHABLE");
    assert.equal(relay.refreshCalls - calls, 2);
    assert.equal(internals.loadSession(dir)?.refreshToken, t.refreshToken);
  });

  test("a stale lock left by a dead process is taken over, leaving nothing behind", async () => {
    const dir = path.join(tmp, "unit-e");
    expiredSession(dir);
    fs.writeFileSync(path.join(dir, "refresh.lock"), JSON.stringify({ tag: "x", pid: 2 ** 22 + 12345, at: Date.now() }), { mode: 0o600 });
    assert.ok(await internals.getAccessToken(dir, relayServer.url));
    assert.deepEqual(fs.readdirSync(dir), ["tokens.json"]);
  });

  test("tokens.json naming an unsafe relay is refused (tokens only go back to a checked address)", async () => {
    resetLink();
    assert.equal((await run(["remote", "login"], { onLine: browser })).code, 0);
    const f = path.join(linkDir, "tokens.json");
    const s = JSON.parse(fs.readFileSync(f, "utf8"));
    const logouts = relay.logouts.length;
    for (const bad of ["http://relay.example.com", "https://relay.example.com/?x=1"]) {
      fs.writeFileSync(f, JSON.stringify({ ...s, relayUrl: bad }), { mode: 0o600 });
      const r = await run(["remote", "logout"]);
      assert.equal(r.code, 1, bad);
      assert.match(r.err, /unsafe relay address/);
    }
    assert.equal(relay.logouts.length, logouts);
    fs.writeFileSync(f, JSON.stringify(s), { mode: 0o600 });
  });

  test("a symlinked tokens.json is refused", { skip: !POSIX }, async () => {
    const f = path.join(linkDir, "tokens.json");
    const real = path.join(tmp, "elsewhere.json");
    fs.renameSync(f, real);
    fs.symlinkSync(real, f);
    const r = await run(["remote", "logout"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /symbolic link/);
    fs.rmSync(f);
    fs.renameSync(real, f);
  });

  test("files other users can read are refused", { skip: !POSIX }, async () => {
    resetLink();
    assert.equal((await run(["remote", "login"], { onLine: browser })).code, 0);
    fs.chmodSync(path.join(linkDir, "tokens.json"), 0o644);
    const r = await run(["remote", "logout"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /can be read by other users; fix it with: chmod 600/);
    fs.chmodSync(path.join(linkDir, "tokens.json"), 0o600);
  });

  test("logout ends the session at the relay, deletes the tokens and keeps the instance key", async () => {
    resetLink();
    assert.equal((await run(["remote", "login"], { onLine: browser })).code, 0);
    const { refreshToken } = JSON.parse(fs.readFileSync(path.join(linkDir, "tokens.json"), "utf8"));
    const r = await run(["remote", "logout"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(relay.logouts.at(-1), refreshToken);
    assert.equal(fs.existsSync(path.join(linkDir, "tokens.json")), false);
    assert.ok(fs.existsSync(path.join(linkDir, "instance.key")));
    assert.equal((await run(["remote", "logout"])).code, 0); // idempotent
  });

  test("logout --forget-instance asks first (refuses without a terminal unless --yes), then deletes the key", async () => {
    const r = await run(["remote", "logout", "--forget-instance"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /needs confirmation/);
    assert.ok(fs.existsSync(path.join(linkDir, "instance.key")));
    const y = await run(["remote", "logout", "--forget-instance", "--yes"]);
    assert.equal(y.code, 0, y.err);
    assert.equal(fs.existsSync(path.join(linkDir, "instance.key")), false);
    assert.equal(fs.existsSync(path.join(linkDir, "instance.json")), false);
  });

  test("logout with the relay down still deletes the local tokens, with a warning", async () => {
    resetLink();
    assert.equal((await run(["remote", "login"], { onLine: browser })).code, 0);
    const s = JSON.parse(fs.readFileSync(path.join(linkDir, "tokens.json"), "utf8"));
    s.relayUrl = "http://127.0.0.1:9"; // nothing listens there
    fs.writeFileSync(path.join(linkDir, "tokens.json"), JSON.stringify(s), { mode: 0o600 });
    const r = await run(["remote", "logout"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /could not reach the relay.*next login revokes it/);
    assert.equal(fs.existsSync(path.join(linkDir, "tokens.json")), false);
  });

  test("logout --forget-instance with the relay down says the old session expires (no false promise)", async () => {
    resetLink();
    assert.equal((await run(["remote", "login"], { onLine: browser })).code, 0);
    const f = path.join(linkDir, "tokens.json");
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), relayUrl: "http://127.0.0.1:9" }), { mode: 0o600 });
    const r = await run(["remote", "logout", "--forget-instance", "--yes"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /expires on the relay after 30 days unused/);
    assert.ok(!/next login revokes/.test(r.err));
  });

  test("leftover refresh.lock.*.stale files are swept on the next takeover", async () => {
    const dir = path.join(tmp, "unit-h");
    expiredSession(dir);
    fs.writeFileSync(path.join(dir, "refresh.lock.deadbeef.stale"), "{}", { mode: 0o600 });
    await sleep(5_200); // only seconds-old leftovers are swept
    fs.writeFileSync(path.join(dir, "refresh.lock"), JSON.stringify({ tag: "x", pid: 2 ** 22 + 12345, at: Date.now() }), { mode: 0o600 });
    assert.ok(await internals.getAccessToken(dir, relayServer.url));
    assert.deepEqual(fs.readdirSync(dir), ["tokens.json"]);
  });

  test("Windows: system tools by absolute path under %SystemRoot%, ACL granted to the user's SID", () => {
    const W = internals;
    assert.equal(W.system32("icacls.exe", {}), "C:\\Windows\\System32\\icacls.exe");
    assert.equal(W.system32("icacls.exe", { SystemRoot: "D:\\Win" }), "D:\\Win\\System32\\icacls.exe");
    const env = { SystemRoot: "C:\\Windows", USERDOMAIN: "DESKTOP", USERNAME: "ana" };
    const calls = [];
    const runner = (answers) => (file, args) => {
      calls.push([file, ...args]);
      return answers.shift() ?? { status: 0, stdout: "" };
    };
    const whoami = { status: 0, stdout: '"desktop\\ana","S-1-5-21-111-222-333-1001"\r\n' };
    assert.equal(W.restrictDir("C:\\Users\\ana\\.clamux\\link", runner([whoami, { status: 0, stdout: "" }]), env), true);
    assert.deepEqual(calls, [
      ["C:\\Windows\\System32\\whoami.exe", "/user", "/fo", "csv", "/nh"],
      ["C:\\Windows\\System32\\icacls.exe", "C:\\Users\\ana\\.clamux\\link", "/inheritance:r", "/grant:r", "*S-1-5-21-111-222-333-1001:(OI)(CI)F"],
    ]);
    // No SID (whoami failed or odd output): DOMAIN\user; neither: refuse.
    assert.deepEqual(W.icaclsArgv("d", runner([{ status: 1, stdout: "" }]), env)?.args.at(-1), "DESKTOP\\ana:(OI)(CI)F");
    assert.deepEqual(W.icaclsArgv("d", runner([{ status: 0, stdout: '"x","S-1-5-21-1;rm"' }]), env)?.args.at(-1), "DESKTOP\\ana:(OI)(CI)F");
    assert.equal(W.icaclsArgv("d", runner([{ status: 1, stdout: "" }]), { SystemRoot: "C:\\Windows" }), null);
    assert.equal(W.restrictDir("d", runner([whoami, { status: 5, stdout: "" }]), env), false); // icacls failed
    // The browser on Windows: rundll32 by absolute path, no shell.
    assert.deepEqual(W.browserCommand("https://a/?x=1&y=2", "win32", env), ["C:\\Windows\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler", "https://a/?x=1&y=2"]]);
    assert.deepEqual(W.browserCommand("https://a", "darwin", env), ["open", ["https://a"]]);
    assert.deepEqual(W.browserCommand("https://a", "linux", env), ["xdg-open", ["https://a"]]);
  });

  test("no bidi or control characters hidden in the remote sources (Trojan Source)", () => {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of walk(path.join(root, "src/remote")).filter((f) => f.endsWith(".ts"))) {
      // eslint-disable-next-line no-control-regex
      assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(fs.readFileSync(f, "utf8")), f);
    }
  });

  test("no token, code, ID token or callback address ever reaches the output", () => {
    assert.ok(secrets.size > 10);
    const all = outputs.join("\n");
    for (const s of secrets) assert.ok(!all.includes(s), `output contains a secret (${s.slice(0, 6)}…)`);
    assert.ok(!all.includes("test-secret-not-real"));
  });
});

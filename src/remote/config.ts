/**
 * Where remote access talks to: the relay and the Google OAuth endpoints. Nothing is hard-coded except Google's
 * public endpoint URLs: the relay URL and the OAuth client come from `$CLAMUX_HOME/remote.json` or the environment
 * (which wins). The client secret of an "installed app" OAuth client is not a real secret (Google says so), but it
 * still lives in config, not in the code.
 */
import fs from "node:fs";
import { REMOTE_CONFIG } from "../paths.js";
import { RemoteError } from "./errors.js";

export interface RemoteConfig {
  relayUrl: string;
  google: {
    clientId: string;
    clientSecret?: string;
    authUrl: string;
    tokenUrl: string;
  };
  /** Things the user should know (e.g. non-default OAuth endpoints), printed by the login. */
  warnings: string[];
}

interface FileConfig {
  relayUrl?: string;
  google?: Partial<RemoteConfig["google"]>;
  firebase?: Partial<Omit<FirebaseConfig, "warnings">>;
}

const GOOGLE = {
  authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
};

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** https everywhere; plain http only to this machine (tests, a local relay). No credentials, query or fragment. */
export function checkUrl(value: string, what: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new RemoteError("NOT_CONFIGURED", `${what} is not a valid URL`);
  }
  const local = u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname);
  if (u.protocol !== "https:" && !local) throw new RemoteError("NOT_CONFIGURED", `${what} must use https://`);
  if (u.username || u.password) throw new RemoteError("NOT_CONFIGURED", `${what} must not contain credentials`);
  if (u.search || u.hash || value.includes("?") || value.includes("#")) {
    throw new RemoteError("NOT_CONFIGURED", `${what} must not have a query or a fragment`);
  }
  return u.toString().replace(/\/$/, "");
}

function readFileConfig(file: string): FileConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  // It decides where the login and the tokens go: nobody else may be able to change it.
  if (process.platform !== "win32") {
    const st = fs.statSync(file);
    const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
    if ((st.mode & 0o022) !== 0 || st.uid !== uid) {
      throw new RemoteError("NOT_CONFIGURED", `${file} can be changed by other users; fix it with: chmod 600 '${file}'`);
    }
  }
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return v as FileConfig;
  } catch {
    // fall through
  }
  throw new RemoteError("NOT_CONFIGURED", `${file} is not valid JSON`);
}

export function loadRemoteConfig(env: NodeJS.ProcessEnv = process.env, file = REMOTE_CONFIG): RemoteConfig {
  const f = readFileConfig(file);
  const pick = (envName: string, fromFile: string | undefined) => (env[envName] ? env[envName] : fromFile) || undefined;
  const relayUrl = pick("CLAMUX_RELAY_URL", f.relayUrl);
  const clientId = pick("CLAMUX_GOOGLE_CLIENT_ID", f.google?.clientId);
  if (!relayUrl || !clientId) {
    throw new RemoteError(
      "NOT_CONFIGURED",
      `remote access is not configured: set "relayUrl" and "google.clientId" in ${file} ` +
        "(or CLAMUX_RELAY_URL and CLAMUX_GOOGLE_CLIENT_ID)",
    );
  }
  const clientSecret = pick("CLAMUX_GOOGLE_CLIENT_SECRET", f.google?.clientSecret);
  const authUrl = checkUrl(pick("CLAMUX_OAUTH_AUTH_URL", f.google?.authUrl) ?? GOOGLE.authUrl, "the OAuth authorization URL");
  const tokenUrl = checkUrl(pick("CLAMUX_OAUTH_TOKEN_URL", f.google?.tokenUrl) ?? GOOGLE.tokenUrl, "the OAuth token URL");
  const warnings: string[] = [];
  for (const [url, std] of [[authUrl, GOOGLE.authUrl], [tokenUrl, GOOGLE.tokenUrl]] as const) {
    if (url !== std) warnings.push(`logging in through a non-default OAuth endpoint (${new URL(url).host}), not Google's`);
  }
  return {
    relayUrl: checkUrl(relayUrl, "the relay URL"),
    google: { clientId, ...(clientSecret ? { clientSecret } : {}), authUrl, tokenUrl },
    warnings: [...new Set(warnings)],
  };
}

/**
 * The doorbell's Firebase endpoints (ADR 0002 §3: REST only, no Firebase SDK). The Web API key is not a secret (it
 * only names the project), but it and the database URL still come from config, like the relay URL. The Auth URLs
 * default to Google's; tests and the emulator point them elsewhere (e.g. `http://127.0.0.1:9199/identitytoolkit.googleapis.com`).
 */
export interface FirebaseConfig {
  apiKey: string;
  /** `https://<db>.firebaseio.com` (or `.firebasedatabase.app`); plain http only on this machine. */
  rtdbUrl: string;
  /** Emulator only: the database namespace (`?ns=`), e.g. `demo-clamux-default-rtdb`. */
  rtdbNamespace?: string;
  identityToolkitUrl: string;
  secureTokenUrl: string;
  warnings: string[];
}

const FIREBASE_AUTH = {
  identityToolkitUrl: "https://identitytoolkit.googleapis.com",
  secureTokenUrl: "https://securetoken.googleapis.com",
};

/**
 * The RTDB origin: https on a Firebase RTDB host (`*.firebaseio.com`, `*.firebasedatabase.app`), or plain http on
 * this machine only for the emulator (recognized by its `?ns=` namespace). No path.
 */
function checkRtdbUrl(value: string, namespace: string | undefined): string {
  const url = checkUrl(value, "the Firebase RTDB URL");
  const u = new URL(url);
  const h = u.hostname.toLowerCase();
  const rtdb = [".firebaseio.com", ".firebasedatabase.app"].some((s) => h.endsWith(s) && h.length > s.length);
  const emulator = u.protocol === "http:" && namespace !== undefined;
  if (!(u.protocol === "https:" && rtdb) && !emulator) {
    throw new RemoteError("NOT_CONFIGURED", "the Firebase RTDB URL must be https://<db>.firebaseio.com or .firebasedatabase.app (http only for the local emulator, with a namespace)");
  }
  if (u.pathname !== "/" && u.pathname !== "") throw new RemoteError("NOT_CONFIGURED", "the Firebase RTDB URL must not have a path");
  return url;
}

export function loadFirebaseConfig(env: NodeJS.ProcessEnv = process.env, file = REMOTE_CONFIG): FirebaseConfig {
  const f = readFileConfig(file).firebase ?? {};
  const pick = (envName: string, fromFile: unknown) =>
    env[envName] ? env[envName] : typeof fromFile === "string" && fromFile ? fromFile : undefined;
  const apiKey = pick("CLAMUX_FIREBASE_API_KEY", f.apiKey);
  const rtdbUrl = pick("CLAMUX_FIREBASE_RTDB_URL", f.rtdbUrl);
  if (!apiKey || !rtdbUrl) {
    throw new RemoteError(
      "NOT_CONFIGURED",
      `the doorbell is not configured: set "firebase.apiKey" and "firebase.rtdbUrl" in ${file} ` +
        "(or CLAMUX_FIREBASE_API_KEY and CLAMUX_FIREBASE_RTDB_URL)",
    );
  }
  // Both go into URLs: keep them to the characters they really have.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(apiKey)) throw new RemoteError("NOT_CONFIGURED", "the Firebase API key is not valid");
  const ns = pick("CLAMUX_FIREBASE_RTDB_NS", f.rtdbNamespace);
  if (ns !== undefined && !/^[a-z0-9-]{1,64}$/.test(ns)) throw new RemoteError("NOT_CONFIGURED", "the RTDB namespace is not valid");
  const identityToolkitUrl = checkUrl(
    pick("CLAMUX_FIREBASE_IDENTITY_URL", f.identityToolkitUrl) ?? FIREBASE_AUTH.identityToolkitUrl,
    "the Firebase Identity Toolkit URL",
  );
  const secureTokenUrl = checkUrl(
    pick("CLAMUX_FIREBASE_SECURETOKEN_URL", f.secureTokenUrl) ?? FIREBASE_AUTH.secureTokenUrl,
    "the Firebase Secure Token URL",
  );
  const warnings: string[] = [];
  if (identityToolkitUrl !== FIREBASE_AUTH.identityToolkitUrl || secureTokenUrl !== FIREBASE_AUTH.secureTokenUrl) {
    warnings.push("the doorbell signs in through a non-default Firebase Auth endpoint, not Google's");
  }
  return {
    apiKey,
    rtdbUrl: checkRtdbUrl(rtdbUrl, ns),
    ...(ns ? { rtdbNamespace: ns } : {}),
    identityToolkitUrl,
    secureTokenUrl,
    warnings,
  };
}

/**
 * TEST ONLY: internals of `clamux remote` for unit tests (PKCE, the refresh lock across processes). Built only by
 * tsup.test.config.ts into dist-test/; src/ never imports it.
 */
export { browserCommand, loopbackLogin, pkcePair } from "./oauth.js";
export { currentUserSid, icaclsArgv, restrictDir, system32 } from "./windows.js";
export { getAccessToken, loadSession, saveSession, withSessionLock, SESSION_ENDED_MESSAGE } from "./session.js";
export { loginNonce } from "./identity.js";
export { RemoteError } from "./errors.js";
export { REFRESH_TIMEOUT_MS } from "./relay.js";
export { loadOrCreateIdentity } from "./identity.js";
export { savePinnedDevices } from "./devices.js";
export { positiveFinite } from "./link.js";
export { LINK_EXIT_NEEDS_LOGIN, LINK_SERVICE_ENV } from "./autostart.js";
export { withinText, deleteNonce, deleteAccount, DELETE_WORD, MAX_AUTH_AGE_S } from "./account.js";
export { MAX_REMOTE_SESSIONS, MIN_CREATE_INTERVAL_MS, REMOTE_NAME, RemoteCreates, encodeReply, MAX_PLAINTEXT, MAX_SEND_CHARS, MAX_PRESS_KEYS, PRESS_KEYS, normalizeSendText, remoteCreateDir, RpcConnection } from "./rpc.js";
export { scrubEnv } from "./link.js";
export { counterOf, SseParser, startWakeListener, WAKE_TIMING } from "./wake.js";
export { loadFirebaseConfig } from "./config.js";
export { plan as autostartPlan, install as installAutostart, uninstall as uninstallAutostart } from "./autostart.js";
export { pairingUrl, PAIR_IN_SESSION_MESSAGE, PAIR_SHOW_LINK_IN_AGENT_MESSAGE } from "./commands.js";
export { fingerprint } from "./pairing.js";
export { checkEndpoint, controlEndpoint } from "./control.js";
export { loadPinnedDevices, updatePinnedDevices } from "./devices.js";
export { isRtdbHost, MAX_STREAM_REDIRECTS, openEventStream, streamRedirect } from "./wake.js";
export { pushKind, pushPlaintext, PUSH_PLAINTEXT } from "./push.js";
export { Pusher } from "./push.js";
export { Channels } from "./channels.js";

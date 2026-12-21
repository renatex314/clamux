/**
 * TEST ONLY: core internals for unit tests (atomic writes, the status file, the pipeline's status update). Built only
 * by tsup.test.config.ts into dist-test/; src/ never imports it.
 */
export { renameRetry, writeAtomic } from "./atomic.js";
export { readStatus, writeStatus } from "./status.js";
export { markReadQuietly } from "./pipeline/agent.js";

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";

// Windows makes a rename over a file another process holds open fail for a moment with EPERM/EACCES/EBUSY (the hook
// and the pipeline runner write the same status file). These tests make fs.renameSync fail that way: the bundle
// imports the same node:fs object, so the patch reaches it.
const tmp = fs.mkdtempSync(process.platform === "win32" ? path.join(process.env.TEMP, "cla-") : "/tmp/cla-");
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
delete process.env.CLAMUX_HOME;

const realRename = fs.renameSync;
/** Makes the next `times` renames onto `target` fail with `code`; returns how many were attempted. */
function failRenames(target, times, code = "EPERM") {
  const seen = { attempts: 0 };
  fs.renameSync = (from, to) => {
    if (path.resolve(String(to)) === path.resolve(target)) {
      seen.attempts++;
      if (seen.attempts <= times) {
        const e = new Error(`${code}: operation not permitted, rename '${from}' -> '${to}'`);
        e.code = code;
        throw e;
      }
    }
    return realRename(from, to);
  };
  return seen;
}
const tmpFiles = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));

let core;
describe("atomic writes", () => {
  before(async () => {
    core = await import("../dist-test/core.js");
  });
  after(() => {
    fs.renameSync = realRename;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("a rename that fails for a moment with EPERM, EACCES or EBUSY is retried", () => {
    const dir = path.join(tmp, "w");
    fs.mkdirSync(dir);
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      const file = path.join(dir, `${code}.json`);
      fs.writeFileSync(file, "old");
      const seen = failRenames(file, 3, code);
      try {
        core.writeAtomic(file, "new");
      } finally {
        fs.renameSync = realRename;
      }
      assert.equal(seen.attempts, 4, code);
      assert.equal(fs.readFileSync(file, "utf8"), "new");
    }
    assert.deepEqual(tmpFiles(dir), []);
  });

  test("it gives up after about a second, removes its temp file and keeps the old content", () => {
    const dir = path.join(tmp, "g");
    fs.mkdirSync(dir);
    const file = path.join(dir, "s.json");
    fs.writeFileSync(file, "old");
    const seen = failRenames(file, Infinity);
    const t0 = Date.now();
    try {
      assert.throws(() => core.writeAtomic(file, "new"), { code: "EPERM" });
    } finally {
      fs.renameSync = realRename;
    }
    const ms = Date.now() - t0;
    assert.equal(seen.attempts, 10);
    assert.ok(ms >= 600 && ms < 3000, `gave up after ${ms} ms`);
    assert.equal(fs.readFileSync(file, "utf8"), "old");
    assert.deepEqual(tmpFiles(dir), []);
  });

  test("other errors are not retried", () => {
    const dir = path.join(tmp, "o");
    fs.mkdirSync(dir);
    const file = path.join(dir, "s.json");
    const seen = failRenames(file, Infinity, "EXDEV");
    try {
      assert.throws(() => core.writeAtomic(file, "x"), { code: "EXDEV" });
    } finally {
      fs.renameSync = realRename;
    }
    assert.equal(seen.attempts, 1);
    assert.deepEqual(tmpFiles(dir), []);
  });

  test("writeStatus survives a transient EPERM on the status file", () => {
    core.writeStatus("demo", { state: "working" });
    const file = path.join(tmp, ".clamux", "status", "demo.json");
    failRenames(file, 2);
    try {
      core.writeStatus("demo", { state: "idle", unread: true });
    } finally {
      fs.renameSync = realRename;
    }
    assert.equal(core.readStatus("demo").state, "idle");
    assert.deepEqual(tmpFiles(path.dirname(file)), []);
  });

  test("the pipeline's status update reports a failure instead of failing the stage", () => {
    const warnings = [];
    const cx = { markRead: () => { const e = new Error("EPERM: operation not permitted, rename"); e.code = "EPERM"; throw e; } };
    assert.doesNotThrow(() => core.markReadQuietly(cx, "demanda-1-homologacao", (w) => warnings.push(w)));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /could not update the status of demanda-1-homologacao: EPERM/);
    let called = 0;
    core.markReadQuietly({ markRead: () => { called++; } }, "x", () => assert.fail("no warning when it works"));
    assert.equal(called, 1);
  });
});

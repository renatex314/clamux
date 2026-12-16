import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(process.platform === "win32" ? path.join(process.env.TEMP, "clp-") : "/tmp/clp-");
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
const fake = path.join(root, "test/fake-claude.mjs");
if (process.platform === "win32") fs.writeFileSync(path.join(bin, "claude.cmd"), `@"${process.execPath}" "${fake}" %*\r\n`);
else fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });

process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.CLAMUX_CLI = path.join(root, "dist/cli.js");
process.env.FAKE_WORK_MS = "200";
process.env.FAKE_BRACKETED = "1";
process.env.FAKE_OWN_TRANSCRIPT = "1";
delete process.env.CLAMUX_HOME;
delete process.env.CLAUDE_CONFIG_DIR;

const cli = path.join(root, "dist/cli.js");
const run = promisify(execFile);
const clamux = (...args) => run(process.execPath, [cli, ...args], { cwd: tmp, timeout: 120_000 }).then((r) => r.stdout, (e) => { throw new Error(`${args.join(" ")}: ${e.stderr || e.stdout || e.message}`); });
const clamuxFails = (...args) => run(process.execPath, [cli, ...args], { cwd: tmp, timeout: 60_000 }).then(() => null, (e) => `${e.stdout}${e.stderr}`);
const task = (id) => JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/pipeline/tasks", `${id}.json`), "utf8"));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
const fakeDir = path.join(tmp, "fake-pipeline");
const setFake = (files) => {
  fs.rmSync(fakeDir, { recursive: true, force: true });
  fs.mkdirSync(fakeDir);
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(fakeDir, f), text);
};
const prompts = () => fs.readFileSync(path.join(tmp, "fake-pipeline-prompts.txt"), "utf8");

const proj = path.join(tmp, "proj");
const PIPE = `name: t
inputs:
  goal: { type: text, required: true }
  allowedPaths: { type: list }
stages:
  - id: implement
    type: agent
    prompt: "Do {{goal}}{{#feedback}} FEEDBACK: {{feedback}}{{/feedback}}"
  - id: checks
    type: run
    run: ["node -e \\"process.exit(require('fs').existsSync('fake-implement.txt') ? 0 : 1)\\""]
    goto: [{ on: fail, to: implement, max: 1 }]
  - id: review
    type: agent
    readOnly: true
    outcome: verdict
    prompt: "Review {{task}}. Changed: {{changes}}"
    goto: [{ on: CHANGES, to: implement, max: 1 }]
  - id: approve
    type: human
    goto: [{ on: reject, to: implement, max: 2 }]
`;

describe("clamux pipeline", () => {
  before(() => {
    fs.mkdirSync(path.join(proj, ".clamux/pipelines"), { recursive: true });
    fs.writeFileSync(path.join(proj, ".clamux/pipelines/t.yaml"), PIPE);
    fs.writeFileSync(path.join(proj, "README.md"), "hi\n");
    git(proj, "init", "-q", "-b", "main");
    git(proj, "-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
    git(proj, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
  });

  after(async () => {
    await clamux("pipeline", "stop").catch(() => {});
    for (const id of ["t1", "t2", "t3", "t4", "t5"]) await clamux("pipeline", "rm", id).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("a task goes through agent, checks, review and waits; approving merges it into main", async () => {
    setFake({ "implement.write": "hello" });
    await clamux("pipeline", "new", "t1", "-p", "t", "--dir", proj, "--goal", "say hi", "--set", "allowedPaths=src/**");
    await clamux("pipeline", "run", "--until-idle");
    const t = task("t1");
    assert.equal(t.status, "awaiting", t.message);
    assert.equal(t.results.implement.outcome, "done");
    assert.equal(t.results.checks.outcome, "pass");
    assert.equal(t.results.review.outcome, "APPROVE");
    assert.deepEqual(t.flags, ["fake-implement.txt is outside the allowed paths"]);
    assert.match(t.head, /^[0-9a-f]{40}$/);
    assert.match(prompts(), /Do say hi/);
    assert.match(prompts(), /Changed: fake-implement\.txt \+1 -0/);
    // Trusted ahead, so the session never stops on Claude Code's folder prompt.
    const claudeJson = JSON.parse(fs.readFileSync(path.join(tmp, ".claude.json"), "utf8"));
    assert.equal(claudeJson.projects[fs.realpathSync(t.worktree)].hasTrustDialogAccepted, true);
    // The reviewer runs read-only.
    const cfg = fs.readFileSync(path.join(tmp, ".clamux/run/t1-review.cfg"), "utf8");
    assert.match(cfg, /"--disallowedTools","Edit","Write","NotebookEdit"/);

    const out = await clamux("pipeline", "approve", "t1");
    assert.match(out, /merged pipeline\/t1 into main/);
    assert.equal(task("t1").status, "merged");
    assert.equal(fs.readFileSync(path.join(proj, "fake-implement.txt"), "utf8"), "hello round 1\n");
    assert.equal(fs.existsSync(t.worktree), false);
    assert.equal(git(proj, "branch", "--list", "pipeline/t1"), "");
    assert.doesNotMatch(await clamux("ls"), /t1-implement/);
  });

  test("CHANGES from the review goes back to the implementer with the notes; a reject note does too", async () => {
    setFake({
      "implement.write": "v",
      "review.jsonl": '{"verdict":"CHANGES","summary":"rename the function"}\n{"verdict":"APPROVE","summary":"good now"}\n',
    });
    await clamux("pipeline", "new", "t2", "-p", "t", "--dir", proj, "--goal", "fix it");
    await clamux("pipeline", "run", "--until-idle");
    let t = task("t2");
    assert.equal(t.status, "awaiting", t.message);
    assert.equal(t.visits.implement, 2);
    assert.equal(t.gotos["review->implement"], 1);
    assert.match(prompts(), /FEEDBACK: review said:\nrename the function/);

    await clamux("pipeline", "reject", "t2", "-m", "use tabs please");
    assert.equal(task("t2").status, "queued");
    await clamux("pipeline", "run", "--until-idle");
    t = task("t2");
    assert.equal(t.status, "awaiting", t.message);
    assert.equal(t.visits.implement, 3);
    assert.match(prompts(), /use tabs please/);

    const out = await clamux("pipeline", "reject", "t2", "--discard");
    assert.match(out, /rejected/);
    assert.equal(task("t2").status, "rejected");
    assert.equal(git(proj, "branch", "--list", "pipeline/t2"), "");
  });

  test("a goto past its limit stops the task for you; retry runs the stage again", async () => {
    setFake({ "implement.write": "x", "review.jsonl": '{"verdict":"CHANGES","summary":"still wrong"}\n' });
    await clamux("pipeline", "new", "t3", "-p", "t", "--dir", proj, "--goal", "g");
    await clamux("pipeline", "run", "--until-idle");
    let t = task("t3");
    assert.equal(t.status, "needs-you");
    assert.match(t.message, /reached its limit \(1\)/);
    assert.match(await clamux("pipeline", "show", "t3"), /needs-you/);
    await clamux("pipeline", "retry", "t3");
    await clamux("pipeline", "run", "--until-idle");
    t = task("t3");
    assert.equal(t.status, "needs-you");
    assert.equal(t.visits.review, 3);
  });

  test("a reply without the JSON block is asked for again", async () => {
    setFake({ "implement.write": "y", "implement.jsonl": '"none"\n{"status":"done","summary":"second try"}\n' });
    await clamux("pipeline", "new", "t4", "-p", "t", "--dir", proj, "--goal", "g");
    await clamux("pipeline", "run", "--until-idle");
    const t = task("t4");
    assert.equal(t.status, "awaiting", t.message);
    assert.equal(t.results.implement.summary, "second try");
  });

  test("a parallel stage runs its agents at the same time and commits both", async () => {
    setFake({ "frontend.write": "fe", "backend.write": "be" });
    await clamux("pipeline", "new", "t5", "-p", "parallel", "--dir", proj, "--goal", "both", "--set", "frontend=ui", "--set", "backend=api");
    await clamux("pipeline", "run", "--until-idle");
    const t = task("t5");
    assert.equal(t.status, "awaiting", t.message);
    assert.equal(t.results.frontend.outcome, "done");
    assert.equal(t.results.backend.outcome, "done");
    assert.equal(git(t.worktree, "show", "--stat", "--format=", "HEAD").includes("fake-frontend.txt"), true);
    assert.equal(git(t.worktree, "show", "--stat", "--format=", "HEAD").includes("fake-backend.txt"), true);
    assert.match(prompts(), /Frontend says: fake frontend round 1/);
    await clamux("pipeline", "rm", "t5");
    assert.equal(fs.existsSync(t.worktree), false);
  });

  test("check reports every problem in a pipeline file", async () => {
    const bad = path.join(tmp, "bad.yaml");
    fs.writeFileSync(bad, "name: bad\nstages:\n  - id: a\n    type: agent\n  - id: b\n    type: run\n    run: x\n    goto: [{ on: fail, to: a }]\n  - id: c\n    type: robot\n");
    const out = await clamuxFails("pipeline", "check", bad);
    assert.match(out, /an agent stage needs a prompt/);
    assert.match(out, /goto "a" has no limit \(add max\)/);
    assert.match(out, /type must be one of/);
    const list = await clamux("pipeline", "pipelines", "--dir", proj);
    assert.match(list, /✓ t +implement → checks → review → approve/);
    assert.match(list, /✓ code-change/);
  });

  test("a pipeline with dir: puts its tasks in that folder and refuses another", async () => {
    const userDir = path.join(tmp, ".clamux/pipelines");
    fs.mkdirSync(userDir, { recursive: true });
    const pinned = (dir) => `name: pinned\ndir: ${JSON.stringify(dir)}\ninputs:\n  goal: text\nstages:\n  - id: approve\n    type: human\n`;
    try {
      // ~ is the home folder; a folder that does not exist, or a relative one, is an error.
      const missing = path.join(tmp, "nope.yaml");
      fs.writeFileSync(missing, pinned("~/no-such-folder"));
      assert.match(await clamuxFails("pipeline", "check", missing), /dir "~\/no-such-folder" is not an existing folder/);
      fs.writeFileSync(missing, pinned("relative/folder"));
      assert.match(await clamuxFails("pipeline", "check", missing), /must be an absolute path/);
      fs.writeFileSync(missing, pinned(`~/${path.basename(proj)}`));
      assert.match(await clamux("pipeline", "check", missing), /✓ pinned/);

      // A user pipeline pinned to proj, used from the home folder (the cwd of these commands).
      fs.writeFileSync(path.join(userDir, "pinned.yaml"), pinned(`~/${path.basename(proj)}`));
      assert.match(await clamux("pipeline", "pipelines"), new RegExp(`runs in ${proj.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`));
      await clamux("pipeline", "new", "d1", "-p", "pinned", "--goal", "x");
      assert.equal(task("d1").project, proj);
      // The same folder given explicitly is fine; another one is refused, from new, add and a file's dir.
      await clamux("pipeline", "new", "d2", "-p", "pinned", "--dir", proj);
      assert.equal(task("d2").project, proj);
      assert.match(await clamuxFails("pipeline", "new", "d3", "-p", "pinned", "--dir", tmp), /runs only in .*\(its dir:\)/);
      const file = path.join(tmp, "d3.yaml");
      fs.writeFileSync(file, "pipeline: pinned\n");
      await clamux("pipeline", "add", file);
      assert.equal(task("d3").project, proj);
      fs.writeFileSync(path.join(tmp, "d4.yaml"), "pipeline: pinned\ndir: .\n");
      assert.match(await clamuxFails("pipeline", "add", path.join(tmp, "d4.yaml")), /runs only in/);
      assert.equal(fs.existsSync(path.join(tmp, ".clamux/pipeline/tasks/d4.json")), false);
    } finally {
      for (const id of ["d1", "d2", "d3"]) await clamux("pipeline", "rm", id).catch(() => {});
      fs.rmSync(path.join(userDir, "pinned.yaml"), { force: true });
    }
  });

  test("a task runs under the account it was queued with, not the pipeline's", async () => {
    const accounts = path.join(tmp, ".clamux/accounts.json");
    const dirOf = (n) => path.join(tmp, `acc-${n}`);
    for (const n of ["work", "other"]) fs.mkdirSync(dirOf(n), { recursive: true });
    fs.mkdirSync(path.dirname(accounts), { recursive: true });
    fs.writeFileSync(accounts, JSON.stringify({ work: { dir: dirOf("work") }, other: { dir: dirOf("other") }, dev: { agent: "codex", dir: dirOf("dev") } }));
    const pipe = path.join(proj, ".clamux/pipelines/acct.yaml");
    fs.writeFileSync(pipe, "name: acct\naccount: other\ninputs:\n  goal: text\nstages:\n  - id: implement\n    type: agent\n    prompt: \"Do {{goal}}\"\n  - id: approve\n    type: human\n");
    try {
      setFake({ "implement.write": "acct" });
      await clamux("pipeline", "new", "a1", "-p", "acct", "--dir", proj, "--goal", "g", "--account", "work");
      assert.equal(task("a1").account, "work");
      // The pipeline's account: changing later does not move the task.
      fs.writeFileSync(pipe, fs.readFileSync(pipe, "utf8").replace("account: other", "account: nope"));
      await clamux("pipeline", "run", "--until-idle");
      const t = task("a1");
      assert.equal(t.status, "awaiting", t.message);
      const saved = JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/saved/a1-implement.json"), "utf8"));
      assert.equal(saved.account, "work");
      // Its folder was trusted in that account's config, not the default one.
      const trusted = JSON.parse(fs.readFileSync(path.join(dirOf("work"), ".claude.json"), "utf8"));
      assert.equal(trusted.projects[fs.realpathSync(t.worktree)].hasTrustDialogAccepted, true);
      assert.match(await clamux("pipeline", "show", "a1"), /^account +work$/m);
      assert.match(await clamux("pipeline", "ls"), /a1 .* work /);

      // Without --account it takes the pipeline's; "default" is the default login; an unknown one (or another
      // agent's) is refused with the list.
      fs.writeFileSync(pipe, fs.readFileSync(pipe, "utf8").replace("account: nope", "account: other"));
      await clamux("pipeline", "new", "a2", "-p", "acct", "--dir", proj);
      assert.equal(task("a2").account, "other");
      await clamux("pipeline", "new", "a3", "-p", "acct", "--dir", proj, "-A", "default");
      assert.equal(task("a3").account, "default");
      for (const bad of ["nope", "dev"]) {
        assert.match(await clamuxFails("pipeline", "new", "a4", "-p", "acct", "--dir", proj, "-A", bad), new RegExp(`no account "${bad}"; the accounts are: default, other, work`));
      }
      const file = path.join(tmp, "a4.yaml");
      fs.writeFileSync(file, `pipeline: acct\ndir: ${JSON.stringify(proj)}\naccount: work\n`);
      await clamux("pipeline", "add", file);
      assert.equal(task("a4").account, "work");
      fs.writeFileSync(file, `id: a5\npipeline: acct\ndir: ${JSON.stringify(proj)}\naccount: nope\n`);
      assert.match(await clamuxFails("pipeline", "add", file), /no account "nope"/);
    } finally {
      for (const id of ["a1", "a2", "a3", "a4"]) await clamux("pipeline", "rm", id).catch(() => {});
      fs.rmSync(pipe, { force: true });
      fs.rmSync(accounts, { force: true });
    }
  });
});

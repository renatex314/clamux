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

  test("check warns about keys a stage does not have (deny outside permissions, typos), and still passes", async () => {
    const odd = path.join(tmp, "odd.yaml");
    fs.writeFileSync(odd, [
      "name: odd",
      "stages:",
      "  - id: write",
      "    type: agent",
      "    prompt: do it",
      "    deny: [\"Bash(rm *)\"]",
      "    promt: typo",
      "    run: npm test",
      "    permissions: { alow: [Read] }",
      "    goto: [{ on: fail, to: write, max: 2, maxx: 3 }]",
      "  - id: both",
      "    type: parallel",
      "    stages:",
      "      - { id: x, type: agent, prompt: a, keepsession: false }",
      "      - { id: y, type: agent, prompt: b }",
      "  - { id: ok, type: human, ask: fine?, whatever: 1 }",
      "",
    ].join("\n"));
    const out = await clamux("pipeline", "check", odd); // warnings only: exit 0
    assert.match(out, /✓ odd/);
    assert.match(out, /warning: stage "write": unknown key "deny" \(ignored\): it goes under permissions:/);
    assert.match(out, /warning: stage "write": unknown key "promt" \(ignored\): did you mean "prompt"\?/);
    assert.match(out, /warning: stage "write": unknown key "run" \(ignored\): it is for run stages, and this is an agent stage/);
    assert.match(out, /warning: stage "write": permissions: unknown key "alow" \(ignored\): did you mean "allow"\?/);
    assert.match(out, /warning: stage "write": goto: unknown key "maxx" \(ignored\): did you mean "max"\?/);
    assert.match(out, /warning: stage "x": unknown key "keepsession" \(ignored\): did you mean "keepSession"\?/);
    assert.match(out, /warning: stage "ok": unknown key "whatever" \(ignored\)$/m);
    assert.equal(out.match(/warning:/g).length, 7, out);

    // A broken file shows its warnings too, under its errors; a clean one (and every built-in) shows none.
    const bad = path.join(tmp, "bad2.yaml");
    fs.writeFileSync(bad, "name: bad2\nstages:\n  - { id: a, type: agent, deny: [x] }\n");
    const out2 = await clamuxFails("pipeline", "check", bad);
    assert.match(out2, /an agent stage needs a prompt[\s\S]*warning: stage "a": unknown key "deny"/);
    assert.doesNotMatch(await clamux("pipeline", "check", path.join(proj, ".clamux", "pipelines", "t.yaml")), /warning/);
    const dir = fs.mkdtempSync(path.join(tmp, "tpl-"));
    try {
      for (const name of ["code-change", "single-agent", "research", "parallel"]) {
        await run(process.execPath, [cli, "pipeline", "init", name, "--as", `tpl-${name}`], { cwd: dir, timeout: 60_000 });
        const out3 = await clamux("pipeline", "check", path.join(dir, ".clamux", "pipelines", `tpl-${name}.yaml`));
        assert.match(out3, /✓ /);
        assert.doesNotMatch(out3, /warning/, `${name}: ${out3}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

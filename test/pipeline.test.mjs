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
process.env.CLAMUX_TEST_PIPELINE_QUIET_MS = "1500";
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
// The prompts a task's agents got, in order (the fake logs each as "--- <stage> <n>" then the prompt).
const promptsOf = (id) => prompts().split(/^--- /m).filter((p) => p.includes(`task=${id} `));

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
// A pipeline whose implement prompt does not show {{feedback}}: the runner appends it.
const PIPE_NF = `name: nf
inputs:
  goal: { type: text, required: true }
stages:
  - id: implement
    type: agent
    prompt: "Do {{goal}}"
  - id: approve
    type: human
    goto: [{ on: reject, to: implement, max: 2 }]
`;

describe("clamux pipeline", () => {
  before(() => {
    fs.mkdirSync(path.join(proj, ".clamux/pipelines"), { recursive: true });
    fs.writeFileSync(path.join(proj, ".clamux/pipelines/t.yaml"), PIPE);
    fs.writeFileSync(path.join(proj, ".clamux/pipelines/nf.yaml"), PIPE_NF);
    fs.writeFileSync(path.join(proj, "README.md"), "hi\n");
    git(proj, "init", "-q", "-b", "main");
    git(proj, "-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
    git(proj, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
  });

  after(async () => {
    await clamux("pipeline", "stop").catch(() => {});
    for (const id of ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"]) await clamux("pipeline", "rm", id).catch(() => {});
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
    // The prompt shows {{feedback}} itself, so the note is not appended a second time.
    const p2 = promptsOf("t2");
    assert.equal(p2.filter((p) => p.includes("use tabs please")).length, 1);
    assert.equal(p2.some((p) => /## Feedback from the previous round/.test(p)), false);

    const out = await clamux("pipeline", "reject", "t2", "--discard");
    assert.match(out, /rejected/);
    assert.equal(task("t2").status, "rejected");
    assert.equal(git(proj, "branch", "--list", "pipeline/t2"), "");
  });

  test("a note sent to a prompt without {{feedback}} is appended in its own section; none without feedback", async (t) => {
    // Its own id, cleaned up here: the ids t6+ belong to other tests (merged from other branches).
    t.after(() => clamux("pipeline", "rm", "fb-auto").catch(() => {}));
    setFake({ "implement.write": "nf" });
    await clamux("pipeline", "new", "fb-auto", "-p", "nf", "--dir", proj, "--goal", "do the thing");
    await clamux("pipeline", "run", "--until-idle");
    assert.equal(task("fb-auto").status, "awaiting", task("fb-auto").message);
    let p = promptsOf("fb-auto");
    assert.equal(p.length, 1);
    assert.match(p[0], /Do do the thing/);
    assert.doesNotMatch(p[0], /Feedback from/); // no feedback, no section

    await clamux("pipeline", "reject", "fb-auto", "-m", "use spaces, not tabs\nand keep the header");
    await clamux("pipeline", "run", "--until-idle");
    assert.equal(task("fb-auto").status, "awaiting", task("fb-auto").message);
    p = promptsOf("fb-auto");
    assert.equal(p.length, 2);
    assert.match(p[1], /Do do the thing\s+## Feedback from the previous round\s+Your reviewer \(a person\) rejected it:\s+use spaces, not tabs/);
    assert.match(p[1], /and keep the header/);
    assert.equal(p[1].split("## Feedback from the previous round").length, 2);
    await clamux("pipeline", "rm", "fb-auto");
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

  test("a retry note reaches the same stage's agent with the reason it stopped; pending feedback is kept", async (t) => {
    t.after(() => clamux("pipeline", "rm", "rn1").catch(() => {}));
    // The review sends it back; the implementer then never gives its JSON: it stops with that feedback not consumed.
    setFake({
      "implement.write": "r",
      "implement.jsonl": '{"status":"done","summary":"one"}\n"none"\n',
      "review.jsonl": '{"verdict":"CHANGES","summary":"rename the function"}\n{"verdict":"APPROVE","summary":"ok"}\n',
    });
    await clamux("pipeline", "new", "rn1", "-p", "t", "--dir", proj, "--goal", "g");
    await clamux("pipeline", "run", "--until-idle");
    let s = task("rn1");
    assert.equal(s.status, "needs-you");
    assert.match(s.message, /^implement: /);
    assert.match(s.feedback, /rename the function/);
    const { stage, gotos, message } = s;

    assert.match(await clamux("pipeline", "retry", "rn1", "-m", "end with the JSON\nplease"), /rn1 queued again; your note goes to its agent/);
    s = task("rn1");
    assert.equal(s.stage, stage);
    assert.deepEqual(s.gotos, gotos);
    assert.equal(s.feedback, `review said:\nrename the function\n\nThis stage stopped before: ${message}\n\n` +
      "A person asks you to try again (a new attempt at the same stage, not a rejection), with this note:\nend with the JSON\nplease");
    assert.equal(s.history.at(-1).text, "retry: end with the JSON · please");
    assert.equal(s.history.at(-1).stage, "implement");
    assert.match(await clamux("pipeline", "show", "rn1"), /retry: end with the JSON · please/);
    assert.match(await clamuxFails("pipeline", "retry", "rn1", "-m", "again"), /only a stopped task \(needs-you\) can be retried/);

    setFake({ "implement.write": "r2" });
    await clamux("pipeline", "run", "--until-idle");
    s = task("rn1");
    assert.equal(s.status, "awaiting", s.message);
    assert.equal(s.feedback, null);
    const got = promptsOf("rn1").filter((p) => p.startsWith("implement")).at(-1);
    assert.match(got, /FEEDBACK: review said:\nrename the function\n\nThis stage stopped before: implement: [^]*with this note:\nend with the JSON\nplease/);
    assert.doesNotMatch(promptsOf("rn1").at(-1), /with this note/); // consumed: the review does not get it
  });

  test("a reject note goes after the feedback no agent has used yet, with or without a note", async (t) => {
    t.after(() => clamux("pipeline", "rm", "rj1").catch(() => {}));
    // The review sends it back; the implementer then never gives its JSON: it stops with that feedback not consumed.
    setFake({
      "implement.write": "r",
      "implement.jsonl": '{"status":"done","summary":"one"}\n"none"\n',
      "review.jsonl": '{"verdict":"CHANGES","summary":"rename the function"}\n{"verdict":"APPROVE","summary":"ok"}\n',
    });
    await clamux("pipeline", "new", "rj1", "-p", "t", "--dir", proj, "--goal", "g");
    await clamux("pipeline", "run", "--until-idle");
    const stopped = task("rj1");
    assert.equal(stopped.status, "needs-you");
    assert.match(stopped.feedback, /rename the function/);

    await clamux("pipeline", "reject", "rj1");
    assert.equal(task("rj1").feedback, "review said:\nrename the function\n\nRejected by a person, without a note: look again at the goal and the criteria.");
    fs.writeFileSync(path.join(tmp, ".clamux/pipeline/tasks/rj1.json"), JSON.stringify(stopped));
    await clamux("pipeline", "reject", "rj1", "-m", "use tabs");
    assert.equal(task("rj1").feedback, "review said:\nrename the function\n\nYour reviewer (a person) rejected it:\nuse tabs");

    setFake({ "implement.write": "r2" });
    await clamux("pipeline", "run", "--until-idle");
    let s = task("rj1");
    assert.equal(s.status, "awaiting", s.message);
    assert.equal(s.feedback, null);
    const got = promptsOf("rj1").filter((p) => p.startsWith("implement")).at(-1);
    assert.match(got, /FEEDBACK: review said:\nrename the function\n\nYour reviewer \(a person\) rejected it:\nuse tabs/);
    // Consumed: the next reject has only its own note.
    await clamux("pipeline", "reject", "rj1", "-m", "one more thing");
    s = task("rj1");
    assert.equal(s.feedback, "Your reviewer (a person) rejected it:\none more thing");
  });

  test("a retry note reaches a prompt without {{feedback}}, in round 1 too; without a note nothing is added", async (t) => {
    t.after(() => clamux("pipeline", "rm", "rn2").catch(() => {}));
    setFake({ "implement.jsonl": '{"status":"blocked","summary":"no key"}\n' });
    await clamux("pipeline", "new", "rn2", "-p", "nf", "--dir", proj, "--goal", "the thing");
    // Stopped before any stage ran, as when the workspace cannot be prepared: the retry is the stage's round 1.
    const file = path.join(tmp, ".clamux/pipeline/tasks/rn2.json");
    fs.writeFileSync(file, JSON.stringify({ ...task("rn2"), status: "needs-you", message: "could not prepare the workspace: x" }));
    await clamux("pipeline", "retry", "rn2", "-m", "fixed the folder");
    await clamux("pipeline", "run", "--until-idle");
    let s = task("rn2");
    assert.equal(s.status, "needs-you");
    assert.equal(s.visits.implement, 1);
    assert.match(promptsOf("rn2")[0], /Do the thing\s+## Feedback from the previous round\s+This stage stopped before: could not prepare the workspace: x\s[^]*with this note:\nfixed the folder/);

    assert.match(await clamux("pipeline", "retry", "rn2"), /^↻ rn2 queued again\s*$/);
    assert.equal(task("rn2").feedback, null);
    assert.equal(task("rn2").history.at(-1).text, "retry");
    await clamux("pipeline", "run", "--until-idle");
    s = task("rn2");
    assert.equal(s.visits.implement, 2);
    assert.doesNotMatch(promptsOf("rn2").at(-1), /Feedback from|stopped before/);
  });

  test("a retry note at a checks stage goes to the next agent, next to the check that failed", async (t) => {
    t.after(() => clamux("pipeline", "rm", "rn3").catch(() => {}));
    fs.writeFileSync(path.join(proj, ".clamux/pipelines/ck.yaml"), PIPE.replace("name: t", "name: ck").replace("fake-implement.txt", "never-written.txt"));
    setFake({ "implement.write": "c" });
    await clamux("pipeline", "new", "rn3", "-p", "ck", "--dir", proj, "--goal", "g");
    await clamux("pipeline", "run", "--until-idle");
    let s = task("rn3");
    assert.equal(s.status, "needs-you");
    assert.equal(s.stage, 1);
    assert.match(await clamux("pipeline", "retry", "rn3", "-m", "the file is mine to add"), /checks runs no agent, so your note goes to the next one that runs/);
    s = task("rn3");
    assert.equal(s.stage, 1);
    assert.match(s.feedback, /^The stage "checks" stopped before: checks ended with "fail"/);
    // One more goto allowed, so the failed check goes back to the implementer: with the note, not instead of it.
    fs.writeFileSync(path.join(tmp, ".clamux/pipeline/tasks/rn3.json"), JSON.stringify({ ...s, gotos: {} }));
    await clamux("pipeline", "run", "--until-idle");
    const got = promptsOf("rn3").filter((p) => p.startsWith("implement")).at(-1);
    assert.match(got, /with this note:\nthe file is mine to add\n\nThe check `node -e/);
  });

  test("a reply without the JSON block is asked for again", async () => {
    setFake({ "implement.write": "y", "implement.jsonl": '"none"\n{"status":"done","summary":"second try"}\n' });
    await clamux("pipeline", "new", "t4", "-p", "t", "--dir", proj, "--goal", "g");
    await clamux("pipeline", "run", "--until-idle");
    const t = task("t4");
    assert.equal(t.status, "awaiting", t.message);
    assert.equal(t.results.implement.summary, "second try");
  });

  test("a turn that ends with a background agent still running is waited for, not asked for the JSON", async () => {
    const one = (name, extra = "") => fs.writeFileSync(path.join(proj, `.clamux/pipelines/${name}.yaml`),
      `name: ${name}\ninputs:\n  goal: { type: text, required: true }\nstages:\n  - id: audit\n    type: agent\n${extra}    prompt: "Audit {{goal}}"\n`);
    one("bg");
    one("bgslow", "    timeout: 5s\n");
    setFake({ "audit.background": "8000", "audit.jsonl": '{"status":"done","summary":"audit written"}\n' });
    await clamux("pipeline", "new", "bg6", "-p", "bg", "--dir", proj, "--goal", "the code");
    await clamux("pipeline", "run", "--until-idle");
    let t = task("bg6");
    assert.equal(t.status, "awaiting", t.message);
    assert.equal(t.results.audit.summary, "audit written");
    const history = t.history.map((e) => e.text).join("\n");
    assert.match(history, /the turn ended with 1 background agent still running; waiting/);
    assert.doesNotMatch(history, /no JSON block/);
    assert.doesNotMatch(prompts().slice(prompts().indexOf("task=bg6")), /did not end with/);
    await clamux("pipeline", "rm", "bg6");

    // The stage's timeout still holds, and says what it was waiting for.
    setFake({ "audit.background": "12000" });
    await clamux("pipeline", "new", "bg7", "-p", "bgslow", "--dir", proj, "--goal", "the code");
    await clamux("pipeline", "run", "--until-idle");
    t = task("bg7");
    assert.equal(t.status, "needs-you");
    assert.match(t.message, /still waiting for 1 background agent/);
    assert.doesNotMatch(prompts().slice(prompts().indexOf("task=bg7")), /did not end with/);
    // The session is kept for you to look at, and known to the task, so rm stops it.
    assert.equal(t.sessions.audit, "bg7-audit");
    assert.match(await clamux("ls"), /bg7-audit/);
    await clamux("pipeline", "rm", "bg7");
    assert.doesNotMatch(await clamux("ls"), /bg7-audit/);
  });

  test("a final JSON without the fence is the result, braces inside its strings included", async () => {
    const reply = 'Done. An example first: {"status":"blocked"} was not it.\n' +
      JSON.stringify({ status: "done", summary: 'handled {x} and "}" in text' });
    setFake({ "implement.write": "z", "implement.jsonl": JSON.stringify(`raw:${reply}`) + "\n" });
    await clamux("pipeline", "new", "t6", "-p", "t", "--dir", proj, "--goal", "g");
    await clamux("pipeline", "run", "--until-idle");
    const t = task("t6");
    assert.equal(t.status, "awaiting", t.message);
    assert.equal(t.results.implement.summary, 'handled {x} and "}" in text');
    assert.doesNotMatch(prompts().split("task=t6 ")[1], /Your reply did not end/);
  });

  test("a session that never reports idle after its final reply is not waited on forever", async () => {
    setFake({ "implement.write": "w", "implement.jsonl": '{"status":"done","summary":"no stop event","_nostop":true}\n' });
    await clamux("pipeline", "new", "t7", "-p", "t", "--dir", proj, "--goal", "g");
    await clamux("pipeline", "run", "--until-idle");
    const t = task("t7");
    assert.equal(t.status, "awaiting", t.message);
    assert.equal(t.results.implement.summary, "no stop event");
    assert.ok(t.history.some((e) => /still says (working|stale\?), but its reply is complete/.test(e.text)), JSON.stringify(t.history));
  });

  test("no JSON even after asking again stops the task for you, with the reason in the log", async () => {
    setFake({ "implement.jsonl": '"none"\n' });
    await clamux("pipeline", "new", "t8", "-p", "t", "--dir", proj, "--goal", "g");
    await clamux("pipeline", "run", "--until-idle");
    const t = task("t8");
    assert.equal(t.status, "needs-you");
    assert.match(t.message, /^implement: the agent's reply had no JSON with "status", also after being asked again/);
    assert.match(t.message, /I forgot the block/);
    const log = t.history.map((e) => e.text).join("\n");
    assert.match(log, /no JSON with "status"; asking the session for it again/);
    assert.match(log, /needs you: implement: the agent's reply had no JSON/);
    assert.equal(prompts().split("task=t8 ")[1].match(/Your reply did not end/g)?.length, 1);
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
  test("an agent that asks waits for your answer; the same stage and session go on with it", async () => {
    const pipe = path.join(proj, ".clamux/pipelines/ask.yaml");
    fs.writeFileSync(pipe, "name: ask\ninputs:\n  goal: text\nstages:\n  - id: implement\n    type: agent\n    keepSession: false\n" +
      "    prompt: \"Do {{goal}}{{#feedback}} FEEDBACK: {{feedback}}{{/feedback}}\"\n    goto: [{ on: reject, to: implement, max: 3 }]\n  - id: approve\n    type: human\n");
    try {
      setFake({
        "implement.jsonl": [
          { status: "pergunta", summary: "1. tabs or spaces? a) tabs b) spaces (I recommend a)\n2. rename it? a) yes b) no" },
          { status: "question", summary: "3. one more? a) yes b) no" },
          { status: "done", summary: "did it" },
        ].map((j) => JSON.stringify(j)).join("\n") + "\n",
      });
      await clamux("pipeline", "new", "q1", "-p", "ask", "--dir", proj, "--goal", "g");
      await clamux("pipeline", "run", "--until-idle");
      let t = task("q1");
      assert.equal(t.status, "asking", t.message);
      assert.equal(t.message, "1. tabs or spaces? a) tabs b) spaces (I recommend a)\n2. rename it? a) yes b) no");
      assert.match(await clamux("pipeline", "ls"), /q1 .*\? asks you/);
      assert.match(await clamux("pipeline", "status"), /1 asking you/);
      const shown = await clamux("pipeline", "show", "q1");
      assert.match(shown, /questions for you \(implement\)\n  1\. tabs or spaces\?.*\n  2\. rename it\?/);
      assert.match(shown, /clamux pipeline answer q1 -m/);
      assert.match(shown, /\? implement/);
      // Only a task that asks can be answered; an empty answer is refused.
      assert.match(await clamuxFails("pipeline", "answer", "q1", "-m", "  "), /the answer is empty/);

      await clamux("pipeline", "answer", "q1", "-m", "1: a\n2: b");
      t = task("q1");
      assert.equal(t.status, "queued");
      assert.equal(t.stage, 0);
      assert.deepEqual(t.gotos, {});
      assert.equal(t.feedback, "You asked:\n1. tabs or spaces? a) tabs b) spaces (I recommend a)\n2. rename it? a) yes b) no\n\nThe user (a person) answered:\n1: a\n2: b");
      assert.equal(t.history.at(-1).text, "answered: 1: a · 2: b");
      assert.equal(t.history.at(-1).stage, "implement");
      await clamux("pipeline", "run", "--until-idle");
      t = task("q1");
      // Asked again: the session was kept (keepSession: false notwithstanding), so its second reply is the next one.
      assert.equal(t.status, "asking", t.message);
      assert.equal(t.message, "3. one more? a) yes b) no");
      assert.match(prompts(), /--- implement 2\nDo g FEEDBACK: You asked:\n1\. tabs or spaces\?[^]*The user \(a person\) answered:\n1: a\n2: b/);

      // From a file this time.
      const file = path.join(tmp, "answer.txt");
      fs.writeFileSync(file, "3: b\r\n");
      await clamux("pipeline", "answer", "q1", "-F", file);
      await clamux("pipeline", "run", "--until-idle");
      t = task("q1");
      assert.equal(t.status, "awaiting", t.message);
      assert.equal(t.visits.implement, 3);
      assert.deepEqual(t.gotos, {});
      assert.match(prompts(), /--- implement 3\nDo g FEEDBACK: You asked:\n3\. one more\?[^]*answered:\n3: b\n/);
      // Not asking anymore: refused, and so is a task that never asked.
      assert.match(await clamuxFails("pipeline", "answer", "q1", "-m", "x"), /'q1' is awaiting; only a task whose agent asked you something can be answered/);
      // keepSession: false: once it stopped asking, the session went.
      assert.doesNotMatch(await clamux("ls"), /q1-implement/);
    } finally {
      await clamux("pipeline", "rm", "q1").catch(() => {});
      fs.rmSync(pipe, { force: true });
    }
  });

  test("a question menu on screen is closed and becomes a question, not a denial; questions: is checked", async () => {
    const pipe = path.join(proj, ".clamux/pipelines/menu.yaml");
    fs.writeFileSync(pipe, "name: menu\nquestions: [ask-me]\ninputs:\n  goal: text\nstages:\n  - id: implement\n    type: agent\n    prompt: \"Do {{goal}}\"\n  - id: approve\n    type: human\n");
    try {
      setFake({ "implement.menu": "", "implement.jsonl": '{"status":"ask-me","summary":"1. a or b?"}\n' });
      await clamux("pipeline", "new", "q2", "-p", "menu", "--dir", proj, "--goal", "g");
      await clamux("pipeline", "run", "--until-idle");
      const t = task("q2");
      assert.equal(t.status, "asking", t.message);
      assert.equal(t.message, "1. a or b?");
      assert.equal(t.denials.implement, 0);
      assert.ok(t.history.some((e) => /closed a question menu/.test(e.text)));
      assert.match(prompts(), /Nobody can answer menus[^]*"status": "ask-me"/);

      const bad = path.join(tmp, "bad-q.yaml");
      fs.writeFileSync(bad, "name: badq\nquestions: [done]\nstages:\n  - id: a\n    type: agent\n    prompt: p\n    goto: [{ on: pergunta, to: a, max: 1 }]\n" +
        "  - id: b\n    type: agent\n    prompt: p\n    questions: [huh]\n    goto: [{ on: huh, to: a, max: 1 }]\n  - id: c\n    type: human\n    questions: x\n");
      const out = await clamuxFails("pipeline", "check", bad);
      assert.match(out, /pipeline: questions: "done" is a success outcome/);
      assert.match(out, /stage "b": goto on "huh", which is in questions:/);
      assert.match(out, /stage "c": questions: only agent and parallel stages ask/);
      assert.doesNotMatch(out, /stage "a": goto on/);
      fs.writeFileSync(bad, "name: okq\nstages:\n  - id: a\n    type: agent\n    prompt: p\n    goto: [{ on: pergunta, to: a, max: 1 }]\n");
      assert.match(await clamuxFails("pipeline", "check", bad), /stage "a": goto on "pergunta", which is in questions:/);
    } finally {
      await clamux("pipeline", "rm", "q2").catch(() => {});
      fs.rmSync(pipe, { force: true });
    }
  });

  test("check notes stages that get feedback without showing {{feedback}}, and still passes", async () => {
    const nf = await clamux("pipeline", "check", path.join(proj, ".clamux/pipelines/nf.yaml"));
    assert.match(nf, /✓ nf/);
    assert.match(nf, /note: stage "implement" gets feedback \(approve on reject\) but its prompt has no \{\{feedback\}\}: it is appended at the end/);
    const t = await clamux("pipeline", "check", path.join(proj, ".clamux/pipelines/t.yaml"));
    assert.match(t, /✓ t/);
    assert.doesNotMatch(t, /note:/);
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

  test("the parallel limit changes while the runner runs, without stopping a task; kick starts a queued one now", async (t) => {
    // Each task waits in a run stage until the file "go" exists, so the slots stay taken as long as the test wants.
    const dir = path.join(tmp, "gate");
    fs.mkdirSync(path.join(dir, ".clamux/pipelines"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".clamux/pipelines/gate.yaml"), `name: gate
workspace: dir
inputs:
  goal: { type: text }
stages:
  - id: wait
    type: run
    run: ["node -e \\"setInterval(() => { if (require('fs').existsSync('go')) process.exit(0) }, 100)\\""]
`);
    const ids = ["par1", "par2", "par3"];
    t.after(async () => {
      fs.writeFileSync(path.join(dir, "go"), "");
      await clamux("pipeline", "stop").catch(() => {});
      for (const id of ids) await clamux("pipeline", "rm", id).catch(() => {});
    });
    // An earlier test that failed can leave a task queued or running, and it would take a slot this test counts on.
    for (const f of fs.readdirSync(path.join(tmp, ".clamux/pipeline/tasks")).filter((f) => f.endsWith(".json"))) {
      const left = JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/pipeline/tasks", f), "utf8"));
      if (left.status === "queued" || left.status === "running") await clamux("pipeline", "rm", left.id);
    }
    const started = (id) => !!task(id).visits.wait;
    const until = async (what, ok) => {
      for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) if (ok()) return;
      assert.fail(`timed out waiting for ${what}`);
    };
    for (const id of ids) await clamux("pipeline", "new", id, "-p", "gate", "--dir", dir);
    assert.match(await clamuxFails("pipeline", "parallel", "2"), /the runner is off/);
    assert.match(await clamuxFails("pipeline", "start", "--parallel", "0"), /whole number from 1/);

    await clamux("pipeline", "start", "--parallel", "1");
    await until("par1 to start", () => started("par1"));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(task("par2").status, "queued", "one slot: par2 waits");
    assert.match(await clamux("pipeline", "parallel"), /^1 parallel/);

    // More slots: the queue moves at once, and the running task is not restarted.
    assert.match(await clamux("pipeline", "parallel", "2"), /parallel: 1 -> 2/);
    await until("par2 to start", () => started("par2"));
    assert.match(await clamux("pipeline", "status"), /· 2 parallel ·/);
    assert.equal(task("par3").status, "queued");
    assert.equal(task("par1").visits.wait, 1);

    // start --parallel with the runner on only changes the limit.
    assert.match(await clamux("pipeline", "start", "--parallel", "2"), /already on \(pid \d+, 2 parallel\)/);

    // kick: par3 starts outside the limit.
    assert.match(await clamuxFails("pipeline", "kick", "par1"), /not queued/);
    assert.match(await clamux("pipeline", "kick", "par3"), /par3 starts now/);
    await until("par3 to start", () => started("par3"));

    // Fewer slots: nobody is stopped.
    assert.match(await clamux("pipeline", "parallel", "1"), /parallel: 2 -> 1 · the 3 running keep going/);
    await new Promise((r) => setTimeout(r, 1500));
    for (const id of ids) assert.equal(task(id).status, "running", `${id} keeps running`);
    for (const id of ids) assert.equal(task(id).visits.wait, 1, `${id} was not restarted`);
    assert.match(await clamux("pipeline", "status"), /· 1 parallel ·/);

    fs.writeFileSync(path.join(dir, "go"), "");
    await until("every task to finish", () => ids.every((id) => task(id).status === "done"));
    assert.match(fs.readFileSync(path.join(tmp, ".clamux/pipeline/runner.log"), "utf8"), /parallel: 1 -> 2/);
  });

  test("a restarted runner resumes a stage whose session still works, or reads its unread reply, without a new round", async (t) => {
    const dir = path.join(tmp, "resume");
    fs.mkdirSync(path.join(dir, ".clamux/pipelines"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".clamux/pipelines/hold.yaml"), `name: hold
workspace: dir
inputs:
  goal: { type: text }
stages:
  - id: work
    type: agent
    prompt: "Work on {{task}}"
`);
    const ids = ["rs1", "rs2"];
    // The fake agent stays busy while fake-pipeline/<session>.hold exists.
    setFake({ "rs1-work.hold": "", "rs2-work.hold": "" });
    const release = (id) => fs.rmSync(path.join(fakeDir, `${id}-work.hold`), { force: true });
    t.after(async () => {
      ids.forEach(release);
      await clamux("pipeline", "stop").catch(() => {});
      for (const id of ids) await clamux("pipeline", "rm", id).catch(() => {});
    });
    const until = async (what, ok, ms = 60_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) if (await ok()) return;
      assert.fail(`timed out waiting for ${what}`);
    };
    const state = async (name) => new RegExp(`^${name}\\s.*?\\s(\\w+)\\s+\\d`, "m").exec(await clamux("ls"))?.[1];
    // An earlier test that failed can leave a task running; it would take a slot.
    const taskDir = path.join(tmp, ".clamux/pipeline/tasks");
    for (const f of fs.existsSync(taskDir) ? fs.readdirSync(taskDir).filter((f) => f.endsWith(".json")) : []) {
      const left = JSON.parse(fs.readFileSync(path.join(tmp, ".clamux/pipeline/tasks", f), "utf8"));
      if (left.status === "queued" || left.status === "running") await clamux("pipeline", "rm", left.id);
    }
    for (const id of ids) await clamux("pipeline", "new", id, "-p", "hold", "--dir", dir);
    await clamux("pipeline", "start", "--parallel", "2");
    for (const id of ids) await until(`${id} to send its prompt`, async () => (await state(`${id}-work`)) === "working");

    await clamux("pipeline", "stop");
    await until("the runner to stop", async () => /runner: off/.test(await clamux("pipeline", "status")));
    // stop leaves the sessions working. rs2 finishes while no runner is on: its reply waits, unread.
    assert.equal(await state("rs1-work"), "working");
    release("rs2");
    await until("rs2's session to finish", async () => (await state("rs2-work")) === "idle");

    await clamux("pipeline", "start", "--parallel", "2");
    await until("rs2 to be read", () => task("rs2").status === "done");
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(task("rs1").status, "running", task("rs1").message);
    assert.equal(await state("rs1-work"), "working", "rs1's session is not replaced");
    release("rs1");
    await until("rs1 to finish", () => task("rs1").status === "done");

    for (const id of ids) {
      const done = task(id);
      assert.equal(done.visits.work, 1, `${id}: no new round`);
      assert.equal(done.results.work.round, 1);
      assert.equal(done.results.work.outcome, "done");
      assert.equal(done.turns, undefined);
      assert.ok(done.history.some((e) => /resumed \(round 1\)/.test(e.text)), `${id} says it resumed`);
      assert.equal((prompts().match(new RegExp(`Work on ${id}\\b`, "g")) ?? []).length, 1, `${id}: the prompt went out once`);
    }
  });
});

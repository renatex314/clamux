// What the pipeline tab shows of a task, as data: the table's columns at each width, the progress bar, the stage
// list (checks and parallel stages included), what a task waits on you for, and the newest output.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const V = await import("../dist/pipeline-view.js");
const { tableColumns, progress, progressBar, stageRows, stageMark, askBlock, lastOutput, outputs, currentStage, stageTime, summaryFields } = V;

const keys = (c) => c.cols.map((x) => x.key);
const total = (c) => 2 + c.cols.reduce((n, x) => n + x.width, 0);
const ids = ["demanda-141", "demanda-107-correcao"];
const stages = ["pronta", "implementar"];

const agent = (id) => ({ id, label: id, goto: [], type: "agent", prompt: "", readOnly: false, outcome: "status", timeout: 60, permissions: {}, keepSession: true });
const pipeline = {
  name: "p", inputs: { demand: { type: "text", label: "demand", required: true } }, stages: [
    agent("impl"),
    { id: "checks", label: "checks", goto: [], type: "run", run: ["npm test"], timeout: 20 },
    { id: "both", label: "both", goto: [], type: "parallel", stages: [agent("a"), agent("b")] },
    { id: "approve", label: "approve", goto: [], type: "human", ask: "Merge it?\nYES = a" },
  ],
};
const now = 1_000_000_000;
const task = (o) => ({
  id: "t1", project: "/x/proj", pipeline: "p", inputs: { demand: "#1" }, status: "running", stage: 0, visits: {}, gotos: {},
  feedback: null, results: {}, history: [], sessions: {}, flags: [], cost: 0, costs: {}, denials: {}, createdAt: now, updatedAt: now, ...o,
});

describe("pipeline tab view", () => {
  test("table columns: all of them on a wide screen; AGE goes first, then COST; then the bar narrows", () => {
    const wide = tableColumns(120, ids, stages);
    assert.deepEqual(keys(wide), ["status", "task", "stage", "progress", "cost", "age"]);
    assert.equal(wide.bar, 10);
    assert.ok(total(wide) <= 120);

    const at80 = tableColumns(80, ids, stages);
    assert.ok(total(at80) <= 80, `fits 80: ${total(at80)}`);

    const at70 = tableColumns(70, ids, stages);
    assert.deepEqual(keys(at70), ["status", "task", "stage", "progress", "cost"], "AGE is the first to go");
    assert.ok(total(at70) <= 70);

    const at60 = tableColumns(60, ids, stages);
    assert.deepEqual(keys(at60), ["status", "task", "stage", "progress"], "then COST");
    assert.ok(total(at60) <= 60);

    const at48 = tableColumns(48, ids, stages);
    assert.equal(at48.bar, 5, "then the bar narrows");
    assert.ok(total(at48) <= 48, `fits 48: ${total(at48)}`);
  });

  test("table columns: the task and stage columns follow the longest value", () => {
    const short = tableColumns(120, ["a", "b"], ["x"]);
    const long = tableColumns(120, ["a-much-longer-task-id"], ["implementation"]);
    const w = (c, k) => c.cols.find((x) => x.key === k).width;
    assert.ok(w(long, "task") > w(short, "task"));
    assert.ok(w(long, "stage") > w(short, "stage"));
  });

  test("progress: stages done before the current one, the current one as ▒; finished tasks are full", () => {
    const pr = progress(task({ stage: 2, visits: { impl: 1 } }), pipeline);
    assert.deepEqual(pr, { done: 2, total: 4, current: 2 });
    assert.equal(progressBar(pr, 4), "██▒░");
    assert.equal(progressBar(pr, 8), "████▒▒░░");
    assert.equal(progressBar({ done: 8, total: 10, current: 8 }, 10), "████████▒░");
    assert.deepEqual(progress(task({ status: "merged", stage: 3 }), pipeline), { done: 4, total: 4, current: null });
    assert.deepEqual(progress(task({ status: "queued" }), pipeline), { done: 0, total: 4, current: null });
    assert.deepEqual(progress(task({}), null), { done: 0, total: 0, current: null }, "no pipeline: nothing to count");
    assert.equal(currentStage(task({ stage: 1, visits: { impl: 1 } }), pipeline), "checks");
    assert.equal(currentStage(task({ status: "done" }), pipeline), "—");
  });

  test("stages: one row each, with outcome, round and time; checks and parallel stages under theirs", () => {
    const t = task({
      status: "awaiting", stage: 3, visits: { impl: 2, checks: 1, both: 1, approve: 1 },
      results: {
        impl: { outcome: "done", at: now - 1000, ms: 125_000, round: 2, summary: "did it" },
        checks: { outcome: "fail", at: now - 900, ms: 0, round: 1, checks: [{ cmd: "npm test", ok: false, ms: 3200, tail: "1 failing" }] },
        a: { outcome: "done", at: now - 800, ms: 1000, round: 1, summary: "a" },
      },
      history: [{ t: now - 5000, stage: "checks", text: "started (round 1)" }],
    });
    const rows = stageRows(t, pipeline, now);
    assert.deepEqual(rows.map((r) => [r.id ?? null, r.depth, r.mark, r.outcome]), [
      ["impl", 0, "✓", "done"],
      ["checks", 0, "✗", "fail"],
      [null, 1, "✗", ""],
      ["both", 0, "○", ""],
      ["a", 1, "✓", "done"],
      ["b", 1, "○", ""],
      ["approve", 0, "◆", "needs you"],
    ]);
    assert.equal(rows[0].round, "round 2");
    assert.equal(rows[0].time, "2m05s", "the result's own time");
    assert.equal(rows[1].time, "4s", "no time in the result: from the history (started → result)");
    assert.equal(rows[2].label, "npm test");
    assert.equal(rows[2].time, "3s");
    assert.equal(stageMark(t, 3, "approve"), "◆");
    assert.equal(stageTime(task({ history: [{ t: now - 90_000, stage: "impl", text: "started (round 1)" }] }), "impl", true, now), "1m30s", "the stage at work: how long it has run");
  });

  test("what the task waits on you for: the human stage's ask, the agent's questions, why it stopped", () => {
    const aw = askBlock(task({ status: "awaiting", stage: 3 }), pipeline);
    assert.match(aw.title, /Waiting for you at "approve"/);
    assert.deepEqual(aw.body, ["Merge it?", "YES = a"]);
    assert.match(aw.hint, /a approve/);
    const as = askBlock(task({ status: "asking", stage: 0, message: "1. which?" }), pipeline);
    assert.match(as.title, /Questions for you at "impl"/);
    assert.deepEqual(as.body, ["1. which?"]);
    assert.match(as.hint, /A answer/);
    const st = askBlock(task({ status: "needs-you", stage: 1, message: "limit reached" }), pipeline);
    assert.match(st.title, /Stopped at "checks"/);
    assert.match(st.hint, /R retry/);
    assert.equal(askBlock(task({}), pipeline), null);
  });

  test("outputs: the stages with a summary, oldest first; the newest is the last result", () => {
    const t = task({ results: {
      b: { outcome: "done", at: 3, ms: 0, round: 1, summary: "B" },
      a: { outcome: "done", at: 1, ms: 0, round: 1, summary: "A" },
      c: { outcome: "pass", at: 5, ms: 0, round: 1 },
    } });
    assert.deepEqual(outputs(t).map((o) => o.id), ["a", "b"]);
    assert.equal(lastOutput(t).id, "b");
    assert.equal(lastOutput(task({})), null);
  });

  test("summary fields: inputs by their label, then account, pipeline, branch, base, cost", () => {
    const f = summaryFields(task({ branch: "feat/x", head: "3f2a1c0ffff", base: "main", baseCommit: "7c590f2eeee", cost: 5.26, sessions: { a: "s1", b: "s2", c: "s1" } }), pipeline, "personal", "/p.yaml", (n) => `$${n.toFixed(2)}`);
    assert.deepEqual(f.map(([k]) => k), ["Demand", "Account", "Pipeline", "Branch", "Base", "Cost", "Project"]);
    assert.deepEqual(Object.fromEntries(f).Branch, "feat/x @ 3f2a1c0");
    assert.deepEqual(Object.fromEntries(f).Cost, "$5.26 · 2 sessions");
  });
});

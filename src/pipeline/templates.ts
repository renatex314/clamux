// Built-in pipelines. They can be used by name as they are, or copied into a project with
// `clamux pipeline init <template>` and changed there. Every agent stage ends its reply with a JSON block
// (the runner adds that instruction to the prompt); its "status" (or the key named by `outcome`) decides
// where the task goes next.

const CODE_CHANGE = `# Implements a change, runs your checks, has a second agent review it, and waits for your approval.
# Approving merges the task's branch into the base branch; nothing is pushed.
name: code-change
description: implements, tests, reviews and waits for your approval
inputs:
  goal: { type: text, label: goal, required: true }
  acceptance: { type: list, label: acceptance, hint: "what the reviewer checks, one testable criterion each" }
  allowedPaths: { type: list, label: may change, hint: "globs, e.g. src/**; anything else gets a scope flag" }
  context: { type: list, label: context, hint: "files worth reading first" }
  dont: { type: list, label: "don't" }
workspace: worktree
permissions:
  mode: acceptEdits
  allow: ["Bash(npm test *)", "Bash(npm run *)", "Bash(npx tsc *)", "Bash(git diff *)", "Bash(git status *)", "Bash(git log *)", "Bash(ls *)"]
  deny: ["Bash(git push *)", "Bash(git commit *)", "Bash(git reset *)", "Bash(git checkout *)", "Bash(npm publish *)", "Bash(curl *)", "Bash(wget *)"]
stages:
  - id: implement
    type: agent
    model: sonnet
    prompt: |
      You are implementing task "{{task}}" in this repository (branch {{branch}}, from {{base}}).

      Goal: {{goal}}
      {{#acceptance}}
      Acceptance criteria (a reviewer checks each one):
      {{acceptance}}
      {{/acceptance}}
      {{#allowedPaths}}
      Change only these paths: {{allowedPaths}}
      {{/allowedPaths}}
      {{#context}}
      Read these first: {{context}}
      {{/context}}
      {{#dont}}
      Do not: {{dont}}
      {{/dont}}
      {{#feedback}}
      This is round {{round}}. Fix what this feedback points out:
      {{feedback}}
      {{/feedback}}

      Don't commit: the pipeline commits your work. Run the project's tests when you can.
      Reply JSON: {"status": "done" | "blocked", "summary": "what you changed and why",
      "evidence": [{"criterion": 1, "proof": "test name or file:line"}]}
  - id: checks
    type: run
    run: [npm run typecheck --if-present, npm test --if-present]
    goto: [{ on: fail, to: implement, max: 2 }]
  - id: review
    type: agent
    model: opus
    readOnly: true
    outcome: verdict
    prompt: |
      Review task "{{task}}": the changes on branch {{branch}} against {{base}}
      (see them with: git diff {{base}}...HEAD).

      Goal: {{goal}}
      {{#acceptance}}
      Check each acceptance criterion:
      {{acceptance}}
      {{/acceptance}}
      Files changed:
      {{changes}}

      The implementer says: {{previous.implement}}

      Approve only if every criterion is met and nothing is broken.
      Reply JSON: {"verdict": "APPROVE" | "CHANGES", "summary": "your review in a few lines",
      "criteria": [{"criterion": 1, "met": true, "note": "..."}]}
    goto: [{ on: CHANGES, to: implement, max: 2 }]
  - id: approve
    type: human
    ask: approve to merge into the base branch, reject to send it back with a note
    goto: [{ on: reject, to: implement, max: 2 }]
`;

const SINGLE_AGENT = `# One agent does the task in a worktree, then waits for you. The smallest useful pipeline.
name: single-agent
description: one agent does the task, you approve the result
inputs:
  goal: { type: text, label: goal, required: true }
workspace: worktree
permissions:
  mode: acceptEdits
  deny: ["Bash(git push *)", "Bash(git commit *)", "Bash(npm publish *)"]
stages:
  - id: work
    type: agent
    prompt: |
      Task "{{task}}" (branch {{branch}}): {{goal}}
      {{#feedback}}
      Round {{round}}. Feedback on your last attempt:
      {{feedback}}
      {{/feedback}}
      Don't commit: the pipeline commits your work.
      Reply JSON: {"status": "done" | "blocked", "summary": "what you did"}
  - id: approve
    type: human
    goto: [{ on: reject, to: work, max: 3 }]
`;

const RESEARCH = `# Researches a question, has a second agent verify the claims, and waits for you to read the result.
# Works in the project folder and changes nothing.
name: research
description: research a question, verify the claims, read the answer
inputs:
  question: { type: text, label: question, required: true }
  sources: { type: list, label: start from }
workspace: dir
stages:
  - id: research
    type: agent
    readOnly: true
    permissions: { allow: [WebSearch, WebFetch] }
    prompt: |
      Research this question and answer it with sources: {{question}}
      {{#sources}}
      Start from: {{sources}}
      {{/sources}}
      {{#feedback}}
      Address this first: {{feedback}}
      {{/feedback}}
      Reply JSON: {"status": "done", "summary": "the answer, with a source for each claim"}
  - id: verify
    type: agent
    readOnly: true
    outcome: verdict
    permissions: { allow: [WebSearch, WebFetch] }
    prompt: |
      Check this answer to "{{question}}". Open the sources; flag anything they don't support.
      Answer: {{previous.research}}
      Reply JSON: {"verdict": "APPROVE" | "CHANGES", "summary": "what holds and what doesn't"}
    goto: [{ on: CHANGES, to: research, max: 2 }]
  - id: read
    type: human
    ask: approve when you have what you needed, reject to ask a follow-up
    goto: [{ on: reject, to: research, max: 3 }]
`;

const PARALLEL = `# Two agents work at the same time in the same worktree (e.g. frontend and backend), then a review.
name: parallel
description: two agents in parallel (frontend and backend), one review
inputs:
  goal: { type: text, label: goal, required: true }
  frontend: { type: text, label: frontend part }
  backend: { type: text, label: backend part }
workspace: worktree
permissions:
  mode: acceptEdits
  deny: ["Bash(git push *)", "Bash(git commit *)", "Bash(npm publish *)"]
stages:
  - id: build
    type: parallel
    stages:
      - id: frontend
        type: agent
        prompt: |
          Task "{{task}}": {{goal}}
          You do the frontend part only: {{frontend}}
          Another agent does the backend in the same folder at the same time; don't touch its files.
          {{#feedback}}
          Feedback: {{feedback}}
          {{/feedback}}
          Reply JSON: {"status": "done" | "blocked", "summary": "what you changed"}
      - id: backend
        type: agent
        prompt: |
          Task "{{task}}": {{goal}}
          You do the backend part only: {{backend}}
          Another agent does the frontend in the same folder at the same time; don't touch its files.
          {{#feedback}}
          Feedback: {{feedback}}
          {{/feedback}}
          Reply JSON: {"status": "done" | "blocked", "summary": "what you changed"}
  - id: review
    type: agent
    readOnly: true
    outcome: verdict
    prompt: |
      Review task "{{task}}" (git diff {{base}}...HEAD): {{goal}}
      Files changed:
      {{changes}}
      Frontend says: {{previous.frontend}}
      Backend says: {{previous.backend}}
      Reply JSON: {"verdict": "APPROVE" | "CHANGES", "summary": "your review"}
    goto: [{ on: CHANGES, to: build, max: 2 }]
  - id: approve
    type: human
    goto: [{ on: reject, to: build, max: 2 }]
`;

export const TEMPLATES: Record<string, string> = {
  "code-change": CODE_CHANGE,
  "single-agent": SINGLE_AGENT,
  research: RESEARCH,
  parallel: PARALLEL,
};

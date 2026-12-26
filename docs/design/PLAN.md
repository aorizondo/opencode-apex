> Internal design notes, not user documentation. Built: the plan module ships; the status line below is out of date.

# Design: task plan and task list for the swarm and the advisor

Status: **design, no code** (2026-12-08). None of this is implemented. Related to
`docs/design/LEARN.md` (extended advisor) and `docs/design/TOUR.md`.

> Note (2.0): phases 2 and 3 of this plan are implemented in 2.0 (the status line above predates that).

## Goal

A multi-step task gets a task list, optionally attached to a plan, that:

- is not forgotten halfway through a long session or after compaction;
- lets the person see where the task stands;
- serves as shared state for `build`, its subagents and the advisor;
- **does not spend model turns keeping it up to date**.

## Background

### OpenCode

- July 2026: v2 removes `todowrite`/`todoread` (PR #35989).
- Reason, from rekram1-node in issue #42421: *"it slows agent down and we haven't
  noticed significant performance improvements from its existence"*.
- The issue fills with complaints: no visible progress in long sessions, and after
  compaction the model forgets the list.
- October: it returns in v2.2 behind `experimental.todo: true`, off by default (PRs
  #56947 and #56948; desktop and web app from v2.2.0). It returns without its instructions
  in the prompt, so models barely use it (#59259, open).
- 13 November: thdxr opens a PR to remove it again, tool and flag (#63800), and closes it
  without merging.
- The `@opencode/schema` types that apex uses still carry the `todo` flag ("Off by
  default in every build").

Conclusion: it is a loose piece; apex must not depend on it.

### Manus

- Used a `todo.md` that the agent rewrote at each step to repeat the goal at the end of
  the context, where the model pays most attention ("Context Engineering for AI Agents:
  Lessons from Building Manus", July 2025).
- Later it measured that about a third of the actions went into updating that list, and
  moved to a planner agent that hands tasks to executor subagents (webinar with
  LangChain, October 2025).
- Lesson: the list is not superfluous; what is superfluous is having the executor keep it.

## Stance

- What the OpenCode people measured is credible: if the executing agent keeps the list, it
  spends turns, and each turn re-reads the whole context. In short tasks with a strong
  model, not improving success is credible.
- But the list serves three things that measure does not capture: not forgetting steps in
  long tasks and after compaction, the person seeing progress, and coordinating several
  agents.
- The swarm already has the shape Manus found: `plan`/`build` plan and the subagents
  execute. The list sits on top of that and **apex maintains it in code**.
- It is not accepted without measurement: see "Measurement".

## Design

### Where the list comes from

- The `plan` agent already writes steps in order, with the specialist for each and which
  ones can run in parallel (`PLAN_PROMPT` in `swarm-prompts.ts`).
- When the person approves a plan of `plan.minSteps` steps or more, the primary agent that
  will execute it registers it **once** with `apex_plan_set`.
- A plan written down is not required: `build` can register a short list when it starts a
  multi-step task. "Optionally attached to a plan": if the plan is in a file (only when the
  person asks for it), the list stores its path.

Contents:

| Field | What it is |
|---|---|
| `goal` | The goal in one sentence, imperative, with what must not change. It goes ahead of the list: repeating the goal strongly reduces drift more than the list alone. |
| `steps[]` | `id`, short title, specialist, files (optional), parallel group (optional), state, child session, note (type of `NEEDS` or first line of the failure), dates |
| `source` | Path of the plan if it is a file, or the message where it was approved |
| `version` | Goes up with each change to the plan |

### Who maintains it: apex, by code

`build` marks the step when it delegates: the first line of the brief to the subagent is
`[step N]`. apex reads it in `tool.hook("execute.before")` on the `subagent` tool and links
the child session to the step.

Checked in the phase 0 bench (2026-12-08): `execute.before` on `subagent` sees the whole
brief (`{ agent, description, prompt }` with the `[step N]`); the output of
`execute.after` arrives empty, **without the child's ID**, so the step → child session
link is made by searching for the newly created child by `parentID`
(`session.list({ parentID })`). On that bench the bus did not emit `session.created`, so
that event is not relied on.

| This happens | The step becomes | How apex knows |
|---|---|---|
| `build` delegates it | In progress | `[step N]` in the `subagent` brief |
| The subagent finishes without `NEEDS` | Delivered | `session.execution.succeeded` of the child session |
| The subagent finishes with `NEEDS` | Blocked (with the type) | `NEEDS` block at the end of its report |
| The subagent fails | Failed | `session.execution.failed` of the child session |
| `build` answers the `NEEDS` and continues the child | In progress | `subagent` with the `sessionID` of that child |

- The model only touches the list with `apex_plan_update` when the plan changes (adding,
  removing, reordering, marking a step as skipped) or in exceptional cases: a step that
  `build` did directly, or a delivered step that did not pass its verification.
- "Delivered" is not "verified": `build` already verifies through its prompt; it only
  warns if the verification fails.

### Repeating the goal without breaking the cache

- apex adds the list, in 5 to 10 lines (**ceiling: 10 lines**; with more steps, finished
  ones are summarized in one line), at the end of what goes to the model, through
  `ctx.session.hook("context")`, the same point `redact.ts` uses. The block is added
  **after** redact and also passes through it (step titles and notes may carry secrets).
  **It is not saved in the conversation**: what came before does not change, and only those
  lines are paid for.
- Only in primary sessions with an active list; subagents already carry their brief.
- Format:

```
[apex · plan v2] Goal: migrate the database without changing the public API.
✓ 1 Read the current configuration (explore)
▶ 2 Migrate the schema (fixer) · ses_…
⏸ 3 Deploy (build) · NEEDS user
· 4 Verify in production (explore)
```

- Modes (`plan.recite`): `always` (every call), `after-compaction` (only after compacting,
  until the list is closed) or `off`.
- Check in phase 0 that the ephemeral block does not break the cache: where OpenCode puts
  its cache points and how many cache reads there are with and without the block.

### Tree and dependencies (the maintainer's decision, 2026-12-09)

Steps form a tree with dependencies:

- `parent`: substeps. A parent is marked delivered only when all its children finish, and
  goes back to pending if another child is opened. The child does not wait for its parent.
- `dependsOn`: one or more steps that must be finished first. Finished = `delivered` or `skipped`.
- Validation on save: existing IDs, no self-references and no cycles (dependencies + parent→child).
  Invalid input: nothing is saved and the tool explains why.
- "Waiting" is computed, not stored: unfinished dependencies or children. "Ready" = pending
  steps without waiting.
- References: in `apex_plan_set`, by position 1..n; in `apex_plan_update.add`, existing IDs or
  the new ones (which receive `lastID+1…`, returned in `added`). In `set`, `parent: 0` removes
  the parent.
- Brake when delegating `[step N]` with an open wait: `plan.dependencies` = `warn` (default: a
  warning to the agent and it delegates), `block` (the call fails with `step N waits on: …`) or
  `off`.
- Views: indentation per level, "waits on: 3, 5" and a "Ready: …" line; a plan without `parent`
  or `dependsOn` looks exactly as before.
- Removing a step leaves its children at the root and removes it from the dependencies of the others.

### Times, dependents and detail (second phase, 2026-12-09)

Data for live tracking; old plans keep working without these fields.

- Step times: `startedAt` the first time it moves to in progress (never overwritten); `finishedAt` when
  it closes (`delivered`, `skipped` or `failed`). Reopening clears `finishedAt` and keeps `startedAt`.
  Delivering without passing through in progress leaves `startedAt` empty. The parent is sealed like any
  step (`settleParents`). It is sealed in `patchStep`/`applyUpdate` (`timed`), and `commitPlan` seals what
  changed without going through them (`stampTransitions`: e.g. the `skipped` from an approval form).
- Plan times: `createdAt`, `closedAt`, and in the view `elapsedMs` = (close or now) − creation.
- `plan.view` (RPC `apex-ui`) adds per step `parent`, `dependsOn` (all), `dependents` (those that depend on
  it or are its children), `startedAt`, `finishedAt` and `durationMs` (= (end or now) − start, only if
  there is `startedAt`). For the plan: `createdAt`, `closedAt?`, `elapsedMs`, `now` (server time, to correct
  the offset when counting live) and `detail?` ({`path`, `updatedAt`}).
- Detail: `apex_plan_set` and `apex_plan_update` accept `detail` (Markdown with design, reasons and notes per
  step). It is written to `.opencode/apex/plans/plan-<short root>-detail.md`, with atomic writing, and its
  path is stored in `detailPath`. On update, `detail` replaces the content, but never touches the user's
  `source`. Without `detail`, if `source` is a readable file, that is the detail (`detailPath` = its path).
- New RPC `plan.detail` `{ sessionID }` → `{ path, markdown, updatedAt }`, or `{ error }` if there is no plan,
  no detail, the file is missing or it exceeds 200 KB (the same cap when writing).

### Where it lives

In the apex registry of the machine, tied to the root session ID, like the rest of
`LEARN.md`. It survives compaction, restarts and moving the session to another project.

### Viewing it

- `/apex-plan`: shows the list in the session, by steer with `resume: false` (the convention
  for apex command replies).
- Approve the plan with an OpenCode form, and live status with the TUI and desktop app parts:
  see `docs/design/UI.md`.
- The tour shows it in the swarm step when one is active.

### On close

When the root session's turn ends with pending, in-progress or blocked steps and no child
working, apex adds **one** note: "unfinished steps: 3 (blocked: user), 4". The model decides
whether to continue or explain why it stops. Done in code, with no extra call.

### For the advisor

- **Permissions**: it knows which step the task is on and whether the action fits the approved
  plan. It is a hint, not an automatic permission: destructive actions still ask.
- **Hints**: "you skipped step 2", "step 4 was already done by session X".
- **Related sessions**: the goal and the step titles enter the fingerprint of the card.
- **Learning**: differences between plan and reality (failed, repeated or unplanned steps that
  appeared) are good candidates for a lesson.

### Changes to the swarm prompts

- `build`: with a plan of `plan.minSteps` steps or more, `apex_plan_set` once; `[step N]` in the
  first line of each brief; `apex_plan_update` only when the plan changes; do not declare the task
  finished with pending steps without saying so.
- `plan`: number the steps in a stable way, with the specialist and the parallel group, so that
  `apex_plan_set` takes them as they are.

## 2.4.12: checks, progress, todowrite alias, bar

All opt-in (`plan.checks`, `plan.progress`, `plan.todoAlias`, `plan.bar`); with them off nothing changes, tool definitions and prompts included.

### Checks (`plan.checks`, global config only)

Who is told: a failure wakes the model only when it had marked the step delivered, and at most 3 times in a row for the
same check (`fails` on the step; a pass or another command clears it). Any other failure, and a check that did not run,
rides the next turn as a silent note.
- A step carries `files` (globs or paths) and `check` (shell command). `check` is written by the agent through `apex_plan_set`/`update`; the tool records the author (`sessionID` and agent) from its own context, never from the input. A check never comes from a project file.
- Dirty: an edit tool (`write`, `edit`, `patch`, `apply_patch`) whose path matches a step's `files` marks that step. At the end of the turn (`session.execution.succeeded`, after OpenCode wrote idle) apex runs the checks of dirty steps and of steps marked delivered without a result.
- Authorisation: `core/plan-checks.ts` finds the `shell` tool in `ctx.tool.list()` and calls `execute` with the author's `sessionID` and agent. The shell tool evaluates `agent.permissions` + `session.permissions` and runs the `permission.evaluate` hooks (guard.ts, advisor, grants) exactly as for the agent's own command. `deny` → not run, the step says "Permission denied: shell". `ask` → a pending request with `source.id` equal to the call is seen by a watcher, the call is aborted and the step says the rules ask for approval; a check never waits for an answer. The call has `automation` set, so a timeout stops the command (it does not move to the background) and the shell is killed with its children.
- Limits: one check at a time per root; a session that starts running again aborts the check in flight (the step stays due); no rerun of a failed check until a file of the step is edited again; timeout `plan.checkTimeoutSec`.
- Result: pass → `verified`; fail/timeout → a delivered step reopens as in progress, the last lines of output (redacted) go in the recitation and the agent is woken once with them; not-run is queued as a note for the next turn.

### Progress (`plan.progress`)
An edit on the `files` of a pending leaf step moves it to in progress. A child linked with `[step N]` works as before: its states come from the child session's events (`session.execution.started/succeeded`). With OpenCode's `experimental.subagent_join` the child's report waits for its background jobs, but `session.execution.succeeded` is still published at the end of the child's own turn, and the existing code marks the step delivered on that event: so it does **not** wait for the held report (read from OpenCode's source, not exercised live). Left unchanged on purpose; the report itself arrives as `session.inbox.enqueued` with `metadata.source === "subagent"`, which stuck-rules and maintenance already use.

### `todowrite` alias (2.4.12)
Input `{ todos: [{ content, status }] }` with `pending | in_progress | completed | cancelled`; output `{ todos }`, as OpenCode's tool. OpenCode's TUI sidebar shows the `input.todos` of the latest completed call named `todowrite`, so the sidebar shows what the model sent, and the plan keeps the truth. Registered outside Code Mode (the sidebar only reads direct calls). Mapping a flat list onto the tree (`core/plan-todo.ts`):
1. Items match steps by title (case, spacing and final punctuation ignored); each step is used once, in order.
2. A matched step takes the item's status (pending↔pending, in_progress↔in-progress, completed↔delivered, cancelled↔skipped), except that a flat pending/in_progress never overrides `blocked`, `failed` or an in-progress step with a child session. Completed and cancelled always apply.
3. An unmatched item becomes a new root step after the previous item's step.
4. A step missing from the list is dropped only if plain: pending, no parent, children or dependencies either way, no `files`, `check`, child, attempt, verified note or check result. Anything else is kept (a leaf may only leave through `cancelled`).
5. Nothing else changes. No plan, or a finished plan: a new plan, goal = the in-progress item or the first. Open work reopens a closed plan. Read back: `blocked` and `failed` read as pending.

### Plan bar (`plan.bar`)
TUI `sidebar.content` slot (`client/tui-plan.tsx`, rows from `gui/plan-bar-model.ts`). The server says in `plan.view` whether it is on; the bar refreshes on `plan.updated`; a 1 s clock runs only while a step is in progress. Off by default: it adds a block to existing users' sidebar. Desktop: not built; the GUI contract has `window.right` and `session.panel.end` slots, neither checked against a real window.

## Measurement

Before fixing the default value, with the swarm on:

- Fixed set of tasks of 5 steps or more, some long, with forced compaction.
- Two arms: `plan.enabled` set to `true` and `false`, same models.
- Metrics:
  - requested steps that were left undone (with a rubric per task);
  - model tokens and turns;
  - times the person had to remind it of something;
  - behaviour after compaction;
  - cost of the `plan.recite` block.

This is what OpenCode did not publish when it removed the list.

## Planned configuration

```jsonc
{
  "plan": {
    "enabled": true,
    "minSteps": 3,
    "recite": "always",          // "always" | "after-compaction" | "off"
    "closeCheck": true
  }
}
```

## Phases

0. **Checks**: consolidated with those of the other documents in
   `docs/design/ROADMAP.md` (common phase 0).
1. **Base**: store in the registry, `apex_plan_set`/`update`/`get`, `[step N]` marks, automatic
   states, `/apex-plan`, close note, changes to the `build` and `plan` prompts. Tests with
   injected dependencies.
2. **Recital and measurement**: `plan.recite` with cache measurement; the two measurement rounds;
   default value according to the data.
3. **Advisor**: permissions, hints, related sessions and learning with the list (together with
   phases 2 and 3 of `LEARN.md`).

## Open questions

- Does it enter 2.0.0 together with `LEARN.md` and the tour (provisional, review 2026-12-08:
  it is the recorded scope decision; the phase split is in `docs/design/ROADMAP.md`).
- Without the swarm: whether the list is offered to the normal `build` (the updates would be
  model turns, exactly the cost Manus measured) or only exists with the swarm.
- Coexistence with OpenCode's `experimental.todo`: ignore it, discourage it, or mirror the list
  in `todowrite` so the interface draws it. (Phase 0: with the flag active, the `todowrite` tool
  exists, entry `todos`, and the model uses it if asked; apex detects it through the tool hook.)
- Whether "verified" deserves its own state that `build` sets.

## Sources

- OpenCode: PR #35989, issue #42421, PR #56947, PR #56948, issue #59259, PR #63800
  (github.com/anomalyco/opencode).
- Manus: https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus
  and webinar notes at https://rlancemartin.github.io/2025/10/15/manus/

## History

- **2026-12-08**: first version. The maintainer doubts that removing the task list adds nothing; a list
  attached to the plan is designed, maintained by apex in code, shared by swarm and advisor, with
  measurement before fixing the default value.
- **2026-12-11 (apex 2.1, change 5)**: the plan follows reality without the orchestrator's memory. Drift notes
  ride the next turn (`sendNote` next-turn, never an idle wake): **A** a subagent call with no `[step N]` that
  matches no single pending step by specialist and title word (a unique match is linked and said so); **B** subagent
  calls since the last plan update, repeated with backoff (2, 4, 8…); **C** an open plan with no delegation at all,
  every `plan.reminderEvery` root turns (default 6). A stale in-progress step (30 min) rides the person's next message.
  Each step has an owner (`person` while a question names it, `build`, or `subagent` with its real state: generating,
  idle, NEEDS, done) and the view has a header («waiting: you (2) · fixer (step 13)»). Background processes started by a
  task's `shell` calls are recorded per task (`core/plan-processes.ts`); the panel stops them through `plan.stopProcess`
  and the guard allows `kill <pid>` only for PIDs of the same task. `plan.recite` defaults to `after-compaction`.
  `add` keeps the order of items sharing `after`. Build-owned steps closed without `verifiedNote` show as unverified.
- **2026-12-08 (revision)**: ceiling of 10 lines for the recited block and order fixed with redact
  (the block is also redacted); common phase 0 in `docs/design/ROADMAP.md`; 2.0.0 scope marked
  provisional according to the recorded decision.

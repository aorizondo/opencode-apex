> Internal history of the 2.0 plan, not user documentation. Built; kept only as a record.

# Roadmap 2.0.0: common phase 0 and phase order

Status: **design, no code** (2026-12-08). It consolidates the phase 0 items that were repeated
in `LEARN.md`, `PLAN.md`, `TOUR.md` and `UI.md`, and sets the order between phases. The four
documents point here.

## Delivered in 1.6.0 (2026-12-10)

It ships now as 1.x, with what is implemented in this version:

- `LEARN.md` phases 1–3 (base, hints, query, related sessions, clashes, fork, learning and librarian).
- `PLAN.md` phase 1 (list, `[step N]`, `/apex-plan`).
- `UI.md` phases 1–2 partial: `/apex-plan-approve`, RPC `apex-ui` and the form of `/learn-pending`.
- `TOUR.md`: tour, demonstrations, notice and counters for redact, cred, idle-compact, guard and events.
- Defaults: `modules.swarm: true` and `advisor.decisive: true` (delivered in 1.6.0, not in 2.0.0).

## 2.0.0 (full delivery)

What is missing for 2.0.0 to be a complete, clean delivery. None of it is in 1.6.0:

> Note (2.0): the items below are implemented in 2.0: `PLAN.md` phases 2 and 3, `TOUR.md` advisor and swarm counters, and `UI.md` phase 2 forms. `LEARN.md` phase 4 (listed as deferrable below) is also implemented in 2.0. This list is kept as the history of what was planned.

- `PLAN.md` phase 2 (`plan.recite` and measurement) and phase 3 (the advisor uses the plan).
- `TOUR.md`: advisor and swarm counters, and the form of step 8.
- `UI.md` phase 2: circuit-breaker and clash forms, and one-line notes per step.
- Pending phase 0 verdicts: ⏳ 12, 13, 16, 21 and 22.

## Scope of 2.0.0 (provisional, review 2026-12-10)

Split of what remains, pending the maintainer's confirmation:

| Pending for 2.0.0 (full delivery) | Can wait for a 2.x |
|---|---|
| `PLAN.md` phases 2 (recital and measurement) and 3 (the advisor uses the plan) | `LEARN.md` phase 4 (nightly pass, `/learn promote`) |
| `TOUR.md`: advisor and swarm counters, form of step 8 | `UI.md` phases 3–4 (TUI part and desktop app part) |
| `UI.md` phase 2: circuit-breaker and clash forms, one-line notes per step | — |
| Phase 0 verdicts ⏳ 12, 13, 16, 21, 22 | — |

The right-hand column does not break or change defaults: it can be published later without a
major version bump.

## Dependencies between phases

```
LEARN 1 (registry, collector, model-tiers, defaults) ──► everything else
   ├─► LEARN 2 (hints, related, clashes, fork)
   │      └─► LEARN 3 (learning, librarian) ◄── UI 2 (/learn pending form)
   ├─► PLAN 1 (list, [step N], /apex-plan) ──► PLAN 2 (recital + A/B measurement)
   ├─► UI 1 (RPC + events) ──► UI 2 (forms) ──► UI 3 (TUI) ──► UI 4 (GUI)
   └─► TOUR 1 (apex_stats counters) ──► TOUR 2 (tour; uses decisive=true, the UI 2 form
          in step 8 and /apex-plan if it exists) ──► TOUR 3 (README)
```

- Step 3 of the tour needs `advisor.decisive: true` (LEARN 1).
- The plan approval form (UI 2) needs PLAN 1; the `/learn pending` one, LEARN 3; the step 8
  tour one, TOUR 2. UI 2 can be delivered in parts.
- The tour's figures on the extended advisor only appear when LEARN 2–3 are in; the tour is
  honest and omits the row if there is no data.

## Phase 0: checks and measurement, without touching production

Each item ends with a verdict written here (✅ checked / ◐ partial / ⏳ pending) and, if it is
durable, a note in Hindsight.

**Test bench (2026-12-08)**: isolated OpenCode 2.4.5 (`opencode serve`, own HOME and
`OPENCODE_CONFIG` in `/tmp/apex-f0`), local probe plugin that records hooks, transforms, bus
events, storage and `session.list`; two projects (projA/projB) and sessions with the free model
`opencode/big-pickle`. Nothing touched production.

### Permissions and agents

1. ✅ **User rules for the advisor agent.** The V2 form is `agents.<id>.permissions` (**array** of
   rules `{action, resource, effect}`), not the `agent.<id>.permission` map of the `LEARN.md`
   example (which is V1 syntax and did not create the agent). Composition observed on an agent
   created by transform (upsert) and configured by the user: **transform rules first, the user's
   rules from the config added after** (and at the end the extras that come by default, such as
   `deny browser`); with "last match wins", the user can open the library… and also break the
   advisor (`apex_advisor_decide: deny`): document it. `ensureAdvisorAgent` does NOT need to read
   the user's rules: OpenCode already composes them behind. Note: `ctx.agent.transform`
   **does not see** the agents defined in the user's config (`editor.get` returns undefined even
   after reload); it only sees the built-in ones and those created by transforms.
2. ✅ **Clash brake: the two mechanisms characterized.**
   - (a) Verified correlation: `tool.hook("execute.before")` runs **before**
     `permission.hook("evaluate")` for the same call, and the permission's `source.id` **is** the
     `Tool.CallID` of `execute.before`. The brake can be done in `evaluate` (effect → `ask`) with
     the arguments cached by call id, registering the hook after those of swarm/guard.
   - (b) `ctx.permission.assert` tested: with the default ruleset (`allow *`) the action
     `apex_conflict` **passes by itself, without asking** — a rule `{action: "apex_conflict", effect: "ask"}`
     must be injected first (via `agent.transform` or in the session rules). With the rule: it stays
     pending with `metadata.reason` visible, and the answer decides: `once` → the assert returns
     fine; `reject` with a message → fails with `Tool.Error` and the message ("don't touch pgsql"),
     catchable; `reject` without a message → **interrupts the fiber** ("ends the current step"): if
     apex calls it from its own watcher, it must run in a separate fiber or the watcher dies (it
     happened to the probe). Answer via API: `{"decision": "once"|"always"|"reject", "message"?}`.
3. ✅ **`external_directory`**: a write outside the project emits TWO evaluations for the same call
   (same `source.id`): `external_directory` with resource `<dir>/*` and `edit` with the file. The
   librarian's base must allow `external_directory` for the library paths, in addition to the tool.

### Sessions and events

4. ✅ **`session.moved` reaches ALL instances** (the bus is global; the event carries the new
   location and the new `projectID`, without its own `location` in the event). Subagents **move with
   the root** (child with `parentID` intact and new directory after moving only the root). It
   reinforces the single owner per process.
5. ✅ **`ctx.storage` is global to the server, not per directory**: the projB instance reads the keys
   written by the projA one and `scan` lists them all. Valid for the root → advisor relation within
   one server; registration in `stateDirectory` is still needed to share between servers.
6. ✅ **`session.list` from the plugin sees sessions from all projects**, with their directory (shape:
   `{ data, cursor }`).
7. ◐ **The bus delivers all events to all instances** (checked with `execution.succeeded/started`,
   `inbox.*`, `form.*`, `compaction.*` from sessions in another directory). Real error types of
   `execution.failed`: pending. NOTE: in the bench **no `session.created` was observed on the bus**
   (neither when creating via API nor when the subagent creates its child); the root → child link is
   made with `parentID` (`session.get`/`list`), not by waiting for that event. NOTE 2: requesting a
   **non-existent model** (`opencode/no-existe-123`) does not fail: OpenCode silently uses another
   model (it answered `big-pickle`). For "model outside the catalog", maintenance cannot wait for an
   error: it has to compare the requested model with the one used (`message.model`) or watch the
   catalog (`model.updated`).
8. ✅ **Concurrent writes: read-modify-write is NOT enough.** Measured with 4 processes × 200 writes
   to the same tree: without locking, **560 of 800** updates were lost (240 remained). With a lock per
   record (atomic `mkdir`, 10 s expiry for dead processes, 5 s wait and a warning if it cannot get it)
   **800 of 800** remain. Implemented in `core/registry.ts` and covered in `test/plan.test.ts`.
   Consequence for the design: swarm's `commitState` (`apex-swarm.json`) has the same risk with several
   servers; when `core/model-tiers.ts` is split out (LEARN phase 1) it must use this same lock.
9. ✅ **Native compaction without a model**: `session.hook("compaction")` + `result = { summary }` is
   used as is (the `ended` carried the probe's text, instantly and without a model call). Important
   nuance: **session hooks run only in the instance of the session's location** (after moving the
   session to projB, the hook fired only in projB), unlike the bus. And the plugin's hooks/transforms
   are Effect: they must be `yield*`-ed (without it they do not register and there is no error).
10. ◐ **Synthetic**: with `resume: false` it goes to the inbox and is delivered at the next turn; the
    model **does receive it** (it answered citing it), so it costs tokens. `description` exists to show
    a label instead of the full text (types). How it looks in TUI/app: visual check pending. Extra: a
    manual `compact` with a pending inbox wakes the session and consumes what is queued.
11. ◐ Creating a session from the plugin is already done by apex (advisor). **NOTE**: creating a session
    via API in another directory **does not start the location** (that directory's plugins are not
    instantiated until the first call with that location); the person arriving at the tour session is
    pending a test in the TUI/app.

**End-to-end test of the `plan` module (2026-12-08, branch `feat/2.0-fase1`)**: with
`modules.plan` and `modules.swarm` on in the bench, the model (`build` with free models) registered the
list with `apex_plan_set`, delegated steps 1 and 2 to `explore` with `[step N]`, and apex moved them on
its own `pending → in-progress → delivered` (child linked by `parentID`); the model did step 3 and the
list closed by itself when everything was delivered (`active: false`). Also checked: `apex_plan_update`
was used by the model (the list reached v2) and the NEEDS path: a subagent that finishes with the
`NEEDS` block leaves its step at `blocked (user)` with the child linked (report read from the inbox
notice); continuation by `sessionID` (answer to the NEEDS) could not be forced with the free model (it
created another delegation) and stays untested live, only by reading code; the `/apex-plan` command
runs, but its output is a synthetic with `resume: false`, which **stays in the inbox until the next
turn** (not visible right away): decide whether the command should wake the session (`resume: true`,
costs a turn) or accept the wait; how the TUI shows it is pending a look (#10).

### Cost and measurement

12. ⏳ Cache through the `acp` gateway: cannot be measured in the bench (no credentials or gateway);
    pending in production, with minimal authorized spend.
13. ⏳ Activity volume per hour after the filter: pending measurement in production.
14. ◐ **Ephemeral block at the end of the messages**: with `big-pickle` (which does report cache), adding
    a changing user message at the end via the `context` hook did NOT reduce cache reads (3584 read in
    turn 2 with and without the block); only the added lines are paid for (+23 input tokens). Pending
    repetition with the real provider (`acp`/Anthropic). Extra: the text parts of messages accept
    `cache` (CacheHint): OpenCode marks its cache points there.
15. ✅ The catalog carries `cost` per model (`input`, `output`, `cache.read/write`): the tour's savings
    estimate is viable when prices are available.
16. ⏳ Tokens of a full tour with `tier:fast`: needs the tour (TOUR phase 2).

### Swarm and plan

17. ✅ **`execute.before` on `subagent` sees the whole brief**: `input` = `{ agent, description, prompt }`,
    with the `[step N]` in the prompt. The result of `execute.after` came **empty** (no child
    `sessionID`): the step→child link is made by `parentID` (the child appears in
    `session.list({parentID})` / `session.get`), not from the tool output. PLAN.md adjusted.
18. ✅ With `experimental.todo: true` the `todowrite` tool appears (entry `todos`) and the model uses it
    if asked: with apex's list there would be two lists; apex can detect its use through the tool hook
    and warn or mirror it (open question in PLAN.md).

### Forms (UI)

19. ◐ **Full cycle over HTTP verified**: `POST /api/session/{id}/form` (fields `multiselect` with options
    and descriptions, `string`, `boolean`), `GET` list and detail with `state: {status: "pending"}`,
    `reply`, and the detail moves to `{status: "answered", answer: {...}}` — **the answered state
    persists**, so reconciliation at startup (`list`/`get`) works even though `form.*` events are
    ephemeral. Events `form.created`/`form.replied` reach all instances. Visual check pending: how TUI,
    app, web and a remote server draw them.
20. ✅ **A pending form does NOT block the agent**: with the form in `pending`, a prompt to the same
    session ran and finished fine. If it takes over the text box in the interface: visual check pending.
21. ⏳ Length and Markdown in titles and descriptions: visual check pending.
22. ⏳ Coexistence with `question` and with pending permissions: visual check pending.
23. ✅ `events.emit` of the RPC towards the TUI/GUI parts: `plan.updated` `{rootID, version}` goes out
    after each plan commit (`onPlanCommitted`, plan.ts), live. The TUI uses it for the prompt footer
    (UI 3). The GUI is pending (UI 4).

## History

- **2026-12-08**: created in the review pass, consolidating the four phase 0s and adding the new checks
  from the review (clash brake assert, concurrent writes, native compaction, librarian's
  external_directory).
- **2026-12-08 (night)**: isolated test bench in `/tmp/apex-f0` (OpenCode 2.4.5 + probe plugin) and two
  rounds of verdicts: resolved 1–6, 9, 15, 17, 18 and 20; partial 7, 10, 11, 14 and 19; 8, 12, 13, 16 and
  the visual 21–23 remain (the visuals and the spend on `acp` need the maintainer).

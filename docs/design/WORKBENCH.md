> Internal design notes, not user documentation. Mostly built: the workbench ships, on by default; some lanes were left out. For users: [WORKBENCH.md](../WORKBENCH.md).

# WORKBENCH: opencode-apex as a local workbench

Status: design, 2026-12-20, branch `feat/workbench`. Sources: the research digest
(`/tmp/opencode/workbench/research-digest.md`), the OpenCode DB facts
(`/tmp/opencode/workbench/db-facts.md`) and a read of the apex and OpenCode v2.6.6 code.
Every lane has an owner, a list of files it owns, and done-when checks.

Goal: apex is not only extra tools but a workbench that uses local usage data to improve itself
manually, supervised or unattended: integrated settings (GUI and TUI), richer plan views (list,
compact, Gantt), metrics dashboards (models × effort × task class, tools, failures traced to
instructions), a memory manager with measured effectiveness, stuck-agent detection and recovery,
quiet advisor/librarian sessions, multilingual embeddings for recall, and voice (dictation and
read-aloud) in the Desktop composer strip.

## 0. What already exists (don't rebuild it)

- **Settings backend:** done. `core/settings*.ts` has schema, get, set, confirm with a nonce, cancel,
  migrate, writes to the JSONC file, keeps a `.apex.bak` backup and emits events.
  `core/settings-rpc.ts:42-48` is wired at `ui.ts:443-455`. The Desktop page (`client/settings-page.tsx`,
  `client/gui.tsx`) targets the old Electron contract and is dead code (`gui/README.md:36`).
  Remaining work: port it to Psychoscript and add a TUI page.
- **One RPC for every client:** namespace `apex-ui`, contract in `rpc-ui.ts:155-203`, handlers in
  `ui.ts:454-510`. The MCP App reads the same RPC over HTTP (`mcp/plan-app.ts:9`).
- **Plan steps already have timestamps:** `startedAt`, `finishedAt`, `blockedMs` (`plan.ts:155-177`),
  exposed in `PlanViewStep` (`rpc-ui.ts:274-301`). A Gantt view needs no new data.
- **Swarm ledger, stats, advice, tier proposals and canary (METRICS F1–F4):** done. `promptHash`,
  `catalogFP` and `briefTpl` are declared but never written (`core/metrics-ledger.ts:66`).
- **OpenCode versions instructions:** `instruction_state.initial_values` maps each instruction key to a
  blob hash, and system notices carry `instructionDelta`
  (`opencode-repo/packages/core/src/session/instruction-state.ts:219,282-310`). Failure-to-instruction
  attribution can use this for free. To verify: that the delta values are hashes.
- **MCP Apps in web:** not supported (`desktop/features/mcp-apps/src/web.rs:1` is a no-op stub). Since
  2.6.6 GUI plugins run in Web, so the web route is GUI panels. MCP Apps stay for Android.

## 1. Decisions

| # | Decision | Rationale |
|---|---|---|
| D1 | **Usage store runs in the apex daemon**, not in the OpenCode server. The daemon opens the OpenCode DB read-only with `bun:sqlite` and keeps an incremental rollup at `<state>/apex/usage/rollup.sqlite` (`time_created` watermark, hourly buckets). Plugin handlers proxy to it, like `callbacks-client`. | `bun:sqlite` is synchronous; scanning a 1 GB DB would block the server's event loop. The daemon already runs Bun (`daemon/main.ts:949-968`). |
| D2 | **Derive at read time whatever the DB already has** (tokens, tool calls and errors, durations, instruction hashes), joined to the ledger by `childSessionID`. Record only what the DB lacks: recall arm and selection, apex prompt hashes, maintenance actions. | No duplicate sources, no count drift (today's 109/110/101 attempt mismatch). |
| D3 | **Classify errors at read time**: `policy` (apex guard `permission.rejected`), `tool-misuse` (bad args, oldString not found, identical edit), `env` (missing path, timeout), `provider`, `aborted`, `other`. | About 101 of the top-15 errors are policy rejections; mixing them hides real failures. |
| D4 | **Settings stay schema-driven over the existing RPC.** Desktop: `AddSettingsPage` (`opencode.d.ts:9798`) with entries from `settings.schema`. TUI: router page editing through `dialog.select/prompt/confirm`. The pure model moves to `gui/settings-model.ts`; the TUI imports it through esbuild. | One source for parsing and validation. `gui/` is loaded raw, so it can't import from `client/`. |
| D5 | **Gantt layout is computed on the server** (`core/plan-gantt.ts`, RPC `plan.gantt`). Clients only draw: GUI `ui.canvas` rects, TUI block characters, MCP App inline SVG. Compact view is client-side only. | Three renderers, one layout. |
| D6 | **Desktop workbench = one wide `AddPanel`** ("apex workbench") with tabs Models, Tools, Failures, Stuck, Memory, Proposals. Plan is a separate session-scoped panel. TUI: router page `apex.workbench`. | Panels work in Desktop and Web; a view never needs a model call. |
| D7 | **Stuck detection lives in the plugin** (`maintenance.ts`, one owner per server through the registry lock). Modes `off` → `shadow` → `supervised` → `unattended`; default `shadow` (logs what it would do). | Unattended needs a measured false-positive rate first (`gate: "earned"`); opt-in `gate: "open"` inverts it (2.4.7, see Swarm children). |
| D8 | **Recall effectiveness via deterministic holdout:** `hash(rootID) < holdoutPct`. Selection is computed and logged in both arms, delivered in one. Arms compared only among sessions with a non-empty selection. Code default 0 %. | The only fair with/without comparison. |
| D9 | **Embeddings: shadow first, eval gate, then hybrid.** In the daemon, lazy and opt-in: EmbeddingGemma-2 q4 at 256 dims, fallback multilingual-e5-small, remote only by opt-in. Merged with lexical via RRF k=60 at `wiki-recall.ts:308`. The hook calls the daemon with a 300 ms timeout and falls back to lexical. | Reopens "no embeddings" (`core/related.ts:17`, METRICS §8): recall is reported ineffective; lexical has no stemming and no cross-language matching. |
| D10 | **Self-improvement = one proposal envelope over existing producers** (learn proposals, `metrics-proposals.ts`, memory fixes, instruction edits). Each kind has an autonomy ceiling. Every apply snapshots and opens a watch window; a regression reverts (automatic when unattended, proposed when supervised). | Reuses librarian, swarm maintenance and advisor. Keeps the METRICS §10 change rule. |
| D11 | **Voice: audio captured in the GUI, provider calls in the daemon.** `Audio.StartCaptureAsync` pcm16 16 kHz, push-to-talk; text via `Composer.InsertText`. Keys come from apex credentials and never reach the GUI. Default TTS is the system voice (`Audio.SpeakAsync`). Local STT: transformers.js Whisper in the daemon (same dependency as D9). | The capture handle returns bytes only at `StopAsync` (`opencode.d.ts:9469-9488`), so v1 is batch PTT. Live partials need daemon capture (v2, loopback only). |
| D12 | **Shared hot files belong to one contracts lane per phase**: `core/config.ts`, `core/settings-schema.ts`, `rpc-ui.ts`, `ui.ts`, `index.ts`, `gui/init.ts`, `client/tui.tsx`, `daemon/main.ts`, `package.json`. Tests are `test/wb-*.test.ts`, run by `scripts/test-workbench.sh`. | Lanes never edit the same file. |
| D13 | **Desktop plugin id stays `opencode-apex-cred`**; only `name` and `description` change. | Changing the id resets Store values and trust. |

### Resolved open questions (orchestrator, 2026-12-20, under the person's delegation)

1. **Remote STT:** local Whisper is the default. Opt-in premium engine: Deepgram Nova-3 multilingual
   (≈ $0.35/h, streaming, free credit). OpenAI `gpt-live-transcribe` (≈ $1.02/h) is a second opt-in engine.
2. **Recall holdout:** code default stays 0 %. Once W4 lands, the person's config sets `holdoutPct: 10`
   so `memory.effect` has a fair comparison; one setting reverts it.
3. **Labels:** a cheap-model judge pre-labels recall deliveries (`scripts/recall-label.ts`, part of W14);
   the person's labels in the Memory tab override it. The W14 gate needs ≥ 50 labels (judge or person).

## 2. Architecture

```
                    OpenCode DB (read-only, WAL)        apex state dir
                    session_v2/message/part/job          swarm/ledger-*.jsonl, learn/*, memory/recall-*.jsonl,
                    instruction_state/blob               maint/ledger-*.jsonl, workbench/proposals.jsonl
                               │                                   │
                               ▼                                   ▼
   apex daemon (Bun) ── daemon/usage.ts (rollup + queries) ── daemon/embed.ts ── daemon/voice.ts (STT/TTS)
                               ▲  loopback HTTP (daemon port, local auth as today)
                               │
   apex plugin ── core/wb-*-rpc.ts handler maps ──► ui.ts registers apex-ui ──► events: usage.updated, maint.alert,
     maintenance.ts (stuck watcher, ladder)                                    memory.updated, proposals.updated
     wiki-recall-hook (holdout, recall ledger)
                               │  POST /api/rpc/apex/<method>, Server.RpcAsync, ctx.client.rpc
          ┌────────────────────┼────────────────────────┬──────────────────────┐
   Desktop/Web gui/*      TUI client/tui-*.tsx      MCP App mcp/* (Android)   scripts
```

### Recording added per attempt (only what the DB lacks)

- **Ledger `open`:** `promptHash` (sha256 of role system prompt + agent-append text, first 12 chars),
  `briefTpl`, `catalogFP`. Existing optional fields, so `v` stays 1.
- **`apex/memory/recall-YYYY-MM.jsonl`**, one line per decision: `{at, sessionID, rootID,
  arm:"deliver"|"holdout", ids[], chars, queryHash, topScore, latencyMs, ranker:"lexical"|"hybrid:<model>", shadowIds?, reset?:"start"|"compaction"}`. `reset` (2.5.2) marks the
  first row written for a root after its recall state was created or cleared by a compaction.
- **`apex/maint/ledger-YYYY-MM.jsonl`:** `{at, sessionID, rootID, agent, signal, rung, action, mode, wouldAct, result}`.
- **Derived at read time:** tool calls, errors and error class per child session; tokens even when cost
  is 0; instruction hashes per session. Attempt counts reconciled by `usage.audit`.

DB facts that matter (db-facts.md): tool duration is `data.time.completed − data.time.ran` (root of
`session_part.data`, not `state.time`); messages have no `role`, use `type`; recall deliveries are
synthetic rows with `data.metadata.apexRecall` + `data.metadata.ids`; `session_part` starts 2026-11-25
(legacy `part` before); the `job` table keeps only live rows; `new Database(path, {readonly:true})`
works on the live WAL DB.

### New RPC methods (`apex-ui`)

Errors come back as `{error, code}`. (w) marks methods that change state.

| Method | Input | Output |
|---|---|---|
| `usage.summary` | `{days, projectID?}` | `{window, freshness:{watermark, lagMs}, totals:{steps, sessions, tokens, costUSD, toolCalls, toolErrors}}` |
| `usage.models` | `{days, projectID?, by:["model","variant","agent"\|"taskClass"]}` | `rows[{model, variant, agent?, taskClass?, steps, attempts, firstTry:{k,n,lo,hi}, unjudged?, stepMs:{p50,p95}, wallMin:{p50}, tokens:{avg,total}, costUSD}]` |
| `usage.tools` | `{days, projectID?, agent?}` | `rows[{tool, calls, errors, policy, errorRate, ms:{p50,p95,total}, classes:{[cls]:n}}]` |
| `usage.failures` | `{days, by:"instruction"\|"agent"\|"tool"}` | `clusters[{key, cls, n, agents[], tools[], instruction?:{key, hash, changedAt, rateBefore, rateAfter}, sample:{sessionID, at, msg60}}]` |
| `usage.timeseries` | `{metric, days, bucket:"hour"\|"day", by?}` | `{series[{key, points:[[t,v]]}]}` |
| `usage.audit` | `{days}` | `{ledgerAttempts, linkedChildren, orphans[], dupes[]}` |
| `plan.gantt` | `{sessionID}` | `{rootID, t0, t1, ticks[], rows[{stepID, label, status, start, end?, blocked[[s,e]], depth}]}` |
| `maint.stuck` | `{}` | `{sessions[{sessionID, rootID, agent, signal, sinceMs, rung, next, auto}]}` |
| `maint.act` (w) | `{sessionID, action}` | `{status}`; only ladder actions |
| `maint.history` | `{days}` | `{rows[...], shadow:{detections, wouldAct, falsePositiveMarks}}` |
| `maint.gate` (w) | `{}` | `{status, wasClosed}`; reopens the open gate (2.4.7) |
| `memory.list` / `memory.get` | `{scope:"global"\|"project", q?, state?, sort}` / `{id}` | `entries[{id, title, source, project?, deliveries, lastDelivered, superseded?, stale?, chars}]` |
| `memory.update` / `memory.supersede` / `memory.restore` (w) | `{id, text}` / `{id, by?}` / `{id, version}` | `{status, version}` |
| `memory.effect` | `{days}` | `{arms:{deliver, holdout}: {n, stepsToIdle, tokensPerStep, toolErrRate, corrections}, ci, perEntry[top 20]}` |
| `memory.label` (w) | `{deliveryAt, sessionID, id, relevant}` | `{status}` |
| `memory.embeddings.status` / `.eval` | `{}` | `{mode, model, indexed, stale}` / `{lexical:{ndcg3, r3}, hybrid:{…}, p95Ms, gate:"pass"\|"fail"}` |
| `proposals.list` / `.decide` (w) / `.revert` (w) | `{status?, kind?}` / `{id, decision}` / `{id}` | `{items[{id, kind, mode, ceiling, evidence, diff, status, watch}]}` |
| `voice.status` / `voice.transcribe` / `voice.speak` | `{}` / `{audio:b64 pcm16, rate, lang}` / `{text \| sessionID+messageID, lang, voice?}` | `{stt, tts, ready}` / `{text}` / `{audio:b64 \| null, engine}` (null = GUI uses the system voice) |

In `usage.models`, `attempts` counts every counted attempt, while `firstTry` uses the judged ones only, as the advice does (METRICS.md §5): an attempt nobody judged is in neither k nor n and is reported in `unjudged` (absent when zero). The rollup applies the whole rule (failed then delivered, `verified` false then true, legacy review verdicts), and a flagged attempt (METRICS.md §7: untrusted link or class) is stored as not judged, so it also lands in `unjudged`, as does a review (a reviewer has no first-try); their tokens and cost stay. Rollup schema 3 stores `judged` per attempt; an older rollup is dropped and rebuilt from the sources on its next use.

### Stuck rules and remediation ladder

Rules (thresholds are config keys, set by W0):

- Busy with no step or tool event for 10 min: warn; 20 min: interrupt candidate. Excluded when a
  permission, form or question is pending, or a tool is running within its own timeout.
- Job running 30 min with no message from its child: warn.
- Permission or form pending > 5 min: notify. Never answered automatically.
- Drain failures ≥ 3 in 30 min on one session: stop and report (interrupt does not fix it).
- MCP retry span > 60 s: warn.
- Execution ended `interrupted` must clear any busy mark (step 50 fixes `advisor.ts`, `idle-compact.ts`, `swarm.ts`).

| Rung | Action | Unattended? |
|---|---|---|
| 1 | Nudge: `session.prompt` with `resume:false` and a short synthetic note | yes (W15) |
| 2 | `session.interrupt` with `resume:true` | yes (W15), ≤ 2 actions per session per hour |
| 3 | `job.cancel` quiet for a silent child job | yes, only if the child is silent ≥ 30 min |
| 4 | MCP reconnect | no, the person approves |
| 5 | Fork or compact (malformed history) | never unattended |
| 6 | Report to the person | always |

#### Swarm children

Added in 2.4.7 (`core/stuck-rules.ts`, `maintenance.ts`). A swarm child is a session with a parent that is not a helper
(agent `apex-*`), a Code Mode worker (`metadata.codemodeAgent`, `codemode/agents.ts:23`) or an automation run (id
`ses_aut_`, `schema/automation.ts:88`): those end without reporting by design. Children have their own, shorter
thresholds (`childBusyWarnMin` 5, `childBusyActMin` 10, `childJobSilentMin` 15), their own cooldown
(`childEscalateMin` 8) and two caps besides the per-session one: per child per hour (2) and all children per hour (6).

**What "finished" means.** (Paths below are in OpenCode's `packages/core/src`, tag v2.6.6.) The `subagent` tool always runs a child in the background
(`tool/plugin/subagent.ts:61-62`, `:212`). When the child's run settles, OpenCode puts a report in the parent's inbox:
a synthetic with `metadata {source: "subagent", childID, agent, state}` (`session/subagent-completion.ts:105`),
admitted with `wake: true` (`execution/subagent-report.ts:217`), so the plugin sees `session.inbox.enqueued` in the
parent; the parent consuming it is `session.inbox.delivered` (`session/inbox.ts:650`). A failed or interrupted run also
reports (`subagent-report.ts:144-145`), except an interruption of reason `shutdown`, which keeps the claim and resumes
at the next start (`execution.ts:306-309`). So: **finished = a report with that `childID` enqueued after the child's last
`execution.started`.** `session.execution.succeeded` and the session going idle are not that: the report is held while the child, or anything below it, still has background work (always on since OpenCode 2.7.0; before, behind the experimental flag `subagent_join`)
(`subagent-report.ts:463-480`, `session/background.ts:218-260`: unacknowledged jobs, pending inbox, active descendants),
and the terminal event is published anyway (`execution.ts:306-337`). While it is held its subagent `Job` stays `running`
(`subagent-job.ts:83-84`, `job.ts:853-886`), which the job list shows: a running subagent job for an idle child is
`reportHeld`, and the child is never flagged.

**What "waiting" means, and how each case is recognised** (a child that waits is never flagged):

| Waiting for | Recognised by |
|---|---|
| a permission, form or question | `permission.list` and `form.list` of every busy session (the API snapshot); an idle session cannot have one |
| a background job or shell | the running job list (`job?status=running`): a job owned by the child or by a descendant, or a busy descendant, is `ownWork`; a shell or `wait` in progress in a busy child is an open tool call (no known timeout, so never flagged) |
| OpenCode holding its report | idle child + a running subagent job for it (`reportHeld`) |
| a retry with backoff | `session.retry.scheduled` carries `at` (`runner/retry.ts:63-72`): the next attempt; silent until then (`retryUntil`) |
| a compaction | `session.compaction.started` without `ended`/`failed`, for less than 30 min (a lost end event expires) |
| a long model step still streaming | the session API says busy, and `session.text.*`, `session.reasoning.*` and tool-input events keep `lastActivityAt` fresh; only silence for `childBusyActMin` counts |
| the person | a user prompt (`session.inbox.enqueued`, item type `user`) within `personQuietMin`; a revert staged; or a stop (below) |

**Stopped by the person.** Through the API every interruption has reason `user` (`execution.ts:81,362`); `superseded` and
`inactivity` exist in the schema but 2.6.6 never emits them. So the person's stop is any `execution.interrupted` with reason
`user` that apex did not cause: apex's own interrupts (rung 2, and rung 3 on the child's job) are in the ledger, and an
interruption within 90 s of one is apex's. A person-stopped session gets no note and is not woken. A user prompt in a
child while its parent was running is the parent's own `subagent` call, not the person's.

**The three rules.**

- `idle-no-report`: child idle (events and API agree), its last run ended (not `shutdown`), no report since it started,
  none of the waits above, idle for `childIdleMin` (4). Ladder: 1 (note, wakes the child) then 6.
- `post-compaction-stall`: `session.compaction.ended` after the last start with no step, text or tool event after it, no
  report, for `postCompactionMin` (5), idle or busy. Ladder: 1, then 2 if it is still busy, then 6.
- `orphaned-children`: the orchestrator idle (not stopped by the person, not written in) and either a report in its inbox
  without `inbox.delivered`, or a child stalled whose own note (rung 1) was sent `childEscalateMin` ago, for `orphanMin`
  (10). One note naming each child, its plan step (from the plan), its state and since when; it wakes the orchestrator.
  Ladder: 1, then 6.

**Open gate (`maintenance.stuck.gate: "open"`).** `earned` is D7's gate. `open` acts from the first day. A false positive is
a ledger action marked by the person (`maint.review` now accepts the watcher's own actions) or answered within 2 minutes
by a person's stop, revert or prompt (an automatic review row, `by: "auto"`). `gateCloseAtFalsePositives` (2) of them inside
`gateWindowHours` (24) close the gate: a `gate` row (`result: "closed"`), one alert, one log line; unattended rungs 1 to 3
are then recorded `pending`, as in supervised. The closing is read back from the ledger, so it survives a restart. `maint.gate`
appends `result: "open"`; false positives from before it do not count again.

**Without the workbench.** In 2.4.6 the watcher ran only with `workbench.enabled`. `maintenance.stuck.standalone` (default
`false`, so a 2.4.6 config is unchanged) lets the mode alone decide; the `maint.*` methods then answer too.

OpenCode 2.6.6 API: `session.get/active/log/inbox.list/form.list/wait/interrupt/prompt`
(`protocol/src/groups/session.ts`), `job.list/cancel` (`groups/job.ts:39,52`). Regression example:
`ses_d88368a12ffe1aoxIkZRl3aHRo` (malformed-history drain loop, 12-15/16).

### Proposal autonomy ceilings

| Kind | Ceiling | Guardrail |
|---|---|---|
| Memory supersede, merge or stale-flag | unattended | snapshot + restore; ≤ 3 per day |
| Route (tier order or variant within existing candidates) | unattended only if METRICS §10 holds (canary data and n ≥ 15) | 7-day watch; auto-revert when first-try interval drops |
| apex-owned prompt or agent-append text | supervised (unattended only after a canary pass) | diff shown; one-click revert |
| User files (AGENTS.md, skills) | supervised, never higher | librarian drafts, the person applies |
| Maintenance thresholds | supervised | — |

`workbench.autonomy` caps every row (`manual` = viewer only). An unattended apply posts a quiet note
(synthetic, no description).

## 3. Phases and lanes

Shared checks: **TC** = `npx tsc --noEmit -p . && npx tsc -p gui --noEmit && npm run typecheck:client`,
plus `node client/build.mjs` when `client/` changes. **TW** = `sh scripts/test-workbench.sh`.
**GUI✓** = the person reloads and approves the GUI plugin (one approval per phase batch).

Pure-core lanes (new files only, no wiring) may start before W0: W1a, W3a, W5a, V1a and the
transformers.js-on-Bun probe. Their glue (RPC handlers, daemon routes, clients) lands after W0.

### Phase 0: contracts (serial; after step 50)

**W0 contracts** — add all config keys with safe defaults; all RPC methods as stubs returning
`{code:"not-implemented"}`; split hot entry files into per-lane modules; daemon route mounts.
Edits: `core/config.ts`, `core/settings-schema.ts`, `rpc-ui.ts`, `ui.ts` (spread `workbenchHandlers()`),
`index.ts` (`registerMaintenance` stub), `gui/init.ts` (thin entry), `gui/plugin.toml` (+`microphone`,
new name), `client/tui.tsx` (thin entry), `daemon/main.ts` (mount `daemon/routes.ts`), `package.json`,
`test/ui-rpc-register.test.ts`, `test/settings-schema.test.ts`. New: `core/workbench-rpc.ts`,
`daemon/routes.ts`, `scripts/test-workbench.sh`, `gui/cred.ts` (moved code, unchanged behaviour),
stubs for every lane file not yet created. Done when: TC; `npm run test:suites`; TW; GUI✓ and a
credential request still shows its card. Risk: medium.

New config keys (all inert by default):

- `workbench.{enabled, autonomy:"supervised", unattendedDailyCap:3}`
- `usage.{dbPath:"auto", rollupMinutes:10}`
- `maintenance.stuck.{mode:"shadow", busyWarnMin:10, busyActMin:20, jobSilentMin:30, pendingMin:5, drainMax:3, drainWindowMin:30, mcpRetrySec:60, maxActionsPerHour:2}`
- `notifications.quietAgents:["apex-advisor","apex-librarian"]`
- `advisor.learn.recall.{holdoutPct:0, embeddings:{mode:"off", model:"embeddinggemma-2-q4", dim:256, credential?}}`
- `voice.{enabled:false, stt:{engine:"none", lang:"auto", credential?}, tts:{engine:"system", voice?}, maxSeconds:60}`

### Phase 1: data, settings, plan, recording, detection, voice v1 (parallel)

| Lane | Goal | Owns | Done when | Live check |
|---|---|---|---|---|
| **W1 usage store** | Daemon rollup and queries; error classes; client and handlers for `usage.summary/models/tools/timeseries/audit` | `daemon/usage.ts`, `core/usage-rollup.ts`, `core/usage-query.ts`, `core/usage-errors.ts`, `core/usage-client.ts`, `core/wb-usage-rpc.ts`, `scripts/usage-probe.ts`, `test/wb-usage.test.ts` | TW; `bun scripts/usage-probe.ts`: first rollup < 120 s, query p95 < 100 ms, A4a/A4c of db-facts within 1 %; DB never opened writable (asserted) | no |
| **W2 settings UI** | Psychoscript settings page + TUI page; retire the Electron page | `gui/settings.ts`, `gui/settings-model.ts`, `client/tui-settings.tsx`, delete `client/{gui.tsx, settings-page.tsx, gui.css, gui-css.d.ts, tsconfig.gui.json, vite.config.mts}`, `test/settings-page-model.test.ts`, `test/wb-settings-tui.test.ts` | TW; TC | GUI✓ search finds `advisor.learn.recall.maxItems`; free key writes + `.apex.bak`; sensitive key confirms. TUI `/apex-settings` edits a number and a boolean |
| **W3 plan views** | `plan.gantt` + list/compact/Gantt in GUI panel, TUI and MCP App | `core/plan-gantt.ts`, `core/wb-plan-rpc.ts`, `gui/plan-panel.ts`, `client/tui-plan.tsx`, `mcp/plan-app.ts`, `test/wb-plan-gantt.test.ts` | TW (blocked segments, reopened, never started, nesting); TC | GUI✓ toggle persisted in `Store`, refresh on `plan.updated`; TUI `g` cycles; Android Gantt |
| **W4 recording** | `promptHash/briefTpl/catalogFP`; recall ledger with holdout arm; ledger audit | `core/metrics-attempts.ts`, `core/recall-ledger.ts`, `core/wiki-recall-hook.ts`, `scripts/ledger-audit.ts`, `test/wb-recording.test.ts` | TW; `bun test/wiki-recall-hook.test.ts`; `bun test/metrics-ledger.test.ts`; holdoutPct=0 byte-identical | one step writes `promptHash`; one recall line per delivery |
| **W5 stuck detector** | Pure rules, watcher (shadow/supervised), ledger, `maint.*`; probe which bus event carries drain failures | `maintenance.ts`, `core/stuck-rules.ts`, `core/maint-ledger.ts`, `core/wb-maint-rpc.ts`, `test/wb-stuck-rules.test.ts` | TW: every rule and exclusion on synthetic sequences; idempotent per rung; `interrupted` handled | 48 h shadow ledger reviewed |
| **W6 quiet agents** | `notifications.quietAgents` drives the push skip only; apex's own advisor and librarian sessions are also marked read and archived after each pass, whatever the list says (extends step 50) | `core/quiet-sessions.ts`, `test/quiet-sessions.test.ts` | `bun test/quiet-sessions.test.ts` | librarian pass: no push, no unread, archived |
| **V1 voice PTT** | Composer strip (mic, level, language, speaker); `voice.transcribe` calls the OpenCode transcription route with `voice.stt.model` (2.4.27: apex ships no engine; the first design had local Whisper, Deepgram and OpenAI engines) | `gui/voice.ts`, `core/wb-voice-rpc.ts`, `core/voice/{engine,speech}.ts`, `test/wb-voice*.test.ts` | TW; TC | GUI✓ 20 s Spanish clip inserted; 60 s payload size checked (else chunked); strip hidden on web |

### Phase 2: dashboards and memory manager (W0b contracts first if anything is missing)

| Lane | Goal | Owns | Done when | Live check |
|---|---|---|---|---|
| **W7 GUI workbench** | Panel tabs: Models (p50 bar per model#variant by class/agent; scatter speed vs first-try, bubble = tokens, k of n), Tools, Failures, Stuck (ladder buttons) | `gui/workbench.ts`, `gui/charts.ts` | TC | GUI✓ |
| **W8 failure attribution** | Clusters by instruction hash (rate before/after a hash change), agent, tool; `usage.failures` | `core/usage-failures.ts`, `core/wb-usage-rpc.ts` | TW: a prompt change shows rateBefore > rateAfter; policy separate | no |
| **W9 TUI workbench** | Router page with tables and sparklines; `/apex-workbench` | `client/tui-workbench.tsx` | TC; `node client/build.mjs` | TUI at 80 and 160 cols |
| **W10 memory backend** | list/get/update/supersede/restore with snapshots; recall skips superseded, flags stale; `memory.effect` | `core/memory-admin.ts`, `core/memory-effect.ts`, `core/wiki-recall.ts`, `core/wb-memory-rpc.ts`, `test/wb-memory.test.ts` | TW; `bun test/wiki-recall.test.ts`; a superseded entry is never delivered | no |
| **W11 memory UI** | Memory tab (GUI and TUI): browse, edit, usage global vs project, effect with intervals, relevance labels | `gui/wb-memory.ts`, `client/tui-wb-memory.tsx` | TC | GUI✓ |
| **V2 voice read-aloud** | "Read aloud" message menu item, strip speaker; read-aloud goes through an OpenCode speech model (`voice.tts.model`, parts via `voice.part`); off while no model is set (2.4.27: the system voice and the engine switch are gone) | `gui/voice.ts`, `core/wb-voice-rpc.ts`, `core/voice/*` | TW; TC | GUI✓ ES and EN; code blocks skipped |

### Phase 3: self-improvement, embeddings, unattended

| Lane | Goal | Owns | Done when | Live check |
|---|---|---|---|---|
| **W12 proposals engine** | Envelope store, modes, ceilings, snapshots, watch window, auto-revert; adapters for learn, metrics, memory, instruction proposals | `core/proposals.ts`, `core/proposal-apply.ts`, `core/metrics-proposals.ts`, `core/wb-proposals-rpc.ts`, `swarm.ts` (export apply path), `test/wb-proposals.test.ts` | TW: ceiling never exceeded; daily cap; revert restores snapshot; `manual` applies nothing | one supervised route proposal decided |
| **W13 proposals UI** | Proposals tab (GUI and TUI) | `gui/wb-proposals.ts`, `client/tui-wb-proposals.tsx` | TC | GUI✓ |
| **W14 embeddings** | Daemon index (id + content hash + model + dim); shadow ranking in the recall ledger; eval harness; judge pre-labels; hybrid only when the gate passes | `daemon/embed.ts`, `core/embed-index.ts`, `core/recall-hybrid.ts`, `core/wiki-recall.ts`, `scripts/recall-eval.ts`, `scripts/recall-label.ts`, `test/wb-embed.test.ts` | TW; gate: hybrid nDCG@3 ≥ lexical +10 % relative, p95 ≤ 300 ms, no rise in stale deliveries | ≥ 50 labels |
| **W15 unattended maintenance** | Rungs 1–3 unattended once shadow shows ≤ 1 false positive per 50 detections | `maintenance.ts`, `core/stuck-rules.ts` | TW | one week of logs reviewed |
| **W16 mobile workbench** | Optional MCP App `workbench_view` (Android) | `mcp/workbench-app.ts`, `mcp/apex-events.ts` | `bun test/mcp-events.test.ts` | Android |

**Phase 4 (later):** Kokoro sidecar TTS, voice activity detection, daemon-capture live partials (if the
V2 probe passes), canary-gated unattended routing.

## 4. Risks

1. The OpenCode DB is large and live: daemon rollup only, read-only, never in the server process (D1).
2. Every `gui/` edit needs the person to reload and approve: batch GUI lanes, one approval per phase.
3. Audio upload size limit on the RPC is unknown: V1 caps clips at 60 s, measures, falls back to chunks.
4. Live data lacks power to pick the best model (METRICS §7): show k of n with intervals; route changes need canary data.
5. The TUI "Session done" sound can't be muted per session (no plugin hook; changing OpenCode is out of scope).
6. Ordering: W0 waits for step 50; W4 and W10 wait for step 49 (done).
7. Privacy: error text masked to 60 chars; TTS text redacted before any remote engine; transcripts never logged.
8. transformers.js on Bun (onnxruntime-node) has a crash history; a probe runs first, WASM is the fallback.

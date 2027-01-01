> Internal design notes, not user documentation. Built: phases 1 to 4 ship; the status line below is out of date. For users: [ADVISOR.md](../ADVISOR.md).

# Design: extended advisor — permissions, hints, query, learning and related sessions

Status: **design, no code** (2026-12-08). None of this is implemented.

> Note (2.0): LEARN phases 1–4 are implemented in 2.0 (LEARN 1–3 were already in 1.6.0); the status line above predates that.

It replaces the earlier design of this file: a separate `learn` module, with its agent
`apex-learner`, which carried what it learned to Hindsight. See "History" at the end.

## Goal

That apex's advisor, which today only decides permissions, accompanies each task:

- **Permissions**: what it does now, but seeing what the session is doing.
- **Hints**: which path to take, where to look for information, which trap is already known.
- **Query**: the working agents ask it and it answers.
- **Learning**: turns the experience of sessions into applicable knowledge (lessons, procedures,
  preferences) and leaves it in the library.
- **Related sessions**: warns that a topic was already handled in another session some time ago, or
  that another session is handling it right now, and stops clashes when two sessions modify the same
  resource at the same time.

All of this **without depending on any memory backend**, with low token use and without losing
quality in what it remembers, even when sessions last days.

## Decisions (the maintainer, 2026-12-08)

| Topic | Decision |
|---|---|
| Base | The current advisor, not a separate module. Same agent, more roles. |
| Memory backend | None fixed. The library is whatever tools the agent is allowed in its opencode configuration: local embeddings, `.md` note files, `MEMORY.md`, localmem, Hindsight… via API, MCP or tool. apex does not know which one there is. Prompt + permissions. |
| Topology | One advisor per session tree (as today) and **a single common writer** (librarian). |
| Cost | Activation by events, no periodic polling. The tree's activity, already filtered, is attached to each activation. Context with a ceiling. |
| Model | One fast model (fast and cheap), configurable, covered by apex's model maintenance. |
| Tree identity | Everything about a tree (advisor, queue, cursor, card) is tied to the **root session ID**, never to the directory, and is stored in a machine registry in `stateDirectory`. The project is an attribute with history. So moving a session to another project breaks nothing. |
| Related sessions | Registry of apex sessions with one card per tree: resource footprint computed by code + short summary written by the advisor. Detection by code; the advisor only decides whether to give the hint. Clashes on a modifiable resource are stopped without an LLM. |
| Default values | `modules.swarm` becomes `true` (today `false`), with `swarm.autoAllow` also `true` for those who receive the swarm without having asked for it. `advisor.decisive` becomes `true` (decision of 2026-12-08, review). See "Default values". |
| Plan and task list | List optionally attached to a plan, maintained by apex from the swarm's delegations and shared with the advisor: `docs/design/PLAN.md`. |
| Interface | Text in the session, OpenCode forms for decisions, RPC as the single source, and optional graphical parts: `docs/design/UI.md`. |
| Version | Published as **2.0.0** if it includes everything in this design (extended advisor, related sessions, model failures, swarm by default) and the welcome tour (`docs/design/TOUR.md`). |
| Scope now | Design only. |

## Starting point: what the advisor already does

- One side session **per tree**: the root session and its subagents share one advisor
  (`resolveRootSessionID`, `getOrCreateAdvisorSession` in `core/advisor-session.ts`).
- Title follows the root's; the session stays whole as a record; it is marked read and archived after
  every pass (`markRead`, `core/quiet-sessions.ts`).
- Round trip with a tool: apex sends the request with a random `requestID` (`req_<uuid>`), leaves a
  pending promise and the advisor answers by calling `apex_advisor_decide`. Deadline of 10 s; with no
  answer, the permission stays as it was.
- It activates in `ctx.permission.hook("evaluate")`, by default only with effect `ask`.
- Context: affected processes (`buildProcessContext`) and the last 10 user messages passed through
  redact (`buildConversationContext`).
- Hidden agent, subagent mode, configurable model, everything denied except `execute` and its tool
  (`core/advisor-agent.ts`).
- Advisor sessions live outside the project (`DEFAULT_ADVISOR_LOCATION`, in the temporary directory) so
  the repository's `AGENTS.md` is not injected into them.
- Process state shared between instances with `Symbol.for("apex.advisor.state.v2")`.
- Verdict cache (10 min) and audit log (100 entries).

From the OpenCode API (`@opencode/client`, checked in the types):

- `session.move` keeps the session ID and emits `session.moved` with the new directory, the new
  `projectID` and subpath.
- `session.list` accepts `search`, `directory`, `project`, `parentID` and `archived`.

## Architecture

```
tree A: root + subagents               tree B: root + subagents
   │  filtered activity (queue)            │
   ▼                                       ▼
advisor A ── proposals ──►  librarian  ◄── proposals ── advisor B
   │   ▲                        │  only writer
   │   └──── reads ──── library ◄┘
   └─► permissions · hints · answers → sessions of tree A

session registry (per machine): card per tree → clashes, parallels, background
```

- Each **tree advisor** sees only its task, reads the library and never writes to it.
- The **librarian** (`apex-librarian`) receives proposals already summarized, checks whether the library
  already knows it, and writes. One session per OpenCode server, with the same process-state pattern as
  the advisor.
- Why not a single session for everything:
  1. The prompt cache works by **prefix**, not by session: if all advisors have the same system prompt
     and the same tools, they share that part in cache. Each tree's activity is not shared in any way; in
     a single session every turn would have to re-read everyone's.
  2. A session handles its messages one at a time: one tree's permission would wait for another tree's
     work to finish, and the deadline is 10 s.
  3. With several tasks in the same context, the model mixes them up and remembers worse.
- What a common view does add (not writing the same lesson twice from two sessions, seeing patterns
  across sessions) is covered by the librarian.
- Same pattern already used with Hindsight in August 2026: `hindsight_save` and `hindsight_retain` denied
  to all agents except `librarian`.

## Roles

| Role | Activated by | Does | Tool | Deadline |
|---|---|---|---|---|
| Permissions | Permission in `ask` (or all with `evaluate: "all"`) | allow/deny with a reason, and with `decisive: true` (new default in 2.0.0) the decision is applied | `apex_advisor_decide` (exists) | 10 s |
| Hints | A clash with another active session, or a plan slip (2.2; below) | Reads the activity, the related sessions and the plan (it has no wiki access: wiki content reaches the agent through recall); only with a checkable source, leaves a hint in the working session | `apex_advisor_hint` | No rush |
| Query | A working agent asks | Answers with its context and the library | `apex_advisor_ask` (used by working agents) + `apex_advisor_answer` | 60 s |
| Learning | Tree inactivity, before `idle-compact` (if active; off by default) | Pulls out proposals with evidence and sends them to the librarian | `apex_advisor_propose` | No rush |

> Note (2.0): `apex_advisor_propose` was removed in 2.0. The librarian now extracts learnings from transcript deltas (`apex_librarian_learn`); the advisor no longer proposes them.

**Priority inside the advisor session.** Requests enter by `steer` into the turn in progress, and a
background turn (hints, learning) can last longer than a permission's 10 s deadline. Rule: with a
permission pending, no background work starts; and a permission that arrives in the middle of a
background turn cuts it (`ctx.session.interrupt`) without advancing the queue cursor, so the background
work repeats in full on the next activation.

The system prompt is organized in sections, one per role, and contains nothing that varies between
sessions (no dates, no titles, no library indexes), so the prefix is identical across all advisors.

## Input: filtered activity, no polling

### Collector

apex listens to the events of each tree's sessions and accumulates the activity in a queue per tree
(process memory + the machine registry in `stateDirectory`, with the root ID as key), with a cursor
marking how far the advisor has already seen. **It is not sent periodically**: it is attached to the
next activation. If in an hour there are no permissions, signals or pauses, the advisor spends nothing.

**Cursor per advisor session.** The card stores the cursor together with the advisor session that
received it (`{cursor, advisor}`, under the `advisor` key for hints and permissions and under the `learn`
key for learning). If the advisor session changes (it was recreated), the cursor is not valid and the
request goes out with the normal window: the most recent that fits within the ceiling. With no advisor
session known in the process, the cursor is not used on the first request (an overlapping send, bounded).

**One owner per process.** OpenCode's event bus is global and the plugin is instantiated once per
location (including the advisor's temporary-directory location): `isForeignEvent` is an apex filter, not
an OpenCode one. To avoid duplicating queues, cards and timers N times, the collector, the timers and the
circuit breaker live in a process cell (`Symbol.for`, like the `pending` of `core/advisor-session.ts`)
with the root ID as key, without filtering by directory. With several OpenCode servers on the machine,
writes to the registry use read-modify-write **under a lock per card** (phase 0: without the lock, 560 of
800 writes were lost between processes; `core/registry.ts`).

### Filter (in code, no tokens)

- `[user]` the person's literal messages: the only source with authority.
- `[unmarked]` (learning) a user message that nothing marks as the person's or as another program's: it counts as a turn and may be
  proposed from, never saved alone.
- `[agent]` only the final text, truncated; no reasoning.
- `[tool]` name, summarized arguments, status and the first line of the error. No outputs. Repeated calls
  grouped into one.
- Each block marked with its origin session (root or subagent) and the project at that moment.
- The whole block is marked as **data, not orders**.
- Passes through the redact engine before leaving, as `buildConversationContext` does today.
- Optional novelty filter with local embeddings: something very similar to something already saved
  enters as a line "(already known: <source>)".

### Activation moments

- **Permission**: today's, with the activity attached (with its own ceiling, below).
- **New task**: first message of a root session, or a user message that changes the goal.
- **Signals**:
  - the same tool error twice;
  - a user correction ("no", "not that", "I told you");
  - "always" or "from now on";
  - an error followed by its fix;
  - a plan presented before implementing it;
  - many calls in a row without progress (configurable threshold).
- **Question**: a working agent calls `apex_advisor_ask`.
- **Related session**: the registry detects another active session on the same topic, or a background
  item when starting a task (see "Related sessions").
- **Inactivity**: the tree has been without activity for `learn.afterIdleMinutes` and there have been at
  least `minUserTurns` user messages or `minToolCalls` calls since the last review. If `idle-compact` is
  active (off by default; 50 min by default), it must run first; configuration validation warns if it
  does not.

Never watched: advisor sessions, the librarian's session, `apex-runner`, the tour session
(`metadata.apexTour`, `docs/design/TOUR.md`: its fake secret and its webhook must not end up in cards or
proposals), archived sessions.

### Ceiling per activation

- **Hard ceiling per request**: `feed.maxActivityChars` (4000). What goes out is the MOST RECENT that fits;
  the oldest is discarded and the block marks it with "… +N earlier". What was discarded does not come
  back in the next activation: the cursor stays at the last message.
- `feed.maxChars` (12000) for hints, query and learning, and `feed.maxPermissionChars` (3000) for
  permissions. If a previous ceiling is lower than `feed.maxActivityChars`, the lower one applies.
- **Signals and new task** are computed over what is new since the cursor (up to `feed.maxChars`), just as
  before the ceiling: they are not computed over the window already sent. A signal already sent in one
  request does not fire again.
- **Learning**: the block carries only what the advisor session has not yet seen, that is, what comes after
  the more recent of the learning cursor and that advisor's hint/permission cursor. Its counts
  (`minUserTurns`, `minToolCalls`) still follow the learning cursor. If nothing unseen is left, the block
  says "(activity already sent in earlier requests)".
- With no new activity in hints or permissions, the block says "(no new activity)".

### Conversation context for the permission

- The last `advisor.conversationMessages` USER messages, from the most recent to the oldest, as long as they
  fit. No special priorities: an old message is treated the same as a recent one.
- Block ≤ 2000 characters, header included; each message ≤ 400. What does not fit is discarded and marked
  "… +N earlier". What is shown goes out in chronological order.
- It is redacted before trimming.

## Context and cost

- **Identical prefix**: system prompt and tools identical across all advisors; always read from the cache.
- **Queue that only grows**: what was already sent is not edited, so each turn pays full price only for
  what is new and the rest are cache reads.
- **Ceiling** (`context.maxTokens`, 60k indicative). On reaching it, apex compacts the advisor session with
  native compaction: `ctx.session.compact` + `ctx.session.hook("compaction")` delivering in `result.summary`
  the handover note (≤ `context.carryOverTokens`), with no extra model call. The cut stays in the session's
  history: it survives restarts and plugin unloads, which a trim done only in the `context` hook does not
  guarantee (the stored history would keep growing and after a restart it would be sent in full). Most trees
  finish before reaching it.
- **Inactivity**: the trim is done just before the cache expires, as `idle-compact` does (50 min with a 1 h
  cache): that turn reads from the cache almost for free and on return only a small base has to be written.
  Nothing is ever sent just to keep the cache warm.
- **What is old is remembered through the library**: prompt rule — what is before the last trim is only
  known by searching the library; search before asserting.

Cost model, per activation:

```
average_context × cache_read_price
+ new_input × cache_write_price
+ output × output_price
```

multiplied by (1 + tool round trips). Per day, the sum of activations. Ceilings are set with phase 0 data,
not by eye. Reference: on 2026-12-07 Hindsight processed about 73 M tokens.

Warning: through the `acp` gateway each call opens a Claude Code session, so the prefix that reaches
Anthropic is not only ours. It must be checked that there are cache reads on that route before trusting the
cost model.

### Measurement

`/advisor-stats`: activations by type, tokens per activation, cache reads, trims, hints given, queries,
proposals sent and accepted by the librarian, and model status (see "Model failures").

## Hints

- Normally say nothing. A hint only if it has a concrete source the working agent can check (note, skill,
  memory).
- Short format: what to do or where to look, why, and the source.
- Limits: `hints.minIntervalMinutes` per session, `hints.maxPerSession`, and never the same hint twice (hash).
- Delivery (2.2): the `[apex · recall]` synthetic message (`resume: false`), the same channel as wiki recall, so hints
  share its per-turn and per-session budget and seen-set. It is stored once at the end of the history, so it does
  not break that session's cache.
- Triggers (2.2): only a clash or duplicated work (an active related session with an overlapping footprint or on the
  same plan step) and a plan slip (a skipped step, or one delivered out of order). Corrections and preferences belong to
  the learning pass; repeated errors go to the error recall (no model); a short message ("ok", "aplica") is never a
  new task. Counted: `advisor.hintReviews`.

### Wiki recall (2.2)

Model-free. The `prompt` hook ranks the wiki against the person's message and admits one synthetic message ahead
of it (`ctx.session.synthetic`, `resume: false`, metadata `apexRecall`), never editing the prompt text: text added to
the prompt would be stored as the person's message, tagged `[user]` by the activity filter, and a quote check would
accept wiki text as the person's own word. Roots only; short messages are ranked with the agent's last text; budgets
`maxItems`, `maxChars` and `maxSessionChars`; entries rescanned (directive warning included) before they are sent and
framed as DATA with their source; an entry whose only warning is an external URL is sent with the URL masked to its
host unless it names a secret or the masked text still reads as an order (override or weakening wording). Config: `advisor.learn.recall`. Deferred: the librarian choosing entries on its idle
pass (revisit if the `recall.empty` counter shows a miss rate above about 30%).
- Working agents already treat what comes from memory as a hint and not as proof (`KNOWLEDGE_RULES` in
  `swarm-prompts.ts`).

## Query

- `apex_advisor_ask(question)`: tool for the working agents. apex resolves the root of the session asking and
  sends the question to **its** advisor.
- Same pattern as permissions: random `requestID`, pending promise, answer with
  `apex_advisor_answer(requestID, text, sources)`, deadline `ask.timeoutMs`.
- Useful for "where is X documented?", "what was decided about Y?", "which path do I take?".

## Related sessions

The real case that motivates it (2026-12-08): a conversation forked and the two copies were going to run the
same migration on `acme/pgsql`. The copy had to check by hand that the Postgres had already restarted at
02:46 and that the other one was exporting. This mechanism would have warned before anything was touched.

### Session registry

One card per tree in `<stateDirectory>/sessions/`, with the root ID as key.

- **What apex records by code, without tokens**:
  - root ID, title, agent, start, last activity, state (active, inactive, archived);
  - projects and directories it has passed through, with the date of each change;
  - **footprint**: the resources it has touched, separating read and modification:
    - files read and edited;
    - services, databases and other objects that appear in the tools' arguments (for example
      `projectName`/`serviceName` of Easypanel, database IDs, n8n flow IDs, zones and domains);
    - git branch;
    - signatures of the errors that have come up.
- **What the advisor records, with no extra call**: a summary of 3 to 5 lines (goal, decisions, what is
  pending) that it updates in the activations it already makes (`apex_advisor_card`).
- **Optional**: local embedding of the summary, to find similar topics even when named differently.

Resource extraction:

- Files: from the `resources` of the permission event and from the inputs of the editing tools.
- MCP and plugin tools: by default, text-type arguments with names like `*id`, `*Id`, `*Name`, `name`, `path`,
  `url`, `domain`, `host`.
- Per-tool extractors in the config (`related.extractors`) for what the default does not cover, and to mark
  which tools modify (`mutates`).
- Shell: only what can be extracted safely (paths, hosts); the rest does not count.

### Detection (by code)

| Case | How it is detected | What happens |
|---|---|---|
| **Parallel clash** | Two active trees **modify** the same resource within `related.conflictWindowMinutes` (file, deployment, schema change, service configuration change) | Immediately and without an LLM: direct question to the person with the reason ("session X changed acme/pgsql 2 min ago"), and both sessions receive a notice. The advisor receives it only as a note in its activity: **it never re-decides a clash**, not even with `decisive`. It does not count toward hint limits. |
| **Same topic in parallel** | Shared resources or names with another active tree, or summaries similar above `related.similarity` | Attached to the advisor's next activation, which decides whether to give the hint |
| **Background** | When starting a task or changing goal: search of the registry by resources and names, by embeddings if there are any, and by title with OpenCode's `session.list({ search })` | The `related.maxResults` most similar, with their age, are attached to that activation; the advisor gives the hint if they are relevant |

Mechanism of the clash brake (provisional, review 2026-12-08): the `permission.evaluate` event does not carry
the tool's arguments, only `resources`; the only point with the arguments is `tool.hook("execute.before")`. Two
options, both viable after the phase 0 bench:

- **(a) In `evaluate`, with correlated arguments** (verified 2026-12-08): `execute.before` runs **before**
  `evaluate` for the same call and the permission's `source.id` is the same `Tool.CallID`, so apex stores the
  arguments by call id in `execute.before` and in `evaluate` changes the effect to `ask` with the reason.
  It requires registering this hook after those of swarm and guard (the host walks them in registration
  order), so that `autoAllow` does not raise it back to `allow`.
- **(b) `ctx.permission.assert`** from `execute.before`, with the action **`apex_conflict`** and the resource:
  OpenCode evaluates the rules and asks. It does not depend on hook order, and neither `swarm.autoAllow` nor
  the guard's defaults touch it because it is its own action. Tested (phase 0, 2026-12-08), with three
  nuances: with the default ruleset (`allow *`) it passes **without asking**, so apex must first inject an
  `apex_conflict: ask` rule via `agent.transform`; a rejection with a message fails with `Tool.Error`
  (catchable, with the person's reason); a rejection without a message **interrupts the fiber** that called
  it, so the assert runs in a separate fiber.

In both, whoever wants to silence or harden the brake puts a rule for the brake's action in their
configuration.

### Forks

The case that motivates the design is a fork: OpenCode emits `session.forked` and the plugin has the `fork`
hook. On forking, apex copies the footprint and the summary of the original card to the new one and links
the two, so the parallel notice arrives from the first turn, without waiting for the copy to touch the
resources again. It enters in phase 2.

Format of the hints in the working session:

```
[apex · in parallel] "Migrate Hindsight to acme_pgsql" (another session, active 2 min ago)
is changing acme/pgsql: it changed its image at 02:46. Coordinate before touching it.

[apex · background] 3 days ago, "…" (project X). Decided: … Left pending: …
Card: apex_session_card ses_…
```

To know more, the working agent uses `apex_session_card(id)` (returns the card) or `apex_advisor_ask`. The
whole conversation of another session is never injected.

### Limits

- **Between different client projects** the hint carries only title, project and date. The summary and the
  resources are shared only between projects of the same group (`related.groups`), so no client's data goes
  to another. Clashes are always warned about, because the resource is the same.
- **The registry is per machine**: it does not see sessions from other machines (Hermes, the laptop). For that,
  the cards would have to be published to a shared library (later phase).
- **Sessions before the registry**: no card. They can be filled with a one-off pass or kept with only the
  title, which `session.list` already allows searching.
- **False clashes**: two sessions editing the same file on purpose (one reviews the other's work). The clash
  is an `ask` that `considerRelated` (advisor.ts) puts to the person immediately, without consulting the
  advisor; the window is short (`related.conflictWindowMinutes`).

## Sessions moved between projects

`session.move` keeps the ID; that is why everything is tied to the root ID and not to the directory. On
receiving `session.moved`:

| Piece | What happens | What apex does |
|---|---|---|
| Collector and timers | Nothing changes instance: the bus is global and the collector has a single owner per process, tied to the root ID (see "Collector") | Only the project change is noted in the queue and in the card |
| Tree advisor | Lives outside the project (temporary directory): it does not move | The root → advisor relation moves to the machine registry, instead of `ctx.storage` (phase 0: it is global to the server, not per directory, but several servers do not share it), so it survives restarts and directory changes |
| Advisor context | Its system prompt is not touched (it would break the cache) | A line is added to the activity: "moved from A to B at HH:MM" |
| Registry card | Directory and project change | The new one is added to the history; background and library searches look across all the projects it went through |
| What was learned | What came before the change belongs to the old project | Each activity block carries the project of its moment; proposals use that one |

## Learning and librarian

### Proposals

The tree's advisor, when activated by inactivity, reviews the new activity and sends proposals with
`apex_advisor_propose`. Answering "nothing" is normal.

> Note (2.0): `apex_advisor_propose` was removed in 2.0; the librarian extracts learnings from transcript deltas (`apex_librarian_learn`).

| Type | What it is |
|---|---|
| `skill` | Reusable procedure: create a new one or patch a learned one |
| `skill.suggest` | Suggested change to a skill curated by people; never edited on its own |
| `lesson` | Rule of the environment or project + its reason |
| `preference` | The person's preference, with its literal quote |
| `correction` | What the library took as true, what is true now and the evidence |

Each proposal carries evidence (the user's quote or a concrete step, origin session), project, person if
applicable, and a confidence.

### Quality rules (taken from Hermes Agent)

- Only what is grounded in the conversation.
- Lessons, not records: a generalizable rule + its reason, with no dates or PR numbers.
- Prefer class skills and patching over creating.
- A preference is permanent only if the person says "always" or "from now on".
- Not captured: environment failures, passing errors, "X doesn't work", one-off tasks, failed attempts
  presented as good practice.

### Librarian (`apex-librarian`)

- Hidden agent, defined like the advisor. One session per OpenCode server.
- For each proposal: searches the library, decides to create, update or discard, and writes with the tools it
  has permission for.
- Its input is proposals already summarized: a small, cheap session.
- Approval is expressed with permissions, but **in its hidden session nobody would answer an `ask`**: write
  tools in `allow` go through by themselves, and those the user has in `ask` apex treats as `deny` inside that
  session; the proposal stays in the `/learn pending` queue, where the person approves or rejects it (with an
  OpenCode form: `docs/design/UI.md`). the maintainer's decision, 2026-12-08.

### Learned skills

- The librarian writes them to `<stateDirectory>/learn/skills/<id>/SKILL.md` (prefix `learned-`). It is the only
  thing apex writes to disk, and apex's guard limits its writing to that directory.
- apex loads them with `ctx.skill.transform` and reloads them with `ctx.skill.reload()` without restarting.
- An id clash with a skill that is not learned: it becomes a `skill.suggest`.

### Registry and rollback

- `ctx.tool.hook("execute.after")` on the librarian's session: each write is recorded in
  `<stateDirectory>/learn/ledger.jsonl` (tool, summarized input, result, origin proposal, hash before/after if
  it is a file).
- Skills: copy before each write and `/learn rollback <id|last>`.
- Wiki (2.2): `/learn-rollback <prop_id|wiki|last>` also removes a log entry. A log entry ends with
  `Source: user|agent|tool|approved · <prop_id>` and an entity bullet with ` ⟨src:…⟩`; rollback removes exactly
  the block that carries the proposal id, after copying the log file to `backups/log/`, and records
  `wiki-log-rollback` in the ledger. When later writes sit on an entity page, only that proposal's bullet is removed
  (page copied first, ledger op `wiki-bullet-rollback`). Entries without a Source line or a recorded bullet (before
  2.2) are left to a hand edit.
- External backends: not always deletable; the rollback is a `correction`.

### Scanner and untrusted input

- Before reaching the librarian: `curl … | sh` and the like, sending data to external hosts, `[SECRET:…]`
  markers and the redact's secret patterns, invisible Unicode, maximum size.
- Whatever the scanner flags, and whatever comes from sessions with untrusted input (woken by apex events:
  Beeper, webhooks, mail; or with a lot of web content), always stays pending the person's decision.

### Nightly pass

In a separate session (clean context, no cache to look after), scheduled:

- merges duplicate notes and skills;
- counts uses of learned skills (`ctx.tool.hook("execute.after")` on the `skill` tool): unused for 14 days →
  `stale`; 30 days → archived (leaves the load, stays on disk). It never deletes; pinned ones (`pin`) are skipped.

## apexlearn: memory managed by the agent (the maintainer, 2026-12-09)

> Note (2.0): the memory nudge is off by default; compaction is the main save path.

Goal: effective, cheap memory that the agent manages itself and that learns what the person is like (how they
work, speak, what they pursue, what they like and dislike). Not every model obeys "note this", so apex
**induces** it and **forces** it.

**Two memory models.** A chronological log (Hindsight style: a sequence of facts) is poor for relationships; an
entity graph (Honcho style) models them well. So apex's wiki (`advisor.learn.wiki.dir`, default
`<state>/opencode/apex/wiki`) has both: `entities/<Name>.md` (sections facts / prefers / avoid / links,
`[[Entity]]` relations, cap of 25 lines) and `log/YYYY-MM.md` (dated lessons with evidence, append-only). Other
backends (Hindsight via MCP, etc.) remain valid: apex does not replace them.

| Piece | What it does |
|---|---|
| `apex_memory_save` / `apex_memory_search` | The working agent saves and searches the wiki without file permissions, with any model. Everything passes through redact. |
| `apex_memory_order` | Standing orders ("when you find something about X, record it"), per session, project or global, in `orders.json`. |
| Detection (`core/memory-track.ts`) | Per tree: turns and calls since the last memory write (`memoryTools` by name; `memoryPaths` and the wiki by path with write/edit/patch). No LLM. |
| Induction (nudge) | On reaching `nudge.maxTurns` or `nudge.maxToolCalls`: `[apex·memory] N turns, M tools since last memory write…` + active orders to the agent with `resume: true`: it handles it in its turn, silently. That turn does not open another nudge (it sets `wakePending` per root, consumed at the close of the turn, with success or failure). Afterwards, the session is left unread on its own. |
| Forced before sleeping | idle-compact: a forced dump turn before compacting (`beforeCompact`, waits ≤ 3 min). Native or manual compaction: the summary adds "Pending memory" and then the agent is woken to save it (`afterCompact`, `resume: true`, same guard as the nudge). |
| Approved → wiki | What the advisor newly proposes still goes through the form. What is approved is written by apex to the wiki by code (prior copy, `/learn-rollback wiki`). `wiki.apply: false` delivers it again to the origin session. What `learn.autoApply` lets through without the form is `off`, `quoted` (default: lessons and corrections quoting the person) or `wiki` (also entities and `skill.suggest`, vouched by `[user]`, `[agent]` or `[tool]` evidence, no scanner or directive flag, at most 10 unquoted writes a day, source recorded); skills are never auto-written (docs/ADVISOR.md, "Auto-written: the levels"). |
| Librarian | Only reads the wiki and decides. It writes only during consolidation. |
| Consolidation | Every `consolidate.everyHours`, and only if the wiki changed: duplicates and long pages go to the librarian, which rewrites them with `apex_librarian_rewrite` (only during the pass, with a copy, reversible) and maintains `entities/User.md` as the profile. `/learn-consolidate` forces it. |

**Delivery of memory notes (`advisor.learn.deliver`).** With `"session"` (default) the nudge notes and the dumps
before and after compacting wake the root. With `"fork"` they go to a disposable copy of the root
(`core/memory-fork.ts`): `POST /api/session/{id}/fork` → `PATCH` (archived, `metadata.apexMemoryFork` = root) →
note with `resume: true` → waits for the copy's `succeeded|failed|interrupted`, at most 3 min → `DELETE`, also if it fails.
The root receives no turn. The copy's memory writes reset the root's counters; its other work is not watched
(neither learning, nor nudge, nor hints, nor plan). Permission inside the copy: memory (`learn.memoryTools`),
reading (`read`, `glob`, `grep`, `list`) and the `execute` sandbox; everything else is denied without `ask`. The
copy does not change agent, model or tools (cache prefix). idle-compact waits for the copy before compacting and
does not wake the root. Pending live test.

> Note (2.0): English is primary everywhere, including person-facing text; this supersedes the 2026-12-09 rule.

**Language and shadow notes (the maintainer, 2026-12-09).** What the model reads (tool descriptions, apex agents'
prompts, notices, results) goes in terse English: it costs fewer tokens. What only the person reads stays in
Spanish. A text that both see is split in two: a Spanish copy for the person (`sayHidden`) and an English
version for the model. apex's automatic notices to the model are **shadow notes** (`core/shadow.ts`): the model
may reason, use tools or continue its task, but does not answer or mention them. OpenCode 2.4 does not let a
plugin hide or delete the model's response, so it is prevented from generating one: a rule in Build's and
Plan's system prompt, a short suffix on each note, and only the notes that need it open a turn (the dump before
idle-compact and form approvals); the memory nudge, the dump after compacting, hints and the parallel notice wait
for the next turn (`mode: "next-turn"`, advisor.ts). Since 2026-12-20 (5f8431c) automatic notes have no copy for
the person: they are description-less synthetic messages that only the model reads. If the session is idle when it is woken, the note carries `WAKE_SUFFIX`
(ends without text and does not repeat the previous answer: live, 2026-12-09, the agent repeated it with the
general suffix); when running or without data, it carries the general suffix (`noteForWake`, `core/shadow.ts`).
POST /view is monotonic (`viewed = max(viewed, idle)`): a session already seen cannot be marked unread again from
outside; only a new turn that ends leaves it unread.

A note **never interrupts the work or the final answer**: the model handles it silently and continues where it
was. Another input in the same turn is handled; pending work is finished and then the usual final answer comes;
if the last answer already closed the task, the turn ends without text. A plan notice with unfinished steps wakes
the model, which continues them or marks them with `apex_plan_update`; if it stops on purpose, it says so in one
line. The dump after compacting instructs it to resume the task after saving. Current suffix: `SHADOW_SUFFIX`
(2026-12-09); the one from the previous version ("…end turn with no text…") is replaced by `shadow()` without
duplicating it.

Live-only: the text of the native summary, the wake after compacting and the real keys of the file tools are
checked live, not in tests.

## Library and permissions

- The library is whatever the agent is allowed to use: there is no code for any backend in apex.
- Advisor: only library read tools, plus its own.
- Librarian: read and write of the library, plus write to the learned-skills directory.
- Checked in phase 0 (2026-12-08): **OpenCode already composes** the rules — first those of the plugin's
  transform (the fixed base of `ensureAdvisorAgent`), then those of the user's `agents.<id>.permissions`, and
  the last match wins. So `ensureAdvisorAgent` stays as it is and the user's rules open the library with no code
  change. Two nuances: `ctx.agent.transform` **does not see** the agents or the rules defined in the user's
  config (they cannot be "read and rearranged"), and the user can break the advisor with
  `apex_advisor_decide: deny` (document it; apex warns if it detects systematic timeouts).
- Required change in the **guard**: its defaults give `apex-advisor` `deny *` except `execute` and
  `apex_advisor_decide` (`guard.ts`), so with the guard in `enforce` the library would be denied even though
  `ensureAdvisorAgent` allows it. The advisor's read tools must be added to the defaults and the
  `apex-librarian` rules must be added (writing only to the library and to `<stateDirectory>/learn/skills/`).
  Disk writes outside the project also emit `external_directory` with the directory as resource (`<dir>/*`,
  checked in phase 0): the librarian's base allows it only for those paths.
- In the advisor's and librarian's sessions no `ask` has anyone to answer it: the fixed base turns `ask` into
  `deny` (the librarian's leaves the proposal in `/learn pending`, see above).
- Advisor sessions live in the temporary directory: project notes are given to them with absolute paths.

Form in the opencode configuration (V2, **checked in the phase 0 bench on 2026-12-08**: the key is `agents` and
`permissions` is an array of rules; the `agent.<id>.permission` map is V1 syntax and does not create the agent):

```jsonc
{
  "agents": {
    "apex-advisor": {
      "permissions": [
        { "action": "localmem_search", "resource": "*", "effect": "allow" },
        { "action": "hindsight_search_pages", "resource": "*", "effect": "allow" },
        { "action": "read", "resource": "*", "effect": "allow" }
      ]
    },
    "apex-librarian": {
      "permissions": [
        { "action": "localmem_*", "resource": "*", "effect": "allow" },
        { "action": "hindsight_ingest_document", "resource": "*", "effect": "ask" },
        { "action": "read", "resource": "*", "effect": "allow" }
      ]
    }
  }
}
```

## Planned configuration (apex)

```jsonc
{
  "advisor": {
    "enabled": true,
    "model": "tier:fast",               // tier, "provider/model#variant" or list of candidates
    "decisive": true,                   // new default in 2.0.0 (today false): the advisor resolves
    "roles": { "permissions": true, "hints": true, "ask": true, "learn": true },
    "feed": { "maxChars": 12000, "maxPermissionChars": 3000 },
    "context": { "maxTokens": 60000, "carryOverTokens": 4000 },
    "hints": { "minIntervalMinutes": 15, "maxPerSession": 5 },
    "ask": { "timeoutMs": 60000 },
    "learn": { "afterIdleMinutes": 10, "minUserTurns": 6, "minToolCalls": 12 },
    "librarian": { "model": "tier:fast", "nightly": "0 4 * * *" },
    "related": {
      "enabled": true,
      "conflictWindowMinutes": 30,
      "similarity": 0.8,                // only if there are embeddings
      "maxResults": 3,
      "groups": [["acme", "opencode-apex"]],   // projects that share the summary
      "extractors": [
        { "tool": "bf-easypanel*", "keys": ["projectName", "serviceName"], "mutates": ["*mutation*", "*destructive*"] }
      ]
    }
  }
}
```

- `tier:fast` requires moving tier resolution and the swarm's model maintenance from `swarm.ts` to
  `core/model-tiers.ts`; see "Model failures".

## Model failures

### Current situation (reviewed in the code on 2026-12-08)

- The only model maintenance is the swarm's, which is optional (`modules.swarm`; in the package's example
  configuration, `opencode-apex.jsonc`, it is off).
- With the swarm on, the advisor is left almost outside:
  - the swarm listens to `session.execution.failed` from all sessions without looking at the agent, so a quota
    or balance failure (`QUOTA_ERROR_TYPES`, or a 402) in an advisor session **does** block that provider; but
    the block only changes the models of the swarm's roles, and the advisor keeps its fixed model (`advisor.model`);
  - side effect: an advisor failure can make the swarm's roles change model;
  - resuming after a quota failure (`resumeRoot`) applies only to the root sessions of `build` and `plan`;
  - other failures (5xx, a model that no longer exists, a response without calling the tool) are detected by no one;
  - catalog review (`model.updated`) only looks at the candidates of the swarm's levels: if the advisor's model
    disappears from the catalog, nobody notices;
  - unchecked (phase 0, probably no problem because the bus is global): whether the swarm's `ctx.session.get` can
    read the advisor sessions in the temporary directory; if it fails, the error is only logged.
- When the advisor's model fails, apex waits the 10 s of the deadline, leaves the permission as it was (it reaches
  the person as a question) and notes it in the audit as "no advisor decision (timeout/error)". It does not
  remember the failure: with the provider down, every permission waits 10 s again.

### Design (phase 1)

1. **Tiers and maintenance outside the swarm** (`core/model-tiers.ts`): resolution of `tier:<level>`, catalog
   (`model.updated`), quota blocks with cooldown and the common state file (today `apex-swarm.json`), used by the
   swarm, the advisor and the librarian. `advisor.model` and `librarian.model` accept a tier or an ordered list of
   candidates. A provider without quota is out for everyone: the block that today is a side effect becomes
   intentional.
2. **The advisor watches its own sessions** (recognized with `isAdvisorSession`, and the librarian its own),
   without filtering by directory because they live in the temporary one:
   - quota or balance failure → block of the provider in the common state and switch of the advisor sessions to
     the next candidate with `ctx.session.switchModel`, as the swarm does with its roles;
   - model outside the catalog → next candidate at the next activation. Note (phase 0): requesting a non-existent
     model **gives no error**, OpenCode silently uses another; it is detected by comparing the requested model with
     the one used (`message.model`) or watching `model.updated`, never by waiting for a failure;
   - other failures (5xx, network, invalid response) → counted as consecutive failures.
3. **Circuit breaker**: after `failover.breakerAfterFailures` failures or consecutive exhausted deadlines, the
   advisor is skipped for `failover.breakerMinutes`:
   - permissions: reach the person immediately, without the 10 s wait;
   - query: `apex_advisor_ask` answers "advisor not available" instantly instead of running out its deadline;
   - hints and learning: postponed; the tree's queue is kept;
   - a single notice in the root session per trip ("the advisor does not respond: model X, error Y; permissions reach
     you directly for N min"), as a synthetic message without resuming the session;
   - when it expires, the next activation acts as a test: if it succeeds, the trip closes.
4. **Turn without answer = protocol failure**: if the advisor's turn ends well (`session.execution.succeeded`) without
   having called its tool (today `takeAdvisorAnswered` already distinguishes this and only leaves the session unread),
   it counts as a model failure for the circuit breaker. Several in a row with the same model → next candidate.
5. **Visibility**: `/advisor-stats` shows the model in use per role, failures by type, active blocks and whether the
   circuit breaker is open.

On a quota error, hints and learning are postponed until the cooldown ends instead of moving to an expensive model:
they are not urgent. Permissions move to the next candidate, and if there is none, to the person.

```jsonc
"advisor": {
  "model": ["tier:fast", "opencode/big-pickle"],   // candidates in order
  "failover": { "breakerAfterFailures": 3, "breakerMinutes": 10 }
}
```

## Default values

The maintainer wants `modules.swarm` to come on by default (decision of 2026-12-08).

`advisor.decisive` becomes **`true`** (delivered in 1.6.0; previously `false` in `core/config.ts` and `advisor.ts`;
decision of 2026-12-08, in this design's review): the advisor resolves `ask`s instead of only annotating the decision.
Without this, step 3 of the tour and the figure "permissions resolved without asking" would have nothing to show. The
1.6.0 update note in CHANGELOG says how to go back (`"advisor": { "decisive": false }`).

Where the `false` is today:

- `index.ts`: `validatedConfig.modules?.swarm ?? false`;
- the comment on `modules.swarm` in `core/config.ts` ("Off by default");
- the modules table and the `modules` example of `README.md`;
- `opencode-apex.jsonc` (`"swarm": false`) and `docs/SWARM.md`.

What changes for those who update without having `modules.swarm` in their configuration:

- `build` starts orchestrating and delegates to six subagents (explore, researcher, fixer, oracle, git-ops,
  observer), with their prompts and a model per level.
- `swarm.autoAllow` (default `true`) raises harmless calls from `ask` to `allow` by role: inspection commands, the web
  for researcher and oracle, edits inside the project for fixer, delegation for build. Fewer questions, but it changes
  what is asked without the person having requested it.
- Models: each level's candidates come from `DEFAULT_TIERS` (`opencode-go/…` and then the free ones). If none is in the
  person's catalog, the role stays with the session's model: it does not break, but it adds nothing.
- More sessions (the subagents) and therefore a different split of consumption.

It fits this design: with the swarm on, model maintenance is already active; and `core/model-tiers.ts` (phase 1) lets the
advisor and the librarian use it even if someone turns the swarm off.

To publish it:

- CHANGELOG under "Changed", with how to go back (`"modules": { "swarm": false }`).
- Notice on update, once, in the first root session: covered by the welcome tour (`docs/design/TOUR.md`, step
  "What changed").
- `swarm.autoAllow` stays `true` (decision of 2026-12-08): the notice and the tour explain it, with how to set it to `false`.
- Version **2.0.0**, together with the rest of this design and the tour.

## Phases

0. **Checks and measurement, without touching production**: phase 0 is **common to the four documents** and is
   consolidated in `docs/design/ROADMAP.md`, with the dependencies between phases.
1. **Base**: machine registry with the root ID as key; collector, filter, queue and cursor per tree; handling of
   `session.moved`; activity attached to permissions; configurable agent permissions; `core/model-tiers.ts` and model
   failures (candidates, blocks, circuit breaker, turn without answer); `modules.swarm` and `advisor.decisive` on by
   default; context ceiling (native compaction); `/advisor-stats`. Tests with injected dependencies, like
   `test/idle-compact.test.ts`.
2. **Hints, query and related sessions**: activation by new task and signals, `apex_advisor_hint`,
   `apex_advisor_ask`/`answer`, anti-noise limits; cards with footprint and summary (`apex_advisor_card`,
   `apex_session_card`), parallel clashes (`ask` from `considerRelated`, advisor.ts), forks (`fork` hook), parallel
   topics and background.
3. **Learning**: activation by inactivity, `apex_advisor_propose`, scanner, librarian, learned skills, registry and
   rollback.
4. **Nightly pass** and `/learn promote` (raising a learned skill to the config server).

## Risks

- **Permission latency**: the attached activity lengthens the turn. Mitigation: its own ceiling and at most one
  library search per decision.
- **Hint noise**: mitigation with a mandatory source, limits and measurement of how many are used.
- **Cost with many trees at once**: each advisor only works when activated; the `feed` and `context` ceilings bound
  each activation.
- **Instruction injection** from session content: activity marked as data, scanner and mandatory approval for untrusted
  inputs.
- **Cache through the `acp` gateway**: unchecked; it may invalidate the cost model.
- **Leakage between clients** through related sessions: mitigation with `related.groups` (outside the group, only title,
  project and date).
- **False clashes** or clashes that go unseen (resources that only appear inside a shell command): detection covers what
  the extractors know how to read, no more.

## Open questions

- If there are several OpenCode servers on the same machine, is one librarian per server enough or is one per machine needed?
- Per-person profile: whether `preference` notes in the library that the advisor uses when giving hints are enough, or whether
  a short profile is injected at the start of each session.
- Default thresholds (signals, hint interval, context ceiling, clash window), to be set with phase 0 data.
- Sessions from other machines: whether cards are published to a shared library, and which ones (only clashes on production
  resources, or summaries too).

## History

- **2026-12-08 (first version)**: `learn` module with the `apex-learner` agent that reviewed the session when it went inactive,
  its own store of skills and lessons, and preferences in Hindsight (a separate profile bank, in Honcho style). Phase 0 was
  to clean up Hindsight; it was done the same day (1.3.1, Haiku via the `acp` gateway, without consolidations or failing pages)
  and is no longer a requirement of this design.
- **2026-12-08 (this version)**: The maintainer drops tying learning to Hindsight; the library becomes any tool the agent is allowed to
  use. The advisor is taken as the base, with one advisor per tree and a single writer, and cost is controlled with
  event-based activation, input filtering and a context ceiling.
- **2026-12-08 (extension)**: machine session registry with a card per tree, parallel clash detection, parallel topics and
  background, and the rule of tying everything to the root session ID so that moving a session between projects breaks nothing.
- **2026-12-08 (model failures)**: it is checked that the swarm's model maintenance does not cover the advisor; candidates, shared
  blocks, circuit breaker and turn-without-answer detection are added to phase 1.
- **2026-12-08 (default values)**: The maintainer decides to turn `modules.swarm` on by default, with `swarm.autoAllow` `true`, and to
  publish all this design as 2.0.0 together with the welcome tour.
- **2026-12-08 (plan)**: the task list attached to the plan is added, in a separate document (`docs/design/PLAN.md`).
- **2026-12-08 (review)**: review pass against the code and the OpenCode 2.4.3 types. the maintainer's decisions: `advisor.decisive` to
  `true` by default and librarian approval through `/learn pending`. Corrections: collector with a single owner per process (the bus
  is global and there is one instance per location), priority of permissions over background work in the advisor session, clash
  brake as an `ask` in `considerRelated` (advisor.ts), not as an `apex_conflict` tool (implemented in 1.6.0), clashes are never
  re-decided by the advisor, context ceiling with native compaction (persists), guard rules for the library and the librarian,
  forks moved to phase 2 (`fork` hook), tour session excluded from watching, and common phase 0 in `docs/design/ROADMAP.md`.

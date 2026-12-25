# Swarm — build as an orchestrator, specialists on the right models

Each role's prompt can be replaced with the native `agents.<role>.system` or extended with `agents.<role>.promptAppend`. See [AGENT-DEFAULTS.md](AGENT-DEFAULTS.md).

With `modules.swarm` on, apex turns `build` into an orchestrator that delegates by default, and defines a small
team of subagents. Each agent gets a model tier and an effort level that fit its job: a mid model for the
orchestrator, cheap and fast models for searching, the strongest model for planning and review.

```jsonc
"modules": { "swarm": true }   // on by default since 1.6.0; false turns it off
```

## The team

| Agent | Mode | Tier | Use it for |
| --- | --- | --- | --- |
| `build` | primary | orchestrator | Plans, delegates, integrates and verifies. Does single-file changes itself. |
| `plan` | primary | deep | Turns a request into an executable plan. Does not change project files. |
| `explore` | subagent | fast | Finding code and mapping an area. Read-only; inspection commands only, no web. |
| `researcher` | subagent | specialist | Libraries, APIs, official docs, changelogs. Read-only; web and inspection commands. |
| `fixer` | subagent | specialist | Bounded edits it can be given a spec for: multi-file changes, refactors, tests, docs. |
| `oracle` | subagent | deep | Architecture, risky trade-offs, hard bugs, code and security review. Read-only; may run tests. |
| `git-ops` | subagent | fast | Commits, branches, PRs, CI and releases the user asked for. Editing files asks first. |
| `observer` | subagent | vision | Images, screenshots, PDFs, diagrams. Read-only; inspection commands only. |

OpenCode's `general` subagent is hidden: with fewer roles the orchestrator picks the right one more often.

The descriptions OpenCode shows the model when it picks a subagent are written as routing rules (when to use
it), not as job titles. That and the orchestrator's prompt are what make `build` delegate.

## Models

Each tier is a list of candidates written as `provider/model#variant`. apex uses the first one that is in
OpenCode's model catalog and drops a variant that model does not have. Free models come and go, and an agent
pointing at a model that no longer exists fails every request.

| Tier | Default candidates |
| --- | --- |
| `orchestrator` | `opencode-go/minimax-m4#medium`, `opencode-go/glm-5.4#low`, `opencode/seaglass-alpha-free#medium` |
| `fast` | `opencode-go/deepseek-v4.1-flash#low`, `opencode/deepseek-v4.1-flash-free#low`, `opencode/hy4-flash-free#none` |
| `specialist` | `opencode-go/deepseek-v4.1-flash#high`, `opencode/deepseek-v4.1-flash-free#high`, `opencode/seaglass-alpha-free#high` |
| `deep` | `opencode-go/qwen3.8-max#xhigh`, `opencode-go/glm-5.4#high`, `opencode/tidepool-alpha-free#high` |
| `vision` | `opencode-go/mimo-v2.6-flash`, `opencode/nemotron-3.5-super-vl-free#medium`, `opencode/hy4-flash-free#none` |

Override a tier, or one agent:

```jsonc
"swarm": {
  "tiers": {
    "deep": ["claude-acp/claude/opus#high", "opencode-go/qwen3.8-max#xhigh"]
  },
  "agents": {
    "fixer": { "model": "opencode-go/kimi-k3.1-pro#low" },
    "observer": { "disabled": true }
  }
}
```

The log shows the choice once the catalog loads: `[apex.swarm] modelos: build=… explore=…`. If no candidate of a
tier is left (not in the catalog, or blocked by quota), that agent keeps the session's model and a warning is logged.

### The compaction agent (`swarm.compactionAgent`, on by default since 2.5.0-beta.1)

OpenCode writes the summaries it decides on itself (automatic compaction, `/compact`) with an agent called `compaction`. With
`"swarm": { "compactionAgent": true }` that agent runs on the `fast` tier, only when nothing set a model for it: a model you gave
the `compaction` agent in OpenCode's config always wins, and the swarm replaces only a model it put there itself. It follows the
tier like any role (catalog check, quota failover). It is its own key (`false` restores 2.4) because `safeDefaults` is about
permissions, while this is a cost choice: a fast model reads the whole history at its full
price, and that summary no longer reads the session's prompt cache. It does not touch the held summaries of
[idle compact's hold mode](CONFIG.md#idle-compact), which always use the session's own model so that they share its cache.

### Keeping the tiers current

Models on OpenCode Go and Zen come and go. apex watches OpenCode's `model.updated` event (the catalog refreshes
about every 5 minutes) and asks the orchestrator to re-pick models when:

- a tier used by an active agent lost its first candidate (degraded), or
- tool-calling models appeared that were not there at the last review, at most once every `swarm.reviewDays`
  (default 7). The first catalog seen is the baseline and triggers nothing.

The request reaches `build` as agent instructions, not as a change to its system prompt, so open sessions keep
their prompt cache. `build` then loads the `apex-swarm-models` skill (registered only when swarm is on), which
says what each tier needs (price, effort, input). Following it, `build`:

1. reads the tiers and the catalog with `apex_swarm_models({ action: "status" })`;
2. probes new first choices with a short `explore` subagent run on that model;
3. saves the result with `apex_swarm_models({ action: "set", tiers, note })`.

`set` validates every candidate and variant against the catalog and refuses the whole call on any error. The
orchestrator changes models on its own and tells you in one line what changed. Subagents cannot call the tool.

Candidates are chained in this order, first available wins: **learned** (saved by the orchestrator) →
`swarm.tiers` from your config → apex's defaults. A model pinned for one agent under `swarm.agents.<id>.model` is
never touched. What was learned lives in `<XDG_STATE_HOME>/opencode/apex-swarm.json` (`swarm.stateFile` to move
it). Delete that file to start over.

```jsonc
"swarm": { "reviewDays": 14 }
```

### Quota failover

A provider that runs out of quota or balance fails every agent that uses it, and the catalog still lists its models.
When a session fails with one of OpenCode's quota errors, or with a 402 ("balance is empty"), apex takes that provider
out of rotation:

- The quota errors are `provider.quota`, `provider.go-limit`, `provider.free-limit`, `provider.budget-limit`,
  `provider.chatgpt-limit` and `provider.chatgpt-workspace-limit`, and any error with status 402 except
  `provider.model-budget-limit`. `provider.rate-limit` does not block: it is temporary. `provider.model-budget-limit`
  does not block either, even with status 402: it is the spend cap of one model, not of the provider.
- A failure in any session of any location blocks the provider for the whole swarm, since the state file is shared.
  The librarian's session is blocked on the provider of its model (the one it picked for that pass) by the swarm;
  with `modules.swarm: false` the advisor module blocks it instead. The advisor's session is always handled by the
  advisor. Each failure has one owner and blocks once.
- Maintenance also checks the advisor and the librarian candidates (`advisor.model`, `advisor.librarian.model`):
  a list whose first candidate is missing from the catalog is reported as degraded, the same test as the tiers. A
  temporary quota block is not: it ends by itself, and `status` still shows it (`first choice quota-blocked`).
- The provider stays out for `swarm.quotaCooldownMinutes` (60 by default), counted from the last quota error. A
  repeated quota error does not shorten a block that already lasts longer; it can only extend it. Other errors
  (transport, content filters, …) are ignored.
- Each agent whose candidate was on that provider moves to its next candidate from another provider. A pinned model
  (`swarm.agents.<id>.model`) is blocked like any other candidate. If every candidate of a tier is blocked, the role
  keeps the session's model and a warning is logged: `blocked or not in the catalog`.
- If `build` or `plan` is affected, its root session is resumed by the plugin (`swarm.resumeOnQuota`, on by default):
  it is switched to the role's new model, or to OpenCode's default model if the role's model is on the blocked
  provider too or the role has none and that provider is free, and woken with a message. The message asks for the
  quota maintenance only when the provider affects a tier; otherwise it only says to continue the task. Child
  sessions and archived sessions are never resumed, and each session is resumed at most once every 10 minutes.
- `build` then gets a **mandatory** note until the block is handled. Its order is: first re-launch the subagents that
  failed with a quota error and finish your task; then, before ending the turn, load the `apex-swarm-models` skill
  and follow its "Quota failover" section. That means proposing replacements and asking you with `question` before
  saving (skipped when every replacement comes from `swarm.fallbackProviders`; when the moves landed on real
  candidates, "keep the current fallback" is offered first), keeping the blocked provider's candidates first in each
  tier, and ending with one line to you.
- Blocks end by themselves. Within a minute of the end, the provider is back, and the tier lists put it first again,
  so the agents return to their usual models with no change.

The decision is taken by `build`, with you, in one of three ways:

- **Save replacements**: `set` saves them and marks the active blocks handled, so the note goes away. Keep the
  blocked provider's candidates first in each tier and the replacements after them, so it reverts by itself.
- **Decline, or keep the current fallback**: `apex_swarm_models({ action: "ack" })` marks the blocks handled without
  changing any model.
- **Provider back**: when the balance is back before the cooldown ends, lift the block:

```text
apex_swarm_models({ action: "unblock", provider: "opencode-go" })
```

`status` lists the blocked providers with their end time, whether each is `handled`, `waiting for a decision`, or
`no tier affected` (no tier uses it, so nothing needs a decision), and the `fallback providers` that need no question. Blocks and their handled flag are kept in the state file with the
learned tiers (`blocked`, a provider → epoch ms map, and `handled`, a list of providers).

Each location runs its own plugin instance, and they share that file. Every write re-reads it first: a `set` only
overwrites the tiers it names, blocks keep the later expiry per provider, and handled flags stay. Blocks written by
another instance are picked up on each `model.updated` and once a minute, and the file wins: an `unblock` or `ack` in
one instance holds in the others too. The 10-minute resume limit is kept in memory, so each instance counts its own.

```jsonc
"swarm": {
  "quotaCooldownMinutes": 30,
  "fallbackProviders": ["claude-acp"],
  "resumeOnQuota": true
}
```

## Permissions

Each role has a policy of rules with an action and a resource, written like [guard](GUARD.md) rules and matched
the same way: per resource the last matching rule wins, and across resources the strictest result wins. The
policies live in `core/swarm-policy.ts` and are applied in a `permission.evaluate` hook, not as rules on the
agent, because OpenCode adds your global `permissions` after a plugin's agent rules and a global `edit: allow`
would undo them.

The hook works both ways:

- **Tightens** what a role must not do, with a message telling the model to ask the orchestrator instead.
- **Lifts `ask` to `allow`** for what is harmless and part of the role's job, so the swarm does not stop to ask
  about a `git log` (`swarm.autoAllow`, on by default). A lift needs a rule that covers every resource of the call:
  `git log && rm -rf x` is not lifted. A shell command OpenCode could not split, or one with a `>` redirection to a file, is
  never lifted (`2>&1` and `>/dev/null` do not count). For read-only roles every command of a chain must be an
  inspection command, and `find` with `-delete`, `-exec` or `-fprint` is denied.
- A `deny` is never lowered. A `deny` in your config does not even reach the hook.

| Role | Without asking | Denied (asks the orchestrator instead) |
| --- | --- | --- |
| `build` | read, glob, grep, skills, todos, `subagent`, `apex_swarm_models`, inspection commands, project checks | — (force-push, `reset --hard`, `clean`, `rebase`… go back to **ask** even if your config allows them) |
| `plan` | read, glob, grep, skills, todos, `subagent`, inspection commands | edits outside its plan folders (`~/.opencode/plan` and, with `plan.projectDir`, `<project>/.opencode/plan`) |
| `explore` | read, glob, grep, skills, inspection commands | edits, other shell commands, redirections, web (that is `researcher`'s lane) |
| `researcher` | as `explore`, plus web and package-registry queries (`npm view`, `pip show`…) | edits, other shell commands |
| `observer` | as `explore` | edits, other shell commands, redirections, web |
| `oracle` | as `explore`, plus web and project checks (tests, typecheck, lint) | edits, other shell commands (`sed -i` included); web with `strictLanes` |
| `fixer` | edits inside the project, inspection commands, project checks | git that changes the repository (`commit`, `push`, `checkout`…) and publishing (`npm publish`…): that is `git-ops`' lane; web |
| `git-ops` | inspection commands, read-only `gh` (`pr view`, `run list`, `pr checks`…) | file edits (`fixer`'s lane), web; with `strictLanes`, any shell command other than `git`, `gh`, package-registry queries and inspection (destructive git **asks**) |

Every subagent is denied `subagent` (no nesting), `question` (it does not ask the user directly) and
`apex_swarm_models`. Inspection commands are read-only ones such as `git log/show/diff/blame/status`, `rg`, `grep`,
`ls`, `cat`, `head`, `wc`, `jq`; the full lists are in `core/swarm-policy.ts`. Anything not covered keeps the effect
your config and OpenCode gave it.

Order of the hooks: swarm → [guard](GUARD.md) → [advisor](ADVISOR.md). The guard comes after the swarm, so your
explicit `guard.agents` rules have the last word over these defaults, either way. With the guard on, the swarm's
decisions also show up in `apex_guard_report`, with the rule labelled `swarm: …`.

```jsonc
"swarm": { "autoAllow": false }   // only tighten, never lift
```

`swarm.strictLanes` (default `false`) tightens two lanes further: `oracle` loses the web, so external research goes
through `researcher`, and the `git-ops` shell is limited to `git`, `gh`, package-registry queries and inspection
commands. Force-push, `reset --hard`, `clean`, `rebase` and the other destructive git commands still ask.

```jsonc
"swarm": { "strictLanes": true }
```

### Safe defaults (`swarm.safeDefaults`, opt-in in 2.4.8, on by default since 2.5.0-beta.1)

The permissions a careful person tunes by hand in `opencode.json`, shipped with the plugin. Off by default in 2.4.8 (it
comes on by default in 2.5.0). One switch, **global config only**: a repository's config can neither turn it on nor off.

```jsonc
"swarm": { "safeDefaults": true }
```

For every swarm agent (the roles in the table above) it only ever raises `allow` to `ask`; it never lowers a rule, and a
`deny` or `ask` of yours is left as it is:

| What | Asks | Free |
| --- | --- | --- |
| `external_directory` | any path outside the project | OpenCode's temp dir (`<tmp>/opencode`, [core/temp-access.ts](../core/temp-access.ts)) |
| Shell | `rm -rf`/`-fr`/`-r`/`-R`, `sudo`, `chmod -R`, `chown`, `dd`, `mkfs`, `git push --force`, `reset --hard`, `clean`, `rebase`, `branch -D`…, `npm`/`pnpm`/`yarn`/`bun publish`, `docker system prune`, `kill`, `pkill`, and a **download run by an interpreter** | everything else, as before |
| MCP tool | one whose name has a writing verb (`send`, `create`, `update`, `delete`, `edit`, `archive`, `move`, `set`, `mark`, `invite`…), or no known verb | one with only reading verbs (`get`, `list`, `search`, `read`, `find`, `fetch`, `view`, `describe`, `status`…) |

How the cases are seen:

- **Compound commands.** OpenCode's scanner splits a command line into one resource per command: `a && rm -rf b` reaches the
  rules as `a` and `rm -rf b`, so the destructive pattern matches. `FOO=1 rm -rf x`, `nohup`, `xargs`, `time` and the body of
  `sh -c '…'` are looked through; `echo $(rm -rf x)` yields the inner command as its own resource.
- **`curl x | sh` cannot be matched by a pattern**: a pipeline is split too, so `curl * | *` never sees the pipe (`curl x` and `sh`
  arrive as two resources). The call as a whole is checked instead: a downloader (`curl`, `wget`) plus an interpreter that reads
  stdin (`sh`, `bash`, `zsh`, `python -`, `node`…) in the same call asks, and so does `eval "$(curl …)"` or `bash <(curl …)`.
  `curl x; sh` asks too (the cautious side). A plain `curl url` or `bash script.sh` is free.
- **MCP tools.** The tool's annotation (`readOnlyHint`, `destructiveHint`) is not given to plugins (OpenCode reads
  `readOnlyHint` only to mark a tool idempotent for Code Mode, and `idempotentHint` sets that too), so the verb decides, and a writing
  verb anywhere in the name wins (`mark_read` writes). The permission action is `<server>_<tool>` with resource `*`; a call from
  inside Code Mode (`tools.server.tool` in `execute`) asks for exactly the same, so both are covered. apex's own MCP servers
  (`apex`, `ast-grep`, `credential-use`) are left to you.
- **Your rule wins.** A rule you wrote in your global OpenCode config (`opencode.json`, `OPENCODE_CONFIG`,
  `OPENCODE_CONFIG_CONTENT`, the managed config) that is aimed at the thing (`"rm -rf node_modules": "allow"`,
  `beeper_send_message: "allow"`, `docs_*: "allow"`, `external_directory: {"/home/me/shared/**": "allow"}`) beats the default, for
  `allow`, `ask` and `deny` alike. A blanket `shell: allow` or `"*": allow` does not count: tempering that is what the switch is
  for. A repository's `opencode.json` never counts. Not seen: approvals saved with "Allow always" (they ask again) and the
  frontmatter of `agents/*.md`.
- An `ask` goes to the [advisor](ADVISOR.md) first, as always, and to you when it does not decide. With `advisor.actions` set (see
  below) the advisor only judges those actions, so an MCP ask goes straight to you.

The switch also fills in, **only for the keys you did not set**: `swarm.strictLanes` counts as `true` (unless your own global
config says `false`), and `advisor.timeoutMs` 45000, `advisor.conversationMessages` 5, `advisor.actions`
`["shell", "execute", "write", "edit", "external_directory"]`.

`/apex-swarm permissions [agent]` prints, per agent, the effect of sample calls and which layer decides (your rule, the role lane,
an apex safe default, the temp dir).

## When a subagent needs something

A subagent never asks the user or another agent, and never works around a denied call. When it cannot finish
well without something outside its lane, it does what it can and ends its turn with a `NEEDS` block:

```text
NEEDS
kind: research | user | permission | scope
question: <one precise question>
unblocks: <what it will do with the answer>
done so far: <what it already found or changed>
```

`build` acts as a proxy. It evaluates the request, gets the answer from whoever owns it, checks and trims it,
and sends it to the **same session** of the waiting child (the `subagent` tool with its `sessionID`), which then
continues with its whole history. Two examples:

- `explore` needs to know what a function of an external library does. It stops with `kind: research`; `build`
  sends the question to `researcher` (or reuses an open researcher session), checks the answer, and forwards
  the useful part to the `explore` session.
- `oracle` finds a contradiction in the request. It stops with `kind: user` and both readings; `build` asks you
  with `question`, then passes your decision to the `oracle` session.

## Tuning a lane

When a child's report shows gaps, `build` raises its effort or moves it to a stronger model and continues the
same session rather than starting a new one:

```text
apex_swarm_models({ action: "tune", sessionID: "ses_…", variant: "high" })
apex_swarm_models({ action: "tune", sessionID: "ses_…", model: "opencode-go/qwen3.8-max#xhigh" })
```

`tune` calls OpenCode's `session.switchModel` on that session only; the role's tier does not change. It refuses a
session that is not a child of the caller, a model that is not in the catalog, a variant the model does not have,
and a provider blocked by quota. It works the other way too, to lower the effort of a lane that is overkill.

## Prompts

- The prompts are in English, which cheap models follow more reliably. Each tells the model to reply and reason
  in the language the user writes in.
- `build` and `plan` share the house rules: concise output, dedicated tools before `shell`, read before you edit,
  verify before you claim, git only when asked.
- They also share three working habits, written without naming any product so they fit whatever the user has:
  - **Inherited knowledge**: before the first edit, look in the conversation, in any memory or journal tool
    (Hindsight, an MCP memory server, notes) and in the repository's own record (AGENTS.md, docs, CHANGELOG,
    `git log`). Apply recorded decisions as given, check status claims against the code, pass the relevant facts
    to subagents in the brief, and record durable findings and corrections afterwards.
  - **Skills before recall**: load the skill that covers an area even when the model thinks it knows how, unless
    it is sure to get it right first time, and name it in the brief when delegating.
  - **One turn ahead**: prepare what the user will likely ask next when it is cheap and reversible; offer, never
    do ahead of time, anything visible, paid or hard to undo; end with one line naming the next step.
- Subagents treat facts from memory as leads to verify, load the relevant skill, do not write to memory, and end
  their report with `Worth recording:` so `build` records what was verified.
- `build` also gets a short section on apex's own tools, listing only the modules that are on: events,
  endpoints, guard.
- `swarm.house` appends your own text to the end of the `build` and `plan` prompts, from apex's context hook, so it survives a native `system` replacement.

A definition of the same agent in your OpenCode config is applied after apex's and wins. Remove your own `build`,
`plan` and `explore` prompts when you turn this on, or keep them on purpose.

## Fan-out from Code Mode (`swarm.fanout`, opt-in in 2.4.13, on by default since 2.5.0-beta.1)

OpenCode's own `experimental.codemode_agents` lets a Code Mode script start subagents with `agent()` on any model, outside the
swarm's rules. apex keeps that flag out of the picture and offers its own tools, which go through the roles, the lanes, the
permissions and the quota. Everything below is **on** since 2.5.0-beta.1 (`swarm.fanout.enabled: false` turns it off; global config only: it spends
money and widens what runs), except `apex_llm`, which needs `swarm.fanout.llm.enabled: true` because it was never checked live.
While it is off no tool, skill or prompt changes.

```jsonc
"swarm": { "fanout": { "enabled": true } }
```

| Tool (callable as `tools.<name>` in `execute`) | What it does |
| :--- | :--- |
| `apex_agent({ role, prompt, schema?, label?, retries?, model? })` | Runs one subagent as a child session **of the caller** and waits for it. Result `{ result, sessionID, role, model, notice? }`: `result` is the child's final text, or, with `schema`, a value that matches it. |
| `apex_llm({ prompt, schema?, model? })` | One text generation, no tools and no session (`ctx.experimental.generate.text`). Fast tier unless `model`. The prompt goes through the redactor first (no redaction engine: nothing is sent). With `schema` the answer is parsed, checked and corrected once. |
| `apex_worker({ action, … })` | A child that keeps its context. `start { role, label?, model?, prompt? }` returns `worker`; `ask { worker, prompt, schema?, retries? }`; `stop { worker }` interrupts a running ask; `close { worker }`. |

`role` is a swarm subagent: `explore`, `researcher`, `fixer`, `oracle`, `git-ops`, `observer` (those that are not disabled).
Writers (`fixer`) run in parallel too: give each its own files. `build`, `plan` and custom agents are refused.

**Permissions and lanes.** The child is created like a native delegation: the role's own agent, model and permissions, and
nothing more. Before it exists, the call asks OpenCode for the `subagent` permission of the **caller's own session and agent**,
the same check the native `subagent` tool makes. So the swarm's lanes decide: `build` and `plan` may delegate, every subagent
role is denied (the script sees the lane's message and the subagent ends its turn with a NEEDS block), and your own `subagent`
rules apply on top. `experimental.subagent_depth` is honoured: a caller that already has that many ancestors is refused.

**Models.** `model` is any `provider/model#variant` of the catalogue (optionally `@speed`). If its provider is out of quota
the child runs on the role's own model instead and the result carries a `notice` that says so.

**Schemas.** With `schema` the child answers by calling `apex_return`, a tool only a child launched with a schema sees. An answer
that does not match goes back to the child with what to fix, up to `retries` times (default 1, at most 3). A child that ends
without calling it is reminded within the same budget; after that the call fails with the last errors.

**Limits** (per root session; `swarm.fanout.*`): `maxConcurrent` children at once (default 4), `maxPerHour` starts an hour
(30), `deadlineMinutes` per child (15). Over the concurrency limit a call waits (`overflow: "queue"`, the default, up to ten
minutes) or fails at once (`"fail"`); over the hourly cap it fails and says when the next slot opens. `apex_llm` has its own cap
(`llm.maxPerHour`, 60). A worker counts once toward the hourly cap, takes a slot only while an ask runs, and closes after
`workers.idleMinutes` (10) without an ask, when its caller's turn ended and did not come back in that time, and when the
plugin unloads. At most `maxConcurrent` workers are open per session.

**No orphans.** A call that is aborted (the script stopped, the turn interrupted, the person pressing stop on the call) stops
its child; so does the caller's session being stopped or deleted, the child's deadline, and unloading the plugin. A worker
whose ask ends by abort, deadline or failure is closed.

**Plan.** A prompt that starts with `[step N]` ties the child to that step like a native delegation; without the mark the call is
linked to the step apex would pick and `[step N]` is written in. Fan-out children carry `metadata.apexFanout`, so the stuck watcher
never flags them as "idle without a report" (they do not send the native subagent report).

The skill `apex-fanout` (loaded only with the fan-out on) tells the model when to fan out, when not to, and the cost.

## Delivered means reported (2.4.13)

With OpenCode's `experimental.subagent_join` a child's `session.execution.succeeded` comes **before** its report: the report
waits for the child's background jobs, and the child runs again when one ends (seen on 2.6.7: succeeded at 10 s, report at
64 s). With that flag on, `plan` marks a step delivered when the report reaches the parent's inbox
(`metadata.source: "subagent"`), a report with NEEDS blocks it instead, and a child that never reports closes its step after
ten minutes. Flag off: the step is delivered when the child's run ends, as before. apex reads the flag from `OPENCODE_FLAGS`
and the config documents of `GET /api/config`.

## Speeds and promotions (2.4.13)

A swarm model accepts `provider/model#variant@speed`: with `experimental.model_speeds` on, OpenCode lists the service tiers
of a model as models of their own (`gpt-5.5-fast`). `@fast` picks `<id>-fast` when the catalogue has it, and the base model
otherwise (one log line). With `experimental.model_promotions` on, a model priced below its regular price for a while carries
`promotion { factor, until }`; `apex_swarm_models status` shows it on the card and the tier line, and a model of a tier whose
promotion is about to end (3 days) or has ended is flagged once through the proposal channel. apex never changes a model by
itself because of a promotion.

## Checking it

`opencode api agent.list` shows each agent's model, variant and prompt. To see whether `build` delegates, look at
the sessions: a delegated lane is a child session with its own agent and model.

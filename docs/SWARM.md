# Swarm — build as an orchestrator, specialists on the right models

With `modules.swarm` on, apex turns `build` into an orchestrator that delegates by default, and defines a small
team of subagents. Each agent gets a model tier and an effort level that fit its job: a mid model for the
orchestrator, cheap and fast models for searching, the strongest model for planning and review.

```jsonc
"modules": { "swarm": true }   // off by default
```

## The team

| Agent | Mode | Tier | Use it for |
| --- | --- | --- | --- |
| `build` | primary | orchestrator | Plans, delegates, integrates and verifies. Does single-file changes itself. |
| `plan` | primary | deep | Turns a request into an executable plan. Does not change project files. |
| `explore` | subagent | fast | Finding code and mapping an area. Read-only, no `shell`. |
| `researcher` | subagent | specialist | Libraries, APIs, official docs, changelogs. Read-only, no `shell`. |
| `fixer` | subagent | specialist | Bounded edits it can be given a spec for: multi-file changes, refactors, tests, docs. |
| `oracle` | subagent | deep | Architecture, risky trade-offs, hard bugs, code and security review. Read-only. |
| `git-ops` | subagent | fast | Commits, branches, PRs, CI and releases the user asked for. Editing files asks first. |
| `observer` | subagent | vision | Images, screenshots, PDFs, diagrams. Read-only, no `shell`. |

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

Each role's limits are applied in a `permission.evaluate` hook, not as rules on the agent, because OpenCode adds
your global `permissions` after a plugin's agent rules and a global `edit: allow` would undo them. The hook only
tightens (allow → ask → deny); it never opens anything your config denies.

- Read-only roles cannot use `edit`, `write` or `patch`. `explore`, `researcher` and `observer` cannot use `shell`
  either, since `sed -i` edits just as well.
- No subagent launches other subagents.
- `git-ops` asks before editing files.

## Prompts

- The prompts are in English, which cheap models follow more reliably. Each tells the model to reply and reason
  in the language the user writes in.
- `build` and `plan` share the house rules: concise output, dedicated tools before `shell`, read before you edit,
  verify before you claim, git only when asked.
- `build` also gets a short section on apex's own tools, listing only the modules that are on: events,
  endpoints, guard.
- `swarm.house` appends your own text to the end of the `build` and `plan` prompts.

A definition of the same agent in your OpenCode config is applied after apex's and wins. Remove your own `build`,
`plan` and `explore` prompts when you turn this on, or keep them on purpose.

## Checking it

`opencode api agent.list` shows each agent's model, variant and prompt. To see whether `build` delegates, look at
the sessions: a delegated lane is a child session with its own agent and model.

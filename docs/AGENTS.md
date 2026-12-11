# apex agents — defaults you can replace or extend

apex defines four kinds of agent: `apex-librarian` (learning), `apex-advisor` (permission decisions),
the swarm roles (`build`, `plan`, `explore`, …) and an internal deny-all runner. Their prompts, models
and permissions ship as optimal defaults. You keep control: replace the prompt, append to it, or add
permission rules. Nothing is locked.

## Prompt precedence (per agent)

1. Native `agents.<id>.system` in opencode.json. OpenCode applies it after apex's hook, so it always wins.
2. apex `agents.<id>.prompt` in `opencode-apex.jsonc`, if not empty. It replaces apex's default prompt.
3. apex's default prompt.
4. apex `agents.<id>.promptAppend`, added at the end with a blank line.

```jsonc
// opencode-apex.jsonc
"agents": {
  "apex-librarian": { "promptAppend": "Extra house rule for the wiki." },
  "apex-advisor": { "prompt": "Full replacement advisor prompt." },
  "build": { "promptAppend": "Always answer in English." }
}
```

Unknown keys inside `agents.<id>` are dropped. Only `prompt` and `promptAppend` are read. Swarm roles:
`promptAppend` goes after `swarm.house` (`composeRoleSystem` in `swarm.ts`).

## Per agent

| Agent | Default prompt does | Replace / append | Permissions |
|---|---|---|---|
| `apex-librarian` | Decides learning proposals: create, update, discard. Read-only on the wiki. | `agents.apex-librarian.prompt` / `.promptAppend` | apex base first, then your native rules. |
| `apex-advisor` | Judges permission requests of other sessions: allow or deny. | `agents.apex-advisor.prompt` / `.promptAppend`. `advisor.system` still works and is replaced by `prompt`. | Same. |
| swarm roles | Role instructions per agent (`build` and `plan` also get the tool rules and `swarm.house`). | `agents.<role>.prompt` / `.promptAppend`. `promptAppend` goes after `swarm.house`. | Same. |

## Permission merge

apex's rules come first. Your native `agents.<id>.permissions` rules are appended after them. OpenCode
uses the last matching rule, so your rules can override anything apex sets.

## Hidden agents: how an `ask` is decided

`apex-librarian` and `apex-advisor` run in hidden sessions. Nobody can answer an `ask` there, so apex
decides every `ask` they get (`core/hidden-agent.ts`, `permission.evaluate` hook):

- A `deny` from a guard rule is never touched. A forced `ask` (an explicit guard rule, `core/forced-ask.ts`)
  always resolves to `deny`, even if the allowlist would cover it.
- The request matches that agent's apex allowlist → `allow`. The librarian's list is `execute`, its
  decision tools, and `read`/`glob`/`grep`/`list`/`external_directory` under the wiki root. The advisor's
  list is `execute` and its decision and answer tools.
- Anything else → `deny`.
- Every decision is logged with its reason (`[apex.hidden] …`).

So: `allow` grants, `deny` blocks, and `ask` means "apex decides". A user `allow` reaches the hook as
`allow` and is left alone. A user `deny` never reaches the hook. The hook works with `modules.guard`
off. With the guard on, guard rules run first, and the hook only touches what is still `ask`.

## Toolset mode: strip or zen-safe

Each hidden agent has a mode:

- `strip` (default, cheapest): `*` deny, then apex's allows. Native tools outside the allows leave the toolset.
- `zen-safe`: `*` deny, then every native tool as an `ask`, then apex's allows. No native tool is denied in
  config, so the free OpenCode Zen tier still accepts the agent. The hook above decides each `ask`.
  Used when a free OpenCode Zen model (provider `opencode`, input and output cost 0 in the catalog) runs
  the agent.

The mode follows the model the hidden session ACTUALLY runs on:

- **Advisor.** The advisor's sessions change model with `switchModel` (`applyAdvisorModel`). apex records
  the requested model BEFORE switching and sets the mode first, so a free Zen model gets `zen-safe`
  before its first prompt. If the switch fails, the record is undone. With several advisor sessions,
  `zen-safe` wins while any of them runs a free Zen model. The mode goes back to `strip` once none does.
  A session's record is renewed on every request, removed when its advisor session rotates or is deleted
  (then the mode is reconciled), and dropped after 30 minutes without a request as a backstop.
- **Librarian.** It never switches model (no fallback in `learn`), so it runs on its agent's effective
  model: the `model` option of apex, or a native `agents.apex-librarian.model`.

A mode change rewrites the agent's permissions and calls `ctx.agent.reload()`, once per plugin instance.
No change, no reload. A Zen model with no known price, or a model outside the catalog, stays in `strip`.

Cost of `zen-safe`: it puts the native tool schemas back in the toolset. Measured on OpenCode 2.4.5: the 28
native tools come to about 28k characters of tool schema and description (roughly 7k tokens, chars/4).
`zen-safe` adds about 25 of them (about 25k characters, roughly 6k tokens) per model call. The `strip`
default adds none of it. The native tool list is a constant (`core/native-tools.ts`); a warning is logged
when OpenCode stops listing one of them.

## Reading the effective agent once

On the first session ensure of each instance, apex reads the agent with `ctx.agent.get` (after the native
merge): the effective `system` (its prompt fingerprint) and `model` (its toolset mode), plus the model
catalog. Later ensures use that cached result, so the hot path makes no calls. A native edit is seen when
the server restarts, as with any opencode.json change.

Measured on OpenCode 2.4.5 without any `agents` config: `ctx.agent.get("apex-librarian").system` is apex's
composed prompt. See the CHANGELOG for the one-time session rotation this causes on upgrade.

## Model pinning

A native `model` in `agents.<id>` (opencode.json) is the user's pin. It wins over apex's model, including
the swarm's failover: apex still switches a role's model, but a pinned native model keeps the user's
choice. This is deliberate user control.

## Session rotation

The librarian and advisor sessions rotate when the EFFECTIVE system prompt changes (see the reading above).
The fingerprint is a short hash of that text. A native `agents.<id>.system` edit rotates them at restart.

## Not yet done

- Swarm roles do not use the hidden-agent hook or the toolset modes (they are not hidden).
- An advisor session that never goes through `applyAdvisorModel` (none today) would not be counted.

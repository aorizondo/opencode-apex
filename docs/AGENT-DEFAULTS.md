# apex agents — defaults you can replace or extend

apex defines four kinds of agent: `apex-librarian` (learning), `apex-advisor` (permission decisions),
the swarm roles (`build`, `plan`, `explore`, …) and an internal deny-all runner. Their prompts, models
and permissions ship as optimal defaults. You keep control: replace the prompt, append to it, or add
permission rules. Nothing is locked.

Since 2.5.0-beta.1 the careful permissions come with the plugin (`swarm.safeDefaults`, on by default): swarm agents ask before
`external_directory`, destructive shell commands and MCP tools that write, and the advisor decides. A rule of yours aimed at the
thing (`"rm -rf node_modules": "allow"`) wins; `"swarm": { "safeDefaults": false }` restores 2.4. See [SWARM.md](SWARM.md).

## Replace a prompt: OpenCode's `system`

Replacing an agent's prompt is OpenCode's job. In `opencode.json`, set the agent's native `system`:

```jsonc
// opencode.json
"agents": {
  "build": { "system": "Your complete build prompt. apex's rules are not added." }
}
```

OpenCode V1's `prompt` is still accepted: OpenCode migrates it to `system`. A native `system` replaces the
prompt apex wrote for that agent, so apex's own rules for it (for example the tool rules and the plan list
rules of `build` and `plan`) go with it. That is user control.

## Append to a prompt: apex's `promptAppend`

Appending is apex's job, and it works with or without a native `system`. In `opencode-apex.jsonc`:

```jsonc
// opencode-apex.jsonc
"agents": {
  "apex-librarian": { "promptAppend": "Extra house rule for the wiki." },
  "apex-advisor": { "promptAppend": "Answer in English." },
  "build": { "promptAppend": "Always answer in English." }
}
```

apex adds the text as its own system part, at the END of the agent's system parts, from a `context` hook
(also `compaction` and `generate`). It is applied AFTER any `system`, so it survives a native replacement.
The text is fixed for the life of the process, so the prompt cache prefix stays the same from request to
request. Unknown keys inside `agents.<id>` are dropped. Only `promptAppend` is read.

Two more apex options exist for the advisor and the swarm, and they replace apex's own default prompt:
`advisor.system` (advisor) is the existing advisor replacement and stays as it was.

## Swarm house text

`swarm.house` is your house text. apex adds it as an append to `build` and `plan`, after any native
`system`, so it survives a replacement. For `build` and `plan` the order is: `swarm.house`, then
`agents.<id>.promptAppend`, each separated by a blank line. Subagents get no house text.

## Per agent

| Agent | Default prompt does | Replace | Append |
|---|---|---|---|
| `apex-librarian` | Decides learning proposals: create, update, discard. Read-only on the wiki. | native `agents.apex-librarian.system` | `agents.apex-librarian.promptAppend` |
| `apex-advisor` | Judges permission requests of other sessions: allow or deny. | native `agents.apex-advisor.system` (or `advisor.system`) | `agents.apex-advisor.promptAppend` |
| swarm roles | Role instructions. `build` and `plan` also get apex's tool rules and plan list rules. | native `agents.<role>.system` | `agents.<role>.promptAppend`, after `swarm.house` for `build` and `plan` |

## Permission merge

apex's rules come first. Your native `agents.<id>.permissions` rules are appended after them. OpenCode
uses the last matching rule, so your rules can override anything apex sets in OpenCode's own rule list.

With the guard in `enforce` mode (the default since 2.1), the hidden agents have one more layer: the guard's
built-in rules for `apex-advisor` and `apex-librarian` lower an incoming `allow` to `deny` for everything outside
their small allowlist. OpenCode also adds your GLOBAL top-level `permissions` rules to every agent after apex's, so
a global `shell: allow` or `edit: allow` would otherwise reach these agents. To widen a hidden agent you need a
`guard.agents.<id>` allow rule (see [GUARD.md](GUARD.md)): a native `agents.<id>.permissions` allow or a global
allow is not enough while the guard is on.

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

So: `allow` grants, `deny` blocks, and `ask` means "apex decides". With the guard off, a user `allow` reaches
the hook as `allow` and is left alone. With the guard on (enforce), the guard runs first and its built-in rules
lower an `allow` that is outside the agent's allowlist to `deny`, so a native or global allow does not widen a
hidden agent: write a `guard.agents.<id>` allow instead. A user `deny` never reaches the hook. The hook also
works with `modules.guard` off, and it only touches what is still `ask`.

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
An empty or failed model catalog is not cached, so the next reconcile reads it again.

Cost of `zen-safe`: it puts the native tool schemas back in the toolset. Measured on OpenCode 2.4.5: the 28
native tools come to about 28k characters of tool schema and description (roughly 7k tokens, chars/4).
`zen-safe` adds about 25 of them (about 25k characters, roughly 6k tokens) per model call. The `strip`
default adds none of it. The native tool list is a constant (`core/native-tools.ts`); a warning is logged
when OpenCode stops listing one of them.

## Reading the effective agent once

On the first session ensure of each instance, apex reads the agent with `ctx.agent.get` (after the native
merge): the effective `system` and `model`, plus the model catalog. Later ensures use that cached result, so
the hot path makes no calls. A native edit is seen when the server restarts, as with any opencode.json change.

Measured on OpenCode 2.4.5 without any `agents` config: `ctx.agent.get("apex-librarian").system` equals byte
for byte what apex writes. See the CHANGELOG for the one-time session rotation this causes on upgrade.

## Model pinning

A native `model` in `agents.<id>` (opencode.json) is the user's pin. It wins over apex's model, including
the swarm's failover: apex still switches a role's model, but a pinned native model keeps the user's
choice. This is deliberate user control.

## Session rotation

The librarian and advisor sessions rotate when the effective prompt changes. The effective prompt is the
`system` (native or apex's) followed by the `promptAppend` text, so an edit to either rotates the session.
A native `agents.<id>.system` edit rotates them at restart.

## Not yet done

- Swarm roles do not use the hidden-agent hook or the toolset modes (they are not hidden).
- An advisor session that never goes through `applyAdvisorModel` (none today) would not be counted.

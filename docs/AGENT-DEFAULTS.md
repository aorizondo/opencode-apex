# Agent defaults: prompts, models and permissions

apex adds agents to OpenCode: the swarm roles (`build`, `plan`, `explore`, `researcher`, `fixer`, `oracle`, `git-ops`,
`observer`) and hidden helpers (`apex-advisor`, `apex-librarian`, and a few internal ones such as `apex-runner` and the voice
call's `apex-call`). Their prompts, models and permissions ship with sensible defaults. This page shows how to replace a
prompt, append to it, or change its permissions. Nothing is locked.

## Turn it on or off

There is nothing to switch on for the prompts and models: the defaults apply once apex is installed. Only the careful swarm permissions are opt-in.

- Prompt text you add (`agents.<id>.promptAppend`, `swarm.house`) is **unset** by default.
- The careful permissions of the swarm agents come from `swarm.safeDefaults`, **off** by default. Turn it on with
  `"swarm": { "safeDefaults": true }`: swarm agents then ask before `external_directory`, destructive shell commands and MCP
  tools that write. It also fills advisor `timeoutMs` (45000), `conversationMessages` (5), `actions` and
  `swarm.strictLanes`, only for the keys you did not set. A rule of yours aimed at the thing (`"rm -rf node_modules": "allow"`)
  wins over it; a blanket `shell: allow` does not. The key is global-only (see
  [CONFIG.md](CONFIG.md#sensitive-keys-global-sources-only)). More in [SWARM.md](SWARM.md).

## Example

Append a rule to the advisor and a house rule to `build` and `plan` (apex settings):

```jsonc
{
  "agents": {
    "apex-advisor": { "promptAppend": "Answer in English." },
    "apex-librarian": { "promptAppend": "Keep wiki entries under five lines." }
  },
  "swarm": { "house": "Always run the tests before saying a task is done." }
}
```

To **replace** a prompt, use OpenCode's own `system` in `opencode.json`:

```jsonc
// opencode.json
{
  "agents": {
    "build": { "system": "Your complete build prompt. apex's rules are not added." }
  }
}
```

## Options

| Where | Key | What it does |
| --- | --- | --- |
| OpenCode | `agents.<id>.system` | Replaces the whole prompt. apex's own rules for that agent (for `build` and `plan`: the tool rules and the plan list rules) go with it. OpenCode V1's `prompt` is migrated to `system`. |
| OpenCode | `agents.<id>.model` | Pins the model. It wins over apex's model, including the swarm's failover. |
| OpenCode | `agents.<id>.permissions` | Your rules are appended after apex's. The last matching rule wins. |
| apex | `agents.<id>.promptAppend` | Text added at the end of the agent's system prompt. |
| apex | `swarm.house` | House text added to `build` and `plan` only. |
| apex | `advisor.system` | Replaces the advisor's prompt (same as the native `system`). |

Order of the appended text for `build` and `plan`: `swarm.house`, then the one-line wiki pointer (only when recall can deliver),
then `agents.<id>.promptAppend`, each separated by a blank line. Subagents get no house text. All keys:
[CONFIG.md](CONFIG.md#all-settings).

`promptAppend` goes in as its own system part, at the end, so it survives a native `system` replacement. It also applies to
compaction and title generation requests. The text is fixed for the life of the process, so the prompt cache prefix does not
change from request to request. Only `promptAppend` is read inside `agents.<id>` in apex settings; other keys are dropped.

## Limits

- **A rule that widens a hidden agent needs the guard.** The guard's built-in rules lower an incoming `allow` to `deny`
  for `apex-advisor` and `apex-librarian`, because OpenCode adds your global top-level `permissions` to every agent after
  apex's. A native `agents.<id>.permissions` allow or a global `shell: allow` does not widen them while the guard is on. Write
  a `guard.agents.<id>` allow rule. See [GUARD.md](GUARD.md#built-in-rules).
- **Replacing a prompt removes apex's rules for that agent.** That is your choice, but the agent may then ignore apex tools.
- **Prompt edits are seen after a restart.** apex reads the effective agent once per instance, as with any `opencode.json`
  change.
- **Changing the effective prompt rotates the helper sessions.** The advisor and librarian sessions are replaced when the
  `system` or the `promptAppend` text changes.
- **Swarm roles are not hidden agents.** They do not use the hidden-agent hook or the toolset modes below.
- **A pinned native `model` beats apex's model choice** for that agent.

## Permission merge

apex's rules come first. Your native `agents.<id>.permissions` rules are appended after them. OpenCode uses the last matching
rule, so your rules can override anything apex sets in OpenCode's own rule list. The guard adds one more layer for the hidden
agents, described in the first limit above.

## Hidden agents: how an `ask` is decided

`apex-librarian` and `apex-advisor` run in hidden sessions, where nobody can answer an `ask`. So apex decides every `ask` they
get, in the `permission.evaluate` hook:

- A `deny` from a guard rule is never touched. An `ask` forced by an explicit guard rule always resolves to `deny`.
- The request matches the agent's allowlist: `allow`. The librarian's list is `execute`, its decision tools, and
  `read`, `glob`, `grep`, `list`, `external_directory` under the wiki folder. The advisor's list is `execute` and its decision
  and answer tools.
- Anything else: `deny`.
- Every decision is logged with its reason (`[apex.hidden] …`).

A user `deny` never reaches the hook. With the guard in `enforce`, the guard runs first. The hook also works with
`modules.guard` off, and it only touches what is still `ask`.

## Toolset mode: strip or zen-safe

Each hidden agent has a mode:

- **`strip`** (default, cheapest): `*` deny, then apex's allows. Native tools outside the allows leave the toolset.
- **`zen-safe`**: `*` deny, then every native tool as an `ask`, then apex's allows. No native tool is denied in config, so the
  free OpenCode Zen models still accept the agent (see [GUARD.md](GUARD.md#why-not-just-write-deny-rules-in-the-config)).
  The hook above decides each `ask`.

The mode follows the model the hidden session actually runs on: `zen-safe` when it is a free Zen model (provider `opencode`,
input and output cost 0 in the catalog), otherwise `strip`. A model outside the catalog, or a Zen model with no known price,
stays in `strip`. With several advisor sessions, `zen-safe` wins while any of them runs a free Zen model. A note about a
session expires after 30 minutes without a request. The librarian never switches model, so it uses its agent's effective
model (apex's `model` option or a native `agents.apex-librarian.model`).

A mode change rewrites the agent's permissions and reloads agents once per plugin instance.

**Cost of `zen-safe`:** it puts the native tool schemas back. OpenCode lists 28 native tools; `zen-safe` adds about 25 of them,
about 25 000 characters (roughly 6 000 tokens) per model call. `strip` adds none. apex logs a warning when OpenCode stops listing
one of the tools it knows.

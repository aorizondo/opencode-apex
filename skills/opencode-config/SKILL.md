---
name: opencode-config
description: Edit opencode.json safely and use its advanced parts. Use before writing any OpenCode config file, because saving opencode.json reloads the config and every plugin at once in all open windows. Also for custom providers with typed models (speech, transcription, realtime), providers versus the old provider key, permission rule order, agents that override plugin agents, experimental flags and MCP servers. Complements OpenCode's built-in skill opencode.
---

# Advanced opencode.json

Checked against the OpenCode source at tag v2.7.0 (`packages/core/src`, `packages/schema/src`, `packages/cli/src`). Newer versions may differ: when a claim matters, check the live docs.

For the basics (file locations, CLI, `opencode mcp add`, plugins, the API, troubleshooting) load OpenCode's built-in skill `opencode` first. This skill only adds what it lacks. The schema is the live one at `https://opencode.ai/config.json`: no copy is shipped here, because a copy would go stale and `$schema` in the file already gives the editor and the person the real one. Keep `$schema` and never guess a field shape.

## Rule zero: a diff and a yes

Before any write to a config file, show the person the path and the exact before and after, and wait for an explicit yes in this conversation. No exception for small changes, one key or a comma. No answer is a no. Secrets only as `{env:NAME}` or `{file:PATH}`.

## A save reloads everything

Verified in `core/src/config.ts`, `config/watch.ts`, `plugin/supervisor.ts`, `plugin.ts`, `cli/src/server-process.ts`:

- The file watcher is **on by default**. It watches the global config directory, every project root up to the current directory, `.opencode/` folders, `$OPENCODE_CONFIG` and the files `{file:…}` reads. Only `opencode.json` and `opencode.jsonc` count (and the referenced files): other names in those folders trigger nothing. Off only when the server starts with `OPENCODE_FILEWATCHER_DISABLE`, `OPENCODE_DISABLE_FILEWATCHER` or `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER`.
- Each loaded project directory runs its own watcher, so a save to the **global** file reloads every project the service has loaded: every open window. A burst of writes is coalesced after 100 ms; a save whose parsed content is the same reloads nothing.
- On a change OpenCode reloads agents, commands, skills, MCP servers and plugins. Plugins are activated in order: the first one whose entry changed (its options are part of its identity) and **every plugin after it** are closed and set up again. A plugin that fails to load keeps the previous generation.
- A file that does not parse is **left out** of that reload (`rejected malformed JSON or JSONC document`): everything it defined, plugins included, disappears until the next valid save. A half-written file is an outage.
- A save does not rebuild the project instance, so sessions keep running. What a reload does interrupt is what lives inside a plugin: timers, open forms and approvals, the plugin's MCP stream, in-flight plugin tool calls. Daemons outside OpenCode (apex's daemon, tunnels, callbacks) survive. `opencode reload` is the heavier one: it rebuilds every cached instance.

So: **one atomic write with the final content**, never several small edits, only when no session is working (ask; your own turn counts, so make the write your last action of the turn), with a backup first and the syntax checked before writing. The commands and a dependency-free syntax checker: `references/write-config.md`. After the write, read the log for `configuration normalization diagnostic` lines (OpenCode drops invalid sections with a warning, it does not stop).

Files that are not watched, such as apex's `apex.jsonc`, need `opencode reload` (or `/reload` in the TUI) after a write.

## What the built-in skill lacks

Details and shapes in `references/advanced.md`. In short:

- **Providers.** The V2 key is `providers`. The old `provider` key still loads, but its models have no `type` or `package`, so a self-hosted speech or transcription model must be declared under `providers`. Model `type` values: `chat`, `decision`, `image`, `video`, `realtime`, `embedding`, `transcription`, `speech` (open-ended). A verified self-hosted speech example is in docs/CONFIG.md of the apex package, "Self-hosted speech as an OpenCode provider".
- **Permissions.** `permissions` is a list of `{action, resource, effect}` with effect `allow`, `deny` or `ask`. The **last matching rule wins**; no match means `ask`. Order matters: put the broad rule first and the exceptions after. The V1 `permission` object is migrated (`bash` becomes `shell`, `write` and `patch` become `edit`, `task` becomes `subagent`).
- **Agents.** `agents.<id>` merges field by field into an agent that already exists, plugin-defined ones included, because config agents are applied after package plugins. Fields you give replace (`model`, `system`, `description`, `mode`, `steps`, `color`, `hidden`); `request` headers and body merge; `permissions` are appended after the plugin's own, so on a clash yours win. `disabled: true` removes the agent. A `system` you write replaces the plugin's prompt: do not set it on a plugin agent unless that is the point.
- **Experimental flags.** `experimental.<flag>: true` or `OPENCODE_FLAGS=flag,-other`. Environment beats config; for config, OpenCode 2.7.0 reads each `experimental.<key>` from the highest-priority config that sets that key. Up to 2.6.x the highest-priority document with an `experimental` block supplied the whole block. Release builds keep flags off unless named; opt-in-only flags (`todo`, `model_speeds`) stay off even with `all`. `opencode_api` is no longer a flag in 2.7.0: it is a permission, always on. **A plugin cannot change a flag**: there is no flag handle in the plugin API and the HTTP route only reads. The only way is a write to `opencode.json`, which reloads, or the server's environment, which needs a restart.
- **MCP.** Servers live under `mcp.servers.<name>` with `type: "local"` (`command` as an array, `environment`, `cwd`) or `"remote"` (`url`, `headers`, `oauth`); also `disabled`, `timeout`, and `codemode` (tools through Code Mode, default true). Prefer `opencode mcp add` to create one (built-in skill). Header secrets: `{env:NAME}`.

# OpenCode flags

OpenCode has experimental flags (`experimental.*` in `opencode.json`). Some do work apex already does better, so they should be off; others add something useful that apex does not do. Apex can show you the difference, or set them for you. It is **off by default**, with one exception: the `machines` flag, which apex writes itself while the machines module is on ([the exception](#the-one-exception-machines)).

## Turn it on or off

`hostFlags.mode`, in your **global** config (a repository can never set it):

| Mode | What happens |
| --- | --- |
| `off` (default) | No flag is read or written, except `machines` ([the exception](#the-one-exception-machines)). `/apex-flags view` and `/apex-flags undo` still work; `apply` only says the mode is off. |
| `suggest` | Apex tells you once when a session goes idle that some flags could be set. It writes only when you run `/apex-flags apply`. |
| `manage` | Apex writes by itself when no session is working, at most one attempt every 10 minutes. |

The general [`autonomy`](AUTONOMY.md) never changes this mode: it writes your config file, so it needs its own key.

With `modules.ui` on, the key is on the settings page (group **Permissions and safety**).

## The one exception: machines

`machines` is the only flag apex writes whatever `hostFlags.mode` says. Apex writes `experimental.machines: true` into the global OpenCode config when all of these hold:

- the machines module is on (`modules.machines`, on by default);
- `OPENCODE_FLAGS` does not name `machines`, `-machines` or `all`;
- no config document (global, project, or any layer OpenCode reports) sets `experimental.machines`, and none sets `all_flags: true`;
- the OpenCode version is known and at least 2.7.0 (apex's minimum), and the flag exists in it (the table below says from which release each flag exists);
- the environment variable `CI` is not set, whatever its value (`CI=false` blocks the write too);
- you did not undo it with `/apex-flags undo`, and you did not delete the key apex wrote.

It writes once per OpenCode process, when no session is working, through the same safe writer as the other flags (a backup next to the file, comments kept). The key is recorded in the state file, so `/apex-flags undo` removes exactly that key, and after an undo apex never writes it again. Turning the module off removes apex's key at the next idle moment; a key you wrote is never touched. `/apex-flags apply` also sets it, when you run it. If the file cannot be written, apex says once which key to add by hand and does not retry in that process.

Apex refuses the write, and creates nothing, when the global `opencode.json` is missing or read-only, or when OpenCode loads its config from another file (the host reports its config paths). A symlinked `opencode.json` is written through its link.

When apex wrote it, apex tells you once: the file, the key, how to undo it (`/apex-flags undo`, or `modules.machines: false`), that apex's own machine tools appear within a few seconds, once OpenCode has reloaded its config, and that OpenCode's own machine tools and `cd` appear after you restart OpenCode.

## Commands

- `/apex-flags` (or `view`): a table with the flag, its value now, the recommended value, who set it (you, apex, the environment), what would happen and why.
- `/apex-flags apply`: writes every pending change in one go.
- `/apex-flags undo`: gives back exactly what apex wrote. Those flags stay undone, in `manage` mode too, until you run `/apex-flags apply`. Flags apex had not written yet (a new OpenCode version brings some) are not covered: for none at all, set the mode to `suggest` or `off`.

## Rules

- **Never over your own flags.** A flag you wrote stays, whatever its value; apex only reports the difference. Apex remembers what it wrote (each flag and its value) in `<state>/opencode/apex-host-flags.json`. Several OpenCode processes may share that file: they take turns. If you change one of those, it becomes yours. If you delete one, apex does not put it back.
- **`OPENCODE_FLAGS` wins.** A flag it names (`name`, `-name`, or `all` for flags that are not opt-in only) is not written.
- **Only flags your OpenCode knows.** Each flag has the first release that has it and the last one that lists it (`core/host-flags-table.ts`). With an unknown OpenCode version nothing is written. The published config schema rejects unknown keys in `experimental`, so a wrong key could make the config invalid.
- **Flags that are off in every release** unless named (`todo`, `model_speeds`; on 2.6.x also `idle_compaction`, `env_secrets`, `codemode_wait`) are not written as `false`: they are already off.
- **Off flags only while apex does the work.** `todo` follows the plan module; `compaction_jobs` and `idle_compaction` follow idle compaction; `home_memory` follows the memory tools (also when the memory lives in OpenCode's folder: if you turn it on yourself while `memory.store` is `opencode`, apex steps back from automatic writing and recall injection, and `/apex-flags` says so); `codemode_agents` follows the swarm. On OpenCode 2.6.x, `env_secrets` followed credential injection with strict redaction and `codemode_wait` the swarm. If that module is off (or failed to load), the flag is not touched. If apex had turned a flag off and the module is later switched off, apex removes its own line again.
- **Flags it never touches:** `portkey`, `location_idle_timeout`, `subagent_depth`. `bifrost` is never proposed: apex cannot tell reliably whether you use it.
- **Obsolete keys** you have in `experimental` (a flag your OpenCode no longer lists, or a deprecated key) are listed by `/apex-flags`. They are never deleted.

## The file

Only the **global** user file, `opencode.json` or `opencode.jsonc` in OpenCode's config folder. A repository's files are never written. With both files, the one that already has an `experimental` block; if both have one, `opencode.jsonc`, because OpenCode reads that block alone and ignores the other file's (apex does the same: a flag that is only in the ignored block counts as not set). That follows OpenCode up to 2.6.x; OpenCode 2.7.0 reads each `experimental.<key>` from the highest-priority config that sets that key. Without a block, the last that exists; else a new `opencode.json`. A symlink is followed to the real file. A file that does not parse, or an `experimental` that is not an object, is left untouched and apex says so.

One write per batch, with the same care as the settings page: comments and layout kept, a copy next to the file (`opencode.json.apex.bak`), a lock, a check that the file did not change meanwhile, and a read-back. OpenCode reloads its config when the file changes; with nothing to write apex does not write, so there is no loop. An automatic write waits while any session of the process works; one that has shown no activity (no step, no tool) for 30 minutes no longer counts as working.

Up to OpenCode 2.6.x, a project file with its own `experimental` block hides the one in the global file: OpenCode reads the block of the last config file that has one, as a whole. From 2.7.0 a project file hides only the keys it sets.

## Table

The recommendation lives in one file, `core/host-flags-table.ts`: value, short reason in English and Spanish, the apex module, `since` and `lastSeen`. On: `media_blob`, `model_speeds`, `session_asset`, `artifacts`, `full_codemode`, `codemode_repl`, `project_overlay`, `sqlite_fts`, `model_promotions`, `mcp_apps`, `console_watches`, `browser_stream_tunnel`, `rich_media`, `sidebar_multi_select`, `machines`. Off: `todo`, `home_memory`, `codemode_agents`. The table also keeps the rows of flags that OpenCode no longer has, each with its `lastSeen`: on, `codemode_shell_timeout`, `subagent_join` and `no_project` (last seen 2.6.7) and `identity_status` (2.6.6); off, `compaction_jobs` (2.6.7), `idle_compaction`, `env_secrets` and `codemode_wait` (2.6.6).

OpenCode 2.6.7 no longer has `idle_compaction`, `env_secrets`, `codemode_wait` and `identity_status` in its flag list. OpenCode 2.7.0 also drops `no_project`, `subagent_join`, `compaction_jobs` and `codemode_shell_timeout`. Apex does not write them on those versions. OpenCode 2.7.0 adds `tool_updates` and `side_threads`; apex does not propose them yet. A feature that became stable has no flag, so apex cannot turn it off from here.

Related: [CONFIG.md](CONFIG.md#hostflags-hostflags), [COMPAT.md](COMPAT.md).

# Settings page

Change any apex setting from a page inside OpenCode instead of editing JSON files. The Desktop app has a page under **Settings › Plugins › apex**. The TUI has `/apex-settings`. Both are built on the `settings.*` RPC described below.

## Turn it on or off

On by default. The Desktop page and the RPC come with `modules.ui` (default `true`). The TUI page also needs `workbench.enabled` (default `true`).

To turn it off, set `"modules": { "ui": false }` in the apex options of `opencode.json`. This also turns off the plan bar, live output, decision forms and credential dialogs, which share that module. Saving `opencode.json` reloads apex by itself (or run `opencode reload`).

If `modules.ui` is off, the page shows one notice saying so and loads nothing else. The page needs an open session to load.

## Example

On Desktop: open **Settings › Plugins › apex**, flip a switch or type a value, then press **Apply** in the bar that says "N changes ready". Nothing is written as you click: all changes go in one write.

Or call the RPC (`POST <server>/api/rpc/apex-ui/<method>?location[directory]=<dir>`, body `{"input": …}`). Read one setting in global scope, then set it:

```text
settings.get    {"scope": "global"}
settings.set    {"scope": "global", "changes": [{"path": "shell.liveOutput.autoOpen", "value": false}]}
settings.set    {"scope": "global", "changes": [{"path": "shell.liveOutput.autoOpen", "value": null}]}
```

The last call resets the key to its default (the key is removed from the file).

## Options

| Page element | What it does |
| --- | --- |
| Overview | Version, the file changes are written to (with a tick box to create it when no apex entry exists yet), the scope, how many settings differ from the default (with a switch that lists only those), warnings, and the modules as a grid of switches. |
| Autonomy | How much apex does on its own: one level, and below it each function with its value in force and where it comes from ([AUTONOMY.md](AUTONOMY.md)). |
| Scope | **Global** (all projects), **Project** (this repository's own config; shared with the team), **Personal** (your private file for this project). |
| Groups | Agents and models, Swarm, Machines, Permissions and safety, Permission advisor, Secrets, Memory and learning, Compaction, Plan, Voice and calls, Automations and tools, Live output, Stuck sessions, Interface and workbench, Retired and rarely used. Each shows the common keys first and the rest under **Advanced**. Machines holds the keys of the remote machines (the server address, providers, environments, worker, door and the confirmation before a destroy; [MACHINES.md](MACHINES.md)); the Machines panel's Setup view edits providers and environments without JSON. A group starts folded, and so does its Advanced part: press a header to open or fold it. Overview and Autonomy start open. |
| Rows | A short title, one sentence of help, the technical key, the default when changed, where the value comes from, and marks for restart, read-only and retired. |
| Search | Finds a key by title or help text and opens every group and Advanced part that has a match, without changing the folds you left: clearing the search brings them back. It draws at most 40 rows, then a line "N more: keep typing" counts the rest. |

The page follows the window language (Spanish for `es…`, English otherwise; [LANGUAGE.md](LANGUAGE.md) says how to fix one). Every key is documented in [CONFIG.md](CONFIG.md#all-settings). Where each layer lives and how they merge: [CONFIG.md](CONFIG.md#where-apex-reads-settings-from).

Warnings on the overview come from `settings.explain`: ignored keys, retired keys still set, repository settings that wait for your answer (`projectConfig.trust: "ask"`), an old `opencode-apex.jsonc`, and files changed since apex loaded.

## Limits

- **A write never installs apex.** In global scope it goes to the global `opencode.json(c)` entry of apex. When apex is loaded only from a project file, `OPENCODE_CONFIG_CONTENT` or managed config, the global scope is read-only with the reason (`no-entry`): use project scope. When no source has an entry at all, the first write asks for your OK to create one (`createEntry: true`).
- **Files you edit by hand are kept.** Each file is edited key by key: comments, formatting and other plugins' entries stay. A file that does not parse is never written. A write keeps one backup, `<file>.apex.bak`.
- **Sensitive keys ask first.** A change to a global-only key (`SENSITIVE_CONFIG_PATHS`) comes back `pending`: you confirm the diff within 120 seconds. Sensitive keys are read-only in project scope.
- **Secret keys take references only**: `redact.key`, `cred.kdbx.password`, `browser.headers`, `extras.mcp`, `extras.credentialUse.environment`, `extras.astGrep.environment` (and any key ending in `password`, `token` or `secret`). Write `env:NAME`, `{env:NAME}`, `${NAME}`, `file:PATH` or `{file:PATH}`, optionally after `Bearer `, `Basic ` or `Token `. A literal is refused (`literal-secret`). Values are never returned.
- **When a change applies.** Saving `opencode.json` reloads apex by itself. The personal file and repository `apex.jsonc` files are not watched: run `opencode reload`. Two keys, `modules.redact` and `modules.endpoints`, need `opencode service restart`; closing the window is not enough.
- The confirm step is a guard against a stray click, not a security boundary: anyone who holds the server password can call `settings.set` and `settings.confirm`.
- Long JSON values (`memory.sources`, `swarm.agents`) are editable in the page but easier in the file.
- The page cannot start a credential add or edit: those need the agent's session (see [CRED.md](CRED.md)).

## Reference: the RPC

All methods are in the `apex-ui` namespace. Replies are plain objects; failures are `{ error, code }`. Scope is `"global"` (default), `"project"` or `"personal"`.

| Method | Input | Reply |
| --- | --- | --- |
| `settings.schema` | `{}` | `{ entries, sections, watcher, files }`. Each entry: `path`, `section`, `type`, `values?`, `min?`, `max?`, `default`, `sensitive`, `secret`, `requiresRestart`, `description`. |
| `settings.get` | `{ scope? }` | `{ scope, autonomy, target, deprecated, watcher, version, entries[] }`. `autonomy`: `{ level, functions[] }`, each function with its value in force, `source` (`own`, `general`, `default`), `origin` and `on` ([AUTONOMY.md](AUTONOMY.md)). An entry adds `value`, `origin`, `file`, `readOnly`, `readOnlyReason`, `ignoredFrom`; `origin` is `autonomy` when the general level gives the value. `target.refused` makes every row read-only. |
| `settings.set` | `{ scope, createEntry?, changes: [{ path, key?, value }] }` | `{ status: "accepted" \| "pending", accepted, applies, pending }`. Free keys are validated and written after the reply. `value: null` resets. `key` edits one value of a record secret (a header, an environment variable). |
| `settings.confirm` | `{ pendingID, nonce }` | `{ status: "accepted", changed, applies }`. The nonce is returned only by `settings.set`, works once and expires after 120 s. Five wrong nonces drop the change. |
| `settings.cancel` | `{ pendingID }` | `{ status: "cancelled" }` |
| `settings.migrate` | `{ scope, createEntry? }` | `{ status, moved, dropped, refused, skipped, pending?, note? }`. Moves an old `opencode-apex.jsonc` (scopes `global`, `project`, `personal`, `project-file`) and renames it `.migrated`. See [CONFIG.md](CONFIG.md#moving-the-old-files). |
| `settings.explain` | `{}` | Every non-default setting with its layer, what was ignored and why. Read-only. |

`applies` is `"reload"` (apex reloads on save), `"command"` (run `opencode reload`; also when the file watcher is off) or `"restart"`. Errors of `settings.set`: `unknown`, `duplicate`, `empty`, `invalid`, `sensitive-project`, `literal-secret`, `unparsable`, `no-entry`, `no-project`, `create-entry`, `conflict`, `locked`, `verify`. A `conflict` means the file changed between plan and write: nothing was written. Events: `settings.changed`, `settings.conflict`, `settings.failed`, each with `{ scope, paths, code? }` (never values).

Pending changes live in `ctx.storage`, so a plugin reload keeps them. Without `modules.ui` every call fails with `rpc.unavailable`.

URL settings that may carry a token (`browser.cdpUrl`, `events.server.url`, `events.server.publicUrl`) are returned without query string, fragment or password. A literal token in them is refused.

### Other methods the page uses

| Method | Reply |
| --- | --- |
| `callbacks.list`, `callbacks.create`, `callbacks.delete` | Callback endpoints of the project, without secrets ([AUTOMATIONS.md](AUTOMATIONS.md)). |
| `cred.list` | Credential entries without values: name, kind, user name, `hasPassword`, URL without query. |

Credential values never pass through `settings.*`. Add, edit, remove and show go through the agent's `apex_cred_*` tools and the `cred.request`, `cred.claim`, `cred.submit`, `cred.cancel` flow: see [CRED.md](CRED.md).

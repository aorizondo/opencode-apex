# apex settings: RPC contract (2.1)

The settings backend for the Desktop settings page. The page is built against this document. All methods are
in the `apex-ui` namespace (`POST /api/rpc/apex-ui/<method>?location[directory]=<dir>`), registered in
`rpc-ui.ts` and answered by `core/settings-rpc.ts` (handlers in `ui.ts`). Those handlers are registered only
when `modules.ui` is on.

Code: `core/settings.ts` (service), `core/settings-schema.ts` (keys), `core/settings-jsonc.ts` (file edits),
`core/config.ts` (`readApexEntries`, `loadApexConfig`).

## Where settings live

Settings are the options of the apex plugin entry in OpenCode's config files:

- **Global scope**: the apex entry of the global `opencode.json(c)` (`<OpenCode global dir>`). Created there
  when no file has one.
- **Project scope**: the apex entry of the project's own `opencode.json(c)` or `.opencode/opencode.json(c)`.
  When none has one, a new `<project>/.opencode/opencode.jsonc` is created with the global entry's exact package
  string (`opencode-apex` by default).

Each file is edited key by key with jsonc-parser: comments, trailing commas, formatting and other plugins'
entries are kept. The `plugins` and legacy `plugin` forms are supported: `"pkg"`, `["pkg", {…}]` and
`{ "package": "pkg", "options": {…} }`. A bare string becomes an object entry with the same package.

### Precedence (B1)

OpenCode loads one plugin entry per config file and never merges options across files: a project entry with the
same package string replaces the global one wholesale, and a different string is a duplicate plugin
(`source.ts:141`, `supervisor.ts:43-49`, `supervisor.ts:88-91`, `supervisor.ts:111`). apex therefore reads the
apex entry of every file itself and merges them, lowest to highest:

1. `opencode-apex.jsonc` global (deprecated, still read)
2. global `opencode.json(c)` apex entry, then `OPENCODE_CONFIG`
3. project `opencode.json(c)` and `.opencode/opencode.json(c)` of each folder from the git root down to the project
   (no git root: the project folder only)
4. `OPENCODE_CONFIG_CONTENT`
5. managed config (the system config directory, read-only)
6. `<project>/.opencode/opencode-apex.jsonc` (deprecated, still read)

`ctx.options` is added as an extra untrusted layer only when no file entry equals it.

### Sensitive keys (B2)

Keys in `SENSITIVE_CONFIG_PATHS` (`core/config.ts`) count only from the trusted sources: 1, 2, 4, 5 and the
global `opencode.json`. A project file's sensitive value is ignored, with a warning. `settings.get` reports it in
`ignoredFrom`. Sensitive keys are read-only in project scope.

## Methods

All replies are plain objects. Failures are `{ error: string, code: string }`; nothing throws to the caller.
Scope is `"global"` (default) or `"project"`.

### `settings.schema` `{}`

→ `{ entries, sections, watcher: { enabled, applies }, files: { global, local } }`

`entries[]`: `{ path, section, type, values?, min?, max?, default, sensitive, secret, requiresRestart, description }`.
`type` is `boolean | number | string | enum | array | record | union`. `section` is the top-level block. There are
no values here: the page reads them with `settings.get`.

### `settings.get` `{ scope? }`

→ `{ scope, target: { file, pkg, exists, createIfMissing }, deprecated: { global, local }, watcher, entries[] }`

`entries[]` adds to the schema row:

| field | meaning |
| --- | --- |
| `value` | effective raw value as written (`${VAR}`, `{env:}` and `{file:}` are never resolved). Secrets: `"<redacted>"` with `redacted: true` |
| `origin` | `default`, `opencode.json (global)`, `project opencode.json`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`, `managed config`, `opencode-apex.jsonc (deprecated)` |
| `file` | the file the value comes from (absent for defaults) |
| `overriddenBy` | set when a deprecated file wins over another source: that file's path |
| `readOnly`, `readOnlyReason` | managed config, `OPENCODE_CONFIG_CONTENT`, sensitive keys in project scope |
| `ignoredFrom` | project files whose sensitive value was ignored |

### `settings.set` `{ scope, changes: [{ path, value }] }`

→ `{ status: "accepted" | "pending", accepted: string[], applies, pending }`

- Free keys are validated (zod) and written **after the reply** (the write may reload the plugin). An invalid
  value is refused before anything is queued.
- Sensitive keys are kept as a pending change. `pending` is `{ pendingID, nonce, expiresAt, changes[] }`, with
  `changes[]` as `{ path, from, to, sensitive, applies }`. Secrets show `<redacted>`. The **nonce is returned only
  in this reply**. It is stored only as a hash.
- `value: null` resets the key to its default (the key is removed from the file).
- Errors: `unknown`, `duplicate`, `empty`, `invalid` (zod issues, no values), `sensitive-project`, `unparsable`,
  `no-entry`, `conflict`, `locked`, `verify`.

### `settings.confirm` `{ pendingID, nonce }`

→ `{ status: "accepted", changed: string[], applies }`

The nonce works once: it is consumed before anything is written. It expires after 120 s (`pendingTtlMs`), and
five wrong nonces drop the pending change. Errors: `unknown` (also after use), `expired`, `nonce`.

### `settings.cancel` `{ pendingID }`

→ `{ status: "cancelled" }` or `{ error, code: "unknown" }`.

### `settings.migrate` `{ scope }`

→ `{ status: "accepted" | "pending", moved: string[], dropped: string[], pending?, note? }`

- `global`: `<OpenCode global dir>/opencode-apex.jsonc` moves into the global entry. Sensitive keys go through
  `pending` and the confirm flow. The old file is renamed to `opencode-apex.jsonc.migrated` after the write (after
  the confirm, for sensitive keys).
- `project`: `<project>/.opencode/opencode-apex.jsonc` moves into the project entry. Sensitive keys are dropped
  (`dropped`, with a note). The old file is renamed to `.migrated`.
- Unknown (obsolete) keys are dropped and listed in `dropped`.

### Events

`settings.changed`, `settings.conflict`, `settings.failed` with `{ scope, paths, code? }`. Never values, nonces or
pending IDs. `conflict` means the file changed between the plan and the write: nothing was written; read it again.

## Applying changes

No in-process hot apply. After a write the reply says `applies: "reload"`: the config watcher reloads apex on save.
When the watcher is off (`OPENCODE_FILEWATCHER_DISABLE` or `OPENCODE_DISABLE_FILEWATCHER` set; OpenCode
`server-process.ts:145`, `routes.ts:197`), it says `applies: "restart"`. Keys with `requiresRestart` (the
`modules`, `redact`, `cred`, `extras`, `events` and `browser` blocks) always say `restart`.

## Writes

- Exclusive lock `<file>.apex.lock` (`wx`, a few short retries, removed afterwards).
- The content hash of the text the plan was made from must still match, or the write is a `conflict`.
- The symlink is followed to its real path. The file mode is kept. A new file is created 0600.
- One backup, `<file>.apex.bak`, mode 0600, the previous text.
- Temp file in the same directory, then atomic rename. The result is read back and must equal what was written.
- A file that does not parse is never written. Before writing, the edited file must parse with zero errors, nothing
  outside the apex entry may change, and the options must validate.

## Credentials and callbacks

These are not settings and their values never pass through `settings.*`.

| method | request | reply |
| --- | --- | --- |
| `callbacks.list` | `{}` | `{ callbacks: CallbackInfo[] }` (no secrets) |
| `callbacks.create` | `{ name, verify?, header?, encoding?, tokenIn?, public?, ttlDays? }` | the daemon's create reply: id, name, url, `secretFile` path. `secret` is refused with `code: "secret"` |
| `callbacks.delete` | `{ idOrName }` | `{ deleted }` |
| `cred.list` | `{}` | `{ entries: [publicEntry] }`: name, kind, username, `hasPassword`, URL without query. No values |

Credential **add, edit and remove** are not in this contract. They run through the `cred.request` form flow (change
3): the values are typed into the apex form and never reach the page.

## Two-step confirm is UX, not a security boundary (B3)

The pending and nonce flow only stops a stray click. Anyone who holds the server password can call `settings.set`
and `settings.confirm`, and the confirm answer travels over the same RPC. The real boundary is the shell
permission policy: commands that call the local server or change protected files are asked to the person
(control-plane rules, change 5b, postponed to a later release). Do not describe the confirm step as protection
against an agent or another local process.

## Pending changes and reloads

Pending changes live in `ctx.storage` under `apex:settings:pending`, not in memory: a plugin reload (which a
config save causes) keeps them. The nonce is stored only as a SHA-256 hash.

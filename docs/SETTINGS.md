# apex settings: RPC contract (2.1)

The settings backend for the Desktop settings page. The page is built against this document. All methods are
in the `apex-ui` namespace (`POST /api/rpc/apex-ui/<method>?location[directory]=<dir>`), registered in
`rpc-ui.ts` and answered by `core/settings-rpc.ts` (handlers in `ui.ts`). Those handlers are registered only
when `modules.ui` is on.

Code: `core/settings.ts` (service), `core/settings-schema.ts` (keys), `core/settings-jsonc.ts` (file edits),
`core/config.ts` (`readApexEntries`, `loadApexConfig`).

## Requirements

The page and its RPC need **`modules.ui: true`** in the apex options of `opencode.json` (`modules.ui` is off by
default); saving `opencode.json` reloads apex by itself (or run `opencode reload`). The `apex-ui` RPC (`settings.*`, `cred.list`, `callbacks.*`) is registered only
with that module, while the Desktop app still serves the page. Without it every call fails: the server answers HTTP
400 with an RpcError, `rpc.unavailable` ("RPC is unavailable: apex-ui", opencode `core/src/rpc.ts:110-112`) or
`rpc.method_not_found` (`rpc.ts:113-114`). The page recognises both (`isRpcUnavailable`,
`client/settings-model.ts`) and shows one notice telling the person to turn on `modules.ui` and reload, instead of
failing on every row.

## Where settings live

Settings are the options of the apex plugin entry in OpenCode's config files:

- **Global scope**: the apex entry of the global `opencode.json(c)` (`<OpenCode global dir>`). When both
  `opencode.json` and `opencode.jsonc` have one, the write goes to `opencode.jsonc`: the later file, the one the merge
  reads last. If the global entry lives in `OPENCODE_CONFIG`, the write goes there.
- **Project scope**: the apex entry of the project's own `opencode.json(c)` or `.opencode/opencode.json(c)` (the
  last one). When none has one, a new `<project>/.opencode/opencode.jsonc` is created with the package string apex
  is loaded with (the global entry's; a relative local path such as `./apex` is made absolute from the global
  config file's folder first).

### Write targets (a write never installs apex)

A settings write never adds an apex plugin entry in a scope apex is not already loaded from, because a new global
entry would load apex in every project (and a project that loads it by a local path or a pinned version could end up
as a "Duplicate plugin ID"). For the **global** scope, `settings.get` reports `target` and the write follows it:

| situation | target | `settings.set` / `migrate` |
| --- | --- | --- |
| a global `opencode.json(c)` has an apex entry | that file (the later one when both have it) | written |
| the entry lives in `OPENCODE_CONFIG` | that file | written |
| apex is loaded only from a project file, `OPENCODE_CONFIG_CONTENT` or managed config | none: `target.refused = { code: "no-entry", message }` | refused with `no-entry`; every row is read-only with the reason. Use the project scope |
| no source has an apex entry at all | `<global dir>/opencode.json`, `createIfMissing`, `needsCreateOk` | refused with `create-entry` until the call carries `createEntry: true`; the page shows the file and asks for an explicit OK first |
| a candidate file does not parse | none: `target.refused = { code: "unparsable" }` | refused with `unparsable` |

`createEntry: true` also travels with a pending change: the OK given at `settings.set` / `settings.migrate` is kept in
the pending record and used by `settings.confirm`.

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
3. project files, then project `.opencode/` folders. Both walk from the filesystem root down to the project folder,
   with no git-root stop (OpenCode `discovery.ts:96`). All `opencode.json(c)` files come first (root → nearest,
   `opencode.json` before `opencode.jsonc`), then all `.opencode/opencode.json(c)` (root → nearest). They are not
   interleaved per folder (OpenCode `config.ts:399-407`). `OPENCODE_CONFIG_PROJECT_DISABLE` or
   `OPENCODE_DISABLE_PROJECT_CONFIG` skips them (`server-process.ts:125`). A project folder that is itself a global
   config root reads only itself (`discovery.ts:91-95`)
4. `OPENCODE_CONFIG_CONTENT`
5. managed config (the system config directory, read-only)
6. `<project>/.opencode/opencode-apex.jsonc` (deprecated, still read)

`ctx.options` is added as an extra untrusted layer only when no file entry equals it.

A relative local-path entry (`"./vendor/apex"`, `"../apex"`) is resolved from the folder of the config file that holds
it, as OpenCode does (`config/plugin/source.ts:146`), not from the process's working directory. For
`OPENCODE_CONFIG_CONTENT` the folder is the project directory.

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

→ `{ scope, target: { file, pkg, exists, createIfMissing, needsCreateOk, refused? }, deprecated: { global, local }, watcher, version, entries[] }`

`version` is the plugin's own (2.4.33): the page's overview shows it.

`target` is the file a write goes to (see "Write targets"). `needsCreateOk` means the first write needs
`createEntry: true`; `refused` is `{ code: "no-entry" | "unparsable", message }` and makes every row read-only.

`entries[]` adds to the schema row:

| field | meaning |
| --- | --- |
| `value` | effective raw value as written (`${VAR}`, `{env:}` and `{file:}` are never resolved). For a secret key (`redacted: true`) it is a summary, see "Secret keys" |
| `origin` | `default`, `opencode.json (global)`, `project opencode.json`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`, `managed config`, `opencode-apex.jsonc (deprecated)` |
| `file` | the file the value comes from (absent for defaults) |
| `overriddenBy` | set when a deprecated file wins over another source: that file's path |
| `readOnly`, `readOnlyReason` | managed config, `OPENCODE_CONFIG_CONTENT`, sensitive keys in project scope, a refused target |
| `ignoredFrom` | project files whose sensitive value was ignored. Listed also when no trusted source sets the key (the value is then the default) |
| `queryStripped` | `browser.cdpUrl` and `events.server.*`: `value` has no query string, fragment or password (see "URLs with tokens") |

### `settings.set` `{ scope, createEntry?, changes: [{ path, key?, value }] }`

→ `{ status: "accepted" | "pending", accepted: string[], applies, pending }`

- Free keys are validated (zod) and written **after the reply** (the write may reload the plugin). An invalid
  value is refused before anything is queued.
- Sensitive keys are kept as a pending change. `pending` is `{ pendingID, nonce, expiresAt, changes[] }`, with
  `changes[]` as `{ path, from, to, sensitive, applies }`. For secret keys `from` and `to` are summaries (never a
  literal). The **nonce is returned only in this reply**. It is stored only as a hash.
- `value: null` resets the key to its default (the key is removed from the file).
- `key` edits one value of a record secret (`browser.headers`, `extras.mcp`, `extras.credentialUse.environment`,
  `extras.astGrep.environment`): `{ path: "extras.mcp", key: ["srv", "headers", "Authorization"], value: "Bearer ${T}" }`.
  Only a secret-capable value can be edited this way (a header value, an environment value, a named secret leaf);
  `value` is a reference or `null` (removes that value). The rest of the record is kept. A key is 1 to 6 non-empty
  names, none of `__proto__`, `constructor`, `prototype`.
- `createEntry: true` is the person's OK to create a first apex entry (see "Write targets").
- Errors: `unknown`, `duplicate`, `empty`, `invalid` (zod issues, no values; or a bad `key`), `sensitive-project`,
  `literal-secret`, `unparsable`, `no-entry`, `create-entry`, `conflict`, `locked`, `verify`.
- `literal-secret`: a secret key was given a literal. The reply lists the paths (`paths`), never the value. Nothing is
  planned, stored or queued.

### `settings.confirm` `{ pendingID, nonce }`

→ `{ status: "accepted", changed: string[], applies }`

The nonce works once. Of two concurrent confirms exactly one passes (the pending ID is claimed before the first
await); the other gets `unknown`. It expires after 120 s (`pendingTtlMs`), and five wrong nonces drop the pending
change. Errors: `unknown` (also after use), `expired`, `nonce`.

The write is planned before the change is consumed. When the plan fails (`conflict`, `unparsable`, `no-entry`,
`create-entry`, `verify`, `error`), the reply carries that code and the pending change **stays**: fix the cause and
confirm again with the same nonce. Once the plan passes, the change is consumed and the write runs after the reply
(a failure there is the `settings.conflict` / `settings.failed` event). The page uses this: a retryable failure turns
the Confirm button back on; `unknown`, `expired` and `nonce` are final.

### `settings.cancel` `{ pendingID }`

→ `{ status: "cancelled" }` or `{ error, code: "unknown" }`.

### `settings.migrate` `{ scope, createEntry? }`

→ `{ status: "accepted" | "pending", moved: string[], dropped: string[], refused: string[], skipped: string[], pending?, note? }`

A migrate never changes the effective config. The old global file is the lowest layer, below every apex entry, and
the deprecated project file is the highest, above them, so each scope merges differently:

- `global`: `<OpenCode global dir>/opencode-apex.jsonc` moves into the global entry (the write target above). A key
  that a global `opencode.json(c)` already sets (the target or the other global file) is **skipped**: its old value
  was overridden anyway. Keys set only by `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT` or managed config are not
  compared: those sources differ per launch or per machine, so the old value still moves into the global entry and
  stays available to other sessions. Objects and lists
  are compared deep: `agents`, `swarm.agents`, `guard.agents`, `extras.mcp` and `events.subscriptions` are merged
  item by item, the target winning, and a list the entry already sets is skipped whole. `skipped` has the deep
  paths (`agents.librarian.promptAppend`); the page shows them. The skipped values stay in the `.migrated` file.
  Sensitive keys go through `pending` and the confirm flow; the confirm merges them against the files as they are at
  that moment. The old file is renamed to `opencode-apex.jsonc.migrated` after the write (after the confirm, for
  sensitive keys).
- A secret key holding a literal is never moved, stored or written: it is listed in `refused` (paths only), and the
  old file is kept (not renamed) so the person can replace the literal with a reference and migrate again.
- `project`: `<project>/.opencode/opencode-apex.jsonc` moves into the project entry. Its values are deep-merged into
  what the entry already has (items the entry had are kept; on a shared key the old file's value wins, as it did).
  Sensitive keys are dropped (`dropped`, with a note). The old file is renamed to `.migrated`.
- Unknown (obsolete) keys are dropped and listed in `dropped`.

### Events

`settings.changed`, `settings.conflict`, `settings.failed` with `{ scope, paths, code? }`. Never values, nonces or
pending IDs. `conflict` means the file changed between the plan and the write: nothing was written; read it again.

## Applying changes

No in-process hot apply. After a write the reply says `applies`:

- `"reload"`: the config watcher reloads apex by itself on save (the apex entry's options are part of the plugin's
  revision, so editing the global or project `opencode.json` is enough).
- `"command"`: nothing reloads apex by itself; the person runs `opencode reload`. It is the answer for the personal file
  and for the repository `apex.jsonc` files (not watched), and when the watcher is off (`OPENCODE_FILEWATCHER_DISABLE` or
  `OPENCODE_DISABLE_FILEWATCHER` set; OpenCode `server-process.ts:145`, `routes.ts:197`).
- `"restart"`: only for keys with `requiresRestart`, which are `modules.redact` and `modules.endpoints`: a plugin reload does
  not undo them (the old redaction engine stays in the service process; the apex daemon keeps the tunnels, webhooks
  and panels it opened). The OpenCode service must be restarted: `opencode service restart`. Closing the window is not
  enough, the service keeps running. Evidence per block: `docs/design/SETTINGS-AUDIT.md`.

## Writes

- Exclusive lock `<file>.apex.lock` (`wx`, a few short retries, removed afterwards).
- The content hash of the text the plan was made from must still match, or the write is a `conflict`.
- The symlink is followed to its real path. The file mode is kept. A new file is created 0600.
- One backup, `<file>.apex.bak`, mode 0600, the previous text.
- Temp file in the same directory, then atomic rename. The result is read back and must equal what was written.
- A file that does not parse is never written. Before writing, the edited file must parse with zero errors, nothing
  outside the apex entry may change, and the options must validate.

## Secret keys

Keys that can hold a secret are marked `secret: true` in `settings.schema`. Every one is also sensitive, so it goes
through the confirm flow, and project scope refuses it:

| key | holds |
| --- | --- |
| `redact.key` | key material of the redaction vault |
| `cred.kdbx.password` | KeePassXC master password |
| `browser.headers` | headers sent to the browser endpoint (e.g. `Authorization`) |
| `extras.mcp` | extra MCP servers (their env and headers) |
| `extras.credentialUse.environment` | environment of the credential-use server |
| `extras.astGrep.environment` | environment of the ast-grep server |

Rules:

- **References only.** A secret value takes a reference, never a literal. Accepted forms: `env:NAME`, `{env:NAME}`,
  `${NAME}`, `file:PATH`, `{file:PATH}`, optionally after an auth scheme: `Bearer `, `Basic ` or `Token `
  (`Bearer ${TOKEN}`, `Basic {env:PASS}`). The pattern is one module, `core/settings-reference.ts`, used by the backend
  and by the page. Empty string or `null` clears the key. A literal is refused with `literal-secret` (`paths` names
  the key, header or variable, not the value).
- **Only values that can be secret are checked.** In `extras.mcp` and the `*.environment` records these are
  environment values and header values, and leaves whose name ends in `password`, `token` or `secret`
  (`oauth.clientSecret`). A command, a `type`, a url without a token, a plain header (`Content-Type`, `Accept`,
  `User-Agent`, …) and a plain variable (`NODE_ENV`, `*_ENV`, `*_MODE`, `*_LEVEL`, `LOG_*`, `DEBUG*`, `TZ`, `LANG`,
  `LC_*`, `CI`, `PORT`, `HOME`, `PATH`, `TERM`) are not secrets and may be literal. A literal token in a query
  parameter of an MCP url is refused.
- **get** returns a summary: `{ set, kind: "unset" | "reference" | "literal", reference? }` for a scalar key, and
  `{ set, kind, entries: [{ path, key, kind, reference? }] }` for an object key. `entries` lists the secret-capable
  values only; `key` is the list of names to pass back in `settings.set` (`["srv", "headers", "Authorization"]`), `path`
  its dotted form. The reference text is shown. A literal is reported as `kind: "literal"` and its value is never
  returned, even when it was written by hand before this rule. The page edits these values one by one (save a
  reference, clear one value, add a header or an environment variable); `extras.mcp` servers are added in
  `opencode.json`.
- **No literal reaches storage or events.** A literal is refused before anything is planned, so pending changes hold
  references only, and events carry paths only.
- Number and boolean leaves inside an object key are not secret-capable and are not checked.

### URLs with tokens

`browser.cdpUrl`, `events.server.url` and `events.server.publicUrl` can carry `?token=…` or `user:password@`. They
stay ordinary (not `secret`) settings so a plain URL is edited as text, but `settings.get` never returns the query
string, the fragment or the password: `value` is the URL without them and the row has `queryStripped: true`. The
diff of a pending change hides them too. A secret query parameter (name containing `token`, `key`, `secret`, `pass`,
`auth`, `sig` or `credential`) or a password that is a literal is refused with `literal-secret`; a reference
(`?token=${CDP_TOKEN}`) is accepted.
- Known limit: a `${NAME}` reference is expanded by the loader in trusted layers only; a reference in a project
  file is not expanded, so the key simply does not resolve there.

## Credentials and callbacks

These are not settings and their values never pass through `settings.*`.

| method | request | reply |
| --- | --- | --- |
| `callbacks.list` | `{}` | `{ callbacks: CallbackInfo[] }` (no secrets) |
| `callbacks.create` | `{ name, verify?, header?, encoding?, tokenIn?, public?, ttlDays? }` | the daemon's create reply: id, name, url, `secretFile` path. `secret` is refused with `code: "secret"` |
| `callbacks.delete` | `{ idOrName }` | `{ deleted }` |
| `cred.list` | `{}` | `{ entries: [publicEntry] }`: name, kind, username, `hasPassword`, URL without query. No values |

### Credential add, edit and remove: existing flows the GUI calls

No `settings.*` method and no RPC of this contract carries a credential value. The existing flows are:

- **Add / edit**: the agent's tools `apex_cred_add` and `apex_cred_edit` (`core/cred-tools.ts:279`, `:336`) call
  `CredUiPort.requestEntry` (`cred-tools.ts:304`, `:367`), which emits `cred.request` with `kind: "entry"` and
  `mode: "add" | "edit"` (`core/cred-ui.ts`, `kind` entry). The GUI reacts to the event: `cred.claim {requestID}`
  returns the token and the prefilled fields; the person types the values; the GUI calls
  `cred.submit {requestID, token, fields: {<field key>: <value>}}`, or `cred.cancel {requestID, token}`. The mobile
  form answers when no UI claims it (`status: "fallback"`, see [CRED.md](CRED.md#which-client-answers)).
- **Remove**: `apex_cred_remove` (`cred-tools.ts:417`) calls `askApproval`. The GUI gets `cred.request` with
  `kind: "approve"` and options `keep` (first, default) and `delete`; it answers with
  `cred.submit {requestID, token, fields: {option: "delete"}}`.
- **Show / reveal** (not add, edit or remove): `cred.request` `kind: "show"` and `apex_cred_show` (values go to the
  person's screen only).

Open point: an entry request needs the agent's session (`sessionID`) and exists only while the agent calls one of
these tools. The settings page cannot start an add or an edit on its own. Either the page asks the person to ask the
agent, or the GUI lane adds a session-bound start RPC (not in this contract, and it would need its own review).

## Two-step confirm is UX, not a security boundary (B3)

The pending and nonce flow only stops a stray click. Anyone who holds the server password can call `settings.set`
and `settings.confirm`, and the confirm answer travels over the same RPC. The real boundary is the shell
permission policy: commands that call the local server or change protected files are asked to the person
(control-plane rules, change 5b, postponed to a later release). Do not describe the confirm step as protection
against an agent or another local process.

## Pending changes and reloads

Pending changes live in `ctx.storage` under `apex:settings:pending`, not in memory: a plugin reload (which a
config save causes) keeps them. The nonce is stored only as a SHA-256 hash.


## The Desktop page (2.4.33)

Settings › Plugins › apex, `gui/settings.ts`. The layout is data: `gui/settings-layout.ts` (groups, which keys show first, which control a key gets), the words `gui/settings-text.ts` (English and Spanish), the logic `gui/settings-model.ts`, which the TUI list shares. The page follows the window language (`App.Locale()`: Spanish for `es…`, English for everything else).

**Overview.** Version, the file changes are written to (and a tick box to create it when no apex entry exists yet), the scope (Global, Project, Personal), how many settings differ from their default with a switch that lists only those, warnings, and the modules as a grid of switches with their state (`on · default`, `off`). Warnings come from `settings.explain`: ignored keys, retired keys still set, repository settings that are pending or rejected under `projectConfig.trust: "ask"`, an old `opencode-apex.jsonc`, and files changed since apex loaded.

**Groups**, in this order, each collapsed until opened (the open ones are remembered; search reveals the group of a key): Agents and models, Swarm, Permissions and safety, Permission advisor, Secrets, Memory and learning, Compaction, Plan, Voice and calls, Automations and tools, Live output, Stuck sessions, Interface and workbench, Retired and rarely used. A group shows the keys people change (`COMMON`) and keeps the rest under a collapsed **Advanced** part. Every key is in exactly one group (`test/settings-layout.test.ts`).

**Rows.** A short title, one sentence of help (English: the schema `description`; Spanish: `KEY_TEXT`), and under it the technical key, the default when changed, where the value comes from and the restart, read-only and retired marks. Controls by kind: switch (boolean), select (enum and `extras.credentialUse.enabled`), a field with unit and limits (numbers), a field (short text), a multi-line field (prompts), a list field (comma-separated or JSON), a multi-line JSON field that says whether the JSON parses (structured keys such as `agents`, `memory.sources`, `voice.call.tools.custom`), a model picker with a typed value always allowed (chat models from OpenCode's catalog; `voice.stt.model` and `voice.tts.model` from the `voice.models` RPC), a reference field for secrets, and an entry list for keyed secrets. A comma-separated value in a chat model key is a fallback list.

**One write.** Nothing is written as you click. Switches, choices, typed text, references and secret entries are staged; a bar says "N changes ready" and **Apply** sends them in one `settings.set`. A value equal to what the row holds is not a change. Sensitive ones come back `pending` and open the confirm card (the rest is already written); a refused text row blocks Apply and says why. Saving `opencode.json` makes OpenCode reload its plugins in every window, which is why the page applies together.

Keys still edited in the file: none of them needs it. Long JSON definitions (`events.subscriptions`, `memory.sources`, `swarm.agents`) are editable in the page but easier in the file, and the page says so.

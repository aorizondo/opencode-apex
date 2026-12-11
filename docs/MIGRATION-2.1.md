# Migrating apex 2.0.x → 2.1

2.1 changes six things you may notice. The first four apply to every install; the last two only if you used
credentials or events:

1. [The guard enforces by default](#the-guard-enforces-by-default)
2. [`opencode-apex.jsonc` is deprecated](#opencode-apexjsonc-is-deprecated)
3. [A settings page in the Desktop app](#settings-page-in-the-desktop-app)
4. [Config entries are merged](#config-merging)
5. [Credentials inside apex](#credentials-inside-apex)
6. [Events → automations](#events--automations-change-4)

## The guard enforces by default

Since 2.0.1 the [guard](GUARD.md) is on, but it started in `report` mode: it recorded decisions and changed
none. 2.1 starts it in `enforce` mode (`guard.mode` defaults to `"enforce"`).

- **Rules you wrote under 2.0.1 now take effect.** If you wrote `guard.agents` rules while the default was
  `report`, they were only being recorded. Check them with `/apex-guard` before you upgrade, or keep the old
  behaviour with `"guard": { "mode": "report" }`.
- **With no rules of your own, only the built-in rules act.** They never lift a `deny`:
  - the `apex-advisor` rules: it may only call `execute` and its own `apex_advisor_*` tools, and nothing else;
  - the `apex-librarian` rules: it may only call `execute` and its `apex_librarian_*` tools, and read the wiki
    (`advisor.learn.wiki.dir`, `<state>/apex/wiki` by default, also with a custom dir); it never writes;
  - both deny `apex_swarm_advice`;
  - the `*` allows of the apex tools every agent may use: `apex_advisor_ask` and `apex_session_card`;
  - an automatic `kill` allow for a task's own processes: only a PID the task started, checked by start time,
    command line and parent or session (see [PLAN.md](design/PLAN.md)).
- To widen `apex-advisor` or `apex-librarian` while the guard is on, write a `guard.agents.<id>` allow rule: a native
  `agents.<id>.permissions` allow or a global allow does not reach past the built-in deny (see [AGENT-DEFAULTS.md](AGENT-DEFAULTS.md)).
- `fallback: "keep"` is unchanged, so every other decision stays as OpenCode and your config made it.
- `apex_guard_report` is offered to the model only when you wrote `guard.agents` rules. `/apex-guard` always works.

## `opencode-apex.jsonc` is deprecated

apex now reads its options from its own entry in `opencode.json`. The separate `opencode-apex.jsonc` file
(global in the OpenCode config folder, or in `.opencode/` of a project) still works, with one warning in the log.

- Move its content with `settings.migrate`, or with the banner on the [settings page](#settings-page-in-the-desktop-app).
  The content goes into the apex entry of `opencode.json` and the old file is renamed `.migrated`.
- When both set the same key, **the `opencode.json` entry wins** and the key is reported as skipped. Check the
  report before you delete anything.
- `agents.<id>.promptAppend` now lives in the apex options of `opencode.json`.

## Settings page in the Desktop app

**Settings → apex** edits every apex setting for this computer or for this project. See [SETTINGS.md](SETTINGS.md).

- It needs `modules.ui: true` in the apex options of `opencode.json` (the module is off by default), then a
  restart of OpenCode. Without it the page shows one notice saying so and nothing else loads.
- It needs an open session to load.
- A change applies when OpenCode reloads the plugin, or after a restart when the file watcher is off. The page
  says which one.
- Sensitive keys ask you to confirm the diff first, and secret keys take references only.

## Config merging

apex reads its entry from every OpenCode config file and merges them. Before 2.1, OpenCode did not merge plugin
options, so a project's apex entry replaced the global one entirely.

- **A project apex entry no longer replaces the global options.** Keys it leaves out come from the global entry.
- Order, lowest first: the global `opencode.json(c)`, `OPENCODE_CONFIG`, every parent folder's `opencode.json(c)`,
  the `.opencode/` folders, `OPENCODE_CONFIG_CONTENT`, the managed config.
- Sensitive keys still count only from the global sources.
- If a project entry used to *reset* a global value on purpose by leaving it out, set it explicitly now.

## Credentials inside apex

2.1 removes the `credential-use` MCP server. apex now reads, writes and redacts the credential
file itself, with the same file format, so the file does not need converting.

### What changes

- apex no longer starts `credential-use-mcp`. The agent uses `apex_cred_*` tools instead of `cred_*`.
- `extras.credentialUse` does nothing (it warns). You can delete the block.
- `cred.kdbx.group` is now `cred.group` (default `credential-use`).
- `cred.approval` sets the minutes and requests of a proxy approval (default 15 minutes, no request limit).
- Reveal, show, remove and proxy-write approvals are asked of the person only.

### Steps

1. Remove any `credential-use` entry from your OpenCode MCP configuration (`mcp` in `opencode.json`).
   apex refuses to write the credential file while that entry is there, because two writers would
   overwrite each other. The refusal is logged and explained by the tools.
2. Set `cred.kdbx.enabled` to `true` and `cred.kdbx.path` to the same file credential-use used
   (default `~/.config/credential-use/credentials.kdbx`). If you keep the apex default path and that
   file exists, apex uses it automatically; it never creates a file during migration.
3. Move the password out of the config. A literal `CREDUSE_KDBX_PASSWORD` is not copied: set
   `cred.kdbx.password` to `env:VAR` (export the variable where OpenCode runs) or `file:/path`.
4. Restart OpenCode. Check the log for `[apex.cred]` lines: a missing password or file is reported there.

### Behaviour that stays

- The file format: titles are names, `apex:kind` holds the kind, protected custom fields hold secrets.
- Proxies: `http://127.0.0.1:<port>/…`, read-only unless writes are approved, closed on credential edit or removal.
- Headless capture: `name=[secret:value]` in a person's message stores a new entry; apex-delivered
  prompts and automations are not captured.

### Known limits

- A secret the model reveals with `apex_cred_reveal` is disclosed in full to the tool that receives
  the marker. Prefer `apex_cred_show`.
- Text typed into a client's own prompt history or draft is outside apex's reach. Prefer the form or panel.
- Proxies run in the apex daemon; a daemon restart closes them and approvals must be given again.

## Events → automations (change 4)

- Automations get their event sources from the stdio MCP server `apex` that apex registers
  (no port). Triggers: `{ type: "event", server: "apex", event: "opencode.event" | "apex.event" |
  "callback.received" | "credentials.changed", args }`. See [AUTOMATIONS.md](AUTOMATIONS.md).
- Old `apex.event` automations keep working: the same event name and `source`/`type` arguments. An
  old `<epoch>.<seq>` cursor resumes as truncated.
- Webhooks: `apex_webhook` still works (deprecated). New endpoints: `apex_callback_create`, which
  verifies the sender, answers 200 and delivers a reference to `callback.received`. Its body is read
  with `apex_callback_read`.
- Subscriptions (`apex_subscribe` and friends) still work (deprecated). Move each to an automation:
  the filter becomes the trigger `args`, the prompt template becomes the action prompt.
- Removal is planned for 3.0.
- The MCP entry is `local` (stdio), not a remote URL. A user entry named `apex` still wins.
- The run-end event is `session.execution.succeeded`: OpenCode 2.4.5 has no `session.idle`, and
  `session.step.ended` fires once per model step.
- An automation's own turn does not re-trigger it (self-trigger guard). `includeAutomationTurns: true`
  opts in.

# Migrating to 2.1: credentials inside apex

2.1 removes the `credential-use` MCP server. apex now reads, writes and redacts the credential
file itself, with the same file format, so the file does not need converting.

## What changes

- apex no longer starts `credential-use-mcp`. The agent uses `apex_cred_*` tools instead of `cred_*`.
- `extras.credentialUse` does nothing (it warns). You can delete the block.
- `cred.kdbx.group` is now `cred.group` (default `credential-use`).
- `cred.approval` sets the minutes and requests of a proxy approval (default 15 minutes, no request limit).
- Reveal, show, remove and proxy-write approvals are asked of the person only.

## Steps

1. Remove any `credential-use` entry from your OpenCode MCP configuration (`mcp` in `opencode.json`).
   apex refuses to write the credential file while that entry is there, because two writers would
   overwrite each other. The refusal is logged and explained by the tools.
2. Set `cred.kdbx.enabled` to `true` and `cred.kdbx.path` to the same file credential-use used
   (default `~/.config/credential-use/credentials.kdbx`). If you keep the apex default path and that
   file exists, apex uses it automatically; it never creates a file during migration.
3. Move the password out of the config. A literal `CREDUSE_KDBX_PASSWORD` is not copied: set
   `cred.kdbx.password` to `env:VAR` (export the variable where OpenCode runs) or `file:/path`.
4. Restart OpenCode. Check the log for `[apex.cred]` lines: a missing password or file is reported there.

## Behaviour that stays

- The file format: titles are names, `apex:kind` holds the kind, protected custom fields hold secrets.
- Proxies: `http://127.0.0.1:<port>/…`, read-only unless writes are approved, closed on credential edit or removal.
- Headless capture: `name=[secret:value]` in a person's message stores a new entry; apex-delivered
  prompts and automations are not captured.

## Known limits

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

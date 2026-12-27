# Migrating from 2.0 to 2.1

What to check when you come from apex 2.0.x. The last two sections apply only if you used credentials or events.

## The guard enforces

`guard.mode` is now `"enforce"` (in 2.0.1 it only recorded decisions). Rules you wrote under `guard.agents` take effect.

- Check them with `/apex-guard` before you upgrade, or keep the old behaviour: `"guard": { "mode": "report" }`.
- With no rules of your own, only the built-in rules act, and they never lift a `deny`: the advisor and the librarian may use only `execute` and their own tools (the librarian also reads the wiki and never writes). To widen either, write a `guard.agents.<id>` allow rule: a native `agents.<id>.permissions` allow does not reach past the built-in deny ([AGENT-DEFAULTS.md](AGENT-DEFAULTS.md)). See [GUARD.md](GUARD.md).

## Move `opencode-apex.jsonc` into `opencode.json`

apex reads its options from its own entry in `opencode.json`. A separate `opencode-apex.jsonc` (global, or in a project's `.opencode/`) still works, with one warning in the log.

- Move it with `/apex-config-migrate <global|project|project-file|personal>` or the banner on the [settings page](SETTINGS.md). The old file is renamed `.migrated`, never deleted.
- When both set the same key, the `opencode.json` entry wins and the key is reported as skipped. Read the report before you delete anything.
- `agents.<id>.promptAppend` lives in the apex options of `opencode.json`.

## Config entries are merged

A project's apex entry no longer replaces the global one: keys it leaves out come from the global entry. If a project used to reset a global value by leaving it out, set it explicitly now. Sensitive keys still count only from global sources. Order and layers: [CONFIG.md](CONFIG.md#precedence).

## Credentials live inside apex

The `credential-use` MCP server is gone. apex reads, writes and redacts the same `.kdbx` file itself, so the file needs no conversion.

1. Remove any `credential-use` entry from `mcp` in `opencode.json`. While it is there, apex refuses to write the file (two writers would overwrite each other).
2. Set `cred.kdbx.enabled` to `true`. Set `cred.kdbx.path` to the file credential-use used (default `~/.config/credential-use/credentials.kdbx`). If `cred.kdbx.path` stays at apex's default and that file exists, apex uses it. apex never creates a file during migration.
3. Move the password out of your config: set `cred.kdbx.password` to `env:VAR` (export the variable where OpenCode runs) or `file:/path`. A literal is not copied.
4. Restart OpenCode and look for `[apex.cred]` lines in the log: a missing password or file is reported there.

The agent now uses `apex_cred_*` tools instead of `cred_*`. `extras.credentialUse` does nothing (it warns): delete it. `cred.kdbx.group` became `cred.group` (default `credential-use`). `cred.approval` sets the minutes and uses of a proxy approval (default 15 minutes, no use limit). More: [CRED.md](CRED.md).

## Events became automations

- Automations get events from the MCP server `apex` (since 2.4.42 one server for every project, in the apex daemon; before, one stdio process per project), with triggers such as `{ type: "event", server: "apex", event: "opencode.event", args }`. Old `apex.event` automations keep working. See [AUTOMATIONS.md](AUTOMATIONS.md).
- `apex_webhook` still works but is deprecated: replace it with `apex_callback_create`. **Subscriptions were removed in 2.4.42** (`apex_subscribe`, `apex_unsubscribe`, `apex_list_subscriptions`, `events.subscriptions`, `events.routing`): a config that still has the two keys loads, ignores them and warns once. Turn each subscription into an automation: the filter becomes the trigger `args`, the prompt template becomes the action prompt.

  Before (apex config, 2.4.41 and earlier):

  ```jsonc
  "events": { "subscriptions": [{
    "filters": [{ "field": "type", "operator": "equals", "value": "server.down" }],
    "deliverAs": "prompt",
    "promptTemplate": "Server down: {{payload.host}}"
  }] }
  ```

  After (an OpenCode automation, created from a model tool call; the sender keeps posting the same `events.ingest`, and `delivered` is always `[]`):

  ```js
  return await tools.automation.create({
    name: "server-down",
    trigger: { type: "event", server: "apex", event: "apex.event", args: { type: "server.down" } },
    action: { type: "prompt", prompt: "A server went down. Read the event with the apex events and handle it." },
  })
  ```

  Fields you can filter on in `args`: `source` and `type` (exact). The payload itself reaches the agent in the automation's event data; a `{{payload.x}}` placeholder has no equivalent in the prompt.
- A run ends with `session.execution.succeeded` (OpenCode has no `session.idle`).
- An automation's own turn does not trigger it again; `includeAutomationTurns: true` opts in.

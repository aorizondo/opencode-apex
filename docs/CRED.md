# Cred — redact the secrets you stored

Since **1.0** apex no longer manages credentials. That moved to
[credential-use-mcp](https://github.com/aorizondo/credential-use-mcp), an MCP server that works with any agent
app. apex adds it to OpenCode for you through the [Extras](EXTRAS.md) module. Cred is what stays in apex:
it reads the same KeePass (`.kdbx`) file **read-only** and gives every secret in it to
[Redact](REDACT.md). A stored password that shows up in a tool output or a message is masked before the model
sees it, even if no regex would recognise it.

## Setup

```jsonc
"cred": {
  "kdbx": {
    "enabled": true,
    "path": "~/.config/opencode/apex-creds.kdbx",
    "password": "env:APEX_CRED_KDBX_PASSWORD"   // or "file:/path", or a literal (not recommended)
  }
}
```

With that, and nothing else, `extras.credentialUse` (on `"auto"`) also starts credential-use-mcp on the same
file. Ask the agent to "store my GitHub token" and it opens a form: the secret goes from the form to the file,
never through the chat or the model. Then apex sees the new entry and redacts it.

| Key | Default | Meaning |
| --- | --- | --- |
| `cred.minLength` | `6` | Shorter secrets are not redacted (they would mask ordinary words) |
| `cred.kdbx.enabled` | `false` | Read this file |
| `cred.kdbx.path` | `~/.config/opencode/apex-creds.kdbx` | The `.kdbx` |
| `cred.kdbx.password` | `env:APEX_CRED_KDBX_PASSWORD` | `env:VAR`, `file:/path` or a literal |
| `cred.kdbx.keyFile` | `""` | KeePass key file, alone or with the password |
| `cred.kdbx.watch` | `true` | Reload when the file changes (credential-use-mcp, KeePassXC…) |
| `cred.kdbx.createIfMissing` | `true` | Passed to credential-use-mcp; apex never creates or writes the file |
| `cred.kdbx.group` | `apex` | Passed to credential-use-mcp: group for new entries |

The switch is `modules.cred` (on by default).

## What gets redacted

Every protected value in the file, in any group: the password field and protected custom fields (KeePassXC's
"protect" checkbox). Two entries with the same title, or none, are all included. If the file does not exist
yet, apex waits for it and loads it when it appears. If a reload fails (half-written file, password changed),
the last good set stays in use and a warning is logged.

Without a KDBX, the secrets that `/cred set` saved before 1.0 (in OpenCode's plugin storage) are still loaded
and redacted, read-only. To keep managing them, add them to a KDBX with credential-use-mcp and enable
`cred.kdbx`.

## Migrating from 0.x

| 0.x | 1.0 |
| --- | --- |
| `/cred add`, `/cred edit`, `/cred rm`, MCP tools `apex_cred_*` | credential-use-mcp tools `cred_add`, `cred_edit`, `cred_remove` (forms) |
| `/cred list` | `cred_list` |
| `apex_cred` channels (`open`/`use`) | `proxy_open`: a local HTTP proxy that adds the auth, after you approve it |
| `/cred set name=value`, `--from-env`, `--from-file` | `cred_add` (the agent can propose the value; you confirm it) or KeePassXC |
| `/cred get` | `cred_reveal` (you approve each read; with apex the model sees a `[SECRET:…]` marker) |
| `/cred learn` and `cred.llm` | Removed (`cred.llm` is ignored with a warning) |
| `/cred kdbx reload` | Automatic (`cred.kdbx.watch`) |

Existing KDBX files keep working as they are: credential-use-mcp reads apex's `apex:kind` and `header` fields.

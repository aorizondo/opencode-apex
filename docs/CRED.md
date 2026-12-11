# Credentials (cred)

apex manages a KeePass (`.kdbx`) credential file itself. It is the only writer of that file:
the agent adds, changes and removes credentials through `apex_cred_*` tools, every change goes
through the person, and apex redacts each stored secret by exact value. Since 2.1 this replaces
the `credential-use-mcp` server, which apex no longer injects (see [MIGRATION-2.1.md](MIGRATION-2.1.md)).

The file format is the one credential-use used, so existing files keep working: the entry title
is the name, `apex:kind` is the kind, protected custom fields are secrets, and new entries go to
the group `cred.group` (default `credential-use`).

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `modules.cred` | `true` | Turns the module on (redaction of stored secrets, tools, capture). |
| `cred.kdbx.enabled` | `false` | apex reads, writes and redacts this file. Off: only secrets kept from 1.x are redacted. |
| `cred.kdbx.path` | `~/.config/opencode/apex-creds.kdbx` | The file. `~` is expanded. |
| `cred.kdbx.password` | `env:APEX_CRED_KDBX_PASSWORD` | `env:VAR`, `file:/path` or a literal. Prefer a reference: a literal lands in the config file. |
| `cred.kdbx.keyFile` | `""` | Optional key file. |
| `cred.kdbx.createIfMissing` | `true` | apex creates the file on the first add. Migration from credential-use never creates one. |
| `cred.kdbx.watch` | `true` | Reload when the file changes outside apex (KeePassXC, another process). |
| `cred.group` | `credential-use` | Group for new entries. |
| `cred.minLength` | `6` | Shorter secrets are not indexed from the file (a short value would redact ordinary text). |
| `cred.approval.minutes` | `15` | Minutes of a proxy approval the person grants for a time window. |
| `cred.approval.uses` | `0` | Requests of a proxy approval (`0`: no request limit, or 20 when the person picks "requests"). |

`extras.credentialUse` is accepted for old configs and does nothing except warn.

## Tools

| Tool | What it does | Who decides |
| --- | --- | --- |
| `apex_cred_list` | Names, kinds, hosts and usernames. Never a secret. | — |
| `apex_cred_add` | Adds an entry. The person types the secret, or checks the one the agent proposes. | Person (form) |
| `apex_cred_edit` | Changes an entry. An empty secret keeps the current one. | Person (form) |
| `apex_cred_remove` | Deletes an entry and closes its proxies. | Person (approval) |
| `apex_cred_show` | Shows secrets **to the person** (dialog or local page, 5 minutes). The model gets counts and missing names only. | Person |
| `apex_cred_reveal` | Gives the model the secret's `[SECRET:…]` marker. **Full disclosure**, see below. | Person, each read |
| `apex_cred_proxy_open` | Opens a local proxy that adds the credential's authentication. | Person (approval) |
| `apex_cred_proxy_list` | Open proxies. The URL is shown only in the session that opened the proxy. | — |
| `apex_cred_proxy_close` | Closes a proxy by name or id. | — |

Approvals for reveal, show, remove and proxy writes are the person's only. There is no AI advisor
and no remembered grant for them. Proxy approvals are per request: each `proxy_open` asks again.

Title, description and reason texts that reach the UI go through apex's redaction engine and
through each stored literal first, so a value never appears in the public `cred.request` event.

### Reveal is full disclosure

`apex_cred_reveal` returns a marker, not the value. But restoring that marker in a later tool input
(a command, a file) hands the real value to that tool, and whatever the tool does with it, the
model can see. Use it only when a proxy cannot do the job, and prefer `apex_cred_show`, which never
gives the value to the model.

## Proxies

A proxy is a local listener (`127.0.0.1`) that the daemon runs. It adds the credential's
authentication, so the model never handles the secret:

- `bearer`: `Authorization: Bearer <secret>`; `http-basic`: basic with the username;
  `api-key`: the header in `fields.header` (default `x-api-key`).
- The base URL is `http://127.0.0.1:<port>/<prefix>`; the plugin appends the credential's path. Append
  the endpoint path after it. Do not send your own `Authorization`.
- Reads (GET, HEAD, OPTIONS) by default. Writes (POST, PUT, PATCH, DELETE) only when the person
  ticks the write box.
- SSH, database and non-HTTP credentials have no proxy.

Editing a credential's URL, kind, name or secret, or removing it, closes its proxies (in every
directory). Proxies are keyed by the file's real path, the entry's uuid, the origin and the directory.

## Adding and changing secrets

The secret goes to the person's form, never into the chat:

- Desktop: the apex panel (secret field, masked).
- TUI: a masked dialog.
- The agent can propose a secret it already has. It is prefilled for the person to check, and the
  agent still never sees the stored value afterwards.

If no Desktop or TUI is connected, nothing opens: the tools answer that the person must open one.

## Headless capture (API only)

A prompt the person sends through the API may carry `name=[secret:value]`:

```
github=[secret:ghp_xxx]  use it for the API calls
```

apex stores `github` and rewrites the prompt (text and metadata) to `github=[secret:github]`, so the
value is never kept in the session. Rules:

- Only prompts with no apex origin: automations, webhooks, `tools.run` and agent requests never create entries.
- New names only. An existing name refuses the prompt.
- Escapes inside the value: `\]` and `\\`.
- A malformed `[secret:` refuses the prompt. Prompts with agent, file or skill mentions are refused too.
- If the file cannot be written, the prompt is refused: the raw text is never stored.

## File safety

- Each operation opens the file again, because another app may have written it.
- One queue per real path in the process, plus a lock file `<file>.apex-lock` between processes
  (several OpenCode servers may run apex at once). A lock older than 30 s is treated as abandoned.
- The file's hash is taken when it is opened and compared just before the write. If it changed, the
  operation runs again once on the new content; if it changed again, the write fails and nothing is written.
- Writes go to a temporary file (mode `0600`), are flushed to disk, then renamed over the file. The
  recycle bin is off, so a delete is a real delete.
- XML parsing uses `@xmldom/xmldom` 0.8 (≥ 0.8.15), bundled with kdbxweb in `dist/kdbxweb.cjs`
  (`npm run build`). apex sets no global `DOMParser`/`XMLSerializer`.

## Redaction

Every stored secret is redacted by its exact value and by these forms: URL-encoded, base64 and
base64url (with and without padding), hex (lower and upper case), and JSON-escaped. Encoded forms
shorter than 4 characters are not matched, so they cannot hit ordinary text. A value revealed
with `apex_cred_reveal` is registered whatever its length. A value that was removed or replaced stays
redacted until apex restarts.

## Events

`credentials.changed` is emitted on the apex bus for every change, from apex or from outside the
process: `{ changes: [{ action: "added"|"updated"|"removed", name, source: "tool"|"file", credential? }] }`.
`credential` holds public metadata only, never a value.

## Migrating from credential-use

See [MIGRATION-2.1.md](MIGRATION-2.1.md). In short: remove the `credential-use` MCP entry (apex refuses
to write while it is configured), and point `cred.kdbx` at the same file.

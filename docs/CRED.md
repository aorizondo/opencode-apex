# Credentials (cred)

cred lets the agent use your passwords and tokens without ever seeing them. apex keeps them in a KeePass (`.kdbx`) file
that it manages itself, hides each stored secret by its exact value, and asks you before anything sensitive happens. The
agent adds, changes and removes credentials with `apex_cred_*` tools, and every change goes through you.

## Turn it on or off

- `modules.cred` is **on** by default. On its own it does little: the credential file is **off** until you turn it on.
- `cred.kdbx.enabled` is **off** by default. Set it to `true` to let apex read, write and hide the secrets of the file.
  Off: only secrets kept by apex 1.x are hidden.
- The forms and approvals need `modules.ui` (**off** by default): `"modules": { "ui": true }`. Without it no window opens, and
  a credential request is cancelled.
- The module switch and the whole `cred` block are sensitive: they count only from your global config or your personal
  project file, never from a repository. See [CONFIG.md](CONFIG.md#sensitive-keys-global-sources-only).
- The file's password comes from the environment variable `APEX_CRED_KDBX_PASSWORD` unless you change `cred.kdbx.password`.
  With `cred.kdbx.createIfMissing` (default `true`) apex creates the file on the first add.

## Example

```jsonc
{
  "modules": { "ui": true },
  "cred": {
    "kdbx": {
      "enabled": true,
      "path": "~/.config/opencode/apex-creds.kdbx",
      "password": "env:APEX_CRED_KDBX_PASSWORD"
    }
  }
}
```

Start OpenCode with `APEX_CRED_KDBX_PASSWORD` set. Then ask the agent to "add a credential called github". A form opens (the
desktop dialog, the TUI dialog or the mobile app), you type the secret there, and the agent never sees it.

The file format is the one `credential-use` used: the entry title is the name, the custom attribute `apex:kind` is the kind,
protected custom fields are secrets, and new entries go to the group `cred.group` (default `credential-use`). Existing
files keep working.

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `cred.kdbx.enabled` | `false` | apex reads, writes and hides the secrets of this file. |
| `cred.kdbx.path` | `~/.config/opencode/apex-creds.kdbx` | The file. `~` is expanded. |
| `cred.kdbx.password` | `env:APEX_CRED_KDBX_PASSWORD` | `env:VAR`, `file:/path` or a literal. Prefer a reference: a literal lands in the config file. |
| `cred.kdbx.keyFile` | `""` | Optional key file. |
| `cred.kdbx.createIfMissing` | `true` | Create the file on the first add. |
| `cred.kdbx.watch` | `true` | Reload when the file changes outside apex (KeePassXC, another process). |
| `cred.group` | `credential-use` | Group for new entries. |
| `cred.minLength` | `6` | Shorter secrets are not accepted and not hidden (a short value would hide ordinary text). |
| `cred.approval.minutes` | `15` | How long a proxy approval for "a time window" lasts. |
| `cred.approval.uses` | `0` | Requests of a proxy approval for "requests": `0` means 20. |
| `cred.mobile.enabled` | `true` | Answer credential requests in the OpenCode mobile app. Off: if no desktop or TUI window answers, the request is refused (`no-ui`). |
| `cred.mobile.mode` | `"fallback"` | `fallback`: the phone opens when nothing else answers. `always`: the phone form opens at once, next to the others; the first answer wins. |
| `cred.mobile.showSeconds` | `60` | Seconds the phone page shows values before it clears them. |
| `cred.env.inject` | `false` | Entries with an `apex:env` field become variables in the agent's shell commands. Turn it on with `cred.env.inject: true`. Inert without `cred.kdbx.enabled`. |
| `cred.env.mirror` | `false` | Copy those entries to OpenCode's plain-text `env_secret` table. Read [the warning](#mirror-with-opencodes-env_secret-table) first. |
| `cred.env.machines` | `{}` | Machines, by name, that may receive these variables in commands run on them: `{ "gpu": ["NAME"] }`, or `"*"` for all. Global config only. See [Other machines](#other-machines). |

All keys and texts: [CONFIG.md](CONFIG.md#all-settings). `extras.credentialUse` and `cred.mobile.allowTyped` are retired:
they are accepted so old configs load, and do nothing except log a warning.

## Limits

- **Approvals are not a wall against local code.** They stop the model from acting alone through its tools. A process that
  runs as your OS user and knows the server's password could claim a request and answer it. Do not treat an approval as
  protection against code running as you.
- **`apex_cred_reveal` is full disclosure.** It gives the model a marker, but restoring that marker in a later tool input
  hands the real value to that tool, and whatever the tool prints, the model can see. Prefer a proxy, or `apex_cred_show`,
  which never gives the value to the model.
- **Hiding is by exact value** (plus its URL-encoded, base64, base64url, hex and JSON-escaped forms; encoded forms under 4
  characters are not matched). A secret changed in some other way is not recognised. A value that was removed or replaced
  stays hidden until apex restarts.
- **Secrets shorter than `cred.minLength` (6) are refused and not hidden.**
- **Proxies cover HTTP credentials only** (bearer, basic, api-key). SSH, database and other credentials have no proxy.
- **Shell variables are plain text while a command runs**: in its environment (`env`, `/proc`) and in OpenCode's raw shell
  output file. The model only gets the redacted result.
- **OpenCode's own `experimental.env_secrets` flag** puts the values of its secret table into every shell command, the ones on other machines too. apex does not control that table. With `cred.env.mirror` on, the apex entries with `apex:env` are in it.
- **The mirror writes secrets in plain text** into OpenCode's database.
- **YubiKey challenge-response is not supported.** Use a password, with or without a key file.
- **No remembered approvals** for reveal, show, remove and proxy writes. Each one asks again.
- **Headless capture** (below) only works in your own root session and for new names.

What asks first: every add, edit, remove, show, reveal and proxy open. The first option of each approval is always the
refusal (Deny or Keep). Answers go to the desktop dialog, the TUI dialog or the mobile app, never to the chat.

## Tools

| Tool | What it does | Who decides |
| --- | --- | --- |
| `apex_cred_list` | Names, kinds, hosts and usernames. Never a secret. | none |
| `apex_cred_add` | Adds an entry. You type the secret, or check the one the agent proposes. | You (form) |
| `apex_cred_edit` | Changes an entry. An empty secret keeps the current one. On the phone page, which does not show stored values, an empty URL, username, header or notes also keeps the current value. To clear one, edit from the desktop dialog or the TUI. | You (form) |
| `apex_cred_remove` | Deletes an entry and closes its proxies. | You (approval) |
| `apex_cred_show` | Shows secrets **to you** for 5 minutes, after you approve. The model gets counts and missing names only. | You (approval) |
| `apex_cred_reveal` | Gives the model the secret's `[SECRET:…]` marker. Full disclosure, see Limits. | You, each read |
| `apex_cred_proxy_open` | Opens a local proxy that adds the credential's authentication. | You (approval) |
| `apex_cred_proxy_list` | Lists open proxies. The URL is shown only in the session that opened it. | none |
| `apex_cred_proxy_close` | Closes a proxy by name or id. | none |

No AI advisor takes part in these approvals. Show releases nothing before you approve: the request carries entry names and
fields only, and the values travel in the reply to the one answer that approves. A denial or a timeout returns none.

Secret entry (`apex_cred_add`, `apex_cred_edit`) never falls back to a plain text form: a typed secret would become a stored
form answer. Title, description and reason texts that reach a UI are redacted first.

## Proxies

A proxy is a local listener on `127.0.0.1` that adds the credential's authentication, so the model never handles the secret.

- `bearer` adds `Authorization: Bearer <secret>`. `http-basic` adds basic auth with the username. `api-key` adds the header
  in `fields.header` (default `x-api-key`).
- The base URL is `http://127.0.0.1:<port>/<prefix>`. Append the endpoint path after it. Do not send your own `Authorization`.
- Reads (GET, HEAD, OPTIONS) by default. Writes (POST, PUT, PATCH, DELETE) only when you tick the write box.
- Editing a credential's URL, kind, name or secret, or removing it (also in KeePassXC), closes its proxies.

## Which client answers

Each request goes to every UI that can answer it, up to 4 at once. The first answer or cancel settles it and the other UIs close.

- **Desktop:** a dialog that opens by itself. Esc, the X or a click outside hides it, and a strip above the composer reopens it. Only Cancel cancels the request.
- **TUI:** a dialog.
- **OpenCode mobile app:** a native form, plus a one-time page for entering or showing secrets.

A window that opens or enters a session asks for that session's open requests, so a request sent earlier is still answered.

### Routing by presence

In `fallback` mode, apex uses the presence each Desktop window, Web tab and TUI reports about every 20 s (session, whether
in the foreground, last activity; no content):

- Nothing reports for the session, or a UI is in use (foreground, or input within 2 minutes): the phone form opens only if no UI claims the request within 3 s.
- Only stale or idle UIs (no report in 45 s, or idle over 2 minutes): the phone form opens at once, and a UI can still answer. The first answer wins.

Desktop reports "focused" as "visible": the plugin API has no window-focus signal.

### Desktop dialog

The dialog is a GUI plugin (needs `modules.ui`) that opens by itself when a request arrives. After a change to the plugin's files, reload it and
approve it again in Settings › Extensions › Plugins: its trust is a hash of its files.

## Adding and changing secrets

The secret goes to your form, never into the chat: a masked field in the desktop dialog or the TUI, or the mobile page below.
The agent can propose a secret it already has: it is prefilled for you to check, and the agent never sees the stored value.

Every UI validates the answer before it leaves the client: `kind` must be one of `http-bearer`, `http-basic`, `api-key`,
`generic`, `ssh`, `database`; required fields must be filled; the secret needs at least 6 characters. A failed check keeps the
form open with a message.

## OpenCode mobile app

The mobile app shows native forms but no apex dialogs. With `modules.ui` on and `cred.mobile.enabled` (default on):

- **Approvals** (remove, reveal, proxy open): one native form, one required choice, refusal first, no default. A proxy form adds
  a box for writes, off by default. The form names the credential, the host, whether writes are asked, and the limits.
- **Entry and show:** the secret never goes through the phone form. You type it, or see it, on a one-time **secure page** on
  the tunnel (HTTPS only). The form has one field: a link to the page.
  1. A push says "a credential request is waiting" (no code).
  2. You open the page.
  3. When the browser first opens it, a second push carries a 2-digit code. The page asks for it before **Save** or **Show the
     values**. The code never includes a name, URL or value.
  4. **Send the code again** resends it: 3 times per page at most, 15 s apart.
- apex sends the push only when OpenCode has a device registered. Without a device, entry and show are answered by the
  desktop or TUI only (`no-ui`). Without a tunnel they say `no-tunnel`: run `apex_tunnel` once. Approvals work either way.

The daemon checks the code:

- 3 wrong codes kill the page and cancel the request.
- The first browser that opens the page binds it. Another browser that opens the link ends the page (`contested`) and cancels
  the request.
- Entry: the page holds the values until the plugin takes them once; then the daemon wipes them. Show: the page fetches the
  values once and clears them after `cred.mobile.showSeconds`, or when the tab is hidden.
- Lifetime: 10 minutes for entry. For show, the request's window plus 30 seconds. The page closes when the request settles.

If you answer on the computer while the phone page is open, the phone form and page close. TLS ends on this machine (an
OpenTunnel device tunnel, see [ENDPOINTS.md](ENDPOINTS.md)), so the relay does not see the secret.

Limits of the page: the bound browser gets 30 status checks a minute and at most 20 other requests. The page URL is in the
session form, so anyone who can read the session's forms through OpenCode's API could open the page first. Typing a secret
directly into the phone form is gone.

## Headless capture (API only)

A prompt you send through the API may carry `name=[secret:value]`:

```text
github=[secret:ghp_xxx]  use it for the API calls
```

apex stores `github` and rewrites the prompt (text and metadata) to `github=[secret:github]`, so the value is never kept in
the session.

- Only prompts with no apex origin: automations, webhooks, `tools.run` and agent requests never create entries, even when they
  quote someone's `name=[secret:…]`.
- Only in your root session. In a subagent session the marker is refused.
- New names only: an existing name refuses the prompt. A malformed `[secret:`, or a prompt with agent, file or skill mentions, is refused.
- If the file cannot be written, the prompt is refused: the raw text is never stored.
- Escapes inside the value: `\]` and `\\`. A reference `name=[secret:name]` is not a new secret.
- The new entry is hidden at once, in the text and in every metadata string.

## Environment variables for shell commands

An entry names an environment variable with a plain (not protected) custom field `apex:env`. The variable's value is the
entry's first secret: its password, else `value`, else its first protected custom field. The entry's kind does not matter.

With `cred.env.inject: true` (**off** by default; needs `cred.kdbx.enabled`), every such entry goes into the environment of the **agent's shell
commands on this computer** (commands on another machine: see [Other machines](#other-machines)). The prompt gets only the names, in an `<env-secrets>` block; the model never sees a value, and what a command
prints comes back as a `[SECRET:…]` marker.

- Only the agent's commands get them. Your terminal, automations and other plugins get nothing. Plan checks (`plan.checks`)
  are not injected either. If another plugin rewrites the command in between, nothing is injected and `$NAME` is empty.
- **Nothing is injected** when the file is locked (unreadable, or the password cannot be resolved: apex never asks from inside
  the hook), when redaction is off or in `warn` mode (the log says so once), or when OpenCode's own
  `experimental.env_secrets` flag is on.
- A variable the command already has is never replaced. Refused names include `PATH`, `HOME`, `USER`, `SHELL`, `IFS`,
  `BASH_ENV`, `ENV`, `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `RUBYOPT`, `GIT_SSH_COMMAND`, `LD_*`, `DYLD_*`, `BASH_FUNC_*`,
  `OPENCODE_*`, `APEX_*` and a few more. Names must be uppercase POSIX names. Values under 4 characters are not injected. If two
  entries name the same variable, the first by title wins.
- Every injected value is hidden by the redactor (with its encoded forms) before it enters an environment. With
  [redact.source.enabled](REDACT.md#redaction-at-the-source) the stored result is clean as well.

### Other machines

A command can run on another machine: its `workdir` names one (`gpu:~/work`), or you moved the session there with the `cd` tool. OpenCode gives such a command its own environment, not this computer's. apex sends a stored variable to another machine only when you list that machine:

```jsonc
{
  "cred": {
    "env": {
      "machines": { "gpu": ["GITHUB_TOKEN"], "build1": "*" }
    }
  }
}
```

- The name is the machine's name as the path writes it (`gpu:`). Listed with names: only those variables reach its commands. Listed with `"*"`: every variable does. Not listed: none.
- A session moved with `cd` has no workdir, and apex cannot read the machine's name from it. Its commands get nothing, even for a machine you listed.
- The same command started on two machines at once is not told apart: apex cannot tell which one runs it, so neither gets the variables.
- A command whose text mentions a variable it did not get (`$NAME` or `${NAME}`) gets one line in its result, for example `apex: GITHUB_TOKEN is not set on gpu: apex does not send stored secrets to other machines. The person can allow it with cred.env.machines.` That line has names only, never a value.
- **Whoever controls that machine can read the variables you list for it.** Its commands run as your user there, and the values sit in their environment as plain text. List only machines you control.
- Only the global config counts, as for the rest of `cred`: a repository cannot list a machine.

## Mirror with OpenCode's env_secret table

> **WARNING: OpenCode's `env_secret` table is plain text.** Its `value` column holds secrets unencrypted in OpenCode's
> SQLite database, readable by anything that can read that file and its backups. With the mirror on, apex copies the value of
> every entry with an `apex:env` field there. Off by default. Turn it on only if you accept that: `cred.env.mirror: true`
> (global config only).

The mirror lets you switch between apex's injection and OpenCode's own `experimental.env_secrets`. It syncs when the store
opens or changes, and looks at the table every 30 seconds. The database is the one `usage.dbPath` names.

- Only **global** rows are read or written. Project rows are never touched.
- **The newest side wins and nothing is lost.** If both sides changed, the newer value wins and the other is saved as a new
  entry "`<title> (… conflict <date>)`" with no `apex:env`.
- **Deletions never propagate** in either direction.
- **Turning the mirror off removes nothing.** While mirrored rows remain, the RPC namespace `apex-env` stays registered:
  `mirror.status` and `mirror.remove`, which deletes the rows apex mirrored that still match the `.kdbx`.
- Do not run both: with OpenCode's `env_secrets` flag on, apex does not inject.

## File safety and KeePassXC

The file is a normal KeePass database (KDBX4, Argon2). You can keep it open in KeePassXC while apex works on it.

- Each operation reopens the file. One queue per path plus a lock file `<file>.apex-lock` between processes (a lock older than
  30 s counts as abandoned).
- Writes go to a temporary file (mode `0600`), flushed to disk. Just before the rename apex compares the file's hash. If another
  app saved in between, the operation runs once more on the new content; if it changed again, the write fails and nothing
  is written. Run the tool again.
- In KeePassXC, turn on "reload the database when modified externally". Without it, KeePassXC does not show what apex added
  and a later save from KeePassXC can bring its older copy back.
- apex does not change the recycle-bin setting of your file. With the bin on, a removed entry goes to the bin and apex no
  longer sees it. With the bin off, removal is final.
- Each edit keeps the previous version in the entry's history. A key file (`cred.kdbx.keyFile`) works as in KeePassXC, with or
  without a password.

## Hiding stored secrets

Every stored secret is hidden by its exact value and the encoded forms listed under Limits. A protected field whose value
equals the OS username, the hostname, or a segment of the home or project directory is not masked (it would break paths such
as `/home/<user>/…`). apex logs one warning per entry and field, never the value, and the value still works as a credential.
More about path rules: [REDACT.md](REDACT.md#markers-never-break-paths).

## Events

`credentials.changed` is emitted on the apex bus for every change, from apex or from outside:
`{ changes: [{ action: "added"|"updated"|"removed", name, source: "tool"|"file", credential? }] }`. `credential` holds public
metadata only, never a value.

## Migrating from credential-use

apex never runs `credential-use`. While a `credential-use` entry is configured (in apex's `extras.mcp` or in OpenCode's MCP
configuration), apex refuses to write the file. Remove that MCP entry and point `cred.kdbx` at the same file. See
[MIGRATION-2.1.md](MIGRATION-2.1.md).

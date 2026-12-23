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
| `cred.mobile.enabled` | `true` | Credential forms and the one-time page in the OpenCode mobile app. Off: approvals, show and entry are refused with `no-ui`. |
| `cred.mobile.mode` | `"fallback"` | `fallback`: the phone answers when no Desktop or TUI claims the request within 3 s. `always`: the phone form opens at once, next to them; the first answer wins. |
| `cred.mobile.showSeconds` | `60` | Seconds the mobile page shows the values of `apex_cred_show` before it clears them. |

`extras.credentialUse` is accepted for old configs and does nothing except warn.

## Tools

| Tool | What it does | Who decides |
| --- | --- | --- |
| `apex_cred_list` | Names, kinds, hosts and usernames. Never a secret. | — |
| `apex_cred_add` | Adds an entry. The person types the secret (Desktop dialog, TUI dialog, or the mobile app's page), or checks the one the agent proposes. | Person (form) |
| `apex_cred_edit` | Changes an entry. An empty secret keeps the current one. On the phone page, which does not show the stored values, an empty URL, username, header or notes also keeps the current value; to clear one of them, edit from the Desktop dialog or the TUI. | Person (form) |
| `apex_cred_remove` | Deletes an entry and closes its proxies. | Person (approval) |
| `apex_cred_show` | Shows secrets **to the person** after they approve it (Deny first), in the Desktop dialog, the TUI dialog or the mobile app's page, 5 minutes. The model gets counts and missing names only. | Person (approval) |
| `apex_cred_reveal` | Gives the model the secret's `[SECRET:…]` marker. **Full disclosure**, see below. | Person, each read (Deny first) |
| `apex_cred_proxy_open` | Opens a local proxy that adds the credential's authentication. | Person (approval) |
| `apex_cred_proxy_list` | Open proxies. The URL is shown only in the session that opened the proxy. | — |
| `apex_cred_proxy_close` | Closes a proxy by name or id. | — |

Approvals for reveal, show, remove and proxy writes are the person's only. There is no AI advisor
and no remembered grant for them. Proxy approvals are per request: each `proxy_open` asks again.
Every one of these is answered in the Desktop dialog, the TUI dialog, or the OpenCode mobile app
(a native form, see below), never in the chat, and the first option is always the refusal (Deny or Keep).

Show is an approval too, and nothing leaves before it: the claim for a show request carries the entry names and fields only. The values travel in the reply to the one submit that approves "show", to the UI that approved; a denial or a timeout returns none. On the phone, the values go to the one-time page only after the person types the right code (see "OpenCode mobile app").
With `cred.mobile` on, the phone form opens when no Desktop or TUI claims the request (3 s), and then waits
for the person until the request's timeout. They are refused at once (`no-ui`) only when `cred.mobile.enabled` is
`false`, or when the phone channel cannot open (for entry and show, no tunnel: `no-tunnel`). The tool then tells the
model the person must open Desktop, the TUI or the mobile app. Secret entry (`apex_cred_add`, `apex_cred_edit`) never
falls back to a plain text form: a typed secret would become a stored form answer.

Title, description and reason texts that reach the UI go through apex's redaction engine and
through each stored literal first, so a value never appears in the public `cred.request` event.

### Reveal is full disclosure

`apex_cred_reveal` returns a marker, not the value. But restoring that marker in a later tool input
(a command, a file) hands the real value to that tool, and whatever the tool does with it, the
model can see. Use it only when a proxy cannot do the job, and prefer `apex_cred_show`, which never
gives the value to the model.

### What the approvals do not cover

The approvals are a human-in-the-loop boundary against the model acting alone through its tools. They are
**not** a boundary against a compromised shell: a process running as the same OS user, with access to the
server's password, can claim a request, submit it, read show values and POST prompts. The control-plane rules
that would narrow that are postponed by the owner. Do not treat an approval as protection against local code
running as you.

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

## Which client answers

Each credential request goes to every UI that can answer it, up to 4 at once (`MAX_CLAIMS` in `core/cred-ui.ts`).
The first submit or cancel settles the request, and the other UIs close.

- Desktop (OpenCode Rune): a dialog that opens by itself, from the GUI plugin in `gui/`. Esc, the X or a click outside hides it; a strip above the composer reopens it. Only Cancel cancels the request. The request stays open while the dialog is hidden.
- TUI: a dialog.
- OpenCode mobile app: a native form, plus a one-time page (see "OpenCode mobile app").

A window that opens, reloads or enters a session asks `cred.pending` for that session's open requests, so a request sent before the window existed is still answered there (a claim, not a new request). Each claim names its window's presence instance; a claim whose instance stops reporting (its window is gone) no longer blocks the phone fallback or fills the 4-UI cap.

`cred.mobile.mode` decides when the phone takes part:

- `fallback` (default): the phone form opens by what is on screen (see "Routing by presence" below).
- `always`: the phone form opens at once, next to them.

### Routing by presence

Each Desktop window, Web tab and TUI reports the session it shows to `ui.presence` (`core/ui-presence.ts`), about
every 20 s and on every route change. Reports live 45 s; the server keeps them 10 min. Only metadata goes in: client,
instance, session, directory, whether the window is in the foreground, and the last activity time.

In `fallback` mode, a request on session S is routed by the UIs that show S:

- No report for S at all: the phone form opens only after the 3 s rule, and a UI may still claim. "No report" is unknown,
  not absence: a UI may not have sent its first report yet.
- A UI in use (in the foreground, or with input or a route change within 2 minutes): the phone form opens only if no
  UI claims the request within 3 s.
- Only stale or unfocused UIs (no report within 45 s, or idle for over 2 minutes): the phone form opens at once, and a
  UI may still claim. The first answer wins.
- Without presence data (a test harness that does not attach it): the 3 s rule above.

Desktop reports "focused" as "visible": the plugin API has no window-focus signal, only visibility. The TUI treats
itself as focused while it shows a session, because the TUI plugin API does not expose terminal focus.

### Desktop dialog

The dialog is the GUI plugin in `gui/`. It opens by itself when a request arrives. Esc, the X or a click outside hides it; the strip above the composer reopens it. Only Cancel cancels the request.

The GUI plugin in `gui/` is the same as before. After any change to its files, the person must Reload and approve the
plugin in Settings › Extensions › Plugins. Its trust is a hash of its files, so a changed plugin is not trusted
until it is approved again.

## Adding and changing secrets

The secret goes to the person's form, never into the chat:

- Desktop: the dialog (masked field); the strip above the composer reopens it if you hid it.
- TUI: a masked dialog.
- OpenCode mobile app: a one-time page on the tunnel, with masked inputs (see "OpenCode mobile app").
- The agent can propose a secret it already has. It is prefilled for the person to check, and the
  agent still never sees the stored value afterwards.

If no Desktop or TUI claims the request, the entry goes to the OpenCode mobile app (see below) and waits there for
the person until the timeout. With `cred.mobile.enabled: false`, or when the page cannot be created (no tunnel), it
is refused at once (`no-ui` / `no-tunnel`).

### Validation

Every UI checks the answer at submit, before it leaves the client:

- `oneOf` fields: the value must be one of the allowed ones (for example `kind` is one of `http-bearer`,
  `http-basic`, `api-key`, `generic`, `ssh`, `database`). The GUI and the TUI show them as a select (TUI: ←/→), never as free text.
- Required fields must be filled. The cursor starts on the first empty required field.
- The secret has at least 6 characters.

A failed check keeps the form open with a field-level message; the page answers `422`. The final checks in
`core/cred-tools.ts` stay as a backstop.

## OpenCode mobile app

The official OpenCode Android (and iOS) app renders native session forms but no apex dialogs. With
`cred.mobile.enabled` (default on), apex answers credential requests there with these pieces:

- **Approvals** (`apex_cred_remove`, `apex_cred_reveal`, `apex_cred_proxy_open`): one native form with one required
  single choice, the refusal first (Deny), and no default. A proxy form adds a box for writes, off by default. The
  form's description names the credential, the host, whether writes are asked, and the time and request limits.
  The answer is an option id (and `writes`). Nothing is remembered.
- **Entry** (`apex_cred_add`, `apex_cred_edit`) and **show** (`apex_cred_show`): the secret never goes through the
  phone. The person types it, or sees it, on a one-time **secure page** on the tunnel (HTTPS only).
  - The order is: (1) a notice push with no code, `apex: a credential request is waiting in OpenCode` (id
    `apex-cred:<requestID>`, attention), which is also the device probe; (2) the secure page opens (the form's link);
    (3) when the browser first binds the page, the code push: `apex: code 47 for the secure credential page` (entry) or
    `apex: code 47 to show the credential values` (show), with attention. Each code push (a resend too) goes under
    its own new session, a child of the request's session, archived at once and titled `apex · secure code`; its id
    is `apex-cred:<requestID>:code:<n>` (fresh each time), and its push title is `apex`. The children are deleted
    when the request settles. The code never carries the credential name, the URL or any value, and never a title.
    If the child cannot be created or archived, the code goes under the request's session; if that session is gone,
    nothing is sent.
  - **Resend.** The page's **Send the code again** button sends `POST /resend` (same cookie, CSRF and Origin as
    save). 3 resends per page at most, 15 s apart; the answer is 429 otherwise. The reply never carries the code,
    and the page says how many are left.
  - **Why the code shows even while the session is open.** The OpenCode app drops a push whose session is on screen,
    and the person is usually looking at the form. The code push therefore goes under a hidden child session, not
    the request's session, so it shows in the notification shade even with the session open, the in-app browser
    included. A tapped notification is removed, so the page still tells the person to pull down the shade and read
    the code.
  - The native form has one field: an external link to the page. Its title names the credential (entry) or says
    what is shown (show). No text of the form carries the URL. Desktop and Web do not draw a form with no fields
    left, so the link-only form is invisible there: the phone is the only place the page opens.
  - The page asks for the code before **Save** (entry) or before **Show the values** (show). Its heading names the
    credential and what is asked.
- **Device probe.** apex sends the push only when OpenCode has a device registered. The probe is the `send` hook
  (`registerCredProbe`, `ui.ts`): it notes the `apex-cred:` ids that OpenCode sends, and never reads, logs, stores
  or skips a body. No device, no push API, or a failed send: there is no phone channel. Entry and show are then
  answered by the Desktop, Web or TUI only, and the phone page is closed at once (`no-ui`).
  - Residual: OpenCode counts every stored device, including expired or paused ones. The probe means "a device is
    registered", not "a device is reachable". Another plugin's `send` hook can also skip the push after apex's probe
    has seen it. Then the phone form shows the link with no code, and no push arrives. The person can answer at the
    computer (the Desktop dialog or the TUI takes over the request), or the request times out.

The code lives in the daemon (`daemon/cred-pages.ts`) and in the plugin's memory for the push. It is never in a form,
an event, a log or the registry. The daemon checks it:

- **Tries:** 3 wrong codes per page. A wrong code answers 403 with the tries left; the third kills the page (410),
  and the request is cancelled.
- **Binding:** the first browser that opens the page binds it. Any other browser that opens the link, before or
  after saving, ends the page (410, `contested`) and the request is cancelled. There is no reopening and no "last
  open wins".
- **Entry:** after a save with the right code, the page holds the values. The plugin takes them once, on its next
  step, and the daemon wipes them. A required field left empty answers 422 and keeps the page open (not a wrong code).
- **Show:** the right code verifies the page; the plugin then delivers the values to the daemon, and the page fetches
  them once. The page clears them after `cred.mobile.showSeconds`, or when the tab is hidden.
- **Lifetime:** 10 minutes for entry. For show, the request's window plus 30 seconds. The page is closed when the
  request settles.

Take-over and settling:

- **Take on save.** When the page reaches `submitted` (entry) or the values are delivered and fetched (show), the
  plugin takes the values or confirms the delivery, then closes the phone form and the page and clears the push.
  A form answered by the app (**Completed**) is a no-op. If it arrives without a save, the same form reopens once
  with the title "Save on the page first" and no new push. The next Completed without a save cancels the request.
- **GUI or TUI take-over.** While the phone form or page is open, a `cred.claim` from the Desktop, Web or TUI is
  granted, and its reply carries `phoneOpen: true`. The TUI shows "A phone page is also open; answering here closes
  it." When that claimant submits or cancels, the phone form and the page close and the push is cleared.
- **Settled elsewhere.** Any settle cancels the native form still open, closes the page, clears the push and emits
  `cred.settled`, so the Desktop dialog and the TUI dialog close too.

`cred.mobile.mode: "always"` opens the phone form at once, next to the Desktop dialog or TUI dialog. Without a tunnel,
entry and show say `no-tunnel` (run `apex_tunnel` once; approvals still work with the phone form).

TLS ends on this machine: the tunnel is an OpenTunnel device tunnel whose certificate is issued to this device on
first use (see [ENDPOINTS.md](ENDPOINTS.md)), so the relay forwards encrypted bytes and does not see the secret.

Limits: the bound browser gets 30 status polls a minute and at most 20 other requests per page. Requests without the
current cookie share the listener's 30 a minute, so they cannot push the live page into 429. The page URL, with its
secret, is in the session form: anyone who can read the session's forms (OpenCode's own API) could open the page
first. The first browser to open it holds the page, and the form is cancelled when the request settles.

`cred.mobile.allowTyped` is retired (2.4). Typing a secret on the phone is gone: the key is accepted and ignored,
with one warning at load, so old configs keep working.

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
- Only in the person's root session. A `[secret:` marker in a sub-session is refused: the model writes
  sub-session prompts, and a credential is the person's to give.
- Prompts apex sends itself (advisor, librarian, automations, webhooks, tools.run) carry apexDelivered
  metadata: they are never captured, even when they quote a third party's `name=[secret:…]`.
- A reference `name=[secret:name]` (the form capture leaves behind) is not a new secret: it is neither stored
  nor refused.
- After a capture the new entry reaches the redaction index at once. The value and its encoded forms are
  removed from the text and from every metadata string.

## File safety

- Each operation opens the file again, because another app may have written it.
- One queue per real path in the process, plus a lock file `<file>.apex-lock` between processes
  (several OpenCode servers may run apex at once). A lock older than 30 s is treated as abandoned.
- The file's hash is taken when it is opened. Writes go to a temporary file (mode `0600`) that is
  flushed to disk; the hash is compared just before the rename. If another app saved in between, the
  operation runs again once on the new content; if it changed again, the write fails and nothing is written.
- The rename replaces the file, as KeePassXC's own safe save does. The watcher sees the new inode and
  reloads the index. The recycle bin is off, so a delete is a real delete.

## Using KeePassXC

The file is a normal KeePass database. You can keep it open in KeePassXC while apex works on it.

- Format: KDBX4 with an Argon2 key derivation, as KeePassXC writes it. A key file (`cred.kdbx.keyFile`)
  works as in KeePassXC. A password and key file together work too.
- **YubiKey challenge-response is not supported by apex.** Use a password, with or without a key file.
- In KeePassXC, turn on the option to reload the database when it is modified externally. Without it,
  KeePassXC does not show what apex added until you reopen the file, and a later save from KeePassXC
  can put its older copy back.
- apex writes its entries to the group `credential-use` (`cred.group`). The kind is the custom attribute
  `apex:kind`; protected custom attributes stay protected.
- apex does not change the recycle-bin setting of your file. With the bin on, a removed entry goes to the bin
  and apex no longer sees it; with the bin off, a removal is final.
- Each edit keeps the previous version in the entry's history, as KeePassXC does.
- An edit made in KeePassXC that changes an entry's secret, URL, kind or name (or deletes it) closes that
  entry's open proxies.
- apex never overwrites a save made by KeePassXC: if one lands between apex's read and its rename, apex
  reopens the file and applies the change once. If KeePassXC saves again in that moment too, apex fails
  and writes nothing: run the tool again.
- The safe-save case (KeePassXC writes a temporary file and renames it over the database) is covered by
  `test/cred-store.test.ts`, which simulates it. keepassxc-cli was not run in that test.
- XML parsing uses `@xmldom/xmldom` 0.8 (≥ 0.8.15), bundled with kdbxweb in `dist/kdbxweb.cjs`
  (`npm run build`). apex sets no global `DOMParser`/`XMLSerializer`.

## Redaction

Every stored secret is redacted by its exact value and by these forms: URL-encoded, base64 and
base64url (with and without padding), hex (lower and upper case), and JSON-escaped. Encoded forms
shorter than 4 characters are not matched, so they cannot hit ordinary text. A value revealed
with `apex_cred_reveal` is registered whatever its length. A value that was removed or replaced stays
redacted until apex restarts.

A protected field whose value is not a secret is not masked: one that equals the OS username, the
hostname, or a segment of the home or project directory (masking it would break paths such as
`/home/<user>/…`). apex logs one warning per entry and field, naming them and never the value. The value
still works as a credential. A match that is a whole path segment and reads like a name is also left
readable; see [REDACT.md](REDACT.md#markers-never-break-paths).

## Environment variables for shell commands (2.4.14, opt-in)

An entry names an environment variable with a custom field called `apex:env` (plain, not protected; add it in
KeePassXC, or it arrives with the [mirror](#mirror-with-opencodes-env_secret-table-2414-opt-in) import). The
variable's value is the entry's first secret: its password, else `value`, else its first protected custom field.
The entry's kind does not matter (an `ssh` or `database` entry works too).

`cred.env.inject: true` (needs `cred.kdbx.enabled`; global config only) puts every such entry into the
environment of the **agent's shell commands**. The prompt gets only the names, in an `<env-secrets>` block with
one line on using `$NAME`; the model never sees a value, and what a command prints comes back through the
redactor as a `[SECRET:…]` marker.

- **Which shells.** OpenCode's `create.before` shell hook fires for every command it starts: the agent's `shell`
  tool (also inside Code Mode, in the background and in subagents), the person's `!command`, an automation's
  shell action, and anything calling `POST /shell`. The hook says nothing about who asked, so apex pairs it with
  the `shell` tool's `execute.before` hook (which has the command text) and injects only into a command it
  recognises as the agent's. The person's terminal, automations and other plugins get nothing. Plan checks
  (`plan.checks`) call the shell tool's own `execute` directly, skip the tool hooks, and are not injected.
  Limits: another plugin that rewrites the command between the two hooks makes the pairing fail (nothing is
  injected and `$NAME` is empty); a command the person types with exactly the text of one the agent is starting in
  the same few milliseconds could take its place.
- **Nothing is injected** when the store is locked (file unreadable or password unresolved: apex never asks
  from inside the hook), when redaction is off or in `warn` mode (an injected value would come back in the clear;
  the log says so once), or when OpenCode's own `experimental.env_secrets` flag is on (it injects its own table).
- A variable the command's environment already has is never replaced. Refused names: `PATH`, `HOME`, `USER`,
  `SHELL`, `IFS`, `BASH_ENV`, `ENV`, `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `RUBYOPT`, `GIT_SSH_COMMAND`,
  `LD_*`, `DYLD_*`, `BASH_FUNC_*`, `OPENCODE_*`, `APEX_*` and a few more (`core/env-secrets.ts`). Names must be
  uppercase POSIX names, as in OpenCode. Values shorter than 4 characters are not injected, and two entries
  naming the same variable: the first by title wins.
- Every injected value is registered with the redactor (the same registry as a revealed value, any length from
  4 characters, plus its URL, base64, hex and JSON forms) before it enters an environment.
- **Where the value still is in plain text:** the command's environment (`env`, `/proc`) while it runs, and
  OpenCode's raw shell output file under its data directory (the model only gets the redacted result). With
  [redact.source.enabled](REDACT.md#redaction-at-the-source-2414-opt-in) the stored result is clean as well.

## Mirror with OpenCode's env_secret table (2.4.14, opt-in)

> **WARNING: OpenCode's `env_secret` table is PLAIN TEXT.** Its `value` column holds the secret as ordinary text in
> OpenCode's SQLite database (no encryption), readable by anything that can read that file and its backups. With the
> mirror on, apex copies the value of every entry that has an `apex:env` field there. Do not turn it on unless you
> accept that. Off by default, global config only: `cred.env.mirror: true`.

Purpose: switch freely between apex's injection and OpenCode's own `experimental.env_secrets` (whose API only
answers while its flag is on, so apex writes the database directly, with `PRAGMA busy_timeout` and one short
`BEGIN IMMEDIATE` transaction per sync). The database is the one `usage.dbPath` names (`auto`:
`$XDG_DATA_HOME/opencode/opencode.db`, `APEX_USAGE_DB` wins). It syncs when the store opens or changes, and every
30 seconds it looks at the table (another OpenCode process may write it).

- Only **global** rows (`scope = 'global'`, `scope_key = 'global'`, no project) are read or written. Project rows
  are never touched. A row apex did not mirror is touched only to import it (a new entry titled with the name,
  holding the value, with `apex:env`).
- Row format as OpenCode writes it: id `sec_` + 12 hex digits of time + 14 base-62 characters, `value` as is,
  `time_created`/`time_updated` in ms. apex never creates or migrates the table; if the table or a column is
  missing, nothing is done and one line is logged. Names OpenCode or apex refuse (reserved, lowercase, `PATH`…)
  are skipped, in both directions.
- **Conflicts: the newest wins, and nothing is lost.** apex keeps in plugin storage (key `apex:env-mirror:v1`)
  only a keyed fingerprint of the last agreed value per name. If one side changed, it overwrites the other. If both
  changed (or there was no agreement), the newer wins (the entry's last-modified time against `time_updated`; a tie
  goes to the .kdbx) and the other value is saved as a new entry "`<title> (… conflict <date>)`" with no `apex:env`,
  so it no longer syncs.
- **Deletions never propagate.** A row deleted in OpenCode leaves the entry and is not re-created (until the entry's
  value changes). An entry (or its `apex:env` field) removed from the .kdbx leaves the row (until the row's value
  changes, which imports it again). The one delete apex ever does in the table is the removal below.
- **Turning the mirror off removes nothing.** While rows apex mirrored remain, the log says so once at start and
  the RPC `apex-env` stays registered: `mirror.status` (`{ mirrored, enabled }`) and `mirror.remove`, which
  deletes the rows apex mirrored that still hold the agreed value **and** whose value the .kdbx also holds; the
  rest are kept and listed with the reason (`{ removed, kept }`). Rows OpenCode itself created are not apex's to delete unless
  they were imported and agreed.
- Do not run both: with OpenCode's `env_secrets` flag on, apex does not inject (see above), so the model sees
  one set of values.

## Events

`credentials.changed` is emitted on the apex bus for every change, from apex or from outside the
process: `{ changes: [{ action: "added"|"updated"|"removed", name, source: "tool"|"file", credential? }] }`.
`credential` holds public metadata only, never a value.

## Migrating from credential-use

apex never runs credential-use, even when an entry with that name is in `extras.mcp`: the entry is not
injected, and apex logs why. While a credential-use entry is configured (in apex's `extras.mcp` or in
OpenCode's MCP configuration), apex refuses to write the file, whether `modules.extras` is on or off.

See [MIGRATION-2.1.md](MIGRATION-2.1.md). For the tools, the proxies and the file format see the sections above. In short: remove the `credential-use` MCP entry (apex refuses
to write while it is configured), and point `cred.kdbx` at the same file.

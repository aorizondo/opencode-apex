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
| `apex_cred_add` | Adds an entry. The person types the secret (Desktop card, TUI dialog, or the mobile app's page), or checks the one the agent proposes. | Person (form) |
| `apex_cred_edit` | Changes an entry. An empty secret keeps the current one. On the phone page and the inline view, which do not show the stored values, an empty URL, username, header or notes also keeps the current value; to clear one of them, edit from the Desktop card or the TUI. | Person (form) |
| `apex_cred_remove` | Deletes an entry and closes its proxies. | Person (approval) |
| `apex_cred_show` | Shows secrets **to the person** after they approve it (Deny first), in the Desktop card, the TUI dialog or the mobile app's page, 5 minutes. The model gets counts and missing names only. | Person (approval) |
| `apex_cred_reveal` | Gives the model the secret's `[SECRET:…]` marker. **Full disclosure**, see below. | Person, each read (Deny first) |
| `apex_cred_proxy_open` | Opens a local proxy that adds the credential's authentication. | Person (approval) |
| `apex_cred_proxy_list` | Open proxies. The URL is shown only in the session that opened the proxy. | — |
| `apex_cred_proxy_close` | Closes a proxy by name or id. | — |

Approvals for reveal, show, remove and proxy writes are the person's only. There is no AI advisor
and no remembered grant for them. Proxy approvals are per request: each `proxy_open` asks again.
Every one of these is answered in the Desktop card, the TUI dialog, or the OpenCode mobile app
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

- Desktop (OpenCode Rune): an inline card above the composer, from the GUI plugin in `gui/`.
- TUI: a dialog.
- OpenCode mobile app: a native form, plus a one-time page (see "OpenCode mobile app").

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

### Desktop card

The card is the GUI plugin in `gui/`. After any change to its files, the person must Reload and approve the
plugin in Settings › Extensions › Plugins. Its trust is a hash of its files, so a changed plugin is not trusted
until it is approved again.

## Adding and changing secrets

The secret goes to the person's form, never into the chat:

- Desktop: the inline card above the composer (masked field).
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
  `http-basic`, `api-key`, `generic`, `ssh`, `database`). The GUI, the TUI and the inline view show them as a select (TUI: ←/→), never as free text.
- Required fields must be filled. The cursor starts on the first empty required field.
- The secret has at least 6 characters.

A failed check keeps the form open with a field-level message; the page answers `422`. The final checks in
`core/cred-tools.ts` stay as a backstop.

## OpenCode mobile app

The official OpenCode Android (and iOS) app renders native session forms but no apex dialogs. With
`cred.mobile.enabled` (default on), apex answers credential requests there with two things:

- **Approvals** (`apex_cred_remove`, `apex_cred_reveal`, `apex_cred_proxy_open`): one native form. It has one
  required single choice with the refusal first (Deny or Keep), and no default. A proxy form adds a box for
  writes, off by default. The answer is an option id (and `writes`). Nothing is remembered.
- **Entry and show** (`apex_cred_add`, `apex_cred_edit`, `apex_cred_show`): a native form with two fields.
  - `page`: an external link field. The phone opens it in its browser, one-time page on the tunnel (HTTPS only).
    Tapping it answers the field with `true`. On Android the field shows "Abrir paso" and a "Completado" toggle.
  - `code`: the 2-digit one-time code the page shows (`00` to `99`), typed in the form. The server enforces `^[0-9]{2}$`.

  A generic push notification ("A credential request is waiting in OpenCode", no names) is sent when the form
  opens and cleared when the request settles.

The page is on the daemon (`daemon/cred-pages.ts`), held only in the daemon's memory, with a route of its own
that exists only while the page lives. Its path carries a 32-byte random secret. The daemon chooses the code:
the plugin never receives it, and it checks only the code the person typed. A blind guess succeeds 3 times in 100,
and only clients signed in to this OpenCode server can answer the form, so the code only proves the person looks at the same page.

- **Binding:** the first browser that opens the page binds it. Until the values are saved, opening the link from
  a new browser rebinds the page (new cookie and new code; at most 5 rebinds). A rebind invalidates every earlier
  code: the page never shows a code it has shown before. A stale tab gets `409 reopened`, blanks its code and stops
  polling. After saving, another browser cannot take the page over.
- **Tries:** a wrong code reopens the form on the same page. There are 3 tries in total; the third wrong code
  cancels the request and closes the page.
- A `page` answer that is not `true`, or the deadline, cancels the request, with no value and no retry.

- **Entry:** the page has masked inputs and a Save button. Values stay in the daemon. After the right code is
  verified, the plugin takes them once, and the daemon wipes them.
- **Show:** the code is the approval for delivering the values to that page. After it is verified, the plugin
  delivers the values to the daemon. The page fetches them once and clears them after
  `cred.mobile.showSeconds`, or when the tab is hidden. The response asks the browser to clear its storage.

A secret the agent proposed is not prefilled on the phone: the person types it on the page. Non-secret proposals (name, URL, kind) are prefilled there.

Rules the design keeps: the code field takes only the two digits (`^[0-9]{2}$`, checked by the server); no value,
code or token in an event, in a form draft or answer, in the registry, or in a log; apex never answers a form
itself. Every settle cancels the native form that is still open (`session.form.cancel`), closes the page and
emits `cred.settled`, so the Desktop card and the TUI dialog close too (a TUI selection menu cannot be closed by the
plugin: its answer comes back as `gone`).

`cred.mobile.mode: "always"` opens the phone form at once, next to the Desktop card or TUI dialog. Without a tunnel,
entry and show say `no-tunnel` (run `apex_tunnel` once; approvals still work with the phone form).

TLS ends on this machine: the tunnel is an OpenTunnel device tunnel whose certificate is issued to this device on
first use (see [ENDPOINTS.md](ENDPOINTS.md)), so the relay forwards encrypted bytes and does not see typed secrets.

Limits: the bound browser gets 30 status polls a minute and at most 20 other requests per page. Requests without the current cookie share the listener's 30 a minute, so they cannot push the live page into 429.
The page URL, with its secret, is in the session form: anyone who can read the session's forms (OpenCode's
own API) could open the page first. The first browser to open it holds the page until the values are saved
(see Binding above), and the form is cancelled when the request settles; a stolen URL before the person opens it is the accepted risk of this channel.

## Inline view (Android)

On Android, the credential form can open inside the tool's own card as an MCP App (`ui://apex/cred/<viewID>`),
so the person types the secret where the request is shown, not on a separate page. The native form still opens
with the page link and the code, so iOS, the TUI and any client without a renderer keep the same flow. Its text
adds "or use the form above".

- Renders on Android while the tool runs. Desktop renders MCP Apps only after the tool completes, so Desktop uses
  the apex card. iOS and the TUI have no renderer and keep the native form.
- The view gets a token from the daemon's control API when it is read (`POST /v1/credpages/mint`). A mint does not
  rebind the page and issues no new code. A page keeps up to 3 live inline tokens (`PAGE_INLINE_TOKENS`), so a
  re-render or a second reader does not close the open view; a fourth mint evicts the oldest, which gets `409`
  `reopened`. Mints have their own cap of 30 per page (`PAGE_INLINE_MINTS`) and do not use the rebind cap. Invalid
  inline tokens have their own bucket of 20 a minute per page (`PAGE_INLINE_BAD_PER_MINUTE`), so they cannot rate-limit
  the `/c/` link. A successful save refuses every later save and mint (`409 saved`, `saved`); `status` keeps answering
  with the live tokens until the page settles, when all tokens are zeroed. Trade-off: a mint by someone else (for
  example the model reading the resource) no longer closes the person's view, so it is not a tamper signal; a token
  still never exposes values or the code. The mint carries no values, except the proposed option of a non-secret
  choice field (Kind) when it is in the list, so the view preselects it.
- The view saves with `POST https://<route>.<tunnel>/i/<pageID>/save`, body `{token, fields}`. The token travels in
  the POST body only, never in the URI, path, query or a header. The daemon answers with the 2-digit code in that
  response only (never in the HTML). The person types the code in the native form, as before; the first answer wins.
- The view polls `POST /i/<id>/status` every 3 s. After any settle it gets `410`, clears its inputs and shows
  "Closed". The final tool metadata has no `mcpApp`. A later read of the resource gets a static "closed" view with
  an empty CSP.
- CSP: `connectDomains` is the exact tunnel origin, with no wildcard; `resourceDomains`, `frameDomains` and
  `baseUriDomains` are empty. The page requests carry `Origin: null` and simple headers only, so no preflight is
  needed; `OPTIONS` gets `405`. No cookies on `/i/`.
- The `appCall` from the view never carries a secret: its arguments land in the `permission.asked` bus event
  (`core/src/tool/mcp.ts:247-253`).
- Logs never include the token, the `viewID` or the `/i/` path.

Anything that knows the `viewID` can read `ui://apex/cred/<viewID>` through OpenCode's MCP resource API and get a
token. Each read retires the previous token and uses up the shared rebind quota. Such a caller still cannot finish
the request: the code typed in the native form is what keeps it from completing.

### Threat: the model can read the resource

OpenCode gives the model `read_mcp_resource`, so anything minted at `resources/read` is reachable by the model.
That is why the 2-digit code stays. Without it, a model could read the view, save its own value and settle the
request. With it, a model-made save is visible: the code goes only to the save response, the native form needs it,
and the person's own save then fails with `409`. The worst a model can do by reading the view is force rebinds
until the mint cap is used up (a denial of service); it cannot substitute a value or read the secret back.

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

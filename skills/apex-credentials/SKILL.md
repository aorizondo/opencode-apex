---
name: apex-credentials
description: Manage and use passwords, tokens and API keys with the person's approval, through apex. Store a secret the person types in a form (apex_cred_add) or one you propose for them to check, call services through an approved local proxy (apex_cred_proxy_open), read a value only when approved (apex_cred_reveal), and show values to the person without receiving them (apex_cred_show). Use whenever a task needs authentication, a stored secret, or the person wants to see one.
---

# Managing and using credentials (apex)

You run the whole CRUD yourself; the person approves each step in the Desktop dialog, the TUI dialog or the OpenCode mobile app (a native form), never in the chat (secrets are typed in a form or on a one-time page), prefilled
with what you propose, and can edit it before submitting. Secrets live in a KeePass (KDBX) file
that apex alone writes. Prefer the ways that keep a secret out of the conversation: the person
types it, and requests carry it through a local proxy.

If no Desktop app, TUI or mobile app answers, the tools say so (reason `no-ui`) and nothing opens. Tell the person to open
one, then ask again. A `no-tunnel` answer means the mobile page needs a tunnel (`apex_tunnel`); approvals still work.

## The person must give you a secret

1. `apex_cred_list`: maybe it is already stored.
2. If not, `apex_cred_add` with what you know: `{ "name": "github", "kind": "http-bearer", "url": "https://api.github.com" }`.
   The person sees a form, types the secret and submits. On the phone, a push carries a 2-digit code once the page is open (the person reads it from the notification shade; a resend button asks again); the person
   opens the one-time secure page from the form and types the code there before saving. The secret never goes
   through OpenCode on the phone. A check that fails (for example a kind outside the list, or a secret under
   6 characters) keeps the form open for the person to fix.
3. You get `{ name, kind, host, username }`. Never ask for the secret in the chat, and never
   echo, log or write a secret you come across.

## You already have the secret

You generated a password, or the person handed you a token: propose everything, secret included.

```json
{ "name": "staging-db", "kind": "database", "url": "postgres://db.internal:5432", "username": "app", "secret": "<the value>" }
```

The person sees your values (the secret too, so they can check it), edits what they want and
submits. The answer says whether the stored secret is the one you proposed. `apex_cred_edit` takes
the same fields plus `newName`.

Pick the kind:

| Kind          | The proxy sends                                       |
| ------------- | ----------------------------------------------------- |
| `http-bearer` | `Authorization: Bearer <secret>`                      |
| `http-basic`  | `Authorization: Basic <username:secret>`              |
| `api-key`     | `<header>: <secret>` (header defaults to `x-api-key`) |
| `generic`     | bearer                                                |

A proxy needs an `http(s)` URL: its origin is where the proxy goes. SSH and database kinds have no proxy.

## Call the API

1. `apex_cred_proxy_open { "credential": "github" }`. The person approves it for some minutes
   and/or a number of requests. The approval is **read-only** (GET, HEAD, OPTIONS) unless the person
   ticks the write box: add `"writes": true` when you need POST, PUT, PATCH or DELETE.
2. Use the returned `url` as the base URL and append the endpoint path:

   ```sh
   curl -s http://127.0.0.1:43123/Xy7.../user/repos
   ```

   Do not add an `Authorization` header: the proxy adds the right one.
3. Every `apex_cred_proxy_open` asks the person again. A `403` from the proxy means the approval
   ran out or the method is not allowed: open a new proxy (with `"writes": true` for a write).
4. `apex_cred_proxy_close { "credential": "github" }` when done.
5. `apex_cred_proxy_list` shows open proxies. The URL appears only for proxies this session opened.

## Show a secret to the person

`apex_cred_show { "items": [{ "name": "github" }, { "name": "db", "field": "token" }], "reason": "copy it into the VPN app" }`.
The person sees the values in the Desktop dialog, the TUI dialog or the phone's one-time page; you get only the count and the names that
were not found. Never the value, its length or a fragment. Use it whenever the person wants to see
or copy a secret. `apex_cred_reveal` is for when **you** need the value.

## Change, read or delete

- `apex_cred_edit { "name": "github", "url": "https://api.github.com/v4" }`: the form shows the stored
  public fields with your changes; an empty secret keeps the current one. Changing the URL, kind,
  name or secret closes that credential's proxies.
- `apex_cred_reveal { "name": "github", "reason": "the gh CLI needs GH_TOKEN" }`: the person approves
  this one read and you get a marker `[SECRET:…]`. This is **full disclosure**: restoring the marker in
  a later tool input hands the real value to that tool, and the output may show it. Use it only when a
  proxy cannot do the job, and never repeat the value in a message. If the host shows a marker instead
  of the value, pass the marker as it is in the command or file content; the host restores the value
  when the tool runs.
- `apex_cred_remove { "name": "github" }`: the person confirms first; its proxies close.

## Events

`credentials.changed` fires when a credential is added, updated or removed, by apex or in KeePassXC.
Its data is `{ changes: [{ action, name, source, credential? }] }`: public metadata only.

## Chat capture (only from the person's own message)

When the person writes `name=[secret:value]` in a message, apex stores the entry and rewrites the
message to `name=[secret:name]`. Only new names are accepted; a malformed marker refuses the message.
Do not ask the person to write a secret this way; prefer the form.

## When it fails

| Message | Meaning | What to do |
| --- | --- | --- |
| "No Desktop or TUI is connected and the mobile app did not answer" (`no-ui`) | Nothing could open for the person | Ask the person to open the Desktop app, the TUI or the OpenCode mobile app, then retry |
| "needs an HTTPS tunnel" (`no-tunnel`) | The mobile page cannot be reached | Ask the person to set up a tunnel (`apex_tunnel`), then retry; approvals still work |
| "UI not wired" / "proxy not wired" | This build lacks the form or proxy | Tell the person; the add must be done in KeePassXC |
| "KDBX password does not resolve" | `cred.kdbx.password` is not set or the variable is empty | Tell the person; you cannot fix it |
| "the credential file is locked" / "changed while it was being saved" | Another process wrote the file | Retry once |
| "apex refuses to write the credential file: an MCP server named credential-use is configured" | The old MCP entry is still there | Tell the person to remove it from the MCP configuration |
| "only HTTP credentials can be proxied" / "has no URL" | Wrong kind or no URL | Use `apex_cred_edit` to set the URL, or use the secret through the person's own tools |

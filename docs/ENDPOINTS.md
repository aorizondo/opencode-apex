# Endpoints: public routes, callbacks and the apex daemon

This module lets agents publish a local port on a public HTTPS URL, and receive calls from outside (callbacks with a verified
secret or signature). It runs a small background program, the apex daemon, because OpenCode unloads a directory's plugins after
60 minutes without activity and a tunnel or listener inside a plugin would die with it.

## Turn it on or off

On by default: `modules.endpoints`. It is sensitive (it opens a path from the Internet), so it counts only from your global or
personal config, never from a repository ([CONFIG.md](CONFIG.md)). Nothing starts until you use a tool: the daemon is launched on the
first call to a tool that needs it, and at plugin load only when it already holds routes, webhooks, panels or callbacks.

```jsonc
{ "modules": { "endpoints": false } }
```

- `modules.endpoints: false` removes the tools and the automations bridge, and the plugin no longer launches the daemon.
- `modules.automations: false` keeps the tools but drops the `apex` MCP server ([AUTOMATIONS.md](AUTOMATIONS.md)).
- `apex_daemon({action:"stop"})` stops a running daemon. While a project with the automations bridge is open it starts
  again by itself in about 10 seconds; otherwise the next tool call starts it.

## Example

Ask an agent: "open a public URL for port 3000 for 30 minutes". It calls:

```text
apex_tunnel({ action: "open", port: 3000, ttlMinutes: 30 })   → { id, url }
apex_tunnel({ action: "list" })
apex_tunnel({ action: "close", id: "<id>" })
```

And to receive calls from a service:

```text
apex_callback_create({ name: "github-hook", verify: "github", public: true })   → { url, secretFile }
apex_callback_read({ callback: "github-hook", ack: true })
```

Give the sender the `url` and the secret from `secretFile` (read at run time, never pasted in chat). The packaged skill
`apex-automation` guides agents through this.

## Options

The module has one switch. The tools:

| Tool | What it does |
| --- | --- |
| `apex_tunnel` | `open` (port, optional `host`, `name`, `proxyProtocol`, `ttlMinutes`), `list`, `close` |
| `apex_callback_create` | a URL that keeps each verified call until read. `verify`: `token` (default), `hmac`, `github`, `stripe`, `slack`, `none` (never public). `public: true` publishes it; default local only. `ttlDays` 1 to 30 (default 7) |
| `apex_callback_list`, `apex_callback_read`, `apex_callback_delete` | list, read (`ack: true` removes what was returned) and delete callbacks |
| `apex_plan_panel` | this session's plan as a web page; needs the events module |
| `apex_daemon` | `status` or `stop` |
| `apex_webhook` | deprecated: use `apex_callback_create` ([EVENTS.md](EVENTS.md)) |

Every route or webhook takes `ttlMinutes`: omit it or use 0 for permanent. All settings: [CONFIG.md](CONFIG.md#all-settings).

## Limits

- Whatever you publish with `apex_tunnel` must authenticate its own requests: a random route is not authentication.
- Publishing the OpenCode server's own port is refused. Use OpenCode remote access (`opencode service set remote true`), which has
  its own password.
- Callbacks answer every accepted request with a fixed 200. Services that need a challenge echoed (Slack `url_verification`, Meta
  `hub.challenge`) need a relay in front.
- Unread callback messages are kept for `ttlDays` (7 by default), then deleted.
- Webhook and callback secrets are never returned by the tools, only `secretFile`.
- New tunnels are limited by the OpenTunnel service (about 30 per hour per IP). On a device without a tunnel, the first use issues
  its certificate, which takes about a minute.
- `apex_webhook` also needs the events module on and the OpenCode server address known (`events.server.url`).

## How the daemon works

- One daemon per user; a lockfile keeps it that way. The plugin launches it detached.
- It exits after 10 minutes with nothing to keep: no routes, webhooks, panels, callbacks, open callback or event streams, credential
  proxies or pages, and no calls from a plugin or MCP client.
- After a reboot it comes back when apex loads in any project, if something is registered.
- Runtime: OpenCode's own executable in bun mode (`BUN_BE_BUN=1`). Nothing to install, every platform OpenCode runs on, no
  systemd or launchd.
- Tunnel: the `@opentunnel/client` SDK (pure JavaScript). It uses the device's `default` profile, the same tunnel OpenCode remote
  access uses, and claims its own routes.
- Verification: each webhook or callback has its own random route and secret. The listener checks the signature or token in
  constant time, and only then calls `events.ingest` on loopback. The server password never leaves the machine.
- Every 15 seconds the daemon removes expired routes and webhooks, with each secret file. This happens even with OpenCode closed.
- A plugin with a newer version stops the old daemon and starts its own. The registry is kept.
- The daemon also has a loopback MCP listener (port in `mcp.json`) that serves the `apex` MCP server of every project: events for
  automations, and the plan and workbench views. Each project has its own secret, made from a key in `bridge.json` (0600). While a
  project has an OpenCode location loaded, it holds a stream on this listener, and that keeps the daemon from exiting for idleness.
  See [AUTOMATIONS.md](AUTOMATIONS.md).

```text
Internet ─HTTPS─▶ OpenTunnel ─▶ apex daemon ─┬─ webhook listener (127.0.0.1) ── verify ──▶ events.ingest (local, Basic auth)
                                             ├─ callback listener (only /cb/<id>)
                                             └─ route ──▶ any local port
                  control API (127.0.0.1, token; never routed) ◀── plugin tools
                  cred pages (127.0.0.1, one route per live page) ◀── your phone's browser (CRED.md)
```

### Files

In `<XDG_STATE_HOME or ~/.local/state>/opencode-apex/` on every OS. `APEX_DAEMON_HOME` overrides the location.

| File | What |
| --- | --- |
| `daemon.json` (0600) | pid, control port, control token, version |
| `daemon.lock` | single-instance lock (pid) |
| `registry.json` (0600) | tunnels, webhooks (with their secrets), how to reach each project's server |
| `mcp.json` (0600) | port and token of the daemon's MCP Events listener |
| `callbacks/` | callback records and unread messages |
| `secrets/<id>.secret` (0600) | each webhook or callback secret, for configuring the sender without pasting it |
| `daemon.log` | daemon log |

Credential pages are not in any file: their ids, secrets, one-time codes and typed values live in the daemon's memory, and a
daemon restart ends them.

### Network

The daemon inherits OpenCode's environment. `HTTPS_PROXY`, `NO_PROXY` and `OPENTUNNEL_CA_CERT` apply (OpenTunnel does not
support a SOCKS proxy). `OPENTUNNEL_API` points the daemon at a self-hosted OpenTunnel server. After changing any of these, run
`apex_daemon({action:"stop"})`; the daemon starts again with the new values (by itself, or on the next tool call).

### Security

- The control API listens on 127.0.0.1 and needs a token from a 0600 file. The tunnel never routes it.
- Behind OpenTunnel every request arrives from 127.0.0.1 with a `Host` the visitor chose. The listener uses `Host` only to
  **select** a webhook; the signature decides.
- Credential pages (`daemon/cred-pages.ts`) are served only over the tunnel's HTTPS. Their path secret (32 random bytes) is
  compared in constant time and lives only in memory. The first GET binds the page to that browser (`__Host-` cookie). A second
  browser never takes the page over: its request ends the page (`contested`) and the credential request is cancelled. The 2-digit
  code reaches the person only in the phone push, is typed on the page before save or show, and 3 wrong codes end the page.
  Every POST needs that cookie, a CSRF token and a matching `Origin`. Requests from the bound browser have their own budget (30
  status polls a minute per page, at most 20 other requests per page), so someone holding the link cannot push the live page into
  429. Unknown paths answer 404. Without a tunnel hostname, creating a page answers `no-tunnel` and creates nothing.

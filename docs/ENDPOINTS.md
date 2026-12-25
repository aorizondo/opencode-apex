# Endpoints: OpenTunnel routes and verified webhooks

This module lets agents receive webhooks and publish local ports on public HTTPS URLs. Each one can be temporary (it has a TTL) or permanent. The agent-facing guide is the packaged skill `apex-automation`.

## Architecture

```
 Internet ─HTTPS─▶ OpenTunnel ─▶ apex daemon ─┬─ webhook listener (127.0.0.1) ── verify ──▶ POST events.ingest (local, Basic auth)
                   <route>.<id>.opentunnel.xyz └─ route ──▶ any local port
                                 control API (127.0.0.1, token; never routed) ◀── plugin tools, events.ingest forwards
                                 MCP Events (127.0.0.1, own token; never routed) ◀── OpenCode automations (server "apex")
                                 cred pages (127.0.0.1, one route per live page) ◀── the person's phone browser (docs/CRED.md)
```

Cred pages are one-time pages for credential entry and show from the OpenCode mobile app. Each live page gets its own random route, which exists only while the page lives (its TTL is the request's deadline); the listener serves only `/c/<id>.<secret>`, nothing else.

The MCP Events listener turns accepted `events.ingest` calls into `apex.event` triggers for
OpenCode automations; see [EVENTS.md](EVENTS.md#automations-apexevent-as-a-trigger-opencode--241).

- **Why a daemon?** OpenCode unloads a directory's plugins after 60 minutes without activity, and a tunnel or listener inside the plugin dies with it.
  - The daemon is a separate process, **one per user**, and a lockfile keeps it that way.
  - The plugin launches it detached on the first `apex_webhook` / `apex_tunnel` call, and again on plugin load whenever its registry is not empty.
  - With the automations bridge on (the default), the bridge reads the daemon's port and token without starting it: it pings every 60 s while the daemon runs and every 5 s (`APEX_MCP_IDLE_PING_MS`) while it is absent. Event automations need the daemon running first, so run `apex_daemon({action:"status"})` once on a fresh machine.
  - It exits after 10 minutes with nothing to keep: no routes, no webhooks, no open event streams and no calls from a plugin or MCP client.
  - After a reboot, it comes back when apex loads in any project.
- **Runtime:** OpenCode's own executable in bun mode (`BUN_BE_BUN=1`).
  - Nothing to install, and it runs on every platform OpenCode runs on.
  - No systemd or launchd involved.
- **Tunnel:** the `@opentunnel/client` SDK, which is pure JavaScript.
  - It uses the device's `default` profile, the same tunnel OpenCode remote access uses, and claims **its own routes**.
  - Routes are cheap; new tunnels are limited to about 30 per hour per IP.
  - On a device without a tunnel, the first use issues its certificate, which takes about a minute.
- **Webhooks:** the daemon is the intermediate program between the Internet and OpenCode's RPC.
  - Each webhook has its own random route and secret.
  - The listener verifies the signature or token in constant time.
  - Only then does it call `events.ingest` on loopback. The server password never leaves the machine.
- **TTL:** every 15 seconds the daemon removes expired routes and webhooks, along with each webhook's secret file. This happens even with OpenCode closed.
- **Updates:** a plugin with a newer version stops the old daemon and starts its own. The registry is kept.

## Files

They live in `<XDG_STATE_HOME or ~/.local/state>/opencode-apex/` on every OS. `APEX_DAEMON_HOME` overrides the location.

| File | What |
| --- | --- |
| `daemon.json` (0600) | pid, control port, control token, version |
| `daemon.lock` | single-instance lock (pid) |
| `registry.json` (0600) | tunnels, webhooks (with their secrets), how to reach each project's server |
| `mcp.json` (0600) | MCP Events port and token, reused across restarts so OpenCode's `apex` MCP entry stays valid |
| `secrets/<hook>.secret` (0600) | each webhook's secret, for configuring the sender without pasting it |
| `daemon.log` | daemon log |

Cred pages (`daemon/cred-pages.ts`) are not in any file: their IDs, secrets, one-time codes and typed values live in the daemon's memory only, and a daemon restart ends them.

## Security

- The control API listens on 127.0.0.1 and needs a token from a 0600 file. The tunnel never routes it.
- Behind OpenTunnel, every request arrives from 127.0.0.1 with a `Host` the visitor chose. The webhook listener uses `Host` only to **select** a webhook; the signature decides.
- Whatever you publish with `apex_tunnel` must authenticate its own requests: a random route is not authentication.
- Webhook secrets are never returned by the tools, only `secretFile`.
- The MCP Events listener is loopback only, needs its own token (in OpenCode's MCP config and `mcp.json`, 0600) and serves only the `2026-07-28` protocol. It exposes no tools: it only streams events already accepted by `events.ingest`.
- Publishing the OpenCode server's own port is refused. Use OpenCode remote access (`opencode service set remote true`), which has its own password.
- Cred pages (`daemon/cred-pages.ts`) are served only over the tunnel's HTTPS, never on a localhost URL. The path secret (32 random bytes) is compared in constant time and lives only in memory. The first GET binds the page to that browser (`__Host-` cookie). A second browser never takes the page over: its request ends the page (`contested`) and the credential request is cancelled. The 2-digit code reaches the person only in the phone push, is typed on the page before save or show, and 3 wrong codes end the page. Every POST needs that cookie, a CSRF token and a matching `Origin`. Requests from the bound browser (current cookie) have their own budget: 30 status polls a minute per page, and at most 20 other requests per page. Everything else shares the listener's 30 requests a minute, so someone holding the link cannot push the live page into 429. Unknown paths answer 404, and 429 above 60 a minute.
- The control API routes `/v1/credpages` create, verify, take, deliver, close and status a page; the plugin calls them (core/cred-pages-client.ts). Without a tunnel hostname, `create` answers `no-tunnel` and creates nothing.

## Network

The daemon inherits OpenCode's environment:

- `HTTPS_PROXY` / `NO_PROXY` and `OPENTUNNEL_CA_CERT` apply. OpenTunnel does not support a SOCKS proxy.
- `OPENTUNNEL_API` points the daemon at a self-hosted OpenTunnel server.

After changing any of these, run `apex_daemon({action:"stop"})`; the next tool call starts the daemon with the new values.

## Turning it off

- `"modules": { "endpoints": false }` removes the tools and the automations bridge, and the plugin no longer launches the daemon.
- `"modules": { "automations": false }` keeps the tools but drops the `apex` MCP server; the daemon is then launched only for routes and webhooks.
- `apex_daemon({action:"stop"})` stops a running daemon.

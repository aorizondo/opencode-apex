---
name: apex-endpoints
description: Expose things on the Internet with opencode-apex, any OS, no tunnel CLI. Use when a service (GitHub, Stripe, Slack, n8n, any HMAC or token sender) must call in and wake an agent (callbacks, see apex-callbacks), or to publish a local port (service, API, demo) on a public HTTPS URL, temporary or permanent. Tools apex_tunnel, apex_callback_create, apex_daemon via OpenTunnel and the apex daemon.
---

# Public endpoints (apex daemon + OpenTunnel)

## Model

```
Internet ──HTTPS──▶ OpenTunnel ──▶ apex daemon (one per user, outside OpenCode)
                    <route>.<id>.opentunnel.xyz  ├─ callback URL (apex_callback_create): verify → store → callback.received
                                                 └─ route → any local port (your service)
```

- The daemon keeps routes and callbacks alive. One process per user, launched by the plugin with
  OpenCode's own binary. It survives the 60-min plugin unload and OpenCode restarts.
- Starts on first tool call. With nothing left to keep, it exits after 10 min. After a reboot it
  comes back when apex loads in any project.
- OpenTunnel: the daemon adds its **own routes** to this device's tunnel. TLS ends on this machine.
- Every entry belongs to this project: **temporary** (`ttlMinutes`) or **permanent** (no TTL). The
  daemon removes temporary ones on time, even with OpenCode closed.
- The `apex` MCP server that feeds automations is not the daemon: OpenCode starts it over stdio.

## Pick the tool

| You need | Use |
| --- | --- |
| A service must call in and wake an agent | **`apex_callback_create`** (skill `apex-callbacks`) |
| A port you started (API, microservice, dev server, demo) on a public URL | **`apex_tunnel`** |
| Daemon state or stop | **`apex_daemon`** |

`apex_webhook` still works but is deprecated (2.1): it logs one warning. Use `apex_callback_create`.

## Callback URLs: `apex_callback_create`

- `verify`: `token` (default: header `X-Apex-Token` or `Authorization: Bearer`; query only with
  `tokenIn: "query"`), `hmac`, `github`, `stripe`, `slack`, `none`.
- Returns `{id, url, secretFile}`. The secret is never returned: read `secretFile` at run time.
- Every accepted request gets a fixed 200; a failed verification gets 401. Slack `url_verification`
  and Meta `hub.challenge` are not echoed by apex: put an intermediary (n8n or a relay) in front.
- Callbacks reach agents through automations with the `apex` triggers (skill `apex-callbacks`).

## Tunnels: `apex_tunnel`

```jsonc
apex_tunnel({ "action": "open", "port": 5173, "ttlMinutes": 30 })          // → { id, route, url }
apex_tunnel({ "action": "open", "port": 3000, "name": "demo" })            // https://demo.<id>.opentunnel.xyz, permanent
apex_tunnel({ "action": "list" })  ·  apex_tunnel({ "action": "close", "id": "<id or route>" })
```

- Routes are random by default (16 hex chars, never in certificate logs). Use `name` only when a
  readable URL matters.
- `proxyProtocol: "v2"` sends the visitor IP to the app. Only if the app expects a PROXY header.
- The OpenCode server port is refused: that is what remote access is for.

Your own service behind a route:
- **Listen on `127.0.0.1`.** The tunnel reaches loopback; `0.0.0.0` also exposes it to the LAN.
- **Authenticate every request.** Behind the tunnel every request comes from `127.0.0.1` with a
  `Host` the visitor chose: "is it local?" checks are worthless. A random route is not authentication.
- **The route does not keep the process alive.** Run the service so it survives the session. Match
  the route lifetime to the process: TTL for temporary ones; close the route when the process stops.

## Temporary or permanent

- **Temporary:** always set `ttlMinutes` for tests, demos, one-off callbacks (OAuth redirect,
  payment test), anything "for now". The daemon removes it on time; a callback also loses its URL
  and secret file.
- **Permanent:** omit `ttlMinutes` only when the user wants it to stay. Tell them how to remove it.
- The URL stays the same while the device tunnel exists.

## When it is not reachable

`apex_daemon({action:"status"})` returns `tunnel.state` and the `log` file:
- `connected`: fine.
- `provisioning`: first tunnel on this device. The certificate takes ~1 min; then `url` appears in `list`.
- `reconnecting`: network dropped. Retries on its own.
- `error`: read `lastError`.

Proxy and network:
- Corporate proxy or custom CA: the daemon honours `HTTPS_PROXY` / `NO_PROXY` and `OPENTUNNEL_CA_CERT`.
  SOCKS is not supported.
- Self-hosted OpenTunnel server: set `OPENTUNNEL_API` in OpenCode's environment.
- After changing any of these: `apex_daemon({action:"stop"})` so it restarts with them.

## Before you call it done

1. Send one real request through the public `url`: a real delivery for a callback; `curl -i <url>`
   (with credentials) for a service.
2. Send a **bad** request and check it is refused: wrong signature or token → `401`.
3. Tell the user: the URL and what it reaches; temporary (until when) or permanent; how to remove it;
   the callback or automation id, if any.

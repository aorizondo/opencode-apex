---
name: apex-endpoints
description: Expose things on the Internet with opencode-apex, any OS, no tunnel CLI. Use when a service (GitHub, Stripe, Slack, n8n, any HMAC or token sender) must call in and wake an agent, or to publish a local port (service, API, demo) on a public HTTPS URL, temporary or permanent. Tools apex_webhook, apex_tunnel, apex_daemon via OpenTunnel and the apex daemon.
---

# Public endpoints (apex daemon + OpenTunnel)

## Model

```
Internet ──HTTPS──▶ OpenTunnel ──▶ apex daemon (one per user, outside OpenCode)
                    <route>.<id>.opentunnel.xyz  ├─ webhook: verify signature → events.ingest (local) → subscription → agent
                                                 └─ route → any local port (your service)
```

- The daemon keeps routes and webhooks alive. One process per user, launched by the plugin with OpenCode's own binary.
  - Survives the 60-min plugin unload and OpenCode restarts. Works with any init system and on Windows.
  - Starts on first tool call. With nothing left to keep, exits after 10 min.
  - After reboot, comes back when apex loads in any project.
- OpenTunnel: the daemon adds its **own routes** to this device's tunnel (same one OpenCode remote access uses). TLS ends on this machine. New routes are cheap; new tunnels limited to ~30/hour per IP.
- Every entry belongs to this project: **temporary** (`ttlMinutes`) or **permanent** (no TTL). The daemon removes temporary ones on time, even with OpenCode closed.

## Pick the tool

| You need | Use |
| --- | --- |
| A service must call in and wake an agent | **`apex_webhook`**: no code |
| A port you started (API, microservice, dev server, demo) on a public URL | **`apex_tunnel`** |
| A sender **you control** on another machine must call OpenCode's RPC itself | Not this skill: OpenCode remote access (skill `apex-callbacks`, Step 3) |

Prefer a source's **outbound** mode (WebSocket, polling) when it has one: nothing is exposed (skill `apex-callbacks`).

## Webhooks: `apex_webhook`

1. **Subscribe first** with `apex_subscribe`, so the first event lands somewhere: filter on `source` (and `type`); say in the template that the payload is third-party data.
2. **Create:**
   ```jsonc
   apex_webhook({ "action": "create", "name": "gh-acme-api", "provider": "github", "ttlMinutes": 0 })
   // → { url, secretFile, secretShell: "cat '<file>'", source: "github", route, next }
   ```
   - `provider`:
     - `github`: `X-Hub-Signature-256`.
     - `stripe`: `Stripe-Signature`, 5-min replay window. Pass its `whsec_…` as `secret`.
     - `slack`: signing secret, 5-min replay window, as `secret`. `url_verification` challenge answered for you.
     - `hmac`: HMAC-SHA256 of raw body, hex or base64, in `header` (default `X-Signature`). `sha256=` prefix accepted.
     - `token`: `Authorization: Bearer`, `X-Apex-Token` or `?token=`. For senders that cannot sign (n8n, curl, IFTTT).
   - No `secret` → random one generated. **Never returned**: only `secretFile` (`0600`).
   - Configure the sender by reading the file at run time, e.g.:
     `gh api repos/OWNER/REPO/hooks -f config[url]=<url> -f config[secret]="$(cat '<secretFile>')" -f config[content_type]=json -f 'events[]=pull_request'`.
     Never paste the secret in chat.
3. **What the agent receives:**
   - `source`: provider, or your `source`.
   - `type` by provider: GitHub `pull_request.opened`; Stripe `invoice.paid`; Slack the event type; hmac and token `X-Event-Type`, else `payload.type`.
   - `eventID`: `<name>:<delivery id>`. Redelivery not delivered twice.
   - `payload`: parsed body plus `_webhook: {name, provider, headers}`. Signatures and tokens left out of `headers`.
4. **What the sender gets back:** `202` verified and delivered; `401` bad or missing signature, nothing delivered; `503` OpenCode down (Stripe and Slack retry; GitHub shows it under "Recent deliveries").
5. **Check:** `apex_webhook({action:"list"})` shows `stats` (`ok` / `rejected` / `failed`) and `lastError`. Send one real test delivery; watch the agent wake.

## Ports: `apex_tunnel`

```jsonc
apex_tunnel({ "action": "open", "port": 5173, "ttlMinutes": 30 })          // → { id, route, url }
apex_tunnel({ "action": "open", "port": 3000, "name": "demo" })            // https://demo.<id>.opentunnel.xyz, permanent
apex_tunnel({ "action": "list" })  ·  apex_tunnel({ "action": "close", "id": "<id or route>" })
```

- Routes random by default: 16 hex chars, never in certificate logs. Use `name` only when a readable URL matters.
- `proxyProtocol: "v2"` sends visitor IP to the app. Only if the app expects a PROXY header.
- The OpenCode server port is refused: that is what remote access is for.

Your own microservice behind a route:
- **Listen on `127.0.0.1`.** Tunnel reaches loopback; `0.0.0.0` also exposes it to the LAN.
- **Authenticate every request.** Behind the tunnel every request comes from `127.0.0.1` with a `Host` the visitor chose: "is it local?" checks are worthless. A random route is not authentication.
- **To wake agents:** call `events.ingest` (`apex_callback_endpoint`; read the password from its file on every call). It wakes only a subscription with `deliverAs: "prompt"` or `resume: true` (`apex_subscribe` defaults to prompt; config-file subscriptions default to a silent note). If it only turns a third-party call into an event, use `apex_webhook` and write no service.
- **The route does not keep the process alive.** Run the service so it survives the session (skill `apex-callbacks`, `references/run-anywhere.md`). Match the route lifetime to the process: TTL for temporary ones; close the route when you stop the service.

## Temporary or permanent

- **Temporary:** always set `ttlMinutes` for tests, demos, one-off callbacks (OAuth redirect, payment test), anything "for now". The daemon removes it on time; a webhook also loses its URL and secret file.
- **Permanent:** omit `ttlMinutes` only when the user wants it to stay. Tell them how to remove it (`delete`, `close`).
- URL stays the same while the device tunnel exists.

## When it is not reachable

`apex_daemon({action:"status"})` returns `tunnel.state` and the `log` file:
- `connected`: fine.
- `provisioning`: device's first tunnel. Certificate takes ~1 min; then `url` appears in `list`.
- `reconnecting`: network dropped. Retries on its own.
- `error`: read `lastError`.

Proxy and network:
- Corporate proxy or custom CA: the daemon honours `HTTPS_PROXY` / `NO_PROXY` and `OPENTUNNEL_CA_CERT`. SOCKS not supported.
- Self-hosted OpenTunnel server: set `OPENTUNNEL_API` in OpenCode's environment.
- After changing any of these: `apex_daemon({action:"stop"})` so it restarts with them.

## Before you call it done

1. Send one real request through the public `url`: a real delivery for a webhook; `curl -i <url>` (with credentials) for a service.
2. Send a **bad** request and check it is refused: wrong signature or token → `401`.
3. Tell the user: the URL and what it reaches; temporary (until when) or permanent; how to remove it; the subscription id, if any.

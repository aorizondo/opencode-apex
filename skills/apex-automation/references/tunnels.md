# Public ports: `apex_tunnel`

```jsonc
apex_tunnel({ "action": "open", "port": 5173, "ttlMinutes": 30 })    // → { id, route, url }
apex_tunnel({ "action": "open", "port": 3000, "name": "demo" })      // https://demo.<id>.opentunnel.xyz, permanent
apex_tunnel({ "action": "list" })  ·  apex_tunnel({ "action": "close", "id": "<id or route>" })
```

- Routes are random by default; use `name` only when a readable URL matters. `proxyProtocol: "v2"` only if the app expects a PROXY header.
- The OpenCode server port is refused: that is what OpenCode's remote access is for.
- **Listen on `127.0.0.1`.** `0.0.0.0` also exposes it to the LAN.
- **Authenticate every request.** Behind the tunnel every request comes from `127.0.0.1` with a `Host` the visitor chose:
  "is it local?" checks are worthless, and a random route is not authentication.
- The route does not keep your process alive. Match the route's life to the process: a TTL for temporary ones, close it when the process stops.
- Set `ttlMinutes` for tests and demos. Omit it only when the person wants it to stay, and tell them how to remove it.

## When it is not reachable

`apex_daemon({action: "status"})` returns `tunnel.state` and the `log` file: `connected` is fine; `provisioning` is the first
tunnel on this device (about a minute); `reconnecting` retries by itself; `error`: read `lastError`. The daemon honours
`HTTPS_PROXY`, `NO_PROXY` and `OPENTUNNEL_CA_CERT` (no SOCKS), and `OPENTUNNEL_API` for a self-hosted server, set in
OpenCode's environment. After changing any, `apex_daemon({action: "stop"})` so it restarts with them.

## Before you call it done

1. Send one real request through the public `url`: a real delivery for a callback, `curl -i` with credentials for a service.
2. Send a **bad** request (wrong signature or token) and check it is refused with 401.
3. Tell the person: the URL and what it reaches, temporary (until when) or permanent, how to remove it, the callback and automation ids.

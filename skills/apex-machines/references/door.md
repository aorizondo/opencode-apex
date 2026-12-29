# Operating the door

The door hands the worker and a join string to a machine that cannot reach this computer. It is optional, off by default, and
experimental. Read [the door in the docs](../../../docs/MACHINES.md#the-door) for the design and the threat model first.

## Turn it on

1. The person sets, in the **global** apex config (a repository cannot):

   ```jsonc
   { "machines": { "door": { "enabled": true, "publicUrl": "https://door.example.com", "fixed": "names", "fixedNames": ["build1"], "tokenInQuery": false } } }
   ```

   `enabled` must be on before the agent may start it. The person decides; do not set it yourself.
2. `apex_machine_door {action: "start"}` (build only). The first start makes the token and stores it in apex's credentials store as
   `apex-machines-door`. It starts with the plugin from then on while `enabled` is on.
3. `apex_machine_door {action: "status"}` shows the state, the port and the public URL. The token is never answered. The person reads it
   on screen with `apex_cred_show` (name `apex-machines-door`) when they need it.

A token door needs the credentials store open and unlocked: `cred.kdbx.enabled: true`, which is off by default. Without it, `start` and `rotate` answer that the store is locked. An `open` door needs no token, but `rotate` still writes to the store.

## Rules

- `fixed` says which machines may take a fixed name: `names` (only `fixedNames`; with an empty list none, the default), `any`,
  or `off`. A name that receives secrets (`cred.env.machines`) or belongs to a provider (`environments`) is never fixed.
- `open: true` lets any host that knows the address join without a token. It logs a warning, and it refuses fixed names. Do not
  turn it on on your own initiative; only the person asks for it, and turns it off when they are done.
- Only the build agent starts, stops or rotates the door. Any agent may read its status.
- `publicUrl` must be `http` or `https` with no path, query, fragment, user name or password. Otherwise the door is refused and shows `failed` with the reason. Restarting does not fix it: change the setting.
- Do not set `host` to a non-loopback address on your own: the door then listens in plain HTTP on that address, with no TLS.
- The door reads its worker file once, when it starts. A changed `machines.worker` reaches hosts only after a door restart (`start`, or `rotate`, which restarts it).

## Rotate the token

`apex_machine_door {action: "rotate"}` stores a new token first, then restarts the door on the same port. The old token gets 401 from then on on `/ree/worker-id.sh` and `/ree/join`, so a host that still holds it cannot get a new script or join string. The link and the workers' updates need no token and are not affected. Restarting the door cuts every machine link through it; the workers reconnect when it is back. If the door is not running, `rotate` fails after the new token is stored; the next `start` uses it.

## Stop it

`apex_machine_door {action: "stop"}` (build only), or `npx -p opencode-apex apex-machines door stop` from a terminal. Stopping
deletes the runtime secrets file (`machines-door.json`) and cuts every machine link through the door; the workers reconnect when it starts again. Starting it again needs the token, which the credentials store still has.

## What a host runs

- `GET /ree/worker-id.sh?name=<prefix>[&fixed=1]`: a shell script. It chooses the runtime (`APEX_MACHINE_RUNTIME`, else a node with
  a global WebSocket, else bun, else it stops with the message about Node 22 or newer, or Bun), downloads the worker, joins the
  machine with the join string (it stores it; the worker is not started), and writes the update source. Then the host runs the worker: see [After the script](../../../docs/MACHINES.md#after-the-script).
- `GET /ree/join?name=<prefix>[&fixed=1]`: the name and join string, as text.
- `GET /ree/worker.mjs` and `GET /ree/worker.json`: the worker and its manifest.

Other paths answer 404. The machine link, `/api/experimental/machine/link`, is the one other path the door passes on: a single WebSocket opening (see the [threat model](../../../docs/MACHINES.md#threat-model)).

## Re-provision a host

- The token reaches a host only in the command that fetches `/ree/worker-id.sh` or `/ree/join`. With `tokenInQuery` on, that command carries it in the URL, so the process list and the shell history of the host can show it.
- After a rotation, a request for a new script or join string with the old token gets 401: fetch it again with the current token. The link and the workers' updates do not depend on the token.
- With `machines.door.tokenInQuery: false` the token must come in the header. A request to `/ree/worker-id.sh` or `/ree/join` with it in the query gets 401.
- Planned for apex 2.6: the door accepts the token in the header only, for `/ree/worker-id.sh` and `/ree/join`. In 2.5 the query form works while `tokenInQuery` is on (its default). Set `tokenInQuery` to `false` now if the header-only behaviour is wanted.
- A host set up by ree's own door uses a token in its URL. Apex's door ignores a token on its manifest and worker. Such a host moves to apex's worker only with `--auto-update` and an update source that offers 0.2.2 (apex's door does).

## Troubleshooting by symptom

The log is `door.log` in `<XDG_STATE_HOME or ~/.local/state>/opencode/machines`. It holds one line per request
(`GET <path> <status>`), one per invitation (`invited <name>`) and one per link attempt, with the token shown only as `fp:<8 hex digits>`.

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| log: `401` on `/ree/worker-id.sh` or `/ree/join` | the token is missing, wrong, or was rotated, or it is in the query while `tokenInQuery` is off | give the request the current token (`Authorization: Bearer`, or the query while `tokenInQuery` is on). `/ree/worker.mjs` and `/ree/worker.json` never answer 401 |
| log: `403` with `fixed=1 is refused` | the name is not in `fixedNames`, or the door is `open`, or `fixed` is `off` | add the name to `fixedNames` (only if the person agrees), or drop `fixed=1` |
| log: `404` | a path other than the four fixed ones | check the script's URL |
| log: `502: <reason>` (`invite failed` when the reason is unknown) | the OpenCode server refused the invitation | check `machines.server.url` and its password, and that the server runs with the `machines` flag |
| status: `daemon-down` | the apex daemon is not running (nothing was started) | start OpenCode or the daemon, then start the door |
| "the door did not start: no OpenCode server address" | `machines.server.url` is not set and apex has no address for the server | set `machines.server.url` in the global config |
| the script stops: "Node 22 or newer, or Bun, is required; found …" | the host has no runtime the worker accepts | install Node 22 or newer, or Bun, on the host, or set `APEX_MACHINE_RUNTIME`; Debian 13's system node is 20 |
| the worker exits 2: "needs a global WebSocket" | the runtime is too old | the same fix as above |
| the machine joins but stays offline | the link does not reach the server | check that the door's address (`publicUrl`, or the tunnel) reaches the door, and that the server runs with the `machines` flag. `machines.server.linkUrl` does not apply to machines the door joins |
| log: `GET /api/experimental/machine/link refused` | `not a bare WebSocket opening` (400), or the server did not answer 101 (502) | a worker sends exactly one opening; check `machines.server.url` and the `machines` flag on the server |
| "door-off" from a tool | `machines.door.enabled` is off | the person turns it on (global config) |
| a machine has the wrong name | a random suffix was drawn, or `fixed=1` was refused | check `fixedNames` and `fixed` |
| status `failed` after a `start` or `rotate`, with `lastError` | the reason is in the status: a refused `publicUrl`, a worker file that cannot be read or does not match, or the door did not start | read `lastError`, fix its cause, then `start` again. Nothing restarts it by itself. `stop` forgets the door and its token |
| "the worker file does not match its SHA-256: refusing to start" | the file changed while the door was starting | check the worker file (`apex-machines worker path`), then start the door again |
| "the worker file cannot be read" | the file named by `machines.worker` is missing or unreadable | fix the path, then start the door again |
| `publicUrl` refused ("must have no path", "no user name or password", "must be http or https", and so on) | the address is not a bare origin | set `publicUrl` to `http(s)://host[:port]` with nothing after it, then start the door again |

When the log shows nothing, check the request reached the door: the door listens on `host`:`port` (`127.0.0.1` by default), and
`publicUrl` (or the tunnel) must reach it from the host.

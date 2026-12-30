# Remote machines (experimental)

> Experimental, on by default, and **unofficial**: apex's worker and door are not made or supported by OpenCode. They work with
> OpenCode's experimental `machines` flag, which may change. Everything was tested on localhost against a simulated host; no real
> cloud, ssh host or public tunnel has been tested yet.

## What it does

Lets an agent bring remote machines up, suspend and destroy them, and then work on them: OpenCode names a machine in a path
(`name:/work/file`) and runs commands there with the shell tool. The machines are described in the `machines` block of your
global apex config: which provider makes them, and the steps that create, connect, suspend and destroy them.

apex adds:

- six tools: `apex_machine_list`, `apex_machine_up`, `apex_machine_suspend`, `apex_machine_destroy`, `apex_machine_update`
  and `apex_machine_door` ([the tools](#the-six-tools));
- a worker, the program a machine runs so OpenCode can reach it, and an update protocol for it ([the worker](#the-worker));
- a door, an optional HTTP service that hands the worker and a join string to machines that cannot reach your computer ([the door](#the-door));
- a command line, `apex-machines`, for the same operations outside a session ([the CLI](#the-cli));
- a panel, Machines, in OpenCode Desktop and Web, and a page in the TUI, for the same operations by hand, and a Setup view in the panel that edits
  providers, machines and the variables a machine receives ([the panel](#the-panel));
- one line in the prompt of the agents that search, only while the module is on and at least one environment is configured;
- the skill `apex-machines`, which tells the agent how to use all of this.

## What OpenCode does and what apex adds

| Thing | OpenCode 2.7.0 (flag `machines`) | apex 2.5 |
| --- | --- | --- |
| List machines | `opencode machine list`, and its machine tools | `apex_machine_list`: the environments of your config, with their `phase` and the state the server reports |
| Join string for a machine | `opencode machine add <name>` prints one single-use join string (valid 5 minutes) | the provider's `create` and `connect` steps get `{{join}}` and hand it to the new machine |
| Remove a machine | `opencode machine remove` forgets it and revokes its key. It deletes no host | `apex_machine_destroy` runs the provider's `destroy` steps (the host and its disk are released) |
| Create, start, suspend a host | not provided | the provider's `create`, `connect` and `suspend` steps; `apex_machine_up`, `apex_machine_suspend` |
| Update a worker | `opencode machine update` | `apex_machine_update` (apex's own worker; see [the worker](#the-worker)) |
| Copy, move, forward files and ports | its machine tools and `machine` routes | nothing added |
| Provisioning service for hosts that cannot reach your computer | not provided | the door |
| The worker | the worker OpenCode recommends (its version is compared when a machine connects) | apex's worker, version 0.2.2, which replaces ree's (see [Hosts that come from ree](#hosts-that-come-from-ree)) |

So OpenCode gives the link, the keys, the files and the list. apex gives the lifecycle of the hosts (create, connect, suspend,
destroy), the door, and the CLI and tools that drive them.

## Turn it on or off

**2.5.1 reverses the 2.5.0 default** (decided 2026-12-28): the module is on by default now. Versions up to 2.5.0 cannot undo the key apex writes, so before you downgrade run `/apex-flags undo` (it works in every mode).

It needs **two** switches, and the door a third:

1. apex's module, in your **global** or personal apex config. It is on by default. To turn it off: `{ "modules": { "machines": false } }` (or the settings page, *Remote machines*).
2. OpenCode's flag. apex turns it on for you: when the module is on and nothing else sets `machines` (no `OPENCODE_FLAGS` entry, no `experimental.machines` in any config, no `all_flags: true`, and `CI` is not set to any value, not even `false`), apex writes `experimental.machines: true` to your global OpenCode config, once, when no session is working. apex's own machine tools appear without a restart; OpenCode's own machine tools and its `cd` tool appear after the next OpenCode restart. The full rules are in [HOST-FLAGS.md](HOST-FLAGS.md#the-one-exception-machines). To set the flag yourself instead, use `OPENCODE_FLAGS=machines` in the environment of the OpenCode server, or `experimental.machines: true` in your OpenCode config.
3. For the door only: `machines.door.enabled: true` in the same global config. Nothing else turns it on. With it on, the plugin starts the door when it loads, and the daemon brings back a door that was running when it restarts.

apex never creates a missing global `opencode.json`. Someone who lists apex only in a project file gets no automatic write, and the person sees the flag-off notice.

When the module is on but the flag is refused (you or the environment decided it is off, or apex cannot write the file), no tool is registered and you get one notice saying how to turn the flag on. With both on and no
`machines` block, the tools exist: `apex_machine_list` answers with the path it looked for and where the example is.

## First steps

1. Put the `machines` block (see [Configuration](#configuration)) into your global apex config, under the key `machines`.
   `machines/example.json` in the apex package is the shipped starting point: its commands and URLs are placeholders.
2. Set the server address and password: the whole `machines.server` is optional. Without it apex uses the address and password
   of the OpenCode server it runs in. A password is read from an environment variable (`{ "env": "NAME" }`), a file
   (`{ "file": "PATH" }`) or a stored credential (`{ "cred": "NAME" }`); a literal is accepted but not advised.
3. Ask the agent to bring one up: `apex_machine_list`, then `apex_machine_up` with the name.

### Where the state lives

The library keeps its state (the operation each environment runs, the bindings, the recovery files) in apex's state folder:
`<XDG_STATE_HOME or ~/.local/state>/opencode/machines`, mode 0700. It is never next to the config, which many people keep in a
synced or versioned folder. The door's log and runtime secrets are described in [The door](#the-door).

## Configuration

Everything lives in the `machines` block of the **global** apex config (or the personal file). A repository cannot set it. The panel's
[Setup view](#the-setup-view) edits providers and environments in the global config, so you do not have to write this JSON by hand.

```jsonc
{
  "modules": { "machines": true },
  "machines": {
    "server": {
      "url": "http://127.0.0.1:4096",
      "password": { "env": "OPENCODE_SERVER_PASSWORD" }
    },
    "environments": {
      "build1": { "provider": "ssh-vm", "vars": { "host": "root@203.0.113.10" } }
    },
    "providers": {
      "ssh-vm": {
        "create": [
          { "exec": ["scp", "{{workerPath}}", "{{vars.host}}:apex-machine-worker.mjs"] },
          { "exec": ["ssh", "{{vars.host}}", "node", "apex-machine-worker.mjs", "join", "-"], "stdin": "{{join}}" }
        ],
        "connect": {
          "exec": ["ssh", "{{vars.host}}", "nohup node apex-machine-worker.mjs run --idle-exit 1200 >apex-machine-worker.log 2>&1 </dev/null &"]
        },
        "suspend": { "exec": ["ssh", "{{vars.host}}", "pkill -TERM -f 'apex-machine-worker.mjs run' || true"] },
        "destroy": { "exec": ["ssh", "{{vars.host}}", "pkill -TERM -f 'apex-machine-worker.mjs run' || true"] }
      }
    }
  }
}
```

This machine is an existing host, so its `create` steps copy the worker and join it; nothing is created or billed. A provider
that **creates** a host must capture its id (see [Capture the id](#capture-the-id-of-what-you-create)).

Keys of the block:

- `server`: `url` (where the OpenCode server listens, as the machine reaches it), `password` (a literal, `{ "env" }`,
  `{ "file" }` or `{ "cred" }`), and `linkUrl` (the WebSocket address a worker dials, when it differs, for instance a tunnel).
- `providers`: per provider, optional `vars` (constants under `{{vars.NAME}}`), `create`, `connect`, `suspend` and `destroy`,
  each one action or a list of them run in order, and `onlineTimeoutMs` (how long `connect` waits for the machine to come online).
- `environments`: each name with its `provider` and its `vars`. The name is what the tools and the paths take: lowercase letters,
  digits and hyphens, starting with a letter, 2 to 63 characters, and not `local`.
- `worker`: which worker machines receive. Unset: the one bundled with apex. See [The configurable worker](#the-configurable-worker).
- `door`: see [The door](#the-door).
- `confirmDestroy` (default on): ask the person before a destroy.

### How a provider step works

An action is either `exec` (an argument list, run without a shell; optional `stdin`) or `http` (`url`, optional `method`,
`headers`, `json`, `expect` = the status codes that count as success, and `capture`). `exec` can capture with
`"capture": "json"`: the JSON object it prints is merged into the binding. `http` captures by a dotted path into the response
(`"capture": { "serverId": "server.id" }`). An `http` step follows redirects, so the headers it renders (a `{{cred.NAME}}` may be one of them) can reach the address a redirect names.

Templates, filled in each step:

| Template | What it is |
| --- | --- |
| `{{workerPath}}` | the absolute path of the worker a machine receives (the bundled one, or the one `worker` names) |
| `{{root}}` | the folder relative paths in the config start from: the OpenCode config folder |
| `{{join}}` | the join string: valid 5 minutes and good for one use. A boot script that runs later, or twice, gets a refusal; `apex_machine_up` with `rejoin: true` mints a new one |
| `{{name}}` | the environment's name |
| `{{vars.NAME}}` | a variable of the environment, or of its provider (the environment wins) |
| `{{env.NAME}}` | an environment variable of the process apex runs in (the OpenCode server) |
| `{{binding.NAME}}` | a value an earlier step captured (only letters, digits and `. : / @ - _`) |
| `{{cred.NAME}}` | a stored secret: see [Secrets](#secrets) |

A name that is not set is an error; `{{name?}}` is empty instead when unset.

### Capture the id of what you create

A `create` step that makes a machine **must capture its id** into the binding. The library keeps the binding in the state file
after every step that captured something. If a later step fails, the id is what lets apex release the machine: without it, a
machine that is still billed can be left behind.

### Moving from apex-machines.json

2.4 and beta releases read a separate file, `apex-machines.json`, in the OpenCode config folder. 2.5 does not read it any more:

1. Open the old file and copy its `server`, `providers` and `environments` objects.
2. Put them under the key `machines` in your **global** apex config (the same file that holds `modules.machines`). Keep the
   secrets as references (`{ "env" }`, `{ "file" }`, `{ "cred" }`), as they were.
3. Check the result: `apex_machine_list` must show your environments.
4. Remove the old file. Until you do, apex logs one line at start-up saying it is no longer read; the file is ignored.
5. If the config still has `machines.configFile`, remove it: it is retired and does nothing (apex logs one warning).

## The four steps

| Step | Tool | What happens |
| --- | --- | --- |
| create | `apex_machine_up` the first time | the provider's `create` steps, then `connect`; waits until the machine is online |
| connect | `apex_machine_up` again, `rejoin: true` for a new join string | `connect`; waits until online |
| suspend | `apex_machine_suspend` | the provider's `suspend` steps; the disk is kept |
| destroy | `apex_machine_destroy` | the `destroy` steps; the disk is deleted. The person is asked first |

## Phases and errors

`apex_machine_list` shows each environment's `phase`:

- `configured`: it is in your config and nobody has started it yet. Nothing exists and nothing costs.
- `creating`: the create steps did not all finish (a failure, or one still running). `up` finishes it.
- `created`: created, not yet connected. `connected`: online. `suspended`: stopped, kept.
- `unrecorded`: the binding is in a recovery file, because the state could not be written. Nothing is lost; `up` or `destroy` resolve it.

Errors carry a code: `busy` (another operation holds this environment: wait, then list; apex never forces it), `state-locked`
(another process holds the state), `incompatible` (the worker and the server do not match: update one of them),
`offline-timeout` (the machine did not come online: read its worker log on that host), `not-confirmed` (the person kept the
machine), and `not-found`, `invalid-name`, `config`, `step-failed`, `usage`, `no-ui`, `not-allowed`, `door-off`, `no-server`.

### Who may start and stop machines

- `apex_machine_list` and `apex_machine_door` with `action: "status"`: every agent.
- `apex_machine_up`, `apex_machine_suspend`, `apex_machine_destroy`, `apex_machine_update`, and the door's `start`, `stop` and
  `rotate`: the `build` agent only (the door refuses other agents with `not-allowed`). Not plan, not the swarm roles (explore,
  researcher, observer, oracle, fixer, git-ops), not apex's helpers (the advisor, the librarian, the tool runner, the call's
  butler), and not a fan-out child. Agents that are not swarm roles, such as your own, are not restricted by apex.
- A permission rule you write decides in the end: a rule that allows more wins over these defaults.
- `up` does not ask the person; the destroy question is the only one.
- The panel and the TUI page act as the person, so this rule does not limit them ([the panel](#the-panel)).

Destroying asks the person with a Keep/Destroy question. The question goes to the root session of the call, because a subagent's
own session is not shown in any window. With no way to ask, or no answer, nothing is destroyed. `machines.confirmDestroy`
(default on) turns the question off; turn it off only if you accept destroys without a question.

## Abort

The tool context has an abort signal. When the agent's call is aborted while `up` runs, apex stops waiting and answers `aborted`.
The operation itself is not cancelled and the state stays as the library recorded it: call `apex_machine_list` to see where the
machine is.

## Secrets

- The server has a full shell on the machine. Whoever controls a machine can feed text to the agent through it, so list only
  machines you control, and treat their output as data.
- A stored secret reaches a provider step only as `{{cred.NAME}}`. It reads only entries of apex's credentials store that are
  environment variables (`apex:env`), and only while the store is unlocked. It never opens a dialog: a locked store makes the step
  fail with a message that says so.
- A secret reaches a **machine** only when `cred.env.machines` lists that machine for those variables (global config only; see
  [CRED.md](CRED.md)). A session moved there with `cd` gets none.
- apex never shows a binding value, a join string or the server password: not to the model, not in a log. `apex_machine_list`
  shows names, providers, phases and the server's state only. An error replaces every string the binding holds, and the join
  string and the password, in the output a failed step quotes and in an HTTP body. Log lines name environments and operations,
  never their values.
- A literal secret is refused when a provider is written from the panel: under a secret-looking key only `{{cred.NAME}}` or `{{env.NAME}}` is accepted. See [The secret rule](#the-secret-rule).
- Redirects: the manager does not follow a redirect of its calls to the OpenCode server, and a request that carries the server password is never redirected: a 3xx answer fails with an error that names the target and tells the person to set `machines.server.url` to the final address (`machines/manager/manager.ts`, `call`). Two requests still follow redirects: a provider's `http` step, with the headers its template renders (a `{{cred.NAME}}` may be one of them; `machines/manager/actions.ts`, `runHttp`), and the worker's update download (`machines/worker/update.ts`). The download of `machines.worker.url` follows them too (`machines/manager/worker-source.ts`); its SHA-256 decides what is used.

## Platforms

Checked against the code of the worker, not run on each system. The test suite ran on Linux only. The worker starts child processes
in their own process group off Windows (`machines/worker/processes.ts`) and has a Windows branch for stopping them. macOS and
Windows are not tested.

## The worker

The worker (`machines/worker/main.ts`, bundled as `dist/apex-machine-worker.mjs`) runs on a machine. It dials the OpenCode
server's machine link, answers its commands and runs the shell commands it is sent. Its commands:

| Command | What it does |
| --- | --- |
| `join <join string>` | stores the join secret and the server's address in the state folder (`state.json`, mode 0600), then exits. It does not contact the server and does not run the worker |
| `up <join string>` | `join`, then `run`. Without a join string, `up` is `run`: a restarted host comes back as the machine it already is |
| `run` | runs the worker with the state it has; `--once`, and `--idle-exit SECONDS` (exit after that long with nothing to do) |
| `status` | prints a summary: the state folder, `machine` (null until the first connection), `paired` (true once the home has let it in), `urls` and the worker's public `key`. Never the seed or the join secret |
| `stdio` | talks the machine link over stdin and stdout |
| `version` | prints the worker's version (0.2.2) |

The join string is read from stdin with `-`, or from `APEX_MACHINE_JOIN`. An argument is visible in the process list, so
prefer stdin; the worker removes `APEX_MACHINE_JOIN` from its own environment once it has read it. `--state` defaults to
`$APEX_MACHINE_STATE`, then `$XDG_STATE_HOME/apex-machine-worker`. `--url ws(s)://…` gives the WebSocket address when the join
string carries none.

`join` only stores. The first connection attempt of `run` or `up` spends the join string, successful or not, and the home refuses a join string after its five minutes. So `run` must connect within those five minutes.

### Runtime requirement

The worker needs a **global WebSocket**: Node 22 or newer, or Bun. `join`, `up` and `run` refuse with exit code 2 on a runtime
without one, and say so: `needs a global WebSocket … Run the worker with Node 22 or newer, or Bun.` The exit codes are 2 for a
refusal and 64 for a usage error.

The door's install script chooses the runtime before it installs anything (`RUNTIME_SELECTION` in `machines/door/door.ts`):

1. `APEX_MACHINE_RUNTIME`, if it is set (it must be executable; a node without WebSocket is refused);
2. else a `node` on the path that has a global WebSocket;
3. else `bun`;
4. else the script stops with `apex-machine: Node 22 or newer, or Bun, is required; found …` before it creates anything.

A host with Debian 13's system node (version 20) therefore needs one of: a Node 22 or newer installed beside it and named in
`APEX_MACHINE_RUNTIME`, or Bun. A provider's own steps that call `node` directly (as the example does) need the same runtime on
the host. Nothing here installs a runtime.

### Updates

A worker can be asked to update itself to a version the update source serves. The source is a manifest (`/ree/worker.json` on the
door: version, SHA-256, path). The new file is used only when its SHA-256 matches and it starts and reports the version; the worker
then restarts under the same process id. The download follows redirects.

- The person asks with `apex_machine_update` (one name, or `all: true` for every online machine; `version`; `force` stops running
  commands and port forwards instead of waiting for them) or `apex-machines update`. The default is the version OpenCode recommends.
- A worker can refuse: `--refuse-updates` (`APEX_MACHINE_REFUSE_UPDATES=1`). `--auto-update` (`APEX_MACHINE_AUTO_UPDATE=1`) lets it
  look for a newer version on every connection, at most once every `APEX_MACHINE_UPDATE_CHECK_EVERY` seconds (default 60).
- `--update-url` (`APEX_MACHINE_UPDATE_URL`) and `APEX_MACHINE_UPDATE_TOKEN` name the source and its token. Without them the worker reads `state/update-url`, which the door's script writes, and `state/update-token` when a host has one: the door's script writes no token file. The door's manifest and worker need no token. A source that needs one takes it from `APEX_MACHINE_UPDATE_TOKEN`. The worker removes its settings from the environment of the commands it starts, but `/proc/<pid>/environ` of the worker and its state files stay readable by the same user.

### Environment names

Each setting has an `APEX_MACHINE_*` name, the canonical one, and an older `REE_*` name that is **read but never written**
(used when the `APEX_MACHINE_*` one is not set):

| Canonical | Older name | Meaning |
| --- | --- | --- |
| `APEX_MACHINE_JOIN` | `REE_JOIN` | the join string (removed from the environment once read) |
| `APEX_MACHINE_STATE` | `REE_WORKER_STATE` | the worker's state folder |
| `APEX_MACHINE_SHELL` | `REE_WORKER_SHELL` | the shell commands run in |
| `APEX_MACHINE_OUTPUT_BUFFER` | `REE_WORKER_OUTPUT_BUFFER` | how much output a command keeps |
| `APEX_MACHINE_UPDATE_URL` | `REE_UPDATE_URL` | the update source |
| `APEX_MACHINE_UPDATE_TOKEN` | `REE_UPDATE_TOKEN` | the token for the update source |
| `APEX_MACHINE_UPDATE_QUIET` | `REE_UPDATE_QUIET` | seconds of quiet before an update |
| `APEX_MACHINE_UPDATE_CHECK_EVERY` | `REE_UPDATE_CHECK_EVERY` | seconds between update checks (default 60) |
| `APEX_MACHINE_REFUSE_UPDATES` | `REE_REFUSE_UPDATES` | `1` refuses updates |
| `APEX_MACHINE_AUTO_UPDATE` | `REE_AUTO_UPDATE` | `1` looks for updates on every connection |

The door's install script also reads `APEX_MACHINE_RUNTIME` (see [Runtime requirement](#runtime-requirement)).

### Hosts that come from ree

A host set up with ree's worker (version 0.2.1 and older) moves to apex's worker 0.2.2 on its own only when it runs with `--auto-update`
and its update source offers a newer version: apex's door does. Auto-update checks the source on each connection, at most once
every `APEX_MACHINE_UPDATE_CHECK_EVERY` seconds (60 by default), and never goes back to an older version. Hosts provisioned by ree's
own door use a token in the URL (`?token=`, as `opencode-ree`'s `src/provision/main.ts` builds it). Apex's door ignores a token sent to its manifest and its worker. The worker still reads `state/update-token` when that file exists, and sends a `?token=` in its update source as it is: both are for hosts set up by hand or by ree's own door.

### The configurable worker

`machines.worker` chooses which worker machines receive:

- unset: the worker bundled with apex;
- `{ "path": "…" }`: a worker file on this computer. A relative path starts from the OpenCode config folder;
- `{ "url": "https://…", "sha256": "<64 hex digits>", "version": "…" }`: a worker downloaded once and used only when its SHA-256 matches.

`apex-machines worker path` prints the file apex hands out, and `apex-machines worker version` its version.

## The door

The door is a small HTTP service, run by the apex daemon as a child process, for machines that **cannot reach your computer**: a
new cloud host that only has a public address. The machine asks the door for a script; the script installs the worker file and
stores the join string the door made for it. The script does not start the worker: the host runs it next (see [After the script](#after-the-script)).
Without the door, provisioning needs the machine to reach the OpenCode server
itself.

### Turn it on

```jsonc
{
  "machines": {
    "door": {
      "enabled": true,
      "host": "127.0.0.1",
      "port": 8787,
      "publicUrl": "https://door.example.com",
      "fixed": "names",
      "fixedNames": ["build1"],
      "tokenInQuery": false
    }
  }
}
```

- `enabled` (default off): the door starts with the plugin. Only you turn it on: the agent can start it only when this is on.
- `host` and `port`: where the door listens. The defaults are `127.0.0.1` and a port chosen by the system. The door speaks plain HTTP with no TLS of its own. A non-loopback `host` makes it listen in plain HTTP on that address, so anyone who reaches that address reaches the door without TLS. The tunnel is then pointed at that address (`doorTarget` in `daemon/main.ts`). Whether a tunnel can dial a non-loopback address is not verified. At start the door logs a warning for a non-loopback `host`, and for an `http` `publicUrl` on a non-loopback host; neither warning carries an address or a token.
- `publicUrl`: the address hosts reach the door at. Unset: the daemon publishes the door on its tunnel (`https://<route>.<hostname>`, an address anyone can reach), whatever `host` says. It must be `http` or `https` with no path, query, fragment, user name or password; otherwise the door is refused and its status is `failed` with the reason. The door writes this origin into every script and link. A restart of the door (after a crash, or a daemon restart) reuses the address it started with, so if the tunnel's hostname changes the door keeps handing out the old one until it is stopped and started again.
- The door's link path, `/api/experimental/machine/link`, is the one path it passes on, to the OpenCode server (TLS when the server
  URL is https). See [What the door passes on](#what-the-door-passes-on).
- The machines the door joins dial the door's own public address with that path (`ws` or `wss`), whatever `machines.server.linkUrl`
  says. `linkUrl` applies to the machines that providers bring up.
- Start, stop, rotate or read its status with `apex_machine_door`, or with `apex-machines door status` and `door stop` from the command line.
  `start` and `rotate` need apex's credentials store (see [The token](#the-token)), so the command line cannot run them.

### What a host runs

A host asks the door for a script:

- `GET /ree/worker-id.sh?name=<prefix>[&fixed=1]`: a shell script. It runs the runtime choice (see [Runtime requirement](#runtime-requirement)),
  downloads the worker from the door, stores the join string for the machine and writes the update source (`state/update-url`). It carries no token. It does not start the worker: see [After the script](#after-the-script).
- `GET /ree/join?name=<prefix>[&fixed=1]`: the machine's name and join string, as plain text.
- `GET /ree/worker.mjs`: the worker itself. `GET /ree/worker.json`: its manifest (version, SHA-256, path). Neither needs a token, and a token sent to them is ignored. The worker served is the one `machines.worker` names, so a file or a download set there is public too. The door reads that file once, when it starts, and serves it from memory: a changed worker needs a door restart (`start`, or `rotate`, which restarts it). The door refuses to start when the file no longer matches the SHA-256 computed for it, which happens only when the file changes while the door starts.

The paths are fixed. Anything else answers 404, except the machine link described below.

The token reaches a host only in the command that fetches `/ree/worker-id.sh` or `/ree/join`. With `tokenInQuery` on, that command carries it in the URL, so the process list and the shell history of that host can show it. No command apex gives keeps it out of them. A machine's name is the prefix with a random suffix, unless `fixed=1` asks for the
name itself (see `fixed`). Every request that gets a name adds that machine to the server, so `opencode machine remove` clears the
ones you do not use.

### What the door passes on

The machine link, `/api/experimental/machine/link`, is the one other path the door answers. It takes exactly one WebSocket opening: a
`GET` with `Connection: upgrade`, `Upgrade: websocket`, version 13, a 16-byte key and no body. The door builds the request it sends to
the server from that key and fixed headers only: no `Authorization`, no cookies, no other caller header. It sends nothing until the
server answers 101, then pipes both sides. Any other answer from the server is a fixed 502; a request that is not a bare opening is a
fixed 400. No door token is needed: the server's own machine handshake decides who is a machine. [Threat model](#threat-model) says
what that allows.

### After the script

The script stores the join string; it does not start the worker. On the same host, next:

1. The script ends with `apex-machine: joined as <name>`. Its files are in `$APEX_MACHINE_HOME`: `apex-machine-worker.mjs` and `state/`
   (`~/.apex-machine`, unless `REE_HOME` or an existing `~/.ree` names another folder).
2. Within the join string's five minutes, start the worker with the runtime the script chose (`APEX_MACHINE_RUNTIME`, else Node 22 or
   newer, else Bun): `<runtime> "$APEX_MACHINE_HOME/apex-machine-worker.mjs" run --state "$APEX_MACHINE_HOME/state"`. The first
   connection attempt spends the join string; the worker keeps its key from then on.
3. Keep it running. The script installs no service, so the host needs a supervisor of its own (a systemd unit, or `nohup` as the
   example provider does).
4. After a restart, run the same command again: no join string is needed. Five refusals in a row make the worker exit with code 2.

### The token

- The door has one token. apex makes it on first use and keeps it in the **credentials store** of the directory whose plugin starts or rotates the door, as the entry `apex-machines-door` (`core/machines-door-client.ts`). Only one door runs per daemon. A `start` or `rotate` from a directory whose credentials file is a different one restarts the door with that file's token, and the token in the other file is left stale. Loading a second project does not restart a running door.
  The token is never returned by a tool. The person reads it with `apex_cred_show` (name `apex-machines-door`), on screen.
- A token door needs the credentials store to start: `cred.kdbx.enabled: true` (off by default), with the file open and unlocked.
  Without it `start` fails with the message that the store is locked. An `open` door needs no token, so `start` does not touch the
  store. `rotate` writes to the store in every case.
- `rotate` stores a new token first, then restarts the door on the same port. The old token gets 401 from then on on `/ree/worker-id.sh` and `/ree/join`, so a host that still holds it cannot get a new script or join string. The link and the workers' updates need no token and are not affected. Restarting the door cuts every link that runs through it; the workers reconnect when it is back. If the door is not running, `rotate` fails after the new token is stored, and the next `start` uses it. A host that held the old token can still ask for scripts until the rotation (see [Threat model](#threat-model)).
- A host presents the token as `Authorization: Bearer <token>`, always accepted. In the query (`?token=`) only while `machines.door.tokenInQuery` is on. **It is on by default in 2.5.** A token in a URL shows in the process list and the shell history of the host that sends it (see [What a host runs](#what-a-host-runs)).
- **Plan for apex 2.6: the header only.** apex 2.6 is planned to accept the token in `Authorization: Bearer` alone, which takes the query form away from `/ree/worker-id.sh` and `/ree/join`. The worker and its manifest take no token either way. Until then, `machines.door.tokenInQuery: false` gives the header-only behaviour.
- `tokenInQuery: false`: the door reads the token from the header only. A request to `/ree/worker-id.sh` or `/ree/join` with the token in the query gets 401. The worker and its manifest do not check a token, and the link never does.
- The log keeps a fingerprint of the token (the first 8 hex digits of its SHA-256), never the token.

### `fixed` and `open`

- `fixed` says which machines may be given a **fixed name** (`fixed=1` on a request) instead of a random one:
  `names` (only the names in `fixedNames`; the default, and with an empty list none), `any`, or `off`.
- A fixed name is never a machine that receives secrets (`cred.env.machines`) or one a provider manages (`environments`). A random
  name is redrawn when it collides with one of those.
- `open` (default off): **any host that knows the door's address can join, without a token.** It logs a warning at start. While
  it is on, fixed names are refused whatever `fixed` says. Do not turn it on by yourself; only when the person asked for it, and
  for the time they need.

### Where its secrets and log live

- Its runtime secrets (the token and the server password) are in `machines-door.json` in the apex daemon's folder, mode 0600. The
  daemon sends them to the child on its standard input, never on a command line or in its environment.
- The file is deleted when the door is stopped. It is kept when the daemon exits or crashes, so the door comes back at the next
  daemon start if it was running.
- Its log is `door.log` in the machines state folder (`<XDG_STATE_HOME or ~/.local/state>/opencode/machines/door.log`), mode 0600.

### When the door fails

- The door is the daemon's child. Its settings come on the daemon's pipe, and its process exits when that pipe ends, however the daemon dies, also by SIGKILL. A stop, a signal or the daemon going away closes its listener and its links, and the process exits within 2 seconds. The next daemon start brings it back on the same port.
- A `start` or `rotate` that fails leaves the door `failed`, with the error in its status, a refused `publicUrl` included. Nothing retries by itself: start it again. The door stays enabled in `machines-door.json`, so the next daemon start tries it again; `stop` is what forgets the door and its token.
- A door that comes back at daemon start, or that dies after it listened, is restarted with a backoff of 1, 2, 4 … 60 seconds. Once 8
  restarts in a row have not held, the next failure leaves it `failed`. A child that ran for a minute resets the count.
- A `failed` door does not keep the daemon alive.

### Threat model

- **Who can reach it.** The door listens on `host` and `port`: `127.0.0.1` and a system port by default. With no `publicUrl` the daemon publishes it on its tunnel, and a tunnel is public: anyone with that address can reach the door. The door speaks plain HTTP; TLS comes from the tunnel or from your own HTTPS address in front of it. Use https for `publicUrl`: over plain HTTP a token, the scripts and the worker can be read or replaced on the way. A non-loopback `host` exposes that plain HTTP on that address.
- **What the door passes on.** Only the machine link. The door answers its four script paths itself. Any other path answers 404 and
  never reaches the server.
- **What reaching the link allows.** Nothing by itself. A machine joins only with a join string the server made (single-use, five minutes) or with the key it enrolled before. The door bounds its connections, not its callers. A connection must send its complete request head within 10 seconds (at most 8192 bytes) and be answered within 30 seconds; an answer that makes no progress for 10 seconds is cut, and every answer closes its connection. Any connection that is not an established link is cut 5 minutes after it was accepted. At most 64 connections read a head or are being answered (more are dropped on arrival), 16 links are opening (503 beyond that), and 512 are established (503 beyond that, refused before the server is dialled). The server must answer 101 within 10 seconds, or the link is refused. An established link is not cut by these limits. A caller that sends nothing for 10 seconds after the 101 is cut; once it has sent a byte, no silence limit applies (`machines/door/door.ts`, `:552-553`). What remains: someone without a token can still hold connection slots for bounded periods by reconnecting, and nothing limits requests per address; behind a tunnel every caller reaches the door from loopback. The handshake itself is the server's (`packages/core/src/machine/link.ts`, `DEADLINE`).
- **What a leaked token allows.** Asking for a script or a join string, and so a new machine that joins your server. Every request
  that gets a name adds a machine to the server, and the door has no request limit. A joined machine runs the shell commands and file
  operations the server sends it.
- **What `open` allows.** The same, without any token, for anyone who knows the address.
- **What `fixed` allows.** A host with a fixed name takes over that machine's name on the server, and the worker that held it is
  disconnected. With `fixed: "names"` only the names you list can be taken. A machine that receives secrets or belongs to a provider
  is never taken.
- **What the SHA-256 proves.** Integrity, not authenticity. The manifest and the worker come from the same door, and neither needs a token, so the SHA-256 shows only that a download matches its manifest. Whoever can answer in the door's place (plain HTTP on the way, or the operator of a tunnel) can hand a host another worker, at its install or at an update. Use https. A custom `machines.worker` is downloadable by anyone who reaches the door.
- **The server's password, and a server with none.** The door never returns the server's password. A server without a password
  accepts every API request (`packages/server/src/middleware/authorization.ts`). The door's requests reach the server from
  loopback when the server runs on the same computer, so a rule that denies remote addresses does not see them
  (`packages/server/src/remote-access.ts`). That is why the link is the only path the door passes on.
- **What a host holds.** The script carries no token, and the door writes no token file. A host holds its state folder: `state/update-url`, its own key (`state/state.json`), and the join secret until its first connection. The token reaches a host only in the command that fetched the script (see [What a host runs](#what-a-host-runs)). A `state/update-token` exists only when someone wrote one by hand. A command on the host as the worker's user can read the state files and run the worker with that state. The worker removes the apex settings from its environment before it starts commands, but `/proc/<pid>/environ` still shows the environment it was started with. The worker and its manifest are public: anyone who reaches the door can download the worker it serves. A host that once held the token can ask the door for scripts and join strings with it until the token is rotated.
- **What the log and the arguments never contain.** The log has request paths with the token replaced by its fingerprint, and never a
  join string. Join strings reach the worker on stdin, not in the process list, when the script is used as written.
- **What is not protected.** A host you give the script to can read the token it was given, and a machine joined with a fixed name
  keeps that name. Join strings are single-use and last 5 minutes (`packages/core/src/machine/machines.ts`, `INVITE_TTL`): the door
  does not shorten that. Nobody but its authors has audited the door.

## The panel

With the module on, OpenCode Desktop and Web show a panel, **Machines**, in a session's side region (command "apex: open
machines"). It needs an open session: it talks to the server of the session it shows. The TUI has a smaller page (`/apex-machines`,
see [the TUI page](#the-tui-page)). While the module is off the panel is not there, and the TUI command only says that machines are off.

The panel does by hand what the tools do, and it edits the config the tools read. It acts as the person, not as an agent: the
`build`-only rule of [Who may start and stop machines](#who-may-start-and-stop-machines) is for the agents' tools.

A card at the top holds the two views, **Machines** and **Setup**, and **Refresh**. In the Machines view it also holds the door and
**Update all online**.

### The Machines view

Each row is one machine: its name, and a line `phase · provider · online · worker <version>`. The phase reads "configured, never
started", "creating", "created, not connected", "connected", "suspended" or "only a recovery file knows it". The worker part appears
only when the server sent a version, which it does for an online machine (`gui/machines-model.ts`, `rowLine`).

The buttons are the ones the phase allows, and none while an operation runs on the machine:

| Phase | Buttons |
| --- | --- |
| configured, creating | Up |
| created, suspended | Up, Destroy |
| connected | Suspend, Update worker, Destroy |
| only a recovery file knows it | Destroy |

An operation starts at once and the row says what is running ("Working: starting…"). One operation runs on a machine at a time. A
failure stays on the row as one redacted line ("Failed: …") until the next operation on that machine. A refusal shows one line in
plain words, for example "A change is already running on this machine."

**Press a row's name** to open its detail, one at a time. It offers only what the phase allows:

- **Provider**: for a machine never started, the provider this start uses (the `provider` option of `apex_machine_up`). The
  environment's provider is the default.
- **Rejoin**: for a machine that is not new, joins it again instead of creating another one (`rejoin: true`).
- **Version** and **Force**: for Update worker. An empty version is the one OpenCode recommends; otherwise it must look like
  `1.2.3`. Force stops the work running on the machine.
- **Receives**: the names of the variables the machine gets through `cred.env.machines` (names only), and **Edit variables in
  Setup**, which opens the [Setup view](#the-setup-view).
- The last action and its outcome, for example "Last action: Up, ok".

Some actions ask first, inline, with no dialog: an Up that **creates** a machine ("Create {name}?": it can cost money), any Force,
**Update all online**, and the door's start. Suspend, a plain Update worker and the door's stop run at once.

Destroy asks once, and the question names the machine, its provider and that the disk goes too. With `machines.confirmDestroy` on
(the default) the server holds the destroy until you answer **Destroy** or **Keep**, for 2 minutes ("The question expires in N s");
after that, press Destroy again. With it off, the window still asks before it sends the destroy.

**Update all online** takes an optional version and a Force switch, asks once, and then updates the worker of every online machine.
Two kinds of line report it: which were started ("Started: …"), and which were skipped and why ("Skipped {name}: …", for example a
machine that is busy or offline).

The panel reads the same snapshot as `apex-machines list --json`: no binding values, no join strings, no tokens. It reads again when
something changes (an agent's tool call too) and every 5 seconds while it is on screen.

### The door control

While `machines.door.enabled` is on, the card shows a line **Door**: its state ("running", "stopped", "failed", "starting",
"restarting" or "the apex daemon is down"), its public address and how many times it restarted. The address is reduced to its origin;
the token and join strings are never in it. A last error shows under the line. The panel reads the door when it opens, on Refresh
and after a door action, and otherwise at most every 30 seconds.

One button follows the state: **Stop door** while the door runs or is coming up, **Start door** otherwise. Start asks first ("Start
the door?"), with an extra warning when the door is open ("Warning: the door is open. Any host holding the join string can
register."). Stop runs at once.

With `machines.door.enabled` off there is no door line, and nothing in the panel turns the door on: only the config does (see
[Turn it on](#turn-it-on)). A token door needs the credentials store open to start; when it is locked the line says "The secrets
store is locked." The panel has no rotate: use `apex_machine_door`. The token is read with `apex_cred_show`, never in the panel.

### The Setup view

**Setup** edits what the config holds for machines, without the JSON: the providers, the machines (environments) and the variables
each machine receives. Its title is "Machines · Setup", and **Back to machines** returns. It needs the apex `ui` module. It has three
cards:

- **Providers**: each provider with its number of steps. Press its name to edit it; type a name and press **Add provider** for a new
  one. The editor shows the four phases, Create, Connect, Suspend and Destroy, each with its steps in order. A step is a
  **Command** or a **Web request** (**Add command**, **Add web request**). A command is one field per argument, kept exactly as
  typed: the first is the program, and nothing goes through a shell. An empty argument is refused. A web request has a **Method**
  and an **Address**. A step moves **Up** or **Down** and can be removed; a phase takes at most 20. Under the phases, **Variables**
  are a name and a value each, used as `{{vars.name}}`. Buttons: **Save provider**, **Remove provider**, **Close**.
- **Machines**: each machine and its provider. Type a name and press **Add machine**. The editor has a **Provider** choice (the
  providers that exist; with none it says "Add a provider first, under Providers."), **Variables**, **Save machine** and **Remove
  machine**. Provider and machine names follow the name rule of [Configuration](#configuration).
- **Credentials**: the stored credentials by name, and, for each machine, the variables it receives. **Add credential** and **Edit**
  open apex's own credential dialog ("The credential dialog is open. Answer it there."): the value is typed there and never comes
  to this view. The door's own credential is listed as used by the door; its value is never shown and cannot be changed here. Under
  a machine, tick the stored variables it receives, or **All variables**, which asks first ("Every stored variable goes to this
  machine, now and later. Confirm?"). With no variable stored it says "No variable is stored yet. Add a credential first." The
  choice is the machine's entry in `cred.env.machines` (see [Secrets](#secrets)).

A last line says where the rest lives: the server address, the worker, the door and the confirmation before destroying are in
Settings, tab "apex", group "Machines".

The view edits what it understands and keeps the rest of an entry as it was. Of a step it edits the arguments, the method and the
address; the step's other keys and its headers stay as they are ("Headers stay as they are. To change them, edit the config file.").

An entry is **read-only** in the view, with the reason, when:

- it is set in your personal file ("Set in your personal file, so it is read-only here. Change it there.");
- it holds a secret in plain text, which the panel does not show ("Holds a secret this panel does not show. Edit it in the config
  file.");
- it has a shape the view does not read: it is shown as it is.

While any provider holds a plain-text secret, **every** provider is read-only ("Providers are read-only while {names} holds a secret
in plain text…"): move that secret to a stored credential in the config file first.

Every Add, Remove, Save and Confirm button is off while a machine operation runs ("A machine operation is running. Changes wait
until it ends."), because saving the config reloads apex and would cut the operation.

A machine that exists cannot be removed, nor change its provider, from here: destroy it first. A provider that a recorded machine
uses, or that a machine names, cannot be removed.

### How a change is saved

Providers and environments are edited in the **global** config only. A repository cannot set them, and an entry that comes from your
personal file is read-only here. Every write from the Setup view goes through the settings review card:

1. **Stage.** The panel checks the change and sends it to the server, which checks the rules again: the panel's checks save a trip;
   the server decides. Nothing is written yet.
2. **Review.** A card "Review the change" shows the diff and, under "Check these before you confirm.", any warnings: a name that
   matches no stored credential, a locked store whose credentials are not checked, a machine that does not exist, a variable with no
   binding, "All variables go to this machine.". A warning does not stop the change. The card expires in 120 seconds ("Expires in N s").
3. **Confirm or Cancel.** **Confirm** writes; **Cancel** drops the change ("Cancelled. Nothing changed."). Staging another change,
   closing the editor or going Back drops the one that is pending.

The rules are checked **again at confirm**, on the state of that moment. If a machine operation runs or the machines cannot be read,
the change stays pending: "The change is not saved yet. Try Confirm again." If the config changed in between, or a rule now refuses,
the change is dropped and your draft stays in the editor: make the change again. On success the card says "Saved. apex reloads the
config by itself." and the view reads the config again.

### The secret rule

Literal secrets are refused. Under a key that looks like a secret, a step takes only a reference:

- The keys are those that contain authorization, token, key, secret, password, cookie or x-auth, in any letter case. They are
  checked in a web request's headers and JSON, and in a command's `env`.
- The only accepted values are `{{cred.NAME}}` (a stored credential) or `{{env.NAME}}`, with an optional `?` and an optional
  `Bearer`, `Basic` or `Token` in front.
- `env:NAME` and `file:PATH` are **refused** here, though the settings page takes them for its own secret keys: a machine step does
  not resolve them.
- A value the server masked on read (`[masked]`) is never accepted back as a value.

Secret values and the door token are never shown: the server masks a plain-text secret of a provider as `[masked]` before the view
reads it, and the review shows keys and references, not values. **Variables** are not checked by this rule. They are constants for
`{{vars.NAME}}`, and they show in the review and in the file, so a secret does not belong in them. A secret reaches a machine only
through `cred.env.machines`, and a provider step only as `{{cred.NAME}}` (see [Secrets](#secrets)).

### When a change is refused

A refusal says what is wrong, in plain words, and changes nothing. There are two kinds:

- **Found before anything is sent.** The panel lists the problems under the editor, for example "A command needs a program; a web
  request needs an address.", "An argument is empty. Fill it in or remove it: an empty argument is refused.", "A phase takes at
  most 20 steps: remove one first.", "A provider or machine with this name exists already.", "The key {key} holds a secret in
  plain text. Write {{cred.NAME}} there and store the secret as a credential." and "Nothing changed: there is nothing to save."
- **Answered by the server.** One line, for example "The value is not valid. Check the fields.", "A machine uses it, so it cannot be
  removed.", "A machine operation is running. Try again when it ends." and "The credential store is locked. Unlock it, then try
  again."

The edit rules accept exactly the step keys the runtime reads (`machines/manager/actions.ts`). A command step takes `exec`, `cwd`,
`env`, `stdin` and `timeoutMs`, and also `capture`, `detach` and `log`. A web-request step takes `url`, `method`, `headers`, `json`,
`body` and `timeoutMs`, and also `expect` and `capture`. A template may carry the optional mark, `{{x?}}`. Some values have their own
shape:

- `log` refuses templates with the roots `binding.`, `cred.`, `env.` and `join`;
- the values of a web request's `capture` are dot paths (`[A-Za-z0-9_.-]`, at most 256 characters);
- `expect` is a non-empty list of status codes from 100 to 599.

A refused change names the field and the reason, for example:

```text
Not saved: Create, step 2 › shell. This key is not one apex reads here.
```

**Limit:** a refusal at the confirm step, or one that comes from the settings service, still shows a general message ("The change
was not saved.") without the field.

### The TUI page

The TUI page (`/apex-machines`) lists the machines, one per row, with the same line. The keys act on the selected row, and only the
actions its phase allows: `u` up, `s` suspend, `w` update the worker, `d` destroy (it asks in a dialog), `r` refresh, `esc` back. It
has no detail options, no door control, no Update all online and no Setup view.

### What the panel cannot do

- A shell on a machine from the panel is not part of 2.5.1. Use OpenCode's shell tool with a machine path.
- It cannot rotate or show the door's token, nor turn the door on in the config.
- It cannot edit the server address, the worker, the door's own settings or `confirmDestroy`: those are in Settings, group
  "Machines".
- It cannot edit a step's headers or other keys, nor anything your personal file sets.
- It shows no live output of a remote command.
- It was tested with a mock provider on localhost only. No real cloud provider and no real door was seen in a window ([What has
  been tested](#what-has-been-tested)).
## The CLI

`apex-machines` runs the same manager as the tools, over the same state folder and locks, outside a session:

```sh
npx -p opencode-apex apex-machines <command>
```

| Command | What it does |
| --- | --- |
| `list [--json]` | the machines and their state; `--json` prints the snapshot (no secret values) |
| `up <name> [--provider P] [--rejoin]` | create (the first time) and start; waits until online |
| `suspend <name>` | stop paying; the disk is kept |
| `destroy <name> [--yes]` | delete the machine and its disk; asks on a terminal, `--yes` skips the question |
| `update <name> [--to V] [--force]`, `update --all` | update the worker of one or every online machine |
| `door status`, `door stop` | the door's state and port; stop it |
| `worker version`, `worker path` | the worker version and file apex hands out |
| `help` | the commands |

Exit codes: 0 done, 1 failure (a destroy that was not confirmed counts), 2 usage. The command reads the **global** apex config only,
never a project's, and never opens apex's credentials store: a `{ "cred": NAME }` password, or a `{{cred.NAME}}` step, needs
OpenCode and the `apex_machine_*` tools. The server address comes from `machines.server.url`, or from `--server URL`, which wins over it. The password (`machines.server.password`, or else the `OPENCODE_SERVER_PASSWORD` environment variable) is never an argument. The configured login (the password and the username of `machines.server`) goes only:
- with `machines.server.url` set, to a `--server` of the same origin (scheme, host and port);
- with no `machines.server.url`, to a `--server` on loopback: `localhost`, `127.x.x.x` or `::1`. A name like `foo.localhost` does not count.

Any other `--server` gets only `OPENCODE_SERVER_PASSWORD`, when it is set, and that variable goes to whichever URL `--server` names. Pass `--server` only to a server you trust with that password (`machines/cli/main.ts`, `:184-185`).

## The six tools

| Tool | Who | What it does |
| --- | --- | --- |
| `apex_machine_list` | every agent | the environments with their provider, `phase` and the server's state. No secrets |
| `apex_machine_up` | build | `name`, optional `provider` for this start, `rejoin`. Creates the first time, waits until online. May cost money and take minutes |
| `apex_machine_suspend` | build | `name`. Stops the machine; the disk is kept |
| `apex_machine_destroy` | build | `name`. Deletes the machine and its disk, after the person's Keep/Destroy answer |
| `apex_machine_update` | build | `name` or `all: true`, optional `version`, `force`. Updates the worker and answers the state (downloading, draining, restarting, up-to-date) |
| `apex_machine_door` | status: every agent; start, stop, rotate: build | `action`: `status`, `start`, `stop` or `rotate`. `start` and `rotate` need `machines.door.enabled`. The token is never answered |

## What has been tested

Everything ran on localhost against a private OpenCode 2.7.0 with simulated hosts, in 18 scenarios (`scripts/machines-e2e.ts`).
No real cloud provider, ssh host, public tunnel or non-Linux system has been run. The panel and its Setup view were tested with a mock provider on localhost; no real door was seen in a window. The module is experimental, on by default, and needs OpenCode's `machines` flag (apex writes it when nothing else sets it: see [Turn it on or off](#turn-it-on-or-off)).

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `modules.machines` | on | The module: tools, notice, prompt line, skill; with it on apex writes OpenCode's `machines` flag when nothing else sets it |
| `machines` | empty | The block described in [Configuration](#configuration) |
| `machines.door.enabled` | off | The door starts with the plugin, and the agent may start it |
| `machines.door.host`, `port`, `publicUrl` | `127.0.0.1`, a system port, the tunnel | Where the door listens and where hosts reach it |
| `machines.door.open` | off | Any host may join without a token (a warning; refuses fixed names) |
| `machines.door.fixed`, `fixedNames` | `names`, empty | Which machines may take a fixed name |
| `machines.door.tokenInQuery` | on | The token may be sent in the query; off: the header only |
| `machines.worker` | the bundled worker | Which worker file or download machines receive |
| `machines.confirmDestroy` | on | Ask before a destroy |
| `machines.configFile` | empty | Retired (2.5): ignored. The machines file is no longer read; its content goes under `machines` |

These keys weaken protection, spend money or send data elsewhere, so a repository cannot set them (`SENSITIVE_CONFIG_PATHS`).
See [CONFIG.md](CONFIG.md).

## Limits

- Experimental, and tested with a simulated host only. Not yet tested with a real cloud provider.
- Machine link protocol 3 (OpenCode v2). Another version may refuse with `incompatible`.
- No file channel for big files: copy with OpenCode's machine tools; they are not built for large transfers.
- No port forwarding set up by apex.
- No live output of a remote command in apex's panel; the shell tool returns what it prints.
- No shell on a machine from the panel (not part of 2.5.1). More limits of the panel: [What the panel cannot do](#what-the-panel-cannot-do).
- OpenCode's `machines` flag is experimental and may change or go away.
- The tool context signal stops the wait for `up`, not the operation (see [Abort](#abort)).
- Not verified: that a call made from Code Mode carries the session a window shows; the destroy question relies on it.
- The flag is asked in the background when OpenCode starts, again for about a minute while it answers "unknown". If it turns on within that minute, the tools appear without a restart. When apex writes the flag, it asks again: apex's own machine tools appear within a few seconds, once OpenCode has reloaded its config; OpenCode's own machine tools and `cd` appear after you restart OpenCode. If it is off and apex may not write it, you get one notice. Turning it on by hand after that needs a restart of OpenCode, and OpenCode's own `cd` tool and machine paths need a restart in any case.
- The example file is a starting point, not a tested provider; its commands and URLs are placeholders.

# Remote machines (experimental)

> Experimental, off by default, and **unofficial**: apex's worker is not made or supported by OpenCode. It works with OpenCode's
> experimental `machines` flag, which may change. It has been tested against a simulated host only, not yet against a real cloud.

## What it does

Lets an agent start, suspend and destroy the remote machines you describe in a machines file, and then work on them: OpenCode
names a machine in a path (`name:/work/file`) and runs commands there with the shell tool. apex adds:

- four tools: `apex_machine_list`, `apex_machine_up`, `apex_machine_suspend`, `apex_machine_destroy`;
- one line in the prompt of every agent except the librarian, the tool runner and the call's butler (the advisor gets its own line),
  only while the module is on and at least one environment is in the file. Nothing is added to the prompt otherwise;
- the skill `apex-machines`, which tells the agent how to use all of this.

OpenCode itself already lists the machines and copies, moves and forwards files between them (its `machine` tools). apex does
not repeat that; it adds the lifecycle.

## Turn it on or off

It needs **two** switches:

1. apex's module, in your **global** or personal apex config: `{ "modules": { "machines": true } }` (or the settings page, *Remote machines*).
2. OpenCode's flag, either `OPENCODE_FLAGS=machines` in the environment of the OpenCode server, or `experimental.machines: true` in
   your OpenCode config. apex reads the flag with the same rules OpenCode does (see [HOST-FLAGS.md](HOST-FLAGS.md)).

With only the first switch on, no tool is registered and you get one notice saying how to turn the flag on. With both on and no
machines file, the tools exist: `apex_machine_list` answers with the path it looked for and where the example is.

## First steps

1. Copy `machines/example.json` from the apex package to `apex-machines.json` in OpenCode's config folder (or set
   `machines.configFile` to another path). The example names a server, two providers and two environments.
2. Edit the file for your machines. The server is optional: where it names none, apex uses the address and password of the OpenCode
   server it runs in. Passwords are read from an environment variable (`{ "env": "NAME" }`) or a file (`{ "file": "PATH" }`), not
   written in the file.
3. Ask the agent to bring one up: `apex_machine_list`, then `apex_machine_up` with the name.

### Where the state lives

The library keeps its state (the operation each environment runs, the bindings, the recovery files) in apex's state folder:
`<XDG_STATE_HOME or ~/.local/state>/opencode/machines`, mode 0700. It is never next to the machines file, which many people keep in
a synced or versioned folder. Nobody has used another location, so nothing is migrated.

### The file

- `server`: `url` (where the OpenCode server listens, as the machine reaches it), `password`, optional `linkUrl` (the WebSocket
  address a worker dials, when it differs, for instance a tunnel). The whole `server` is optional: without it apex uses the address and
  password of the OpenCode server it runs in. A password written in the file is accepted but not advised: prefer `{ "env": "NAME" }`
  or `{ "file": "PATH" }`, so the secret stays out of the file and out of any repository that holds it.
- `providers`: for each provider, four steps, run in order: `create` (get or make the resource and hand it a join string),
  `connect` (start its worker and wait until the server sees it online), `suspend` (stop paying, keep what `connect` needs), and
  `destroy` (release it). A step is a command (`exec`) or an HTTP request (`http`). `vars` are constants of the provider.
- `environments`: each name with its `provider` and its `vars`. The name is what the tools and the paths take: lowercase letters,
  digits and hyphens, starting with a letter, 2 to 63 characters, and not `local`.
- Templates: `{{workerPath}}` (the built worker, `dist/apex-machine-worker.mjs`), `{{join}}` (the join string: valid 5 minutes and
  good for one use; a cloud boot script that runs later, or a second time, gets a refusal; `up` with `rejoin: true` mints a new one),
  `{{name}}`, `{{vars.NAME}}`, `{{env.NAME}}`, and `{{binding.NAME}}` (what an earlier step captured).

### Capture the id of what you create

A `create` step that makes a machine **must capture its id** into the binding (`capture`, as `cloud-api` in the example captures
`serverId`). The library keeps the binding in the state file after every step that captured something. If a later step fails, the
id is what lets apex release the machine: without it, a machine that is still billed can be left behind. A captured value may use
only letters, digits and `. : / @ - _`.

## The four steps

| Step | Tool | What happens |
| --- | --- | --- |
| create | `apex_machine_up` the first time | the provider's `create` steps, then `connect`; waits until the machine is online |
| connect | `apex_machine_up` again, `rejoin: true` for a new join string | `connect`; waits until online |
| suspend | `apex_machine_suspend` | the provider's `suspend` steps; the disk is kept |
| destroy | `apex_machine_destroy` | the `destroy` steps; the disk is deleted. The person is asked first |

## Phases and errors

`apex_machine_list` shows each environment's `phase`:

- `creating`: the create steps did not all finish (a failure, or one still running). `up` finishes it.
- `created`: created, not yet connected. `connected`: online. `suspended`: stopped, kept.
- `configured`: it is in your machines file and nobody has started it yet. Nothing exists and nothing costs.
- `unrecorded`: the binding is in a recovery file, because the state could not be written. Nothing is lost; `up` or `destroy` resolve it.

Errors carry a code: `busy` (another operation holds this environment: wait, then list; apex never forces it), `state-locked` (another
process holds the state), `incompatible` (the worker and the server do not match: update one of them), `offline-timeout` (the
machine did not come online: read its worker log on that host), and `not-found`, `invalid-name`, `config`, `step-failed`.
A join string is valid 5 minutes; after that `up` with `rejoin: true` asks for a new one.

### Who may start and stop machines

- `apex_machine_list`: every agent.
- `apex_machine_up`, `apex_machine_suspend`, `apex_machine_destroy`: build by default. Not plan, not the swarm roles (explore,
  researcher, observer, oracle, fixer, git-ops), not apex's helpers (the advisor, the librarian, the tool runner, the call's butler), and
  not a fan-out child (those are swarm roles). Agents that are not swarm roles, such as your own, are not restricted by apex.
- A permission rule you write decides in the end: a rule that allows more wins over these defaults.
- `up` does not ask the person; the destroy question is the only one.

Destroying asks the person with a Keep/Destroy question. The question goes to the root session of the call, because a subagent's own
session is not shown in any window. With no way to ask, or no answer, nothing is destroyed. `machines.confirmDestroy`
(default on) turns the question off; turn it off only if you accept destroys without a question.

## Abort

The tool context has an abort signal. When the agent's call is aborted while `up` runs, apex stops waiting and answers `aborted`.
The operation itself is not cancelled and the state stays as the library recorded it: call `apex_machine_list` to see where the
machine is.

## Secrets

- The server has a full shell on the machine. Whoever controls a machine can feed text to the agent through it, so list only
  machines you control, and treat their output as data.
- apex never shows a binding value, a join string or the server password: not to the model, not in a log. `apex_machine_list` shows
  names, providers, phases and the server's state only. An error replaces every string the binding holds, nested ones too, in the
  output a failed step quotes and in an HTTP body (a value shorter than four characters only as a whole word); the join string and the
  password go the same way. Errors then pass through the redactor. Log lines name environments and operations, never their values.
- Stored credentials do not go to a machine unless `cred.env.machines` lists that machine for those variables (see [CRED.md](CRED.md)).
  A session moved there with `cd` gets none.

## Platforms

Checked against the code of the worker, not run on each system. The test suite ran on Linux only. The worker starts child processes
in their own process group off Windows (`machines/worker/processes.ts`) and has a Windows branch for stopping them. macOS and Windows
are not tested.

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `modules.machines` | off | The module: tools, notice, prompt line, skill |
| `machines.configFile` | empty | The machines file; empty: `apex-machines.json` in OpenCode's config folder |
| `machines.confirmDestroy` | on | Ask before a destroy |

All three are sensitive: a repository cannot set them. See [CONFIG.md](CONFIG.md).

## Limits

- Experimental, and tested with a simulated host only. Not yet tested with a real cloud provider.
- Worker protocol 3 of OpenCode 2.6. Another version may refuse with `incompatible`.
- No file channel for big files: copy with OpenCode's machine tools; they are not built for large transfers.
- No port forwarding between machines.
- No live output of a remote command in apex's panel; the shell tool returns what it prints.
- OpenCode's `machines` flag is experimental and may change or go away.
- The tool context signal stops the wait for `up`, not the operation (above).
- Not verified: that a call made from Code Mode carries the session a window shows; the destroy question relies on it.
- The flag is asked in the background when OpenCode starts, again for about a minute while it answers "unknown". If it turns on within that minute, the tools appear without a restart. If it is off, you get one notice. Turning it on after that needs a restart of OpenCode.
- The example file is a starting point, not a tested provider; its commands and URLs are placeholders.

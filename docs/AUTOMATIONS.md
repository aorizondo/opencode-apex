# Automations from apex events

OpenCode automations run a prompt or a Code Mode action when something happens. apex adds the things to react to — OpenCode's own
events, events sent by webhooks or scripts, callbacks, credential changes — through one MCP server named `apex`. One server
serves every project of the machine: it runs in the apex daemon.

## Turn it on or off

Off by default since 2.5 (2.4.42 had it on): `modules.automations`. Turn it on with the Automations switch of the settings page, or
with the line below in your global config. It needs `modules.events` and `modules.endpoints`, which are on by default. All
three are sensitive, so they count only from your global or personal config ([CONFIG.md](CONFIG.md)).

```jsonc
{ "modules": { "automations": true } }
```

With it off, the tools of the endpoints module stay, but the `apex` MCP server is not added: no entry, no connection, nothing
started for it. Webhooks and callbacks work as they did in 2.4.42 with the module off. What is lost without it:

- automations whose trigger is an event of the `apex` server (OpenCode's own events, webhooks and callbacks as events,
  credential changes) do not fire; they stay in OpenCode, unchanged;
- the plan and workbench views inside the chat, which the `apex` server serves. The app's panels (Desktop, TUI) stay. If automations on the `apex` server already exist when the module is off, apex tells you once each time OpenCode starts (they never
fire) and how to turn it on. apex writes the `apex` entry into OpenCode's MCP config by itself. A server you named `apex`
yourself wins, and the bridge stays off.

Two settings tune it, both global only ([CONFIG.md](CONFIG.md)):

| Setting | Default | What it does |
| --- | --- | --- |
| `events.sources` | `["opencode", "external"]` | What the bridge lets through: `opencode` (OpenCode's own events and apex's), `external` (webhooks, scripts, callbacks) and `plugins` (events other plugins emit, `rpc.<plugin>.*`). A trigger that asks for a kind that is not listed fails when it is created, with an error that names this setting. Visible on the settings page. |
| `events.bridge` | `"daemon"` | `"process"`: the old way, one local process per project (also the fallback). It uses less memory on a small server: see [Which one uses less memory](#which-one-uses-less-memory). |

## Example

Event automations must be created from a **model tool call** in a local session (Code Mode `execute`). The HTTP endpoint
`POST /api/experimental/automation` refuses event triggers.

```js
return await tools.automation.create({
  name: "idle-watch",
  trigger: {
    type: "event",
    server: "apex",
    event: "opencode.event",
    args: { type: "session.execution.succeeded", sessionID: "ses_..." },
  },
  action: { type: "prompt", prompt: "Reply with OK." },
})
```

Trigger shape: `{ type: "event", server: "apex", event: "<event>", args: { ... } }`.

## Options

There is one switch (`modules.automations`) and no tuning keys. The limits below are fixed. What each event offers:

| event | args | data |
| --- | --- | --- |
| `opencode.event` | `type` (required; exact name or glob), `sessionID` (optional; required for session globs, or `match.sessionID`), `project` (a folder or `"*"`), `match`, `includeAutomationTurns` (boolean, default false) | `{ type, data, project?, dropped?, truncated? }` (redacted) |
| `apex.event` | `source`, `type` (both optional, exact) | `{ id, source, type?, payload, receivedAt, truncated? }`. `payload` is untrusted |
| `callback.received` | `callback` (id or name) | `{ callback, name?, messageID, method, size, receivedAt }`. Reference only: read the body with `apex_callback_read` |
| `credentials.changed` | `action`, `name` | `{ action, name }` (public metadata only) |

`opencode.event` data is `{ type, data }`: `type` is the OpenCode event name, and `data` is that event's own `data` object. It keeps
`sessionID` for session events, so the `sessionID` argument matches it.

`apex.event` is what makes webhooks useful: every event accepted by `events.ingest` (from a script, a relay or a verified webhook,
see [EVENTS.md](EVENTS.md)) is published as one. A `code` action gets it as `input.event.data`; a `prompt` action gets it appended
as untrusted data.

### Any project, any plugin: `project` and `match`

`opencode.event` passes any event of the OpenCode bus, native or from a plugin. A plugin named `acme` that emits `build.done` with
`rpc.register(...).events.emit` shows up as `rpc.acme.build.done`. Use the exact name or a glob (`rpc.acme.*`); there is no list of
known types.

**Events of other plugins are blocked unless you allow them.** Add `"plugins"` to the global setting `events.sources`
(`["opencode", "plugins", "external"]`). Until then a trigger on `rpc.acme.build.done`, or on a glob such as `rpc.acme.*` or
`rpc.*`, is refused with an error that says `events.sources`, and such events are never read, redacted or delivered. apex's own
`rpc.apex.*` events are not other plugins'. The examples below need `"plugins"`.

| arg | meaning |
| --- | --- |
| `project` | not set: only this project's events. An absolute folder path: that project's. `"*"`: every project's. Works for every type |
| `match` | optional equality on fields of the event's `data`: `{ "sessionID": "ses_...", "status": "done", "result.ok": true }` (dotted paths; strings, numbers, booleans) |

With `project` set, the delivered data also carries `project`, the folder the event came from. OpenCode puts the project on every
plugin event, so `project` is reliable; it does not put the session there, so a plugin event only has a session when the plugin
writes one into `data`. Match it with `match`, or let a `code` action look at `input.event.data`.

What stays: secrets in the data are hidden and fields that carry them are dropped; an event is cut at 16 KB (`truncated: true`); each
stream has a rate limit and says how many events it skipped in `dropped`; an event is never discarded without a mark in the data or
a line in the log of the `apex` server (stderr). The loop guard keeps an automation's own turn from triggering it again; set
`includeAutomationTurns: true` to turn it off. The action can do anything OpenCode allows.

**A plugin event continues a session.** Here the plugin writes the session it works for into `data.sessionID`:

```js
return await tools.automation.create({
  name: "continue-after-acme",
  trigger: { type: "event", server: "apex", event: "opencode.event",
    args: { type: "rpc.acme.build.done", project: "*", match: { sessionID: "ses_...", status: "done" } } },
  action: { type: "prompt", prompt: "The build finished. Read the result and carry on.", to: { session: "ses_..." } },
})
```

**A plugin event starts another session.** No `sessionID` needed; the prompt gets the event as data:

```js
return await tools.automation.create({
  name: "review-failed-builds",
  trigger: { type: "event", server: "apex", event: "opencode.event", args: { type: "rpc.acme.build.failed" } },
  action: { type: "prompt", prompt: "A build failed. Find out why and report.", to: { subagent: "build" } },
})
```

**Waiting for a session of another project.** Name the project and the end event of that session:

```js
return await tools.automation.create({
  name: "when-the-other-session-ends",
  trigger: { type: "event", server: "apex", event: "opencode.event",
    args: { type: "session.execution.succeeded", sessionID: "ses_...", project: "/home/me/other-project" } },
  action: { type: "prompt", prompt: "That session finished. Read its result with the session tools." },
})
```

- The end types are `session.execution.succeeded`, `.failed` and `.interrupted`; one type per trigger, so create one per result you want.
- A session that already ended is **not** replayed: the end happens once. Look at its state first; if it still runs, create the automation.
- If OpenCode does not know the `sessionID` of a stream that sets `project`, the stream ends with an error (`session … does not exist`) a moment after it opens.
- The events of another project are delivered like your own (redacted, same size cap and rate limit). The guard against loops and the limit work as for any event.

### Choosing a turn-end event

OpenCode has no `session.idle` event. Two events mark the end of a reply:

- **`session.execution.succeeded`** (also `.failed`, `.interrupted`): the run finished. Use it as the turn-end trigger. The feed
  sends it without `location`, so apex looks the session up (`GET /api/session/:id`) and delivers only when the session belongs
  to this project.
- **`session.step.ended`**: fires once per model step. A reply with tool calls has several steps, so it is not the end of the run.

## Limits

**Storm rules.** Automation runs are serialised, so a noisy stream fills the queue. The server enforces:

- a glob never matches `*.delta`, `session.tool.progress` or `pty.*`: name those exactly if you need them;
- a bare `*` is refused;
- a glob that can match session events (`session.*`, `*.idle`) requires `sessionID`;
- each stream takes at most about 1 event per second (burst 10). The rest is counted, and the next delivered event carries `dropped: n`
  (`callback.received` drops nothing: the rest waits its turn);
- events of other directories and workspaces are never delivered.

**Self-trigger guard.** An automation's action runs a turn in a session, and that turn emits events of the same session. Without a
guard, an automation watching its own session would fire forever. So:

- a user message whose id starts with `msg_aut_`, or that carries `metadata.automation`, opens an **automation turn**;
- until that turn ends (`session.execution.succeeded|failed|interrupted`), the session's events are not delivered to
  `opencode.event` streams. The turn-end event itself is suppressed too;
- a human message after that opens a normal turn again. Other sessions are not affected.

To chain on purpose, pass `includeAutomationTurns: true` on the trigger.

If apex did not see the turn start (the daemon came back in the middle of it), it asks OpenCode which message opened the turn. When
OpenCode cannot tell, the event is delivered: at most one extra run, never a lost event.

**Location rule.** An event is for this project when its `location.directory` equals the project directory and it has no workspace.
Session events without `location` are located with `GET /api/session/:id` (cached per process: 2000 entries, 10 minutes). If the
lookup fails, the event is dropped and the log says so; the events of other sessions and projects do not wait for it. Other events without location pass only from `credential.*`, `integration.updated` and
`provider.updated`. The bridge is not added when the project runs in a workspace.

**Privacy.** Before anything reaches an automation, apex removes, per event type:

- `form.replied`: the `answer`; `form.created`: everything but identifiers;
- `session.tool.input.*`, `session.tool.progress`, `session.tool.success`, `session.shell.ended` and every `*.delta` (model text
  and reasoning): only identifiers stay;
- `pty.*`: `info`.

The rest passes through the redaction engine. Each string is capped at 2 KB (`truncated: true`) and each event at 16 KB. When the
redaction module is off, events are not delivered.

**Callbacks.** Callback messages stay until read, for 7 days. A new `callback.received` automation first gets the ones that are
unread. They are never dropped: past the rate limit they wait and arrive one per second, in order. Callback bodies are untrusted: they
arrive labelled as data.

**Handshakes.** apex answers every accepted request with a fixed 200. Services that need the challenge echoed (Slack
`url_verification`, Meta/WhatsApp `hub.challenge`) need an intermediary in front, such as n8n or a small relay that echoes the
challenge and forwards the rest to `apex_callback_create`.

## How it runs

- **One server for every project, in the daemon.** The plugin registers a remote MCP entry on the daemon's loopback listener
  (`127.0.0.1`, the port in the daemon's `mcp.json`). No process per project: with 8 projects open, the 8 processes of 23 to 49 MB
  that OpenCode used to start are gone.
- **One secret per project, checked by the daemon.** The entry's address names the folder and the OpenCode server it belongs to,
  and a header holds an HMAC of that address made with a key only the daemon and the plugin read (`bridge.json`, mode 0600, next to
  the daemon's other files). A project cannot ask for another: changing the folder breaks the header, and no other project's header
  fits. The header is never in the URL, in a log, in the MCP listing or in the chat.
- **Nothing runs in the daemon for a project nobody uses.** At rest a project holds one idle HTTP stream. The daemon opens the
  event feed of an OpenCode server (`GET /api/event`) only while some automation of one of its projects is subscribed, with ONE
  connection per server shared by all its projects, and closes it 60 seconds after the last subscription ends. Callbacks come from
  the daemon's own store. Two OpenCode servers on the machine never mix: each project's address names its server, and each server
  has its own feed.
- The entry sets `pool: false`: OpenCode's shared connections would key on the address, and each project's differs by design.
- Redaction, the 16 KB cap, the per-stream rate limit and the loop guard work per project and per stream, as before. With the
  redaction module off, events are not delivered.
- The OpenCode server password is never written into the config: the daemon reads it from where OpenCode keeps it (the plugin tells
  the daemon the file or the variable; a password held only in an environment variable is kept in the daemon's 0600 registry).
- Callbacks need the apex daemon ([ENDPOINTS.md](ENDPOINTS.md)). Event delivery through subscriptions was removed in 2.4.42; see
  [EVENTS.md](EVENTS.md) and [MIGRATION-2.1.md](MIGRATION-2.1.md).

### What happens when something stops

The OpenCode MCP client reconnects a remote server by itself: a stream that dropped is opened again after 1 to 30 seconds (jittered),
from the last cursor it saw, asking for at most the last hour. A server that never connected is retried after 2 s, 8 s, 32 s, 128 s,
512 s and 2048 s, then no more.

| What happens | What apex does | What can be lost |
| --- | --- | --- |
| OpenCode loads a project while the daemon is down | The entry is built from two files, so it does not wait for the daemon: the plugin starts the daemon in the background and OpenCode retries. Measured: connected 4.6 s after the server started, with the daemon started at that moment. Plugin load time does not change. Only the first load ever on a machine (no files yet) waits for the daemon once | Nothing: no events existed that nobody read |
| The daemon is killed or crashes | While the plugin is loaded it checks every 10 s and starts the daemon again on the **same port and key**, so no entry changes. OpenCode reopens each stream from its cursor | Events OpenCode emits between the crash and the stream reopening (measured 3.6 s with a 1 s check; up to about 10 s + the 1 to 30 s reconnect delay with the default). The next event says `truncated: true` |
| The daemon is replaced by a newer version (plugin update) | The plugin stops the old one and starts the new one on the same port and key | The same window as a restart |
| The daemon's port is taken at start | The daemon takes another port; the plugin sees it on its next check and reloads the MCP config with the new address | Events during the check (up to 10 s) and the reconnect |
| OpenCode restarts | Automations resume from their saved cursor; the daemon keeps its buffer for the same daemon run | Nothing OpenCode emitted while it was down (it emitted none) |
| OpenCode unloads a project's plugins (60 minutes idle) | The project's stream closes and the daemon forgets it after the grace. A project that has an active event automation is not unloaded by OpenCode | Nothing: a project with an automation is never unloaded |
| The daemon cannot start, or runs without the bridge, for two checks in a row (a slow start is one check) | The project falls back to the old stdio process (one per project) and apex says so once. It tries the daemon again after 1 minute, then less often (up to 10), and goes back to it when it answers | Events during the checks and each switch |
| `apex_daemon stop` | The same as a crash: the next check starts it again. To keep it off, turn off `modules.automations` or use `events.bridge: "process"` | The same window as a restart |
| `events.bridge: "process"` | The old stdio process from the start, no daemon needed for events | — |

A callback is stored by the daemon until it is read (7 days). Each `callback.received` automation remembers, in its own cursor, the
last callback it was sent, and gets the unread ones after it when it opens again, whatever restarted and whichever automation comes
back first. So a callback may arrive twice (after an update from 2.4.41, or if the daemon's folder was deleted), never zero times
while it is unread. A repeated one has the same event `id` (the `messageID`), and OpenCode skips the ids among the last 100 it saw.
Webhooks and `events.ingest` are unchanged. Events are not buffered anywhere else: an event OpenCode emitted while no subscription
was open is not replayed, and the first event each automation gets after a gap says `truncated: true`.

### Fallback: one process per project

When the daemon cannot run the bridge, or `events.bridge` is `"process"`, the entry is the one apex wrote until 2.4.41: a local
stdio server (`mcp/apex-events.ts`), one child process per project started by OpenCode (about 27 MB each, idle without a
connection to OpenCode until the first subscription; connections close 5 minutes after the last). It serves the same events,
tools and views. The settings above apply to it too.

### Which one uses less memory

Measured on Linux: the daemon takes about 100 MB and stays up while OpenCode has any project loaded; the bridge itself adds about 3 MB
to it. The old way takes about 27 MB for each loaded project.

- **Four projects or more, or the daemon already runs** for tunnels, webhooks, the plan panel or voice: keep `"daemon"`.
- **Up to three projects and nothing else that uses the daemon**, as on a small server: `"process"` takes less.
- **No automation uses the `apex` server**: turn it off with `modules.automations: false`. That takes the least.

A project is loaded from the first time a session of its folder is used until OpenCode unloads it, after 60 minutes without activity by
default (`experimental.location_idle_timeout`; with `false` it stays loaded until OpenCode restarts).

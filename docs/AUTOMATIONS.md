# Automations from apex events

OpenCode automations run a prompt or a Code Mode action when something happens. apex adds the things to react to — OpenCode's own
events, events sent by webhooks or scripts, callbacks, credential changes — through one local MCP server named `apex`.

## Turn it on or off

On by default: `modules.automations`. It needs `modules.events` and `modules.endpoints`, which are also on by default. All
three are sensitive, so they count only from your global or personal config ([CONFIG.md](CONFIG.md)).

```jsonc
{ "modules": { "automations": false } }
```

With it off, the tools of the endpoints module stay, but the `apex` MCP server is not added. apex writes the `apex` entry into
OpenCode's MCP config by itself. A server you named `apex` yourself wins, and the bridge stays off.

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
| `callback.received` | `callback` (id or name) | `{ callback, name?, messageID, method, size, receivedAt, dropped? }`. Reference only: read the body with `apex_callback_read` |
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
- each stream takes at most about 1 event per second (burst 10). The rest is counted, and the next delivered event carries `dropped: n`;
- events of other directories and workspaces are never delivered.

**Self-trigger guard.** An automation's action runs a turn in a session, and that turn emits events of the same session. Without a
guard, an automation watching its own session would fire forever. So:

- a user message whose id starts with `msg_aut_`, or that carries `metadata.automation`, opens an **automation turn**;
- until that turn ends (`session.execution.succeeded|failed|interrupted`), the session's events are not delivered to
  `opencode.event` streams. The turn-end event itself is suppressed too;
- a human message after that opens a normal turn again. Other sessions are not affected.

To chain on purpose, pass `includeAutomationTurns: true` on the trigger.

**Location rule.** An event is for this project when its `location.directory` equals the project directory and it has no workspace.
Session events without `location` are located with `GET /api/session/:id` (cached per process: 2000 entries, 10 minutes). If the
lookup fails, the event is dropped. Other events without location pass only from `credential.*`, `integration.updated` and
`provider.updated`. The bridge is not added when the project runs in a workspace.

**Privacy.** Before anything reaches an automation, apex removes, per event type:

- `form.replied`: the `answer`; `form.created`: everything but identifiers;
- `session.tool.input.*`, `session.tool.progress`, `session.tool.success`, `session.shell.ended` and every `*.delta` (model text
  and reasoning): only identifiers stay;
- `pty.*`: `info`.

The rest passes through the redaction engine. Each string is capped at 2 KB (`truncated: true`) and each event at 16 KB. When the
redaction module is off, events are not delivered.

**Callbacks.** Callback messages stay until read, for 7 days. A stream replays unread ones when it opens. Callback bodies are
untrusted: they arrive labelled as data.

**Handshakes.** apex answers every accepted request with a fixed 200. Services that need the challenge echoed (Slack
`url_verification`, Meta/WhatsApp `hub.challenge`) need an intermediary in front, such as n8n or a small relay that echoes the
challenge and forwards the rest to `apex_callback_create`.

## How it runs

- The server is one child process per OpenCode project, started by OpenCode from the `apex` MCP entry, over stdio (no port).
- It is idle until an automation subscribes: it holds no connection to OpenCode's event feed or to the daemon's callback stream. The
  first subscription opens both. They close 5 minutes after the last subscription ends. A trigger that resumes from a cursor across
  such a pause gets its next event with `truncated: true`, because events from the pause were not read.
- It is not shared across projects: the project filter and privacy rules depend on the project directory. Checked against OpenCode
  2.6.6 (2.4.42): `pool: true` would let one process serve every folder, but OpenCode then opens one connection without roots and
  its key does not include the folder, so the server could not tell which project a request or a subscription comes from; the
  environment of the `apex` entry (which holds the project) is part of the key too. Isolation between projects could not be
  guaranteed, so each project keeps its own process (about 23 MB idle each, measured: 8 processes, 185 MB). Serving it from the apex daemon with one secret
  address per project is the other way; it is not built (the daemon's own MCP listener serves only `apex.event`, not
  `opencode.event`, the plan view or the workbench view). Adding the server only to projects that have an automation does not work
  either: the same process offers the `plan_view` and `workbench_view` tools and their Desktop views, so leaving it out of a
  project would remove them.
- The OpenCode server password is never written into the config: the entry holds only the name of the variable, or the file and
  field, where OpenCode keeps it.
- Messages about the feed (reconnects, redaction failures) go to stderr of the child.
- Callbacks need the apex daemon ([ENDPOINTS.md](ENDPOINTS.md)). The bridge reads the daemon's port and token when it connects and
  does not start it. `apex.event` and `opencode.event` do not need the daemon.
- Event delivery through subscriptions was removed in 2.4.42; see [EVENTS.md](EVENTS.md) and [MIGRATION-2.1.md](MIGRATION-2.1.md).

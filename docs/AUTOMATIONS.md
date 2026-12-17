# Automations from apex events (2.1)

OpenCode automations run a prompt or a Code Mode action when an event arrives. apex adds the
event sources through one local MCP server named **`apex`**. OpenCode starts it over stdio
(no port, no daemon for events). It serves:

- every OpenCode event of this project (native events and plugin `rpc.*` events),
- `events.ingest` deliveries (verified webhooks, relays, scripts),
- callbacks received by `apex_callback_create` endpoints (reference only),
- credential changes (public metadata only).

Trigger shape:

```js
{ type: "event", server: "apex", event: "<event type>", args: { ... } }
```

## Creating one

Event automations must be created from a **model tool call** in a local session. The HTTP
endpoint `POST /api/experimental/automation` refuses event triggers. Use Code Mode `execute`:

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

## Event types

| event | args | data |
| --- | --- | --- |
| `opencode.event` | `type` (required; exact name or glob), `sessionID` (optional; required for session globs), `includeAutomationTurns` (boolean, default false) | `{ type, data, dropped?, truncated? }` (redacted) |
| `apex.event` | `source`, `type` (exact) | `{ id, source, type?, payload, receivedAt, truncated? }`. `payload` is untrusted |
| `callback.received` | `callback` (id or name) | `{ callback, name?, messageID, method, size, receivedAt, dropped? }` (`name` is absent in messages stored before names were kept). Reference only: read the body with `apex_callback_read` |
| `credentials.changed` | `action`, `name` | `{ action, name }` (public metadata only) |

The shape of `opencode.event` is `{ type, data }`: `type` is the OpenCode event name, and `data`
is that event's own `data` object, not `properties`. The `data` keeps `sessionID` for session
events, so the `sessionID` argument matches it. Secret-bearing fields are removed (see "Privacy").

### Choosing a turn-end event

OpenCode 2.4.5 has **no `session.idle`** event. Two events mark the end of a reply:

- **`session.execution.succeeded`** (also `.failed`, `.interrupted`): the run finished. Use it as the
  turn-end trigger. The feed sends it without `location`, so apex looks the session up
  (`GET /api/session/:id`) and delivers only when the session belongs to this project.
- **`session.step.ended`**: fires once per model step, with `location` and `sessionID`. A reply with
  tool calls has several steps, so it is not the end of the run. Use it only for single-step replies.

## Storm rules

Automation runs are serialised, so a noisy stream fills the queue. The server enforces:

- a glob never matches `*.delta`, `session.tool.progress` or `pty.*`. Name those exactly if you
  need them;
- a bare `*` is refused;
- a glob that can match session events (`session.*`, `*.idle`) requires `sessionID`;
- each stream takes at most about 1 event per second (burst 10). The rest is counted, and the
  next delivered event carries `dropped: n`;
- events of other directories and workspaces are never delivered.

**Self-trigger guard (on by default).** An automation's action runs a turn in a session, and that
turn emits events of the same session. Without a guard, an automation watching its own session
re-fires forever (a live check fired 19 times before it was paused). apex tracks each session's
turn origin from the feed:

- a user message whose id starts with `msg_aut_`, or that carries `metadata.automation`, opens an
  **automation turn**;
- until that turn ends (`session.execution.succeeded|failed|interrupted`; `session.step.ended` is one
  step and does not end it),
  the session's events are not delivered to `opencode.event` streams;
- the turn-end event itself is suppressed too, so the loop does not re-fire on it;
- a human message after that opens a normal turn again;
- other sessions are not affected.

To chain on purpose, pass `includeAutomationTurns: true` on the `opencode.event` trigger. Those
streams receive the automation turns as well.

## Location rule

An event is for this project when its `location.directory` equals the project directory and it
has no workspace. Session events (`session.*`) without `location` are located with
`GET /api/session/:id` (cached per process: 2000 entries, 10 minutes). If the lookup fails, the event
is **dropped** and counted in the child's debug counter `unresolved`. Session events are never
passed through the allowlist. Other location-less events pass only from `credential.*`,
`integration.updated` and `provider.updated`.

## Privacy

Before anything reaches an automation, apex removes, per event type:

- `form.replied`: the `answer`; `form.created`: everything but identifiers;
- `session.tool.input.*`, `session.tool.progress`, `session.tool.success`, `session.shell.ended`,
  every `*.delta` (model text and reasoning): only identifiers stay;
- `pty.*`: `info`.

The rest passes through the redaction engine (the same one as the model input). Each string is
capped at 2 KB (`truncated: true`) and each event at 16 KB. Events that cannot be redacted (the
redaction module is off) are not delivered.

## Catching up on callbacks

Callback messages stay until read (7 days). A stream delivers new ones from the moment it opens.
To catch up after a gap or a restart, read them with `apex_callback_read`. The client replays at
most the last hour. Callback bodies are untrusted: they arrive labelled as data. Callbacks that
arrive while the server is idle (no subscription, see below) are delivered to the next subscriber.

## Handshakes (Slack url_verification, Meta hub.challenge)

apex answers every accepted request with a fixed 200. Services that need the challenge echoed
(Slack `url_verification`, Meta/WhatsApp `hub.challenge`) need an intermediary in front, such as
n8n or a small relay that echoes the challenge and forwards the rest to `apex_callback_create`.

## Deployment notes

- The server is one child process per OpenCode project, started by OpenCode from the `apex` MCP
  entry that apex writes (`endpoints.ts`, `mcpEntry`). It is not written when the project runs in a
  workspace.
- The server is idle until an automation subscribes (2.2.2): it holds no connection to the
  OpenCode event feed or to the daemon's callback stream. The first `events/stream` subscription
  opens both; they close 5 minutes after the last subscription ends. A trigger that resumes from a
  cursor across such a pause gets its next event with `truncated: true`, because events from the
  pause were not read.
- It is not shared across projects (`pool`): a shared process would not know which project a
  subscription comes from (OpenCode sends no folder on `events/stream`), and the project filter
  and privacy rules depend on it. OpenCode only pools local servers with a fixed `cwd` anyway.
- The server password is never written into the config: the entry holds only the name of the
  variable, or the file and field, where OpenCode keeps it.
- A user-defined MCP server named `apex` in the OpenCode config wins over apex's entry.
- Messages about the feed (reconnects, redaction failures) go to stderr of the child.
- Removal of the events module delivery is planned for 3.0. See [EVENTS.md](EVENTS.md) and
  [MIGRATION-2.1.md](MIGRATION-2.1.md).

# Relays: design guide (any language, any OS)

A relay is a long-running program that moves events from a source to apex. A watcher is the same
logic run on a schedule. Everything below applies to both.

Two targets, pick one per event:
- **Callback URL** (`apex_callback_create`): the relay POSTs the raw call to it. apex verifies it,
  stores it until read, answers 200. Automations get `callback.received` (reference only) and read it with
  `apex_callback_read`. Use it when the sender can send HTTP and you want the message kept.
- **events.ingest** (RPC): the relay sends `{source, type, eventID, payload}`. Automations get
  `apex.event` with the payload. Use it when the relay already normalizes the event.

## The loop

```
load config, cursor and the set of recently seen ids
forever:
  connect to the source                      outbound when possible (see reachability.md)
  for each raw event:
    normalize   → {source, type, eventID, payload}   (or the raw call, for a callback URL)
    drop        → own/outgoing items, duplicates, noise, items older than N minutes after a reconnect
    enrich?     → tools.run, only if the agent will need more than the event carries
    decide      → cheap rules here (keywords, sender, chat); judgement belongs to the agent
    deliver     → POST to the callback URL, or events.ingest; if OpenCode is down, keep it in an outbox and retry
    checkpoint  → save the cursor AFTER the delivery succeeded
  on any error: log one line, wait (1 s → 2 s → … → 60 s, plus jitter), reconnect
```

Rules that keep a relay out of trouble:
- **One responsibility.** The relay moves events. It does not reply, judge or summarise. That is the agent's job once it is awake.
- **Never wake an agent in a loop.**
  - Notify on changes, not on every check.
  - Drop what the user sends themselves.
  - After downtime, do not replay a flood. Skip items older than a few minutes, or send one `*.backlog` summary event.
- **Read the OpenCode URL and password on every call**, from the service record (`examples.md`). They change when OpenCode restarts.
- **Log one line per event**: `type eventID delivered=[…]`. Never log the password, tokens, the sender's secret or full payloads.
- Give it a **dry-run flag** that prints the normalized event instead of sending it.

## Getting events: source catalog

| Source | Transport | Direction | Resume after a disconnect | Notes |
| --- | --- | --- | --- | --- |
| Chat apps with a socket API (Beeper Desktop `/v1/ws`, Discord Gateway, Slack Socket Mode, Home Assistant) | WebSocket | outbound | ids or timestamps you saved | Answer pings; the server closes idle sockets |
| Your own services, MCP servers that publish a stream (`GET /events`) | SSE (`text/event-stream`) | outbound | `Last-Event-ID` header | A blank line ends one event; `:` lines are keep-alives |
| Telegram Bot API `getUpdates`, Matrix `GET /sync`, many REST APIs | long polling | outbound | `offset`, `since` or `next_batch` token | Simplest to get right |
| Email | IMAP IDLE (or polling `UID SEARCH`) | outbound | `UIDVALIDITY` + last `UID` | Re-issue IDLE at least every 29 min (RFC 2177); JMAP has push too |
| Any API with "list since" | polling (watcher) | outbound | timestamp or id | Respect rate limits; poll at the slowest acceptable pace |
| Queues and brokers (MQTT, Redis Streams, NATS, AMQP, Google Pub/Sub pull, SQS) | consumer | outbound | the broker keeps the offset; ack after delivery | Best for store-and-forward from a public receiver |
| Databases | Postgres `LISTEN/NOTIFY`, change streams | outbound | a `seq`/`updated_at` column | Notify carries ids; read the row afterwards |
| Local machine | file watch, `journalctl -f`, `tail -F`, process exit | local | file offset | Watchers and CI wrappers |
| Webhooks (GitHub, Stripe, n8n, forms…) | HTTP POST to you | **inbound** | the provider's delivery id | Needs a public address: see `reachability.md` |
| An MCP server | `tools.run` from a watcher | outbound via OpenCode | whatever the tool returns | MCP resource subscriptions are rarely implemented: poll a tool instead |

If a service offers both a webhook and a socket or long-poll mode, **take the outbound one**: no tunnel, no public port, nothing lost while the relay restarts.

## Event shape (events.ingest)

```jsonc
{
  "source": "imap-work",                    // who sends: stable, one per relay/account
  "type": "email.received",                 // what happened: dotted, noun.verb
  "eventID": "imap-work:INBOX:4711:98213",  // unique per real-world event (provider id, or a hash)
  "payload": {                              // what the agent needs to act, small
    "mailbox": "INBOX", "uid": 98213, "from": "ana@example.com",
    "subject": "Invoice 2026-10", "snippet": "first 300 characters…", "url": "…"
  }
}
```

- **`eventID`:**
  - apex ignores a repeated `eventID` for 5 minutes. Beyond that, deduplicate in the relay with a bounded set of recent ids, for example the last 5 000, stored in a file.
  - Prefix it with the source, because ids from different sources can collide.
- **`payload`:**
  - Ids first: chat id, message id, mailbox + UID, repo + run id. The agent uses them to act through its tools.
  - Then short text. Bulky content stays at the source: the agent fetches it.
  - No secrets, tokens or full headers: everything here ends up in a prompt.
- **`type`:** keep a small fixed set per relay, so automations can filter on it (`event` + `args`). Use separate types for failures that are not real events, such as `relay.error` or `relay.backlog`.

## Callback URL (raw calls)

`apex_callback_create({name, verify, ...})` returns `{url, secretFile}`. The relay forwards each call as sent:
- `verify: "token"`: send `X-Apex-Token: <token>` or `Authorization: Bearer <token>`; `tokenIn: "query"` puts it in `?token=`.
- `verify: "hmac"`: sign the raw body with HMAC-SHA256 with the secret (header `x-signature` by default; `encoding` hex or base64).
- `verify: "github" | "stripe" | "slack"`: the provider's own signature scheme. POST only.
- Read the secret from `secretFile` at run time. Never paste it in chat or in the relay's command line.
- A verified call gets a fixed 200; a failed one gets 401. Retry on 5xx or a network error, never on 401.
- The callback keeps unread messages 7 days (`ttlDays`, 1–30). The agent reads them with `apex_callback_read`.

## State that survives restarts

| What | Where | Why |
| --- | --- | --- |
| cursor (last id, `Last-Event-ID`, IMAP UID, offset) | a small file, written atomically (temp file + rename) | resume without gaps or replays |
| recently seen ids | a bounded list in a file | dedupe beyond apex's 5 minutes |
| outbox | a file or folder of events whose delivery failed | OpenCode was restarting or asleep |
| last state (watchers) | a file per target | notify only on changes |

Put them in a per-user state directory: `~/.local/state/<relay>/` on Linux, `~/Library/Application Support/<relay>/` on macOS, `%LOCALAPPDATA%\<relay>\` on Windows. Mode `0600` if they contain anything personal.

## Using OpenCode tools inside the relay (`tools.run`)

```
function runTool(tool, input):
    reply = POST TOOLS_RUN url {"input": {"tool": tool, "input": input, "timeoutMs": 60000}}
    if not reply.output.ok: return error(reply.output.error)   // denied, unknown, MCP down, timeout
    return reply.output.content                                // text; parse it yourself

on message event:
    details = runTool("messaging_read_messages", {"chat_id": event.chatID, "limit": 5})
    if error: ingest {type: "message.received", payload: {...event, enrichError: error}}   // still wake, but say so
    else:     ingest {type: "message.received", payload: {...event, context: lastLines(details)}}
```

- Get the exact tool id by asking the agent for its tool list. MCP tools are `<server>_<tool>`. Try the call by hand with `curl` first (see `examples.md`), and copy its `input`.
- `tools.run` executes **one** tool with the permissions of `events.tools.agent` (default `build`):
  - `ask` tools stall because nobody is there to approve, so keep writes out of the relay;
  - `execute` (code mode), `question`, `subagent` and `apex_*` are denied by default;
  - only the MCP servers connected in that project directory are available.
- It costs a full tool execution, so call it once per event that matters, not for every raw item.
- Keep "could not check" (`ok: false`) apart from "nothing happened". Send the first as its own `type` if the user should know.

## Several projects or agents

- Each `location[directory]` has its own callbacks, automations and MCP servers. A relay can send the same event to several directories: keep a list in its config and deliver to each. Alternatively, route by rule, for example work chats to one project and personal chats to another.
- Many relays for one user: give each its own `source` (`whatsapp-personal`, `imap-work`) or its own callback name. Automations then pick precisely (`args.callback`, `args.source`).

## Testing checklist

1. Dry run: the normalized events look right, and the noise is dropped.
2. Send one hand-made event to the callback URL (200) or to `events.ingest` (`accepted: true`). Check it with `apex_callback_read` or the automation's run. `delivered` in the reply is always empty (there are no subscriptions any more): an automation on `apex.event` is how you see it.
3. Restart the relay mid-stream: no gap, no replay.
4. Stop OpenCode for a minute: the relay retries, and the outbox drains when it comes back.
5. Kill the network: it reconnects with backoff, without a busy loop.

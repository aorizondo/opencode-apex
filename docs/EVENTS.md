# Events: wake an agent from outside, run tools without a model

The events module lets something **outside** a conversation reach apex: a cron job that found a failure, a CI pipeline, a webhook
from GitHub. An outside process can send an event, and it can run OpenCode tools (including MCP tools) without a model.

> **Deprecated.** Delivering events to sessions through subscriptions (`apex_subscribe`, `deliverAs`, `promptTemplate`) and the tools
> `apex_callback_endpoint`, `apex_set_callback_url` and `apex_webhook` still work and log one warning. They are removed in 3.0.
> Use OpenCode automations with the `apex` MCP server ([AUTOMATIONS.md](AUTOMATIONS.md)) and `apex_callback_create`. See
> [MIGRATION-2.1.md](MIGRATION-2.1.md). The `events.ingest` and `tools.run` calls are what automations build on.

## Turn it on or off

On by default: `modules.events`. The module, `events.server` and `events.tools` are sensitive: they count only from your global or
personal config, never from a repository ([CONFIG.md](CONFIG.md)). Automations and the plan link need this module on.

```jsonc
{ "modules": { "events": false } }
```

## Example

An outside script sends an event (the tool `apex_callback_endpoint` returns this call ready to copy, with the right URL):

```sh
curl -u "opencode:$(cat /path/to/password-file)" -H 'Content-Type: application/json' \
  -d '{"input":{"source":"monitor","type":"server.down","payload":{"host":"example.com"}}}' \
  'http://127.0.0.1:49374/api/rpc/apex/events.ingest?location%5Bdirectory%5D=%2Fhome%2Fme%2Fproject'
```

A subscription in the apex config that delivers it to the main session as a prompt:

```jsonc
{
  "events": {
    "subscriptions": [
      {
        "filters": [{ "field": "type", "operator": "equals", "value": "server.down" }],
        "deliverAs": "prompt",
        "promptTemplate": "Server down: {{payload.host}}"
      }
    ]
  }
}
```

## Options

| Key | Default | Meaning |
| --- | --- | --- |
| `events.routing` | `"all"` | `all`: every matching subscription gets the event. `first`: only the highest `priority` |
| `events.subscriptions` | `[]` | static subscriptions (fields below) |
| `events.server.url` | empty | address of this OpenCode server; empty: apex finds it |
| `events.server.publicUrl` | empty | address for senders on other machines; empty: found by itself |
| `events.tools.enabled` | `true` | allow `tools.run` |
| `events.tools.allow` | `["*"]` | tool-name globs (`*` and `?`) |
| `events.tools.deny` | `["question", "subagent", "execute", "apex_*"]` | wins over `allow` |
| `events.tools.agent` | `"build"` | whose permissions apply |
| `events.tools.timeoutMs` | `120000` | per call; a call can set its own |

All settings: [CONFIG.md](CONFIG.md#all-settings).

## Limits

- Subscriptions and the tools above are deprecated (removed in 3.0).
- `tools.run` runs a tool with the permissions of one agent. A permission that resolves to "ask" waits for the apex advisor (if on)
  or until `timeoutMs`. Anyone holding the server password can already do this through the session API; `allow` and `deny` only
  narrow this path.
- The OpenCode server has no webhook URL of its own. To receive webhooks from the Internet use a relay or a verified webhook
  ([ENDPOINTS.md](ENDPOINTS.md)); never expose the OpenCode server.
- A repeated `eventID` within 5 minutes is accepted but not delivered again. This memory is per directory and is lost when OpenCode
  unloads the plugin.
- Events from a project reach only that project.

## Concepts

| Term | Meaning |
| --- | --- |
| **OpenCode server** | The process that runs your agents (`opencode serve`, or the background service the app starts). It has an HTTP API on a local URL such as `http://127.0.0.1:49374`, protected with HTTP Basic auth. |
| **Session** | One conversation with an agent. Each belongs to a project directory. |
| **Event** | A small JSON message: `{source, type, payload}`. |
| **Subscription** | A rule: "when an event matches these filters, deliver it to this session, with this prompt". Delivering wakes the agent. |
| **RPC** | A function a plugin registered inside the OpenCode server, called with an authenticated HTTP `POST`. |

An RPC call to apex:

```text
POST <baseUrl>/api/rpc/apex/<method>?location[directory]=<project directory>
Authorization: Basic base64("opencode:<server password>")
Content-Type: application/json

{"input": { ...method arguments... }}
```

The answer is `{"output": { ...result... }}`. `location[directory]` names the project the call is for: OpenCode keeps plugins, tools
and subscriptions separately per directory. In `curl`, encode the brackets (`location%5Bdirectory%5D=`) and the directory.

## The RPC methods

| Method | Input | Output |
| --- | --- | --- |
| `events.ingest` | `{source, type?, payload, eventID?}` | `{accepted, eventID, delivered[]}` |
| `tools.run` | `{tool, input?, agent?, timeoutMs?}` | `{ok, tool, agent?, output?, content?, metadata?, error?, durationMs}` |
| `server.info` | `{}` | address and auth of this server |
| `status` | `{}` | `{modules, version, uptimeMs, endpoint}` |
| `ping` | `{payload?}` | `{pong, timestamp}` |

`events.ingest`:

- `source` (string) and `payload` (object) are required. A call without them is rejected by OpenCode with HTTP 400.
- `eventID` is optional; one is generated if missing.
- `delivered` lists the ids of the subscriptions that received the event. Empty means no subscription matched, none had a target
  session, the delivery failed, or the `eventID` was a duplicate.
- Any other failure (for example the module is off) comes back as `{"output":{"accepted":false, …, "error":"…"}}`.
- Every accepted event is also published as `apex.event` for [automations](AUTOMATIONS.md).

**Why an RPC and not an HTTP listener in the plugin.** OpenCode unloads a directory's plugins after 60 minutes without session
activity, and a listener inside the plugin would die with it. An RPC call waits until the plugins of its directory are active and
loads the directory on demand (a few seconds on the first call; longer the very first time, while OpenCode installs the plugin).

## Finding the server address

The tool `apex_callback_endpoint` (and the RPC `server.info`) tells an agent how an outside process reaches this server:

| Field | Content |
| --- | --- |
| `baseUrl`, `source` | Base URL and where it came from, in order: `config` (`events.server.url`), `service` (the background service record `<state>/opencode/service*.json` whose `pid` is this process; `<state>` is `$XDG_STATE_HOME` or `~/.local/state`), `argv` (the `--hostname` and `--port` of `opencode serve`). `null` if none applies. |
| `rpc.ingest`, `rpc.toolsRun`, `rpc.status`, `rpc.ping` | Full URLs of the methods, with this project's `location[directory]`. |
| `auth` | `{scheme:"basic", username:"opencode", password}`. `password` says **where** the password is, never its value: `{kind:"file", file, field:"password", shell}` for the background service, `{kind:"env", env:"OPENCODE_SERVER_PASSWORD", shell}` for `opencode serve`, or `null`. `shell` is a command that prints it. |
| `publicUrl`, `publicUrlSource` | URL for senders on other machines. Order: runtime value (tool `apex_set_callback_url`), `events.server.publicUrl`, OpenCode remote access (`opencode service set remote true`, found automatically). Source: `runtime`, `config`, `service-remote` or `null`. |
| `publicRpc` | The `rpc.*` URLs built on `publicUrl`; `null` without it. |
| `examples` | Ready `curl` commands for `ingest` and `toolsRun` that read the password at run time (tool only). |
| `hint` | Present when `baseUrl` is unknown: set `events.server.url`. |

The password is never returned on purpose: it would end up in the conversation and in the provider's logs.

## Subscriptions

A subscription filters events and delivers the matching ones to a session, as a **prompt** (a user message: the agent starts a
turn) or as a **synthetic** message (a silent note; it starts a turn only with `resume: true`). They come from two places:

- **Dynamic**: created by an agent with `apex_subscribe`, bound to the calling session, kept across restarts.
- **Static**: `events.subscriptions` in the apex config. Ids `static-0`, `static-1`…, read-only.

| Field | Default | Meaning |
| --- | --- | --- |
| `sessionID` | auto | Target session. Empty, null or missing: the **main session** (below). |
| `agent` | none | Switch the target session to this agent before delivery (the switch stays). |
| `filters` | `[]` | All must hold. **No filters: every event matches.** |
| `promptTemplate` | none | Inline prompt text with placeholders. |
| `promptTemplateFile` | none | Prompt file; wins over `promptTemplate`. Relative paths only (project, or `~/…`); absolute paths and `..` are rejected. A missing file is created with a default template. |
| `deliverAs` | `"synthetic"` in config, `"prompt"` in `apex_subscribe` | `prompt` wakes the agent; `synthetic` is a silent note. |
| `resume` | `false` | `synthetic` only: `true` wakes the agent. |
| `delivery` | `"queue"` | `queue` waits for the current turn to end; `steer` injects into the turn in progress. |
| `priority` | `0` | Higher first. With `routing: "first"` only the highest is delivered. |
| `enabled` | `true` | Disabled subscriptions never match. |

**Filters** are `{field, operator, value?, pattern?}`. `field` is a dot path: `source`, `type`, `eventID`, `timestamp`, `location`
or `payload.<path>`.

| Operator | True when |
| --- | --- |
| `equals` | the value is strictly equal to `value` |
| `contains` | the string contains `value`, or the array includes it |
| `matches` | the string matches the regular expression in **`pattern`** (not `value`) |
| `gt`, `lt` | greater, lower than `value` (numbers) |
| `in`, `notIn` | the value is, is not, one of the items of the array `value` |
| `exists`, `notExists` | the field is present and not null, missing or null |

**Templates** use `{{eventID}}`, `{{source}}`, `{{type}}`, `{{payload}}` (whole payload as JSON) and `{{payload.<path>}}` (strings
as-is, other values as JSON). Without a template the agent gets the whole event as JSON.

### Main session

With no `sessionID`, the event goes to the **active main session**: the latest **root** session (no `parentID`) created in this
project. It is never bound to subagent sessions, the advisor session (`apex-advisor`), the runner session of `tools.run`
(`apex-runner`), or sessions of another directory. The binding follows `session.created` of root sessions, is cleared on
`session.deleted` of the bound one, and is restored at plugin load if that session still exists. With no target, the event is not
delivered to that subscription and a warning is logged; the ingest call still succeeds. Set `sessionID` to pin a session.

## `tools.run`

An outside process runs ONE tool (built-in, from a plugin, or from an MCP server) and gets its result, with no model. It is meant
for watchers that depend on something only OpenCode can reach.

- Check order: `enabled`, `deny`, `allow`, the tool must exist in this directory, then the permissions of the agent (`agent` from
  the call, else `events.tools.agent`).
- `tool` is the tool id as agents see it (MCP tools are usually `<server>_<tool>`).
- Tools run on behalf of a hidden **runner** session per directory (agent `apex-runner`, title `apex · tools.run`). It never becomes
  the main session, is archived so it stays out of your session list, and is never prompted.
- Calls are not recorded in any session history and do not fire the `tool.execute.before` or `after` hooks.
- Errors (denied, unknown tool, permission blocked, timeout) come back as `ok: false` with `error`, not as HTTP errors.

## Tools

| Tool | What |
| --- | --- |
| `apex_subscribe` | creates a subscription bound to the calling session |
| `apex_unsubscribe` | removes a dynamic subscription by id |
| `apex_list_subscriptions` | lists config (`readonly: true`) and dynamic subscriptions |
| `apex_callback_endpoint` | server address, RPC URLs and auth |
| `apex_set_callback_url` | sets or clears (`null`) the server's public URL |

The skill `apex-automation` ships with the package (`skills/apex-automation/SKILL.md`). Its `references/` cover relay design
(`relays.md`), reachability and tunnels (`reachability.md`, `tunnels.md`), running on any system (`run-anywhere.md`) and copyable
code (`examples.md`).

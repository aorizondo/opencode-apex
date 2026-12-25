# opencode-apex

**A modular plugin for [OpenCode](https://opencode.ai) V2** that adds:
- secret redaction;
- event-driven automations (callbacks, webhooks, scheduled watchers that wake an agent up);
- AI-assisted permission decisions;
- per-agent meta-permissions;
- access to OpenCode's temporary directory without prompts;
- (deprecated) `browser.*` tools driven by a headless or remote Chromium over CDP. To let
  agents use your own browser, use OpenCode's [browse](https://opencode.ai/product/browse).

> [!IMPORTANT]
> **OpenCode V2 only (OpenCode ≥ 2.1).** apex is written against the V2 plugin runtime
> (`Plugin.define` from `@opencode/plugin/effect`). It does **not** load in OpenCode V1, and
> versions of OpenCode V2 older than 2.1 are not supported. Check yours with
> `opencode --version`. Tested on **2.6.0 and later**: what a version lacks turns off only the
> feature that needs it, with one log line ([docs/COMPAT.md](docs/COMPAT.md)).

---

## Contents

- [Why apex](#why-apex)
- [What is this, in plain words](#what-is-this-in-plain-words)
- [Modules](#modules)
- [Requirements](#requirements)
- [Install](#install)
- [Update / reinstall](#update--reinstall)
- [Configuration](#configuration)
- [Automations: waking an agent from outside](#automations-waking-an-agent-from-outside)
- [Calling apex over RPC](#calling-apex-over-rpc)
- [Tools added to your agents](#tools-added-to-your-agents)
- [RPC reference](#rpc-reference)
- [Security notes](#security-notes)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

---

## Why apex

Five things apex does, each one you can see for yourself:

- Your secrets never reach the model. Values are replaced by markers before the model sees them, and restored only for the tool that needs them.
- Fewer permission prompts, each decision with its reason.
- Cheap models do the legwork; the strong one orchestrates.
- Scripts, webhooks and schedules can wake your agent.
- It learns from your sessions and tells you when another session is on the same thing.

Try it: run `/apex-tour` in OpenCode. It takes about 3 minutes, runs live demos in your own environment, and shows the figures apex has already produced on your machine; those figures stay local. A public URL is only created with your explicit consent. Any step can be skipped, and `/apex-tour <step>` teaches one step (for example `/apex-tour redact`).

## What is this, in plain words

A few OpenCode terms used throughout these docs:

| Term | What it means |
| --- | --- |
| **OpenCode server** | OpenCode is a client/server app. The TUI, the desktop app and `opencode run` all talk to a local **server** process over HTTP. The desktop app starts it as a background *service*; `opencode serve` starts one by hand. |
| **Plugin** | A package the server loads to add features: new tools, agents, permission logic, skills… You list plugins in `opencode.json` and OpenCode installs them from npm. |
| **Session** | One conversation with an agent. |
| **Agent** | A configured assistant (`build`, `plan`, your own…) with its own model, prompt and permissions. |
| **Tool** | Something an agent can call: `read`, `shell`, `edit`, MCP tools, browser tools… |
| **Skill** | A Markdown guide an agent can load when a task needs it. apex ships six: `apex-automation` (waking agents from outside, public URLs), `apex-setup` (diagnose, configure, update and roll back apex), `opencode-config` (advanced `opencode.json` and how to write it safely), `apex-credentials`, `apex-swarm-models` and `apex-fanout` (these two are registered by their own module: the swarm and the fan-out). |
| **RPC** | Here, an **authenticated HTTP POST to the OpenCode server** that runs a method a plugin registered: `POST <server>/api/rpc/apex/<method>`. It lets scripts and other programs talk to apex. |

apex is one plugin with independent modules. Each one can be switched on or off.

## Modules

| Module | What it does | Default | Docs |
| --- | --- | --- | --- |
| **Redact** | Detects secrets (API keys, tokens, private keys…) in what the agent sees, encrypts them (AES-256-GCM) and replaces them with a readable marker. When the agent passes the marker back to a tool, the real value is restored. 41 bundles / 104 patterns. | on | [docs/REDACT.md](docs/REDACT.md) |
| **Cred** | Manages your KeePass (`.kdbx`) credential file: the `apex_cred_*` tools add, change, remove and show credentials, each approved by the person (in the Desktop dialog, the TUI dialog or the OpenCode mobile app; on the phone the person types a 2-digit code from the push on a one-time secure page, so the secret never goes through OpenCode), and local proxies add the auth to HTTP calls. Redact masks every stored secret by exact value, reloading when the file changes (KeePassXC compatible). Since 2.1 this replaces [credential-use-mcp](https://github.com/aorizondo/credential-use-mcp) ([migration](docs/MIGRATION-2.1.md)). | on | [docs/CRED.md](docs/CRED.md) |
| **Extras** | Adds MCP servers to OpenCode's config: [ast-grep-edit-mcp](https://github.com/aorizondo/ast-grep-edit-mcp) (structural search and rewrite), and any other server. | on (presets: ast-grep off) | [docs/EXTRAS.md](docs/EXTRAS.md) |
| **Agent request** | Sends each agent's `request.headers` and `request.body` from OpenCode's config, which OpenCode 2.x accepts but drops ([#49550](https://github.com/anomalyco/opencode/issues/49550)). Leaves out `temperature`/`top_p` for models that take no temperature. Temporary, until OpenCode sends them itself. | **off** | [docs/AGENT-REQUEST.md](docs/AGENT-REQUEST.md) |
| **Swarm** | Turns `build` into an orchestrator that delegates by default, with six specialist subagents (explore, researcher, fixer, oracle, git-ops, observer). Each agent gets a model tier and an effort level, picked from a candidate list against OpenCode's catalog. Read-only roles are enforced in a permission hook. | **on** since 1.6.0 (`false` turns it off) | [docs/SWARM.md](docs/SWARM.md) |
| **Idle compact** | Compacts a top-level session after it has been idle for `idleCompact.afterMinutes` (default 50), so the 1 h prompt cache is used right before it expires. Skips subagents, archived and already compacted sessions. Does not warm the cache. `idleCompact.mode: "hold"` instead prepares the summary while the cache is warm and applies it only if you come back with a cold one. | **off** | [docs/CONFIG.md](docs/CONFIG.md#idle-compact) |
| **Plan** | A task list attached to a plan, kept up to date by code from the swarm's delegations (`[step N]` marks, child success/failure, `NEEDS`). The agent registers it once with `apex_plan_set`; `/apex-plan` shows it, and `plan_view` shows it as an MCP App where `mcp_apps` is on (see [MCP App](#mcp-app-plan_view)). Costs no model turns to maintain. State lives per root session in a machine-wide registry, so it survives compaction, restarts and moving the session to another project. | **on** since 2.0 (`false` turns it off) | [docs/CONFIG.md](docs/CONFIG.md#plan) |
| **Memory sync** | Keeps the wiki (the agent's memory) in a git repo you choose, so a PC and a server share one memory. Three-way merge per file, no force push, deletion guard, secret scan, `/memory-sync now\|status\|force`. | **off** | [docs/MEMORY-SYNC.md](docs/MEMORY-SYNC.md) |
| **UI** | `/apex-plan-approve` opens an OpenCode form to approve the pending steps of the plan (unticked steps are skipped), answers are applied once and reconciled at startup. Read-only RPC namespace `apex-ui` (`plan.get`, `forms.pending`, `shell.list`, `shell.read`). Also the live output of shell commands: a Desktop panel and `/apex-live-output` in the TUI ([docs/LIVE-OUTPUT.md](docs/LIVE-OUTPUT.md)). Design in `docs/design/UI.md`. | **off** | [docs/CONFIG.md](docs/CONFIG.md#ui) |
| **Events** | Lets programs outside OpenCode (scripts, cron jobs, webhooks, n8n…) notify an agent. **Subscriptions** decide which session receives what. `tools.run` lets those programs use OpenCode tools. | on | [docs/EVENTS.md](docs/EVENTS.md) |
| **Advisor** | When a tool call needs permission ("ask"), a small dedicated agent decides `allow` or `deny`, so you aren't asked about every step (`advisor.decisive`, on by default since 1.6.0, lets it resolve the prompt; `false` only annotates it). It sees the recent activity of the session tree (your messages, the agent's final texts, tool calls without outputs), and for `kill`/`pkill` it is told whose process each target is (read from `/proc`). Its model can be a tier or a list of candidates; quota failures and repeated failures move it to the next one, or send permissions straight to you for a while. It also gives background hints with a source, answers the questions of work agents, and asks you (not the advisor) when two sessions would write the same resource at the same time. `/advisor-stats` shows its numbers. In sessions of the ACP bridge, silent notes ask for a single invisible character as the only output (`advisor.silentSentinel`, on). | on | [docs/ADVISOR.md](docs/ADVISOR.md) |
| **Guard** | Meta-permissions per agent, tool and path, with a report of what was attempted and decided. | **on** (enforce mode) | [docs/GUARD.md](docs/GUARD.md) |
| **Browser** *(deprecated)* | Serves OpenCode's `browser.*` tools against an **external** Chromium over CDP. Superseded by OpenCode's [browse](https://opencode.ai/product/browse) for your own browser; kept for a headless or remote Chromium and for `browser.*` performance captures. | **off** | [docs/BROWSER.md](docs/BROWSER.md) |
| **Temp access** | Allows `external_directory` in OpenCode's temporary directory (`<tmpdir>/opencode`, `/tmp/opencode` on Linux) without asking. OpenCode tells the model to use it but no rule approves it. A deny you configure for that path still wins. | on | — |
| **Grants** | Remembers what you allow once and what the advisor allows, as narrow grants per project (`/apex-grants` lists, revokes or clears them). Folders that could run code (shell and tool configs, package managers, `/etc`…) are never granted. | on (`grants.enabled`) | [docs/CONFIG.md](docs/CONFIG.md) |
| **Endpoints** | Public URLs through [OpenTunnel](https://opentunnel.xyz) (same device tunnel as OpenCode remote access, own routes) and **verified webhooks** (GitHub, Stripe, Slack, HMAC, token) that wake agents without exposing the server password. Optional TTL. Kept by a per-user apex daemon that outlives the plugin; Linux, macOS, Windows, no tunnel CLI. The daemon starts on first use (an endpoint tool, an event ingest, or a registry entry from earlier), not at plugin load. | on | [docs/ENDPOINTS.md](docs/ENDPOINTS.md) |

Turn modules on or off in `modules`. That is the only switch: there is no `<module>.enabled`.

```jsonc
"modules": { "redact": true, "cred": true, "extras": true, "agentRequest": false, "swarm": true, "plan": true, "ui": false, "idleCompact": false, "memorySync": false, "events": true, "advisor": true, "guard": true, "browser": false, "tempAccess": true, "endpoints": true, "automations": true }
```

## Requirements

- **OpenCode ≥ 2.1** (V2). Nothing else: OpenCode downloads the plugin and its dependencies
  itself.
- For the automation examples, a shell with `curl` and `sed`.
- Optional: `bun` if you want to hack on apex. For browsers, OpenCode's
  [browse](https://opencode.ai/product/browse); apex's deprecated Browser module needs a
  Chromium with remote debugging.

## Install

Add apex to the `plugins` list of your OpenCode config:
- global: `~/.config/opencode/opencode.json`, applies to every project;
- project: `opencode.json` at the project root.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-apex",
      "options": {
        "modules": { "redact": true, "events": true, "advisor": true, "guard": false }
      }
    }
  ]
}
```

Reload OpenCode with `opencode reload` (closing and reopening the desktop app does nothing: the service keeps running; `opencode service restart` restarts it). The first
time a project uses apex, OpenCode installs it from npm. That takes a few seconds; the first
request may fail while the install finishes, so retry it.

**Check that it loaded:** ask an agent to call `apex_callback_endpoint`, or see
[Calling apex over RPC](#calling-apex-over-rpc) → `apex/status`.

## Update / reinstall

OpenCode caches installed plugins and **does not refresh them on its own**. In OpenCode 2.1,
`opencode plugin update` only handles TUI plugins, so for apex:

1. Stop OpenCode (close the app, or `opencode service stop`).
2. Delete apex's cache entry: `rm -rf ~/.cache/opencode/npm/opencode-apex@*`
3. Start OpenCode again. It reinstalls the latest apex with matching dependencies.

Do this **after upgrading OpenCode** too. apex warns in the server log if its dependencies no
longer match the running OpenCode.

## Configuration

apex reads its settings from three places, merged in this order (later wins):

| # | Source | Scope |
| - | --- | --- |
| 1 | `~/.config/opencode/opencode-apex.jsonc` | global file |
| 2 | `options` of the plugin entry in `opencode.json` (OpenCode merges global + project) | inline |
| 3 | `<project>/.opencode/opencode-apex.jsonc` | project file |

- Comments are allowed: `//`, `/* */` and `#`.
- Environment variables can be referenced inside values. See [docs/CONFIG.md](docs/CONFIG.md)
  for the exact syntax, every key and its default.
- [`opencode-apex.jsonc`](opencode-apex.jsonc) is a fully commented template.
- Experimental: `workbench.enabled` (default `false`) turns on the workbench: usage store, plan list/compact/Gantt views, stuck-agent watcher, recall ledger and voice. Set it to `true` to try them. User guide: [docs/WORKBENCH.md](docs/WORKBENCH.md); design: [docs/design/WORKBENCH.md](docs/design/WORKBENCH.md).

## Automations: waking an agent from outside

Typical request to an agent:

> *"Check every 5 minutes whether server X is up; if it goes down, diagnose it."*

With apex the agent sets this up itself:

```
cron / systemd timer ──▶ watcher script ──(needs an OpenCode tool? apex/tools.run)──▶ OpenCode
                              │
                              └─ condition met? ──(apex/events.ingest)──▶ subscription ──▶ agent wakes up
```

1. **Subscribe.** The agent calls `apex_subscribe`: "when an event of type `server.down`
   arrives, send this session a prompt: *diagnose it*".
2. **Watch.** The agent writes a small script and schedules it with a systemd timer or cron.
   The script checks the server. If the check needs something that only exists inside
   OpenCode (an MCP tool, the browser…), it calls `apex/tools.run`. No model is involved and
   no tokens are spent.
3. **Notify.** When the state changes, the script calls `apex/events.ingest`. The
   subscription delivers the prompt and the agent starts working.

Why the clock lives **outside** OpenCode: OpenCode unloads a project's plugins after **60
minutes without session activity**, and after a restart it doesn't load them until something
uses that project. A timer or HTTP listener inside a plugin would silently stop. An RPC call,
on the other hand, loads the project on demand. The first call after an idle period takes a
few seconds.

**Webhooks** work the same way, with one extra piece. A service such as GitHub or Stripe calls a
small **relay** (n8n, or the Node relay in the bundled skill). The relay turns that HTTP
call into `apex/events.ingest`. OpenCode itself doesn't expose a webhook URL.

The same idea covers any always-on event source: a relay keeps an outbound connection to a
chat app, a mailbox (IMAP IDLE), an SSE or WebSocket stream or a queue, and forwards what
matters.

apex registers a skill, **`apex-automation`**, that teaches agents the whole recipe:
- discovering the server URL;
- subscribing;
- designing a relay or watcher in any language and running it on any OS (systemd, launchd,
  Task Scheduler, Docker, pm2);
- calling OpenCode and MCP tools from relay code with `tools.run`, and its limits;
- reachability: why a relay behind NAT can't receive Internet webhooks, and the workarounds
  (outbound modes, Cloudflare/Tailscale/ngrok tunnels, reverse SSH, store-and-forward);
- copyable examples in sh, Python, Node and PowerShell, plus an n8n recipe.

Full reference: [docs/EVENTS.md](docs/EVENTS.md).

## Calling apex over RPC

Every apex RPC method is an HTTP POST to the OpenCode server:

```
POST <server-url>/api/rpc/apex/<method>?location[directory]=<project-path>
Authorization: Basic base64("opencode:<server-password>")
Content-Type: application/json

{"input": { ...method input... }}          →   {"output": { ...result... }}
```

- **`<server-url>`**: where your OpenCode server listens. For the background service it's the
  `url` field of `~/.local/state/opencode/service.json` (or `$XDG_STATE_HOME/opencode/`). For
  `opencode serve --port N` it's `http://127.0.0.1:N`.
- **`<server-password>`**: the user is always `opencode`; the password is:
  - for the service, the `password` field of that same file (mode 0600);
  - for `opencode serve`, `OPENCODE_SERVER_PASSWORD`, or the password printed at startup.
- **`location[directory]`**: the project whose apex should handle the call: its subscriptions,
  its MCP tools, its permissions. URL-encode it if the path contains spaces. In curl, write
  the brackets as `%5B` `%5D`.

You don't have to work this out by hand. The tool **`apex_callback_endpoint`**, or the RPC
`apex/server.info`, returns:
- the server URL;
- the ready-made method URLs for the current project;
- *where* the password is (never the password itself);
- copy-paste curl examples.

A first call from a terminal, against the background service:

```sh
STATE=~/.local/state/opencode/service.json
URL=$(sed -n 's/.*"url" *: *"\([^"]*\)".*/\1/p' "$STATE")
PW=$(sed -n 's/.*"password" *: *"\([^"]*\)".*/\1/p' "$STATE")

curl -sS -u "opencode:$PW" -H 'content-type: application/json' \
  -X POST "$URL/api/rpc/apex/status?location%5Bdirectory%5D=$PWD" -d '{"input":{}}'
# → {"output":{"modules":{...},"version":"0.2.x","uptimeMs":...,"endpoint":{...}}}
```

Run a tool from a script, here `read` in the current project:

```sh
curl -sS -u "opencode:$PW" -H 'content-type: application/json' \
  -X POST "$URL/api/rpc/apex/tools.run?location%5Bdirectory%5D=$PWD" \
  -d '{"input":{"tool":"read","input":{"path":"README.md"}}}'
# → {"output":{"ok":true,"tool":"read","agent":"build","content":"...","durationMs":14}}
```

## Tools added to your agents

| Tool | Module | What it does |
| --- | --- | --- |
| `apex_subscribe` | events | Creates an event subscription for the calling session (filters, prompt template, agent to switch to, delivery mode) |
| `apex_unsubscribe` | events | Removes a subscription by id. Subscriptions from config are read-only |
| `apex_list_subscriptions` | events | Lists subscriptions; config ones are marked read-only |
| `apex_callback_endpoint` | events | How an external program reaches this server: URL, RPC URLs for this project, auth, curl examples |
| `apex_set_callback_url` | events | Sets or clears the server's public URL (tunnel / reverse proxy), for senders on other machines |
| `apex_webhook` | endpoints | Verified webhook URL (github, stripe, slack, hmac, token) that calls `events.ingest` locally: create / list / delete, TTL |
| `apex_tunnel` | endpoints | Publishes a local port on an OpenTunnel HTTPS URL: open / list / close, TTL |
| `apex_daemon` | endpoints | Daemon status and stop |
| `plan_view` | MCP server `apex` | Shows the session's plan as an MCP App (`ui://apex/plan`), with a Refresh button that calls the app-only `plan_refresh`. See [MCP App](#mcp-app-plan_view) |
| `apex_advisor_decide` | advisor | The advisor agent's only tool: `allow` / `deny` + reason |
| `apex_guard_report` | guard | Report of what each agent attempted and what was decided. Offered only when you wrote your own `guard.agents` rules |
| `browser_target` | browser (deprecated, off by default) | Chooses which browser serves `browser.*`: `external` (CDP), `in-app` (desktop app) or `auto` |

apex also registers two hidden agents: `apex-advisor` for the Advisor and `apex-runner`, the
technical session behind `tools.run`.

For you, not the model: `/apex-guard [allow|deny|ask] [agent] [N]` shows the guard report in Spanish, as a person-only message with no model call.

## RPC reference

Namespace `apex`. Inputs and outputs go inside the `input` / `output` envelopes shown above.

| Method | Input | Output |
| --- | --- | --- |
| `ping` | `{ payload? }` | `{ pong, timestamp }` |
| `status` | `{}` | `{ modules, version, uptimeMs, endpoint }` |
| `server.info` | `{}` | same as the `apex_callback_endpoint` tool |
| `events.ingest` | `{ source, type?, payload, eventID? }` | `{ accepted, eventID, delivered[] }` |
| `tools.run` | `{ tool, input?, agent?, timeoutMs? }` | `{ ok, tool, agent, output?, content?, metadata?, error?, durationMs }` |
| `redact.process` | `{ text, mode? }` | `{ redacted, findings }` |

- `events.ingest`:
  - `delivered` lists the subscriptions that received the event. An empty list means none
    matched.
  - Re-sending the same `eventID` within 5 minutes is ignored, so retries are safe.
- `tools.run` runs **one** tool, with the permissions of the agent `events.tools.agent`
  (default `build`) or the `agent` you pass.
  - `events.tools.allow` / `deny` limit which tools can be run this way.
  - `question`, `subagent`, `execute` and the `apex_*` tools are denied by default.
  - Nobody is around to answer an "ask" permission: it waits for the Advisor, or until
    `timeoutMs` (default 120 s).

## TUI: /plan

With `modules.ui` on, the TUI part (`./tui`, loaded by OpenCode from the package) shows the plan of the current session in a side panel:

- `/plan` (also «apex: plan» in the palette) opens the panel «apex.plan»; `/plan` again closes it. Outside a session it says so in a toast.
- The panel has the plan as a tree (children with `├─` / `└─` connectors), each step with its status icon, its duration (running for the step in progress), `← 1, 2` for the steps it depends on and `→ 6` for the steps that depend on it. The step in progress is highlighted and its note is shown dimmed. The header has a text progress bar (`█░`), `done/total` and the total time, which runs live. Live time uses the server's clock (`now`), so a skewed local clock does not change it.
- Keys, while the panel has the focus (it takes it when it opens): ↑ ↓ or j k move the cursor, `c` quotes the step (`[plan vN · paso ID] title`, to the clipboard by OSC 52: the terminal must support it), `d` opens the detailed plan, `f` toggles full screen, Esc closes the panel.
- `d` reads the detailed plan from the server (`plan.detail`), writes it to a temporary file on this machine and opens it with `$VISUAL`, `$EDITOR`, `$PAGER` or `less`, suspending the TUI while it runs. When the program is not a pager, a toast says it is a read-only copy: changes do not go back to the plan.
- While the root session has open steps, the prompt footer shows the progress (`plan 6/9 · ▶ 7`), refreshed by the `plan.updated` event.

Data comes from the `apex-ui` namespace: `plan.view` `{ sessionID }` → `{ rootID, plan }`, `plan.detail` `{ sessionID }` → `{ path, markdown, updatedAt }` and the live event `plan.updated` `{ rootID, version }`. The contract lives in `rpc-ui.ts`, which the TUI and the GUI import without server code. The part is built from `client/tui.tsx` with `npm run build` into `dist/tui.js`.

## App: pestaña Plan

Experimental. The desktop app GUI part (`./gui-experimental`, which points at `gui/plugin.toml`; the plugin loads `gui/` as-is, with no build step) adds a «Plan» panel for the session:

- Header: the goal (Markdown), a progress bar with `done/total` and the percentage, the total time running live (it stops when the plan closes), the current step, and «Actualizar». When the plan has a detail file, «Plan detallado» opens it in the right panel.
- Tree: the substeps hang from their parent with guide lines. Each step shows a colored status chip (pendiente, en curso, entregado, bloqueado, fallido, saltado) with its icon, its title, and its duration («3m 12s»; it runs while the step is in progress; a tooltip gives the start and end times). Chips «depende de …» and «bloquea a …» list the related steps; hovering one highlights them. The step's note is rendered as Markdown. The step in progress is highlighted; the delivered and skipped ones are dimmed.
- The clock ticks every second while the tab is mounted. The server's `now` corrects the local clock offset.
- It reads the plan with `plan.view` from the session's own server (`session.server.client`) and refreshes live on `plan.updated` (filtered by the session's root). It asks again when the routed session changes.
- Each step has a "Citar" (quote) button: it attaches the step to the composer as a native quote (`[plan vN · paso ID] título`, plus the note when there is one). When the session cannot take quotes (a subagent session, or shell commands running), the text goes into the prompt instead.
- To open the tab, use the palette command «apex: plan» or `/plan` in the composer, on the session on screen.

The styles are the `client/gui.css` file, imported with `?inline` and added with `ctx.add(Style, css)`. All classes start with `apex-plan-`; the colors are neutral (`currentColor` with opacity) and the status colors are mid-tone, so they read in dark and light themes.

The tab needs the `apex-ui` RPC of the server, so `modules.ui` must be on, as for the TUI part. The GUI only calls `apex-ui` (`plan.view`, `plan.updated`); it does not change the contract in `rpc-ui.ts`.

## MCP App: plan_view

The stdio MCP server `apex` (`mcp/apex-events.ts`, `mcp/plan-app.ts`) exposes `plan_view`. It shows the
session's apex plan as an MCP App (`ui://apex/plan`) with a Refresh button; Refresh calls `plan_refresh`, a tool
only the app can call.

- It renders on the OpenCode Desktop app and on Android when the experimental `mcp_apps` flag is on.
- iOS and the TUI get the plan as text.
- The server speaks MCP protocol revision `2026-07-28`: it answers `server/discover`, and its results carry
  `resultType`, `ttlMs` and `cacheScope`.

### MCP App: workbench_view

`workbench_view` (same server, `mcp/workbench-app.ts`, `ui://apex/workbench`) shows the last 14 days of the
workbench: usage totals, top models and tools, failure clusters and stuck sessions, with a Refresh button
(`workbench_refresh`, app-only). It renders on Android with `mcp_apps` on; other clients get the summary as text.
It needs `workbench.enabled`; while it is off the view says how to turn it on.

## Security notes

- **The server password is a full credential.** Anyone who has it can drive your agents
  through the OpenCode API. With `events.ingest` they can inject prompts; with `tools.run`
  they can run tools. Keep the file at mode 0600, and don't paste the password into scripts,
  unit files or chats: read it at run time, as the examples do.
- To receive webhooks from the Internet, expose the **relay**, protected by its own token.
  Never expose the OpenCode server itself.
- Redact encrypts with the key in `redact.key` (`env:VAR`, `file:/path`, `hex:…`, `base64:…`).
  Without one, it generates a key and keeps it in `~/.config/opencode/apex.key` (mode 0600).
  Back that key up: if you lose it, the markers already in your session history can't be
  restored.

## Troubleshooting

See [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md). The most common cases:

| Symptom | Fix |
| --- | --- |
| `RPC is unavailable: apex` | apex isn't loaded in that project. Check `location[directory]` and the plugin entry, then retry (the first load installs it). |
| Plugin fails to load after an OpenCode upgrade | Reinstall it, see [Update / reinstall](#update--reinstall). |
| The automation stopped after an hour | Expected if it lived inside OpenCode. Move the clock outside (cron / systemd). |

## Development

```bash
git clone https://github.com/aorizondo/opencode-apex.git
cd opencode-apex && bun install
```

To run the local checkout instead of the npm package, point OpenCode at the directory:
`"plugins": [{ "package": "/path/to/opencode-apex" }]`.

```bash
bun test/events.test.ts                    # events, RPC, server discovery, tools.run, skills
bun test test/guard.test.ts                # guard
TEST_CDP_URL=9333 bun test test/browser.test.ts   # browser (needs Chromium with --remote-debugging-port=9333)
npm run typecheck                          # tsc --noEmit
npm run check:install                      # installs the package like OpenCode does; fails on duplicate `effect`
```

**Releasing.** Bump the version in `package.json` and `index.ts`, move the CHANGELOG entry to
`## [X.Y.Z]`, tag `vX.Y.Z` and publish a GitHub Release for that tag. The `Publish` workflow
(`.github/workflows/publish.yml`) then publishes to npm with provenance (Trusted Publishing).
Don't run `npm publish` by hand. Before it uploads, `npm publish` runs the tests, the
typecheck and the install check (`prepublishOnly`).

**Dependency rule.** OpenCode (≥ 2.1) serves `effect` and `@opencode/plugin` to plugins from
its own copy, so apex never pins `effect`: it is only an optional peer. The other `@opencode/*`
packages, such as `@opencode/schema`, do come from apex's own install and must match the host.
That's why `@opencode/plugin` is a `^2.1.1` dependency, and why apex is reinstalled after
upgrading OpenCode. See [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) before changing
dependencies.

```
opencode-apex/
├── index.ts              # entry point: Plugin.define, config loading, module registration
├── redact.ts · cred.ts · extras.ts · agent-request.ts · swarm.ts · events.ts · advisor.ts · guard.ts · browser.ts · endpoints.ts   # the modules
├── browser/              # CDP client, endpoint discovery, the 45 browser actions
├── core/
│   ├── config.ts         # config hierarchy, merge, comments, Zod schema
│   ├── rpc.ts            # the "apex" RPC namespace
│   ├── server-endpoint.ts# server URL + auth discovery for external programs
│   ├── tools-run.ts      # tools.run: allow/deny, permission agent, runner session
│   ├── skills.ts         # registers the skills shipped in skills/
│   ├── compat.ts         # load-time warnings when versions drift from OpenCode
│   └── …                 # redact engine, patterns, crypto, conditions, guard, advisor
├── skills/                         # agent guides: SKILL.md + references/ (apex-automation: relays, reachability, run-anywhere, examples, tunnels)
├── scripts/check-install.mjs        # pre-publish install check
├── test/                 # events, guard, browser suites
└── docs/                 # CONFIG · REDACT · EVENTS · ADVISOR · GUARD · BROWSER · TROUBLESHOOTING
```

Changes: [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)

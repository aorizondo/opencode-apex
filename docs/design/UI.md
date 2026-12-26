> Internal design notes, not user documentation. Built: forms and the `apex-ui` RPC ship; the status line below is out of date.

# Design: how apex shows information (text, forms, RPC and interface)

Status: **design, no code** (2026-12-08). None of this is implemented. It is used by
`docs/design/LEARN.md` (extended advisor), `docs/design/PLAN.md` (plan and task list)
and `docs/design/TOUR.md` (welcome tour).

> Note (2.0): the UI 2 forms (circuit-breaker and clash forms, one-line notes per step) are implemented in 2.0; the status line above predates that.

## Goal

That the plan, the advisor's notices, related sessions, learning proposals and the tour are
visible **everywhere OpenCode is used**: TUI, desktop app, web, and sessions on a remote server
(like opencode2 from the desktop app on another machine).

## Decisions (the maintainer, 2026-12-08)

| Topic | Decision |
|---|---|
| Base | What matters always goes as text in the session: it is seen everywhere. |
| Decisions that carry information | OpenCode forms (`session.form.*`), drawn by OpenCode itself, not by the plugin. |
| Data source | Only one: apex RPC methods, with events for changes. |
| Live state | Optional graphical parts: `./tui` (also with remote servers) and `./gui-experimental` (desktop app, only its local server). |
| Remote servers and web | Wait for or contribute to OpenCode issues; no unsafe shortcuts and no own web panel for now. |

## What OpenCode offers (checked 2026-12-08)

In the types of `@opencode/plugin` and `@opencode/client` 2.4.3 and in the documentation
(opencode.ai/docs/build/plugins/gui).

### Text in the session

- `ctx.session.synthetic` adds a message to the session (already used by `swarm.ts` and
  `events.ts`); with `resume: false` it does not wake the agent.
- apex command replies go by steer with `resume: false` (convention since `/cred`).
- Visible in all clients, because it is session content.

### Forms

- Server API: `session.form.create`, `get`, `reply`, `cancel` and `list`; events
  `form.created`, `form.replied` and `form.cancelled` (`@opencode/schema/form`).
- A form belongs to a session: `title`, `metadata` and `fields` (at least one).
- Field types:
  - `string`: with `options` to choose from (and `custom` to type another), `format` (email,
    uri, date, date-time), `placeholder`, `default`, length and pattern;
  - `number` and `integer`: with minimum, maximum and default value;
  - `boolean`;
  - `multiselect`: options with `label` and `description`, minimum and maximum chosen;
  - `external`: a link to a URL.
- All have `title` and `description`, and can be `required`, `hidden` or shown only according to
  another answer (`when`).
- **There is no free-text body**: the information goes in the title and the descriptions.
- apex can create them with an HTTP call to its own server, as the advisor already does
  (`serverCall` in `advisor.ts`). It does not need MCP.
- MCP elicitation (what credential-use used; 2.1 note: apex's credential panels use `cred.request`, see docs/CRED.md) most likely draws with this same mechanism; over MCP
  it needs a call in progress (usually a tool).
- Being part of the core, they should show in the TUI, the app, the web and with remote servers
  (phase 0).

### Graphical part of the desktop app (`./gui-experimental`)

- Export `./gui-experimental` of the same npm package, written with Solid and built with `gui()`
  from `@opencode/plugin/gui/vite`. Experimental API (PR #55246, October 2026).
- It can add:

| Element | What it is |
|---|---|
| `ComposerPill` | Pill above the text box, next to OpenCode's; opens a menu of rows with an icon, tone (success, warning, danger) and detail, or its own popover. It does not appear in subagent sessions. |
| `Panel` | Tabs in the session's side region (also a view for narrow screens). |
| `Slot` | `session.header`, `session.location.menu`, `session.panel.end`, `window.bottom`. |
| `SettingsPage` | Own page in the app's settings. |
| `Command` | Command in the palette, with shortcut and slash command. |
| `TitlebarItem`, `MenuItem`, `CodeBlock`, `CodeBlockAction`, `Theme`, `Style` | Other registrations. |

- It talks to its server part with `ctx.client.rpc(Def)`; the server can emit RPC events
  (`ctx.rpc` → `events.emit`) to announce changes.
- **Limit**: only the desktop app, and only from its own local server. The documentation says it:
  "the web app and remote SSH, WSL and HTTP servers load no third-party GUIs yet". The web only runs
  the built-in plugins.
- Open in OpenCode: #60976 (load GUIs in the web), PR #61950, PR #62608 (draft), #62561, #63990
  (per-session GUIs for any connected server; #64788 duplicate), #58421, #43132.

### TUI part (`./tui`)

- Slots (`home.footer`, `prompt.footer.status`, `sidebar.content`, `sidebar.footer`…), toasts,
  dialogs (alert, confirm, text, select), own routes, and access to the session's events and forms.
- The TUI loads the TUI parts from its own installation (`cli.json`) and asks the server which
  plugins are active: **it also works against a remote server**.

## Layers

1. **Text in the session**: inform. Works everywhere.
2. **Forms**: decisions that carry information. Should work everywhere.
3. **RPC**: the only data source for any interface.
4. **Live state**: TUI part and desktop app part, optional.

| Information | 1. Text | 2. Form | 4. Live state |
|---|---|---|---|
| Plan (`PLAN.md`) | `/apex-plan`; one line when the step changes; note on close with pending steps | Approve the plan: steps as `multiselect` (specialist and files in the description); uncheck the ones not wanted | Pill "Plan 2/5 · Migrate schema" with the steps in the menu; `sidebar.content` in the TUI |
| Parallel clash (`LEARN.md`) | The notice with the session, the resource and the time | "Session X changed acme/pgsql 2 min ago": continue, wait or see its card | Mark in `session.header` |
| Hints and background | Synthetic message | — | "apex" tab in the side panel |
| Advisor circuit breaker | One notice per trip | Try again, move to the next model or keep asking me | Pill in `warning` tone |
| Learning proposals | `/learn pending` | Each proposal with its citation in the description: approve or reject | Panel tab |
| Tour (`TOUR.md`) | The walkthrough | "Your configuration" step: a `boolean` per module with its explanation; consent for the webhook | `SettingsPage` with the modules |
| Figures | `/advisor-stats`, `apex_stats` | — | Panel tab |

## Forms: rules

- Only to decide something. **Never as a status panel**: a form stays pending until it is answered.
  Phase 0 (2026-12-08): a pending form **does not block the agent** (a prompt to the same session
  runs and finishes); if it takes over the text box in the interface it is still pending a visual
  check (`ROADMAP.md` #20).
- One at a time per session; if another apex one is pending, it waits or is grouped.
- Each form has its text equivalent: if it is not answered or is cancelled, nothing is blocked and
  what is pending stays available by command.
- The answer arrives through `form.replied`, but `form.*` events are **ephemeral**
  (`ephemeral(...)` in `@opencode/schema/form`): if apex restarts or unloads with a pending form, the
  event is lost. So apex stores the `formID` and which decision it belongs to in the machine's
  registry and, at startup, reconciles with `session.form.list`/`get` (`Form.Detail.state`): it applies
  the answered ones and re-attaches the pending ones. apex applies it and writes it down in the session.
- `session.form.*` is not in the plugin's `ctx.session`: apex creates and queries them over HTTP to its
  own server (`serverCall`, as the advisor already does).
- Short texts: the title says what is decided; the descriptions, what is needed to decide.
- Nothing secret in titles or descriptions (they pass through the redact engine).

## RPC

- Read-only methods, for example `plan.get`, `stats`, `related.list`, `advisor.status`,
  `learn.pending`, and the actions that already have their form or command (`learn.approve`…).
- Events with `events.emit` when something changes (`plan.updated`, `advisor.breaker`,
  `related.conflict`), so the graphical parts do not have to ask every so often.
- The same methods serve external scripts (apex's RPC already exists:
  `POST <server>/api/rpc/apex/<method>`).

## Graphical parts

- `./tui` first: it also reaches sessions on remote servers.
- `./gui-experimental` afterwards, for the desktop app with its local server.
- Each part in its own bundle and with the API version pinned: a change in the experimental API
  only breaks that part, not the plugin.
- No data of its own: everything comes from the RPC.

## Remote servers and web

- The graphical part is not loaded today for sessions on a remote server or in the web. Meanwhile
  layers 1 and 2 cover it.
- Follow #63990 and #60976, or contribute: the author of #63990 offered to implement it and apex
  would be a good test case.
- **Discarded**: calling the remote apex from the local graphical part with `ctx.servers.get(id)`,
  which gives any plugin the password and the client of all servers. #63990 itself flags it as a
  security problem.
- **Discarded for now**: an own web panel served by the apex daemon (authentication would have to be
  solved and exposed).

## Phases

0. **Checks**: consolidated with those of the other documents in `docs/design/ROADMAP.md` (common
   phase 0).
1. **Text and RPC**: messages, commands (`/apex-plan`, `/learn-pending`, `/advisor-stats`) and RPC
   methods with events.
2. **Forms**: approve plan, parallel clash, circuit breaker, learning proposals and tour
   configuration.
3. **TUI part**: plan in `sidebar.content`, status in `prompt.footer.status`, toasts.
4. **Desktop app part**: plan pill, "apex" tab, mark in `session.header`, settings page.

## Open questions

- Whether the desktop app's graphical part waits for #63990 (so it also reaches remote servers) or is
  done now for the local server only.
- Whether apex's forms are created through the server API or through elicitation of the `apex` MCP
  when a tool is in progress.

## Sources

- Types of `@opencode/plugin` 2.4.3 (`dist/gui`, `dist/tui`, `dist/effect/rpc.d.ts`),
  `@opencode/client` (`session.form.*`) and `@opencode/schema/form`.
- https://opencode.ai/docs/build/plugins/gui
- OpenCode: PR #55246, issues #60976, #62561, #63990, #58421, #43132, PR #61950, #62608.

## History

- **2026-12-08**: first version. The maintainer asks what exists for the desktop app and the web, besides
  the TUI, and proposes using elicitation forms to present information.
- **2026-12-08 (revision)**: `form.*` events are ephemeral, so apex persists the `formID` and
  reconciles at startup with `session.form.list`/`get`; it is noted that `session.form.*` is only
  accessible over HTTP from the plugin; common phase 0 in `docs/design/ROADMAP.md`.

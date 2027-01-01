# Configuring apex

> apex needs OpenCode V2, 2.7.0 or later ([COMPAT.md](COMPAT.md)). It does not load in OpenCode V1.

You do not need any setting to use apex. This page is for when you want to change something. It covers where the
settings live, which source wins when several define the same key, and the details that trip people up:
environment variables, comments, merge rules and prompt template files. Every key, with its default, is in
[All settings](#all-settings) at the end. The annotated template [`opencode-apex.jsonc`](../opencode-apex.jsonc) is
a file you can copy.

## Background: how OpenCode loads a plugin

An OpenCode *plugin* is a package that OpenCode loads into its server process to add
tools, hooks and agents. You enable it in OpenCode's own config file, `opencode.json`, in
the `plugins` list:

```jsonc
// opencode.json
{
  "plugins": [
    {
      "package": "opencode-apex",            // npm package name (or a local directory path)
      "options": { "modules": { "events": true } }  // handed to the plugin as-is
    }
  ]
}
```

OpenCode reads `opencode.json` from several places. The ones that matter here:

| File | Applies to |
| --- | --- |
| `<global dir>/opencode.json` (global) | every project |
| `<project>/opencode.json` (project) | that project only |
| `$OPENCODE_CONFIG` (extra file, when set) | added on top of the global directory |

The global directory is `$OPENCODE_CONFIG_DIR` when set, else `$XDG_CONFIG_HOME/opencode`, else
`~/.config/opencode`. `/etc/opencode` (the system directory) and the per-project overlay under
the global directory are **not trusted** by apex for sensitive keys.

When both exist, OpenCode does **not** merge their plugin options: the apex entry in the
project file replaces the global one as a whole, and the plugin gets only that one
`options` object. On first use OpenCode downloads the npm package and its dependencies into
its own cache (`~/.cache/opencode/npm/`); you do not run `npm install` yourself.

## Where apex reads settings from

apex accepts its settings through these *channels* (see the table below for their order):

1. **Its own config files**, named `opencode-apex.jsonc`:
   - **global**: `<global dir>/opencode-apex.jsonc`, where the global dir is `$OPENCODE_CONFIG_DIR`,
     else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`;
   - **local**: `<project>/.opencode/opencode-apex.jsonc`.
2. **Inline options**: the `options` object of the apex entry in `opencode.json`
   (example above).
3. **`apex.jsonc` files**: `<project>/.opencode/apex.jsonc` (the repository's) and
   `<global dir>/project/<id>/apex.jsonc` (yours, for one project).

All of them are optional. With none of them, apex starts with the defaults.

### Precedence

apex reads every layer itself, key by key. From **lowest to highest** priority, for a **non-sensitive** key:

| # | Layer | Where | Counts for |
| - | --- | --- | --- |
| 1 | Defaults | built in | everything |
| 2 | Deprecated global file | `<global dir>/opencode-apex.jsonc` | everything |
| 3 | Global plugin options | the apex entry of `<global dir>/opencode.json(c)`, `$OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT` | everything |
| 4 | Repository | apex options inline in the repo's `.opencode/opencode.json(c)` (and its parents), the deprecated `.opencode/opencode-apex.jsonc`, then `<project>/.opencode/apex.jsonc` (root → nearest) | non-sensitive keys, and only when the trust gate admits it |
| 5 | Personal project file | `<global dir>/project/<id>/apex.jsonc` | everything, sensitive keys included |

`<id>` is OpenCode's project id (`ctx.location.project.id`), the same one its experimental `project_overlay`
flag uses for `<global dir>/project/<id>/`; apex reads the file **even with that flag off**. The file is
optional (no file is normal) and OpenCode itself never reads `apex.jsonc`. Lists are replaced, not
concatenated. For a **sensitive** key (table below) the order is personal > global > default and the
repository never counts: the layers are 1, 2, 3 and 5 only (managed config, an administrator's policy, wins last).

`/apex-config` (or the RPC `settings.explain`, or the settings page) shows every non-default setting with
the layer it came from, what was ignored and why. Sensitive values are never shown.

If both the global and a repository `opencode.json` declare apex, OpenCode keeps one entry (the later file
replaces the earlier as a whole, see above); apex reads the files itself, so it still sees the global options.
It warns when the repository's entry changes the `package` of apex (a different copy of the plugin would load).

### Repository trust

A repository's files are untrusted input. By default (`ask`), a repository's apex settings count only after you accept
them. To trust every repository, set this in the global config or the personal file (never from a repository):

```jsonc
{ "projectConfig": { "trust": "always" } }   // "ask" is the default
```

With `ask`, the first time a repository brings apex settings the person gets a form that lists the **keys**
it sets (values shown escaped and cut, risky keys flagged, the ones a repository may not set named
separately) with *reject* and *accept*. Until accepted, the layer does not count. The answer is saved in the
personal file together with a hash of the repository's apex settings (`projectConfig.accepted` / `rejected`);
if the settings change, apex asks again. It never waits for the answer: startup and turns go on without the
layer, and a run with nobody to answer (headless) counts as not accepted. Limits: an accepted answer applies at the
next apex load (save `opencode.json`, or run `opencode reload`; closing the window does nothing); with `ask`, options that
OpenCode hands to apex (`ctx.options`) and match none of your own config files do not count, because they may be the
repository's entry after a substitution: set them in your global or personal config.

### Moving the old files

`opencode-apex.jsonc` (global and project) is obsolete but still read, with one log line saying so.
Nothing moves until you run `/apex-config-migrate <where>` (or the RPC `settings.migrate`):
`global` and `project` move the keys into the apex entry of that `opencode.json` (as before);
`project-file` copies the repository file to `.opencode/apex.jsonc`, comments included;
`personal` moves its non-sensitive keys into your personal file (a repository's sensitive keys are never moved
into a trusted place). The old file is renamed to `.migrated`, never deleted or overwritten; the target keeps a `.apex.bak`.

### Learned skills for one project

When the librarian marks a learned skill `scope: "project"`, it is written to
`<global dir>/project/<id>/skills/<name>/SKILL.md` instead of apex's global store. apex loads that folder
itself when `project_overlay` is off; with it on OpenCode loads it (never twice). Existing skills are not moved.
Limit: project skills are not covered by archive, usage counts, pin or promote. A session with no project
(`experimental.no_project`) has no personal file, no repository layer and no project skills: only the global layers apply.

### Sensitive keys: global sources only

Some keys weaken protection or widen what agents may do. They count **only** from the
trusted sources, lowest to highest:

0. the personal project file `<global dir>/project/<id>/apex.jsonc` (it wins over the rest of this list);
1. the global file `<global dir>/opencode-apex.jsonc`;
2. the apex entry of `<global dir>/opencode.json(c)`. Both `plugins: [{ "package", "options" }]`
   and the legacy `plugin: [name, { … }]` forms count;
3. `$OPENCODE_CONFIG`, when set: an extra file read on top of the global directory. It is
   trusted, so a value there comes from your environment. Setting it through direnv makes it
   trusted too: it needs `direnv allow` in that directory, which is your decision;
4. `OPENCODE_CONFIG_CONTENT`, when set.

Sensitive values in these files are read raw. `{env:VAR}` and `{file:path}` are **not
expanded** in trusted files (unsupported for sensitive keys): the placeholder stays literal,
so the value differs from what OpenCode would see or fails validation. Use literal values.

A sensitive value that arrives from the inline options or from the project file, and differs
from the trusted value (or has none), is **ignored**. apex logs one warning per key and
source, for example `"guard.mode" from project file … is ignored`. A sensitive value that
equals the trusted one is accepted silently. A non-object value where an object is required
(`"modules": null` in the project file) is dropped with a warning.

If a level makes the configuration invalid, apex drops it and loads the rest, warning each time:
first the project file, then the plugin options, then the global file. With nothing valid left,
the schema defaults apply. apex never reads defaults from the project directory.

Sensitive paths (`SENSITIVE_CONFIG_PATHS` in `core/config.ts`; a path covers its whole subtree):

| Path | Why |
| --- | --- |
| `autonomy` | how much apex does on its own ([AUTONOMY.md](AUTONOMY.md)) |
| `language` | the language you read ([LANGUAGE.md](LANGUAGE.md)): yours to choose |
| `modules.redact`, `redact` | turns redaction off or changes what is hidden from the model |
| `modules.cred`, `cred` | turns off the credential store or changes its secrets and minimum length |
| `cred.mobile.allowTyped` | retired: accepted and ignored, with one warning at load (typing a secret on the phone is gone; see [CRED.md](CRED.md#opencode-mobile-app)). The `cred` block stays global-only |
| `modules.guard`, `guard` | turns the guard off or changes its allow, deny and ask rules |
| `modules.advisor`, `advisor` | turns the permission advisor off or changes its decisions and auto-apply |
| `modules.tempAccess` | turns off the temp-directory rule |
| `modules.endpoints`, `modules.automations` | exposes tunnels, webhooks and event automations |
| `modules.events`, `events.server` | exposes the event and callback endpoint and its public URL |
| `events.tools` | lets external callers run OpenCode tools (RPC `tools.run`) |
| `modules.extras`, `extras` | injects MCP servers and their environment into OpenCode |
| `modules.browser`, `browser.cdpUrl`, `browser.headers`, `browser.caFile`, `browser.insecureSkipVerify` | connects to a browser, with its headers and TLS trust |
| `grants` | dynamic permissions: pre-approved rules, profile and grant sources |
| `risk` (whole block) | which risky calls ask, and whether the advisor or you answer ([risk classes](SWARM.md#risk-classes)) |
| `swarm.autoAllow`, `swarm.safeDefaults`, `swarm.fallbackProviders` | auto-allows agent actions and pre-approves replacement providers |
| `swarm.stateFile` | chooses the file apex writes its swarm and advisor state to |
| `swarm.fanout` (whole block) | lets Code Mode scripts start swarm subagents, generations and workers (`apex_agent`, `apex_llm`, `apex_worker`): it spends money and widens what runs |
| `tour.demos` | gates the signed webhook demo that sends a request |
| `maintenance.stuck` (whole block) | the stuck-agent watcher: its mode, standalone switch, unattended gate, caps and thresholds, for roots and for swarm children (the keys in the workbench table below) |
| `notifications.quietAgents` | which agents' sessions send no push |
| `workbench.autonomy`, `workbench.unattendedDailyCap`, `workbench.watchDays` | how far changes apply without the person, and how long they are watched |
| `voice.tts.model` | which model receives the text (a repository must not choose who gets it) |
| `voice.call.web.enabled`, `.url`, `.port` | a page that takes the microphone, a port open to the network, and the address you are sent to |
| `voice.call.instructions`, `voice.call.silenceSeconds`, `voice.call.workMinutes` | what the voice is told, and when a forgotten call hangs up (a repository must not keep a paid call open) |
| `usage.dbPath` | which database the usage store opens |

`projectConfig` (the trust gate) is sensitive too. Set these in the global `opencode.json` or in the personal file.

#### Keys that are not sensitive but a hostile repository could abuse

Not marked sensitive (so that repository setups keep working), but flagged in the trust form: `agents.<id>.promptAppend`, `swarm.house`, `swarm.tiers`, `swarm.agents`, `modules.swarm`, `modules.idleCompact` and `idleCompact.*` (spends model calls), `modules.agentRequest`, `modules.ui`, `workbench.enabled`, `voice.enabled`. With `projectConfig.trust: "ask"` none of them applies before you accept.

### How sources are merged

- Objects are merged key by key, recursively.
- **Arrays are replaced, not concatenated.** A `bundles` or `patterns` list in a
  higher-priority source replaces the whole list from a lower one.
- A key that is absent (or `undefined`) never erases a value from a lower source.

## Turning modules on and off

Each module has exactly one switch, under `modules`. There is no `<module>.enabled` key. Write only what you want to change:

```jsonc
{ "modules": { "swarm": false, "memorySync": true } }
```

On when you write nothing: `redact`, `cred`, `extras`, `agentRequest`, `swarm`, `plan`, `ui`, `idleCompact`, `events`, `advisor`, `guard`,
`tempAccess`, `endpoints`. Off: `automations` (since 2.5: turn it on for automations on apex events), `memorySync`, `browser`. The first table of
[All settings](#all-settings) lists them. What each does, and what it needs, is in the README's table of modules.

- `extras` adds nothing unless a preset is on or `extras.mcp` has entries ([EXTRAS.md](EXTRAS.md)).
- `agentRequest` sends `agents.<x>.request` headers and body, which OpenCode drops ([AGENT-REQUEST.md](AGENT-REQUEST.md)); it does nothing with no `request`.
- `guard` runs in `enforce` mode: with no rules of yours only the built-in advisor and librarian rules act. `guard.mode: "report"` only records each decision.
- `endpoints` starts its daemon only when an `apex_webhook` or `apex_tunnel` tool is used ([ENDPOINTS.md](ENDPOINTS.md)).
- `automations` is off by default since 2.5. Needs `events` and `endpoints`: on, it adds the MCP server `apex` whose `apex.event` triggers OpenCode automations, and the plan and workbench views in the chat ([AUTOMATIONS.md](AUTOMATIONS.md)). Webhooks and callbacks work without it.
- `memorySync` needs `memorySync.repo` ([MEMORY-SYNC.md](MEMORY-SYNC.md)); it is global-only.
- `browser` is deprecated: use OpenCode's own `browse` ([BROWSER.md](BROWSER.md)).

Remembered permissions (`grants`) are a block of their own, not a module: see [GRANTS.md](GRANTS.md). The swarm's options, including quota and fallback providers, safe defaults, the compaction agent and fan-out, are in [SWARM.md](SWARM.md).

There is no `<module>.enabled` key. A legacy `events.enabled` is ignored and logs a
warning. So does `events.listener`: the HTTP listener was removed in 0.2.0, see
[EVENTS.md](EVENTS.md).

## Wake notes

- `notes.ephemeral` (default `true`): a wake note apex sends (`idle` or wake-suffix `now` mode) and its turn leave the model context once the turn is over. Memory notes are already saved by then. The person does not see them either: they have no description, so Desktop and the TUI paint nothing. `false` keeps them in context.

## Environment variables

- `APEX_MCP_IDLE_PING_MS` (default `5000`): how often the `apex` MCP bridge polls while the daemon is absent. Reads only, no model tokens. While the daemon runs, the ping is 60 s.

Two different substitution mechanisms exist, depending on which file the value is in:

| Where the value is written | Syntax | Done by | Missing variable |
| --- | --- | --- | --- |
| `opencode.json` (inline options) | `{env:VAR}`, `{file:path}` | OpenCode | replaced by an empty string |
| global `opencode-apex.jsonc`, and plugin options that equal a trusted apex entry | `${VAR}`, `${VAR:-default}`, `$VAR` | apex | `${VAR}`: the level is dropped with a warning · `${VAR:-x}`: `x` · `$VAR`: left as written |
| project `opencode-apex.jsonc`, and other plugin options | none: kept as written | apex | nothing is expanded, so a project cannot copy an environment value into the config |

- apex does **not** understand `{env:VAR}`. That is OpenCode syntax and only works inside
  `opencode.json`.
- apex expands `$NAME` in the strings of trusted sources (the global file, and plugin options that equal a trusted
  apex entry), including regexes in `redact.patterns`. A `$` followed by letters is replaced if an environment
  variable with that name exists. The project file is never expanded.
- A `${VAR}` without a default whose variable is not set fails the level it sits in. apex logs a warning naming
  the variable, drops that level (project file, then plugin options, then the global file) and keeps the rest. Only
  when nothing else validates does it fall back to the trusted sensitive values, then to the schema defaults. Use
  `${VAR:-}` when an empty fallback is acceptable.

The redaction key has its own `env:VAR` / `file:/path` forms. They are resolved by the
redact module, not by this mechanism. See [REDACT.md](REDACT.md#the-encryption-key).

## Comments and syntax

The apex files are JSON with comments (JSONC). Three comment styles are accepted:
`// line`, `/* block */` and `# line` (a `#` inside a string is kept). Trailing commas are
allowed.

```jsonc
{
  # hash comment
  "redact": {
    "prefix": "[SECRET:",   // line comment
    /* block comment */
    "suffix": "]"
  }
}
```

Two JSON rules that bite:

- **Strings cannot span lines.** Write line breaks as `\n`:
  `"promptTemplate": "first line\nsecond line"`.
- **Backslashes must be doubled in regexes**: the regex `\b` is written `"\\b"`
  (`"\b"` is a backspace character in JSON).

> **The parser is fault-tolerant.** A syntax error does not stop apex. It logs
> `[apex] config syntax errors in <file> (<error> @ line N)` and uses whatever part of the
> file it could parse. A string with a raw line break, for example, is cut at the first
> line, so the affected keys may be missing. A file that does not parse to an object at
> all is ignored, with a warning. If a setting seems to have no effect, look for that log
> line.

## Prompt template files

Used by `advisor.promptTemplateFile`. A
template is the text sent to the advisor, with placeholders such as `{{requestID}}`.

- **Only relative paths** are accepted:
  - `prompts/event.md` is relative to the **project** directory;
  - `~/templates/event.md` is relative to your **home** directory.
- **Absolute paths are rejected**, and so is any path that escapes its base directory
  with `../`. apex logs a warning and falls back to the inline `promptTemplate`.
- **If the file does not exist, apex creates it** (and any missing directories) with the
  module's default template, so you get a starting point to edit. For the advisor, the
  file is created with your inline `promptTemplate` if you set one.
- Priority: file › inline `promptTemplate` › the module's built-in default.

## Startup behaviour

apex always starts, whatever the configuration:

| Situation | What happens |
| --- | --- |
| No config at all | All defaults |
| A config file is missing | Treated as empty |
| A file cannot be read, or does not parse to an object | That file is ignored, with a warning |
| A value has the wrong type or an unknown enum value | Warning; retry without inline options, then all defaults |
| An unknown key | Silently dropped |

The server log shows which sources were found, for example
`[apex] config: inline=true global=false local=false · global=<path> · local=<path>`.

## Migrating from the old file name

The old location `<project>/apex.jsonc` is **no longer read**. Move it:

```bash
mv apex.jsonc .opencode/opencode-apex.jsonc
```

## Plan

With `modules.plan` on (the default), a multi-step task gets a task list that apex keeps by code, so the
model spends no turns maintaining it. Design: [docs/design/PLAN.md](design/PLAN.md).

```jsonc
"modules": { "plan": true },
"plan": { "closeCheck": true, "recite": "after-compaction", "reminderEvery": 6, "checks": true }
```

- The agent registers the list once with `apex_plan_set` (goal + steps with their specialist). With the swarm on, the
  orchestrator's prompt tells it to.
- Delegations start with `[step N]`; apex reads it on the `subagent` call and moves the step `pending → in-progress →
  delivered` (or `failed`, or `blocked` with the `NEEDS` kind) from the child session's events. A child's step closes when its report arrives in the parent as its own message (`session.inbox.enqueued`, `metadata.source: "subagent"`), not when its run ends: OpenCode holds the report while the child's background jobs run. A child that never reports closes its step after ten minutes. `apex_plan_update` is only
  for changing the plan itself. `apex_plan_get` and `/apex-plan` show it. `/apex-plan`'s output is queued without
  waking the agent, so it appears at the next turn.
- `recite`: `"always"` or `"after-compaction"` (the default) adds the plan to the end of each model request
  of the root session, as a block of at most 10 lines (goal, open steps). It is redacted first (also with `modules.redact` off) and never stored
  in the conversation. `"after-compaction"` adds it only after a compaction, until the plan closes. `"off"` turns it off.
  Measurement counters are in `apex-stats.json` (module `plan`). OpenCode's checkpoint lists the session's open subagents and background jobs itself (OpenCode 2.7.0), so apex adds no note of its own for them. With `recite: "off"` the block is not added at all.
- `reminderEvery` (integer ≥ 0): a root session with an open plan and no subagent delegation is reminded
  to update the plan every N root turns; the note rides the next turn, never wakes the model. `0` = never.
- `closeCheck`: when the root goes idle with steps unfinished, one note says which; the list closes itself once every step is done.
- `checks` (**global config only**: it runs commands). A step may carry `files` and `check`, a shell command that proves it done. At the end of the turn apex runs the checks of the steps whose files were edited or that were marked done, without the model: pass → verified; fail → the step reopens with the last lines of the output (redacted) in the recitation, and the agent is woken once. A check goes through the same permission path as a shell command the agent runs itself, under the rules of the agent that wrote it; a check that those rules deny or would ask about is not run (the step says why). It comes only from the plan the agent wrote, never from a project file. One at a time per session, never while the session runs again, killed with its children at the timeout, and a failing check is not rerun until a file of the step changes. `checkTimeoutSec` (5–600, **global config only**) is how long a check may run.
- `progress`: an edit (`write`, `edit`, `patch`) on a pending step's `files` moves it to in progress.
- `todoAlias`: registers a `todowrite` tool (OpenCode's input shape) that keeps the plan, so models that know `todowrite` use it and OpenCode's own sidebar shows the list. Not registered when OpenCode's own is on (`experimental.todo`): one log line says so. Mapping in [PLAN.md](design/PLAN.md#todowrite-alias-2412).
- `bar`: apex's Plan bar in the TUI sidebar (goal, steps with state, `verified`, `NEEDS`, ready steps, elapsed time). Needs `modules.ui`; it draws nothing while the session has no plan, and refreshes on the `plan.updated` event.
- `projectDir`: Plan mode's plan files also go in the project. The `plan` agent gets an `edit` allow on `.opencode/plan/*` of the project (after OpenCode's own rules), its Plan-mode text names both the project folder and HOME's as the default, and the plan board follows the `.md` Plan writes in either folder (`core/plan-path.ts`). `false` keeps OpenCode's behaviour.
- `minSteps` is retired: it does nothing (see [Retired and old keys](#retired-and-old-keys)).
- State: `<XDG_STATE_HOME>/opencode/apex/sessions/<root session id>.json`, keyed by the ROOT session so it survives
  compaction, restarts and `session.move`. Writes are locked across processes.

## UI

With `modules.ui` on (the default):

- `/apex-plan-approve` opens an OpenCode form (a multiselect) with the pending steps of the root's plan, all ticked.
  Unticked steps become `skipped`; the others are not touched. The result is left in the session as a note that does
  not wake the agent. A pending form does not block the agent; cancelling it leaves the plan as it was.
- Answers are applied once. The form state lives in the root's registry record, so a reply that reaches several
  processes, or one that arrives while apex was down, is applied only once (apex reconciles pending forms at startup).
- `ui.forms`: `false` makes `/apex-plan-approve` answer in text only (`/apex-plan` still works).
- `ui.clashForm`: a single-choice form (continue / wait / show their card) when two sessions write
  the same resource at once. The answer goes back to the asking session as a next-turn note.
- `ui.breakerForm`: a form when the advisor's circuit breaker opens (wait / next model / advisor off
  for this session). Both forms need `modules.ui` and `ui.forms`; neither blocks the agent, and an unanswered form
  changes nothing.
- `ui.panel.backend` (`"daemon"`, `"artifact"` or `"off"`): where the plan link of `/apex-plan` points. `daemon`: an interactive page served by apex (needs events and tunnels). `artifact`: a read-only page made by OpenCode (needs its artifacts option). `off`: no link.
- RPC namespace `apex-ui` (`POST <server>/api/rpc/apex-ui/<method>?location[directory]=<dir>`, read only):
  `shell.list` / `shell.read` (live output of shell commands, [LIVE-OUTPUT.md](LIVE-OUTPUT.md));
  `plan.get` `{ sessionID }` → `{ rootID, plan }`; `plan.view` `{ sessionID }` → `{ rootID, plan }` (the plan ready to show: steps with `depth`, `waitingOn`, `progress`, `markdown`); `forms.pending` `{ sessionID }` → `{ rootID, forms }`.
- Event `plan.updated` `{ rootID, version }` after each commit of a plan (live only; ask `plan.view` for the state). The TUI plan view and the Desktop plan bar use it.
  It is a separate namespace from `apex`, so the methods are not under `/api/rpc/apex/`.

```jsonc
"modules": { "ui": true },
"ui": { "forms": true, "panel": { "backend": "daemon" } }
```

## Tour

`/apex-tour` walks you through apex in your own environment: your figures (`apex_stats`), live demos of redaction, the
advisor and the swarm, an optional callback demo, and what is new after an update. `/apex-tour <step>` teaches one step
(`stats`, `redact`, `advisor`, `swarm`, `automations`, `credentials`, `news`, `config`, and `machines`, which is taught only
by name). The command sends the script itself
(`core/tour-script.ts`). The demos use only a fake secret in OpenCode's temporary directory and a no-op tool
whose permission goes to the advisor.

```jsonc
"tour": { "notice": true, "demos": { "webhook": "ask" } }
```

- `notice`: after installing or updating, apex writes one line to the plugin log (`[apex.tour]`) in
  the first idle root session. It logs once per machine and version; no message reaches the session. `false` turns
  it off. The `/apex-tour` command still works and gives the same news on request.
- `demos.webhook` (**global config only**): `"off"` blocks the webhook demo (`apex_tour_webhook`). With `"ask"` (the default) the tour asks
  for consent before publishing the demo callback URL, which it deletes at the end.
- `demos.cred` and `model` do nothing: the credentials step is only explained, and the tour runs in the current session with that session's model.
- The figures are kept in `<XDG_STATE_HOME>/opencode/apex-stats.json`: counts and names only, never content. Nothing is
  sent anywhere.

## Advisor model, failover and activity

The whole `advisor` block is **global config only**: a project file cannot set any of it. The advisor's main keys (`advisor.model`, `advisor.failover`, `advisor.feed.*`)
are described in [ADVISOR.md](ADVISOR.md#model-choice-and-failover). In short:

- `advisor.model` accepts `"providerID/modelID"`, `"tier:fast"` or a list of candidates. The
  quota blocks it causes are written to the shared state file (`apex-swarm.json` in the state
  directory, the same one the swarm uses), and the advisor uses `swarm.quotaCooldownMinutes` and `swarm.stateFile` too, so one quota block
  applies to both.
- `advisor.failover.breakerAfterFailures` and `breakerMinutes` set the circuit breaker.
- `advisor.silentSentinel` makes the silent notes in sessions of the ACP bridge ask for a
  single U+200B character as the only output, instead of «no text». Claude Code then does not ask
  for a visible reply after a turn that ended with a tool and no text, so the model writes no
  filler line; apex drops text blocks that hold only invisible characters. `false` keeps the notes
  as they were. Only the ACP bridge (`acpbridge` package) is affected.
- `advisor.feed.maxPermissionChars` caps the recent activity attached to each permission;
  `advisor.feed.maxChars` caps the one attached to background reviews; and
  `advisor.feed.maxActivityChars` is a hard cap on the new activity of every request to the
  advisor. The lowest of the caps applies. Only what is new since the last request to the same
  advisor session goes out, most recent first; older items are marked `… +N earlier`. The learning
  pass is not an advisor request: it reads up to `advisor.feed.maxChars` of the new transcript.
- `advisor.related` (enabled, conflictWindowMinutes, activeWindowMinutes, similarity, maxResults,
  groups, extractors), `advisor.hints` (enabled, minIntervalMinutes, maxPerSession) and
  `advisor.ask.timeoutMs`: see [ADVISOR.md](ADVISOR.md#related-sessions-and-clashes). `advisor.hints`
  governs a narrow review (a clash with another session, or a plan slip); `hints.manyCallsThreshold` is accepted,
  ignored and logged once as deprecated (it will be removed in 3.0). Hints arrive as `[apex · recall]`; when recall cannot
  deliver they go out as silent notes. See [ADVISOR.md](ADVISOR.md#hints-and-recall).
- `advisor.learn` (enabled, afterIdleMinutes, minUserTurns, minToolCalls) and
  `advisor.librarian.model`: see [ADVISOR.md](ADVISOR.md#learning).
- `advisor.librarian.rotateAfterPasses` (0 = never): after this many learning passes the librarian
  gets a fresh session, so its context does not grow without bound. The count is stored with the
  session ID. Rotation never happens during a consolidation pass.
- `advisor.learn.autoApply`: what learning writes to the
  wiki without approval, when `advisor.learn.wiki.apply` is on and the scanner raises no warning. `"off"`:
  nothing, everything goes to `/learn-pending`. `"quoted"` (the default): lessons and corrections with target `log` that
  quote you, typed in an OpenCode Desktop or Web window where apex's part is enabled (what you type in the terminal client or on the phone waits for you).
  `"wiki"` (unattended, only by writing this key: `autonomy: "unattended"` gives `"quoted"`): to the log
  only, also your own preferences, each write passed by a judge on the fast tier that holds whatever it doubts, at most 10 a day.
  Entity pages, your profile and skills wait there too. At every level, what only an agent vouches for waits for you, and so does
  what a keyword check finds to be about permissions, credentials, publishing, deletion or autonomy (it can miss a phrasing). Skills are never written automatically. The old booleans still work: `true` is `"quoted"`, `false` is
  `"off"`; the settings page shows a legacy boolean as the level it loads as. Every write records its source and
  `/learn-rollback` undoes it (when later writes sit on an entity page, only that proposal's bullet is removed);
  details in [ADVISOR.md](ADVISOR.md#learning).
- `advisor.learn.recall` (**on by default, adds tokens**): wiki entries sent to the agent as
  one synthetic message per turn, with no model call. Keys: `enabled`, `maxItems` (0 to 10; entries and hints
  together), `maxChars` (200 to 4000, per turn), `maxSessionChars` (per root session until it is compacted),
  `sessions` (`"root"`; `"all"` also covers subagent sessions). Roughly 300 tokens per turn at the defaults,
  and nothing when no entry matches. `enabled: false` removes the hook and the one-line pointer in the build and plan
  prompts; the pointer is also left out when recall cannot deliver (`maxItems: 0`). Recall does not depend on `modules.redact`: with the module off its text still goes through the redactor first. An entry
  whose only scanner warning is an external URL is sent with the URL replaced by its host (`‹host›`) unless it names a
  secret or the masked text still reads as an order (override or weakening wording). The prompt hook is bounded at
  1500 ms: a recall that times out is skipped for
  that prompt. Details: [ADVISOR.md](ADVISOR.md#hints-and-recall).
- `advisor.learn.nudge`: the memory nudge. It fires after
  `maxTurns` turns or `maxToolCalls` tool calls without a memory write, at most once per
  `cooldownMinutes`. The note is model-only: the person gets no copy, so `hidden` has no effect.
- `advisor.librarian.nightly` (unset by default): a 5-field cron (local time) for the nightly pass. It counts
  learned-skill use, marks unused skills `stale` (14 days) or `archived` (30 days; archived skills leave the
  load but stay on disk), skips pinned skills and deletes nothing. Unset: no timer, no model use.
  Pin with `/learn-pin <id>`, unpin with `/learn-unpin <id>`.
- `advisor.learn.promote.dir` (default `<configDir>/skills`): where `/learn-promote <id> [--force]` copies a
  learned skill. It never overwrites without `--force`; the previous copy goes to `backups/promote-<id>/`.
- `advisor.learn.deliver`: `"session"` (default) delivers memory notes to the root session: the dump
  before idle-compact wakes it; the nudge and the dump after compacting wait for its next turn. `"fork"` sends them to a disposable copy of the root that is
  deleted when it finishes, so the root gets no extra turn. Design: [LEARN.md](design/LEARN.md) («Delivery of memory notes»).

## Idle compact

With `modules.idleCompact` on (the default), a top-level session that stays idle is compacted before the provider's prompt cache runs out, so the first message after a long break does not resend the whole history at full price. Only root sessions count: it skips subagents, archived and deleted sessions and sessions already compacted since their last turn. Each decision is one `[apex.idle-compact]` log line.

```jsonc
"modules": { "idleCompact": true },
"idleCompact": { "mode": "hold", "minTokens": 100000, "applyOn": "resume", "maxSummariesPerDay": 6 }
```

`idleCompact.mode` is `"hold"` by default. A config that turns `modules.idleCompact` on and sets no `mode` keeps `"eager"`, the old behaviour.

- `"eager"`: after `afterMinutes` idle (default 50, fractions allowed) the session is compacted, always. `minContextTokens` (optional) skips smaller contexts; the size is input + cache read + cache write + output of the last completed assistant message, and if it cannot be read the session is compacted anyway. The timer resets on any new activity. It only compacts; it does not warm the cache.
- `"hold"`: apex does not compact after N idle minutes. Shortly before the provider's prompt cache expires it **prepares** the summary and **holds** it; the
  session does not change. If you come back while the cache is warm, the summary is thrown away and nothing happened. If you
  come back when the cache is cold, the summary is applied before your message is processed, so its first step does not resend
  the whole history (and you pay one summary that was already written, at cache-read prices).

The keys of hold mode:

| Key | Meaning |
| --- | --- |
| `minTokens` | Nothing is prepared for a context smaller than this (input + cache + output of the last completed response). |
| `cacheMinutes` | How long your provider keeps the prompt cache. Unset: the model's own `cache.ttl` from OpenCode's catalog, else 60. |
| `applyOn` | `"resume"`: apply when you come back with a cold cache. `"expiry"`: the fallback, apply when the cache expires whether or not you are back. |
| `maxSummariesPerDay` | Summaries prepared per UTC day and process; each costs a model call over the whole context. `0` turns preparing off. |

### Hold mode: how it works

**What is prepared, and when.** At 90 % of the cache life (54 min of 60) after the session went idle, for a root session
(not a subagent, helper or archived one) whose context has at least `minTokens` tokens, whose last response used the prompt cache, with the same model as its last response, and with
nothing pending: no running subagent, job or shell, no permission or form waiting. A copy of the session (a fork, same
model and agent, archived, marked `apexCompactFork`, never listed, allowed no tool, deleted when done) answers OpenCode's
own summary prompt (the template and rules of `compaction.ts`, copied; the update variant when the history already
starts with a compaction). One per idle period, `maxSummariesPerDay` a day, one instance per process. If learning is on, its dump
(`advisor.learn.beforeCompact`) runs first and never for longer than its `timeoutMinutes` nor into the last minute of the
cache; the compaction that follows skips its own dump.

**Cache life, and where it comes from.** OpenCode sends the model's `cache.ttl` (`"5m"`, `"1h"`, `"24h"`…) to the provider as
is; apex reads it from `ctx.model.list()`. `cacheMinutes` overrides it. With neither, apex assumes 60 min, which is what Anthropic's 1 h cache gives. The default errs on the long side on purpose: the
summary is applied only once the cache is *surely* cold, so a too-long guess only delays applying it, while a too-short one
would compact (and lose detail) with the cache still warm. A cache life under 30 minutes (Anthropic's default 5 minutes
included) prepares nothing: a dump and a summary do not fit before it expires.
To use hold mode with Anthropic directly, give the model a one-hour `cache.ttl` in OpenCode's provider settings (OpenCode then asks for the 1 h cache), or set `idleCompact.cacheMinutes`.

**OpenCode has no idle compaction.** OpenCode does not compact a session on idle (its `idle_compaction` flag was removed in OpenCode 2.6.7, see the repository CHANGELOG), so apex's idle compaction is the only one. Nothing reads a flag to yield to: apex prepares its summary whenever the checks above pass.

**How it is applied.** OpenCode runs a `prompt` hook *before* it admits your message. When the cache is cold and a summary is held, that hook asks for a compaction with `delivery: "steer"` (`ctx.session.compact`).
OpenCode takes a steered compaction before any prompt, so the compaction runs first and your message is the first input of the new
context. The `compaction` hook then hands OpenCode the held
text and the model call is skipped. The same hook serves any other compaction of a session that holds a summary: OpenCode's automatic
one, or `/compact`. If the held summary no longer applies, or anything fails, nothing is handed over and OpenCode summarizes as usual.

**The boundary.** A held summary covers the messages up to the last one that existed when it was prepared (its id, the number
of messages before it, and a hash of all their ids are kept). It is applied only if the history up to that message is still
exactly that. Anything after it stays verbatim, up to 40 messages or about 30k tokens; more than that and the summary is not used.

**What discards a held summary** (each logs its reason and what it cost): you come back while the cache is warm; a revert; an edit or
any change before the boundary; another compaction (OpenCode's own included); a model change; the session archived, deleted, moved
or turned into a subagent; a failed compaction; a reply of the copy that is empty, much shorter than 300 characters, without at
least three of the template's headings, longer than half the history, with a tool call, or an error; messages that arrived while it was
written; text that cannot be redacted. Any doubt (something unreadable) discards.

**Reloads and restarts.** The held summary lives only in memory (never on disk, so a secret in the summary is
never at rest anywhere the history is not). A plugin reload keeps it, but does not re-arm
a session that was already idle, so that idle period prepares nothing new. A server restart discards it; the cost is one summary.

**The fallback.** `applyOn: "expiry"` applies the held summary when the cache expires, whether or not you are back (one steered
compaction, no second model call). It exists in case your OpenCode orders the `prompt` hook differently; it never reads your message.

**Cost guard and counters.** At most one summary per idle period and `maxSummariesPerDay` a day, and a log line each time with the tokens it
cost (input, cache read, cache write, output) and whether it was used or discarded. The module's counters in the tour stats
(`idleCompact`): `prepared`, `used`, `discarded`, `fallback`, `summaryTokens`. The `cache read` figure in the "held" line tells you
whether the provider really shared the root's cache with the copy; if it is near 0, the copy paid full price.

**Not verified live:** that a provider reads the root's cache from the copy (fork ids differ), and the real `cache.ttl` of your
provider in the catalog. To check, set `idleCompact.cacheMinutes` to 31 in a throwaway project, let a session of 100k+ tokens idle for 28
minutes, read the `[apex.idle-compact]` lines in `opencode.log`, then send a message after 31 minutes and see the compaction marker
before it in the session.

## Shell commands: live output and early output

Full guide: [LIVE-OUTPUT.md](LIVE-OUTPUT.md).

- `shell.unbuffer`: adds `PYTHONUNBUFFERED=1` and `GIT_FLUSH=1` to the environment of every shell command, so
  programs that buffer when stdout is not a terminal show their output sooner. A variable already set is never changed.
- `shell.liveOutput.autoOpen`: the Desktop window and the TUI open the Live output view when a command starts
  in the session you are looking at. The view itself (panel in Desktop, `/apex-live-output` in the TUI) is always available with
  `modules.ui`; it does not need `workbench.enabled`.
- Both are on by default and ordinary keys: a project file may set them (neither weakens a protection). They are read when the plugin loads.
- RPC `apex-ui`: `shell.list` and `shell.read`, event `shell.live` (see [LIVE-OUTPUT.md](LIVE-OUTPUT.md#reference-the-rpc)).

```jsonc
"modules": { "ui": true },
"shell": { "unbuffer": true, "liveOutput": { "autoOpen": false } }
```

## Workbench

On by default (`workbench.enabled`); what is still experimental (voice, embeddings, unattended proposals) has its own option. Guide: [WORKBENCH.md](WORKBENCH.md);
design: [design/WORKBENCH.md](design/WORKBENCH.md). Every key with its default is in [All settings](#all-settings); this section keeps what the table cannot say.

Keys marked **global config only** are sensitive (`SENSITIVE_CONFIG_PATHS` in `core/config.ts`): they count only from the
trusted global sources, never from the inline options or the project's `.opencode/opencode-apex.jsonc`. A value there is
ignored with a warning.

| Key | Meaning |
| --- | --- |
| `workbench.enabled` | The one switch of the workbench. Off: every `usage.*`, `maint.*`, `voice.*` and `plan.gantt` call answers `disabled`, and the daemon's `/workbench/*` routes answer 404. |
| `workbench.autonomy` | **Global config only.** Not written: the general [`autonomy`](AUTONOMY.md) sets it, if you wrote that. `manual`: view only, nothing is applied. `supervised` (default): each change waits for the person. `unattended`: changes apply alone within each kind's ceiling (see [WORKBENCH.md](WORKBENCH.md#proposals)). |
| `workbench.unattendedDailyCap` | **Global config only.** Unattended applies allowed per day. `0` stops them. |
| `workbench.watchDays` | **Global config only.** Days an applied change stays under watch; a regression inside that window reverts it (automatically when unattended, proposed to the person when supervised). |
| `usage.dbPath` | **Global config only.** OpenCode database that the daemon opens read-only. `"auto"` uses OpenCode's data directory. The daemon reads this value itself (the global config; the `APEX_USAGE_DB` environment variable of the daemon wins): a path in a request is ignored. |
| `usage.rollupMinutes` | Minutes between incremental usage rollups in the daemon. |
| `notifications.quietAgents` | **Global config only.** Your own agents that stay quiet; apex's (`apex-advisor`, `apex-librarian`, `apex-runner`, `apex-call`) always are. Agents whose sessions send no push (attention notices still go out). Their sessions are not archived; only apex's own advisor and librarian sessions are archived after their pass. |

### Stuck watcher keys

The whole `maintenance.stuck` block is **global config only**: a project file cannot change the mode, the gates, the caps or the thresholds. How it works: [WORKBENCH.md](WORKBENCH.md#stuck-sessions) and [Swarm children](#swarm-children-the-stuck-watcher).

| Key | Meaning |
| --- | --- |
| `mode` | `off`: nothing. `shadow`: logs what it would do, no action. `supervised`: reports rung 6 and records rungs 1 to 3 as pending for the person. `unattended` (default): runs rungs 1 to 3 alone, only while the gate is open. |
| `mcpRetrySec` | Seconds of MCP retries before a warning. |
| `standalone` | `true` (default): the mode alone decides, with the workbench off; the `maint.*` methods answer too. Alerts go to the log and the bus, and to the GUI if one is connected. `false`: the watcher also needs `workbench.enabled`. |
| `gate` | Which gate `unattended` mode needs for rungs 1 to 3. `open` (default): acts from the first day, and closes itself when false positives pass `gateCloseAtFalsePositives` inside `gateWindowHours`. `earned`: needs `unattendedMinDetections` reviewed shadow detections with few false positives. A closed gate is supervised: rungs 1 to 3 wait for the person as `pending` rows, one alert and one log line say so, and it stays closed across restarts until `maint.gate` reopens it. |
| `gateWindowHours` / `gateCloseAtFalsePositives` | The open gate closes when this many of the watcher's own actions inside the window were false positives. One alone is noise (a person can stop a session for any reason); two inside a day is a pattern. |
| `childBusyWarnMin` / `childBusyActMin` | The busy rule for swarm children (a session with a parent): minutes with no event before a warning / before the child's own note. Half the root values: a child has no person watching it, and one stalled child stalls the whole plan. |
| `childJobSilentMin` | Minutes a busy child's background job may stay silent before a cancel is on the ladder (after the child's own note). A child that is idle keeps `jobSilentMin`: it is waiting on its own work. |
| `childIdleMin` | `idle-no-report`: minutes a child may sit idle after its run ended with no report in its parent's inbox. OpenCode delivers the report after the run, or once the child's background work ends, so 4 minutes is generous for a slow server and short for a person. |
| `postCompactionMin` | `post-compaction-stall`: minutes after a compaction with no step, text or tool event. A compaction is followed by work within seconds; 5 minutes leaves room for a slow provider's first token. |
| `orphanMin` | `orphaned-children`: minutes an orchestrator may sit idle with a child's report unread, or with a stalled child its own note did not move. |
| `childEscalateMin` | Minutes between a child's own note and the next step (replaces `cooldownMin` for children). Long enough for a wake, a step and a report. |
| `personQuietMin` | A session the person wrote in this recently is never touched. |
| `childMaxActionsPerHour` / `childMaxActionsPerHourAll` | Ladder actions about one child per hour (its own rows, and `job-silent` rows on its job) / about all children together. Besides `maxActionsPerHour`, which counts per session. The second stops a storm: after a server hiccup every child looks idle at once. |

A config that sets `maintenance.stuck.mode` by hand and leaves `gate` out keeps `gate: "earned"`. A config that sets the mode, or switches `workbench.enabled` off, and leaves `standalone` out keeps `standalone: false`.

### Voice keys

`voice.enabled` turns the voice strip on (it needs `workbench.enabled` too). Read-aloud is described in [Read-aloud with a model](#read-aloud-with-a-model). Apex does not dictate: use Hex.

| Key | Meaning |
| --- | --- |
| `voice.tts.model` | **Global config only.** Read-aloud model as `providerID/modelID`, e.g. `openai/gpt-4o-mini-tts` or `google/gemini-3.8-flash-lite-tts`, a model of type `speech`. OpenCode holds the provider key (connect the provider there with `/connect`); apex never sees it. Unset: no read-aloud button or menu item (not an error). RPC `voice.models` lists the speech and transcription models OpenCode offers. |
| `voice.tts.voice` | Voice of the speech model, when it has several (a name such as `Kore`). Unset: the model's default. |
| `voice.tts.voices` | Voice per language, e.g. `{ "es": "ef_dora", "en": "af_heart" }`. Order: a voice named by the call, then `voices[lang]`, then `voice.tts.voice`, then the model's default. |
| `voice.tts.speed` | Speaking speed of the speech model: 1 is normal, above 0. |
| `voice.tts.speeds` | Speaking speed per language, e.g. `{ "es": 1, "en": 0.85 }`, each above 0. A part is read at `speeds[its language]`, then `voice.tts.speed`, then the model's default. |
| `voice.tts.instructions` | How the speech model should speak (a tone, an accent), for models that take instructions. Others ignore it. |
| `voice.tts.format` | Audio asked from the model: `wav`, `mp3`, `opus` or `pcm`. Unset: `wav` part by part, and `pcm` when the read streams (see [Streaming read-aloud](#streaming-read-aloud)). `mp3` and `opus` cannot be streamed. (Google models always answer raw PCM, which apex wraps itself.) |
| `voice.tts.stream` | Read-aloud that sounds while the audio is still being made: `auto` (default; where the player is known to take a URL: Linux with `ffplay`), `on` (also macOS and Windows, with the part-by-part path as the fallback), `off`. See [Streaming read-aloud](#streaming-read-aloud). |
| `voice.tts.linked` | Read-aloud in whole sentences (off by default). See [Linked read-aloud](#linked-read-aloud). |

### Voice call keys

The call needs `voice.enabled` and `workbench.enabled` (guide: [WORKBENCH.md](WORKBENCH.md#voice-call)). The `voice.call` keys below marked global are read from the global config only.

| Key | Meaning |
| --- | --- |
| `voice.call.enabled` | **Global config only.** Voice call button in the Desktop composer (next to read-aloud). Off by default. |
| `voice.call.model` | **Global config only.** Empty: no call button. The voice model, `providerID/modelID`, declared in `opencode.json` with a `realtime` protocol (`openai-realtime` or `openai-live`): OpenAI, or any server that speaks one of those protocols, your own included. The daemon reads its `settings.baseURL` and `headers.Authorization` from that file; the key is never in apex's config and never reaches the window. |
| `voice.call.voice` | Voice name the server takes. |
| `voice.call.instructions` | **Global config only.** Extra instructions after apex's own. |
| `voice.call.prompt` | **Global config only.** The voice model's WHOLE prompt, replacing apex's own: text, or `file:/path` (`~` allowed; a file that cannot be read leaves apex's prompt in place). `instructions` still follows it. It must still tell the model to call `delegate`: see [Voice call prompt and tools](#voice-call-prompt-and-tools). A prompt that never says `delegate` is warned about once in the daemon's log. |
| `voice.call.tools.hangUp` | **Global config only.** Gives the voice model a `hang_up` function: it says goodbye and the call ends when it has been heard. Realtime only. |
| `voice.call.tools.mute` | **Global config only.** Gives the voice model a `mute` function (`{ muted }`, default true) for your microphone. You unmute from the window. Realtime only. |
| `voice.call.tools.custom` | **Global config only.** Your own functions for the voice model, up to 12: `{ name, description, parameters }`, `parameters` a JSON Schema object. A call to one is handed over like a delegation (to the butler, or to the session when there is none) as a request that names the tool and its arguments; apex never runs anything from the definition. The result returns to the call as usual. `delegate`, `hang_up` and `mute` cannot be used as names. Realtime only. |
| `voice.call.transcription.enabled` | **Global config only.** Ask the voice server for the transcript of what you say (`session.audio.input.transcription`). Without it OpenAI's Realtime API sends none, and a request would carry only the voice model's own wording. A server that refuses the field gets the session again without it. |
| `voice.call.transcription.model` | **Global config only.** The transcription model. `gpt-transcribe` (default) and `gpt-live-transcribe` take a list of languages; older ones (`whisper-1`, `gpt-4o-transcribe`) take the first as a single `language`. |
| `voice.call.transcription.languages` | **Global config only.** Expected spoken languages as ISO codes, e.g. `["es", "en"]`. Unset: the language of the window. `[]`: no hint. |
| `voice.call.turnDetection.type` | **Global config only.** `server_vad` or `semantic_vad`, passed to the server as `audio.input.turn_detection` (Realtime). Unset: the server's default. |
| `voice.call.turnDetection.silenceMs` | **Global config only.** Silence that ends your turn, 100 to 5000, sent as `silence_duration_ms` with `server_vad`. |
| `voice.call.mode` | **Global config only.** What the butler (*mayordomo*) looks after. `butler` (default; *Global* in the window): all your sessions. `session`: only the session on screen when you call. The window picks one for a call with the selector next to the call button, also during it. `direct` (advanced, not in the window): no butler, the voice talks straight to the open session and no other agent exists in the call. See [Session and Global](WORKBENCH.md#session-and-global). |
| `voice.call.agent` | **Global config only.** An OpenCode agent for the voice model. Its prompt (personality, tone, instructions) is the voice's prompt and its permissions decide which OpenCode tools the voice may have (`voice.call.tools.opencode`). Apex adds nothing to that prompt except, when `delegate` is on, one line describing that function. Unset: apex's own prompt (see below). Works in both modes. |
| `voice.call.butler.agent` | **Global config only.** An OpenCode agent for the butler: its model, prompt and tools. Unset: apex's own butler, the hidden agent `apex-call`. Apex always adds a short technical note ([the butler's note](WORKBENCH.md#the-butlers-technical-note)) and keeps the safeguards in code, which no prompt can switch off. |
| `voice.call.butler.model` | **Global config only.** Model of the butler: `tier:<level>`, `providerID/modelID`, or a list in order. Unset: the model of `voice.call.butler.agent`, else `tier:fast`. |
| `voice.call.butler.actions.session`, `.global` | **Global config only.** Empty by default. Changes to what the butler may do in each mode: `"name"` adds an action, `"-name"` takes it away, such as `["-automation_create"]`. In Session an added action still cannot name another session. The actions: `send`, `look`, `watch`, `stop`, `model`, `models`, `agent`, `permission`, `answer`, `confirm`, `recall`, `hang_up`, `scope`, `sessions`, `projects`, `new_session`, `automations`, `automation_create`, `automation_delete`, `handoff`. |
| `voice.call.tools.delegate` | **Global config only.** On by default. `false` takes the `delegate` function away (OpenAI Realtime): a voice that only talks and uses its own functions. |
| `voice.call.tools.opencode` | **Global config only.** OpenCode tools the voice may run itself, by name (empty: none). A tool is offered only when it is in this list AND `voice.call.agent` allows it outright. It runs through the `tools.run` path with that agent's permissions, never with more; whatever resolves to *ask* goes the normal way and is never approved by voice. The output is redacted and cut to 2 000 characters, a run has 20 seconds, at most three run at once, and the audio never waits for them. Realtime only. |
| `voice.call.permissionReading` | **Global config only.** `brief` (default), `full` or `notice`: how the voice reads a permission before asking for the yes. All three say the kind of danger, and `brief` and `full` name every dangerous step and how many more there are ([the spoken yes](WORKBENCH.md#the-spoken-yes)). |
| `voice.call.resumeAfterNoise` | On by default. A noise or a short filler cuts the voice off; if no useful words follow it goes on by itself from the cut sentence ([interruptions](WORKBENCH.md#when-the-person-interrupts)). |
| `voice.call.recentChat` | **Global config only.** On by default. Whoever receives a request (the butler, or the session in mode direct) also gets the recent talk of the call since the last request, as unchecked context in a block after the request, secrets hidden, at most 1 000 characters: [the recent talk](WORKBENCH.md#the-recent-talk-as-context). Off: only the request. |
| `voice.call.forcedOnScreen` | **Global config only.** Off by default. Permissions a guard rule forces to ask are answered by voice like any other (the call reads what will run first and needs a yes the code understands). On: those stay for the screen only, as before 2.4.42. |
| `voice.call.desktop.enabled` | On by default. The Desktop app makes the call on your computer (microphone, speakers and voice socket in a helper it starts), whichever server it talks to: [the call from the Desktop app](WORKBENCH.md#the-call-from-the-desktop-app). Off: the apex daemon of the server makes it, as before 2.4.42. |
| `voice.call.desktop.credential` | **Global config only.** `temporary` (default) or `any`. What of the voice server's key the app may get: `temporary` only a short-lived key the voice server mints, so a call from another machine fails when it cannot (and always works on the server's own machine); `any` the key itself. |
| `voice.call.web.enabled` | **Global config only.** Off by default. The call button opens a page that is the microphone and the speaker of the call, in your browser: [voice call in the browser](WORKBENCH.md#voice-call-in-the-browser). In OpenCode Web it is what the button does; in the Desktop app it is one more entry of the call menu. OpenCode brokers the call, so the model only has to be in its list of voice models (`openai-live` over WebRTC), and no key reaches the page. |
| `voice.call.web.url` | **Global config only.** The address of that page as the browser sees it, `https` (or `http` on localhost), with an optional path: `https://code.example.com/apex-call`. Needs `voice.call.web.port`. Unset: `http://127.0.0.1:<port>`, for a browser on the server's own computer. |
| `voice.call.web.port` | **Global config only.** 1024 to 65535. The port the reverse proxy sends that address to. With `voice.call.web.url` it listens on `0.0.0.0` from the moment apex loads until the daemon stops, and serves only the call page and [OpenCode Web with the call in a bar](WORKBENCH.md#opencode-web-with-the-call-in-a-bar). Unset: loopback, any free port. |
| `voice.call.confirm` | **Global config only.** Off by default. Ask "Call the butler of X?" before a call starts. |
| `voice.call.greeting` | On by default. A moment after the call connects the voice says who answers (*Aló, mayordomo de X, dime*), in the language of the interface; nothing if you speak first. |
| `voice.call.crossServer` | **Global config only.** Which butler reaches the sessions of the app's other servers, always naming the server; their own permissions apply and a spoken yes never answers them. Not written: only the butler of your own local server. `true` in your local apex: the butler of any server you call. `false`: none. In another server's config only `false` counts, for its own butler. |
| `voice.call.session` | **Global config only.** An object of free parameters of the voice server's session (`speed`, `reasoning`, `audio.input.noise_reduction`, `max_output_tokens`…), merged into `session.update` as they are. Apex's own always win: `type`, `model`, `instructions`, `tools`, `tool_choice` and every audio `format` cannot be set from here (apex says so once in the daemon's log). A server that refuses the session gets it again without these parameters, with a note in the log. Realtime only. |
| `voice.call.vocabulary.terms` | **Global config only.** Your own list of words (names, terms) the voice should hear right. See [the vocabulary](WORKBENCH.md#vocabulary-of-a-call). |
| `voice.call.vocabulary.auto` | **Global config only.** Off by default. On: terms of the open project and sessions (found by code, no model) and the pairs the butler or the session corrects are added. The measurement did not show a clear gain, which is why it is off: [the numbers](WORKBENCH.md#vocabulary-of-a-call). |
| `voice.call.vocabulary.sure` / `.maybe` | **Global config only.** Thresholds (0 to 1) of the by-sound match: from `sure` a heard word is handed over as a correction (*heard X, probably Y*), from `maybe` as a doubt (*heard X, maybe Y?*), below nothing. Defaults `0.87` and `0.6`, measured. The original words are always kept. |
| `voice.call.brain.enabled` | **Global config only. Old name** (before 2.4.42). `false` is `voice.call.mode: "direct"`; `true` or unset, `"butler"`. `voice.call.mode` wins when both are set. |
| `voice.call.brain.model` | **Global config only. Old name** (before 2.4.42) of `voice.call.butler.model`, read while that one is unset. |
| `voice.call.silenceSeconds` | **Global config only.** Silence after which the call asks whether you are there; the same time later it warns, and up to 15 seconds after that it hangs up. A call in the browser asks with a tone and a notice with a **Keep the call** button ([when nobody talks](WORKBENCH.md#voice-call-in-the-browser)). `0`: never. |
| `voice.call.workMinutes` | **Global config only.** Minutes with work under way and nobody talking after which the call hangs up; the work goes on in the session. A call in the browser warns twice before. `0`: never. |
| `voice.call.source` | **Global config only.** Microphone source (`pactl list short sources`), used as it is. Unset: the default one, with echo cancellation during the call. |

How the butler behaves: a yes to an order the advisor held is settled by apex itself, by code, from your own transcribed words, said after hearing that question (any natural yes, long or short, in Spanish, English and a few other languages, with nothing else in it; one order is asked about at a time; a doubt such as "creo que sí" or a condition such as "sí, pero…" is never a yes; a single word that only sounds like one, right after the question, counts for orders that merely read); the advisor is told what you asked in your own words; "hang up" is recognised from its sound even when the recogniser mangles it; a refusal ("I have no access") is retried as an order to a session; a model change is read back before the butler says it happened; answers are kept short; and with a butler the voice model's conversation is trimmed and its "one moment" filler only speaks when the butler is slow. The butler's session has no project when OpenCode's `experimental.no_project` is on (OpenCode 2.6.0 and later). It reads your memory (needs `advisor.learn`), asks the advisor about risky orders (needs `modules.advisor`; without it risky orders are held for your yes), and hands the call to the librarian when it ends (`advisor.learn.enabled`).

### Voice call prompt and tools

The voice model of a call is ears and mouth: it can do nothing but pass work on with the `delegate` function (and, if you switch them on, the extra functions below). Everything else — files, commands, facts about the project — happens in the session.

**Prompt.** `voice.call.prompt` replaces apex's prompt completely; `voice.call.instructions` is the lighter way to only add text. A custom prompt must still:

- tell the model that it sees and can do nothing by itself, and that it reaches the session with the `delegate` function (without that the call cannot do anything; apex warns once if the prompt never says `delegate`);
- say that a request goes to `delegate` at once and without preamble, and that it must not state facts it was not given;
- keep what is said short and free of markdown: it is heard, not read.

`delegate` is offered to the model whatever the prompt or the tools say, unless you switch it off with `voice.call.tools.delegate: false`. With `voice.call.agent` set, that agent's prompt is the whole prompt and apex only adds one line describing `delegate`. With the butler (every mode but `direct`), the prompt must send *everything* the person says to `delegate`, short answers like "yes" included, because the butler decides. The built-in prompts, as a starting point (the first one is used without the butler, the second with it; the language of the window picks the Spanish version):

```text
You are the voice of the person's OpenCode session, on a call. What you write is heard, nobody reads it: write the way people talk.

How you talk:
- In the language the person speaks, one or two short, natural sentences. Then stop and listen.
- Words only. No markdown, lists, symbols, code, paths, web addresses or emojis.
- Say numbers, units and acronyms the way they are spoken: "ninety degrees", "eight gigs", "ten percent".
- If there is a lot to tell, say what matters most and ask whether they want the rest.

What you do:
- You see nothing and can do nothing: not the project, the files, the computer, the time or the internet. The session can, and you reach it with the delegate function.
- If they ask to do, look at, check, search or explain something, call delegate at once, saying nothing first and asking for no details: the session knows them. When in doubt, delegate.
- Answer yourself only greetings, thanks and small talk, or when they ask you to repeat what was said.
- Never say that you will do something, that you cannot, or how something is, without having called delegate.
- Every new question about a fact is another delegate, even if it is like the one before. A number the session did not give you is a lie.
- "delegate" is the internal name of the function: you use it, you never say or write it.

"How are the tests going?", "delete that file", "what does this function do?", "what day is it?", "and the other one?", "and now?": you use the function with their words. "Hi, can you hear me?" you answer yourself: "Yes, I hear you. Go ahead." "Thanks": "You're welcome."
```

```text
You are the voice of a call. You listen to the person and pass it on to the one who decides, with the delegate function. You do not decide, you know nothing about the work and you can do nothing.

- Everything the person says goes to delegate, at once and saying nothing first: requests, questions, doubts, and also short answers such as "yes", "no", "the second one", "wait" or "hang up".
- You answer yourself only a bare greeting, in a few words, or when they ask you to repeat the last thing you said.
- Talk in the language the person speaks, in short, natural sentences. No markdown, lists, symbols or emojis.
- Never say that you will do something and never give a fact of your own.
- If you already said something before delegate, or the one who decides has answered, do not repeat or add anything: one thing said, once.
- "delegate" is the internal name of the function: you use it, you never say or write it.

"How are the tests going?", "tell me something", "yes, go ahead", "no, the other one", "hang up": you use the function with their words. Only a bare "hello" you answer yourself: "Hi, go ahead."
```

```jsonc
{ "voice": { "call": { "prompt": "file:~/.config/opencode/call-prompt.txt", "instructions": "Call me Sam." } } }
```

**Tools.** Realtime only: GPT-Live's client delegation has no function calling (the delegation event carries no tool name or arguments, and its custom tools belong to Responses delegation, which hands work to an OpenAI model instead of your session), so with a `openai-live` model `tools` is ignored. `hang_up` and `mute` act on the call itself. A custom tool is only a name, a description and a schema: when the model calls it, the request reaches the butler (or the session) as *the voice model called the tool "name" with arguments {…}*, together with what the person said, and what that means is decided there.

```jsonc
{
  "voice": {
    "call": {
      "tools": {
        "hangUp": true,
        "custom": [
          {
            "name": "set_reminder",
            "description": "Remember something for later, when the person asks for a reminder.",
            "parameters": { "type": "object", "properties": { "what": { "type": "string" }, "when": { "type": "string" } }, "required": ["what"] }
          }
        ]
      },
      "transcription": { "model": "gpt-transcribe", "languages": ["es", "en"] },
      "turnDetection": { "type": "server_vad", "silenceMs": 700 }
    }
  }
}
```

**Your words.** Each request carries whether it is *your own transcribed words* or only the voice model's reading of them. With only the reading (no transcript came through), the butler is told so and a permission is never allowed by voice: it must be answered on the screen. A transcript is made apart from the model's answer and can arrive after the function call, so a request waits for it up to 1.5 seconds, and only when it is not there yet. GPT-Live always sends transcripts; `transcription` and `turnDetection` are not sent to it (its session start has no such fields; it has `speech_eagerness`, which apex does not expose).

### Swarm children (the stuck watcher)

The watcher also looks at the sessions the swarm launches (a session with a parent), in the same modes as the other rules: `shadow` records, `supervised` asks, `unattended` acts. Three rules:

- `idle-no-report`: the child's run ended and the report never reached its parent's inbox. The note goes to the child: carry on, or hand in the report with a `NEEDS` block.
- `post-compaction-stall`: the child compacted and did not go on with its task, though it had not finished.
- `orphaned-children`: the orchestrator is idle while a child's report sits unread in its inbox, or a stalled child did not answer its own note. The orchestrator gets one note naming the child, its plan step, its state and since when.

The child's own note always comes first. Only when it does not help within `childEscalateMin` do the later steps follow (interrupt and resume for a busy child, cancel of a silent job, the report to the person), and the orchestrator hears of it only then. Rungs 4 and 5 (reconnect MCP, fork or compact) never act alone.

Never flagged: a child waiting for a permission, form or question; one with a running job, shell or busy descendant; one whose report OpenCode still holds while its background work runs; a retry with a backoff still ahead; a compaction in progress; a step still streaming (its text and tool events keep the clock fresh); a session the person wrote in within `personQuietMin`; a session the person stopped (an interruption that apex did not cause); a child that already handed in its report; archived or reverted sessions; apex's own helpers, Code Mode workers and automation runs. When in doubt it does not flag. How each is recognised is in [design/WORKBENCH.md](design/WORKBENCH.md#swarm-children).

**Gate `open`** (the default). With `gate: "earned"`, `unattended` has to earn its right to act from reviewed shadow detections. With `gate: "open"` it acts from the first day and watches itself: a false positive is an action you marked with `maint.review`, or one you answered within about 2 minutes by stopping the session, reverting it or writing in it (a prompt the orchestrator's own `subagent` call sent does not count). When `gateCloseAtFalsePositives` pile up inside `gateWindowHours` it closes, says so once, and falls back to `supervised` until `maint.gate` reopens it.

`maintenance.stuck.standalone: true` (the default) lets the watcher run with `workbench.enabled` off.

### Retired voice keys

apex has no speech engine of its own, and since 2.4.42 it does not dictate either (Hex does). Read-aloud calls OpenCode's own speech route, so the key and the server belong to OpenCode. These keys are **ignored**, with one warning at load that says what to do instead; they no longer fail validation:

| Retired | Write instead |
| --- | --- |
| `voice.stt.*` (`engine`, `credential`, `model`, `lang`, `prompt`) and `voice.maxSeconds` (dictation, 2.4.42) | nothing: dictate with Hex |
| `voice.tts.engine` (`system`, `openai`, `piper`, `model`, `none`), `voice.tts.fallback`, `voice.tts.openai.*`, `voice.tts.piper.*`, `voice.tts.rate`, `voice.tts.credential` | `voice.tts.model`, e.g. `"openai/gpt-4o-mini-tts"`; no system voice, no fallback |
| `voice.tts.spanglish`, `voice.tts.respell` | nothing: pronunciation is the speech server's job, apex sends the plain cleaned text |

An old config with `"engine": "model"` and `voice.tts.model` keeps working as it is. With any other old `engine`, a leftover `voice.tts.model` is **not** used (it could start sending text to a provider you never chose): read-aloud stays off and the warning says so; remove `voice.tts.engine` to use the model.

### Read-aloud with a model

`voice.tts.model` names a model the way OpenCode lists it (`providerID/modelID`). apex asks OpenCode's server (`/api/experimental/generate/speech`, which needs OpenCode 2.6.0 or later), which resolves the provider's address and key. The **reply text** (redacted, code blocks removed) goes to that provider; it never gets your apex credentials. The person is asked once per session and model (**Allow this session**), the first time they read aloud; later uses in that session do not ask, until the plugin reloads.

Free test: connect Google with an AI Studio key in OpenCode (`/connect`), then set, in the global config:

```jsonc
"voice": { "enabled": true, "tts": { "model": "google/gemini-3.8-flash-lite-tts" } }
```

Google's free tier may use the content it receives to improve its products. Use a paid tier for text you do not want Google to keep.

Read-aloud cuts the text into parts, one request each; the window asks for the next part while the current one plays. A quota or rate limit ends the read with the retry time when the provider names one, and the model rests until then (no request is sent; in memory only). Nothing is read when the model is not connected, or a part fails or takes more than 60 s; the strip shows why.

### Self-hosted speech as an OpenCode provider

To keep the audio on your machine, run any OpenAI-compatible speech server (Kokoro-FastAPI, Speaches, whisper.cpp server, …) and declare it as an OpenCode provider in `opencode.json`. apex then uses it like any other model. Checked against OpenCode 2.6.7 with a fake OpenAI server on loopback:

```jsonc
"providers": {
  "selfhost": {
    "name": "Self-hosted voice",
    "settings": { "baseURL": "http://127.0.0.1:8880/v1", "apiKey": "not-needed" },
    "models": {
      "tts-local": {
        "type": "speech", "name": "Local TTS",
        "package": "@opencode/ai/providers/openai-compatible/speech",
        "body": { "stream_format": "audio" }
      }
    }
  }
}
```

and, in apex's config: `"voice": { "enabled": true, "tts": { "model": "selfhost/tts-local" } }`.

What each line is for:

- The top-level key is `providers` (plural). The older `provider` key drops `type` and `package`, and the models are not listed as speech models.
- `apiKey`: the speech package asks for a key even when the server needs none, so put any placeholder (the server ignores it, it goes as `Authorization: Bearer`). The transcription package works without one.
- `body.stream_format: "audio"` on the **speech model** (not on the provider: it would reach the transcription form too): OpenCode asks OpenAI-style servers for `stream_format: "sse"` by default, and servers that answer plain audio then fail with "provider response ended unexpectedly". Drop it only for a server that streams SSE.
- apex sends no `language` to speech models: OpenCode's OpenAI-compatible speech route refuses it (HTTP 400). Choose the voice per language with `voice.tts.voices`.
- Right after OpenCode starts, the first requests can fail with "model not found" for 10 to 20 seconds while the project loads; they work afterwards.

### Streaming read-aloud

OpenCode's speech route streams the audio as the provider makes it. With `voice.tts.stream` at `auto` (the default) the window does not wait for a whole part: apex serves the read as one live stream at a one-time URL on `127.0.0.1` (random port, an unguessable token that serves one read for at most 15 s, loopback only, no listing, no CORS headers, nothing logged; the server exists only while a URL waits or a player is connected) and the window's player takes it. The parts are joined into one stream, so there is no gap or cut between them; the next part is requested when about 8 s of sound are left ahead of the playhead (or earlier when a part is made no faster than it plays). Stop, and a new read, cancel the request to the provider. Pause stops the player; resume opens a new URL that goes on half a second before where it stopped.

- **Format.** Only 16-bit PCM can be joined and cut to the second: raw `pcm` (24 kHz mono, which is also what Google's models answer) and WAV. With `voice.tts.format` unset a streamed read asks for `pcm`; a local server that streams only `response_format: "pcm"` (and sends WAV whole) works as it is. A format you set keeps its meaning: `wav` is asked as `wav` (many servers then send it whole: it works, it only streams nothing), `mp3` and `opus` turn streaming off for that read.
- **Player.** On Linux OpenCode plays a URL with `ffplay` only. apex serves it as CAF there: ffplay waits for 5 s of sound before it starts on a WAV (measured: first sound at 2.7 s against 0.5 s with a fake provider at twice real time), and a CAF stream starts at once. Other platforms get WAV. The window's `Audio.PlayFileAsync` takes any http URL; how macOS and Windows play a URL is inside OpenCode's `rune` player and is not verified, hence `auto` is Linux only.
- **Fallback.** No notice, at most a short delay: no `ffplay` (the player returns at once), a window on another machine than the server (nobody asks for the URL in 3 s), a provider that answers an error, nothing, or something that is not PCM or WAV (the clip it sent is kept: it is not asked twice), parts of different rates, or any error before the first sound. A part that fails in the middle is continued part by part at the second the stream reached. A model that refuses `pcm` (HTTP 400, 404, 415 or 422) or answers MP3 is not streamed again until the plugin reloads. A quota or rate limit ends the read with its notice, as before.
- Dictation and voice calls are not touched.

### Linked read-aloud

With `voice.tts.linked` on, the model is sent whole sentences: a sentence is cut only when it is longer than 400 characters, or when it opens the read and is longer than 240 (then at a comma, semicolon or colon, if it has one early enough). The first two parts aim at 160 and 240 characters, so the sound starts soon and the next part arrives in time; one sentence longer than that still goes whole; later parts fill up to 400. A paragraph break stays in the part as a newline, and a part whose paragraph goes on in the next one ends with `,` instead of `.`, so the voice keeps its tone across the cut. The server must treat a newline as a paragraph break to get the full effect; without that it still reads whole sentences. With it off (the default) the parts are 250 to 400 characters.

### Recall embeddings

Both keys are **global config only** (sensitive): a mode change starts a local model download, so a project file cannot set it.

| Key | Default | Meaning |
| --- | --- | --- |
| `advisor.learn.recall.embeddings.mode` | `"off"` | `off`: lexical recall only, no daemon call. `shadow`: the semantic ranking is logged in the recall ledger and never delivered. `hybrid`: the semantic and lexical rankings are merged, only while the eval gate passes for this model. |
| `advisor.learn.recall.embeddings.model` | `"hs-embed-1"` | Local model: `hs-embed-1` (fp32, 384 dimensions, WASM; the default since 2.5) or `multilingual-e5-small` (q8, 384 dimensions). Any other name answers `unsupported`, and recall stays lexical. A 2.4 config that set a `mode` and no `model` keeps `multilingual-e5-small`, the model its index was built with. |

- The first use asks before it downloads anything, with the size in MB. A yes is remembered per model; a no, or nobody to ask (`opencode run`), leaves recall lexical until OpenCode restarts. A runtime and model that are already installed are not asked about.
- **First run**: after your yes, the first index update installs the runtime, downloads the model and embeds the wiki, in the daemon and in the background. Expect a few minutes; a slow connection may need an hour or more. npm gets at most 60 minutes; the model download has no total limit and goes on while bytes keep coming (it is given up after 60 seconds of silence, or under 256 KiB in 5 minutes). Recall stays lexical meanwhile, and the daemon does not exit for idleness until it is done.
- The runtime (transformers.js 3.8.1, WASM) is installed into `<state>/apex/runtime/` with `npm ci --ignore-scripts` from the shipped lockfile, with integrity hashes. About 138 MiB on disk. It needs `npm` on the daemon's PATH, which is the PATH of the OpenCode that started the daemon.
- The model downloads once: `hs-embed-1` about 178 MiB, or `multilingual-e5-small` q8 about 129 MiB, each file checked by size and sha256, with a timeout. Changing `model` rebuilds the index, and the first use asks before the download.
- **When it fails**, recall stays lexical and the log of OpenCode says why once: npm was not found, npm failed (with its exit code), npm timed out, the daemon did not start, or the model download got no answer, was refused (with the HTTP status) or did not match the pinned build. The first prompt after 5 minutes tries again. An install that was cut does not count as installed: the next try runs npm again.
- Eval gate (`memory.embeddings.eval`): see [WORKBENCH.md](WORKBENCH.md#recall-embeddings). A stored pass counts only for the same model, for 30 days, and while the index changes by 20 % or less.
- `memory.embeddings.remove` deletes `<state>/apex/runtime/` (the runtime and the downloaded models). It keeps the index and the gate file. Set `mode` back to `"off"` too: while the mode is on, the next index update with a new or changed wiki entry installs the runtime and downloads the model again, without asking if you said yes before. Until then recall stays lexical.
- The key `advisor.learn.recall.embeddings.dim` is in the schema (384) but the code does not read it: the dimension comes from the model.

## Retired and old keys

A **retired** key does nothing. It is still accepted, so an old config loads as before; apex logs one line that names the ones you still have. You can delete them.

| Retired | Why |
| --- | --- |
| `plan.minSteps` | the agent is asked for a plan on multi-step work without a number |
| `advisor.hints.manyCallsThreshold` | the review no longer fires on many calls (2.2) |
| `advisor.learn.nudge.hidden` | the reminder always goes to the model only |
| `advisor.learn.recall.embeddings.dim` | the size comes from the model |
| `tour.model`, `tour.demos.cred` | the tour runs in your session, and its credentials step is only explained |
| `cred.mobile.allowTyped`, `cred.llm` | the phone uses the secure page; apex manages the credentials |
| `extras.credentialUse.*`, except `environment` | apex keeps the credential file itself |
| `events.enabled`, `events.listener`, `events.subscriptions`, `events.routing` | [AUTOMATIONS.md](AUTOMATIONS.md) replaces them |
| `voice.stt.*`, `voice.maxSeconds`, the old `voice.tts.*` engines | see [Retired voice keys](#retired-voice-keys) |
| `modules.hexTuning`, `hexTuning.*` | apex no longer tunes the Hex dictation app (2.4.42); see below |

If you used Hex tuning: the words Hex learned stay in Hex, and you change them there. What apex kept (figures, texts of dictations, copies of the word list) is still in `~/.local/state/opencode/apex/hex-tuning` (`$XDG_STATE_HOME/opencode/apex/hex-tuning` when that is set). Nothing reads it and you can delete it. If a `restore.json` is there, apex stopped in the middle of a change: that file holds Hex's word list from before. Old Hex proposals no longer show in the Proposals tab.

An **old** key repeats another one and still works while the new one is not written. The settings page marks it.

| Old | Use |
| --- | --- |
| `voice.call.brain.enabled` | `voice.call.mode` (`false` is `"direct"`) |
| `voice.call.brain.model` | `voice.call.butler.model` |
| `extras.credentialUse.environment` (its `CREDUSE_KDBX_*` variables) | `cred.kdbx.path`, `cred.kdbx.password`, `cred.kdbx.keyFile` |

The `browser` module is deprecated as a whole and still works ([BROWSER.md](BROWSER.md)).

## All settings

<!-- all-settings:start (generated by scripts/docs-config.ts: do not edit by hand) -->

335 settings. **Global** in the last column means the key counts only from your global config or your personal project file, never from a repository (see [Sensitive keys](#sensitive-keys-global-sources-only)). "unset" means no value: apex decides at run time, as the help says. Module switches show whether the module is on when you write nothing. Four keys have a second default while `swarm.safeDefaults` is on (it is, unless you turn it off): the table shows both.

### Autonomy (one level for all) (`autonomy`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `autonomy` | unset | `manual`, `supervised`, `unattended` | Global | How much apex does alone. Manual: only shows. Supervised: waits for your yes. Unattended: acts, undoable. Not set, or a function with its own key: as that says. |

### language (`language`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `language` | unset | `en`, `es` | Global | Language of what apex writes for you: commands, notices and forms. Not set: the language of your OpenCode window or terminal. What a model reads is always English. |

### Redaction (`redact`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `redact.mode` | `"strict"` | `strict`, `warn` | Global | Strict replaces secrets with markers in everything sent to the model; warn leaves the text as it is and only writes a note in the log. |
| `redact.patterns` | `[]` | array | Global | Your own regular expressions for secrets, on top of the built-in ones. |
| `redact.bundles` | 38 items: "aws", "github", "gitlab", … | array | Global | Which built-in sets of secret patterns are on (aws, github, jwt…). This list replaces the default one; sets such as pii or network are only used if you add them. |
| `redact.minConfidence` | `"medium"` | `low`, `medium`, `high` | Global | Lowest confidence of a match that is hidden: low, medium or high. |
| `redact.allowlist` | `[]` | array | Global | Regular expressions: a detected secret that matches any of them is left visible. |
| `redact.prefix` | `"[SECRET:"` | string | Global | Text that opens the marker put in place of a hidden value. Changing it stops older markers from being restored. |
| `redact.suffix` | `"]"` | string | Global | Text that closes the marker put in place of a hidden value. Changing it stops older markers from being restored. |
| `redact.key` | empty | string | Global | Key that encrypts hidden values, as env:NAME or file:PATH. Empty: apex keeps its own key. Changing it makes old markers unreadable. Never shown. |
| `redact.restore.toolInput` | `true` | boolean | Global | Puts the real value back in a tool's input before the tool runs. |
| `redact.source.enabled` | `true` | boolean | Global | Hides secrets in tool results and your messages before they are stored, so saved history holds markers only. Works only in strict mode. |
| `redact.source.incremental` | `true` | boolean | Global | Only with 'Hide before saving': remembers how far each session was scanned so it is not scanned again on every send. |

### Credential store (`cred`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `cred.minLength` | `6` | 0… | Global | Shortest secret apex will store and hide. Shorter ones are refused when added, and not hidden when read from the file. |
| `cred.group` | `"credential-use"` | string | Global | Name of the group inside the KeePassXC file where new credentials are saved. Existing entries in other groups are still used. |
| `cred.approval.minutes` | `15` | 0… | Global | When you allow the agent to use a credential through a local proxy for a time, minutes that permission lasts. |
| `cred.approval.uses` | `0` | 0… | Global | When you allow the agent to use a credential through a local proxy for a number of requests, how many. 0: 20 requests. |
| `cred.kdbx.enabled` | `false` | boolean | Global | Stores credentials in a KeePassXC (KDBX) file. |
| `cred.kdbx.path` | `"~/.config/opencode/apex-creds.kdbx"` | string | Global | Where the KDBX file is. |
| `cred.kdbx.password` | `"env:APEX_CRED_KDBX_PASSWORD"` | string | Global | Master password of the KDBX file, as a reference such as env:NAME. Never shown. |
| `cred.kdbx.keyFile` | empty | string | Global | Key file of the KDBX database, if it uses one. |
| `cred.kdbx.createIfMissing` | `true` | boolean | Global | Creates the KDBX file when it does not exist. |
| `cred.kdbx.watch` | `true` | boolean | Global | Reloads the KDBX file when it changes on disk. |
| `cred.mobile.enabled` | `true` | boolean | Global | Lets the OpenCode mobile app answer credential requests through a one-time page. Off: a request no apex window answers is cancelled. |
| `cred.mobile.mode` | `"fallback"` | `fallback`, `always` | Global | Fallback: the phone form opens only if no apex window answers within about 3 seconds. Always: it opens at once beside the windows; the first answer wins. |
| `cred.mobile.showSeconds` | `60` | 5…600 | Global | Seconds the phone page shows secret values. |
| `cred.mobile.allowTyped` | unset | boolean | Global | Retired and ignored: the phone uses the secure page only. |
| `cred.env.inject` | `true` | boolean | Global | Entries with an apex:env field become variables in the agent's shell commands; only their names reach the prompt. Needs the KeePassXC file and strict redaction. |
| `cred.env.mirror` | `false` | boolean | Global | Retired: does nothing. OpenCode 2.7.0 removed its env_secret table, so there is nothing to mirror into. |
| `cred.env.machines` | `{}` | record | Global | Machines, by name, that may receive these credential variables in their commands: { "name": ["VAR"] } or "*" for all. Empty: none. |

### Extra MCP servers (`extras`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `extras.credentialUse.enabled` | `"auto"` | union | Global | Retired: apex no longer starts a credential-use server; it manages credentials itself. Setting true or auto only logs a warning. |
| `extras.credentialUse.package` | `"credential-use-mcp@0"` | string | Global | Retired: apex no longer starts a credential-use server; it manages credentials itself. This setting does nothing. |
| `extras.credentialUse.secretInput` | `"form"` | `form`, `url` | Global | Retired: apex no longer starts a credential-use server; it manages credentials itself. This setting does nothing. |
| `extras.credentialUse.urlAccess` | `"loopback"` | `loopback`, `opentunnel`, `both` | Global | Retired: apex no longer starts a credential-use server; it manages credentials itself. This setting does nothing. |
| `extras.credentialUse.approvalMinutes` | `15` | 0… | Global | Retired and ignored: apex no longer starts a credential-use server. Use the approval minutes of the credential store. |
| `extras.credentialUse.approvalUses` | `0` | 0… | Global | Retired and ignored: apex no longer starts a credential-use server. Use the approval uses of the credential store. |
| `extras.credentialUse.environment` | `{}` | record | Global | Old: use the KeePassXC file settings. Only its CREDUSE_KDBX_* variables are still read, to find a credential file not set there. Never shown. |
| `extras.astGrep.enabled` | `false` | boolean | Global | Adds the ast-grep MCP server, which finds and rewrites code by its structure. It is fetched with npx the first time and needs the ast-grep program installed. |
| `extras.astGrep.package` | `"ast-grep-edit-mcp@0"` | string | Global | npm package that provides the ast-grep server. It is downloaded and run with npx, so only name a package you trust. |
| `extras.astGrep.root` | empty | string | Global | Folder the ast-grep server searches. Empty: the project. |
| `extras.astGrep.environment` | `{}` | record | Global | Environment variables for the server. Each value is a reference; never shown. |
| `extras.mcp` | `{}` | record | Global | Rarely needed: OpenCode has mcp.servers in opencode.json. Only useful to share servers inside one apex config. |

### Events and tools.run (`events`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `events.server.url` | unset | string | Global | Address of this OpenCode server as scripts on this machine reach it. Leave empty to let apex find it. |
| `events.server.publicUrl` | unset | string | Global | Leave it empty: tunnel and remote-access addresses are found by themselves. Only for a fixed address of yours, like a domain behind a proxy. |
| `events.tools.enabled` | `true` | boolean | Global | Lets programs outside OpenCode run one OpenCode tool and get its result (the tools.run call), with no model involved. |
| `events.tools.allow` | `["*"]` | array | Global | Tools that tools.run may call. * means all. |
| `events.tools.deny` | `["question","subagent","execute","apex_*"]` | array | Global | Tools that tools.run may never call. |
| `events.tools.agent` | `"build"` | string | Global | The agent whose permissions apply to tools.run calls, unless a call names another one. |
| `events.tools.timeoutMs` | `120000` | 0… | Global | Milliseconds one tools.run call may take before it is stopped; a call can set its own. |
| `events.sources` | `["opencode","external"]` | array | Global | Which events automations may use: opencode (OpenCode's own), external (webhooks, scripts, callbacks), plugins (other plugins', off by default). Global only. |
| `events.bridge` | `"daemon"` | `daemon`, `process` | Global | daemon: one bridge for every project. process: one local process per project, less memory with three projects or fewer. |

### Permission advisor and learning (`advisor`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `advisor.model` | unset | union | Global | The model that judges permission requests, answers questions and reviews sessions: provider/model, tier:fast or a list tried in order. Empty: OpenCode's model. |
| `advisor.silentSentinel` | `true` | boolean | Global | In Claude Code (ACP bridge) sessions, apex's silent notes ask for an invisible character as the reply, so no filler sentence is added. No effect on other providers. |
| `advisor.failover.breakerAfterFailures` | `3` | 0… | Global | Failures in a row (no answer, errors) after which the advisor is paused and permission prompts come straight to you. |
| `advisor.failover.breakerMinutes` | `10` | 0… | Global | Minutes the advisor stays paused after too many failures; prompts come to you meanwhile. Then it tries again, with the next model if you listed several. |
| `advisor.feed.maxPermissionChars` | `1500` | 0… | Global | Most characters of recent session activity attached to one permission request. It never goes above the recent-activity limit. |
| `advisor.feed.maxChars` | `12000` | 0… | Global | Most characters of new session activity read in one background review or one learning pass. |
| `advisor.feed.maxActivityChars` | `4000` | 0… | Global | Most characters of recent activity sent to the advisor. |
| `advisor.related.enabled` | `true` | boolean | Global | Keeps track of what each session touches. A write to something another session just changed becomes a question for you, and the advisor is shown related sessions. |
| `advisor.related.content` | `true` | boolean | Global | Also finds related sessions by what they say, not only by title, when OpenCode's session search is available. Needs related sessions turned on. |
| `advisor.related.conflictWindowMinutes` | `30` | 0… | Global | A write to something another session changed less than this many minutes ago becomes a question for you. |
| `advisor.related.activeWindowMinutes` | `60` | 0… | Global | Minutes a related session counts as still active. |
| `advisor.related.similarity` | `0.5` | 0…1 | Global | How alike the titles of two sessions must be (0 to 1) to count as related when they touch nothing in common. |
| `advisor.related.maxResults` | `3` | 0… | Global | Most related sessions shown to the advisor. |
| `advisor.related.groups` | `[]` | array | Global | Groups of project folder names whose sessions may share details (what they touched, summaries) with each other. A list of lists, as JSON. |
| `advisor.related.extractors` | `[]` | array | Global | Per tool, which arguments name what it touches and which tools change things, as a JSON list. |
| `advisor.hints.enabled` | `true` | boolean | Global | In the background, the advisor reviews a session that clashes with another or whose plan slips, and may send a hint. Each review uses a model call. |
| `advisor.hints.minIntervalMinutes` | `15` | 0… | Global | Fewest minutes between two advisor reviews of a session. |
| `advisor.hints.maxPerSession` | `5` | 0… | Global | Most hints sent to one session. |
| `advisor.hints.manyCallsThreshold` | `12` | 0… | Global | Retired: does nothing. Kept only so old settings files still load. |
| `advisor.learn.enabled` | `true` | boolean | Global | Main switch: when a session has been idle a while, the librarian (a model) saves what is worth keeping in your wiki. Off also stops recall. |
| `advisor.learn.afterIdleMinutes` | `10` | 0… | Global | Minutes a session must be idle before it is learned from. |
| `advisor.learn.minUserTurns` | `6` | 0… | Global | Fewest of your messages since the last review for a session to be learned from. Enough tool calls also qualifies it. |
| `advisor.learn.minToolCalls` | `12` | 0… | Global | Fewest tool calls since the last review for a session to be learned from. Enough of your messages also qualifies it. |
| `advisor.learn.memoryTools` | `["hindsight_*","*memory*","*ingest*","*notes*","*wiki*"]` | array | Global | Name patterns of the tools that read or write memory. Apex counts a call with a save-like name (save, write, ingest…) as the agent having saved. |
| `advisor.learn.nudge.enabled` | `true` | boolean | Global | In long sessions, reminds the agent to save what it learned. |
| `advisor.learn.nudge.maxTurns` | `60` | 0… | Global | Turns without saving to memory after which the reminder can fire. |
| `advisor.learn.nudge.maxToolCalls` | `400` | 0… | Global | Tool calls without saving to memory after which the reminder can fire. |
| `advisor.learn.nudge.cooldownMinutes` | `240` | 0… | Global | Minutes between two reminders. |
| `advisor.learn.nudge.hidden` | `false` | boolean | Global | Retired: does nothing. Reminders always go to the model only. |
| `advisor.learn.wiki.dir` | unset | string | Global | Folder of the learned wiki. Empty: apex's own folder. |
| `advisor.learn.wiki.apply` | `true` | boolean | Global | Lets apex write approved lessons, corrections and preferences into the wiki. Off: they go back to the session to save itself, and nothing is written automatically. |
| `advisor.learn.autoApply` | `"quoted"` | `off`, `quoted`, `wiki` | Global | Off: all waits for your approval. Quoted: saves what a quote of your own message backs. Wiki: also your preferences, and every write needs a judge's yes. |
| `advisor.learn.recall.enabled` | `true` | boolean | Global | Sends the agent the wiki entries that fit each message. No model call; a few tokens per turn. |
| `advisor.learn.recall.maxItems` | `3` | 0…10 | Global | Most wiki entries and hints sent per turn (0 to 10). 0 turns recall off. |
| `advisor.learn.recall.maxChars` | `1200` | 200…4000 | Global | Most characters of recall per turn (200 to 4000). |
| `advisor.learn.recall.maxSessionChars` | `8000` | 200… | Global | Most characters of recall per session until it is compacted. |
| `advisor.learn.recall.sessions` | `"root"` | `root`, `all` | Global | Root: only the main session; all: subagent sessions too. |
| `advisor.learn.recall.holdoutPct` | `0` | 0…100 | Global | Share of sessions (0 to 100) that get no recall, to measure its effect. Only applies while the workbench is on; 0: everyone gets it. |
| `advisor.learn.recall.embeddings.mode` | `"off"` | `off`, `shadow`, `hybrid` | Global | Off: keywords only; shadow: also rank by meaning but only log it; hybrid: mix both once a quality check passes. Needs the workbench on. |
| `advisor.learn.recall.embeddings.model` | `"hs-embed-1"` | string | Global | Embedding model: hs-embed-1 (the default since 2.5) or multilingual-e5-small. Changing it rebuilds the index; the first use asks before downloading. |
| `advisor.learn.recall.embeddings.dim` | `384` | 0… | Global | Retired: does nothing. The size comes from the model. |
| `advisor.learn.memoryPaths` | `["**/MEMORY.md"]` | array | Global | Patterns of files that count as memory: when the agent edits one with its file tools, apex counts it as saved. |
| `advisor.learn.beforeCompact.enabled` | `true` | boolean | Global | Before an idle compaction, asks the agent to save what matters to memory. Only applies with idle compact on. |
| `advisor.learn.beforeCompact.timeoutMinutes` | `3` | 0… | Global | Minutes to wait for that save before compacting anyway. |
| `advisor.learn.daily.enabled` | `true` | boolean | Global | Once a day the librarian (a model) reviews sessions it has not processed, across projects. Skipped when OpenCode's home memory is on. |
| `advisor.learn.daily.hour` | `3` | 0…23 | Global | Hour of the day (0-23) from which it may start. After the machine was off it runs once, not once per missed day. |
| `advisor.learn.daily.maxSessions` | `8` | 1…50 | Global | Most sessions reviewed in one daily run. |
| `advisor.learn.daily.maxChars` | `60000` | 2000…400000 | Global | Most characters of conversation sent to the librarian in one daily run. |
| `advisor.learn.afterCompact.enabled` | `true` | boolean | Global | When a session is compacted, the summary lists what was pending for memory and the agent is asked to save it. |
| `advisor.learn.consolidate.enabled` | `true` | boolean | Global | From time to time the librarian merges duplicates and trims long pages in the wiki, only if it changed since the last time. |
| `advisor.learn.consolidate.everyHours` | `24` | 0… | Global | Fewest hours between two tidy-ups (it only runs if the wiki changed). |
| `advisor.learn.consolidate.maxLinesPerPage` | `25` | 0… | Global | Most lines a tidied page keeps. |
| `advisor.learn.promote.dir` | unset | string | Global | Folder where /learn-promote copies a learned skill. Empty: the skills folder in OpenCode's config. |
| `advisor.learn.deliver` | `"session"` | `session`, `fork` | Global | Where memory reminders go. Session: the session itself; fork: a throwaway copy, so your session gets no extra turn (Claude Code bridge only; otherwise session). |
| `advisor.librarian.model` | `"tier:fast"` | union | Global | The model the librarian uses to write your memory wiki: a provider/model name, a tier such as tier:fast, or a list tried in order. |
| `advisor.librarian.location` | unset | string | Global | Folder where the librarian's own session runs. |
| `advisor.librarian.rotateAfterPasses` | `20` | 0… | Global | Learning passes before the librarian starts a fresh session. 0: never. |
| `advisor.librarian.nightly` | unset | string | Global | Schedule of the librarian's nightly pass: a 5-field cron expression in local time, such as 0 3 * * *. It retires unused learned skills and tidies the wiki. Empty: none. |
| `advisor.ask.timeoutMs` | `60000` | 0… | Global | How long, in milliseconds, a working agent waits for the advisor to answer a question it asked. When time runs out, the agent gets an error. |
| `advisor.ask.maxPerSession` | `10` | 0… | Global | Most questions one working session may ask the advisor. After that, further questions are refused. |
| `advisor.system` | unset | string | Global | Replaces the advisor's built-in instructions. |
| `advisor.promptTemplate` | unset | string | Global | Template of the message the advisor gets for each permission request. Placeholders such as {{action}} and {{resources}} are filled in. |
| `advisor.promptTemplateFile` | unset | string | Global | A file with the permission-request template, inside the project or your home folder. It is created with the default text if missing, and wins over the template above. |
| `advisor.actions` | `["shell","execute","write","edit","external_directory"]` with safe defaults, otherwise `[]` | array | Global | Names of the tools the advisor judges; * stands for any run of characters (browse_*). Other tools are left as OpenCode decided. Empty: all of them. |
| `advisor.decisive` | `true` | boolean | Global | On: the advisor's allow or deny is applied, and a deny blocks the call. Off: you still get the prompt, with the advisor's opinion shown next to it. |
| `advisor.evaluate` | `"ask-only"` | `ask-only`, `all` | Global | ask-only: the advisor judges only requests that would have asked you. all: it also judges those already allowed, which is slower and uses the model on every tool call. |
| `advisor.timeoutMs` | `45000` with safe defaults, otherwise `10000` | 0… | Global | How long to wait, in milliseconds, for the advisor's answer on one permission. If it runs out, you get the normal prompt. |
| `advisor.location` | unset | string | Global | Folder where the advisor's own session runs. Empty: a private temporary folder outside your projects, so your project's instruction files are not loaded. |
| `advisor.processContext` | `true` | boolean | Global | For a kill, pkill or killall request, tells the advisor which processes would be hit and whether this conversation started them. Linux only. |
| `advisor.conversationContext` | `true` | boolean | Global | Sends the advisor your most recent messages (only yours, with secrets masked) so it can see permissions you gave in the chat. |
| `advisor.conversationMessages` | `5` with safe defaults, otherwise `4` | 0… | Global | How many of your most recent messages (not the model's) the advisor gets. Needs sharing the conversation turned on. |
| `advisor.markRead` | `true` | boolean | Global | Marks the advisor's and librarian's sessions read and archived after each pass. |

### Guard (`guard`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `guard.mode` | `"enforce"` | `enforce`, `report` | Global | Enforce applies the rules (allow, deny, ask); report only logs what they would do and changes nothing. |
| `guard.fallback` | `"keep"` | `allow`, `deny`, `ask`, `keep` | Global | What to do with a request no rule covers: allow, deny, ask, or leave OpenCode's answer. |
| `guard.keep` | `500` | 0… | Global | How many recent decisions the guard report keeps. |
| `guard.agents` | `{}` | record | Global | Allow, deny and ask rules for each agent, as JSON. The * key holds rules for every agent. |

### Remembered permissions (`grants`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `grants.enabled` | `true` | boolean | Global | Remembers permissions so they are not asked again. Off also turns off the safe profile. |
| `grants.fromUser` | `true` | boolean | Global | Remembers what you allow (once or always) as a narrow permission. |
| `grants.fromAdvisor` | `true` | boolean | Global | Remembers what the advisor allows as a narrow permission. |
| `grants.ttlDays` | `14` | 0… | Global | Days a remembered permission stays valid; each use extends it. 0: no expiry. |
| `grants.maxPerProject` | `200` | 0… | Global | Most remembered permissions kept for one project. |
| `grants.profile` | `"safe"` | `safe`, `off` | Global | Safe lets read-only commands inside the project through without asking; off turns it off. |
| `grants.profileTests` | `false` | boolean | Global | Also lets the exact test commands (npm test, pytest, cargo test…) through without asking. |
| `grants.allow` | `[]` | array | Global | Extra rules for the safe profile, as a JSON list of action and pattern. They need the profile on and count only from your global settings. |

### Swarm (`swarm`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `swarm.tiers.orchestrator` | unset | union | Any | Model of the build agent, which splits the work, hands it out and checks it. One model or a list; the first available is used, after any the orchestrator saved. |
| `swarm.tiers.fast` | unset | union | Any | Model for the quick, cheap agents (explore, git-ops). One model or a list; the first available is used, after any the orchestrator saved itself. |
| `swarm.tiers.specialist` | unset | union | Any | Model of the agents that research and do focused coding (researcher, fixer). One model or a list; the first available is used, after any the orchestrator saved. |
| `swarm.tiers.deep` | unset | union | Any | Model for the agents that reason through hard problems (plan, oracle). One model or a list; the first available is used, after any the orchestrator saved itself. |
| `swarm.tiers.vision` | unset | union | Any | Model for the agent that reads images, screenshots and PDFs (observer). One model or a list; the first available is used, after any the orchestrator saved itself. |
| `swarm.agents` | `{}` | record | Any | Pins a model for single swarm agents, or turns them off, as a JSON object keyed by agent name (model, disabled). |
| `swarm.house` | unset | string | Any | Text added at the end of the prompts of the build and plan agents. The other swarm agents do not get it. |
| `swarm.reviewDays` | unset | 0… | Any | When new models appear, apex asks the orchestrator to re-pick models at most once in this many days. A model that disappears is handled at once. |
| `swarm.quotaCooldownMinutes` | `60` | 0… | Any | How long a provider stays out of use after it runs out of quota or balance. All its models are skipped meanwhile. |
| `swarm.fallbackProviders` | `[]` | array | Global | Providers the orchestrator may switch to, without asking you, when a provider runs out of quota. For any other replacement it asks you first. |
| `swarm.resumeOnQuota` | `true` | boolean | Any | When a provider runs out of quota, restarts your build or plan session right away on a model from another provider, instead of leaving it stopped. |
| `swarm.autoAllow` | `true` | boolean | Global | Lets each swarm agent do the harmless things of its job (reading, inspection commands, edits in its own lane) without asking. Off: the swarm only adds restrictions. |
| `swarm.strictLanes` | `true` with safe defaults, otherwise `false` | boolean | Any | The oracle agent loses web access, and the git-ops agent's shell is limited to git, gh, package-registry queries and inspection commands. |
| `swarm.safeDefaults` | `true` | boolean | Global | Agents ask before destructive commands, downloads run as code, outside paths, MCP writers and OpenCode's own API. Also strict lanes and a tighter advisor, where unset. |
| `swarm.compactionAgent` | `true` | boolean | Any | Runs OpenCode's compaction on the fast tier unless you chose a model. That model reads the whole history at full price, without the session's prompt cache. |
| `swarm.stateFile` | unset | string | Global | File where the swarm saves, between runs, the models it learned and the providers blocked by quota. |
| `swarm.explore.enabled` | `false` | boolean | Any | Now and then tries another model of the same role in low-risk plan steps, to compare results. |
| `swarm.explore.rate` | `0.05` | 0…1 | Any | Share of low-risk steps that try another model, from 0 (never) to 1 (all); 0.05 is 5 in 100. Only used with Try other models on. |
| `swarm.fanout.enabled` | `true` | boolean | Global | Lets Code Mode scripts start swarm subagents. It spends model quota. |
| `swarm.fanout.maxConcurrent` | `4` | 1…16 | Global | Most fan-out subagents running at the same time per session. |
| `swarm.fanout.maxPerHour` | `30` | 1…500 | Global | Most fan-out subagents a session may start in an hour. |
| `swarm.fanout.deadlineMinutes` | `15` | 0…240 | Global | Minutes a fan-out subagent may run before it is stopped. |
| `swarm.fanout.overflow` | `"queue"` | `queue`, `fail` | Global | When too many fan-out subagents are already running: wait for a free slot (up to ten minutes), or fail the call at once. The hourly limit always fails. |
| `swarm.fanout.llm.enabled` | `false` | boolean | Global | With Fan-out from scripts on, offers apex_llm: one text answer from a model, with no tools. |
| `swarm.fanout.llm.maxPerHour` | `60` | 1…2000 | Global | Most apex_llm calls a session may make in an hour. |
| `swarm.fanout.workers.enabled` | `true` | boolean | Global | With Fan-out from scripts on, offers apex_worker: a helper that keeps its context across several asks. |
| `swarm.fanout.workers.idleMinutes` | `10` | 0…240 | Global | Minutes an idle worker stays open before it is closed. |

### Risk classes (`risk`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `risk.classes` | `{}` | record | Global | Who answers each kind of risky call, as a JSON object keyed by class: advisor, person or off. A class left out keeps its default; some only record (/apex-risk). |

### Idle compaction (`idleCompact`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `idleCompact.afterMinutes` | `50` | 0… | Any | Eager mode: minutes a main session sits idle before it is compacted. Needs Compact idle sessions on. |
| `idleCompact.minContextTokens` | unset | 0… | Any | Eager mode: context size below which a session is not compacted. Empty: always compacts. |
| `idleCompact.mode` | `"hold"` | `eager`, `hold` | Any | Eager compacts as soon as the idle time passes; hold prepares the summary and applies it only if the cache has gone cold. |
| `idleCompact.minTokens` | `100000` | 0… | Any | Hold mode: context size from which a summary is prepared. |
| `idleCompact.cacheMinutes` | unset | 0… | Any | Hold mode: minutes the provider keeps the prompt cache. Empty: the model's own, else 60. |
| `idleCompact.applyOn` | `"resume"` | `resume`, `expiry` | Any | Hold mode: when you return to a cold cache (resume), or when the cache expires (expiry). |
| `idleCompact.maxSummariesPerDay` | `6` | 0… | Any | Hold mode: most summaries prepared in a day. Each one costs a model call over the whole context; 0 prepares none. |

### Shell commands (`shell`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `shell.unbuffer` | `true` | boolean | Any | Adds PYTHONUNBUFFERED and GIT_FLUSH to shell commands so their output arrives sooner. A variable you already set wins. |
| `shell.liveOutput.autoOpen` | `true` | boolean | Any | Opens the Live output view when a command starts in the session you are looking at. |
| `shell.liveOutput.follow` | `true` | boolean | Any | While the Live output view is on screen, a command that starts becomes the one it shows. Off: the command you picked stays. |

### Memory sync (`memorySync`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `memorySync.repo` | unset | string | Global | Git address of the repository where your memory wiki is uploaded to share it between machines, without credentials in it. Required for memory sync. |
| `memorySync.branch` | `"main"` | string | Global | Branch of the memory repository. |
| `memorySync.dir` | `"wiki"` | string | Global | Folder of the repository that holds the wiki. |
| `memorySync.intervalMinutes` | `15` | 5… | Global | Minutes between two syncs (at least 5). |
| `memorySync.machine` | unset | string | Global | Name used in sync commits. Empty: the host name. |

### Hex tuning (`hexTuning`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `hexTuning` | unset | record | Any | Retired: does nothing. What apex kept is in apex/hex-tuning in OpenCode's state folder; you can delete it. |

### hostFlags (`hostFlags`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `hostFlags.mode` | `"off"` | `off`, `suggest`, `manage` | Global | OpenCode's experimental flags: off (hands off), suggest (shows them, you run /apex-flags apply) or manage (sets them when idle, never over yours). |

### Memory (`memory`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `memory.store` | `"apex"` | `apex`, `opencode` | Global | Where memory lives: apex's folder or OpenCode's. Changing this moves nothing: run /apex-memory-store move. |
| `memory.import.claude.enabled` | `false` | boolean | Global | Copies Claude Code memories into the wiki in the background. It never writes into ~/.claude. Off by default. |
| `memory.import.claude.intervalMinutes` | `60` | 5… | Global | Minutes between two imports (at least 5). |
| `memory.sources` | `[]` | array | Global | Folders or files of notes used as memory, as a JSON list of path, optional glob and mode. Index reads them in place; ingest sends changes to the librarian for the wiki. |

### Notes (`notes`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `notes.ephemeral` | `true` | boolean | Any | After apex wakes an idle agent with a note and it has answered, that note and answer are left out of what the model reads next. |

### Plan (`plan`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `plan.minSteps` | `3` | 1… | Any | Retired: does nothing. apex asks for a plan on multi-step tasks without using this number. |
| `plan.closeCheck` | `true` | boolean | Any | When the main agent stops with plan steps still open, apex reminds it which ones; the plan closes by itself once every step is done. |
| `plan.dependencies` | `"warn"` | `warn`, `block`, `off` | Any | When the agent delegates a step whose earlier steps are unfinished: warn tells it and delegates anyway, block refuses, off does nothing. |
| `plan.recite` | `"after-compaction"` | `always`, `after-compaction`, `off` | Any | Adds the open plan to the end of each request of the main agent: always every time, after-compaction only after the conversation is compacted, off never. |
| `plan.projectDir` | `true` | boolean | Any | Plan mode's plan files are also kept in the project's .opencode/plan folder, not only in your home folder. |
| `plan.reminderEvery` | `6` | 0… | Any | Turns of the main agent, with an open plan and no delegation, before it is reminded to update the plan. 0: never. |
| `plan.checks` | `true` | boolean | Global | Lets plan steps carry a shell command that apex runs at the end of the turn to prove the step done, with the writing agent's permissions. Global settings only. |
| `plan.checkTimeoutSec` | `120` | 5…600 | Global | Seconds a step check may run before it is stopped. |
| `plan.progress` | `true` | boolean | Any | Moves a step to in progress when its files are edited, without asking the model. |
| `plan.todoAlias` | `true` | boolean | Any | Registers a todowrite tool that keeps the plan. Leave off when OpenCode's own todo list is on. |
| `plan.bar` | `true` | boolean | Any | Shows the plan in the terminal sidebar: goal, steps and time. Needs the UI module and shows nothing until a plan exists. |

### Tour (`tour`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `tour.notice` | `true` | boolean | Any | After an install or update, writes one line to apex's log, once per version. It shows nothing in the chat; /apex-tour still works. |
| `tour.model` | `"tier:fast"` | string | Any | Retired: does nothing. The tour runs in the current session, with that session's model. |
| `tour.demos.webhook` | `"ask"` | `ask`, `off` | Global | Ask: the tour may offer a demo that publishes a temporary public web address, and only does it if you say yes. Off: that demo is blocked. |
| `tour.demos.cred` | `"ask"` | `ask`, `off` | Global | Retired: does nothing. The credentials step of the tour is only explained, there is no demo. |

### Forms and interface (`ui`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `ui.forms` | `true` | boolean | Any | Asks for decisions in forms in the window (plan approval, clashes, advisor stopped, tour setup) instead of plain text. Needs the windows and forms module on. |
| `ui.clashForm` | `true` | boolean | Any | When two sessions write to the same thing, offers a form: continue, wait or see the other session. Needs the form switch and the advisor on. |
| `ui.breakerForm` | `true` | boolean | Any | Shows a form when the advisor stops after repeated failures. |
| `ui.panel.backend` | `"daemon"` | `daemon`, `artifact`, `off` | Any | Plan link of /apex-plan. Daemon: interactive page by apex (needs events and tunnels). Artifact: read-only page by OpenCode (needs its artifacts option). Off: none. |

### Workbench (`workbench`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `workbench.enabled` | `true` | boolean | Any | Turns on the experimental workbench: usage dashboards, stuck-session watcher, memory manager and proposed changes. Off, none of it runs. |
| `workbench.autonomy` | `"supervised"` | `manual`, `supervised`, `unattended` | Global | Manual: view only, nothing is applied. Supervised: each proposed change waits for your approval. Unattended: some kinds of change apply on their own, up to a daily limit. |
| `workbench.unattendedDailyCap` | `3` | 0… | Global | How many changes apex may apply on its own per day, when autonomy is unattended. 0 means none. |
| `workbench.watchDays` | `7` | 0… | Global | Days an applied proposal stays under watch, so it can be undone if things get worse. |

### Usage store (`usage`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `usage.dbPath` | `"auto"` | string | Global | OpenCode's database file; auto finds it. apex only reads it. |
| `usage.rollupMinutes` | `10` | 0… | Any | How often, in minutes, the background service refreshes the usage summary. Only runs while the workbench is on; at most 1440 (a day). |

### Stuck-session watcher (`maintenance`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `maintenance.stuck.mode` | `"unattended"` | `off`, `shadow`, `supervised`, `unattended` | Global | Off: nothing. Shadow: only records. Supervised: warns you and prepares fixes for you to approve. Unattended: also nudges, interrupts and cancels jobs itself. |
| `maintenance.stuck.busyWarnMin` | `10` | 0… | Global | Minutes a session may be busy with no event before it is reported as stuck. Subagents have their own limit. |
| `maintenance.stuck.busyActMin` | `20` | 0… | Global | Minutes a session may be busy with no event before apex steps in: first a note to the agent, then an interrupt. Subagents have their own limit. |
| `maintenance.stuck.jobSilentMin` | `30` | 0… | Global | Minutes a background job may stay silent before apex acts. A subagent's job can be cancelled; a script or shell command is only reported. |
| `maintenance.stuck.pendingMin` | `5` | 0… | Global | Minutes a permission or form may wait before you are told. |
| `maintenance.stuck.drainMax` | `3` | 0… | Global | Failed runs in one session, within the window below, before apex tells you about a failure loop. It does not interrupt the session: that would not fix it. |
| `maintenance.stuck.drainWindowMin` | `30` | 0… | Global | Minutes over which the failures of one session are counted. |
| `maintenance.stuck.mcpRetrySec` | `60` | 0… | Global | Seconds an MCP server may keep failing before apex offers to reconnect it. It never reconnects it without your approval. |
| `maintenance.stuck.maxActionsPerHour` | `2` | 0… | Global | Most recovery actions per session in an hour. |
| `maintenance.stuck.unattendedMinDetections` | `50` | 1… | Global | Detections you have reviewed that unattended mode needs before it may nudge, interrupt or cancel on its own. Only used with the earned gate. |
| `maintenance.stuck.unattendedMaxFalsePositives` | `1` | 0… | Global | False alarms you may have marked for every batch of reviewed detections (the number above) before unattended mode stays off. Only used with the earned gate. |
| `maintenance.stuck.childBusyWarnMin` | `5` | 0… | Global | Minutes a subagent may be busy with no event before it is reported. |
| `maintenance.stuck.childBusyActMin` | `10` | 0… | Global | Minutes a subagent may be busy with no event before a note and an interrupt. |
| `maintenance.stuck.childJobSilentMin` | `15` | 0… | Global | Minutes a busy subagent's background job may stay silent before apex steps in: the subagent gets a note first, and the job can be cancelled later. |
| `maintenance.stuck.childIdleMin` | `4` | 0… | Global | Minutes a subagent may sit idle after its run with no report in its parent's inbox. |
| `maintenance.stuck.postCompactionMin` | `5` | 0… | Global | Minutes a subagent may stay quiet after a compaction before it is nudged. |
| `maintenance.stuck.orphanMin` | `10` | 0… | Global | Minutes the orchestrator may sit idle with an unread subagent report, or a stalled subagent, before it gets a note. |
| `maintenance.stuck.childEscalateMin` | `8` | 0… | Global | Minutes between a subagent's own note and the next step. |
| `maintenance.stuck.personQuietMin` | `5` | 0… | Global | Subagents and orchestrators you wrote in within this many minutes are left alone. It does not apply to other sessions. |
| `maintenance.stuck.childMaxActionsPerHour` | `2` | 0… | Global | Most recovery actions about one subagent in an hour. |
| `maintenance.stuck.childMaxActionsPerHourAll` | `6` | 0… | Global | Most recovery actions about all subagents together in an hour. |
| `maintenance.stuck.gate` | `"open"` | `earned`, `open` | Global | Unattended mode only. Earned: acts after enough detections you reviewed with few false alarms. Open: acts from day one and closes itself on false alarms. |
| `maintenance.stuck.gateWindowHours` | `24` | 0… | Global | Hours over which the open gate counts false alarms. |
| `maintenance.stuck.gateCloseAtFalsePositives` | `2` | 1… | Global | False alarms in that window that close the open gate; it falls back to supervised. |
| `maintenance.stuck.standalone` | `true` | boolean | Global | On: the watcher runs from its mode alone. Off: it also needs the Workbench setting turned on. |

### Notifications (`notifications`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `notifications.quietAgents` | `[]` | array | Global | Your own agents whose sessions send no phone push. apex's (advisor, librarian, butler) are always quiet. Attention notices still go out. |

### Voice, read-aloud and calls (`voice`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `voice.enabled` | `false` | boolean | Any | Turns on voice: read-aloud and calls. Each part also needs its own setting, and Workbench must be on. |
| `voice.call.enabled` | `false` | boolean | Global | Adds a call button to talk live with a voice model that passes your requests to this session. Your voice goes to its provider, which usually bills it. Needs Voice. |
| `voice.call.model` | empty | string | Global | The voice model as providerID/modelID, declared in your global opencode.json with the openai-realtime or openai-live protocol: any server that speaks it, yours included. |
| `voice.call.voice` | unset | string | Any | Voice name the call's server takes. Empty: the server's default. |
| `voice.call.instructions` | unset | string | Global | Added to apex's own instructions for the voice model. |
| `voice.call.prompt` | unset | string | Global | Replaces apex's whole prompt for the voice model: text or file:/path. It must still tell the model to call delegate. |
| `voice.call.mode` | `"butler"` | `session`, `butler`, `direct` | Global | What the butler looks after. session: only the open session. butler: all your sessions (Global in the window). direct: no butler, straight to the session (advanced). |
| `voice.call.agent` | unset | string | Global | An OpenCode agent for the voice model: its prompt (personality, tone, instructions) and the tools it allows. Empty: apex's own voice prompt. Works in both modes. |
| `voice.call.tools.delegate` | `true` | boolean | Global | Gives the voice model the delegate function that passes your request on. Off: a voice that only talks and uses its own tools. OpenAI Realtime only. |
| `voice.call.tools.hangUp` | `false` | boolean | Global | Gives the voice model a hang_up function: it says goodbye and the call ends. Only for OpenAI Realtime models, not GPT-Live. |
| `voice.call.tools.mute` | `false` | boolean | Global | Gives the voice model a function to mute your microphone. You unmute from the window. Only for OpenAI Realtime models, not GPT-Live. |
| `voice.call.tools.opencode` | `[]` | array | Global | OpenCode tools the voice may run, by name. Only those its agent allows outright, with that agent's permissions; nothing that asks is approved by voice. |
| `voice.call.tools.custom` | `[]` | array | Global | Up to 12 extra functions for the voice model, as a JSON list of name, description and parameters. apex passes a call on to the session. OpenAI Realtime only. |
| `voice.call.recentChat` | `true` | boolean | Global | Whoever receives a request (the butler, or the session) also sees the recent talk of the call as unchecked context, secrets hidden. Off: only the request. |
| `voice.call.permissionReading` | `"brief"` | `brief`, `full`, `notice` | Global | How the voice reads a permission: brief (what it does, to what, in which session), full (and the command, shortened) or notice (only that there is one, and its danger). |
| `voice.call.resumeAfterNoise` | `true` | boolean | Any | A noise or a short uh-huh cuts the voice off. If no useful words follow, it goes on by itself from the sentence that was cut. |
| `voice.call.forcedOnScreen` | `false` | boolean | Global | Permissions a guard rule forces to ask can be answered by voice like any other, after the voice reads what will run. On: those stay for the screen only. |
| `voice.call.desktop.enabled` | `true` | boolean | Any | The Desktop app makes the call on your computer (microphone, speakers, voice socket), with any server. Off: the apex daemon of the server makes it. |
| `voice.call.desktop.credential` | `"temporary"` | `temporary`, `any` | Global | The key the app may get. temporary: only a short-lived one the voice server gives; if it cannot, a call from another machine fails. any: the key itself. |
| `voice.call.web.enabled` | `false` | boolean | Global | Call from the browser: the call button opens a page that uses your browser's microphone and speakers. OpenCode makes the connection, so no key reaches the page. |
| `voice.call.web.url` | unset | string | Global | Public address of the call page when the browser is on another computer, such as https://code.example.com/apex-call. Your reverse proxy sends it to Call page port. |
| `voice.call.web.port` | unset | 1024…65535 | Global | Port for your reverse proxy. It listens on every network interface and serves only the call page and its /room. Not set: only this computer can open it, on a free port. |
| `voice.call.confirm` | `false` | boolean | Global | Ask before a call starts ("Call this session?"). Off: the call starts at once. |
| `voice.call.greeting` | `true` | boolean | Any | A moment after the call connects, the voice says who answers, such as "Aló, butler of my-server, go ahead". It skips the greeting when you speak first. |
| `voice.call.crossServer` | unset | boolean | Global | Which butler reaches the sessions of the app's other servers, with their own permissions. Not set: only your local server's. true: any server's. false: none. |
| `voice.call.session` | `{}` | record | Global | Free parameters of the voice server's session as JSON (speed, reasoning...). What apex needs cannot be set here. Realtime only. |
| `voice.call.vocabulary.terms` | `[]` | array | Global | Your own words (names, terms) the voice and the transcription should hear right. Sent as hints to the transcription and in the voice model's instructions. |
| `voice.call.vocabulary.auto` | `false` | boolean | Global | Adds terms of the open project and sessions, found by code, and learns the ones the butler corrects. Off: no clear gain measured (docs/WORKBENCH.md). |
| `voice.call.vocabulary.sure` | `0.87` | 0…1 | Global | From this sound similarity (0 to 1) a heard word is handed over as a correction (heard X, probably Y). The original is always kept. |
| `voice.call.vocabulary.maybe` | `0.6` | 0…1 | Global | From this sound similarity (0 to 1), below Sure, a heard word is handed over as a doubt (heard X, maybe Y?). Lower: nothing. |
| `voice.call.transcription.enabled` | `true` | boolean | Global | Asks the voice server for a transcript of your speech. Without it requests carry only the model's wording. Only for OpenAI Realtime models, not GPT-Live. |
| `voice.call.transcription.model` | `"gpt-transcribe"` | string | Global | Transcription model asked of the voice server, such as gpt-transcribe. Used only with Transcribe what you say on, for OpenAI Realtime models. |
| `voice.call.transcription.languages` | unset | array | Global | Expected languages as codes, such as es, en. Not set: the language of the window. An empty list []: no hint. Only for OpenAI Realtime models. |
| `voice.call.turnDetection.type` | unset | `server_vad`, `semantic_vad` | Global | How the server decides you finished speaking: server_vad (silence) or semantic_vad (meaning). Empty: the server's default. Only for OpenAI Realtime models. |
| `voice.call.turnDetection.silenceMs` | unset | 100…5000 | Global | Milliseconds of silence that end your turn. Used only when Turn detection is server_vad. |
| `voice.call.source` | unset | string | Global | A PulseAudio or PipeWire source name. Empty: the default microphone, with echo cancellation. A name set here is used as is, without apex's echo cancellation. |
| `voice.call.butler.agent` | unset | string | Global | An OpenCode agent for the butler: model, prompt, tools. Empty: apex's own. Apex adds a technical note and keeps the safeguards in code. |
| `voice.call.butler.model` | `"tier:fast"` | union | Global | Model of the butler: tier:fast (a quick, cheap model apex picks), a providerID/modelID, or a list tried in order. Empty: the agent's own model, else tier:fast. |
| `voice.call.butler.actions.session` | unset | array | Global | Changes to what the butler may do in a Session call: name adds an action, -name takes it away. It never reaches another session. Empty: apex's list. |
| `voice.call.butler.actions.global` | unset | array | Global | Changes to what the butler may do in a Global call: -name takes an action away, such as -automation_create. Empty: all of them. |
| `voice.call.brain.enabled` | `true` | boolean | Global | Old name (before 2.4.42). false is the same as Call mode: direct; true or unset, the butler. Call mode wins when both are set. |
| `voice.call.brain.model` | `"tier:fast"` | union | Global | Old name (before 2.4.42) of Butler model, still read when that one is empty. |
| `voice.call.silenceSeconds` | `30` | 0…1800 | Global | Seconds of silence, with no work under way, before the call asks if you are there. If you stay quiet it warns you and then hangs up. 0: never. |
| `voice.call.workMinutes` | `5` | 0…50 | Global | Minutes with work under way and nobody talking before the call hangs up. The work goes on. 0: never. |
| `voice.tts.model` | unset | string | Global | A speech model as providerID/modelID, as OpenCode lists it. The reply text leaves this machine, secrets hidden first (needs apex redaction on). Empty: no read-aloud. |
| `voice.tts.voice` | unset | string | Any | Voice name of the speech model, when it has several. Empty: the model's default. |
| `voice.tts.voices` | unset | record | Any | A voice for each language, as JSON: {"es": "ef_dora", "en": "af_heart"}. Only es and en are used, and they win over Read-aloud voice. |
| `voice.tts.speed` | unset | 0… | Any | 1 is normal speed. Above 0. |
| `voice.tts.speeds` | unset | record | Any | A speed for each language, as JSON: {"es": 1, "en": 0.85}. Only es and en are used; others read at the general speed. |
| `voice.tts.instructions` | unset | string | Any | How the speech model should speak, for models that take instructions: a tone, an accent. |
| `voice.tts.format` | unset | `wav`, `mp3`, `opus`, `pcm` | Any | Audio asked from the speech model. Unset: wav, and pcm when the reading streams. mp3 and opus are never streamed. Google models only give raw audio. |
| `voice.tts.stream` | `"auto"` | `auto`, `on`, `off` | Any | Start reading while the audio is still being made. auto: where the player can (Linux with ffplay); on: also try macOS and Windows; off: wait for each part. |
| `voice.tts.linked` | `false` | boolean | Any | Reads in whole sentences so the voice does not stop mid-sentence. |

### machines (`machines`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `machines.configFile` | empty | string | Global | Retired (2.5): does nothing. apex no longer reads apex-machines.json; its server, providers and environments go under machines. |
| `machines.server.url` | unset | string | Global | Experimental. The OpenCode server's HTTP address the machines use. Empty: the address apex already has. Global or personal only. |
| `machines.server.password` | unset | union | Global | Experimental. The server password: a literal, { "env": "NAME" }, { "file": "PATH" } or { "cred": "NAME" } (a stored credential). Global or personal only. |
| `machines.server.linkUrl` | unset | string | Global | Experimental. The WebSocket address a provider's machine dials when it differs from the server's address (a tunnel). Global or personal only. |
| `machines.providers` | `{}` | record | Global | Experimental. Provider name -> its steps create, connect, suspend and destroy (commands or HTTP requests) and vars. Global or personal only. |
| `machines.environments` | `{}` | record | Global | Experimental. Machine name -> its provider and vars. Global or personal only. |
| `machines.worker` | unset | union | Global | Experimental. The worker file a machine receives: { "path": P } or { "url", "sha256", "version" }. Empty: the worker bundled with apex. Global or personal only. |
| `machines.door.enabled` | `false` | boolean | Global | Experimental, off. Serves the worker and join strings to machines that cannot reach this computer. Global or personal only. |
| `machines.door.host` | unset | string | Global | Experimental. The address the door listens on, in plain HTTP with no TLS. Empty: 127.0.0.1. Global or personal only. |
| `machines.door.port` | unset | 1…65535 | Global | Experimental. The port the door listens on. Empty: chosen by the door. Global or personal only. |
| `machines.door.publicUrl` | unset | string | Global | Experimental. The public address machines reach the door at: http or https, origin only (no path, query or fragment). Empty: the daemon's tunnel. Global or personal only. |
| `machines.door.open` | `false` | boolean | Global | Experimental, off. Lets any host join without a token; while it is on, fixed names are refused. Global or personal only. |
| `machines.door.fixed` | `"names"` | `names`, `any`, `off` | Global | Experimental. Which machines the door may hand a join string to: names (only machines.door.fixedNames), any, or off. Global or personal only. |
| `machines.door.fixedNames` | `[]` | array | Global | Experimental. Machines the door may hand a join string to when fixed is names. Never a machine that receives secrets or one a provider manages. Global or personal only. |
| `machines.door.tokenInQuery` | `true` | boolean | Global | Experimental. Accepts the door token in the URL query as well as in the header; off: the header only. Global or personal only. |
| `machines.confirmDestroy` | `true` | boolean | Global | Experimental. Ask the person before an agent destroys a machine (its disk is deleted). Turn off only if you accept destroys without asking. Global or personal only. |

### Per-agent prompts and requests (`agents`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `agents` | `{}` | record | Any | Extra text added at the end of each agent's prompt, as a JSON object keyed by agent name (promptAppend). It does not set models. |

### Repository settings trust (`projectConfig`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `projectConfig.trust` | `"ask"` | `ask`, `always` | Global | Always: apex uses the apex settings a repository carries. Ask: it ignores them until you accept them in a form, and asks again if they change. |
| `projectConfig.accepted` | unset | string | Global | Fingerprint of the repository settings you accepted. apex writes it; leave it alone. |
| `projectConfig.rejected` | unset | string | Global | Fingerprint of the repository settings you rejected. apex writes it; leave it alone. |

### Browser (deprecated) (`browser`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `browser.mode` | `"auto"` | `in-app`, `external`, `auto` | Any | Only with the browser module on. In-app: apex never attaches a browser. External: attaches your Chromium when asked. Auto: waits to be asked, then acts as external. |
| `browser.cdpUrl` | `"auto"` | string | Global | Only used with the browser module on. Where to find Chromium's remote-debugging port: auto, a port such as 9222, or a ws:// or wss:// address. |
| `browser.profile` | empty | string | Any | Only used with the browser module on. Chromium profile folder to take the debugging port from; it wins over the address. Empty uses the address. |
| `browser.connectTimeoutMs` | `90000` | 0… | Any | Only used with the browser module on. Milliseconds to wait for each connection attempt to the browser. |
| `browser.reconnectSeconds` | `15` | 0… | Any | Only used with the browser module on. Seconds to wait before attaching the browser again after it was lost; 0 means at once. |
| `browser.headers` | `{}` | record | Global | Only used with the browser module on. Extra headers sent when connecting to a remote browser behind a proxy. Values are references; never shown. |
| `browser.caFile` | empty | string | Global | Only used with the browser module on and a wss:// address. Certificate file of the authority that signed the proxy's certificate; empty uses the system's. |
| `browser.insecureSkipVerify` | `false` | boolean | Global | Only with the browser module on and a wss:// address. Turns off the certificate check, so anyone could pose as the browser; for a quick test only. |

### Modules (switches) (`modules`)

| Key | Default | Values | Scope | What it does |
| --- | --- | --- | --- | --- |
| `modules.redact` | on | boolean | Global | Hides secrets from the model: they become markers, restored when a tool needs them. The saved conversation keeps originals unless source redaction is on. |
| `modules.cred` | on | boolean | Global | Keeps passwords and tokens in a KeePass file the agent can use without seeing them. The file itself must be turned on in the credentials settings. |
| `modules.extras` | on | boolean | Global | Adds the extra MCP tool servers you configure to OpenCode. |
| `modules.agentRequest` | on | boolean | Any | Sends the headers and body you set per agent to the model provider. |
| `modules.swarm` | on | boolean | Any | An orchestrator plus helper agents, each on the model of its tier. |
| `modules.idleCompact` | on | boolean | Any | Summarises a session left idle for the time you set, to keep its context small. Each summary costs one model call. |
| `modules.memorySync` | off | boolean | Global | Copies your memory wiki to a git repository you choose and back, so several machines share it. Needs the repository set in the memory sync settings. |
| `modules.hexTuning` | off | boolean | Any | Retired: does nothing. apex no longer tunes Hex; the words Hex learned stay in Hex. |
| `modules.plan` | on | boolean | Any | Keeps a task list for multi-step work and checks it as the agent goes. |
| `modules.ui` | on | boolean | Any | Turns on apex's windows and forms in OpenCode: this settings page, the decision and credential forms and the live shell output. |
| `modules.events` | on | boolean | Global | Lets programs outside OpenCode send events to apex, wake agents and run OpenCode tools without a model. Automations and the plan link need it on. |
| `modules.advisor` | on | boolean | Global | A model reviews each permission request and, unless advisor.decisive is off, answers allow or deny for you. It also hosts apex's memory tools. |
| `modules.guard` | on | boolean | Global | Applies allow, deny and ask rules per agent to tool calls: apex's built-in ones plus any you add. In report mode it only records. |
| `modules.browser` | off | boolean | Global | Lets OpenCode's browser tools use a headless or remote Chromium. To use your own browser, use OpenCode's browse instead. |
| `modules.tempAccess` | on | boolean | Global | Lets agents use OpenCode's temporary folder without asking. |
| `modules.endpoints` | on | boolean | Global | Lets agents publish local ports and webhook addresses on public Internet URLs (through OpenTunnel), using a background helper process. |
| `modules.automations` | off | boolean | Global | Off by default since 2.5. Lets apex events trigger OpenCode automations and shows the plan and workbench views in the chat. |
| `modules.machines` | on | boolean | Global | Experimental, on by default. Lets agents manage remote machines. apex turns on OpenCode's machines flag when nothing else sets it; false turns it off. |

<!-- all-settings:end -->

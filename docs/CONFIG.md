# Configuring apex

> **OpenCode V2 only (2.1 or newer).** apex is built on the OpenCode V2 plugin API
> (`@opencode/plugin`). It does not load in OpenCode V1.

This page covers where apex's settings live, which source wins when several define the
same key, and the details that trip people up: environment variables, comments, merge
rules and prompt template files. Every key, with its default, is listed in the annotated
template [`opencode-apex.jsonc`](../opencode-apex.jsonc).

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
3. **`apex.jsonc` files** (2.4.15): `<project>/.opencode/apex.jsonc` (the repository's) and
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

### Repository trust (opt-in)

A repository's files are untrusted input. In 2.4.x the default keeps today's behaviour: a repository's
non-sensitive apex settings count. To change that, set in the global config or the personal file:

```jsonc
{ "projectConfig": { "trust": "ask" } }   // "always" (default) or "ask"; never from a repository
```

With `ask`, the first time a repository brings apex settings the person gets a form that lists the **keys**
it sets (values shown escaped and cut, risky keys flagged, the ones a repository may not set named
separately) with *reject* and *accept*. Until accepted, the layer does not count. The answer is saved in the
personal file together with a hash of the repository's apex settings (`projectConfig.accepted` / `rejected`);
if the settings change, apex asks again. It never waits for the answer: startup and turns go on without the
layer, and a run with nobody to answer (headless) counts as not accepted. Limits: an accepted answer applies at the
next apex load (restart OpenCode, or `POST /api/location/reload`); with `ask`, options that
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

0. the personal project file `<global dir>/project/<id>/apex.jsonc` (2.4.15; it wins over the rest of this list);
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
| `modules.redact`, `redact` | turns redaction off or changes what is hidden from the model |
| `modules.cred`, `cred` | turns off the credential store or changes its secrets and minimum length |
| `cred.mobile.allowTyped` | retired in 2.4: accepted and ignored, with one warning at load (typing a secret on the phone is gone; see [CRED.md](CRED.md#opencode-mobile-app)). The `cred` block stays global-only |
| `modules.guard`, `guard` | turns the guard off or changes its allow, deny and ask rules |
| `modules.advisor`, `advisor` | turns the permission advisor off or changes its decisions and auto-apply |
| `modules.tempAccess` | turns off the temp-directory rule |
| `modules.endpoints`, `modules.automations` | exposes tunnels, webhooks and event automations |
| `modules.events`, `events.server` | exposes the event and callback endpoint and its public URL |
| `events.tools` | lets external callers run OpenCode tools (RPC `tools.run`) |
| `modules.extras`, `extras` | injects MCP servers and their environment into OpenCode |
| `modules.browser`, `browser.cdpUrl`, `browser.headers`, `browser.caFile`, `browser.insecureSkipVerify` | connects to a browser, with its headers and TLS trust |
| `grants` | dynamic permissions: pre-approved rules, profile and grant sources |
| `swarm.autoAllow`, `swarm.safeDefaults`, `swarm.fallbackProviders` | auto-allows agent actions and pre-approves replacement providers |
| `swarm.stateFile` | chooses the file apex writes its swarm and advisor state to |
| `swarm.fanout` (whole block) | lets Code Mode scripts start swarm subagents, generations and workers (`apex_agent`, `apex_llm`, `apex_worker`): it spends money and widens what runs |
| `tour.demos` | gates the signed webhook demo that sends a request |
| `maintenance.stuck` (whole block) | the stuck-agent watcher: its mode, standalone switch, unattended gate, caps and thresholds, for roots and for swarm children (the keys in the workbench table below) |
| `notifications.quietAgents` | which agents' sessions send no push |
| `workbench.autonomy`, `workbench.unattendedDailyCap`, `workbench.watchDays` | how far changes apply without the person, and how long they are watched |
| `voice.stt.engine`, `voice.stt.credential`, `voice.tts.engine`, `voice.tts.model`, `voice.tts.fallback` | which speech engine receives the audio or text, and which ones take over when it fails |
| `voice.tts.piper.command`, `voice.tts.piper.voices` | which program apex runs for Piper and which voice files it reads |
| `usage.dbPath` | which database the usage store opens |

`projectConfig` (the trust gate) is sensitive too. Set these in the global `opencode.json` or in the personal file.

#### Keys that are not sensitive but a hostile repository could abuse

Not marked in 2.4.15 because marking would change what a 2.4.14 repository setup does; they are flagged in the trust form and listed for 2.5: `events.subscriptions` (prompt template files and wake-up text chosen by the repository), `agents.<id>.promptAppend`, `swarm.house`, `swarm.tiers`, `swarm.agents`, `modules.swarm`, `modules.idleCompact` and `idleCompact.*` (spends model calls), `modules.agentRequest`, `modules.ui`, `workbench.enabled`, `voice.enabled`, `tour.model`. With `projectConfig.trust: "ask"` none of them applies before you accept.

### How sources are merged

- Objects are merged key by key, recursively.
- **Arrays are replaced, not concatenated.** A `bundles` or `patterns` list in a
  higher-priority source replaces the whole list from a lower one.
- A key that is absent (or `undefined`) never erases a value from a lower source.

## Turning modules on and off

Each module has exactly one switch, under `modules`:

```jsonc
"modules": { "redact": true, "cred": true, "extras": true, "agentRequest": false, "swarm": true, "idleCompact": false, "memorySync": false, "events": true, "advisor": true, "guard": true, "browser": false, "tempAccess": true, "endpoints": true, "automations": true }
```

| Module | Default when the key is omitted |
| --- | --- |
| `redact` | on |
| `cred` | on |
| `extras` | on (adds nothing unless a preset is on or `extras.mcp` has entries, see [EXTRAS.md](EXTRAS.md)) |
| `agentRequest` | **off** (sends `agents.<x>.request` headers and body, which OpenCode 2.x drops, see [AGENT-REQUEST.md](AGENT-REQUEST.md)) |
| `idleCompact` | **off** (compacts idle top-level sessions, see [Idle compact](#idle-compact)) |
| `memorySync` | **off** (keeps the wiki in a git repo shared with other machines; needs `memorySync.repo`, sensitive key, see [MEMORY-SYNC.md](MEMORY-SYNC.md)) |
| `plan` | **on** since 2.0; `false` turns it off (task list kept by code from the swarm's delegations, see [Plan](#plan)) |
| `ui` | **off** (text, the `apex-ui` RPC namespace and OpenCode forms for decisions, see [UI](#ui)) |
| `swarm` | **on** since 1.6.0; `false` turns it off (build as orchestrator plus specialist subagents with model tiers, see [SWARM.md](SWARM.md)) |
| `events` | on |
| `advisor` | on |
| `guard` | **on** since 2.0.1, in `enforce` mode since 2.1: with no rules of yours only the built-in advisor and librarian rules act. `"guard": false` turns it off; `guard.mode: "report"` only records each decision and changes none (rules that are wrong can block the agent under `enforce`) |
| `browser` | **off** since 0.3.0 (deprecated: use OpenCode's [browse](https://opencode.ai/product/browse)) |
| `tempAccess` | on |
| `grants` | on: top-level block, not a module flag (see below) |
| `endpoints` | on (the daemon starts only when an `apex_webhook` / `apex_tunnel` tool is used, see [ENDPOINTS.md](ENDPOINTS.md)) |
| `automations` | on when `events` and `endpoints` are on: adds the MCP server `apex` whose `apex.event` triggers OpenCode automations. The daemon starts on first use, not on load (see [EVENTS.md](EVENTS.md#automations-apexevent-as-a-trigger-opencode--241)) |

`grants` (`core/grants.ts`) makes apex remember what you allow with "once" and what the advisor allows, as narrow grants applied in `permission.evaluate` (ask → allow). Defaults: `{ "enabled": true, "fromUser": true, "fromAdvisor": true, "ttlDays": 14, "maxPerProject": 200, "profile": "safe", "profileTests": false }`. `ttlDays` is sliding (each use extends it); `0` means no expiry. Only `shell`, `external_directory`, `webfetch` and `read`/`edit`/`write`/`patch` can be granted: shell as the exact command or `<cmd> *` for plain read-only commands with simple arguments, external_directory as the project root (never the session directory or a parent of it), file tools as the exact file (`FILE_GRANT_SCOPE` in `core/grants.ts` switches them to the project root), webfetch as the URL's origin, or the exact URL when the host is `localhost`, private, `*.internal` or an IP literal. Destructive commands, commands with quotes, `$`, `*` or shell wrappers, secret-looking names and any other action are never granted; a deny, an `ask` forced by a guard rule or a parallel-session brake, and a command with `metadata.reason` are never turned into allow. "Always" creates the same narrow grants as "once"; then apex removes, in the background, from the rules OpenCode saved in that answer (and that belong to this project) only the `shell` and `external_directory` ones apex would not grant as they are: a bare `*`, a shell pattern apex would derive differently (`rm *`, `sed *`, `sort *`, `find *`, `curl *`…), an `external_directory` folder that apex would not derive (`/*`, `/workspace/*`), or one that contains or is the session directory (`/workspace/x` saved as `/workspace/*` is removed), and logs which ones it took out (plugin log only: no message reaches you). Every other action (MCP, file tools, webfetch, task…) is kept: that is the person's explicit choice. Rules that were not saved by that answer are never touched. Rejecting creates nothing. `/apex-grants` lists them, `/apex-grants revoke <id>` removes one and `/apex-grants clear` removes all for the project; no model tool creates or deletes grants. A folder where writing means running code is never granted, whether as a root, as a covered resource, or under a broader root: Claude Code's config and install (`~/.claude`, `$CLAUDE_CONFIG_DIR`, `~/.local/share/claude`, `~/.local/bin`), autostart and git config, the package managers' and runtimes' homes (npm, bun, cargo, rustup, nvm, deno, pyenv, `~/.local/lib`), the whole cache (also `$XDG_CACHE_HOME`), and the system trees (`/usr`, `/bin`, `/sbin`, `/lib*`, `/opt`, `/boot`, `/var/lib`, `/var/spool/cron`, `/etc`). `/srv` and `/data` are not blocked as a whole.

**Safe profile (`grants.profile`, default `"safe"`; `"off"` disables it).** Before a request reaches the advisor or you, the plugin lets through, without asking: read-only shell (`<cmd> *` with simple arguments, the same classification as the grants) whose path arguments stay inside the project root (relative paths resolve against the session directory; `~`, `$`, `/proc`, `/sys`, `/dev`, `.git` and sensitive folders are refused; `cd` without arguments is refused), and read-only git subcommands only when the repo's `.git/config`, `.gitattributes` or `.git/info/attributes` contain no `fsmonitor`, `external`, `textconv`, `filter.`, `pager` or `command` (case-insensitive). The project's tests are **not** in the default profile: `grants.profileTests: true` (opt-in, default `false`) lets the exact forms `npm test`, `npm run test`, `bun test`, `bun run test`, `pnpm test`, `yarn test`, `pytest`, `go test ./...`, `cargo test` pass without prior approval, with no tracking of edits to test definitions. The profile never covers a command with `metadata.reason`, a forced ask, a sub-agent of the advisor or memory copies, and it does not save what it allows as grants. `grants.allow` extends the profile with `{ "action", "pattern" }` entries, validated with the same rules as the grants (a bare `*`, destructive or sensitive rules, and folders apex would not grant are ignored with a log line; webfetch accepts `https://host/*` for public hosts or an exact URL). `grants.allow` and `grants.profileTests` are sensitive keys: they count only from the trusted global sources (see "Sensitive keys" above), never from the inline options or the project's `.opencode/opencode-apex.jsonc`, which the agent can write. A project-local `opencode.json` is not separated from the inline options: an agent that can write it can already change OpenCode's own permissions, which is outside apex's scope. What reaches the advisor is decided by `advisor.actions`, as before.

**Counter (`/apex-grants stats`).** Per project and day (30 days kept): `profile`, `grants`, `advisor` (requests not covered by a grant or the profile that the advisor resolved without reaching you), `you` (requests that reached you), and the answers "once", "always" and "reject" (the labels of the prompt). The last column is the share that never reached you. Counts are flushed at most once a minute, and at shutdown. A flush tries the store lock once and never waits: if it is busy the flush is skipped and the counts stay pending for the next one. A failed attempt also counts as the flush, so it is not retried on every request.

The swarm's options are in [SWARM.md](SWARM.md). Three of them concern quota: `swarm.quotaCooldownMinutes` (default 60) sets how long a provider that ran out of quota or balance stays out of the swarm; `swarm.fallbackProviders` (default `[]`) lists the providers `build` may pick as replacements without asking; `swarm.resumeOnQuota` (default `true`) resumes the root `build` or `plan` session on its new model when its provider runs out. `swarm.autoAllow` (default `true`) lets each role's policy lift harmless calls from `ask` to `allow`; set it to `false` to only tighten (see [SWARM.md § Permissions](SWARM.md#permissions)). `swarm.strictLanes` (default `false`) takes the web from `oracle` and limits the `git-ops` shell to `git`, `gh`, package-registry queries and inspection. `swarm.safeDefaults` (default `false`, global config only; on by default in 2.5.0) ships the permissions a careful person tunes by hand: external directories, destructive shell commands (a download piped into an interpreter included) and MCP tools that write ask, and it fills in `swarm.strictLanes: true` and the advisor's `timeoutMs` 45000, `conversationMessages` 5 and `actions` for the keys you did not set. Your own explicit rules win; details in [SWARM.md § Safe defaults](SWARM.md#safe-defaults-swarmsafedefaults-opt-in-in-248). `swarm.compactionAgent` (default `false`) runs OpenCode's `compaction` agent on the `fast` tier when you gave it no model ([SWARM.md](SWARM.md#the-compaction-agent-swarmcompactionagent-opt-in)). `swarm.explore` (`{ "enabled": false, "rate": 0.05 }`) sends a share of `low` delegations to the next candidate model, to measure it; off by default. `swarm.fanout` (opt-in, global config only, 2.4.13) lets Code Mode scripts fan work out to swarm subagents: `enabled` (default `false`), `maxConcurrent` (4), `maxPerHour` (30), `deadlineMinutes` (15), `overflow` (`queue` or `fail`), `llm.enabled`/`llm.maxPerHour` (60), `workers.enabled`/`workers.idleMinutes` (10); see [SWARM.md § Fan-out](SWARM.md#fan-out-from-code-mode-swarmfanout-opt-in-in-2413). Case cards and the `/apex-swarm stats` figures cost no model tokens.

There is no `<module>.enabled` key. A legacy `events.enabled` is ignored and logs a
warning. So does `events.listener`: the HTTP listener was removed in 0.2.0, see
[EVENTS.md](EVENTS.md).

## Wake notes

- `notes.ephemeral` (default `true`): a wake note apex sends (`idle` or wake-suffix `now` mode) and its turn leave the model context once the turn is over. Memory notes are already saved by then. The person does not see them either: they have no description, so Desktop and the TUI paint nothing. `false` keeps them in context, as in 1.6.0.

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

Used by `events.subscriptions[].promptTemplateFile` and `advisor.promptTemplateFile`. A
template is the text sent to the agent, with placeholders such as `{{payload.x}}` (events)
or `{{requestID}}` (advisor).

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

With `modules.plan` on (the default since 2.0), a multi-step task gets a task list that apex keeps by code, so the
model spends no turns maintaining it. Design: [docs/design/PLAN.md](design/PLAN.md).

```jsonc
"modules": { "plan": true },
"plan": { "minSteps": 3, "closeCheck": true, "dependencies": "warn", "recite": "after-compaction", "projectDir": true, "reminderEvery": 6 }
```

- `recite` (default `"after-compaction"`): `"always"` or `"after-compaction"` adds the plan to the end of each model request
  of the root session, as a block of at most 10 lines (goal, open steps). It is redacted first (also with `modules.redact` off) and never stored
  in the conversation. `"after-compaction"` adds it only after a compaction, until the plan closes. `"off"` turns it off.
  Measurement counters are in `apex-stats.json` (module `plan`). After any compaction the same block also carries one note
  (`core/open-work.ts`) that lists the session's own subagents and background jobs still running (OpenCode
  `GET /api/experimental/job`), so the model does not forget them; it lasts for the turn that follows the compaction, is added to
  the block even without an open plan, and is nothing when none are open. With `recite: "off"` there is no note.
- `reminderEvery` (integer ≥ 0, default `6`): a root session with an open plan and no subagent delegation is reminded
  to update the plan every N root turns; the note rides the next turn, never wakes the model. `0` = never.

- 2.4.12 keys, all off by default (a 2.4.11 config behaves the same, and the prompts do not change while they are off):
  - `checks` (default `false`, **global config only**: it runs commands). A step may carry `files` and `check`, a shell command that proves it done. At the end of the turn apex runs the checks of the steps whose files were edited or that were marked done, without the model: pass → verified; fail → the step reopens with the last lines of the output (redacted) in the recitation, and the agent is woken once. A check goes through the same permission path as a shell command the agent runs itself, under the rules of the agent that wrote it; a check that those rules deny or would ask about is not run (the step says why). It comes only from the plan the agent wrote, never from a project file. One at a time per session, never while the session runs again, killed with its children at the timeout, and a failing check is not rerun until a file of the step changes.
  - `checkTimeoutSec` (5–600, default `120`, global config only): how long a check may run.
  - `progress` (default `false`): an edit (`write`, `edit`, `patch`) on a pending step's `files` moves it to in progress.
  - `todoAlias` (default `false`): registers a `todowrite` tool (OpenCode's input shape) that keeps the plan, so models that know `todowrite` use it and OpenCode's own sidebar shows the list. Not registered when OpenCode's own is on (`experimental.todo`): one log line says so. Mapping in [PLAN.md](design/PLAN.md#todowrite-alias-2412).
  - `bar` (default `false`): apex's Plan bar in the TUI sidebar (goal, steps with state, `verified`, `NEEDS`, ready steps, elapsed time). Needs `modules.ui`; it draws nothing while the session has no plan, and refreshes on the `plan.updated` event.
- The agent registers the list once with `apex_plan_set` (goal + steps with their specialist). With the swarm on, the
  orchestrator's prompt tells it to.
- Delegations start with `[step N]`; apex reads it on the `subagent` call and moves the step `pending → in-progress →
  delivered` (or `failed`, or `blocked` with the `NEEDS` kind) from the child session's events. `apex_plan_update` is only
  for changing the plan itself. `apex_plan_get` and `/apex-plan` show it. `/apex-plan`'s output is queued without
  waking the agent, so it appears at the next turn.
- `minSteps` (default `3`): the prompt asks for a list from this many steps. `closeCheck` (default `true`): when the
  root goes idle with steps unfinished, one note says which; the list closes itself once every step is done.
- `projectDir` (default `true`): Plan mode's plan files also go in the project. The `plan` agent gets an `edit` allow on `.opencode/plan/*` of the project (after OpenCode's own rules), its Plan-mode text names both the project folder and HOME's as the default, and the plan board follows the `.md` Plan writes in either folder (`core/plan-path.ts`). `false` keeps OpenCode's behaviour.
- State: `<XDG_STATE_HOME>/opencode/apex/sessions/<root session id>.json`, keyed by the ROOT session so it survives
  compaction, restarts and `session.move`. Writes are locked across processes.

## UI

With `modules.ui` on (design: `docs/design/UI.md`, phases 1–2):

- `/apex-plan-approve` opens an OpenCode form (a multiselect) with the pending steps of the root's plan, all ticked.
  Unticked steps become `skipped`; the others are not touched. The result is left in the session as a note that does
  not wake the agent. A pending form does not block the agent; cancelling it leaves the plan as it was.
- Answers are applied once. The form state lives in the root's registry record, so a reply that reaches several
  processes, or one that arrives while apex was down, is applied only once (apex reconciles pending forms at startup).
- `ui.forms` (default `true`): `false` makes `/apex-plan-approve` answer in text only (`/apex-plan` still works).
- `ui.clashForm` (default `true`): a single-choice form (continue / wait / show their card) when two sessions write
  the same resource at once. The answer goes back to the asking session as a next-turn note.
- `ui.breakerForm` (default `true`): a form when the advisor's circuit breaker opens (wait / next model / advisor off
  for this session). Both forms need `modules.ui` and `ui.forms`; neither blocks the agent, and an unanswered form
  changes nothing.
- RPC namespace `apex-ui` (`POST <server>/api/rpc/apex-ui/<method>?location[directory]=<dir>`, read only):
  `shell.list` / `shell.read` (live output of shell commands, [LIVE-OUTPUT.md](LIVE-OUTPUT.md));
  `plan.get` `{ sessionID }` → `{ rootID, plan }`; `plan.view` `{ sessionID }` → `{ rootID, plan }` (the plan ready to show: steps with `depth`, `waitingOn`, `progress`, `markdown`); `forms.pending` `{ sessionID }` → `{ rootID, forms }`.
- Event `plan.updated` `{ rootID, version }` after each commit of a plan (live only; ask `plan.view` for the state). The TUI's `/plan` and footer use it, see [README](../README.md#tui-plan).
  It is a separate namespace from `apex` for now, so the methods are not under `/api/rpc/apex/`.

```jsonc
"modules": { "ui": true },
"ui": { "forms": true }
```

## Tour

`/apex-tour` walks you through apex in your own environment: your figures (`apex_stats`), live demos of redaction, the
advisor and the swarm, an optional webhook demo, and what changed in 2.0. `/apex-tour <step>` teaches one step
(`redact`, `news`, `stats`). The demos use only a fake secret in OpenCode's temporary directory and a no-op tool
whose permission goes to the advisor.

```jsonc
"tour": { "notice": true, "demos": { "webhook": "ask", "cred": "ask" }, "model": "tier:fast" }
```

- `notice` (default `true`): after installing or updating, apex writes one line to the plugin log (`[apex.tour]`) in
  the first idle root session. It logs once per machine and version; no message reaches the session. `false` turns
  it off. The `/apex-tour` command still works and gives the same news on request.
- `demos.webhook` (default `"ask"`): `"off"` blocks the webhook demo (`apex_tour_webhook`). With `"ask"` the tour asks
  for consent before creating the 5-minute public URL.
- `demos.cred`: **inert.** The credentials step is only explained; there is no demo tool.
- `model`: **inert.** The tour runs in the current session, with that session's model (no separate session).
- The figures are kept in `<XDG_STATE_HOME>/opencode/apex-stats.json`: counts and names only, never content. Nothing is
  sent anywhere.

## Advisor model, failover and activity

The advisor's keys (`advisor.model`, `advisor.failover`, `advisor.feed.maxPermissionChars`)
are described in [ADVISOR.md](ADVISOR.md#model-choice-and-failover). In short:

- `advisor.model` accepts `"providerID/modelID"`, `"tier:fast"` or a list of candidates. The
  quota blocks it causes are written to the shared state file (`apex-swarm.json` in the state
  directory, the same one the swarm uses).
- `advisor.failover.breakerAfterFailures` (3) and `breakerMinutes` (10) set the circuit breaker.
- `advisor.silentSentinel` (`true`) makes the silent notes in sessions of the ACP bridge ask for a
  single U+200B character as the only output, instead of «no text». Claude Code then does not ask
  for a visible reply after a turn that ended with a tool and no text, so the model writes no
  filler line; apex drops text blocks that hold only invisible characters. `false` keeps the notes
  as they were. Only the ACP bridge (`acpbridge` package) is affected.
- `advisor.feed.maxPermissionChars` (1500) caps the recent activity attached to each permission;
  `advisor.feed.maxChars` (12000) caps the one attached to background reviews; and
  `advisor.feed.maxActivityChars` (4000) is a hard cap on the new activity of every request to the
  advisor. The lowest of the caps applies. Only what is new since the last request to the same
  advisor session goes out, most recent first; older items are marked `… +N earlier`. The learning
  pass is not an advisor request: it reads up to `advisor.feed.maxChars` of the new transcript.
- `advisor.related` (enabled, conflictWindowMinutes, activeWindowMinutes, similarity, maxResults,
  groups, extractors), `advisor.hints` (enabled, minIntervalMinutes, maxPerSession) and
  `advisor.ask.timeoutMs`: see [ADVISOR.md](ADVISOR.md#related-sessions-and-clashes). Since 2.2 `advisor.hints`
  governs a narrower review (a clash with another session, or a plan slip); `hints.manyCallsThreshold` is accepted,
  ignored and logged once as deprecated (removed in 3.0). Hints arrive as `[apex · recall]`; when recall cannot
  deliver they go out as 2.1 silent notes. See [ADVISOR.md](ADVISOR.md#hints-and-recall).
- The advisor uses `swarm.quotaCooldownMinutes` and `swarm.stateFile` too, so one quota block
  applies to both.
- `advisor.learn` (enabled, afterIdleMinutes, minUserTurns, minToolCalls) and
  `advisor.librarian.model` (`tier:fast` by default): see [ADVISOR.md](ADVISOR.md#learning).
- `advisor.librarian.rotateAfterPasses` (20; 0 = never): after this many learning passes the librarian
  gets a fresh session, so its context does not grow without bound. The count is stored with the
  session ID. Rotation never happens during a consolidation pass.
- `advisor.learn.autoApply` (`"quoted"` by default; global configuration only): what learning writes to the
  wiki without approval, when `advisor.learn.wiki.apply` is on and the scanner raises no warning. `"off"`:
  nothing, everything goes to `/learn-pending`. `"quoted"`: lessons and corrections with target `log` that
  quote you. `"wiki"` (opt-in): also entities and `skill.suggest`, vouched by an `[agent]` or `[tool]` line too,
  at most 10 such writes a day, with the directive warning as an extra gate; it also writes everything `"quoted"`
  would. Skills are never written automatically. The old booleans still work: `true` is `"quoted"`, `false` is
  `"off"`; the settings page shows a legacy boolean as the level it loads as. Every write records its source and
  `/learn-rollback` undoes it (when later writes sit on an entity page, only that proposal's bullet is removed);
  details in [ADVISOR.md](ADVISOR.md#learning).
- `advisor.learn.recall` (global configuration only; **on by default, adds tokens**): wiki entries sent to the agent as
  one synthetic message per turn, with no model call. `enabled` (`true`), `maxItems` (3; 0 to 10; entries and hints
  together), `maxChars` (1200; 200 to 4000, per turn), `maxSessionChars` (8000, per root session until it is compacted),
  `sessions` (`"root"` by default; `"all"` also covers subagent sessions). Roughly 300 tokens per turn at the defaults,
  and nothing when no entry matches. `enabled: false` removes the hook and the one-line pointer in the build and plan
  prompts; the pointer is also left out when recall cannot deliver (`maxItems: 0`). Recall does not depend on `modules.redact`: with the module off its text still goes through the redactor first. An entry
  whose only scanner warning is an external URL is sent with the URL replaced by its host (`‹host›`) unless it names a
  secret or the masked text still reads as an order (override or weakening wording). The prompt hook is bounded at
  1500 ms: a recall that times out is skipped for
  that prompt. Details: [ADVISOR.md](ADVISOR.md#hints-and-recall).
- `advisor.learn.nudge` (`enabled: false` by default): the memory nudge. When on, it fires after
  `maxTurns` (60) turns or `maxToolCalls` (400) tool calls without a memory write, at most once per
  `cooldownMinutes` (240). The note is model-only: the person gets no copy, so `hidden` has no effect since 2026-12-20 (5f8431c).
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

With `modules.idleCompact` on, a top-level session that has been idle for `idleCompact.afterMinutes` is compacted once,
while the 1 h prompt cache is still alive (through `claude-acp` it lasts about an hour). It only compacts; it does not
warm the cache.

```jsonc
"modules": { "idleCompact": true },
"idleCompact": { "afterMinutes": 50, "minContextTokens": 20000 }
```

- `afterMinutes` (default `50`, fractions allowed): idle time before compacting.
- `minContextTokens` (optional): skip smaller contexts. The size is input + cache read + cache write + output of the last completed assistant message. If it can't be read, the session is compacted anyway.

The timer starts when the session goes idle and resets on any new activity. It skips subagents, archived and deleted
sessions and sessions already compacted since their last turn. Each decision is one `[apex.idle-compact]` log line.

### Hold mode: prepare while idle, apply only if it is worth it

`idleCompact.mode` is `"eager"` by default: everything above, byte for byte as in 2.4.8. With `"hold"`, apex does not compact
after N idle minutes. Shortly before the provider's prompt cache expires it **prepares** the summary and **holds** it; the
session does not change. If you come back while the cache is warm, the summary is thrown away and nothing happened. If you
come back when the cache is cold, the summary is applied before your message is processed, so its first step does not resend
the whole history (and you pay one summary that was already written, at cache-read prices).

```jsonc
"modules": { "idleCompact": true },
"idleCompact": { "mode": "hold", "minTokens": 100000, "applyOn": "resume", "maxSummariesPerDay": 6 }
```

| Key | Default | Meaning |
| --- | --- | --- |
| `mode` | `"eager"` | `"eager"`: compact after `afterMinutes` idle, always (`afterMinutes`, `minContextTokens`). `"hold"`: the rest of this table. |
| `minTokens` | `100000` | Hold only. Nothing is prepared for a context smaller than this (input + cache + output of the last completed response). |
| `cacheMinutes` | unset | Hold only. How long your provider keeps the prompt cache. Unset: the model's own `cache.ttl` from OpenCode's catalog, else 60. |
| `applyOn` | `"resume"` | Hold only. `"resume"`: apply when you come back with a cold cache. `"expiry"`: the fallback, apply when the cache expires whether or not you are back. |
| `maxSummariesPerDay` | `6` | Hold only. Summaries prepared per UTC day and process; each costs a model call over the whole context. `0` turns preparing off. |

**What is prepared, and when.** At 90 % of the cache life (54 min of 60) after the session went idle, for a root session
(not a subagent, helper or archived one) whose context has at least `minTokens` tokens, whose last response used the prompt cache, with the same model as its last response, and with
nothing pending: no running subagent, job or shell, no permission or form waiting. A copy of the session (a fork, same
model and agent, archived, marked `apexCompactFork`, never listed, allowed no tool, deleted when done) answers OpenCode's
own summary prompt (the template and rules of `compaction.ts`, copied; the update variant when the history already
starts with a compaction). One per idle period, `maxSummariesPerDay` a day, one instance per process. If learning is on, its dump
(`advisor.learn.beforeCompact`) runs first and never for longer than its `timeoutMinutes` nor into the last minute of the
cache; the compaction that follows skips its own dump.

**Cache life, and where it comes from.** OpenCode sends the model's `cache.ttl` (`"5m"`, `"1h"`, `"24h"`…) to the provider as
is (`packages/schema/src/provider.ts`, `CacheTTL`); apex reads it from `ctx.model.list()` (`settings.cache.ttl`, the provider's
setting already merged in). `cacheMinutes` overrides it. With neither, apex assumes 60 min, which is what OpenCode's own idle
compaction assumes without a signal and what Anthropic's 1 h cache gives. The default errs on the long side on purpose: the
summary is applied only once the cache is *surely* cold, so a too-long guess only delays applying it, while a too-short one
would compact (and lose detail) with the cache still warm. A cache life under 30 minutes (Anthropic's default 5 minutes
included) prepares nothing: a dump and a summary do not fit before it expires (the floor OpenCode's own idle compaction uses).
To use hold mode with Anthropic directly, give the model a one-hour `cache.ttl` in OpenCode's provider settings (OpenCode then asks for the 1 h cache), or set `idleCompact.cacheMinutes`.

**OpenCode's own `idle_compaction` flag.** OpenCode has an experimental flag that does the same inside the core (off unless
named: `OPENCODE_FLAGS=idle_compaction` or `experimental.idle_compaction: true`). When it is on, apex prepares nothing, so the
work is not done twice. The server only reports its UI flags, so apex repeats OpenCode's resolution for this one key: the
`OPENCODE_FLAGS` of the server process (the plugin runs inside it), then `experimental.idle_compaction` from `GET /api/config`
(`packages/core/src/flag/resolve.ts`). If neither can be read, apex cannot tell and prepares nothing, and says so once.

**How it is applied, and the order with your message.** OpenCode runs a `prompt` hook *before* it admits your message
(`SessionPrompt.prepare`, `packages/core/src/session/prompt.ts`; `Session.prompt` calls it ahead of `admission.admit`,
`session.ts`). When the cache is cold and a summary is held, that hook asks for a compaction with `delivery: "steer"`
(`ctx.session.compact`). The inbox is ordered by admission, and at every boundary OpenCode takes a steered compaction
*before any prompt*, "so their text stays verbatim after the checkpoint, not inside its summary" (`plan` in
`packages/core/src/session/inbox.ts`; `packages/core/src/session/runner/llm.ts` handles the control before `inbox.promote`).
So the compaction was admitted first and runs first; your message is promoted after it, as the first input of the new
context. The `compaction` hook (`SessionCompaction.result`, `packages/plugin/src/effect/session.ts`) then hands OpenCode the held
text and the model call is skipped. The same hook serves any other compaction of a session that holds a summary: OpenCode's automatic
one, or `/compact`. (This version has no way to give `/compact` extra instructions, so a compaction without them is the only kind.)
If the held summary no longer applies, or anything fails, nothing is handed over and OpenCode summarizes as usual.

**The boundary.** A held summary covers the messages up to the last one that existed when it was prepared (its id, the number
of messages before it, and a hash of all their ids are kept). It is applied only if the history up to that message is still
exactly that. Anything after it stays verbatim: the compaction's `keepID` is set to the first message after the boundary
(OpenCode rebuilds every message from `keepID` to the compaction marker as text beside the summary,
`history.ts` `withRecentText`), up to 40 messages or about 30k tokens; more than that and the summary is not used. With nothing
after the boundary (the usual cold resume, since your message is not admitted yet), OpenCode picks its own recent tail, which
lies inside the covered range.

**What discards a held summary** (each logs its reason and what it cost): you come back while the cache is warm; a revert; an edit or
any change before the boundary; another compaction (OpenCode's own included); a model change; the session archived, deleted, moved
or turned into a subagent; a failed compaction; a reply of the copy that is empty, much shorter than 300 characters, without at
least three of the template's headings, longer than half the history, with a tool call, or an error; messages that arrived while it was
written; text that cannot be redacted (no redaction engine: it is stored through the same redaction as any text apex stores, and only
in memory). Any doubt (something unreadable) discards.

**Reloads and restarts.** The held summary lives only in memory, in a process-wide cell (never on disk, so a secret in the summary is
never at rest anywhere the history is not). A plugin reload keeps it: the new instance can still hand it over, but it does not re-arm
a session that was already idle, so that idle period prepares nothing new. A server restart discards it; the cost is one summary.

**The fallback.** `applyOn: "expiry"` applies the held summary when the cache expires, whether or not you are back (one steered
compaction, no second model call). It exists in case your OpenCode orders the `prompt` hook differently from the sources above;
it never reads your message.

**Cost guard and counters.** At most one summary per idle period, `maxSummariesPerDay`, and a log line each time with the tokens it
cost (input, cache read, cache write, output) and whether it was used or discarded. The module's counters in the tour stats
(`idleCompact`): `prepared`, `used`, `discarded`, `fallback`, `summaryTokens`. The `cache read` figure in the "held" line tells you
whether the provider really shared the root's cache with the copy; if it is near 0, the copy paid full price.

**What was not verified live.** That a provider reads the root's cache from the copy (fork ids differ; the system prompt may carry
the session id); that the `prompt` hook of a real OpenCode runs before admission exactly as the sources say; that `ctx.session.compact`
inside the hook neither blocks nor deadlocks; that `OPENCODE_FLAGS` of the server is visible to the plugin; the real `cache.ttl` of your
provider in the catalog. How to check each: set `idleCompact.cacheMinutes` low in a throwaway project (31), let a session of 100k+ tokens idle for 28
minutes, read the `[apex.idle-compact]` lines in `opencode.log`, then send a message after 31 minutes and see the compaction marker
before it in the session.

## Shell commands: live output and early output

Since 2.4.11. Full guide: [LIVE-OUTPUT.md](LIVE-OUTPUT.md).

- `shell.unbuffer` (default `false`): adds `PYTHONUNBUFFERED=1` and `GIT_FLUSH=1` to the environment of every shell command, so
  programs that buffer when stdout is not a terminal show their output sooner. A variable already set is never changed.
- `shell.liveOutput.autoOpen` (default `false`): the Desktop window and the TUI open the Live output view when a command starts
  in the session you are looking at. The view itself (panel in Desktop, `/apex-live-output` in the TUI) is always available with
  `modules.ui`; it does not need `workbench.enabled`.
- Both are ordinary keys: a project file may set them (neither weakens a protection). They are read when the plugin loads.
- RPC `apex-ui`: `shell.list` and `shell.read`, event `shell.live` (see [LIVE-OUTPUT.md](LIVE-OUTPUT.md#reference-the-rpc)).

```jsonc
"modules": { "ui": true },
"shell": { "unbuffer": true, "liveOutput": { "autoOpen": false } }
```

## Workbench (experimental)

Everything here is experimental and inert until `workbench.enabled` is `true`. Guide: [WORKBENCH.md](WORKBENCH.md);
design: [design/WORKBENCH.md](design/WORKBENCH.md).

Keys marked **global config only** are sensitive (`SENSITIVE_CONFIG_PATHS` in `core/config.ts`): they count only from the
trusted global sources, never from the inline options or the project's `.opencode/opencode-apex.jsonc`. A value there is
ignored with a warning.

| Key | Default | Meaning |
| --- | --- | --- |
| `workbench.enabled` | `false` | The one switch of the workbench. Off: every `usage.*`, `maint.*`, `voice.*` and `plan.gantt` call answers `disabled`, and the daemon's `/workbench/*` routes answer 404. |
| `workbench.autonomy` | `"supervised"` | **Global config only.** `manual`: view only, nothing is applied. `supervised`: each change waits for the person. `unattended`: changes apply alone within each kind's ceiling (see [WORKBENCH.md](WORKBENCH.md#proposals)). |
| `workbench.unattendedDailyCap` | `3` | **Global config only.** Unattended applies allowed per day. `0` stops them. |
| `workbench.watchDays` | `7` | **Global config only.** Days an applied change stays under watch; a regression inside that window reverts it (automatically when unattended, proposed to the person when supervised). |
| `usage.dbPath` | `"auto"` | **Global config only.** OpenCode database that the daemon opens read-only. `"auto"` uses OpenCode's data directory. The daemon reads this value itself (the global config; the `APEX_USAGE_DB` environment variable of the daemon wins): a path in a request is ignored. |
| `usage.rollupMinutes` | `10` | Minutes between incremental usage rollups in the daemon. |
| `maintenance.stuck` (whole block) | | **Global config only.** Every key below is sensitive: a project file cannot change the mode, the gates, the caps or the thresholds. |
| `maintenance.stuck.mode` | `"shadow"` | **Global config only.** `off`: nothing. `shadow`: logs what it would do, no action. `supervised`: reports rung 6 and records rungs 1 to 3 as pending for the person. `unattended`: runs rungs 1 to 3 alone, only while the gate is open. |
| `maintenance.stuck.unattendedMinDetections` | `50` | **Global config only.** Reviewed shadow detections needed before the unattended gate can open. Minimum `1`: `0` is refused by the schema. |
| `maintenance.stuck.unattendedMaxFalsePositives` | `1` | **Global config only.** False positives allowed per `unattendedMinDetections` reviewed detections. |
| `maintenance.stuck.maxActionsPerHour` | `2` | **Global config only.** Ladder actions per session per hour. |
| `maintenance.stuck.busyWarnMin` / `busyActMin` | `10` / `20` | Minutes busy with no step or tool event before a warning / an interrupt candidate. |
| `maintenance.stuck.jobSilentMin` | `30` | Minutes a background job may run without a message from its child before a warning. |
| `maintenance.stuck.pendingMin` | `5` | Minutes a permission or form may stay pending before a notice. Never answered automatically. |
| `maintenance.stuck.drainMax` / `drainWindowMin` | `3` / `30` | Failures in the window on one session before the watcher stops and reports. |
| `maintenance.stuck.mcpRetrySec` | `60` | Seconds of MCP retries before a warning. |
| `maintenance.stuck.standalone` | `false` | **Global config only.** `false` (as in 2.4.6): the watcher also needs `workbench.enabled`. `true`: the mode alone decides, with the workbench off; the `maint.*` methods answer too. Alerts go to the log and the bus, and to the GUI if one is connected. |
| `maintenance.stuck.gate` | `"earned"` | **Global config only.** Which gate `unattended` mode needs for rungs 1 to 3. `earned` (2.4.6): `unattendedMinDetections` reviewed shadow detections with few false positives. `open`: acts from the first day, and closes itself when false positives pass `gateCloseAtFalsePositives` inside `gateWindowHours`. A closed gate is supervised: rungs 1 to 3 wait for the person as `pending` rows, one alert and one log line say so, and it stays closed across restarts until `maint.gate` reopens it. See [Swarm children](#swarm-children-the-stuck-watcher). |
| `maintenance.stuck.gateWindowHours` / `gateCloseAtFalsePositives` | `24` / `2` | **Global config only.** The open gate closes when this many of the watcher's own actions inside the window were false positives. One alone is noise (a person can stop a session for any reason); two inside a day is a pattern. |
| `maintenance.stuck.childBusyWarnMin` / `childBusyActMin` | `5` / `10` | **Global config only.** The busy rule for swarm children (a session with a parent): minutes with no event before a warning / before the child's own note. Half the root values: a child has no person watching it, and one stalled child stalls the whole plan. |
| `maintenance.stuck.childJobSilentMin` | `15` | **Global config only.** Minutes a busy child's background job may stay silent before a cancel is on the ladder (after the child's own note). A child that is idle keeps `jobSilentMin`: it is waiting on its own work. |
| `maintenance.stuck.childIdleMin` | `4` | **Global config only.** `idle-no-report`: minutes a child may sit idle after its run ended with no report in its parent's inbox. OpenCode delivers the report right after the run, so 4 minutes is generous for a slow server and short for a person. |
| `maintenance.stuck.postCompactionMin` | `5` | **Global config only.** `post-compaction-stall`: minutes after a compaction with no step, text or tool event. A compaction is followed by work within seconds; 5 minutes leaves room for a slow provider's first token. |
| `maintenance.stuck.orphanMin` | `10` | **Global config only.** `orphaned-children`: minutes an orchestrator may sit idle with a child's report unread, or with a stalled child its own note did not move. |
| `maintenance.stuck.childEscalateMin` | `8` | **Global config only.** Minutes between a child's own note and the next step (replaces `cooldownMin` for children). Long enough for a wake, a step and a report. |
| `maintenance.stuck.personQuietMin` | `5` | **Global config only.** A session the person wrote in this recently is never touched. |
| `maintenance.stuck.childMaxActionsPerHour` / `childMaxActionsPerHourAll` | `2` / `6` | **Global config only.** Ladder actions about one child per hour (its own rows, and `job-silent` rows on its job) / about all children together. Besides `maxActionsPerHour`, which counts per session. The second stops a storm: after a server hiccup every child looks idle at once. |
| `voice.enabled` | `false` | Turns the voice strip on (needs `workbench.enabled` too). |
| `voice.stt.engine` | `"none"` | **Global config only.** `none`: no dictation. `deepgram` or `openai-realtime` (OpenAI batch transcription): remote, opt-in, the clip leaves the machine. `local-whisper`: on the daemon, `whisper-base` q4, installed and downloaded on consent; the clip stays on the machine; accuracy is limited, above all in Spanish. See [WORKBENCH.md](WORKBENCH.md#local-speech). |
| `voice.stt.credential` | unset | **Global config only.** Name of the apex credential that holds the remote engine's key. The key itself is never in config. |
| `voice.stt.lang` | `"auto"` | Language hint for dictation. |
| `voice.tts.engine` | `"system"` | **Global config only.** `system`: the operating system voice, no network. `none`: read-aloud off. `piper`: Piper on this machine, started by the apex daemon (see [Read-aloud with Piper](#read-aloud-with-piper-local)); nothing leaves the machine. `model`: a speech model that OpenCode connects (`voice.tts.model`). `openai`: a server with OpenAI's speech route (`voice.tts.openai`). The reply's text leaves the machine for that provider or server (redacted, code blocks removed first). `deepgram` was retired in 2.4: it is read as `system`. |
| `voice.tts.fallback` | `[]` | **Global config only.** Engines to continue with, in order, when the engine in use cannot read a part: `["piper", "system"]` is a typical list after `openai`. Values: `system`, `model`, `openai`, `piper` (an engine listed twice, or the main one, is ignored). Empty: no fallback, exactly the engine's own behaviour. See [Fallback between engines](#fallback-between-read-aloud-engines). |
| `voice.tts.piper.command` | `["python3", "-m", "piper_tts.http_server"]` | **Global config only.** The program that starts Piper's HTTP server, as a list (no shell). apex adds `--host 127.0.0.1 --port N -m <voice>` (and `--data-dir`). Use the Python that has `piper-tts[http]`: the full path of a virtual environment's `python`, or `["py", "-3", "-m", "piper_tts.http_server"]` on Windows. |
| `voice.tts.piper.voices` | `{}` | **Global config only.** `{ "es": "~/voices/es_ES-davefx-medium.onnx", "en": "~/voices/en_US-lessac-medium.onnx" }`: the `.onnx` file of each language, absolute or starting with `~/`. With only one set, every text is read with it. With both, each sentence is read with the voice of its language. |
| `voice.tts.piper.idleMinutes` | `10` | Minutes without a read before the daemon stops Piper's process. |
| `voice.tts.model` | unset | **Global config only.** Speech model as `providerID/modelID`, e.g. `google/gemini-3.8-flash-lite-tts`. OpenCode holds the provider key (connect the provider there with `/connect`); apex never sees it. Unset, not connected or failing: nothing is read, and the strip says why (no system-voice fallback). The settings page takes free text; RPC `voice.models` lists the speech models OpenCode offers. |
| `voice.tts.voice` | unset | Voice of the speech model, when it has several (a name such as `Kore`). Unset: the model's default. |
| `voice.tts.spanglish` | `"off"` | English terms inside a Spanish read, for the `openai` and `piper` engines. `respell`: spelled as a Spanish speaker says them (see below). |
| `voice.tts.linked` | `false` | Read-aloud in whole sentences, for the `openai` and `piper` engines: a part ends at a sentence end, and a part whose paragraph goes on ends with `,`. The server must read a newline as a paragraph break. See [Linked read-aloud](#linked-read-aloud-linked). |
| `voice.tts.respell` | `{}` | Your own spellings for `respell`, as term → spelling: `{ "github": "guítjab" }`. They win over the built-in ones. |
| `voice.tts.voices` | unset | Voice per language for the `model` and `openai` engines, e.g. `{ "es": "ef_dora", "en": "af_heart" }`. Order: a voice named by the call, then `voices[lang]`, then `voice.tts.voice`, then the server's default. |
| `voice.tts.openai.url` | unset | **Global config only.** Base URL of a server with OpenAI's speech route; apex appends `/v1/audio/speech` (a trailing `/` or `/v1` is fine). `https` only; `http` only for `localhost`, `127.0.0.1` or `[::1]`. Any other URL is refused with a notice. |
| `voice.tts.openai.model` | `"tts-1"` | The server's model ID for speech, e.g. `kokoro`. |
| `voice.tts.openai.format` | `"mp3"` | Audio asked from the server as `response_format`: `mp3`, `opus` (Ogg) or `wav`. MP3 is the smallest to download on a slow link; WAV is the largest. With a plain Kokoro-FastAPI server, use `wav` so apex cuts long phoneme strings itself (see [Self-hosted speech](#self-hosted-speech-with-kokoro-fastapi)). A compressed format on the phoneme route assumes a gateway that re-encodes and re-chunks. |
| `voice.tts.openai.credential` | unset | **Global config only.** Name of the apex credential that holds the server's Bearer key. Unset: no `Authorization` header is sent. The key is never in config. |
| `voice.tts.openai.mixed.enabled` | `false` | Spanish reads say English words (`git`, `pull request`, `GitHub`) with English sounds, in one voice. Needs a Kokoro-FastAPI server (its `/dev/phonemize` and `/dev/generate_from_phonemes` routes) and `voices.es`; otherwise the normal speech route is used. A Spanish part with an English term goes through Kokoro's phoneme routes: one interleaved IPA string per part (Spanish IPA from one phonemize call, English IPA from a built-in table, a per-process cache, or one more phonemize call), then one `generate_from_phonemes` request with `voices.es`. The reply is the audio the server returns: WAV from Kokoro, or the `format` of a gateway. `voice.tts.speed` does not apply to these parts (`voice.tts.speeds` does not either); English parts use `voices.en` and the plain speech route. A 401, 403, 404 or 405 from `/dev/*` switches the rest of that server's reads to the plain speech route, not only the current read (10 s phonemize timeout). Only Spanish reads; the text leaves the machine as with the rest of the engine. |
| `voice.tts.openai.mixed.accent` | `"es-419"` | Spanish accent of mixed reads: `es-419` (Latin American, seseo: `θ` read as `s`) or `es-ES`. `es-ES` uses the phoneme route only for parts with an English term; `es-419` also for parts with z, c before e or i, or ll. |
| `voice.tts.openai.mixed.english` | `"a"` | English of the English words: `a` (US) or `b` (UK), the server's phonemizer. |
| `voice.tts.openai.mixed.terms` | `[]` | Extra English words to say in English, besides the built-in list of common dev and tech terms. |
| `voice.tts.speed` | unset | Speaking speed of the speech model: 1 is normal, above 0. |
| `voice.tts.speeds` | unset | Speaking speed per language for the `model` and `openai` engines, e.g. `{ "es": 1, "en": 0.85 }`, each above 0. A part is read at `speeds[its language]`, then `voice.tts.speed`, then the server's default. |
| `voice.tts.instructions` | unset | How the speech model should speak (a tone, an accent), for models that take instructions. Others ignore it. |
| `voice.tts.rate` | `0.85` | Speaking speed of the system voice, from 0.5 to 2; 1 is the platform's normal speed. Desktop passes it to `Audio.SpeakAsync`. |
| `voice.tts.credential` | retired (2.4) | Accepted and ignored, with one warning at load. Read-aloud no longer uses apex credentials. |
| `voice.call.enabled` | `false` | **Global config only.** Voice call button in the Desktop composer (next to read-aloud). Needs `voice.enabled` and `workbench.enabled`. See [WORKBENCH.md](WORKBENCH.md#voice-call). |
| `voice.call.model` | `"openai/gpt-realtime-2.1"` | **Global config only.** The voice model, `providerID/modelID`, declared in `opencode.json` with a `realtime` protocol (`openai-realtime` or `openai-live`). The daemon reads its `settings.baseURL` and `headers.Authorization` from that file; the key is never in apex's config and never reaches the window. |
| `voice.call.voice` | unset | Voice name the server takes. |
| `voice.call.instructions` | unset | Extra instructions after apex's own. |
| `voice.call.brain.enabled` | `true` | **Global config only.** A second, fast model decides what to do with what you say: asks, refuses, rewords, sends it to a session, opens another one, changes a model, answers a permission after your yes, hangs up. Off: requests go straight to the session. |
| `voice.call.brain.model` | `"tier:fast"` | **Global config only.** `tier:<level>`, `providerID/modelID`, or a list in order. |
| `voice.call.silenceSeconds` | `30` | Silence after which the call asks whether you are there; the same time later it warns, and up to 15 seconds after that it hangs up. `0`: never. |
| `voice.call.workMinutes` | `5` | Minutes with work under way and nobody talking after which the call hangs up; the work goes on in the session. `0`: never. |
| `voice.call.source` | unset | **Global config only.** Microphone source (`pactl list short sources`), used as it is. Unset: the default one, with echo cancellation during the call. |
| `voice.maxSeconds` | `60` | Longest dictation clip. The daemon's request size caps clips at 24 s, so higher values are clamped. |
| `notifications.quietAgents` | `["apex-advisor", "apex-librarian"]` | **Global config only.** Agents whose sessions send no push (attention notices still go out). Their sessions are not archived; only apex's own advisor and librarian sessions are archived after their pass. |

### Swarm children (the stuck watcher)

Since 2.4.7 the watcher also looks at the sessions the swarm launches (a session with a parent), in the same modes as the other rules: `shadow` records, `supervised` asks, `unattended` acts. Three rules:

- `idle-no-report`: the child's run ended and the report never reached its parent's inbox. The note goes to the child: carry on, or hand in the report with a `NEEDS` block.
- `post-compaction-stall`: the child compacted and did not go on with its task, though it had not finished.
- `orphaned-children`: the orchestrator is idle while a child's report sits unread in its inbox, or a stalled child did not answer its own note. The orchestrator gets one note naming the child, its plan step, its state and since when.

The child's own note always comes first. Only when it does not help within `childEscalateMin` do the later steps follow (interrupt and resume for a busy child, cancel of a silent job, the report to the person), and the orchestrator hears of it only then. Rungs 4 and 5 (reconnect MCP, fork or compact) never act alone.

Never flagged: a child waiting for a permission, form or question; one with a running job, shell or busy descendant; one whose report OpenCode still holds (`subagent_join`); a retry with a backoff still ahead; a compaction in progress; a step still streaming (its text and tool events keep the clock fresh); a session the person wrote in within `personQuietMin`; a session the person stopped (an interruption that apex did not cause); a child that already handed in its report; archived or reverted sessions; apex's own helpers, Code Mode workers and automation runs. When in doubt it does not flag. How each is recognised is in [WORKBENCH.md](design/WORKBENCH.md#swarm-children).

**Gate `open`.** `unattended` normally earns its right to act from reviewed shadow detections. With `gate: "open"` it acts from the first day and watches itself: a false positive is an action you marked with `maint.review`, or one you answered within about 2 minutes by stopping the session, reverting it or writing in it (a prompt the orchestrator's own `subagent` call sent does not count). When `gateCloseAtFalsePositives` pile up inside `gateWindowHours` it closes, says so once, and falls back to `supervised` until `maint.gate` reopens it. It is opt-in: the default is `earned`.

`maintenance.stuck.standalone: true` lets the watcher run with `workbench.enabled` off (default `false`, as in 2.4.6, where it did not run at all without the workbench).

### Read-aloud with an OpenAI-compatible server

With `voice.tts.engine` `openai`, apex sends each part to `<voice.tts.openai.url>/v1/audio/speech` itself (not through OpenCode), with `response_format` set by `voice.tts.openai.format` (default `mp3`). The same consent (once per session and server), redaction and part splitting as the speech model apply. The request is never followed to another host (`redirect` is an error), and the key is sent only to that URL.

```jsonc
"voice": { "enabled": true, "tts": { "engine": "openai", "openai": { "url": "http://localhost:8880", "model": "kokoro" }, "voices": { "es": "ef_dora", "en": "af_heart" } } }
```

The parts are ramped: the first is about 80 characters (at most 110), each one up to 1.4 times the one before, up to 400 characters. The next part is generated while the current one plays. A quota or rate limit ends the read with its retry time, when the next part is asked for; a refused key, an unreachable server or a non-audio reply shows a notice. The system voice never reads instead.

### Self-hosted speech with Kokoro-FastAPI

[Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) serves Kokoro over OpenAI's speech route, on your own machine. The CPU image listens on port 8880; `API_KEYS` is a JSON list of Bearer keys it accepts:

```sh
docker run -p 8880:8880 -e API_KEYS='["<your-key>"]' ghcr.io/remsky/kokoro-fastapi-cpu:v0.10.0
```

Store the same key as an apex credential and name it in `voice.tts.openai.credential`. A full setup with Spanish voices, English terms and speed per language:

```jsonc
"voice": {
  "enabled": true,
  "tts": {
    "engine": "openai",
    "openai": { "url": "http://localhost:8880", "model": "kokoro", "credential": "kokoro-cred", "format": "wav", "mixed": { "enabled": true, "accent": "es-419" } },
    "voices": { "es": "ef_dora", "en": "af_heart" },
    "speeds": { "es": 1, "en": 0.85 }
  }
}
```

With `mixed.enabled`, a Spanish part with English terms goes through Kokoro's phoneme routes (`/dev/phonemize`, `/dev/generate_from_phonemes`). A plain Kokoro-FastAPI server takes long phoneme strings only up to its limit, so use `format` `wav`: apex cuts the phonemes into chunks itself and joins the WAV replies. A compressed format (`mp3` or `opus`) on the phoneme route assumes a gateway that re-encodes and re-chunks, so use it only with such a gateway. If `/dev/*` answers 401, 403, 404 or 405, apex reads the part through the plain route and skips `/dev/*` for that server from then on.

A re-encoding gateway can sit in front of the server (any OpenAI-compatible proxy that returns the requested `response_format` and cuts long phoneme requests). Point `voice.tts.openai.url` at the gateway, not at Kokoro.
### English terms in Spanish replies (`spanglish`)

A voice trained only on Spanish says "commit" or "deploy" badly. With `voice.tts.spanglish` `"respell"`, the Spanish parts of
a read have their English terms spelled as a Spanish speaker says them before they are synthesized: `commit` → `comít`,
`docker` → `dóquer`, `timeout` → `táimaut`. It covers about 735 technical terms, worked out from their pronunciation, and
leaves words that are also Spanish (`error`, `plan`). Whole English sentences still go to the English voice when both voices are set.

It works with any Spanish voice, locally or on a server, through the plain speech route, so `voice.tts.speeds` applies. It
replaces `voice.tts.openai.mixed` when both are on. Keep `mixed` for Kokoro, which knows the English sounds; use `respell`
for Piper: measured with `es_MX-claude-high`, speech recognisers understood 80 % of the terms respelled, 66 % as plain text and
56 % as English phonemes.

### Linked read-aloud (`linked`)

With `voice.tts.linked` on, the `openai` and `piper` engines are sent whole sentences: a sentence is cut only when it is longer than 400 characters, or when it opens the read and is longer than 240 (then at a comma, semicolon or colon, if it has one early enough). The first two parts aim at 160 and 240 characters, so the sound starts soon and the next part arrives in time; one sentence longer than that still goes whole; later parts fill up to 400. A paragraph break stays in the part as a newline, and a part whose paragraph goes on in the next one ends with `,` instead of `.`, so the voice keeps its tone across the cut. It suits a fast engine such as Piper, which reads a part as a complete utterance and ends it with a fall. The server must treat a newline as a paragraph break to get the full effect; without that it still reads whole sentences. Off by default: with `linked` off, the parts are the same as before.

### Read-aloud with Piper (local)

[Piper](https://github.com/OHF-Voice/piper1-gpl) is a neural voice that runs on your machine; nothing leaves it, so there is no consent form and no redaction (as for the system voice). It is licensed GPL-3.0: apex **never bundles, downloads or installs it**. You install it, and apex only starts it as a separate program.

1. Install Piper with its HTTP server and a voice (`.onnx` plus its `.onnx.json`, from Piper's voices list):
   - `uv tool install "piper-tts[http]"` puts a private Python at `~/.local/share/uv/tools/piper-tts/bin/python` (`uv tool dir` prints the tools folder; on Windows the Python is under its `piper-tts\Scripts` folder, not tested here); set `command` to that Python followed by `-m piper_tts.http_server`.
   - `pip install "piper-tts[http]"` (best inside a virtual environment) puts it in that environment's Python: use that `python`, or the default `python3` when the module is installed for it. On Windows with the launcher: `["py", "-3", "-m", "piper_tts.http_server"]`.
2. Set, in the global config:

```jsonc
"voice": { "enabled": true, "tts": { "engine": "piper", "piper": {
  "command": ["/home/me/.local/share/uv/tools/piper-tts/bin/python", "-m", "piper_tts.http_server"],
  "voices": { "es": "~/voices/es_ES-davefx-medium.onnx", "en": "~/voices/en_US-lessac-medium.onnx" } } } }
```

How it runs: the first read starts **one** Piper HTTP server process (the daemon owns it, one per machine), on a free loopback port, with no shell and an environment cut to what Python needs (`PATH`, `HOME`, locale, temp dirs; no apex or provider keys). Kept loaded, a short sentence takes about 0.1 s instead of the 0.4 s Piper's CLI needs to load per call; the first read of a session pays the start (about 1 s) and the other language's voice loads right after it. The process stops after `idleMinutes` without a read, when the daemon stops, and when `command` or `voices` change. If it dies mid-read it is restarted once. Two reads that start together share one process. The URL is always `http://127.0.0.1:<port>`, built in code from an integer port. The text goes in the request body only: never in process arguments, logs or notices.

Speed comes from `voice.tts.speeds` and `voice.tts.speed` (Piper's `length_scale` is their inverse). Parts are ramped like the openai engine's (about 80 characters first, up to 400) and the next part is prefetched.

Notices (one line, in the strip): Piper not installed (command not found, or the Python has no `piper_tts` module; both name the install commands above), voice file not found, no voice set, did not start in time (15 s), or did not read the text.

**Orphans.** If the daemon is killed without shutting down (`kill -9`, a crash of the machine), Piper's process outlives it: there is no parent-death signal in Node/Bun. apex keeps the process id in `<state>/opencode-apex/piper.pid`, and the next daemon that starts Piper stops the old process first, but only when its command line is still the one apex started (checked through `/proc` on Linux and `ps` on macOS; on Windows nothing is reaped, and a normal stop kills the whole process tree with `taskkill /T`). Linux and macOS are tested here; Windows is written for but untested.

### Fallback between read-aloud engines

`voice.tts.fallback` lists the engines that take over, in order, when the one in use fails. Typical: `"engine": "openai", "fallback": ["piper", "system"]` (the server first, then Piper, then the system voice).

- A part failing for a reason another engine can solve (server not reachable, timeout, a 5xx after the existing retry, a quota or rate limit, a missing or refused key, Piper missing or not starting) moves the read to the next engine **at that same part**: what you already heard is not read again and no text is skipped. The read stays on that engine until its end. A read you stopped never falls back.
- The parts of a read are fixed when it starts (the first engine that is ready decides how the text is cut), so the part count the window got stays true. A part the system voice takes comes back as its text for the window to speak (`Audio.SpeakAsync`); it never leaves the machine.
- A remote engine in the list (`model`, `openai`) may cost money or send the text away: it is used only because you listed it, and it keeps its rules: its own per-session consent form (denied, or nobody to answer: it is skipped) and redaction (off: skipped). When the text was not redacted (the main engine was local) a remote engine takes it only if redaction changes nothing in it; otherwise it is skipped for that read. An engine that is not listed is never reached.
- The strip says once per read, in one line, that another voice is reading and why (for example "Reading with Piper: The speech server is not reachable."). When every engine fails, the notice is the first engine's plus "The fallback failed too."
- The next read tries the main engine again, except after a quota or rate limit that named a retry time (for example "Please retry in 1h13m"): until then, in memory only, that engine is skipped. With a main engine that is `system`, the list has no effect (the window speaks and apex cannot tell if it failed).
- The parts keep the main engine's size: with the speech model as the main engine they are long (250 to 400 characters), so a fallback engine reads long parts too.

### Read-aloud with a speech model

With `voice.tts.engine` `model`, read-aloud sends the **reply text** (redacted, code blocks removed) to the provider of `voice.tts.model`. That provider receives the text, not your apex credentials. The text is cut into parts of 250 to 400 characters, one request each, and the next part is asked for only when the current one is (no prefetch; the openai engine ramps its parts instead). The person is asked once per session (**Allow this session**), the first time they read aloud in it; later reads in that session do not ask, until the plugin reloads. Google's free tier may use the content it receives to improve its products. Use a paid tier, or the system voice, for text you do not want Google to keep.

Free test: connect Google with an AI Studio key in OpenCode (`/connect`), then set, in the global config:

```jsonc
"voice": { "enabled": true, "tts": { "engine": "model", "model": "google/gemini-3.8-flash-lite-tts" } }
```

Other speech models OpenCode connects work the same way (`opencode/…`, OpenAI, xAI, OpenRouter). Nothing is read when no model is set, the model is not connected, or a part fails or takes more than 60 s; the strip then shows why. The system voice never reads instead of the model.

### Recall embeddings

Both keys are **global config only** (sensitive): a mode change starts a local model download, so a project file cannot set it.

| Key | Default | Meaning |
| --- | --- | --- |
| `advisor.learn.recall.embeddings.mode` | `"off"` | `off`: lexical recall only, no daemon call. `shadow`: the semantic ranking is logged in the recall ledger and never delivered. `hybrid`: the semantic and lexical rankings are merged, only while the eval gate passes for this model. |
| `advisor.learn.recall.embeddings.model` | `"multilingual-e5-small"` | Local model. The daemon knows only `multilingual-e5-small` (384 dimensions, WASM). Any other name answers `unsupported`, and recall stays lexical. |

- Turning `mode` on is the consent: the plugin sends it with every index and query request while the mode is not `off`.
- The runtime (transformers.js 3.8.1, WASM) is installed into `<state>/apex/runtime/` with `npm ci --ignore-scripts` from the shipped lockfile, with integrity hashes. About 138 MiB on disk.
- The model downloads once: `multilingual-e5-small` q8 about 129 MiB, each file checked by size and sha256, with a timeout.
- Eval gate (`memory.embeddings.eval`): see [WORKBENCH.md](WORKBENCH.md#recall-embeddings). A stored pass counts only for the same model, for 30 days, and while the index changes by 20 % or less.
- `memory.embeddings.remove` deletes `<state>/apex/runtime/` (the runtime and the downloaded models). It keeps the index and the gate file. Set `mode` back to `"off"` too: while the mode is on, the next plugin start installs and downloads the runtime again.
- The key `advisor.learn.recall.embeddings.dim` is in the schema (384) but the code does not read it: the dimension comes from the model.

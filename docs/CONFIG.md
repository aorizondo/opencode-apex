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

## The three places apex reads settings from

apex accepts its settings through two *channels*:

1. **Its own config files**, named `opencode-apex.jsonc`:
   - **global**: `<global dir>/opencode-apex.jsonc`, where the global dir is `$OPENCODE_CONFIG_DIR`,
     else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`;
   - **local**: `<project>/.opencode/opencode-apex.jsonc`.
2. **Inline options**: the `options` object of the apex entry in `opencode.json`
   (example above).

All three are optional. With none of them, apex starts with the defaults.

### Precedence

For **non-sensitive** keys, from **lowest to highest** priority:

| # | Source | Level |
| - | --- | --- |
| 1 | Global file `~/.config/opencode/opencode-apex.jsonc` | global file |
| 2 | Inline `options` in `opencode.json` (the one OpenCode hands over, see above) | inline |
| 3 | Local file `<project>/.opencode/opencode-apex.jsonc` | local file |

The idea: the local file wins over everything, and the inline options override the global
file. apex cannot tell whether an inline option came from the global or the project
`opencode.json`, so both sit at level 2. If you need the global and project `opencode.json`
to differ, use the two `opencode-apex.jsonc` files for the parts that matter.

### Sensitive keys: global sources only

Some keys weaken protection or widen what agents may do. They count **only** from the
trusted sources, lowest to highest:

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
| `modules.guard`, `guard` | turns the guard off or changes its allow, deny and ask rules |
| `modules.advisor`, `advisor` | turns the permission advisor off or changes its decisions and auto-apply |
| `modules.tempAccess` | turns off the temp-directory rule |
| `modules.endpoints`, `modules.automations` | exposes tunnels, webhooks and event automations |
| `modules.events`, `events.server` | exposes the event and callback endpoint and its public URL |
| `events.tools` | lets external callers run OpenCode tools (RPC `tools.run`) |
| `modules.extras`, `extras` | injects MCP servers and their environment into OpenCode |
| `modules.browser`, `browser.cdpUrl`, `browser.headers`, `browser.caFile`, `browser.insecureSkipVerify` | connects to a browser, with its headers and TLS trust |
| `grants` | dynamic permissions: pre-approved rules, profile and grant sources |
| `swarm.autoAllow`, `swarm.fallbackProviders` | auto-allows agent actions and pre-approves replacement providers |
| `swarm.stateFile` | chooses the file apex writes its swarm and advisor state to |
| `tour.demos` | gates the signed webhook demo that sends a request |

Set these in `<config>/opencode/opencode-apex.jsonc` or in the global `opencode.json`.

### How sources are merged

- Objects are merged key by key, recursively.
- **Arrays are replaced, not concatenated.** A `bundles` or `patterns` list in a
  higher-priority source replaces the whole list from a lower one.
- A key that is absent (or `undefined`) never erases a value from a lower source.

## Turning modules on and off

Each module has exactly one switch, under `modules`:

```jsonc
"modules": { "redact": true, "cred": true, "extras": true, "agentRequest": false, "swarm": true, "idleCompact": false, "events": true, "advisor": true, "guard": false, "browser": false, "tempAccess": true, "endpoints": true, "automations": true }
```

| Module | Default when the key is omitted |
| --- | --- |
| `redact` | on |
| `cred` | on |
| `extras` | on (adds nothing unless a preset is on or `extras.mcp` has entries, see [EXTRAS.md](EXTRAS.md)) |
| `agentRequest` | **off** (sends `agents.<x>.request` headers and body, which OpenCode 2.x drops, see [AGENT-REQUEST.md](AGENT-REQUEST.md)) |
| `idleCompact` | **off** (compacts idle top-level sessions, see [Idle compact](#idle-compact)) |
| `plan` | **on** since 2.0; `false` turns it off (task list kept by code from the swarm's delegations, see [Plan](#plan)) |
| `ui` | **off** (text, the `apex-ui` RPC namespace and OpenCode forms for decisions, see [UI](#ui)) |
| `swarm` | **on** since 1.6.0; `false` turns it off (build as orchestrator plus specialist subagents with model tiers, see [SWARM.md](SWARM.md)) |
| `events` | on |
| `advisor` | on |
| `guard` | **off** (it can block the agent if its rules are wrong, so you opt in) |
| `browser` | **off** since 0.3.0 (deprecated: use OpenCode's [browse](https://opencode.ai/product/browse)) |
| `tempAccess` | on |
| `grants` | on: top-level block, not a module flag (see below) |
| `endpoints` | on (the daemon starts only when an `apex_webhook` / `apex_tunnel` tool is used, see [ENDPOINTS.md](ENDPOINTS.md)) |
| `automations` | on when `events` and `endpoints` are on: adds the MCP server `apex` whose `apex.event` triggers OpenCode automations. The daemon starts on first use, not on load (see [EVENTS.md](EVENTS.md#automations-apexevent-as-a-trigger-opencode--241)) |

`grants` (`core/grants.ts`) makes apex remember what you allow with "once" and what the advisor allows, as narrow grants applied in `permission.evaluate` (ask → allow). Defaults: `{ "enabled": true, "fromUser": true, "fromAdvisor": true, "ttlDays": 14, "maxPerProject": 200, "profile": "safe", "profileTests": false }`. `ttlDays` is sliding (each use extends it); `0` means no expiry. Only `shell`, `external_directory`, `webfetch` and `read`/`edit`/`write`/`patch` can be granted: shell as the exact command or `<cmd> *` for plain read-only commands with simple arguments, external_directory as the project root (never the session directory or a parent of it), file tools as the exact file (`FILE_GRANT_SCOPE` in `core/grants.ts` switches them to the project root), webfetch as the URL's origin, or the exact URL when the host is `localhost`, private, `*.internal` or an IP literal. Destructive commands, commands with quotes, `$`, `*` or shell wrappers, secret-looking names and any other action are never granted; a deny, an `ask` forced by a guard rule or a parallel-session brake, and a command with `metadata.reason` are never turned into allow. "Always" creates the same narrow grants as "once"; then apex removes, in the background, from the rules OpenCode saved in that answer (and that belong to this project) only the `shell` and `external_directory` ones apex would not grant as they are: a bare `*`, a shell pattern apex would derive differently (`rm *`, `sed *`, `sort *`, `find *`, `curl *`…), an `external_directory` folder that apex would not derive (`/*`, `/workspace/*`), or one that contains or is the session directory (`/workspace/x` saved as `/workspace/*` is removed), and tells you which ones it took out. Every other action (MCP, file tools, webfetch, task…) is kept: that is the person's explicit choice. Rules that were not saved by that answer are never touched. Rejecting creates nothing. `/apex-grants` lists them, `/apex-grants revoke <id>` removes one and `/apex-grants clear` removes all for the project; no model tool creates or deletes grants. A folder where writing means running code is never granted, whether as a root, as a covered resource, or under a broader root: Claude Code's config and install (`~/.claude`, `$CLAUDE_CONFIG_DIR`, `~/.local/share/claude`, `~/.local/bin`), autostart and git config, the package managers' and runtimes' homes (npm, bun, cargo, rustup, nvm, deno, pyenv, `~/.local/lib`), the whole cache (also `$XDG_CACHE_HOME`), and the system trees (`/usr`, `/bin`, `/sbin`, `/lib*`, `/opt`, `/boot`, `/var/lib`, `/var/spool/cron`, `/etc`). `/srv` and `/data` are not blocked as a whole.

**Safe profile (`grants.profile`, default `"safe"`; `"off"` disables it).** Before a request reaches the advisor or you, the plugin lets through, without asking: read-only shell (`<cmd> *` with simple arguments, the same classification as the grants) whose path arguments stay inside the project root (relative paths resolve against the session directory; `~`, `$`, `/proc`, `/sys`, `/dev`, `.git` and sensitive folders are refused; `cd` without arguments is refused), and read-only git subcommands only when the repo's `.git/config`, `.gitattributes` or `.git/info/attributes` contain no `fsmonitor`, `external`, `textconv`, `filter.`, `pager` or `command` (case-insensitive). The project's tests are **not** in the default profile: `grants.profileTests: true` (opt-in, default `false`) lets the exact forms `npm test`, `npm run test`, `bun test`, `bun run test`, `pnpm test`, `yarn test`, `pytest`, `go test ./...`, `cargo test` pass without prior approval, with no tracking of edits to test definitions. The profile never covers a command with `metadata.reason`, a forced ask, a sub-agent of the advisor or memory copies, and it does not save what it allows as grants. `grants.allow` extends the profile with `{ "action", "pattern" }` entries, validated with the same rules as the grants (a bare `*`, destructive or sensitive rules, and folders apex would not grant are ignored with a log line; webfetch accepts `https://host/*` for public hosts or an exact URL). `grants.allow` and `grants.profileTests` are sensitive keys: they count only from the trusted global sources (see "Sensitive keys" above), never from the inline options or the project's `.opencode/opencode-apex.jsonc`, which the agent can write. A project-local `opencode.json` is not separated from the inline options: an agent that can write it can already change OpenCode's own permissions, which is outside apex's scope. What reaches the advisor is decided by `advisor.actions`, as before.

**Counter (`/apex-grants stats`).** Per project and day (30 days kept): `profile`, `grants`, `advisor` (requests not covered by a grant or the profile that the advisor resolved without reaching you), `you` (requests that reached you), and the answers "once", "always" and "reject" (the labels of the prompt). The last column is the share that never reached you. Counts are flushed at most once a minute, and at shutdown. A flush tries the store lock once and never waits: if it is busy the flush is skipped and the counts stay pending for the next one. A failed attempt also counts as the flush, so it is not retried on every request.

The swarm's options are in [SWARM.md](SWARM.md). Three of them concern quota: `swarm.quotaCooldownMinutes` (default 60) sets how long a provider that ran out of quota or balance stays out of the swarm; `swarm.fallbackProviders` (default `[]`) lists the providers `build` may pick as replacements without asking; `swarm.resumeOnQuota` (default `true`) resumes the root `build` or `plan` session on its new model when its provider runs out. `swarm.autoAllow` (default `true`) lets each role's policy lift harmless calls from `ask` to `allow`; set it to `false` to only tighten (see [SWARM.md § Permissions](SWARM.md#permissions)). `swarm.explore` (`{ "enabled": false, "rate": 0.05 }`) sends a share of `low` delegations to the next candidate model, to measure it; off by default. Case cards and the `/apex-swarm stats` figures cost no model tokens.

There is no `<module>.enabled` key. A legacy `events.enabled` is ignored and logs a
warning. So does `events.listener`: the HTTP listener was removed in 0.2.0, see
[EVENTS.md](EVENTS.md).

## Wake notes

- `notes.ephemeral` (default `true`): a wake note apex sends (`idle` or wake-suffix `now` mode) and its turn leave the model context once the turn is over. Memory notes are already saved by then, and the person still sees them in the session. `false` keeps them in context, as in 1.6.0.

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
  apex entry), including regexes in `redact.patterns`. A `# Configuring apex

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

## The three places apex reads settings from

apex accepts its settings through two *channels*:

1. **Its own config files**, named `opencode-apex.jsonc`:
   - **global**: `<global dir>/opencode-apex.jsonc`, where the global dir is `$OPENCODE_CONFIG_DIR`,
     else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`;
   - **local**: `<project>/.opencode/opencode-apex.jsonc`.
2. **Inline options**: the `options` object of the apex entry in `opencode.json`
   (example above).

All three are optional. With none of them, apex starts with the defaults.

### Precedence

For **non-sensitive** keys, from **lowest to highest** priority:

| # | Source | Level |
| - | --- | --- |
| 1 | Global file `~/.config/opencode/opencode-apex.jsonc` | global file |
| 2 | Inline `options` in `opencode.json` (the one OpenCode hands over, see above) | inline |
| 3 | Local file `<project>/.opencode/opencode-apex.jsonc` | local file |

The idea: the local file wins over everything, and the inline options override the global
file. apex cannot tell whether an inline option came from the global or the project
`opencode.json`, so both sit at level 2. If you need the global and project `opencode.json`
to differ, use the two `opencode-apex.jsonc` files for the parts that matter.

### Sensitive keys: global sources only

Some keys weaken protection or widen what agents may do. They count **only** from the
trusted sources, lowest to highest:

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
| `modules.guard`, `guard` | turns the guard off or changes its allow, deny and ask rules |
| `modules.advisor`, `advisor` | turns the permission advisor off or changes its decisions and auto-apply |
| `modules.tempAccess` | turns off the temp-directory rule |
| `modules.endpoints`, `modules.automations` | exposes tunnels, webhooks and event automations |
| `modules.events`, `events.server` | exposes the event and callback endpoint and its public URL |
| `events.tools` | lets external callers run OpenCode tools (RPC `tools.run`) |
| `modules.extras`, `extras` | injects MCP servers and their environment into OpenCode |
| `modules.browser`, `browser.cdpUrl`, `browser.headers`, `browser.caFile`, `browser.insecureSkipVerify` | connects to a browser, with its headers and TLS trust |
| `grants` | dynamic permissions: pre-approved rules, profile and grant sources |
| `swarm.autoAllow`, `swarm.fallbackProviders` | auto-allows agent actions and pre-approves replacement providers |
| `swarm.stateFile` | chooses the file apex writes its swarm and advisor state to |
| `tour.demos` | gates the signed webhook demo that sends a request |

Set these in `<config>/opencode/opencode-apex.jsonc` or in the global `opencode.json`.

### How sources are merged

- Objects are merged key by key, recursively.
- **Arrays are replaced, not concatenated.** A `bundles` or `patterns` list in a
  higher-priority source replaces the whole list from a lower one.
- A key that is absent (or `undefined`) never erases a value from a lower source.

## Turning modules on and off

Each module has exactly one switch, under `modules`:

```jsonc
"modules": { "redact": true, "cred": true, "extras": true, "agentRequest": false, "swarm": true, "idleCompact": false, "events": true, "advisor": true, "guard": false, "browser": false, "tempAccess": true, "endpoints": true, "automations": true }
```

| Module | Default when the key is omitted |
| --- | --- |
| `redact` | on |
| `cred` | on |
| `extras` | on (adds nothing unless a preset is on or `extras.mcp` has entries, see [EXTRAS.md](EXTRAS.md)) |
| `agentRequest` | **off** (sends `agents.<x>.request` headers and body, which OpenCode 2.x drops, see [AGENT-REQUEST.md](AGENT-REQUEST.md)) |
| `idleCompact` | **off** (compacts idle top-level sessions, see [Idle compact](#idle-compact)) |
| `plan` | **on** since 2.0; `false` turns it off (task list kept by code from the swarm's delegations, see [Plan](#plan)) |
| `ui` | **off** (text, the `apex-ui` RPC namespace and OpenCode forms for decisions, see [UI](#ui)) |
| `swarm` | **on** since 1.6.0; `false` turns it off (build as orchestrator plus specialist subagents with model tiers, see [SWARM.md](SWARM.md)) |
| `events` | on |
| `advisor` | on |
| `guard` | **off** (it can block the agent if its rules are wrong, so you opt in) |
| `browser` | **off** since 0.3.0 (deprecated: use OpenCode's [browse](https://opencode.ai/product/browse)) |
| `tempAccess` | on |
| `grants` | on: top-level block, not a module flag (see below) |
| `endpoints` | on (the daemon starts only when an `apex_webhook` / `apex_tunnel` tool is used, see [ENDPOINTS.md](ENDPOINTS.md)) |
| `automations` | on when `events` and `endpoints` are on: adds the MCP server `apex` whose `apex.event` triggers OpenCode automations. The daemon starts on first use, not on load (see [EVENTS.md](EVENTS.md#automations-apexevent-as-a-trigger-opencode--241)) |

`grants` (`core/grants.ts`) makes apex remember what you allow with "once" and what the advisor allows, as narrow grants applied in `permission.evaluate` (ask → allow). Defaults: `{ "enabled": true, "fromUser": true, "fromAdvisor": true, "ttlDays": 14, "maxPerProject": 200, "profile": "safe", "profileTests": false }`. `ttlDays` is sliding (each use extends it); `0` means no expiry. Only `shell`, `external_directory`, `webfetch` and `read`/`edit`/`write`/`patch` can be granted: shell as the exact command or `<cmd> *` for plain read-only commands with simple arguments, external_directory as the project root (never the session directory or a parent of it), file tools as the exact file (`FILE_GRANT_SCOPE` in `core/grants.ts` switches them to the project root), webfetch as the URL's origin, or the exact URL when the host is `localhost`, private, `*.internal` or an IP literal. Destructive commands, commands with quotes, `$`, `*` or shell wrappers, secret-looking names and any other action are never granted; a deny, an `ask` forced by a guard rule or a parallel-session brake, and a command with `metadata.reason` are never turned into allow. "Always" creates the same narrow grants as "once"; then apex removes, in the background, from the rules OpenCode saved in that answer (and that belong to this project) only the `shell` and `external_directory` ones apex would not grant as they are: a bare `*`, a shell pattern apex would derive differently (`rm *`, `sed *`, `sort *`, `find *`, `curl *`…), an `external_directory` folder that apex would not derive (`/*`, `/workspace/*`), or one that contains or is the session directory (`/workspace/x` saved as `/workspace/*` is removed), and tells you which ones it took out. Every other action (MCP, file tools, webfetch, task…) is kept: that is the person's explicit choice. Rules that were not saved by that answer are never touched. Rejecting creates nothing. `/apex-grants` lists them, `/apex-grants revoke <id>` removes one and `/apex-grants clear` removes all for the project; no model tool creates or deletes grants. A folder where writing means running code is never granted, whether as a root, as a covered resource, or under a broader root: Claude Code's config and install (`~/.claude`, `$CLAUDE_CONFIG_DIR`, `~/.local/share/claude`, `~/.local/bin`), autostart and git config, the package managers' and runtimes' homes (npm, bun, cargo, rustup, nvm, deno, pyenv, `~/.local/lib`), the whole cache (also `$XDG_CACHE_HOME`), and the system trees (`/usr`, `/bin`, `/sbin`, `/lib*`, `/opt`, `/boot`, `/var/lib`, `/var/spool/cron`, `/etc`). `/srv` and `/data` are not blocked as a whole.

**Safe profile (`grants.profile`, default `"safe"`; `"off"` disables it).** Before a request reaches the advisor or you, the plugin lets through, without asking: read-only shell (`<cmd> *` with simple arguments, the same classification as the grants) whose path arguments stay inside the project root (relative paths resolve against the session directory; `~`, `$`, `/proc`, `/sys`, `/dev`, `.git` and sensitive folders are refused; `cd` without arguments is refused), and read-only git subcommands only when the repo's `.git/config`, `.gitattributes` or `.git/info/attributes` contain no `fsmonitor`, `external`, `textconv`, `filter.`, `pager` or `command` (case-insensitive). The project's tests are **not** in the default profile: `grants.profileTests: true` (opt-in, default `false`) lets the exact forms `npm test`, `npm run test`, `bun test`, `bun run test`, `pnpm test`, `yarn test`, `pytest`, `go test ./...`, `cargo test` pass without prior approval, with no tracking of edits to test definitions. The profile never covers a command with `metadata.reason`, a forced ask, a sub-agent of the advisor or memory copies, and it does not save what it allows as grants. `grants.allow` extends the profile with `{ "action", "pattern" }` entries, validated with the same rules as the grants (a bare `*`, destructive or sensitive rules, and folders apex would not grant are ignored with a log line; webfetch accepts `https://host/*` for public hosts or an exact URL). `grants.allow` and `grants.profileTests` are sensitive keys: they count only from the trusted global sources (see "Sensitive keys" above), never from the inline options or the project's `.opencode/opencode-apex.jsonc`, which the agent can write. A project-local `opencode.json` is not separated from the inline options: an agent that can write it can already change OpenCode's own permissions, which is outside apex's scope. What reaches the advisor is decided by `advisor.actions`, as before.

**Counter (`/apex-grants stats`).** Per project and day (30 days kept): `profile`, `grants`, `advisor` (requests not covered by a grant or the profile that the advisor resolved without reaching you), `you` (requests that reached you), and the answers "once", "always" and "reject" (the labels of the prompt). The last column is the share that never reached you. Counts are flushed at most once a minute, and at shutdown. A flush tries the store lock once and never waits: if it is busy the flush is skipped and the counts stay pending for the next one. A failed attempt also counts as the flush, so it is not retried on every request.

The swarm's options are in [SWARM.md](SWARM.md). Three of them concern quota: `swarm.quotaCooldownMinutes` (default 60) sets how long a provider that ran out of quota or balance stays out of the swarm; `swarm.fallbackProviders` (default `[]`) lists the providers `build` may pick as replacements without asking; `swarm.resumeOnQuota` (default `true`) resumes the root `build` or `plan` session on its new model when its provider runs out. `swarm.autoAllow` (default `true`) lets each role's policy lift harmless calls from `ask` to `allow`; set it to `false` to only tighten (see [SWARM.md § Permissions](SWARM.md#permissions)). `swarm.explore` (`{ "enabled": false, "rate": 0.05 }`) sends a share of `low` delegations to the next candidate model, to measure it; off by default. Case cards and the `/apex-swarm stats` figures cost no model tokens.

There is no `<module>.enabled` key. A legacy `events.enabled` is ignored and logs a
warning. So does `events.listener`: the HTTP listener was removed in 0.2.0, see
[EVENTS.md](EVENTS.md).

## Wake notes

- `notes.ephemeral` (default `true`): a wake note apex sends (`idle` or wake-suffix `now` mode) and its turn leave the model context once the turn is over. Memory notes are already saved by then, and the person still sees them in the session. `false` keeps them in context, as in 1.6.0.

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
 followed by letters is replaced if an environment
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
"plan": { "minSteps": 3, "closeCheck": true, "dependencies": "warn", "recite": "off", "projectDir": true }
```

- `recite` (default `"off"`): `"always"` or `"after-compaction"` adds the plan to the end of each model request
  of the root session, as a block of at most 10 lines (goal, open steps). It is redacted first and never stored
  in the conversation. `"after-compaction"` adds it only after a compaction, until the plan closes.
  Measurement counters are in `apex-stats.json` (module `plan`).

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

- `notice` (default `true`): one line after installing or updating, in the first idle root session. It shows once per
  machine and version; `false` turns it off. The `/apex-tour` command still works.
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
  groups, extractors), `advisor.hints` (enabled, minIntervalMinutes, maxPerSession,
  manyCallsThreshold) and `advisor.ask.timeoutMs`: see [ADVISOR.md](ADVISOR.md#related-sessions-and-clashes).
- The advisor uses `swarm.quotaCooldownMinutes` and `swarm.stateFile` too, so one quota block
  applies to both.
- `advisor.learn` (enabled, afterIdleMinutes, minUserTurns, minToolCalls) and
  `advisor.librarian.model` (`tier:fast` by default): see [ADVISOR.md](ADVISOR.md#learning).
- `advisor.librarian.rotateAfterPasses` (20; 0 = never): after this many learning passes the librarian
  gets a fresh session, so its context does not grow without bound. The count is stored with the
  session ID. Rotation never happens during a consolidation pass.
- `advisor.learn.autoApply` (`true` by default): lessons and corrections with target `log` go to the
  wiki without approval, when the scanner raises no warning and `advisor.learn.wiki.apply` is on.
  `false` sends them to `/learn-pending` like everything else.
- `advisor.learn.nudge` (`enabled: false` by default): the memory nudge. When on, it fires after
  `maxTurns` (60) turns or `maxToolCalls` (400) tool calls without a memory write, at most once per
  `cooldownMinutes` (240). `hidden: true` makes the note model-only.
- `advisor.librarian.nightly` (unset by default): a 5-field cron (local time) for the nightly pass. It counts
  learned-skill use, marks unused skills `stale` (14 days) or `archived` (30 days; archived skills leave the
  load but stay on disk), skips pinned skills and deletes nothing. Unset: no timer, no model use.
  Pin with `/learn-pin <id>`, unpin with `/learn-unpin <id>`.
- `advisor.learn.promote.dir` (default `<configDir>/skills`): where `/learn-promote <id> [--force]` copies a
  learned skill. It never overwrites without `--force`; the previous copy goes to `backups/promote-<id>/`.
- `advisor.learn.deliver`: `"session"` (default) wakes the root session with memory notes (nudge,
  dumps before and after compacting); `"fork"` sends them to a disposable copy of the root that is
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

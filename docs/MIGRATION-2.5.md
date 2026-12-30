# Migrating to apex 2.5

In 2.5, installing the plugin is enough. What was opt-in during 2.4.x is on by default, with no extra settings. Two things are different: the automations bridge (`modules.automations`) is off, and a new install keeps its memory in OpenCode's folder. A key you wrote yourself keeps your value. This page lists what changed, how to go back, and what still stays off. The table with the cost and the reason for each line is [design/DEFAULTS-2.5.md](design/DEFAULTS-2.5.md).

## What changes by default

| Area | 2.4 | 2.5 | Back to 2.4 |
|---|---|---|---|
| Stuck-agent watcher | `maintenance.stuck.mode: "shadow"` (log only), needed the workbench | `unattended`, gate `open`, `standalone: true`: acts on stuck sessions (note, interrupt and resume, cancel job) | `maintenance.stuck.mode: "shadow"` (or `"off"`) |
| Workbench | `workbench.enabled: false` | `true`: usage dashboards, plan views, settings page, memory manager. Proposals stay `supervised` | `workbench.enabled: false` |
| UI module | `modules.ui: false` | `true` | `modules.ui: false` |
| Agent request headers and body | `modules.agentRequest: false` | `true` (does nothing without `agents.<id>.request`) | `modules.agentRequest: false` |
| `voice.call.model` | `openai/gpt-realtime-2.1` | empty: choose one | `"voice": { "call": { "model": "openai/gpt-realtime-2.1" } }` |
| Agent safe defaults | `swarm.safeDefaults: false` | `true`: swarm agents ask before destructive shell, `external_directory` and writing MCP tools; advisor `timeoutMs` 45000, `conversationMessages` 5, `actions`; `strictLanes` | `swarm.safeDefaults: false` |
| Compaction model | `swarm.compactionAgent: false` | `true` (fast tier, unless you gave `compaction` a model) | `swarm.compactionAgent: false` |
| Fan-out | `swarm.fanout.enabled: false` | `true`: `apex_agent`, `apex_worker` (not `apex_llm`) | `swarm.fanout.enabled: false` |
| Idle compaction | `modules.idleCompact: false`, mode `eager` | on, `idleCompact.mode: "hold"`: the summary is prepared while the cache is warm (sessions of 100k tokens or more) and applied when you return | `modules.idleCompact: false` (and `idleCompact.mode: "eager"` to compact after `afterMinutes` as before) |
| Memory nudge | `advisor.learn.nudge.enabled: false` | `true` | `advisor.learn.nudge.enabled: false` |
| Daily pass | `advisor.learn.daily.enabled: false` | `true` | `advisor.learn.daily.enabled: false` |
| Plan | `plan.checks`, `progress`, `todoAlias`, `bar`: `false` | all `true` | each one `false` |
| Shell output | `shell.unbuffer`, `shell.liveOutput.autoOpen`: `false` | both `true` | each one `false` |
| Secrets in the shell | `cred.env.inject: false` | `true` (does nothing without `cred.kdbx.enabled`) | `cred.env.inject: false` |
| Redaction at the source | `redact.source.enabled: false` | `true` | `redact.source.enabled: false` |
| Repository settings | `projectConfig.trust: "always"` | `"ask"`: asked the first time a repository carries apex settings; until you accept, they do not count. With no way to ask (a headless run, CI) they never count, and apex writes one log line | `projectConfig.trust: "always"` |
| Automations bridge | `modules.automations: true` | **off**: the `apex` MCP server is not added. Webhooks and callbacks keep working. What is lost: automations whose trigger is an `apex` event do not fire, and the plan and workbench views inside the chat are not served (the app's panels stay). See [AUTOMATIONS.md](AUTOMATIONS.md#turn-it-on-or-off) | `{ "modules": { "automations": true } }` |
| Where memory lives (new installs only) | `memory.store: "apex"` | with no value written and no apex memory yet: `opencode` (OpenCode's folder). An install that already has apex memory, or a `memory.store` you wrote, keeps it | `"memory": { "store": "apex" }`; to move what you have, `/apex-memory-store move` |
| Recall embeddings model | `multilingual-e5-small` | `hs-embed-1`. Only used once you set `advisor.learn.recall.embeddings.mode` (still `off`); the first use asks before a download | `"advisor": { "learn": { "recall": { "embeddings": { "model": "multilingual-e5-small" } } } }` |

## What calls a model or sends text by itself

These defaults spend model calls or send text without you asking. Each one has a key that turns it off:

| Feature | What it does on its own | Turn it off |
|---|---|---|
| Daily review pass | once a day, sends up to `advisor.learn.daily.maxChars` (60000) characters of your session transcripts to the librarian model | `advisor.learn.daily.enabled: false` |
| Hold compaction | prepares a summary with a model while an idle session (100k tokens or more) waits, and applies it when you return | `modules.idleCompact: false` |
| Compaction agent | OpenCode's `compaction` agent runs on the fast tier unless you gave it a model | `swarm.compactionAgent: false` |
| Memory nudge | adds a visible note and one extra turn, at most every 4 hours | `advisor.learn.nudge.enabled: false` |
| Fan-out | `apex_agent` and `apex_worker` start child sessions that make model calls | `swarm.fanout.enabled: false` |
| Stuck-session watcher | sends notes and resume prompts to stuck sessions, and interrupts them (rungs 1 to 3) | `maintenance.stuck.mode: "shadow"` (records only) or `"off"` |

## A 2.4 config keeps its meaning

If you wrote one key and left out its companion, the companion keeps its 2.4 meaning:

- `modules.idleCompact: true` without `idleCompact.mode` stays `eager`.
- `swarm.fanout.enabled: true` without `fanout.llm.enabled` keeps `apex_llm` on.
- A `maintenance.stuck.mode` set by hand (or `workbench.enabled: false`) keeps `standalone: false`. A mode set by hand keeps `gate: "earned"`.
- A `recall.embeddings.mode` you set with no `model` keeps `multilingual-e5-small`: its index was built with that model, and a model change rebuilds the index. If you removed the embeddings keys after building that index, turning `mode` on again uses `hs-embed-1` and rebuilds the index (the first use asks before a download).
- A `memory.store` you wrote, or apex memory that already exists, keeps apex's folder. Nothing moves on upgrade.
- `autonomy` never changes the stuck-session gate (`maintenance.stuck.gate`): it keeps its own value (`open` by default).

## Go back to 2.4

Put this in your own config: the apex options of the global `opencode.json`, or your personal project file. Keys such as `swarm.safeDefaults`, `swarm.fanout`, `maintenance.stuck`, `advisor`, `redact`, `cred`, `plan.checks` and `projectConfig` count only from your global or personal config, never from a repository ([CONFIG.md](CONFIG.md#sensitive-keys-global-sources-only)).

```jsonc
{
  "modules": { "ui": false, "idleCompact": false, "agentRequest": false, "automations": true },
  "workbench": { "enabled": false },
  "maintenance": { "stuck": { "mode": "shadow", "gate": "earned", "standalone": false } },
  "swarm": {
    "safeDefaults": false,
    "compactionAgent": false,
    "fanout": { "enabled": false, "llm": { "enabled": true } }
  },
  "idleCompact": { "mode": "eager" },
  "advisor": {
    "learn": {
      "nudge": { "enabled": false },
      "daily": { "enabled": false },
      "recall": { "embeddings": { "model": "multilingual-e5-small" } }
    }
  },
  "memory": { "store": "apex", "import": { "claude": { "enabled": false } } },
  "plan": { "checks": false, "progress": false, "todoAlias": false, "bar": false },
  "shell": { "unbuffer": false, "liveOutput": { "autoOpen": false } },
  "cred": { "env": { "inject": false } },
  "redact": { "source": { "enabled": false } },
  "projectConfig": { "trust": "always" }
}
```

`fanout.llm.enabled: true` only matters if you turn fan-out back on. If you used the 2.4 default voice call model, also set `voice.call.model` (see the table).

## Remote machines: from 2.4 or ree

The machines module ([MACHINES.md](MACHINES.md)) is experimental and on by default since 2.5.1. 2.5.1 reverses the 2.5.0 default of 2026-12-28, when it was off. If you used it in 2.4 or beta, or you used ree's
worker, four things changed:

- **The config moved into the `machines` block** of your global apex config: `server`, `providers`, `environments`, and now `worker`
  and `door`. apex no longer reads `apex-machines.json`. The old file is ignored and apex logs one line about it; move its content,
  then remove the file (steps in [MACHINES.md](MACHINES.md#moving-from-apex-machinesjson)).
- **`machines.configFile` is retired.** It does nothing and apex logs one warning while it is set. Remove it.
- **The worker is apex's, version 0.2.2, and it needs Node 22 or newer, or Bun.** It refuses to join, up or run on a runtime without a
  global WebSocket (exit code 2). Debian 13's system node is version 20, which is not enough. A host that runs ree's worker with
  `--auto-update` moves to apex's worker when its update source offers a newer version, as apex's door does. Other hosts keep ree's worker until you
  provision them again (see [MACHINES.md](MACHINES.md#hosts-that-come-from-ree)).
- **apex turns on OpenCode's `machines` flag for you** when nothing else sets it: it writes `experimental.machines: true` to your global OpenCode config, once. To keep it by hand instead, set `OPENCODE_FLAGS=machines` or `experimental.machines: true` yourself. **Versions up to 2.5.0 cannot undo the key: before you downgrade, run `/apex-flags undo`** (it works in every mode; without it the key stays in your file). The module was
  tested against OpenCode 2.7.0; no other version has been tested.
- **The door's token in the URL (plan for 2.6).** In 2.5 the door accepts the token in `Authorization: Bearer` and in the query (`?token=`, while `machines.door.tokenInQuery` is on, its default). apex 2.6 is planned to accept the header only, for `/ree/worker-id.sh` and `/ree/join`; the worker and its manifest take no token. Set `machines.door.tokenInQuery` to `false` now to use the header only ([the token](MACHINES.md#the-token)).

`cred.env.mirror` (the plain-text copy of secrets) is retired since 2.5; it is listed under [What stays off](#what-stays-off) and does nothing.

## What stays off

- The machines door (`machines.door.enabled`) stays off: only you turn it on. Remote machines themselves are on by default since 2.5.1 (experimental since 2.5.0-beta.6), run only on machines you control and set up, and turn OpenCode's `machines` flag on for you: [MACHINES.md](MACHINES.md#turn-it-on-or-off).

| Feature | Key | Why it stays off |
|---|---|---|
| Model downloads (recall embeddings) | `advisor.learn.recall.embeddings.mode: "hybrid"` | downloads a model; asks first |
| Read-aloud and calls | `voice.enabled`, `voice.tts.model`, `voice.call.enabled` | nothing chosen is off; a call default would be a paid model |
| Credentials file | `cred.kdbx.enabled: true` | needs your password and creates a file |
| Plain-text mirror of secrets | `cred.env.mirror` | retired in 2.5 because OpenCode 2.7.0 removed env secrets: the key is accepted and does nothing |
| `apex_llm` | `swarm.fanout.llm.enabled: true` | never checked live |
| ast-grep MCP | `extras.astGrep.enabled: true` | downloads a package |
| Unattended proposals | `workbench.autonomy: "unattended"` | applies changes without asking |
| Wiki auto-write | `advisor.learn.autoApply: "wiki"` | writes more without approval |
| Claude Code memory import | `memory.import.claude.enabled: true` | reads `~/.claude/projects` in the background. Off by default since 2.5.0-beta.6 (it was on in beta.1 to beta.5); a value you wrote keeps its meaning |
| Git-shared memory | `modules.memorySync: true` and `memorySync.repo` | sends the wiki to a repo |
| Low-risk exploration | `swarm.explore.enabled: true` | experimental |
| Browser module | `modules.browser: true` | deprecated: OpenCode's `browse` replaces it |

## Beta channel

apex publishes to two npm tags:

| Tag | What it holds | Use it for |
|---|---|---|
| `latest` | the stable release | normal use |
| `next` | the newest pre-release (a version with a hyphen, such as `2.5.0-beta.2`) | trying a change before it is stable |

The publish workflow (`.github/workflows/publish.yml`) picks the tag from the version: any version containing a hyphen goes to `next`, whatever the GitHub Release says, so a pre-release is never `latest`. A stable version goes to `latest`, unless it is lower than the current `latest` (a maintenance branch), which goes to `legacy-X.Y`. `CHANGELOG.md` lists every version, pre-releases included.

A pre-release sorts before its final version: `2.5.0-beta.2` is newer than `2.5.0-beta.1` and older than `2.5.0`. The apex daemon is replaced when the plugin is newer, so a newer beta replaces an older one, and `2.5.0` replaces any `2.5.0` beta.

### Pin or follow a version

The string in the `plugins` entry of `opencode.json` decides what OpenCode installs. Use the same string in every config file that lists apex, or OpenCode reports `Duplicate plugin ID`.

| String | Result |
|---|---|
| `opencode-apex` | stays on what is installed |
| `opencode-apex@latest` or a range such as `opencode-apex@^2.5` | OpenCode updates it by itself |
| `opencode-apex@next` | follows the pre-release tag |
| `opencode-apex@2.5.0` | pinned to that exact version |

```jsonc
// opencode.json
{ "plugins": [{ "package": "opencode-apex@next" }] }
```

Changing that string is a write to a config file. Saving `opencode.json` reloads apex by itself.

### Upgrade, check and go back

1. See the installed version: the `apex_stats` tool, or the Version line on the [settings page](SETTINGS.md). The newest on a tag: `npm view opencode-apex dist-tags`.
2. Update with `opencode plugin check`, `opencode plugin update opencode-apex` and `opencode reload` (OpenCode 2.6.6 and later; it installs the newest version of the tag in your config). To force a reinstall instead: stop OpenCode (`opencode service stop`, or close the app), delete `~/.cache/opencode/npm/opencode-apex@*`, start OpenCode. Do not do it while a session is working. [TROUBLESHOOTING.md](TROUBLESHOOTING.md#version-mismatch-with-opencode-effect) has the details.
3. Check with `apex_stats` that the new version is the one running. A version that fails to load leaves the running one in place, and the log says so.
4. To go back, pin the previous version (`opencode-apex@2.4.39`, for example). On OpenCode 2.6, pin `opencode-apex@2.4.45`, the last release for it. Your settings keep working: the new defaults only apply to keys you did not write, and the block above restores the 2.4 behaviour.

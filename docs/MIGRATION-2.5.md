# Migrating to apex 2.5

2.5.0-beta.1 is the first beta of 2.5. The idea: installing the plugin is enough. What was built opt-in during 2.4.x is on
by default, with no extra settings. A key you set yourself keeps your value. The full table, with costs and the decision
behind each line, is [design/DEFAULTS-2.5.md](design/DEFAULTS-2.5.md).

The beta goes to the npm tag `next` (`opencode-apex@next`); `latest` stays on 2.4.x.

## What changes by default

| Area | 2.4 | 2.5 | Back to 2.4 |
|---|---|---|---|
| Stuck-agent watcher | `maintenance.stuck.mode: "shadow"` (log only), needed the workbench | `unattended`, gate `open`, `standalone: true`: acts on stuck sessions (note, interrupt and resume, cancel job) | `maintenance.stuck.mode: "shadow"` (or `"off"`) |
| Workbench | `workbench.enabled: false` | `true` (usage dashboards, plan views, settings page, memory manager; proposals stay `supervised`) | `workbench.enabled: false` |
| UI module | `modules.ui: false` | `true` | `modules.ui: false` |
| Agent request headers and body | `modules.agentRequest: false` | `true` (inert without `agents.<id>.request`) | `modules.agentRequest: false` |
| `voice.call.model` | `openai/gpt-realtime-2.1` | empty: choose one | `"voice": { "call": { "model": "openai/gpt-realtime-2.1" } }` |
| Agent safe defaults | `swarm.safeDefaults: false` | `true`: swarm agents ask before destructive shell, `external_directory` and writing MCP tools; advisor `timeoutMs` 45000, `conversationMessages` 5, `actions`; `strictLanes` | `swarm.safeDefaults: false` |
| Compaction model | `swarm.compactionAgent: false` | `true` (fast tier, unless you gave `compaction` a model) | `swarm.compactionAgent: false` |
| Fan-out | `swarm.fanout.enabled: false` | `true`: `apex_agent`, `apex_worker` (not `apex_llm`) | `swarm.fanout.enabled: false` |
| Idle compaction | `modules.idleCompact: false`, mode `eager` | on, `idleCompact.mode: "hold"`: the summary is prepared while the cache is warm (sessions of 100k tokens or more) and applied when you return | `modules.idleCompact: false` (and `idleCompact.mode: "eager"` to compact after `afterMinutes` as before) |
| Memory nudge | `advisor.learn.nudge.enabled: false` | `true` | `advisor.learn.nudge.enabled: false` |
| Daily pass | `advisor.learn.daily.enabled: false` | `true` | `advisor.learn.daily.enabled: false` |
| Import Claude Code memory | `memory.import.claude.enabled: false` | `true` (nothing happens without `~/.claude/projects`) | `memory.import.claude.enabled: false` |
| Plan | `plan.checks`, `progress`, `todoAlias`, `bar`: `false` | all `true` | each one `false` |
| Shell output | `shell.unbuffer`, `shell.liveOutput.autoOpen`: `false` | both `true` | each one `false` |
| Secrets in the shell | `cred.env.inject: false` | `true` (inert without `cred.kdbx.enabled`) | `cred.env.inject: false` |
| Redaction at the source | `redact.source.enabled: false` | `true` | `redact.source.enabled: false` |
| Repository settings | `projectConfig.trust: "always"` | `"ask"`: asked the first time a repository carries apex settings; until you accept, they do not count | `projectConfig.trust: "always"` |

If you wrote a key down, nothing above applies to it. Where you set one key and left out its companion, the companion keeps
its 2.4 meaning: `modules.idleCompact: true` without `idleCompact.mode` stays `eager`; `swarm.fanout.enabled: true` without
`fanout.llm.enabled` keeps `apex_llm`; `maintenance.stuck.mode` set by hand (or `workbench.enabled: false`) keeps
`standalone: false`, and a mode set by hand keeps `gate: "earned"`.

## Restore everything to 2.4

Put this in your own config (the global plugin options in `opencode.json`, or your personal project file). Sensitive keys
(`swarm.*`, `plan.checks`, `redact`, `cred`, `projectConfig`, `workbench.enabled`, ...) only count from your own global or
personal config, never from a repository.

```jsonc
{
  "modules": { "ui": false, "idleCompact": false, "agentRequest": false },
  "workbench": { "enabled": false },
  "maintenance": { "stuck": { "mode": "shadow", "gate": "earned", "standalone": false } },
  "swarm": {
    "safeDefaults": false,
    "compactionAgent": false,
    "fanout": { "enabled": false, "llm": { "enabled": true } }
  },
  "idleCompact": { "mode": "eager" },
  "advisor": { "learn": { "nudge": { "enabled": false }, "daily": { "enabled": false } } },
  "memory": { "import": { "claude": { "enabled": false } } },
  "plan": { "checks": false, "progress": false, "todoAlias": false, "bar": false },
  "shell": { "unbuffer": false, "liveOutput": { "autoOpen": false } },
  "cred": { "env": { "inject": false } },
  "redact": { "source": { "enabled": false } },
  "projectConfig": { "trust": "always" }
}
```

(`fanout.llm.enabled: true` only matters if you turn fan-out back on.)

## What stays off, and how to turn it on

| Feature | Key | Why it stays off |
|---|---|---|
| Model downloads (recall embeddings) | `advisor.learn.recall.embeddings.mode: "hybrid"` | downloads a model; asks first |
| Voice dictation, read-aloud, calls | `voice.enabled`, `voice.stt.model`, `voice.tts.model`, `voice.call.enabled` | nothing chosen = off; calls default to a paid model |
| Credentials file | `cred.kdbx.enabled: true` | needs your password and creates a file |
| Plain-text mirror of secrets | `cred.env.mirror: true` | writes secrets unencrypted in OpenCode's database; read docs/CRED.md first |
| `apex_llm` | `swarm.fanout.llm.enabled: true` | never checked live |
| ast-grep MCP | `extras.astGrep.enabled: true` | downloads a package |
| Unattended proposals | `workbench.autonomy: "unattended"` | applies changes without asking |
| Wiki auto-write | `advisor.learn.autoApply: "wiki"` | writes more without approval |
| Git-shared memory | `modules.memorySync: true` + `memorySync.repo` | sends the wiki to a repo |
| Low-risk exploration | `swarm.explore.enabled: true` | experimental |

## Pre-release

`2.5.0-beta.1` is a semver pre-release: it sorts before 2.5.0. The daemon is replaced when the plugin is newer
(`2.5.0-beta.2` replaces `2.5.0-beta.1`, `2.5.0` replaces any beta). To try it: `"opencode-apex@next"` as the plugin package.

# opencode-apex

[Español](README.es.md)

**apex is a plugin for OpenCode V2 that adds useful functions OpenCode does not have, or does not turn on by default. Install it and it works: no settings needed.**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/settings-overview-dark.png">
  <img src="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/settings-overview-light.png" alt="The apex settings page in OpenCode Desktop: an overview with one switch for each module, and groups of settings below it." width="720">
</picture>

## What you get

**Safety**
- **Secrets stay out of the model.** API keys, tokens and private keys are replaced by markers before the model sees them, and put back only for the tool that needs them. Passwords can live in an encrypted file. [Redaction](docs/REDACT.md), [credentials](docs/CRED.md).
- **Fewer permission prompts, each with a reason.** A small model decides routine requests, apex remembers narrow permissions, and you can write rules per agent, tool and path. [Advisor](docs/ADVISOR.md), [remembered permissions](docs/GRANTS.md), [guard](docs/GUARD.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/approval-dark.png">
  <img src="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/approval-light.png" alt="A credential approval dialog with the buttons Cancel, Allow once, Allow for this session and Deny." width="420">
</picture>


**Getting work done**
- **A team instead of one agent.** `build` plans and delegates; subagents search, research, fix, review and handle git, each on a model that fits the job. [Swarm](docs/SWARM.md).
- **You see what is going on.** A plan bar shows the steps of the current task, and a panel shows a shell command's output while it runs. Stuck sessions are noticed and nudged. [Plan](docs/CONFIG.md#plan), [live output](docs/LIVE-OUTPUT.md), [workbench](docs/WORKBENCH.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/plan-dark.png">
  <img src="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/plan-light.png" alt="The plan panel: a six-step plan with finished, running, waiting and pending steps." width="360">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/live-output-dark.png">
  <img src="https://raw.githubusercontent.com/aorizondo/opencode-apex/main/docs/images/live-output-light.png" alt="The live output panel following an npm test command while it runs." width="360">
</picture>


**Memory**
- **It remembers.** Lessons from your sessions are kept in a wiki and offered back when they fit. Claude Code memories can be imported. [Learning](docs/ADVISOR.md), [import](docs/MEMORY-IMPORT.md).

**Beyond the chat**
- **Wake an agent from outside.** Scripts, cron jobs and webhooks can send events that start work in a session, with public URLs when you ask for them. [Events](docs/EVENTS.md), [automations](docs/AUTOMATIONS.md), [endpoints](docs/ENDPOINTS.md).
- **Talk to it.** Read-aloud and voice calls, with a speech model you choose; dictation is Hex's job. [Voice](docs/WORKBENCH.md#voice-read-aloud).
- **One place for settings.** A settings page in the Desktop app and a list in the terminal show every setting, its default and where it comes from. [Settings](docs/SETTINGS.md).

## Install

1. Add the plugin. This installs it from npm and writes `"opencode-apex"` into the `plugins` list of your global `opencode.json`:

   ```sh
   opencode plugin add opencode-apex
   ```

2. OpenCode reloads its plugins by itself when `opencode.json` changes. If apex does not show up, run `opencode reload`.

   The first load downloads apex's dependencies and takes a few seconds.

**Check that it works.** Start a session and type `/apex-tour`. If the command exists, apex is loaded. You can also ask an agent to run the `apex_stats` tool: it prints the version and which modules are on.

## What changes the moment you install it

Without any setting, in a new install:

| What happens | Turn it off with |
| --- | --- |
| Secrets are hidden from the model, and cleaned before OpenCode stores them | `modules.redact: false`, `redact.source.enabled: false` |
| `build` becomes an orchestrator with specialist subagents; agents ask before destructive shell commands, writing outside the project and writing MCP tools | `modules.swarm: false`, `swarm.safeDefaults: false` |
| A small model answers permission requests; guard rules apply; narrow permissions are remembered | `modules.advisor: false`, `modules.guard: false`, `grants.enabled: false` |
| A plan bar appears for multi-step work; shell output opens in a live panel | `plan.bar: false`, `shell.liveOutput.autoOpen: false` |
| Stuck sessions are nudged, interrupted and resumed, or their job cancelled | `maintenance.stuck.mode: "shadow"` (only logs) or `"off"` |
| Long idle sessions get a summary prepared and applied when you come back | `modules.idleCompact: false` |
| Learning: a memory reminder in long sessions, a daily review, Claude Code memories imported when you turn it on | `advisor.learn.nudge.enabled`, `advisor.learn.daily.enabled`, `memory.import.claude.enabled`: `false` |
| A repository's own apex settings count only after you accept them | `projectConfig.trust: "always"` |

Turn off a part by writing its key in the options of the apex entry in `opencode.json`:

```jsonc
{
  "plugins": [
    { "package": "opencode-apex", "options": { "modules": { "swarm": false }, "plan": { "bar": false } } }
  ]
}
```

To go back to the 2.4 behaviour of everything at once, see [MIGRATION-2.5.md](docs/MIGRATION-2.5.md).

## Requirements

- OpenCode V2, **2.7.0 or later**. An older version gets one warning and is not supported. A feature the version lacks turns itself off with one log line; the rest keeps working. It does not load in OpenCode V1. Details: [COMPAT.md](docs/COMPAT.md).
- On OpenCode 2.6, pin `opencode-apex@2.4.45`, the last release for it.
- Nothing else: OpenCode installs apex and its dependencies itself.

## Privacy and safety

- apex has no telemetry. It sends nothing to its authors.
- What leaves your machine goes where you already send data: your model providers, through OpenCode. The permission advisor sends the command and the recent activity of the session to the advisor model, and the daily review sends transcript text to the librarian model. Both use your OpenCode providers, and the text is redacted first.
- Voice sends audio or text to the provider you choose, and only after you choose one. A public URL, a git repository for memory and a model download exist only if you create or turn them on, and the download asks first.
- It asks first for: credentials (a dialog or a form on your phone), destructive commands, a repository's settings, and everything the advisor does not allow.
- It never stores a secret in plain text (`cred.env.mirror` is retired in 2.5: OpenCode 2.7.0 removed the env secrets it fed), never reads `~/.claude` except to import memories (read only), and never opens a public URL on its own.
- Redaction is pattern based: it catches the secrets it knows. Read [SECURITY.md](SECURITY.md) for what each protection covers and does not, and how to report a problem.

## The first five minutes

```text
/apex-tour                 a 3-minute tour with live demos on your machine
/apex-config               every setting that differs from the default, and where it comes from
/apex-plan                 the plan of the current task
/apex-grants               permissions apex remembers (revoke one with: /apex-grants revoke <id>)
/apex-swarm permissions    what each agent may do, and why
/apex-guard                what the guard allowed, denied and asked
/apex-risk                 what the newer risk classes would have asked
/apex-live-output          shell output in the terminal
```

On Desktop, open **Settings, then Plugins, then apex**. In the terminal, `/apex-settings` shows the same list.

## Modules

Each module has one switch, `modules.<name>`. The default is the state when you write nothing.

| Module | What it does | Default | Page |
| --- | --- | --- | --- |
| `redact` | Hides secrets from the model | on | [REDACT](docs/REDACT.md) |
| `cred` | Encrypted credential store, `apex_cred_*` tools | on (the file `cred.kdbx.enabled` is off until you create one) | [CRED](docs/CRED.md) |
| `guard` | Rules per agent, tool and path | on | [GUARD](docs/GUARD.md) |
| `advisor` | A model decides permissions; learning and recall | on | [ADVISOR](docs/ADVISOR.md) |
| `swarm` | Orchestrator and specialist subagents | on | [SWARM](docs/SWARM.md) |
| `plan` | Task list kept by apex, plan bar | on | [CONFIG](docs/CONFIG.md#plan) |
| `ui` | Forms, settings page, live output | on | [SETTINGS](docs/SETTINGS.md) |
| `idleCompact` | Summary of idle sessions | on | [CONFIG](docs/CONFIG.md#idle-compact) |
| `events`, `endpoints`, `automations` | Events, public URLs, webhooks, OpenCode automations | `events`, `endpoints` on (nothing starts until used); `automations` off since 2.5 (turn it on for automations on apex events) | [EVENTS](docs/EVENTS.md), [ENDPOINTS](docs/ENDPOINTS.md) |
| `tempAccess` | OpenCode's temporary folder without asking | on | [CONFIG](docs/CONFIG.md#turning-modules-on-and-off) |
| `extras` | Extra MCP servers (ast-grep is off) | on | [EXTRAS](docs/EXTRAS.md) |
| `agentRequest` | Per-agent request headers and body | on (does nothing without `agents.<id>.request`) | [AGENT-REQUEST](docs/AGENT-REQUEST.md) |
| `memorySync` | Share the wiki through a git repository | off | [MEMORY-SYNC](docs/MEMORY-SYNC.md) |
| `machines` | Start, suspend and destroy remote machines (experimental; apex turns on OpenCode's `machines` flag itself). A Machines panel does the same by hand, and its Setup view edits providers, machines and the variables each receives, through the settings review card. On since 2.5.1, which reverses the 2.5.0 default; before you downgrade to 2.5.0 or older, run `/apex-flags undo` | on | [MACHINES](docs/MACHINES.md) |
| `hostFlags` (a mode, not a module) | Propose or set OpenCode's experimental flags, never over yours | off | [HOST-FLAGS](docs/HOST-FLAGS.md) |

Voice and the workbench are not modules: they have their own keys (`voice.*`, `workbench.enabled`). Voice is off until you choose a speech model.

## Where settings are

You can leave all of this alone. When you need it:

- the options of the apex entry in the global `opencode.json` apply everywhere;
- your personal file for one project, and `.opencode/apex.jsonc` in a repository, apply to that project;
- the settings page writes the right file for you.

[CONFIG.md](docs/CONFIG.md) explains the order, the keys a repository may never set and the environment variables. [All settings](docs/CONFIG.md#all-settings) lists every key with its default. [`opencode-apex.jsonc`](opencode-apex.jsonc) is a commented file to copy from. Saving `opencode.json` reloads apex. After editing an `apex.jsonc` file, run `opencode reload`.

## Troubleshooting

- Nothing happens: run `opencode plugin list`, then look in OpenCode's log for lines starting with `[apex]`.
- A setting has no effect: run `/apex-config`. It shows which layer won and what was ignored.
- Something is too eager: find it in the table above and turn it off.
- A credential request does not appear: it opens in the Desktop app or the TUI, or as a one-time page for the OpenCode mobile app (`cred.mobile`). With nothing to answer it, it is cancelled.
- More: [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## Upgrading, and the beta channel

- From 2.4: read [MIGRATION-2.5.md](docs/MIGRATION-2.5.md). A key you wrote keeps its value. What was opt-in in 2.4 is now on.
- Update: `opencode plugin check` shows whether a newer version exists; `opencode plugin update opencode-apex` installs it; then `opencode reload`. `apex_stats` shows the version that runs. If that fails, see [MIGRATION-2.5.md](docs/MIGRATION-2.5.md#upgrade-check-and-go-back).
- Channels: `latest` is the stable release. `next` carries pre-releases (`2.5.0-beta.N` style). To follow it, install with `opencode plugin add opencode-apex@next`; use `opencode-apex@latest` to stay stable.
- Every change is in [CHANGELOG.md](CHANGELOG.md).

## Development

Bun and TypeScript. [AGENTS.md](AGENTS.md) has the layout, the commands, how to test and how to release. Everything is documented in [docs/](docs/README.md).

## Licence and credits

MIT, see [LICENSE](LICENSE). apex uses [OpenCode](https://opencode.ai)'s plugin API, [OpenTunnel](https://opentunnel.xyz) for public URLs, and the [KeePass](https://keepass.info) file format (KDBX) for credentials.

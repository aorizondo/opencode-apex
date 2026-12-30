# apex documentation

Start with the [README](../README.md) for what apex is and how to install it. This page helps you find the right page by task.

## I want to…

**Get started**
- install apex and check it works: [README](../README.md#install);
- take the tour of what it did for me: run `/apex-tour` ([README, first five minutes](../README.md#the-first-five-minutes));
- upgrade from 2.4, or try the beta: [MIGRATION-2.5.md](MIGRATION-2.5.md);
- fix something that does not work: [TROUBLESHOOTING.md](TROUBLESHOOTING.md);
- know which OpenCode versions work: [COMPAT.md](COMPAT.md).

**Change a setting**
- choose how much apex does on its own, in one place: [AUTONOMY.md](AUTONOMY.md);
- read apex in my language, or fix one: [LANGUAGE.md](LANGUAGE.md);
- find where settings live, which file wins, and what a repository may set: [CONFIG.md](CONFIG.md);
- look up one key and its default: [All settings](CONFIG.md#all-settings);
- use the settings page in the Desktop app or the terminal list: [SETTINGS.md](SETTINGS.md);
- see which defaults changed in 2.5 and how to go back: [MIGRATION-2.5.md](MIGRATION-2.5.md).

**Keep secrets out of the model**
- hide secrets in everything the model sees: [REDACT.md](REDACT.md);
- store credentials in an encrypted file and let agents use them without seeing them: [CRED.md](CRED.md).

**Get fewer permission prompts, safely**
- let a small model decide permission requests: [ADVISOR.md](ADVISOR.md);
- see and revoke what apex remembers: [GRANTS.md](GRANTS.md);
- write rules per agent, tool and path: [GUARD.md](GUARD.md);
- know what each agent role may do: [AGENT-DEFAULTS.md](AGENT-DEFAULTS.md).

**Get work done with several agents**
- orchestrator and specialist subagents with a model per task: [SWARM.md](SWARM.md);
- see a plan, its steps and progress: [CONFIG.md, Plan](CONFIG.md#plan);
- watch a long shell command while it runs: [LIVE-OUTPUT.md](LIVE-OUTPUT.md);
- dashboards, stuck-session watcher, memory manager, voice: [WORKBENCH.md](WORKBENCH.md);
- let sessions that stall move on by themselves: [WORKBENCH.md, stuck sessions](WORKBENCH.md#stuck-sessions).

**Remember things between sessions**
- bring in what Claude Code remembered: [MEMORY-IMPORT.md](MEMORY-IMPORT.md);
- keep the memory in a git repository shared by several machines: [MEMORY-SYNC.md](MEMORY-SYNC.md);
- how learning and recall work: [ADVISOR.md](ADVISOR.md).

**Wake an agent from outside OpenCode**
- send events from scripts, cron or webhooks: [EVENTS.md](EVENTS.md);
- turn events into OpenCode automations: [AUTOMATIONS.md](AUTOMATIONS.md);
- get a public URL or a verified webhook: [ENDPOINTS.md](ENDPOINTS.md).

**Use voice**
- read-aloud and phone-style calls: [WORKBENCH.md, voice](WORKBENCH.md#voice-read-aloud);

**Extend or tune OpenCode**
- set or switch off OpenCode's experimental flags: [HOST-FLAGS.md](HOST-FLAGS.md);
- start, suspend and destroy remote machines, by tool or from the Machines panel, and edit their providers there (experimental, unofficial, on by default since 2.5.1): [MACHINES.md](MACHINES.md);
- add MCP servers such as ast-grep: [EXTRAS.md](EXTRAS.md);
- send per-agent headers and body to the provider: [AGENT-REQUEST.md](AGENT-REQUEST.md);
- the deprecated browser module: [BROWSER.md](BROWSER.md).

**Change apex itself**
- [AGENTS.md](../AGENTS.md): layout, tests and release;
- report a vulnerability, and what each protection covers: [SECURITY.md](../SECURITY.md);
- what changed in each version: [CHANGELOG.md](../CHANGELOG.md).

## Older migrations

[2.0](MIGRATION-2.0.md) and [2.1](MIGRATION-2.1.md).

`docs/design/` holds internal design notes. They are history, not user documentation.

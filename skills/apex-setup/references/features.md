# Features: when to turn each on or off

Defaults checked against the schema of 2.5.0-beta.1 (`apexConfigSchema` and the module switches in `index.ts`; the full table is `docs/design/DEFAULTS-2.5.md`). "Global" means the key counts only from the global config or the personal file. Change one only when the person has the need in the middle column; show the diff first (rule zero of `SKILL.md`). A key the person wrote keeps its value.

## On by default (turn off with the value in the middle column)

| Key | Turn off (value) when | What it does and costs |
| --- | --- | --- |
| `modules.ui` (`false`) | no Desktop or TUI panels, forms or live output are wanted | the `apex-ui` RPC, plan bar, settings page, plan and decision forms |
| `workbench.enabled` (`false`) | no dashboards, usage store or proposals are wanted | usage rollup in the daemon, small logs on disk; proposals stay `supervised` |
| `maintenance.stuck.mode` (`"shadow"` logs only, `"supervised"` asks, `"off"`) | the person does not want sessions interrupted or resumed alone | rungs 1 to 3 act alone; the gate is `open` and closes itself after 2 false positives in 24 h |
| `modules.idleCompact` (`false`), `idleCompact.mode` (`"eager"`) | long sessions are not used or summaries cost too much | `hold` prepares one summary per idle session over 100k tokens (max `idleCompact.maxSummariesPerDay`) and applies it on a cold return |
| `swarm.safeDefaults` (`false`) | the person wants no extra prompts | external directories, destructive shell, a download piped into an interpreter and writing MCP tools ask; fills advisor `timeoutMs`, `conversationMessages`, `actions` and `strictLanes` where unset |
| `swarm.compactionAgent` (`false`) | the session's own model should write compactions | OpenCode's compaction agent runs on the fast tier unless the person gave it a model |
| `swarm.fanout.enabled` (`false`) | Code Mode must not start subagents | `apex_agent`, `apex_worker`, skill `apex-fanout`; limits `maxConcurrent`, `maxPerHour` |
| `advisor.learn.nudge.enabled` (`false`) | no memory reminders | one visible note after 60 turns or 400 tool calls without a memory write |
| `advisor.learn.daily.enabled` (`false`) | no daily review | model calls, up to `maxSessions` a run |
| `memory.import.claude.enabled` (`false`) | `~/.claude` must not be read | reads Claude Code memories in the background |
| `plan.checks`, `plan.progress`, `plan.todoAlias`, `plan.bar` (each `false`) | the matching behaviour is unwanted | `checks` executes the plan's shell commands (global); the others move steps, add a `todowrite` alias, draw the bar |
| `shell.unbuffer`, `shell.liveOutput.autoOpen` (each `false`) | the environment variables or the panel opening by itself are unwanted | two variables on every shell command; the live output panel opens when a command starts |
| `cred.env.inject` (`false`) | `.kdbx` entries must not reach shell commands | inert without `cred.kdbx.enabled` |
| `redact.source.enabled` (`false`) | the extra scan is unwanted | secrets are cleaned before OpenCode stores them |
| `projectConfig.trust` (`"always"`) | repositories are all trusted | `ask`: one form per repository config; until accepted it does not count |
| `modules.agentRequest` (`false`) | headers or body per agent (`agents.<id>.request`) must not reach the provider | does nothing while no agent has a `request`; temporary workaround until OpenCode sends them itself |

## Off by default (turn on when)

| Key | Turn on when | Cost or risk |
| --- | --- | --- |
| `modules.memorySync` | one wiki shared by several machines through a git repo (`memorySync.repo`, global) | the wiki is pushed to that repo: use a private one |
| `modules.hexTuning` | the person dictates with Hex and wants it to learn their names (`hexTuning.transcriber` must name a transcription model OpenCode lists; global) | their saved dictations go, as short clips, to that model and only to it; `supervised` (default) applies nothing without their approval. Docs: docs/HEX.md |
| `swarm.fanout.llm.enabled` | `apex_llm` (one generation, no tools) is wanted | never checked live; model calls |
| `swarm.explore.enabled` | low-risk delegations may go to a second model | experimental |
| `cred.kdbx.enabled` | credentials in a KeePassXC file apex alone writes | needs a password and creates a file |
| `cred.env.mirror` | only to switch between apex and OpenCode's `env_secrets` | OpenCode's table is plain text: do not enable unless the person accepts that |
| `extras.astGrep.enabled` | structural search and rewrite | downloads a package, adds tools |
| `advisor.learn.autoApply: "wiki"` | clean lessons go straight to the wiki (default `quoted`; skills are never auto-written) | less review |
| `advisor.learn.recall.embeddings.mode` (`shadow`, `hybrid`) | better recall by meaning | downloads a runtime and a model (about 270 MB) after explicit consent |
| `memory.store: "opencode"` | apex and OpenCode's `home_memory` share one folder (`/apex-memory-store migrate opencode`) | with both on, apex's automatic writers stop |
| `grants.profileTests` | `npm test`, `pytest`, `cargo test` and the like pass without a prompt | runs the project's tests unprompted |
| `workbench.autonomy: "unattended"` | proposals may apply alone, within a daily cap | changes without asking |
| `voice.enabled`, `voice.stt.model`, `voice.tts.model`, `voice.call.enabled` | dictation, read-aloud (OpenCode providers; apex has no engine) and a live voice call | audio or text goes to the provider named; the call default model is paid: a global-only choice |

## On by default, tunable

`modules.guard` (enforce; `guard.mode: "report"` only records), `modules.advisor` (`advisor.decisive: false` annotates instead of deciding), `modules.swarm`, `modules.plan`, `modules.redact`, `modules.cred`, `modules.events`, `modules.endpoints`, `modules.automations`, `modules.tempAccess`, `modules.extras`, `grants.profile` (`safe`), wiki recall, `tour.notice`. Turning a security module off is a global-only change: warn about what it stops protecting.

# Opt-in features: when to turn each on

Defaults checked against the schema of 2.4.29 (`apexConfigSchema` and the module switches in `index.ts`). "Global" means the key counts only from the global config or the personal file. Turn a feature on only when the person has the need in the middle column; show the diff first (rule zero of `SKILL.md`).

## Modules that are off by default

| Switch | Turn on when | Cost or risk |
| --- | --- | --- |
| `modules.ui` | the person uses the Desktop settings page, apex forms (plan approval, tour setup, advisor questions) or live output | none; needs a plugin reload |
| `modules.idleCompact` | long sessions on a provider with a long prompt cache; `idleCompact.mode: "hold"` prepares the summary while the cache is warm and applies it only on a cold return | model calls: one summary per idle period, at most `idleCompact.maxSummariesPerDay` a day. Do not combine with OpenCode's `idle_compaction` flag |
| `modules.memorySync` | one wiki shared by several machines through a git repo (`memorySync.repo`, global) | the wiki is pushed to that repo: use a private one; secret scan on, no force push |
| `hostFlags.mode` (`suggest` or `manage`; global) | the person wants OpenCode's experimental flags tuned to what apex already does | writes `experimental.*` in their global opencode.json (backup, `/apex-flags undo`); never over a flag they wrote. Docs: docs/HOST-FLAGS.md |
| `modules.agentRequest` | `agents.<id>.request` headers or body (OpenCode 2.x drops them) must reach the provider | temporary workaround until OpenCode sends them itself |

## Keys that are off by default (global unless noted)

| Key | Turn on when | Cost or risk |
| --- | --- | --- |
| `swarm.safeDefaults` | a careful baseline: external directories, destructive shell, a download piped into an interpreter and writing MCP tools ask | more prompts; your own rules still win |
| `swarm.fanout.enabled` | Code Mode scripts should fan work out (`apex_agent`, `apex_llm`, `apex_worker`, skill `apex-fanout`) | spends model tokens: limits `swarm.fanout.maxConcurrent` and `maxPerHour` |
| `swarm.strictLanes`, `swarm.compactionAgent` | oracle without web and a git-ops shell limited to git (strict lanes); OpenCode's compaction agent on the fast tier | strict lanes can refuse work a role did before |
| `redact.source.enabled` | the stored history itself must hold no secrets (`[SECRET:…]` markers, not values) | extra scanning per message |
| `cred.kdbx.enabled` | credentials in a KeePassXC file apex alone writes; `cred.env.inject` adds `.kdbx` entries with an `apex:env` field to shell commands | injection needs `redact` in `strict` mode |
| `cred.env.mirror` | only to switch between apex and OpenCode's `env_secrets` | OpenCode's table is plain text: do not enable unless the person accepts that |
| `advisor.learn.daily.enabled` | the librarian should review the day's sessions once a day | model calls, up to `maxSessions` a run |
| `advisor.learn.autoApply: "wiki"` | clean lessons go straight to the wiki (default `quoted`; skills are never auto-written) | less review |
| `advisor.learn.recall.embeddings.mode` (`shadow`, `hybrid`) | better recall by meaning | downloads a runtime and a model (about 270 MB) after explicit consent |
| `memory.store: "opencode"` | the memory lives in OpenCode's `home_memory` layout (`/apex-memory-store move opencode`, and `back`; checked copy, the old folder stays as a backup; going back keeps what was deleted or corrected meanwhile) | with `home_memory` on too, apex steps back: no automatic writers, no recall injection |
| `memory.import.claude.enabled` | import Claude Code memories in the background (`/apex-memory-import claude` by hand) | reads `~/.claude` |
| `plan.checks`, `plan.progress`, `plan.todoAlias`, `plan.bar` | steps with a check command run at turn end (`checks`, runs commands: global); edits move a step to in progress; a `todowrite` alias; the TUI plan bar (needs `modules.ui`) | `checks` executes shell commands |
| `grants.profileTests` | `npm test`, `pytest`, `cargo test` and the like pass without a prompt | runs the project's tests unprompted |
| `projectConfig.trust: "ask"` | repositories you do not control may bring apex settings | one form per repository |
| `shell.liveOutput.autoOpen`, `shell.unbuffer` | the live output panel opens by itself; Python and git flush their output | `unbuffer` adds two environment variables to every shell command |
| `voice.enabled`, `voice.tts.model`, `voice.call.enabled` | read-aloud (an OpenCode provider; apex has no engine) and a live voice call (apex does not dictate: Hex does) | audio or text goes to the provider named: a global-only choice |
| `autonomy: "manual"`, `"supervised"` or `"unattended"` | one level for how much apex does on its own, for functions without their own key | global or personal config only; `unattended` acts without the person |
| `workbench.enabled`, `maintenance.stuck.mode` | experimental dashboards and the stuck-session watcher (`shadow` only logs) | experimental; `unattended` acts without the person |

## On by default, tunable

`modules.guard` (enforce; `guard.mode: "report"` only records), `modules.advisor` (`advisor.decisive: false` annotates instead of deciding), `modules.swarm`, `modules.plan`, `modules.redact`, `modules.cred`, `modules.events`, `modules.endpoints`, `modules.automations`, `modules.tempAccess`, `modules.extras`, `grants.profile` (`safe`), wiki recall, `tour.notice`. Turning a security module off is a global-only change: warn about what it stops protecting.

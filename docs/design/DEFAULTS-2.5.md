> Internal notes, not user documentation: the inventory behind the defaults of 2.5. Built. For users: [MIGRATION-2.5.md](../MIGRATION-2.5.md).

# Defaults in 2.5

Inventory of every key whose default was off, `shadow`, `eager`, manual or otherwise conservative in 2.4.31, taken from the
zod schema (`core/config.ts`, walked with a script: 288 leaf keys) and from the module defaults in `index.ts`. "Owner" is the
decision that backs the new value (notes `apex-2-5-plan` and `apex-roadmap-2-4-x`, owner = the maintainer).

Rules used. ON when the owner decided it, or when it is local, cheap, reversible and tested. OFF when it needs a decision or a
resource of the person (a download, a paid model or provider, a voice model, a public tunnel, data sent to a third party, a
plain-text mirror of a secret) or was not verified live. A key the person set keeps its value; a key a repository may not set
stays that way (`SENSITIVE_CONFIG_PATHS` is unchanged). Every flipped feature degrades by itself (`hostHas`, `featureOff`,
`isolate` in `core/compat.ts`) on a host that lacks what it needs.

## Flipped to ON

| Key | 2.4.31 | 2.5 | Why | Cost | Owner |
|---|---|---|---|---|---|
| `maintenance.stuck.mode` | `shadow` | `unattended` | The watcher acts by default (rungs 1-3: note, interrupt and resume, cancel job; rung 6 reports) | none until a session is stuck; a few API calls then | 2026-12-21 "autonomía" |
| `maintenance.stuck.gate` | `earned` | `open` | Acts from day one, closes itself after 2 false positives in 24 h and falls back to supervised. The general `autonomy` never changes it (since 2.5.0-beta.6) | none | 2026-12-22 gate "al revés" |
| `maintenance.stuck.standalone` | `false` | `true` | The watcher is outside the workbench switch | none | 2026-12-22 |
| `workbench.enabled` | `false` | `true` | Stable parts (plan views, settings page, usage, memory manager, watcher) on; voice, embeddings, unattended proposals keep their own options | usage rollup in the daemon (read-only SQLite, CPU while rolling up), recall and attempt logs on disk (small JSONL), proposals shown to the person (`supervised`, nothing applied alone) | 2026-12-22 |
| `modules.ui` | off | on | The plan bar, live output, workbench, settings page and credential dialogs need the `apex-ui` RPC | one RPC namespace and the hidden `apex-call` agent registered | "workbench y modules.ui encendidos" |
| `modules.machines` | `false` (2.5.0-beta.6 to 2.5.0) | `true` (2.5.1) | Experimental and unofficial. apex writes OpenCode's `machines` flag itself, once, when nothing else sets it, so the tools work without a second switch. Reverses the decision of 2026-12-28 | a flag written in the global OpenCode config; billed machines and a shell on each machine, only on machines the person set up | 2026-12-29 "si apex lo enciende, opencode lo enciende" |
| `swarm.safeDefaults` | `false` | `true` | Asking before destructive shell, `external_directory` and writing MCP tools; also fills advisor `timeoutMs` 45000, `conversationMessages` 5, `actions`, and `strictLanes` where the person set none | more advisor decisions; a prompt to the person when the advisor does not allow | 2026-12-23 "ajustes de serie" |
| `swarm.compactionAgent` | `false` | `true` | OpenCode's `compaction` agent runs on the `fast` tier unless the person gave it a model | a cheaper/faster model writes summaries | "modelos de compaction del nivel rápido" |
| `swarm.fanout.enabled` | `false` | `true` | `apex_agent` and `apex_worker` for Code Mode | two tool entries in the `execute` listing (about +450 chars); child sessions cost model calls only when a script uses them (capped: 4 at once, 30/h) | 2026-12-21 fan-out |
| `idleCompact.mode` | `eager` | `hold` | Prepare the summary while the cache is warm, apply on return; minimum 100k tokens | one summary per idle session over 100k tokens, max 6/day | 2026-12-21 "compactación" |
| `modules.idleCompact` | off | on | The module that runs the above | none below 100k tokens | same |
| `advisor.learn.nudge.enabled` | `false` | `true` | Memory nudge after 60 turns or 400 tool calls without a memory write | a visible note and one extra turn every 4 h at most | 2026-12-21 "nudge activado" |
| `advisor.learn.daily.enabled` | `false` | `true` | Daily pass of the librarian over sessions not yet processed | up to 60k characters of transcript to the librarian model once a day | 2026-12-21 |
| `plan.checks` | `false` | `true` | Runs a step's `check` command at the end of the turn, under the agent's permission rules | a shell command per step with a `check` | 2026-12-21 plan |
| `plan.progress` | `false` | `true` | Edits on a step's `files` move it to in progress | none | same |
| `plan.todoAlias` | `false` | `true` | `todowrite` tool over the plan, so the native sidebar works; not registered when OpenCode's own is on | one tool (about +680 chars) | same |
| `plan.bar` | `false` | `true` | apex's own Plan bar (TUI sidebar slot, Desktop); invisible with no plan | none | same |
| `shell.unbuffer` | `false` | `true` | `PYTHONUNBUFFERED`, `GIT_FLUSH` for shell commands, never over a set variable | none | 2026-12-22 salida en vivo |
| `shell.liveOutput.autoOpen` | `false` | `true` | The live output view opens when a command starts in the session on screen | a panel opening by itself | same (see open question in the report) |
| `cred.env.inject` | `false` | `true` | `.kdbx` entries with an `apex:env` field go into the shell environment; inert while `cred.kdbx.enabled` is off | none | 2026-12-21 secretos |
| `redact.source.enabled` | `false` | `true` | Secrets are cleaned before OpenCode stores them (tool results, the person's message, step notes); strict mode only | regex scan of new text (cached, measured < 50 ms per step) | 2026-12-21 secretos |
| `projectConfig.trust` | `always` | `ask` | A repository's apex settings count after the person accepts them, asked the first time | one form per repository config (per content hash); with no UI the repository layer does not count | 2026-12-21 confianza por repo |

## Kept OFF

| Key | Value | Why | Cost if turned on |
|---|---|---|---|
| `swarm.fanout.llm.enabled` | `false` (was `true` under `fanout.enabled`) | `apex_llm` was never seen generating live (free quota exhausted) | one tool, model calls |
| `cred.env.mirror` | `false` | Retired in 2.5: OpenCode 2.7.0 removed env secrets, so the key does nothing. It was off, and it copied secrets in plain text into OpenCode's database | none now |
| `cred.kdbx.enabled` | `false` | Needs a password (`APEX_CRED_KDBX_PASSWORD` or a key file) and creates a file: a decision of the person | a `.kdbx` file |
| `extras.astGrep.enabled` | `false` | Runs `npx ast-grep-edit-mcp@0`: a package download, and more tools in the list | download, tools |
| `advisor.learn.recall.embeddings.mode` | `off` | Downloads a model (about 129-187 MB); the first use asks for consent | download, CPU, disk |
| `advisor.learn.recall.embeddings.model` | `hs-embed-1` (was `multilingual-e5-small`; since 2.5.0-beta.6) | Only read once `mode` is on. A 2.4 config that set a `mode` and no `model` keeps e5-small (`keepTwoFourMeaning`): its index was built with it | a rebuild and a download, asked first |
| `modules.automations` | `false` (was `true`; since 2.5.0-beta.6) | The `apex` MCP server is what automations on apex events use, and the plan and workbench views in the chat. Webhooks and callbacks do not need it. Existing automations on `apex` are announced once each time OpenCode starts | the MCP server, a daemon bridge |
| `advisor.learn.autoApply` | `quoted` | `wiki` writes more to memory without approval; not decided | memory writes |
| `swarm.explore.enabled` | `false` | Sends a share of low-risk delegations to a second candidate model; experimental | model calls |
| `workbench.autonomy` | `supervised` | `unattended` applies proposals alone; stays behind its own option | changes without asking |
| `voice.enabled`, `voice.call.enabled` | `false` | Needs a voice model the person picks (none chosen = off); the call default is a paid realtime model | paid model, microphone |
| `voice.tts.model` | unset | Same: nothing chosen, no button. `voice.stt.*` was retired in 2.4.42 (dictation is not apex's) | provider calls |
| `modules.memorySync` | off | Needs a git repo the person owns; sends the wiki to it | network, third party |
| `modules.agentRequest` | on since 2.5.0-beta.2 (not kept off) | Sends what OpenCode drops (#49550). Inert without `agents.<id>.request`, and harmless once the host sends it too: headers and body come out the same | the owner, 2026-12-25 |
| `modules.browser` | off | Deprecated (OpenCode's `browse` replaces it) | Chromium over CDP |
| `memory.import.claude.enabled` | `false` (was `true` in 2.5.0-beta.1 to beta.5; since 2.5.0-beta.6) | Reads `~/.claude/projects/<slug>/memory/*.md` (never writes there). Off by default: the owner confirmed on 2026-12-26 that it stays an option, off by default. A value written `true` stays on | disk reads every 60 min when on; imported entries go through the scanner and redaction | 2026-12-26 "memory.import.claude stays as an option" |
| `memory.store` | `apex` for an existing install; `opencode` for a new install with no value and no apex memory (since 2.5.0-beta.6, `NEW_INSTALL_STORE`) | Nobody with memory in apex's folder or a written value changes. Moving the wiki is `/apex-memory-store move` | a migration |
| `memory.sources` | `[]` | Paths only the person knows | disk reads |
| `projectConfig.accepted/rejected` | unset | Written by apex after the person answers | |
| `grants.profileTests` | `false` | Not in the notes; widens what is allowed without asking | fewer prompts |
| `swarm.strictLanes` | `false` (the schema default) | Becomes `true` through `swarm.safeDefaults` unless the person set it (as in 2.4.8) | |
| `advisor.learn.deliver` | `session` | `fork` stays an option, not the default | |
| `redact.mode`, `guard.*`, `advisor.*` | unchanged | Already on or enforcing | |

Public tunnels, `apex_callback_create` with `public: true`, and anything that sends data to a third party stay explicit calls:
no key turns them on.

## Duplicated defaults changed together

`core/stuck-rules.ts` `DEFAULT_STUCK_OPTIONS`, `core/memory-track.ts` `DEFAULT_NUDGE`, `redact.ts` and `cred.ts` default
objects, `index.ts` (`modules.ui`, `modules.idleCompact`, `modules.automations`, `shell.unbuffer`, memory import fallback), `core/module-state.ts`, `gui/settings-layout.ts` (`MODULE_DEFAULT_ON`).

## Where a 2.4 configuration keeps its meaning

`keepTwoFourMeaning` in `core/config.ts` (only keys the person left out):

- `modules.idleCompact: true` with no `idleCompact.mode` stays `eager`.
- `swarm.fanout.enabled: true` with no `llm.enabled` keeps `apex_llm` on.
- `maintenance.stuck.mode` set by hand: `standalone` stays `false` and `gate` stays `earned`; `workbench.enabled: false` set by hand also keeps `standalone: false`.
- `advisor.learn.recall.embeddings.mode` set by hand with no `model`: `model` stays `multilingual-e5-small`.
- `memory.store` written, or apex memory present: apex's folder, as in 2.4 (`resolveMemoryStore` in `core/memory-home.ts`).

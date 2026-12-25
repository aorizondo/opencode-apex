/**
 * Settings schema for the Desktop settings page (docs/SETTINGS.md): one entry per zod leaf of apexConfigSchema.
 * Types, enums, ranges and defaults come from the zod schema; sensitivity comes from SENSITIVE_CONFIG_PATHS
 * (config.ts). Only the one-line descriptions are written here, and a test asserts every zod key is covered.
 */

import { apexConfigSchema, isSensitiveConfigPath } from "./config.js"

export type SettingType = "boolean" | "number" | "string" | "enum" | "array" | "record" | "union"

export interface SettingEntry {
  readonly path: string
  /** Top-level block: the page's section. */
  readonly section: string
  readonly type: SettingType
  readonly values?: readonly string[]
  readonly min?: number
  readonly max?: number
  readonly default: unknown
  /** Needs the person's confirmation (settings.set returns `pending`). Global scope only. */
  readonly sensitive: boolean
  /** Value is never returned by settings.get (password, token, secret, header or environment). */
  readonly secret: boolean
  /** Only effective after the plugin loads again (modules, redaction, credentials, events, browser). */
  readonly requiresRestart: boolean
  readonly description: string
}

const DESCRIPTIONS: Record<string, string> = {
  "redact.mode": "strict: redact secrets in every message; warn: report them only",
  "redact.patterns": "Extra regex patterns to redact, on top of the bundles",
  "redact.bundles": "Built-in pattern bundles to enable",
  "redact.minConfidence": "Lowest confidence of a pattern that is redacted",
  "redact.allowlist": "Values never redacted",
  "redact.prefix": "Text before a redacted value's marker",
  "redact.suffix": "Text after a redacted value's marker",
  "redact.key": "Key material of the redaction vault: literal, env:VAR, file:path, hex: or base64: (secret)",
  "redact.restore.toolInput": "Restore redacted markers in tool input before running the tool",
  "redact.source.enabled": "Redact tool results and your messages BEFORE they are stored, so the saved history holds [SECRET:…] markers (2.4.14)",
  "redact.source.incremental": "With source redaction: remember per session how far the history was scanned, so it is not scanned again on every send (2.4.14)",
  "cred.minLength": "Shortest stored secret that is redacted",
  "cred.group": "Credential group the store belongs to",
  "cred.approval.minutes": "Minutes an approved credential proxy stays open",
  "cred.approval.uses": "Requests an approved credential proxy allows",
  "cred.mobile.enabled": "Credential forms and one-time page in the OpenCode mobile app",
  "cred.mobile.mode": "When the mobile app answers credential requests: fallback (at once when only stale or unfocused apex UIs are on the session, else after 3 s without a claim) or always",
  "cred.mobile.showSeconds": "Seconds the mobile page shows secret values",
  "cred.mobile.allowTyped": "Retired in 2.4.0 and ignored: the phone uses the secure page only",
  "cred.kdbx.enabled": "Store credentials in a KeePassXC (KDBX) file",
  "cred.kdbx.path": "KDBX file path",
  "cred.kdbx.password": "KDBX master password (secret, never shown)",
  "cred.kdbx.keyFile": "Key file for the KDBX database",
  "cred.kdbx.createIfMissing": "Create the KDBX file when it does not exist",
  "cred.kdbx.watch": "Reload the KDBX file when it changes on disk",
  "cred.env.inject": "Put .kdbx entries that have an apex:env field into the agent's shell commands; only the names reach the prompt (2.4.14)",
  "cred.env.mirror": "Keep those entries and OpenCode's env_secret table in step. WARNING: that table stores the values as PLAIN TEXT in OpenCode's database (2.4.14)",
  "extras.credentialUse.enabled": "Start the credential-use MCP server",
  "extras.credentialUse.package": "npm package of the credential-use MCP server",
  "extras.credentialUse.secretInput": "How secrets are entered: form in the UI or a local URL",
  "extras.credentialUse.urlAccess": "Who can reach the local secret-entry URL",
  "extras.credentialUse.approvalMinutes": "Minutes a credential approval lasts",
  "extras.credentialUse.approvalUses": "Uses a credential approval allows",
  "extras.credentialUse.environment": "Environment for the credential-use server (may hold secrets)",
  "extras.astGrep.enabled": "Start the ast-grep MCP server",
  "extras.astGrep.package": "npm package of the ast-grep MCP server",
  "extras.astGrep.root": "Root directory the ast-grep server searches",
  "extras.astGrep.environment": "Environment for the ast-grep server (may hold secrets)",
  "extras.mcp": "Extra MCP servers injected into OpenCode (may hold secrets)",
  "events.routing": "first: one automation per event; all: every matching automation",
  "events.subscriptions": "Event subscriptions that wake agents",
  "events.server.url": "Local URL of the apex events server",
  "events.server.publicUrl": "Public URL of the events server, for outside senders",
  "events.tools.enabled": "Expose tools.run to agents",
  "events.tools.allow": "Tools that tools.run may call",
  "events.tools.deny": "Tools that tools.run may never call",
  "events.tools.agent": "Agent that runs tools.run calls",
  "events.tools.timeoutMs": "Timeout of one tools.run call (ms)",
  "advisor.model": "Model of the permission advisor (string or fallback list)",
  "advisor.silentSentinel": "Advisor answers with a silent sentinel instead of a message",
  "advisor.failover.breakerAfterFailures": "Failures before the advisor model is skipped",
  "advisor.failover.breakerMinutes": "Minutes a failing advisor model stays skipped",
  "advisor.feed.maxPermissionChars": "Max characters of the permission request sent to the advisor",
  "advisor.feed.maxChars": "Max characters of the whole advisor feed",
  "advisor.feed.maxActivityChars": "Max characters of recent activity sent to the advisor",
  "advisor.related.enabled": "Find related sessions for the advisor",
  "advisor.related.content": "With OpenCode's sqlite_fts flag on, find antecedents by content through its session search tool; falls back to title similarity when it is off, missing, slow or fails (2.4.16)",
  "advisor.related.conflictWindowMinutes": "Minutes a conflicting session is considered recent",
  "advisor.related.activeWindowMinutes": "Minutes a related session counts as active",
  "advisor.related.similarity": "Minimum similarity of related sessions (0 to 1)",
  "advisor.related.maxResults": "Max related sessions shown",
  "advisor.related.groups": "Groups of related tools",
  "advisor.related.extractors": "Extractors that find related items",
  "advisor.hints.enabled": "Let the advisor review a session when it clashes with another one or a plan slips, and send a hint",
  "advisor.hints.minIntervalMinutes": "Minimum minutes between advisor reviews",
  "advisor.hints.maxPerSession": "Max hints per session",
  "advisor.hints.manyCallsThreshold": "Deprecated and ignored (removed in 3.0)",
  "advisor.learn.enabled": "Learn from finished sessions",
  "advisor.learn.afterIdleMinutes": "Idle minutes before a session is learned from",
  "advisor.learn.minUserTurns": "Min user turns before a session is learned from",
  "advisor.learn.minToolCalls": "Min tool calls before a session is learned from",
  "advisor.learn.memoryTools": "Tool name patterns that write memory",
  "advisor.learn.nudge.enabled": "Remind the agent to save memory during long sessions",
  "advisor.learn.nudge.maxTurns": "Turns after which the memory nudge can fire",
  "advisor.learn.nudge.maxToolCalls": "Tool calls after which the memory nudge can fire",
  "advisor.learn.nudge.cooldownMinutes": "Minutes between memory nudges",
  "advisor.learn.nudge.hidden": "Send the memory nudge as a hidden message",
  "advisor.learn.wiki.dir": "Directory of the learned wiki",
  "advisor.learn.wiki.apply": "Apply wiki changes proposed by learning",
  "advisor.learn.autoApply": "What learning writes to the wiki without asking: off, quoted (a quote of yours) or wiki (also agent or tool evidence, entities, daily cap)",
  "advisor.learn.recall.enabled": "Send the agent the wiki entries relevant to each message (no model; adds a few tokens per turn)",
  "advisor.learn.recall.maxItems": "Max wiki entries and hints per turn (0 to 10)",
  "advisor.learn.recall.maxChars": "Max characters of recall per turn (200 to 4000)",
  "advisor.learn.recall.maxSessionChars": "Max characters of recall per session until it is compacted",
  "advisor.learn.recall.sessions": "root: recall only in the main session; all: also in subagent sessions",
  "advisor.learn.recall.holdoutPct": "Share of sessions (0 to 100) held out of recall, to measure its effect; 0 delivers to everyone",
  "advisor.learn.recall.embeddings.mode": "off: no embeddings; shadow: ranked in the recall ledger only; hybrid: merged with the keyword search",
  "advisor.learn.recall.embeddings.model": "Embedding model used for recall: multilingual-e5-small (default, ~135 MB) or hs-embed-1 (hindsight-ai/hs-embed-1, ~186 MB, 8192 tokens, no prefixes; pinned by sha256; NOT proven on transformers.js 3.8.1, opt-in). Changing it rebuilds the index from scratch (one index file per model). The first use asks before downloading (2.4.16)",
  "advisor.learn.recall.embeddings.dim": "Dimensions of the recall embeddings",
  "advisor.learn.memoryPaths": "Memory file globs that learning may edit",
  "advisor.learn.beforeCompact.enabled": "Learn before a session is compacted",
  "advisor.learn.beforeCompact.timeoutMinutes": "Minutes allowed for the pre-compaction learning",
  "advisor.learn.afterCompact.enabled": "Learn after a session is compacted",
  "advisor.learn.consolidate.enabled": "Consolidate learned pages on a schedule",
  "advisor.learn.consolidate.everyHours": "Hours between consolidations",
  "advisor.learn.consolidate.maxLinesPerPage": "Max lines per consolidated page",
  "advisor.learn.promote.dir": "Directory where promoted learnings are written",
  "advisor.learn.deliver": "session: deliver learnings to the session; fork: to a forked session",
  "advisor.librarian.model": "Model of the learning librarian",
  "advisor.librarian.location": "Location of the librarian's workspace",
  "advisor.librarian.rotateAfterPasses": "Passes before the librarian session is rotated",
  "advisor.learn.daily.enabled": "Once a day the librarian reviews sessions it has not processed (restarts, sessions that never went idle), across projects. Bounded; skipped when OpenCode's home_memory is on (2.4.16)",
  "advisor.learn.daily.hour": "Local hour (0-23) from which the daily pass may start; after the machine was off it runs once, not once per missed day",
  "advisor.learn.daily.maxSessions": "Most sessions reviewed in one daily run",
  "advisor.learn.daily.maxChars": "Most transcript characters sent to the librarian in one daily run, over all sessions",
  "advisor.librarian.nightly": "Time of the nightly librarian run",
  "advisor.ask.timeoutMs": "Timeout of an advisor question to the person (ms)",
  "advisor.ask.maxPerSession": "Max advisor questions per session",
  "advisor.system": "System prompt of the advisor",
  "advisor.promptTemplate": "Prompt template of the advisor",
  "advisor.promptTemplateFile": "File with the advisor prompt template",
  "advisor.actions": "Actions the advisor may take on permissions",
  "advisor.decisive": "Advisor gives a decision instead of a suggestion",
  "advisor.evaluate": "ask-only: evaluate only questions; all: evaluate every permission",
  "advisor.timeoutMs": "Timeout of one advisor answer (ms)",
  "advisor.location": "Location of the advisor's workspace",
  "advisor.processContext": "Include running processes in the advisor context",
  "advisor.conversationContext": "Include the conversation in the advisor context",
  "advisor.conversationMessages": "Messages of the conversation sent to the advisor",
  "advisor.markRead": "Mark advisor notes as read",
  "guard.mode": "enforce: block what the rules deny; report: log only",
  "guard.fallback": "Decision when no rule matches: allow, deny, ask or keep",
  "guard.keep": "Decisions kept in the guard report",
  "guard.agents": "Guard rules per agent",
  "grants.enabled": "Remember granted permissions",
  "grants.fromUser": "Grants created from the person's answers",
  "grants.fromAdvisor": "Grants created from the advisor's answers",
  "grants.ttlDays": "Days a grant lasts",
  "grants.maxPerProject": "Max grants per project",
  "grants.profile": "safe: built-in safe profile; off: none",
  "grants.profileTests": "Run the profile tests",
  "grants.allow": "Permissions granted outright",
  "swarm.tiers.orchestrator": "Model tier of the orchestrator agent",
  "swarm.tiers.fast": "Model tier for fast subagents",
  "swarm.tiers.specialist": "Model tier for specialist subagents",
  "swarm.tiers.deep": "Model tier for deep subagents",
  "swarm.tiers.vision": "Model tier for vision subagents",
  "swarm.agents": "Per-agent swarm settings",
  "swarm.house": "House style text added to swarm agents",
  "swarm.reviewDays": "Days before a swarm review is due",
  "swarm.quotaCooldownMinutes": "Minutes a model stays out after its quota ends",
  "swarm.fallbackProviders": "Providers used when a model is out of quota",
  "swarm.resumeOnQuota": "Resume work when the quota comes back",
  "swarm.autoAllow": "Allow swarm permissions without asking",
  "swarm.strictLanes": "Strict lanes: oracle without web, git-ops shell limited to git and gh",
  "swarm.safeDefaults": "Safe defaults: destructive commands, outside paths and MCP writers ask; advisor locked and tuned (global only)",
  "swarm.stateFile": "File with the swarm state",
  "swarm.explore.enabled": "Enable the explore subagent",
  "swarm.explore.rate": "Share of tasks sent to explore (0 to 1)",
  "swarm.fanout.enabled": "Let Code Mode scripts fan work out to swarm subagents with apex_agent, apex_llm and apex_worker (global only; spends quota)",
  "swarm.fanout.maxConcurrent": "Fan-out children running at once per root session",
  "swarm.fanout.maxPerHour": "Fan-out children a root session may start in a rolling hour",
  "swarm.fanout.deadlineMinutes": "Minutes a fan-out child may run before it is stopped",
  "swarm.fanout.overflow": "Over the concurrency limit: queue the call (queue) or fail it at once (fail)",
  "swarm.fanout.llm.enabled": "Offer apex_llm (one text generation, no tools) while the fan-out is on",
  "swarm.fanout.llm.maxPerHour": "apex_llm calls per root session in a rolling hour",
  "swarm.fanout.workers.enabled": "Offer apex_worker (a child that keeps its context over several asks) while the fan-out is on",
  "swarm.fanout.workers.idleMinutes": "Minutes an idle worker stays open before it is closed",
  "idleCompact.afterMinutes": "Idle minutes before a root session is compacted",
  "idleCompact.minContextTokens": "Min context tokens before idle compaction runs",
  "idleCompact.mode": "eager: compact after the idle time, always; hold: prepare while the cache is warm, apply only if it is cold when you return",
  "idleCompact.minTokens": "Hold mode: min context tokens before a summary is prepared",
  "idleCompact.cacheMinutes": "Hold mode: minutes the provider keeps the prompt cache (unset: the model's own, else 60)",
  "idleCompact.applyOn": "Hold mode: apply the held summary when you return with a cold cache (resume) or when the cache expires (expiry)",
  "idleCompact.maxSummariesPerDay": "Hold mode: most summaries prepared per day",
  "swarm.compactionAgent": "Run OpenCode's compaction agent on the fast tier unless you gave it a model",
  "memorySync.repo": "Git repo that holds the shared memory (git@, ssh://, https:// without credentials)",
  "memorySync.branch": "Branch of the memory repo",
  "memorySync.dir": "Folder of the repo that holds the wiki",
  "memorySync.intervalMinutes": "Minutes between memory syncs (min 5)",
  "memorySync.machine": "Name of this machine in sync commits (default: hostname)",
  "notes.ephemeral": "Send notes that leave no trace in the session",
  "plan.minSteps": "Min steps a plan needs",
  "plan.closeCheck": "Check the plan before it closes",
  "plan.dependencies": "warn, block or off: what to do with unmet step dependencies",
  "plan.recite": "When the plan is repeated to the agent: always, after compaction or off",
  "plan.projectDir": "Keep plan files in the project directory",
  "plan.reminderEvery": "Steps between plan reminders",
  "plan.checks": "Let steps carry a check command that apex runs at the end of the turn (global config only)",
  "plan.checkTimeoutSec": "Seconds a step check may run before it is stopped (global config only)",
  "plan.progress": "Move a step to in progress when its files are edited, without the model",
  "plan.todoAlias": "Register a todowrite tool that keeps the plan (off when OpenCode's own todo list is on)",
  "plan.bar": "Show apex's Plan bar in the TUI sidebar (goal, steps with state, active child, elapsed time)",
  "tour.notice": "Show the apex tour notice",
  "tour.model": "Model used by the tour demos",
  "tour.demos.webhook": "ask: offer the webhook demo; off: never",
  "tour.demos.cred": "ask: offer the credentials demo; off: never",
  "ui.forms": "Show decision forms in the UI",
  "ui.clashForm": "Show a form when two sessions clash",
  "ui.breakerForm": "Show a form when the advisor breaker opens",
  "ui.panel.backend": "daemon, artifact or off: where the plan panel is served",
  "agents": "Prompt and model overrides per agent",
  "browser.mode": "in-app, external or auto: which browser apex drives",
  "browser.cdpUrl": "Chrome DevTools URL of an external browser",
  "browser.profile": "Browser profile to use",
  "browser.connectTimeoutMs": "Timeout to connect to the browser (ms)",
  "browser.reconnectSeconds": "Seconds between reconnect attempts",
  "browser.headers": "Headers sent to the browser endpoint (may hold secrets)",
  "browser.caFile": "CA certificate file for the browser endpoint",
  "browser.insecureSkipVerify": "Skip TLS verification of the browser endpoint",
  "modules.redact": "Module: secret redaction",
  "modules.cred": "Module: credentials",
  "modules.extras": "Module: extra MCP servers",
  "modules.agentRequest": "Module: agent request headers and body",
  "modules.swarm": "Module: swarm of subagents",
  "shell.unbuffer": "Add PYTHONUNBUFFERED and GIT_FLUSH to shell commands so their output arrives sooner (never overrides a variable already set)",
  "shell.liveOutput.autoOpen": "Open the Live output view when a command of the session you are looking at starts",
  "modules.idleCompact": "Module: compact idle sessions",
  "memory.import.claude.enabled": "Import Claude Code memories (~/.claude/projects/<slug>/memory) into the wiki in the background, by mtime and hash. One direction: apex never writes into ~/.claude. /apex-memory-import claude works without it (2.4.16)",
  "memory.import.claude.intervalMinutes": "Minutes between incremental Claude memory imports (min 5)",
  "memory.store": "Where apex keeps its memory: apex (default, <state>/apex/wiki) or opencode (the layout of OpenCode's home_memory: <data>/opencode/files/memory, docs/, scripts/; learned skills in <config>/skills). /apex-memory-store migrates by copy, with a dry run and an undo. Global or personal config only (2.4.16)",
  "memory.sources": "Folders or files of notes used as memory: a list of { path, glob?, project?, mode: index | ingest, watch? }. index (default) lets recall read the text and Markdown files in place, with caps, nothing copied; ingest hands new or changed files to the librarian as proposals. Global or personal config only (2.4.16)",
  "modules.memorySync": "Module: sync the wiki with a git repo",
  "modules.plan": "Module: plan task list",
  "modules.ui": "Module: UI forms and the apex-ui RPC",
  "modules.events": "Module: events, webhooks and callbacks",
  "modules.advisor": "Module: permission advisor",
  "modules.guard": "Module: guard meta-permissions",
  "modules.browser": "Module: browser (deprecated)",
  "modules.tempAccess": "Module: temp-directory access",
  "modules.endpoints": "Module: tunnels and webhook endpoints",
  "modules.automations": "Module: MCP events for OpenCode automations",
  "workbench.enabled": "Turn the workbench on: dashboards, memory manager and proposals",
  "workbench.autonomy": "manual: view only; supervised: each change asks; unattended: within the ceilings",
  "workbench.unattendedDailyCap": "Changes applied per day without asking, when autonomy is unattended",
  "workbench.watchDays": "Days an applied proposal stays under watch, and can be reverted on a regression",
  "usage.dbPath": "OpenCode database the usage store reads (read-only); auto finds it",
  "usage.rollupMinutes": "Minutes between usage rollups in the daemon",
  "maintenance.stuck.mode": "off: no stuck-agent detection; shadow: log only; supervised or unattended: act on the recovery ladder",
  "maintenance.stuck.busyWarnMin": "Minutes busy with no event before a session is reported as stuck",
  "maintenance.stuck.busyActMin": "Minutes busy with no event before an interrupt is proposed",
  "maintenance.stuck.jobSilentMin": "Minutes a background job may stay silent before it is a cancel candidate",
  "maintenance.stuck.pendingMin": "Minutes a permission or form may wait before the person is told",
  "maintenance.stuck.drainMax": "Failures in one session that stop it and report (interrupt does not fix them)",
  "maintenance.stuck.drainWindowMin": "Minutes over which the failures of one session are counted",
  "maintenance.stuck.mcpRetrySec": "Seconds of MCP retries before a warning",
  "maintenance.stuck.maxActionsPerHour": "Recovery actions per session per hour",
  "maintenance.stuck.unattendedMinDetections": "Shadow detections needed before rungs 1–3 may act unattended",
  "maintenance.stuck.unattendedMaxFalsePositives": "False positives allowed in those shadow detections before unattended stays off",
  "maintenance.stuck.childBusyWarnMin": "Minutes a swarm child may be busy with no event before it is reported (children are watched sooner than root sessions)",
  "maintenance.stuck.childBusyActMin": "Minutes a swarm child may be busy with no event before its own note and an interrupt",
  "maintenance.stuck.childJobSilentMin": "Minutes a busy child's background job may stay silent before it is a cancel candidate",
  "maintenance.stuck.childIdleMin": "Minutes a swarm child may sit idle after its run with no report in its parent's inbox",
  "maintenance.stuck.postCompactionMin": "Minutes a swarm child may stay quiet after a compaction before it is nudged to go on",
  "maintenance.stuck.orphanMin": "Minutes the orchestrator may sit idle with an unread child report or a stalled child before it gets one note",
  "maintenance.stuck.childEscalateMin": "Minutes between a child's own note and the next step",
  "maintenance.stuck.personQuietMin": "A session you wrote in within this many minutes is never touched by the watcher",
  "maintenance.stuck.childMaxActionsPerHour": "Recovery actions about one child per hour",
  "maintenance.stuck.childMaxActionsPerHourAll": "Recovery actions about all children together per hour",
  "maintenance.stuck.gate": "earned: unattended acts after reviewed shadow detections; open: acts from the first day and closes itself on false positives",
  "maintenance.stuck.gateWindowHours": "Hours over which false positives are counted by the open gate",
  "maintenance.stuck.gateCloseAtFalsePositives": "False positives in that window that close the open gate (it then falls back to supervised)",
  "maintenance.stuck.standalone": "true: the stuck watcher runs from its mode alone, without workbench.enabled; false: it needs the workbench (as before)",
  "projectConfig.trust": "always (default): a repository's apex settings count as soon as it brings them; ask: they count only after you accept them in a form (once per content). Global or personal config only (2.4.15)",
  "projectConfig.accepted": "Hash of the repository apex config you accepted for this project. Written by apex into your personal project file (2.4.15)",
  "projectConfig.rejected": "Hash of the repository apex config you rejected for this project. Written by apex into your personal project file (2.4.15)",
  "notifications.quietAgents": "Agents whose sessions send no push (attention notices still go out); global config only",
  "voice.enabled": "Turn voice on: dictation in the composer and read-aloud",
  "voice.stt.model": "Dictation model as providerID/modelID, as OpenCode lists it (a transcription model, e.g. groq/whisper-large-v3-turbo, or a self-hosted server declared in OpenCode); OpenCode holds its key and the clip leaves the machine; unset: no dictation (global config only)",
  "voice.stt.lang": "Dictation language (BCP-47 code, or auto)",
  "voice.stt.prompt": "Names and terms the dictation model should spell right (sent as its prompt; global config only)",
  "voice.tts.model": "Speech model as providerID/modelID, as OpenCode lists it (e.g. openai/gpt-4o-mini-tts, or a self-hosted server declared in OpenCode); OpenCode holds its key and the reply text leaves the machine; unset: no read-aloud (global config only); RPC voice.models lists them",
  "voice.tts.voice": "Voice name of the speech model, when it has several (unset: the model's default)",
  "voice.tts.voices": "Voice per language, as code to voice, e.g. es to ef_dora and en to af_heart",
  "voice.tts.format": "Audio asked from the speech model: wav, mp3, opus or pcm (not sent to Google models, which only answer raw PCM). Unset: wav, and pcm when the read streams, the audio that can be played while it is made",
  "voice.tts.stream": "Read-aloud that starts to sound while the audio is still being made (apex serves it to the window's player at a one-time loopback URL): auto (where the player is known to take a URL, Linux with ffplay), on (also macOS and Windows) or off (each part is played whole). Needs voice.tts.format unset, pcm or wav; anything that cannot stream falls back to part by part by itself",
  "voice.tts.linked": "Read-aloud in whole sentences: parts end at sentence ends, so the voice does not fall in the middle of a sentence (the model must read a newline as a paragraph break)",
  "voice.tts.speed": "Speaking speed of the speech model: 1 is normal (above 0)",
  "voice.tts.speeds": "Speaking speed per language, as code to speed, e.g. es to 1 and en to 0.85; a language not listed uses voice.tts.speed",
  "voice.tts.instructions": "How the speech model should speak, for models that take instructions (a tone, an accent)",
  "voice.call.enabled": "Voice call button in the composer: talk with a voice model that delegates work to this session (needs voice.enabled; global config only)",
  "voice.call.model": "Voice model of the call as providerID/modelID, e.g. openai/gpt-realtime-2.1 or openai/gpt-live-1.1; apex reads its URL and key from that model's entry in opencode.json (global config only)",
  "voice.call.voice": "Voice name the call's server takes (unset: the server's default)",
  "voice.call.instructions": "Extra instructions for the call's voice model, after apex's own",
  "voice.call.prompt": "The voice model's whole prompt, replacing apex's own: text or file:/path. It must still tell the model to call delegate (docs/CONFIG.md has the built-in one; global config only)",
  "voice.call.tools.hangUp": "Give the voice model a hang_up function that ends the call (Realtime; global config only)",
  "voice.call.tools.mute": "Give the voice model a mute function for your microphone; you unmute from the window (Realtime; global config only)",
  "voice.call.tools.custom": "Custom functions of the voice model: [{ name, description, parameters (JSON Schema) }]. A call goes to the brain or the session like a delegation, naming the tool and its arguments; apex runs nothing itself (Realtime; global config only)",
  "voice.call.transcription.enabled": "Ask the voice server for the transcript of what you say; without it Realtime sends none and requests carry only the model's wording (global config only)",
  "voice.call.transcription.model": "Transcription model asked of the voice server (gpt-transcribe; older ones such as whisper-1 take one language; global config only)",
  "voice.call.transcription.languages": "Expected spoken languages as ISO codes, e.g. [\"es\", \"en\"]; unset: the window's language, []: no hint (global config only)",
  "voice.call.turnDetection.type": "Turn detection of the voice server: server_vad or semantic_vad (Realtime; unset: the server's default; global config only)",
  "voice.call.turnDetection.silenceMs": "Silence in milliseconds that ends your turn, with server_vad (global config only)",
  "voice.call.brain.enabled": "A second, fast model decides what to do with what you say: asks, refuses, rewords, sends it to a session, answers a permission after your yes (off: requests go straight to the session; global config only)",
  "voice.call.brain.model": "Model of the call's brain: tier:fast, providerID/modelID, or a list in order (global config only)",
  "voice.call.silenceSeconds": "Silence after which the call asks whether you are still there; then it warns and hangs up, so a forgotten call does not go on spending (0: never)",
  "voice.call.workMinutes": "Minutes with work under way and nobody talking after which the call hangs up and leaves the work running (0: never)",
  "voice.call.source": "Microphone source of the call (a PulseAudio/PipeWire source name, e.g. an echo-cancel source); unset: the default source (global config only)",
  "voice.maxSeconds": "Longest dictated recording, in seconds (at most 24)",
}

/** Blocks whose change needs the plugin to load again (registration or engine built at load). */
const RESTART_BLOCKS = ["modules", "redact", "cred", "extras", "events", "browser", "maintenance", "voice", "memorySync", "memory"]

/** Values never returned by settings.get, whatever the key. */
const SECRET_PATHS = new Set(["redact.key", "browser.headers", "extras.mcp", "extras.credentialUse.environment", "extras.astGrep.environment"])

/** Secret by name: the last key ends in password, token or secret (not `secretInput`, not `minContextTokens`). */
export function isSecretSettingPath(path: string): boolean {
  return SECRET_PATHS.has(path) || /(password|token|secret)$/i.test(path.split(".").pop() ?? "")
}

/** zod leaves: path, zod type name, enum values and number bounds. Objects are walked; records and arrays are leaves. */
interface Leaf {
  path: string
  type: SettingType
  values?: string[]
  min?: number
  max?: number
}

/** Each leaf's zod node before unwrapping (default, preprocess…): `displayValue` parses a raw value with it. */
const leafSchemas = new Map<string, any>()

function unwrap(schema: any): any {
  let current = schema
  while (current?._def && ["ZodDefault", "ZodOptional", "ZodNullable", "ZodEffects"].includes(current._def.typeName)) {
    // ZodEffects (z.preprocess) wraps the real schema in `schema`, the others in `innerType`.
    current = current._def.typeName === "ZodEffects" ? current._def.schema : current._def.innerType
  }
  return current
}

function leavesOf(schema: any, path: string[] = [], out: Leaf[] = []): Leaf[] {
  const node = unwrap(schema)
  const typeName: string | undefined = node?._def?.typeName
  if (typeName === "ZodObject" && Object.keys(node.shape).length > 0) {
    for (const key of Object.keys(node.shape)) leavesOf(node.shape[key], [...path, key], out)
    return out
  }
  const leaf: Leaf = { path: path.join("."), type: "union" }
  switch (typeName) {
    case "ZodBoolean":
      leaf.type = "boolean"
      break
    case "ZodNumber":
      leaf.type = "number"
      for (const check of node._def.checks ?? []) {
        if (check.kind === "min") leaf.min = check.value
        if (check.kind === "max") leaf.max = check.value
      }
      break
    case "ZodString":
      leaf.type = "string"
      break
    case "ZodEnum":
      leaf.type = "enum"
      leaf.values = [...node._def.values]
      break
    case "ZodArray":
      leaf.type = "array"
      break
    case "ZodRecord":
    case "ZodObject":
      leaf.type = "record"
      break
    default:
      leaf.type = "union"
  }
  out.push(leaf)
  leafSchemas.set(leaf.path, schema)
  return out
}

function valueAt(node: unknown, path: string): unknown {
  let current: any = node
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined
    current = current[segment]
  }
  return current
}

let cached: SettingEntry[] | null = null

/** Every setting, in schema order. Values are the schema defaults; the page reads effective values with settings.get. */
export function settingsSchemaEntries(): SettingEntry[] {
  if (cached) return cached
  const defaults = apexConfigSchema.parse({})
  cached = leavesOf(apexConfigSchema).map((leaf) => {
    const top = leaf.path.split(".")[0]!
    return {
      path: leaf.path,
      section: top,
      type: leaf.type,
      ...(leaf.values ? { values: leaf.values } : {}),
      ...(leaf.min !== undefined ? { min: leaf.min } : {}),
      ...(leaf.max !== undefined ? { max: leaf.max } : {}),
      default: valueAt(defaults, leaf.path) ?? null,
      sensitive: isSensitiveConfigPath(leaf.path),
      secret: isSecretSettingPath(leaf.path),
      requiresRestart: RESTART_BLOCKS.includes(top),
      description: DESCRIPTIONS[leaf.path] ?? "",
    }
  })
  return cached
}

/** Keys that have no description yet (must be empty: a test asserts it). */
export function undescribedSettings(): string[] {
  return settingsSchemaEntries().filter((entry) => entry.description === "").map((entry) => entry.path)
}

/** Keys in DESCRIPTIONS that no zod leaf has (must be empty: a test asserts it). */
export function staleDescriptions(): string[] {
  const known = new Set(settingsSchemaEntries().map((entry) => entry.path))
  return Object.keys(DESCRIPTIONS).filter((path) => !known.has(path))
}

export function settingEntry(path: string): SettingEntry | undefined {
  return settingsSchemaEntries().find((entry) => entry.path === path)
}

/**
 * The value an enum key loads as, for display: a legacy boolean its schema maps (`advisor.learn.autoApply`:
 * `true` → `quoted`, `false` → `off`). Any other value, or one the schema rejects, is returned as written.
 */
export function displayValue(path: string, raw: unknown): unknown {
  if (typeof raw !== "boolean" || settingEntry(path)?.type !== "enum") return raw
  const parsed = leafSchemas.get(path)?.safeParse(raw)
  return parsed?.success && typeof parsed.data === "string" ? parsed.data : raw
}

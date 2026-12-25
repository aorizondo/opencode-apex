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
  "redact.mode": "Strict hides secrets in every message; warn only reports them.",
  "redact.patterns": "Your own regular expressions for secrets, on top of the built-in ones.",
  "redact.bundles": "Which built-in sets of secret patterns are on (aws, github, jwt…).",
  "redact.minConfidence": "Lowest confidence of a match that is hidden: low, medium or high.",
  "redact.allowlist": "Values that are never hidden.",
  "redact.prefix": "Text before a hidden value's marker.",
  "redact.suffix": "Text after a hidden value's marker.",
  "redact.key": "Key of the redaction vault, as a reference such as env:NAME or file:PATH. Never shown.",
  "redact.restore.toolInput": "Puts the real value back in a tool's input before the tool runs.",
  "redact.source.enabled": "Hides secrets in tool results and your messages before they are stored, so saved history holds markers only.",
  "redact.source.incremental": "Remembers how far each session was scanned so it is not scanned again on every send.",
  "cred.minLength": "Stored secrets shorter than this many characters are not hidden.",
  "cred.group": "Name of the group the credential store belongs to.",
  "cred.approval.minutes": "Minutes an approved credential stays open.",
  "cred.approval.uses": "How many requests an approved credential allows. 0: no limit.",
  "cred.kdbx.enabled": "Stores credentials in a KeePassXC (KDBX) file.",
  "cred.kdbx.path": "Where the KDBX file is.",
  "cred.kdbx.password": "Master password of the KDBX file, as a reference such as env:NAME. Never shown.",
  "cred.kdbx.keyFile": "Key file of the KDBX database, if it uses one.",
  "cred.kdbx.createIfMissing": "Creates the KDBX file when it does not exist.",
  "cred.kdbx.watch": "Reloads the KDBX file when it changes on disk.",
  "cred.mobile.enabled": "Credential forms and a one-time page in the OpenCode mobile app.",
  "cred.mobile.mode": "Fallback: the phone answers when no apex window does; always: it answers every time.",
  "cred.mobile.showSeconds": "Seconds the phone page shows secret values.",
  "cred.mobile.allowTyped": "Retired in 2.4.0 and ignored: the phone uses the secure page only.",
  "cred.env.inject": "Entries with an apex:env field become variables in the agent's shell commands; only their names reach the prompt.",
  "cred.env.mirror": "Keeps those entries in step with OpenCode's env_secret table. Warning: that table stores values as plain text.",
  "extras.credentialUse.enabled": "Starts the credential-use MCP server. auto starts it when needed.",
  "extras.credentialUse.package": "npm package that provides the credential-use server.",
  "extras.credentialUse.secretInput": "A form in the window, or a local web address.",
  "extras.credentialUse.urlAccess": "Loopback: this machine only; opentunnel: through the tunnel; both.",
  "extras.credentialUse.approvalMinutes": "Minutes a credential approval lasts.",
  "extras.credentialUse.approvalUses": "Uses a credential approval allows. 0: no limit.",
  "extras.credentialUse.environment": "Environment variables for the server. Each value is a reference; never shown.",
  "extras.astGrep.enabled": "Starts the ast-grep MCP server, which finds and rewrites code by its structure.",
  "extras.astGrep.package": "npm package that provides the ast-grep server.",
  "extras.astGrep.root": "Folder the ast-grep server searches. Empty: the project.",
  "extras.astGrep.environment": "Environment variables for the server. Each value is a reference; never shown.",
  "extras.mcp": "MCP servers apex adds to OpenCode, keyed by name. Edit their values one by one; secrets are never shown.",
  "events.routing": "First: an event starts one automation; all: every automation that matches.",
  "events.subscriptions": "Which events wake which agents, as a JSON list. Long lists are easier to edit in the file.",
  "events.server.url": "Local address of the apex events server.",
  "events.server.publicUrl": "Address outside senders use to reach the events server, such as a tunnel.",
  "events.tools.enabled": "Gives agents the tools.run function to call other tools.",
  "events.tools.allow": "Tools that tools.run may call. * means all.",
  "events.tools.deny": "Tools that tools.run may never call.",
  "events.tools.agent": "The agent that runs tools.run calls.",
  "events.tools.timeoutMs": "How long one tools.run call may take.",
  "advisor.model": "The model that reviews permission requests. A list is tried in order.",
  "advisor.silentSentinel": "The advisor answers with a marker instead of a message when it has nothing to add.",
  "advisor.failover.breakerAfterFailures": "Failures in a row before the advisor stops using a model for a while.",
  "advisor.failover.breakerMinutes": "Minutes a failing advisor model stays skipped.",
  "advisor.feed.maxPermissionChars": "Most characters of the permission request sent to the advisor.",
  "advisor.feed.maxChars": "Most characters of everything sent to the advisor.",
  "advisor.feed.maxActivityChars": "Most characters of recent activity sent to the advisor.",
  "advisor.related.enabled": "Shows the advisor other sessions that touch the same files or topic.",
  "advisor.related.content": "Searches session text, not only titles, when OpenCode allows it.",
  "advisor.related.conflictWindowMinutes": "Minutes within which another session counts as a possible clash.",
  "advisor.related.activeWindowMinutes": "Minutes a related session counts as still active.",
  "advisor.related.similarity": "How alike two sessions must be to count as related (0 to 1).",
  "advisor.related.maxResults": "Most related sessions shown to the advisor.",
  "advisor.related.groups": "Groups of projects that may share session details with each other, as a JSON list.",
  "advisor.related.extractors": "Per tool, which arguments name what it touches and which tools change things, as a JSON list.",
  "advisor.hints.enabled": "The advisor reviews a session when it clashes with another or a plan slips, and sends a hint.",
  "advisor.hints.minIntervalMinutes": "Fewest minutes between two advisor reviews of a session.",
  "advisor.hints.maxPerSession": "Most hints sent to one session.",
  "advisor.hints.manyCallsThreshold": "Retired and ignored; it will be removed in 3.0.",
  "advisor.learn.enabled": "After a session ends, the librarian saves what is worth keeping in your wiki.",
  "advisor.learn.afterIdleMinutes": "Minutes a session must be idle before it is learned from.",
  "advisor.learn.minUserTurns": "A session needs at least this many of your messages to be learned from.",
  "advisor.learn.minToolCalls": "A session needs at least this many tool calls to be learned from.",
  "advisor.learn.memoryTools": "Name patterns of tools that write memory, so the librarian knows the agent already saved.",
  "advisor.learn.nudge.enabled": "In long sessions, reminds the agent to save what it learned.",
  "advisor.learn.nudge.maxTurns": "Turns after which the reminder can fire.",
  "advisor.learn.nudge.maxToolCalls": "Tool calls after which the reminder can fire.",
  "advisor.learn.nudge.cooldownMinutes": "Minutes between two reminders.",
  "advisor.learn.nudge.hidden": "Sends the reminder as a hidden message.",
  "advisor.learn.wiki.dir": "Folder of the learned wiki. Empty: apex's own folder.",
  "advisor.learn.wiki.apply": "Writes the wiki changes you approved.",
  "advisor.learn.autoApply": "Off: ask for everything; quoted: save what you said in your own words; wiki: also what agents and tools show.",
  "advisor.learn.recall.enabled": "Sends the agent the wiki entries that fit each message. No model call; a few tokens per turn.",
  "advisor.learn.recall.maxItems": "Most wiki entries and hints sent per turn (0 to 10).",
  "advisor.learn.recall.maxChars": "Most characters of recall per turn (200 to 4000).",
  "advisor.learn.recall.maxSessionChars": "Most characters of recall per session until it is compacted.",
  "advisor.learn.recall.sessions": "Root: only the main session; all: subagent sessions too.",
  "advisor.learn.recall.holdoutPct": "Share of sessions (0 to 100) that get no recall, to measure its effect. 0: everyone gets it.",
  "advisor.learn.recall.embeddings.mode": "Off: keywords only; shadow: rank by meaning but only log it; hybrid: mix both.",
  "advisor.learn.recall.embeddings.model": "Embedding model: multilingual-e5-small or hs-embed-1. Changing it rebuilds the index; the first use asks before downloading.",
  "advisor.learn.recall.embeddings.dim": "Number of dimensions of the embeddings. Leave it unless the model changes.",
  "advisor.learn.memoryPaths": "Globs of memory files that learning may edit.",
  "advisor.learn.beforeCompact.enabled": "Learns from a session just before it is compacted, so nothing is lost.",
  "advisor.learn.beforeCompact.timeoutMinutes": "Minutes allowed for that learning pass.",
  "advisor.learn.daily.enabled": "Once a day the librarian reviews sessions it has not processed, across projects. Skipped when OpenCode's home memory is on.",
  "advisor.learn.daily.hour": "Hour of the day (0-23) from which it may start. After the machine was off it runs once, not once per missed day.",
  "advisor.learn.daily.maxSessions": "Most sessions reviewed in one daily run.",
  "advisor.learn.daily.maxChars": "Most characters of conversation sent to the librarian in one daily run.",
  "advisor.learn.afterCompact.enabled": "Learns from a session just after it is compacted.",
  "advisor.learn.consolidate.enabled": "Merges and trims learned pages on a schedule.",
  "advisor.learn.consolidate.everyHours": "Hours between two tidy-ups.",
  "advisor.learn.consolidate.maxLinesPerPage": "Most lines a tidied page keeps.",
  "advisor.learn.promote.dir": "Folder where promoted learnings are written. Empty: apex's own folder.",
  "advisor.learn.deliver": "Session: into the session itself; fork: into a forked copy of it.",
  "advisor.librarian.model": "The model that writes your memory wiki. Default: the fast tier.",
  "advisor.librarian.location": "Folder where the librarian's own session runs.",
  "advisor.librarian.rotateAfterPasses": "Learning passes before the librarian starts a fresh session. 0: never.",
  "advisor.librarian.nightly": "Time of the librarian's nightly run, such as 03:00.",
  "advisor.ask.timeoutMs": "How long the advisor waits for your answer to a question.",
  "advisor.ask.maxPerSession": "Most questions the advisor may put to you in one session.",
  "advisor.system": "Replaces the advisor's built-in instructions.",
  "advisor.promptTemplate": "Template of the message sent to the advisor for each request.",
  "advisor.promptTemplateFile": "A file that holds the advisor's prompt template.",
  "advisor.actions": "Names of the tools the advisor judges. Empty: all of them.",
  "advisor.decisive": "The advisor gives a decision instead of a suggestion.",
  "advisor.evaluate": "Ask-only reviews only questions to you; all reviews every permission.",
  "advisor.timeoutMs": "How long to wait for one advisor answer.",
  "advisor.location": "Folder where the advisor's own session runs.",
  "advisor.processContext": "Tells the advisor which processes are running.",
  "advisor.conversationContext": "Tells the advisor what the conversation was about.",
  "advisor.conversationMessages": "How many recent messages the advisor gets.",
  "advisor.markRead": "Marks the advisor's and librarian's sessions read and archived after each pass.",
  "guard.mode": "Enforce blocks what your rules deny; report only logs it.",
  "guard.fallback": "What to do with a request no rule covers: allow, deny, ask, or leave OpenCode's answer.",
  "guard.keep": "How many recent decisions the guard report keeps.",
  "guard.agents": "Allow, deny and ask rules for each agent, as JSON.",
  "grants.enabled": "Remembers the permissions you grant so they are not asked again.",
  "grants.fromUser": "Remembers what you allow with once as a narrow permission.",
  "grants.fromAdvisor": "Remembers what the advisor allows as a narrow permission.",
  "grants.ttlDays": "Days a remembered permission stays valid; each use extends it. 0: no expiry.",
  "grants.maxPerProject": "Most remembered permissions kept for one project.",
  "grants.profile": "Safe lets read-only commands inside the project through without asking; off turns it off.",
  "grants.profileTests": "Also lets the exact test commands (npm test, pytest, cargo test…) through without asking.",
  "grants.allow": "Extra rules for the safe profile, as a JSON list of action and pattern.",
  "swarm.tiers.orchestrator": "The model of the agent that plans and hands out the work.",
  "swarm.tiers.fast": "The model for quick, cheap subagents.",
  "swarm.tiers.specialist": "The model for subagents that do focused coding work.",
  "swarm.tiers.deep": "The model for subagents that reason through hard problems.",
  "swarm.tiers.vision": "The model for subagents that read images.",
  "swarm.agents": "Overrides for single subagents, as a JSON object keyed by agent name.",
  "swarm.house": "Text added to the prompt of every swarm agent.",
  "swarm.reviewDays": "At most once in this many days, apex asks the orchestrator to re-pick models when new ones appear. Empty: not limited.",
  "swarm.quotaCooldownMinutes": "How long a model stays out of use after it runs out of quota.",
  "swarm.fallbackProviders": "Providers to try when a model is out of quota.",
  "swarm.resumeOnQuota": "Picks the work up again when a model's quota comes back.",
  "swarm.autoAllow": "Lets swarm agents use their own tools without asking each time.",
  "swarm.strictLanes": "The oracle agent gets no web access and the git agent runs only git and gh.",
  "swarm.safeDefaults": "Destructive commands, paths outside the project and MCP writers ask first, and the advisor agent gets no tools beyond its own.",
  "swarm.compactionAgent": "Runs OpenCode's compaction on the fast tier unless you chose a model for it.",
  "swarm.stateFile": "Where the swarm keeps its state between runs.",
  "swarm.explore.enabled": "Now and then tries another model of the same role in low-risk plan steps, to compare results.",
  "swarm.explore.rate": "Share of low-risk steps that try another model (0 to 1; 0.05 is 5 in 100).",
  "swarm.fanout.enabled": "Lets Code Mode scripts start swarm subagents. It spends model quota.",
  "swarm.fanout.maxConcurrent": "Most fan-out subagents running at the same time per session.",
  "swarm.fanout.maxPerHour": "Most fan-out subagents a session may start in an hour.",
  "swarm.fanout.deadlineMinutes": "Minutes a fan-out subagent may run before it is stopped.",
  "swarm.fanout.overflow": "Over the limit: queue the call, or fail it at once.",
  "swarm.fanout.llm.enabled": "Offers apex_llm: one text answer from a model, with no tools.",
  "swarm.fanout.llm.maxPerHour": "Most apex_llm calls a session may make in an hour.",
  "swarm.fanout.workers.enabled": "Offers apex_worker: a helper that keeps its context across several asks.",
  "swarm.fanout.workers.idleMinutes": "Minutes an idle worker stays open before it is closed.",
  "idleCompact.afterMinutes": "Minutes a main session sits idle before it is compacted.",
  "idleCompact.minContextTokens": "Context size below which idle compaction does not run. Empty: always.",
  "idleCompact.mode": "Eager compacts as soon as the idle time passes; hold prepares the summary and applies it only if the cache has gone cold.",
  "idleCompact.minTokens": "Hold mode: context size from which a summary is prepared.",
  "idleCompact.cacheMinutes": "Hold mode: minutes the provider keeps the prompt cache. Empty: the model's own, else 60.",
  "idleCompact.applyOn": "Hold mode: when you return to a cold cache (resume), or when the cache expires (expiry).",
  "idleCompact.maxSummariesPerDay": "Hold mode: most summaries prepared in a day.",
  "shell.unbuffer": "Adds PYTHONUNBUFFERED and GIT_FLUSH to shell commands so their output arrives sooner. A variable you already set wins.",
  "shell.liveOutput.autoOpen": "Opens the Live output view when a command starts in the session you are looking at.",
  "memorySync.repo": "Git address of the repository that holds the shared memory, without credentials in it.",
  "memorySync.branch": "Branch of the memory repository.",
  "memorySync.dir": "Folder of the repository that holds the wiki.",
  "memorySync.intervalMinutes": "Minutes between two syncs (at least 5).",
  "memorySync.machine": "Name used in sync commits. Empty: the host name.",
  "memory.store": "Apex: apex's own folder; opencode: the layout of OpenCode's home memory. /apex-memory-store moves it by copy.",
  "memory.import.claude.enabled": "Copies Claude Code memories into the wiki in the background. It never writes into ~/.claude.",
  "memory.import.claude.intervalMinutes": "Minutes between two imports (at least 5).",
  "memory.sources": "Folders or files used as memory, as a JSON list. Index reads them in place; ingest hands changes to the librarian.",
  "notes.ephemeral": "Sends apex's notes to the agent without keeping them in the session.",
  "plan.minSteps": "Fewest steps a task needs before apex makes a plan.",
  "plan.closeCheck": "Checks the plan is done before it closes.",
  "plan.dependencies": "What to do when a step starts before the steps it needs: warn, block or off.",
  "plan.recite": "When the plan is repeated to the agent: always, after compaction or off.",
  "plan.projectDir": "Keeps plan files in the project folder.",
  "plan.reminderEvery": "Steps between two plan reminders. 0: never.",
  "plan.checks": "Lets steps carry a command apex runs at the end of the turn.",
  "plan.checkTimeoutSec": "Seconds a step check may run before it is stopped.",
  "plan.progress": "Moves a step to in progress when its files are edited, without asking the model.",
  "plan.todoAlias": "Registers a todowrite tool that keeps the plan. Leave off when OpenCode's own todo list is on.",
  "plan.bar": "Shows the plan in the terminal sidebar: goal, steps, active child and time.",
  "tour.notice": "Shows the apex tour notice.",
  "tour.model": "The model the apex tour demos use.",
  "tour.demos.webhook": "Ask offers the webhook demo; off never does.",
  "tour.demos.cred": "Ask offers the credentials demo; off never does.",
  "ui.forms": "Shows decision forms in the window.",
  "ui.clashForm": "Shows a form when two sessions clash.",
  "ui.breakerForm": "Shows a form when the advisor stops after repeated failures.",
  "ui.panel.backend": "Where the plan panel is served from: daemon, artifact or off.",
  "workbench.enabled": "Turns on dashboards, the memory manager and proposals.",
  "workbench.autonomy": "Manual: view only; supervised: each change asks; unattended: acts within its limits.",
  "workbench.unattendedDailyCap": "Changes applied per day without asking, when autonomy is unattended.",
  "workbench.watchDays": "Days an applied proposal stays under watch, so it can be undone if things get worse.",
  "usage.dbPath": "OpenCode database the usage figures are read from (read-only). Auto finds it.",
  "usage.rollupMinutes": "Minutes between two usage rollups in the background service.",
  "maintenance.stuck.mode": "Off: nothing; shadow: only logs; supervised or unattended: acts on the recovery ladder.",
  "maintenance.stuck.busyWarnMin": "Minutes busy with no event before a session is reported as stuck.",
  "maintenance.stuck.busyActMin": "Minutes busy with no event before an interrupt is proposed.",
  "maintenance.stuck.jobSilentMin": "Minutes a background job may stay silent before it can be cancelled.",
  "maintenance.stuck.pendingMin": "Minutes a permission or form may wait before you are told.",
  "maintenance.stuck.drainMax": "Failures in one session that stop it and report. An interrupt does not fix them.",
  "maintenance.stuck.drainWindowMin": "Minutes over which the failures of one session are counted.",
  "maintenance.stuck.mcpRetrySec": "Seconds of MCP retries before a warning.",
  "maintenance.stuck.maxActionsPerHour": "Most recovery actions per session in an hour.",
  "maintenance.stuck.unattendedMinDetections": "Logged detections needed before the first rungs may act unattended.",
  "maintenance.stuck.unattendedMaxFalsePositives": "False alarms allowed among those detections before unattended stays off.",
  "maintenance.stuck.childBusyWarnMin": "Minutes a subagent may be busy with no event before it is reported.",
  "maintenance.stuck.childBusyActMin": "Minutes a subagent may be busy with no event before a note and an interrupt.",
  "maintenance.stuck.childJobSilentMin": "Minutes a busy subagent's background job may stay silent.",
  "maintenance.stuck.childIdleMin": "Minutes a subagent may sit idle after its run with no report in its parent's inbox.",
  "maintenance.stuck.postCompactionMin": "Minutes a subagent may stay quiet after a compaction before it is nudged.",
  "maintenance.stuck.orphanMin": "Minutes the orchestrator may sit idle with an unread child report before it gets a note.",
  "maintenance.stuck.childEscalateMin": "Minutes between a subagent's own note and the next step.",
  "maintenance.stuck.personQuietMin": "A session you wrote in within this many minutes is never touched.",
  "maintenance.stuck.childMaxActionsPerHour": "Most recovery actions about one subagent in an hour.",
  "maintenance.stuck.childMaxActionsPerHourAll": "Most recovery actions about all subagents together in an hour.",
  "maintenance.stuck.gate": "Earned: acts after reviewed detections; open: acts from day one and closes itself on false alarms.",
  "maintenance.stuck.gateWindowHours": "Hours over which the open gate counts false alarms.",
  "maintenance.stuck.gateCloseAtFalsePositives": "False alarms in that window that close the open gate; it falls back to supervised.",
  "maintenance.stuck.standalone": "On: the watcher runs from its mode alone; off: it needs the workbench.",
  "notifications.quietAgents": "Agents whose sessions send no phone push. Attention notices still go out.",
  "voice.enabled": "Turns on dictation in the composer and read-aloud.",
  "voice.call.enabled": "Adds a call button to the composer to talk with a voice model that works through this session. Needs Voice on.",
  "voice.call.model": "The voice model as providerID/modelID. apex reads its address and key from that model's entry in opencode.json.",
  "voice.call.voice": "Voice name the call's server takes. Empty: the server's default.",
  "voice.call.instructions": "Added to apex's own instructions for the voice model.",
  "voice.call.prompt": "Replaces apex's whole prompt for the voice model: text or file:/path. It must still tell the model to call delegate.",
  "voice.call.tools.hangUp": "Gives the voice model a hang_up function that ends the call.",
  "voice.call.tools.mute": "Gives the voice model a function to mute your microphone. You unmute from the window.",
  "voice.call.tools.custom": "Extra functions for the voice model, as a JSON list of name, description and parameters. apex runs nothing itself.",
  "voice.call.transcription.enabled": "Asks the voice server for a transcript of your speech. Without it requests carry only the model's wording.",
  "voice.call.transcription.model": "Transcription model asked of the voice server, such as gpt-transcribe.",
  "voice.call.transcription.languages": "Expected languages as codes, such as es, en. Empty: the window's language; an empty list: no hint.",
  "voice.call.turnDetection.type": "How the server decides you finished speaking: server_vad (silence) or semantic_vad (meaning). Empty: the server's default.",
  "voice.call.turnDetection.silenceMs": "Milliseconds of silence that end your turn, with server_vad.",
  "voice.call.source": "A PulseAudio or PipeWire source name, such as an echo-cancel source. Empty: the default.",
  "voice.call.brain.enabled": "A second, fast model decides what to do with what you say: ask, refuse, reword, send it to the session. Off: requests go straight to the session.",
  "voice.call.brain.model": "tier:fast, a providerID/modelID, or a list tried in order.",
  "voice.call.silenceSeconds": "Seconds of silence before the call asks if you are there, then hangs up. 0: never.",
  "voice.call.workMinutes": "Minutes with work under way and nobody talking before the call hangs up. The work goes on. 0: never.",
  "voice.stt.model": "A transcription model as providerID/modelID, as OpenCode lists it. OpenCode holds its key and the clip leaves this machine. Empty: no dictation.",
  "voice.stt.lang": "Language code such as es or en, or auto.",
  "voice.stt.prompt": "Names and terms the dictation model should spell right.",
  "voice.tts.model": "A speech model as providerID/modelID, as OpenCode lists it. OpenCode holds its key and the reply text leaves this machine. Empty: no read-aloud.",
  "voice.tts.voice": "Voice name of the speech model, when it has several. Empty: the model's default.",
  "voice.tts.voices": "A voice for each language, as JSON: {\"es\": \"ef_dora\", \"en\": \"af_heart\"}.",
  "voice.tts.speed": "1 is normal speed. Above 0.",
  "voice.tts.speeds": "A speed for each language, as JSON: {\"es\": 1, \"en\": 0.85}. Others use the general speed.",
  "voice.tts.instructions": "How the speech model should speak, for models that take instructions: a tone, an accent.",
  "voice.tts.format": "Audio asked from the speech model. Unset: wav, and pcm when the reading streams. mp3 and opus are never streamed. Google models only give raw audio.",
  "voice.tts.stream": "Start reading while the audio is still being made. auto: where the player can (Linux with ffplay); on: also try macOS and Windows; off: wait for each part.",
  "voice.tts.linked": "Reads in whole sentences so the voice does not stop mid-sentence.",
  "voice.maxSeconds": "Longest recording, in seconds.",
  "agents": "Extra prompt text and model for each agent, as a JSON object keyed by agent name.",
  "projectConfig.trust": "Always counts a repository's apex settings; ask waits until you accept them in a form.",
  "projectConfig.accepted": "Fingerprint of the repository settings you accepted. apex writes it; leave it alone.",
  "projectConfig.rejected": "Fingerprint of the repository settings you rejected. apex writes it; leave it alone.",
  "browser.mode": "Retired browser module: in-app, external or auto.",
  "browser.cdpUrl": "Retired: Chrome DevTools address of an external browser.",
  "browser.profile": "Retired: browser profile to use.",
  "browser.connectTimeoutMs": "Retired: milliseconds to connect to the browser.",
  "browser.reconnectSeconds": "Retired: seconds between reconnect attempts.",
  "browser.headers": "Retired: headers sent to the browser address. Values are references; never shown.",
  "browser.caFile": "Retired: CA certificate file for the browser address.",
  "browser.insecureSkipVerify": "Retired: skips TLS verification of the browser address.",
  "modules.redact": "Hides secrets from the model and from saved history.",
  "modules.cred": "Keeps passwords and tokens in a store the agent can use without seeing them.",
  "modules.extras": "Adds the extra MCP tool servers you configure to OpenCode.",
  "modules.agentRequest": "Sends the headers and body you set per agent to the model provider.",
  "modules.swarm": "An orchestrator plus helper agents, each on the model of its tier.",
  "modules.idleCompact": "Summarises a session that has been idle for a while to keep its context small.",
  "modules.memorySync": "Keeps your memory wiki in step with a git repository.",
  "modules.plan": "Keeps a task list for multi-step work and checks it as the agent goes.",
  "modules.ui": "Needed by this page, the credential forms and the plan panel.",
  "modules.events": "Receives webhooks and events from outside and wakes agents with them.",
  "modules.advisor": "A model that reviews permission requests and can answer them for you.",
  "modules.guard": "Applies your allow, deny and ask rules to every tool call.",
  "modules.browser": "Retired: use OpenCode's own browser tool instead.",
  "modules.tempAccess": "Lets agents use OpenCode's temporary folder without asking.",
  "modules.endpoints": "Lets agents open tunnels and webhook addresses.",
  "modules.automations": "Lets OpenCode automations be triggered by apex events.",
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

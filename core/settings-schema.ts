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
  /** Needs the OpenCode service restarted: a plugin reload is not enough (see RESTART_KEYS). */
  readonly requiresRestart: boolean
  readonly description: string
}

const DESCRIPTIONS: Record<string, string> = {
  "language": "Language of what apex writes for you: commands, notices and forms. Not set: the language of your OpenCode window or terminal. What a model reads is always English.",
  "autonomy": "How much apex does alone. Manual: only shows. Supervised: waits for your yes. Unattended: acts, undoable. Not set, or a function with its own key: as that says.",
  "redact.mode": "Strict replaces secrets with markers in everything sent to the model; warn leaves the text as it is and only writes a note in the log.",
  "redact.patterns": "Your own regular expressions for secrets, on top of the built-in ones.",
  "redact.bundles": "Which built-in sets of secret patterns are on (aws, github, jwt…). This list replaces the default one; sets such as pii or network are only used if you add them.",
  "redact.minConfidence": "Lowest confidence of a match that is hidden: low, medium or high.",
  "redact.allowlist": "Regular expressions: a detected secret that matches any of them is left visible.",
  "redact.prefix": "Text that opens the marker put in place of a hidden value. Changing it stops older markers from being restored.",
  "redact.suffix": "Text that closes the marker put in place of a hidden value. Changing it stops older markers from being restored.",
  "redact.key": "Key that encrypts hidden values, as env:NAME or file:PATH. Empty: apex keeps its own key. Changing it makes old markers unreadable. Never shown.",
  "redact.restore.toolInput": "Puts the real value back in a tool's input before the tool runs.",
  "redact.source.enabled": "Hides secrets in tool results and your messages before they are stored, so saved history holds markers only. Works only in strict mode.",
  "redact.source.incremental": "Only with 'Hide before saving': remembers how far each session was scanned so it is not scanned again on every send.",
  "cred.minLength": "Shortest secret apex will store and hide. Shorter ones are refused when added, and not hidden when read from the file.",
  "cred.group": "Name of the group inside the KeePassXC file where new credentials are saved. Existing entries in other groups are still used.",
  "cred.approval.minutes": "When you allow the agent to use a credential through a local proxy for a time, minutes that permission lasts.",
  "cred.approval.uses": "When you allow the agent to use a credential through a local proxy for a number of requests, how many. 0: 20 requests.",
  "cred.kdbx.enabled": "Stores credentials in a KeePassXC (KDBX) file.",
  "cred.kdbx.path": "Where the KDBX file is.",
  "cred.kdbx.password": "Master password of the KDBX file, as a reference such as env:NAME. Never shown.",
  "cred.kdbx.keyFile": "Key file of the KDBX database, if it uses one.",
  "cred.kdbx.createIfMissing": "Creates the KDBX file when it does not exist.",
  "cred.kdbx.watch": "Reloads the KDBX file when it changes on disk.",
  "cred.mobile.enabled": "Lets the OpenCode mobile app answer credential requests through a one-time page. Off: a request no apex window answers is cancelled.",
  "cred.mobile.mode": "Fallback: the phone form opens only if no apex window answers within about 3 seconds. Always: it opens at once beside the windows; the first answer wins.",
  "cred.mobile.showSeconds": "Seconds the phone page shows secret values.",
  "cred.mobile.allowTyped": "Retired and ignored: the phone uses the secure page only.",
  "cred.env.inject": "Entries with an apex:env field become variables in the agent's shell commands; only their names reach the prompt. Needs the KeePassXC file and strict redaction.",
  "cred.env.mirror": "Retired: does nothing. OpenCode 2.7.0 removed its env_secret table, so there is nothing to mirror into.",
  "cred.env.machines": "Machines, by name, that may receive these credential variables in their commands: { \"name\": [\"VAR\"] } or \"*\" for all. Empty: none.",
  "extras.credentialUse.enabled": "Retired: apex no longer starts a credential-use server; it manages credentials itself. Setting true or auto only logs a warning.",
  "extras.credentialUse.package": "Retired: apex no longer starts a credential-use server; it manages credentials itself. This setting does nothing.",
  "extras.credentialUse.secretInput": "Retired: apex no longer starts a credential-use server; it manages credentials itself. This setting does nothing.",
  "extras.credentialUse.urlAccess": "Retired: apex no longer starts a credential-use server; it manages credentials itself. This setting does nothing.",
  "extras.credentialUse.approvalMinutes": "Retired and ignored: apex no longer starts a credential-use server. Use the approval minutes of the credential store.",
  "extras.credentialUse.approvalUses": "Retired and ignored: apex no longer starts a credential-use server. Use the approval uses of the credential store.",
  "extras.credentialUse.environment": "Old: use the KeePassXC file settings. Only its CREDUSE_KDBX_* variables are still read, to find a credential file not set there. Never shown.",
  "extras.astGrep.enabled": "Adds the ast-grep MCP server, which finds and rewrites code by its structure. It is fetched with npx the first time and needs the ast-grep program installed.",
  "extras.astGrep.package": "npm package that provides the ast-grep server. It is downloaded and run with npx, so only name a package you trust.",
  "extras.astGrep.root": "Folder the ast-grep server searches. Empty: the project.",
  "extras.astGrep.environment": "Environment variables for the server. Each value is a reference; never shown.",
  "extras.mcp": "Rarely needed: OpenCode has mcp.servers in opencode.json. Only useful to share servers inside one apex config.",
  "events.server.url": "Address of this OpenCode server as scripts on this machine reach it. Leave empty to let apex find it.",
  "events.server.publicUrl": "Leave it empty: tunnel and remote-access addresses are found by themselves. Only for a fixed address of yours, like a domain behind a proxy.",
  "events.tools.enabled": "Lets programs outside OpenCode run one OpenCode tool and get its result (the tools.run call), with no model involved.",
  "events.tools.allow": "Tools that tools.run may call. * means all.",
  "events.tools.deny": "Tools that tools.run may never call.",
  "events.tools.agent": "The agent whose permissions apply to tools.run calls, unless a call names another one.",
  "events.sources": "Which events automations may use: opencode (OpenCode's own), external (webhooks, scripts, callbacks), plugins (other plugins', off by default). Global only.",
  "events.bridge": "daemon: one bridge for every project. process: one local process per project, less memory with three projects or fewer.",
  "events.tools.timeoutMs": "Milliseconds one tools.run call may take before it is stopped; a call can set its own.",
  "advisor.model": "The model that judges permission requests, answers questions and reviews sessions: provider/model, tier:fast or a list tried in order. Empty: OpenCode's model.",
  "advisor.silentSentinel": "In Claude Code (ACP bridge) sessions, apex's silent notes ask for an invisible character as the reply, so no filler sentence is added. No effect on other providers.",
  "advisor.failover.breakerAfterFailures": "Failures in a row (no answer, errors) after which the advisor is paused and permission prompts come straight to you.",
  "advisor.failover.breakerMinutes": "Minutes the advisor stays paused after too many failures; prompts come to you meanwhile. Then it tries again, with the next model if you listed several.",
  "advisor.feed.maxPermissionChars": "Most characters of recent session activity attached to one permission request. It never goes above the recent-activity limit.",
  "advisor.feed.maxChars": "Most characters of new session activity read in one background review or one learning pass.",
  "advisor.feed.maxActivityChars": "Most characters of recent activity sent to the advisor.",
  "advisor.related.enabled": "Keeps track of what each session touches. A write to something another session just changed becomes a question for you, and the advisor is shown related sessions.",
  "advisor.related.content": "Also finds related sessions by what they say, not only by title, when OpenCode's session search is available. Needs related sessions turned on.",
  "advisor.related.conflictWindowMinutes": "A write to something another session changed less than this many minutes ago becomes a question for you.",
  "advisor.related.activeWindowMinutes": "Minutes a related session counts as still active.",
  "advisor.related.similarity": "How alike the titles of two sessions must be (0 to 1) to count as related when they touch nothing in common.",
  "advisor.related.maxResults": "Most related sessions shown to the advisor.",
  "advisor.related.groups": "Groups of project folder names whose sessions may share details (what they touched, summaries) with each other. A list of lists, as JSON.",
  "advisor.related.extractors": "Per tool, which arguments name what it touches and which tools change things, as a JSON list.",
  "advisor.hints.enabled": "In the background, the advisor reviews a session that clashes with another or whose plan slips, and may send a hint. Each review uses a model call.",
  "advisor.hints.minIntervalMinutes": "Fewest minutes between two advisor reviews of a session.",
  "advisor.hints.maxPerSession": "Most hints sent to one session.",
  "advisor.hints.manyCallsThreshold": "Retired: does nothing. Kept only so old settings files still load.",
  "advisor.learn.enabled": "Main switch: when a session has been idle a while, the librarian (a model) saves what is worth keeping in your wiki. Off also stops recall.",
  "advisor.learn.afterIdleMinutes": "Minutes a session must be idle before it is learned from.",
  "advisor.learn.minUserTurns": "Fewest of your messages since the last review for a session to be learned from. Enough tool calls also qualifies it.",
  "advisor.learn.minToolCalls": "Fewest tool calls since the last review for a session to be learned from. Enough of your messages also qualifies it.",
  "advisor.learn.memoryTools": "Name patterns of the tools that read or write memory. Apex counts a call with a save-like name (save, write, ingest…) as the agent having saved.",
  "advisor.learn.nudge.enabled": "In long sessions, reminds the agent to save what it learned.",
  "advisor.learn.nudge.maxTurns": "Turns without saving to memory after which the reminder can fire.",
  "advisor.learn.nudge.maxToolCalls": "Tool calls without saving to memory after which the reminder can fire.",
  "advisor.learn.nudge.cooldownMinutes": "Minutes between two reminders.",
  "advisor.learn.nudge.hidden": "Retired: does nothing. Reminders always go to the model only.",
  "advisor.learn.wiki.dir": "Folder of the learned wiki. Empty: apex's own folder.",
  "advisor.learn.wiki.apply": "Lets apex write approved lessons, corrections and preferences into the wiki. Off: they go back to the session to save itself, and nothing is written automatically.",
  "advisor.learn.autoApply": "Off: all waits for your approval. Quoted: saves what a quote of your own message backs. Wiki: also your preferences, and every write needs a judge's yes.",
  "advisor.learn.recall.enabled": "Sends the agent the wiki entries that fit each message. No model call; a few tokens per turn.",
  "advisor.learn.recall.maxItems": "Most wiki entries and hints sent per turn (0 to 10). 0 turns recall off.",
  "advisor.learn.recall.maxChars": "Most characters of recall per turn (200 to 4000).",
  "advisor.learn.recall.maxSessionChars": "Most characters of recall per session until it is compacted.",
  "advisor.learn.recall.sessions": "Root: only the main session; all: subagent sessions too.",
  "advisor.learn.recall.holdoutPct": "Share of sessions (0 to 100) that get no recall, to measure its effect. Only applies while the workbench is on; 0: everyone gets it.",
  "advisor.learn.recall.embeddings.mode": "Off: keywords only; shadow: also rank by meaning but only log it; hybrid: mix both once a quality check passes. Needs the workbench on.",
  "advisor.learn.recall.embeddings.model": "Embedding model: hs-embed-1 (the default since 2.5) or multilingual-e5-small. Changing it rebuilds the index; the first use asks before downloading.",
  "advisor.learn.recall.embeddings.dim": "Retired: does nothing. The size comes from the model.",
  "advisor.learn.memoryPaths": "Patterns of files that count as memory: when the agent edits one with its file tools, apex counts it as saved.",
  "advisor.learn.beforeCompact.enabled": "Before an idle compaction, asks the agent to save what matters to memory. Only applies with idle compact on.",
  "advisor.learn.beforeCompact.timeoutMinutes": "Minutes to wait for that save before compacting anyway.",
  "advisor.learn.daily.enabled": "Once a day the librarian (a model) reviews sessions it has not processed, across projects. Skipped when OpenCode's home memory is on.",
  "advisor.learn.daily.hour": "Hour of the day (0-23) from which it may start. After the machine was off it runs once, not once per missed day.",
  "advisor.learn.daily.maxSessions": "Most sessions reviewed in one daily run.",
  "advisor.learn.daily.maxChars": "Most characters of conversation sent to the librarian in one daily run.",
  "advisor.learn.afterCompact.enabled": "When a session is compacted, the summary lists what was pending for memory and the agent is asked to save it.",
  "advisor.learn.consolidate.enabled": "From time to time the librarian merges duplicates and trims long pages in the wiki, only if it changed since the last time.",
  "advisor.learn.consolidate.everyHours": "Fewest hours between two tidy-ups (it only runs if the wiki changed).",
  "advisor.learn.consolidate.maxLinesPerPage": "Most lines a tidied page keeps.",
  "advisor.learn.promote.dir": "Folder where /learn-promote copies a learned skill. Empty: the skills folder in OpenCode's config.",
  "advisor.learn.deliver": "Where memory reminders go. Session: the session itself; fork: a throwaway copy, so your session gets no extra turn (Claude Code bridge only; otherwise session).",
  "advisor.librarian.model": "The model the librarian uses to write your memory wiki: a provider/model name, a tier such as tier:fast, or a list tried in order.",
  "advisor.librarian.location": "Folder where the librarian's own session runs.",
  "advisor.librarian.rotateAfterPasses": "Learning passes before the librarian starts a fresh session. 0: never.",
  "advisor.librarian.nightly": "Schedule of the librarian's nightly pass: a 5-field cron expression in local time, such as 0 3 * * *. It retires unused learned skills and tidies the wiki. Empty: none.",
  "advisor.ask.timeoutMs": "How long, in milliseconds, a working agent waits for the advisor to answer a question it asked. When time runs out, the agent gets an error.",
  "advisor.ask.maxPerSession": "Most questions one working session may ask the advisor. After that, further questions are refused.",
  "advisor.system": "Replaces the advisor's built-in instructions.",
  "advisor.promptTemplate": "Template of the message the advisor gets for each permission request. Placeholders such as {{action}} and {{resources}} are filled in.",
  "advisor.promptTemplateFile": "A file with the permission-request template, inside the project or your home folder. It is created with the default text if missing, and wins over the template above.",
  "advisor.actions": "Names of the tools the advisor judges; * stands for any run of characters (browse_*). Other tools are left as OpenCode decided. Empty: all of them.",
  "advisor.decisive": "On: the advisor's allow or deny is applied, and a deny blocks the call. Off: you still get the prompt, with the advisor's opinion shown next to it.",
  "advisor.evaluate": "ask-only: the advisor judges only requests that would have asked you. all: it also judges those already allowed, which is slower and uses the model on every tool call.",
  "advisor.timeoutMs": "How long to wait, in milliseconds, for the advisor's answer on one permission. If it runs out, you get the normal prompt.",
  "advisor.location": "Folder where the advisor's own session runs. Empty: a private temporary folder outside your projects, so your project's instruction files are not loaded.",
  "advisor.processContext": "For a kill, pkill or killall request, tells the advisor which processes would be hit and whether this conversation started them. Linux only.",
  "advisor.conversationContext": "Sends the advisor your most recent messages (only yours, with secrets masked) so it can see permissions you gave in the chat.",
  "advisor.conversationMessages": "How many of your most recent messages (not the model's) the advisor gets. Needs sharing the conversation turned on.",
  "advisor.markRead": "Marks the advisor's and librarian's sessions read and archived after each pass.",
  "guard.mode": "Enforce applies the rules (allow, deny, ask); report only logs what they would do and changes nothing.",
  "guard.fallback": "What to do with a request no rule covers: allow, deny, ask, or leave OpenCode's answer.",
  "guard.keep": "How many recent decisions the guard report keeps.",
  "guard.agents": "Allow, deny and ask rules for each agent, as JSON. The * key holds rules for every agent.",
  "grants.enabled": "Remembers permissions so they are not asked again. Off also turns off the safe profile.",
  "grants.fromUser": "Remembers what you allow (once or always) as a narrow permission.",
  "grants.fromAdvisor": "Remembers what the advisor allows as a narrow permission.",
  "grants.ttlDays": "Days a remembered permission stays valid; each use extends it. 0: no expiry.",
  "grants.maxPerProject": "Most remembered permissions kept for one project.",
  "grants.profile": "Safe lets read-only commands inside the project through without asking; off turns it off.",
  "grants.profileTests": "Also lets the exact test commands (npm test, pytest, cargo test…) through without asking.",
  "grants.allow": "Extra rules for the safe profile, as a JSON list of action and pattern. They need the profile on and count only from your global settings.",
  "swarm.tiers.orchestrator": "Model of the build agent, which splits the work, hands it out and checks it. One model or a list; the first available is used, after any the orchestrator saved.",
  "swarm.tiers.fast": "Model for the quick, cheap agents (explore, git-ops). One model or a list; the first available is used, after any the orchestrator saved itself.",
  "swarm.tiers.specialist": "Model of the agents that research and do focused coding (researcher, fixer). One model or a list; the first available is used, after any the orchestrator saved.",
  "swarm.tiers.deep": "Model for the agents that reason through hard problems (plan, oracle). One model or a list; the first available is used, after any the orchestrator saved itself.",
  "swarm.tiers.vision": "Model for the agent that reads images, screenshots and PDFs (observer). One model or a list; the first available is used, after any the orchestrator saved itself.",
  "swarm.agents": "Pins a model for single swarm agents, or turns them off, as a JSON object keyed by agent name (model, disabled).",
  "swarm.house": "Text added at the end of the prompts of the build and plan agents. The other swarm agents do not get it.",
  "swarm.reviewDays": "When new models appear, apex asks the orchestrator to re-pick models at most once in this many days. A model that disappears is handled at once.",
  "swarm.quotaCooldownMinutes": "How long a provider stays out of use after it runs out of quota or balance. All its models are skipped meanwhile.",
  "swarm.fallbackProviders": "Providers the orchestrator may switch to, without asking you, when a provider runs out of quota. For any other replacement it asks you first.",
  "swarm.resumeOnQuota": "When a provider runs out of quota, restarts your build or plan session right away on a model from another provider, instead of leaving it stopped.",
  "swarm.autoAllow": "Lets each swarm agent do the harmless things of its job (reading, inspection commands, edits in its own lane) without asking. Off: the swarm only adds restrictions.",
  "swarm.strictLanes": "The oracle agent loses web access, and the git-ops agent's shell is limited to git, gh, package-registry queries and inspection commands.",
  "swarm.safeDefaults": "Agents ask before destructive commands, downloads run as code, outside paths and MCP writers. Also turns on strict lanes and tightens the advisor, where unset.",
  "risk.classes": "Who answers each kind of risky call, as a JSON object keyed by class: advisor, person or off. A class left out keeps its default; the newer ones only record (/apex-risk).",
  "swarm.compactionAgent": "Runs OpenCode's compaction on the fast tier unless you chose a model. That model reads the whole history at full price, without the session's prompt cache.",
  "swarm.stateFile": "File where the swarm saves, between runs, the models it learned and the providers blocked by quota.",
  "swarm.explore.enabled": "Now and then tries another model of the same role in low-risk plan steps, to compare results.",
  "swarm.explore.rate": "Share of low-risk steps that try another model, from 0 (never) to 1 (all); 0.05 is 5 in 100. Only used with Try other models on.",
  "swarm.fanout.enabled": "Lets Code Mode scripts start swarm subagents. It spends model quota.",
  "swarm.fanout.maxConcurrent": "Most fan-out subagents running at the same time per session.",
  "swarm.fanout.maxPerHour": "Most fan-out subagents a session may start in an hour.",
  "swarm.fanout.deadlineMinutes": "Minutes a fan-out subagent may run before it is stopped.",
  "swarm.fanout.overflow": "When too many fan-out subagents are already running: wait for a free slot (up to ten minutes), or fail the call at once. The hourly limit always fails.",
  "swarm.fanout.llm.enabled": "With Fan-out from scripts on, offers apex_llm: one text answer from a model, with no tools.",
  "swarm.fanout.llm.maxPerHour": "Most apex_llm calls a session may make in an hour.",
  "swarm.fanout.workers.enabled": "With Fan-out from scripts on, offers apex_worker: a helper that keeps its context across several asks.",
  "swarm.fanout.workers.idleMinutes": "Minutes an idle worker stays open before it is closed.",
  "idleCompact.afterMinutes": "Eager mode: minutes a main session sits idle before it is compacted. Needs Compact idle sessions on.",
  "idleCompact.minContextTokens": "Eager mode: context size below which a session is not compacted. Empty: always compacts.",
  "idleCompact.mode": "Eager compacts as soon as the idle time passes; hold prepares the summary and applies it only if the cache has gone cold.",
  "idleCompact.minTokens": "Hold mode: context size from which a summary is prepared.",
  "idleCompact.cacheMinutes": "Hold mode: minutes the provider keeps the prompt cache. Empty: the model's own, else 60.",
  "idleCompact.applyOn": "Hold mode: when you return to a cold cache (resume), or when the cache expires (expiry).",
  "idleCompact.maxSummariesPerDay": "Hold mode: most summaries prepared in a day. Each one costs a model call over the whole context; 0 prepares none.",
  "shell.unbuffer": "Adds PYTHONUNBUFFERED and GIT_FLUSH to shell commands so their output arrives sooner. A variable you already set wins.",
  "shell.liveOutput.autoOpen": "Opens the Live output view when a command starts in the session you are looking at.",
  "shell.liveOutput.follow": "While the Live output view is on screen, a command that starts becomes the one it shows. Off: the command you picked stays.",
  "memorySync.repo": "Git address of the repository where your memory wiki is uploaded to share it between machines, without credentials in it. Required for memory sync.",
  "memorySync.branch": "Branch of the memory repository.",
  "memorySync.dir": "Folder of the repository that holds the wiki.",
  "memorySync.intervalMinutes": "Minutes between two syncs (at least 5).",
  "memorySync.machine": "Name used in sync commits. Empty: the host name.",
  "hexTuning": "Retired: does nothing. What apex kept is in apex/hex-tuning in OpenCode's state folder; you can delete it.",
  "hostFlags.mode": "OpenCode's experimental flags: off (hands off), suggest (shows them, you run /apex-flags apply) or manage (sets them when idle, never over yours).",
  "memory.store": "Where memory lives: apex's folder or OpenCode's. Changing this moves nothing: run /apex-memory-store move.",
  "memory.import.claude.enabled": "Copies Claude Code memories into the wiki in the background. It never writes into ~/.claude. Off by default.",
  "memory.import.claude.intervalMinutes": "Minutes between two imports (at least 5).",
  "memory.sources": "Folders or files of notes used as memory, as a JSON list of path, optional glob and mode. Index reads them in place; ingest sends changes to the librarian for the wiki.",
  "notes.ephemeral": "After apex wakes an idle agent with a note and it has answered, that note and answer are left out of what the model reads next.",
  "plan.minSteps": "Retired: does nothing. apex asks for a plan on multi-step tasks without using this number.",
  "plan.closeCheck": "When the main agent stops with plan steps still open, apex reminds it which ones; the plan closes by itself once every step is done.",
  "plan.dependencies": "When the agent delegates a step whose earlier steps are unfinished: warn tells it and delegates anyway, block refuses, off does nothing.",
  "plan.recite": "Adds the open plan to the end of each request of the main agent: always every time, after-compaction only after the conversation is compacted, off never.",
  "plan.projectDir": "Plan mode's plan files are also kept in the project's .opencode/plan folder, not only in your home folder.",
  "plan.reminderEvery": "Turns of the main agent, with an open plan and no delegation, before it is reminded to update the plan. 0: never.",
  "plan.checks": "Lets plan steps carry a shell command that apex runs at the end of the turn to prove the step done, with the writing agent's permissions. Global settings only.",
  "plan.checkTimeoutSec": "Seconds a step check may run before it is stopped.",
  "plan.progress": "Moves a step to in progress when its files are edited, without asking the model.",
  "plan.todoAlias": "Registers a todowrite tool that keeps the plan. Leave off when OpenCode's own todo list is on.",
  "plan.bar": "Shows the plan in the terminal sidebar: goal, steps and time. Needs the UI module and shows nothing until a plan exists.",
  "tour.notice": "After an install or update, writes one line to apex's log, once per version. It shows nothing in the chat; /apex-tour still works.",
  "tour.model": "Retired: does nothing. The tour runs in the current session, with that session's model.",
  "tour.demos.webhook": "Ask: the tour may offer a demo that publishes a temporary public web address, and only does it if you say yes. Off: that demo is blocked.",
  "tour.demos.cred": "Retired: does nothing. The credentials step of the tour is only explained, there is no demo.",
  "ui.forms": "Asks for decisions in forms in the window (plan approval, clashes, advisor stopped, tour setup) instead of plain text. Needs the windows and forms module on.",
  "ui.clashForm": "When two sessions write to the same thing, offers a form: continue, wait or see the other session. Needs the form switch and the advisor on.",
  "ui.breakerForm": "Shows a form when the advisor stops after repeated failures.",
  "ui.panel.backend": "Plan link of /apex-plan. Daemon: interactive page by apex (needs events and tunnels). Artifact: read-only page by OpenCode (needs its artifacts option). Off: none.",
  "workbench.enabled": "Turns on the experimental workbench: usage dashboards, stuck-session watcher, memory manager and proposed changes. Off, none of it runs.",
  "workbench.autonomy": "Manual: view only, nothing is applied. Supervised: each proposed change waits for your approval. Unattended: some kinds of change apply on their own, up to a daily limit.",
  "workbench.unattendedDailyCap": "How many changes apex may apply on its own per day, when autonomy is unattended. 0 means none.",
  "workbench.watchDays": "Days an applied proposal stays under watch, so it can be undone if things get worse.",
  "usage.dbPath": "OpenCode's database file; auto finds it. apex only reads it.",
  "usage.rollupMinutes": "How often, in minutes, the background service refreshes the usage summary. Only runs while the workbench is on; at most 1440 (a day).",
  "maintenance.stuck.mode": "Off: nothing. Shadow: only records. Supervised: warns you and prepares fixes for you to approve. Unattended: also nudges, interrupts and cancels jobs itself.",
  "maintenance.stuck.busyWarnMin": "Minutes a session may be busy with no event before it is reported as stuck. Subagents have their own limit.",
  "maintenance.stuck.busyActMin": "Minutes a session may be busy with no event before apex steps in: first a note to the agent, then an interrupt. Subagents have their own limit.",
  "maintenance.stuck.jobSilentMin": "Minutes a background job may stay silent before apex acts. A subagent's job can be cancelled; a script or shell command is only reported.",
  "maintenance.stuck.pendingMin": "Minutes a permission or form may wait before you are told.",
  "maintenance.stuck.drainMax": "Failed runs in one session, within the window below, before apex tells you about a failure loop. It does not interrupt the session: that would not fix it.",
  "maintenance.stuck.drainWindowMin": "Minutes over which the failures of one session are counted.",
  "maintenance.stuck.mcpRetrySec": "Seconds an MCP server may keep failing before apex offers to reconnect it. It never reconnects it without your approval.",
  "maintenance.stuck.maxActionsPerHour": "Most recovery actions per session in an hour.",
  "maintenance.stuck.unattendedMinDetections": "Detections you have reviewed that unattended mode needs before it may nudge, interrupt or cancel on its own. Only used with the earned gate.",
  "maintenance.stuck.unattendedMaxFalsePositives": "False alarms you may have marked for every batch of reviewed detections (the number above) before unattended mode stays off. Only used with the earned gate.",
  "maintenance.stuck.childBusyWarnMin": "Minutes a subagent may be busy with no event before it is reported.",
  "maintenance.stuck.childBusyActMin": "Minutes a subagent may be busy with no event before a note and an interrupt.",
  "maintenance.stuck.childJobSilentMin": "Minutes a busy subagent's background job may stay silent before apex steps in: the subagent gets a note first, and the job can be cancelled later.",
  "maintenance.stuck.childIdleMin": "Minutes a subagent may sit idle after its run with no report in its parent's inbox.",
  "maintenance.stuck.postCompactionMin": "Minutes a subagent may stay quiet after a compaction before it is nudged.",
  "maintenance.stuck.orphanMin": "Minutes the orchestrator may sit idle with an unread subagent report, or a stalled subagent, before it gets a note.",
  "maintenance.stuck.childEscalateMin": "Minutes between a subagent's own note and the next step.",
  "maintenance.stuck.personQuietMin": "Subagents and orchestrators you wrote in within this many minutes are left alone. It does not apply to other sessions.",
  "maintenance.stuck.childMaxActionsPerHour": "Most recovery actions about one subagent in an hour.",
  "maintenance.stuck.childMaxActionsPerHourAll": "Most recovery actions about all subagents together in an hour.",
  "maintenance.stuck.gate": "Unattended mode only. Earned: acts after enough detections you reviewed with few false alarms. Open: acts from day one and closes itself on false alarms.",
  "maintenance.stuck.gateWindowHours": "Hours over which the open gate counts false alarms.",
  "maintenance.stuck.gateCloseAtFalsePositives": "False alarms in that window that close the open gate; it falls back to supervised.",
  "maintenance.stuck.standalone": "On: the watcher runs from its mode alone. Off: it also needs the Workbench setting turned on.",
  "notifications.quietAgents": "Your own agents whose sessions send no phone push. apex's (advisor, librarian, butler) are always quiet. Attention notices still go out.",
  "voice.enabled": "Turns on voice: read-aloud and calls. Each part also needs its own setting, and Workbench must be on.",
  "voice.call.enabled": "Adds a call button to talk live with a voice model that passes your requests to this session. Your voice goes to its provider, which usually bills it. Needs Voice.",
  "voice.call.model": "The voice model as providerID/modelID, declared in your global opencode.json with the openai-realtime or openai-live protocol: any server that speaks it, yours included.",
  "voice.call.voice": "Voice name the call's server takes. Empty: the server's default.",
  "voice.call.instructions": "Added to apex's own instructions for the voice model.",
  "voice.call.prompt": "Replaces apex's whole prompt for the voice model: text or file:/path. It must still tell the model to call delegate.",
  "voice.call.tools.hangUp": "Gives the voice model a hang_up function: it says goodbye and the call ends. Only for OpenAI Realtime models, not GPT-Live.",
  "voice.call.tools.mute": "Gives the voice model a function to mute your microphone. You unmute from the window. Only for OpenAI Realtime models, not GPT-Live.",
  "voice.call.tools.custom": "Up to 12 extra functions for the voice model, as a JSON list of name, description and parameters. apex passes a call on to the session. OpenAI Realtime only.",
  "voice.call.transcription.enabled": "Asks the voice server for a transcript of your speech. Without it requests carry only the model's wording. Only for OpenAI Realtime models, not GPT-Live.",
  "voice.call.transcription.model": "Transcription model asked of the voice server, such as gpt-transcribe. Used only with Transcribe what you say on, for OpenAI Realtime models.",
  "voice.call.transcription.languages": "Expected languages as codes, such as es, en. Not set: the language of the window. An empty list []: no hint. Only for OpenAI Realtime models.",
  "voice.call.turnDetection.type": "How the server decides you finished speaking: server_vad (silence) or semantic_vad (meaning). Empty: the server's default. Only for OpenAI Realtime models.",
  "voice.call.turnDetection.silenceMs": "Milliseconds of silence that end your turn. Used only when Turn detection is server_vad.",
  "voice.call.source": "A PulseAudio or PipeWire source name. Empty: the default microphone, with echo cancellation. A name set here is used as is, without apex's echo cancellation.",
  "voice.call.mode": "What the butler looks after. session: only the open session. butler: all your sessions (Global in the window). direct: no butler, straight to the session (advanced).",
  "voice.call.agent": "An OpenCode agent for the voice model: its prompt (personality, tone, instructions) and the tools it allows. Empty: apex's own voice prompt. Works in both modes.",
  "voice.call.butler.agent": "An OpenCode agent for the butler: model, prompt, tools. Empty: apex's own. Apex adds a technical note and keeps the safeguards in code.",
  "voice.call.butler.model": "Model of the butler: tier:fast (a quick, cheap model apex picks), a providerID/modelID, or a list tried in order. Empty: the agent's own model, else tier:fast.",
  "voice.call.butler.actions.session": "Changes to what the butler may do in a Session call: name adds an action, -name takes it away. It never reaches another session. Empty: apex's list.",
  "voice.call.butler.actions.global": "Changes to what the butler may do in a Global call: -name takes an action away, such as -automation_create. Empty: all of them.",
  "voice.call.brain.enabled": "Old name (before 2.4.42). false is the same as Call mode: direct; true or unset, the butler. Call mode wins when both are set.",
  "voice.call.brain.model": "Old name (before 2.4.42) of Butler model, still read when that one is empty.",
  "voice.call.tools.delegate": "Gives the voice model the delegate function that passes your request on. Off: a voice that only talks and uses its own tools. OpenAI Realtime only.",
  "voice.call.tools.opencode": "OpenCode tools the voice may run, by name. Only those its agent allows outright, with that agent's permissions; nothing that asks is approved by voice.",
  "voice.call.permissionReading": "How the voice reads a permission: brief (what it does, to what, in which session), full (and the command, shortened) or notice (only that there is one, and its danger).",
  "voice.call.resumeAfterNoise": "A noise or a short uh-huh cuts the voice off. If no useful words follow, it goes on by itself from the sentence that was cut.",
  "voice.call.recentChat": "Whoever receives a request (the butler, or the session) also sees the recent talk of the call as unchecked context, secrets hidden. Off: only the request.",
  "voice.call.forcedOnScreen": "Permissions a guard rule forces to ask can be answered by voice like any other, after the voice reads what will run. On: those stay for the screen only.",
  "voice.call.desktop.enabled": "The Desktop app makes the call on your computer (microphone, speakers, voice socket), with any server. Off: the apex daemon of the server makes it.",
  "voice.call.desktop.credential": "The key the app may get. temporary: only a short-lived one the voice server gives; if it cannot, a call from another machine fails. any: the key itself.",
  "voice.call.web.enabled": "Call from the browser: the call button opens a page that uses your browser's microphone and speakers. OpenCode makes the connection, so no key reaches the page.",
  "voice.call.web.url": "Public address of the call page when the browser is on another computer, such as https://code.example.com/apex-call. Your reverse proxy sends it to Call page port.",
  "voice.call.web.port": "Port for your reverse proxy. It listens on every network interface and serves only the call page and its /room. Not set: only this computer can open it, on a free port.",
  "voice.call.confirm": "Ask before a call starts (\"Call this session?\"). Off: the call starts at once.",
  "voice.call.greeting": "A moment after the call connects, the voice says who answers, such as \"Aló, butler of my-server, go ahead\". It skips the greeting when you speak first.",
  "voice.call.crossServer": "Which butler reaches the sessions of the app's other servers, with their own permissions. Not set: only your local server's. true: any server's. false: none.",
  "voice.call.session": "Free parameters of the voice server's session as JSON (speed, reasoning...). What apex needs cannot be set here. Realtime only.",
  "voice.call.vocabulary.terms": "Your own words (names, terms) the voice and the transcription should hear right. Sent as hints to the transcription and in the voice model's instructions.",
  "voice.call.vocabulary.auto": "Adds terms of the open project and sessions, found by code, and learns the ones the butler corrects. Off: no clear gain measured (docs/WORKBENCH.md).",
  "voice.call.vocabulary.sure": "From this sound similarity (0 to 1) a heard word is handed over as a correction (heard X, probably Y). The original is always kept.",
  "voice.call.vocabulary.maybe": "From this sound similarity (0 to 1), below Sure, a heard word is handed over as a doubt (heard X, maybe Y?). Lower: nothing.",
  "voice.call.silenceSeconds": "Seconds of silence, with no work under way, before the call asks if you are there. If you stay quiet it warns you and then hangs up. 0: never.",
  "voice.call.workMinutes": "Minutes with work under way and nobody talking before the call hangs up. The work goes on. 0: never.",
  "voice.tts.model": "A speech model as providerID/modelID, as OpenCode lists it. The reply text leaves this machine, secrets hidden first (needs apex redaction on). Empty: no read-aloud.",
  "voice.tts.voice": "Voice name of the speech model, when it has several. Empty: the model's default.",
  "voice.tts.voices": "A voice for each language, as JSON: {\"es\": \"ef_dora\", \"en\": \"af_heart\"}. Only es and en are used, and they win over Read-aloud voice.",
  "voice.tts.speed": "1 is normal speed. Above 0.",
  "voice.tts.speeds": "A speed for each language, as JSON: {\"es\": 1, \"en\": 0.85}. Only es and en are used; others read at the general speed.",
  "voice.tts.instructions": "How the speech model should speak, for models that take instructions: a tone, an accent.",
  "voice.tts.format": "Audio asked from the speech model. Unset: wav, and pcm when the reading streams. mp3 and opus are never streamed. Google models only give raw audio.",
  "voice.tts.stream": "Start reading while the audio is still being made. auto: where the player can (Linux with ffplay); on: also try macOS and Windows; off: wait for each part.",
  "voice.tts.linked": "Reads in whole sentences so the voice does not stop mid-sentence.",
  "agents": "Extra text added at the end of each agent's prompt, as a JSON object keyed by agent name (promptAppend). It does not set models.",
  "projectConfig.trust": "Always: apex uses the apex settings a repository carries. Ask: it ignores them until you accept them in a form, and asks again if they change.",
  "projectConfig.accepted": "Fingerprint of the repository settings you accepted. apex writes it; leave it alone.",
  "projectConfig.rejected": "Fingerprint of the repository settings you rejected. apex writes it; leave it alone.",
  "browser.mode": "Only with the browser module on. In-app: apex never attaches a browser. External: attaches your Chromium when asked. Auto: waits to be asked, then acts as external.",
  "browser.cdpUrl": "Only used with the browser module on. Where to find Chromium's remote-debugging port: auto, a port such as 9222, or a ws:// or wss:// address.",
  "browser.profile": "Only used with the browser module on. Chromium profile folder to take the debugging port from; it wins over the address. Empty uses the address.",
  "browser.connectTimeoutMs": "Only used with the browser module on. Milliseconds to wait for each connection attempt to the browser.",
  "browser.reconnectSeconds": "Only used with the browser module on. Seconds to wait before attaching the browser again after it was lost; 0 means at once.",
  "browser.headers": "Only used with the browser module on. Extra headers sent when connecting to a remote browser behind a proxy. Values are references; never shown.",
  "browser.caFile": "Only used with the browser module on and a wss:// address. Certificate file of the authority that signed the proxy's certificate; empty uses the system's.",
  "browser.insecureSkipVerify": "Only with the browser module on and a wss:// address. Turns off the certificate check, so anyone could pose as the browser; for a quick test only.",
  "modules.redact": "Hides secrets from the model: they become markers, restored when a tool needs them. The saved conversation keeps originals unless source redaction is on.",
  "modules.cred": "Keeps passwords and tokens in a KeePass file the agent can use without seeing them. The file itself must be turned on in the credentials settings.",
  "modules.extras": "Adds the extra MCP tool servers you configure to OpenCode.",
  "modules.agentRequest": "Sends the headers and body you set per agent to the model provider.",
  "modules.swarm": "An orchestrator plus helper agents, each on the model of its tier.",
  "modules.idleCompact": "Summarises a session left idle for the time you set, to keep its context small. Each summary costs one model call.",
  "modules.memorySync": "Copies your memory wiki to a git repository you choose and back, so several machines share it. Needs the repository set in the memory sync settings.",
  "modules.plan": "Keeps a task list for multi-step work and checks it as the agent goes.",
  "modules.ui": "Turns on apex's windows and forms in OpenCode: this settings page, the decision and credential forms and the live shell output.",
  "modules.events": "Lets programs outside OpenCode send events to apex, wake agents and run OpenCode tools without a model. Automations and the plan link need it on.",
  "modules.advisor": "A model reviews each permission request and, unless advisor.decisive is off, answers allow or deny for you. It also hosts apex's memory tools.",
  "modules.guard": "Applies allow, deny and ask rules per agent to tool calls: apex's built-in ones plus any you add. In report mode it only records.",
  "modules.hexTuning": "Retired: does nothing. apex no longer tunes Hex; the words Hex learned stay in Hex.",
  "modules.browser": "Lets OpenCode's browser tools use a headless or remote Chromium. To use your own browser, use OpenCode's browse instead.",
  "modules.tempAccess": "Lets agents use OpenCode's temporary folder without asking.",
  "modules.endpoints": "Lets agents publish local ports and webhook addresses on public Internet URLs (through OpenTunnel), using a background helper process.",
  "modules.machines": "Experimental, on by default. Lets agents manage remote machines. apex turns on OpenCode's machines flag when nothing else sets it; false turns it off.",
  "machines.configFile": "Retired (2.5): does nothing. apex no longer reads apex-machines.json; its server, providers and environments go under machines.",
  "machines.server.url": "Experimental. The OpenCode server's HTTP address the machines use. Empty: the address apex already has. Global or personal only.",
  "machines.server.password": "Experimental. The server password: a literal, { \"env\": \"NAME\" }, { \"file\": \"PATH\" } or { \"cred\": \"NAME\" } (a stored credential). Global or personal only.",
  "machines.server.linkUrl": "Experimental. The WebSocket address a provider's machine dials when it differs from the server's address (a tunnel). Global or personal only.",
  "machines.providers": "Experimental. Provider name -> its steps create, connect, suspend and destroy (commands or HTTP requests) and vars. Global or personal only.",
  "machines.environments": "Experimental. Machine name -> its provider and vars. Global or personal only.",
  "machines.worker": "Experimental. The worker file a machine receives: { \"path\": P } or { \"url\", \"sha256\", \"version\" }. Empty: the worker bundled with apex. Global or personal only.",
  "machines.door.enabled": "Experimental, off. Serves the worker and join strings to machines that cannot reach this computer. Global or personal only.",
  "machines.door.host": "Experimental. The address the door listens on, in plain HTTP with no TLS. Empty: 127.0.0.1. Global or personal only.",
  "machines.door.port": "Experimental. The port the door listens on. Empty: chosen by the door. Global or personal only.",
  "machines.door.publicUrl": "Experimental. The public address machines reach the door at: http or https, origin only (no path, query or fragment). Empty: the daemon's tunnel. Global or personal only.",
  "machines.door.open": "Experimental, off. Lets any host join without a token; while it is on, fixed names are refused. Global or personal only.",
  "machines.door.fixed": "Experimental. Which machines the door may hand a join string to: names (only machines.door.fixedNames), any, or off. Global or personal only.",
  "machines.door.fixedNames": "Experimental. Machines the door may hand a join string to when fixed is names. Never a machine that receives secrets or one a provider manages. Global or personal only.",
  "machines.door.tokenInQuery": "Experimental. Accepts the door token in the URL query as well as in the header; off: the header only. Global or personal only.",
  "machines.confirmDestroy": "Experimental. Ask the person before an agent destroys a machine (its disk is deleted). Turn off only if you accept destroys without asking. Global or personal only.",
  "modules.automations": "Off by default since 2.5. Lets apex events trigger OpenCode automations and shows the plan and workbench views in the chat.",
}

/**
 * Keys that need the OpenCode service itself restarted (`opencode service restart`): a plugin reload does not undo them.
 * modules.redact off leaves the old redaction engine in the service process (redact.ts redactHandler); modules.endpoints
 * off leaves the tunnels, webhooks and panels the apex daemon already opened. Every other key applies when the plugin
 * loads again (saving opencode.json does it by itself; other files need `opencode reload`). Evidence: docs/design/SETTINGS-AUDIT.md.
 */
const RESTART_KEYS = new Set(["modules.redact", "modules.endpoints"])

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
      requiresRestart: RESTART_KEYS.has(leaf.path),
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

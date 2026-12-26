> Internal audit notes, not user documentation. Done: the texts of the settings page were corrected; the audit is kept as a record.

# Settings texts audit (2.4.35)

Every title and help of the 289 config keys of the Desktop settings page was checked against the code that reads the key (and the feature's `docs/*.md`), by reading the consuming code, not the old descriptions. Texts live in `core/settings-schema.ts` (English help) and `gui/settings-text.ts` (titles, Spanish help).

Totals: **right 104**, **fixed 58** (text false or misleading), **vague 114** (true but incomplete or unclear; listed as `fixed` below with the prefix "vague:"), **unused 13** (no code reads the key any more; the text now says so). Limits of the page are enforced by `test/settings-layout.test.ts` (help at most 170 characters in English, 190 in Spanish), so a few helps were kept short on purpose.

Verdicts: `right` = the text was true and clear (kept); `fixed` = rewritten (what was wrong in the last column); `unused` = nothing reads the key.

## Part 1: "needs restart" (what each block really needs)

The page said "needs restart" under every key of the blocks `modules`, `redact`, `cred`, `extras`, `events`, `browser`, `maintenance`, `voice`, `memorySync` and `memory`. That misled: closing and opening the app does nothing because the OpenCode service keeps running. From the code:

- Editing the apex entry of the global or project `opencode.json` changes the plugin's revision (`opencode-repo` `packages/core/src/plugin/module.ts:157`, `config/plugin/source.ts:120`); the config watcher then closes the plugin's scope (hooks, tools, MCP entries, timers, fibers, RPC handlers) and loads the plugin again with the fresh config (`packages/core/src/plugin.ts:138-170`). So every key below applies **by itself when you save**.
- Edits to `apex.jsonc` files (personal, repository, deprecated) do not change that revision, and with the watcher off nothing is noticed: run **`opencode reload`** (`packages/cli/src/commands/handlers/reload.ts`, `location.reload`, which rebuilds the location, `location-services.ts:249`).
- The `Symbol.for`/`globalThis` cells of apex hold data (timers, counters, held summaries), never config, and are released by finalizers; the apex daemon reads config only for `voice.call.*` (re-read every 3 s, `daemon/voice.ts:26,32`) and `usage.dbPath` (`daemon/usage.ts:53`).
- Only two keys need **`opencode service restart`** (closing the window is not enough): `modules.redact` (turning it OFF leaves the old redaction engine in the service process: `redact.ts:165` never resets `redactHandler`; `memory.ts:63`, `memory-sync.ts:113`, `core/rpc.ts:122` keep using it; the safe direction) and `modules.endpoints` (turning it OFF leaves open the tunnels, webhooks and panels the apex daemon already opened; the daemon ends them by close/TTL or `POST /v1/shutdown`, `core/daemon-client.ts:107-109`). They are the only keys with `requiresRestart` now (`RESTART_KEYS` in `core/settings-schema.ts`).
- Other things to know: an `env:VAR` reference (`redact.key`, `cred.kdbx.password`) reads the service's own environment, so changing the variable itself (not the setting) needs the service restarted. `voice.call.*` keys the daemon reads are instant for the next call when saved in the global file; `voice.enabled`, `voice.call.enabled`, `voice.call.model` and `voice.call.brain.*` also need the plugin reload because the plugin keeps a load-time copy (`wb-voice-call-rpc.ts:126-129`). `events.server.publicUrl` is beaten by a URL stored at runtime by `apex_set_callback_url`. `browser.mode`/`cdpUrl`/`profile` are only a starting point; `/browser-target` overrides them until the next reload. Several voice keys also need `modules.ui` and `workbench.enabled`.
- Result after Apply now says one of: "applies by itself" (`applies: "reload"`), "run opencode reload" (`"command"`: personal or repository file, or watcher off) or "restart the OpenCode service" (`"restart"`, with the command), in both languages, the terminal list and `docs/SETTINGS.md`.

Per-key evidence (verdict `reload` = applies by itself on save or after `opencode reload`; `instant` = the daemon re-reads it):

| key | verdict | evidence |
|---|---|---|
| `browser.caFile` | reload | index.ts:148-151,543-547 browser.ts:66,72,93-95,134,332,583-584 |
| `browser.cdpUrl` | reload | index.ts:148-151,543-547 browser.ts:66,72,93-95,134,332,583-584 |
| `browser.connectTimeoutMs` | reload | index.ts:148-151,543-547 browser.ts:66,72,93-95,134,332,583-584 |
| `browser.headers` | reload | index.ts:148-151,543-547 browser.ts:66,72,93-95,134,332,583-584 |
| `browser.insecureSkipVerify` | reload | index.ts:148-151,543-547 browser.ts:66,72,93-95,134,332,583-584 |
| `browser.mode` | reload | index.ts:148-151,543-547 browser.ts:66,72,93-95,134,332,583-584 |
| `browser.profile` | reload | index.ts:148-151,543-547 browser.ts:66,72,93-95,134,332,583-584 |
| `browser.reconnectSeconds` | reload | index.ts:148-151,543-547 browser.ts:66,72,93-95,134,332,583-584 |
| `cred.approval.minutes` | reload | cred.ts:264 core/cred-tools.ts |
| `cred.approval.uses` | reload | cred.ts:264 core/cred-tools.ts |
| `cred.env.inject` | reload | cred.ts:277-285 core/env-inject.ts:142-174 |
| `cred.env.mirror` | reload | cred.ts:207,286-313 |
| `cred.group` | reload | cred.ts:187,211 |
| `cred.kdbx.createIfMissing` | reload | cred.ts:171-185,200 |
| `cred.kdbx.enabled` | reload | cred.ts:200,254-255,267 |
| `cred.kdbx.keyFile` | reload | cred.ts:170,200 |
| `cred.kdbx.password` | reload | cred.ts:60-72,171,200 |
| `cred.kdbx.path` | reload | cred.ts:168-170,200 |
| `cred.kdbx.watch` | reload | cred.ts:188,254 |
| `cred.minLength` | reload | cred.ts:199,264 index.ts:114-118 |
| `cred.mobile.allowTyped` | reload | core/config.ts:2290,2338 |
| `cred.mobile.enabled` | reload | index.ts:295-298 core/cred-ui.ts:420-424 |
| `cred.mobile.mode` | reload | index.ts:295-298 core/cred-ui.ts:420-424 |
| `cred.mobile.showSeconds` | reload | index.ts:295-298 core/cred-ui.ts:420-424 |
| `events.routing` | reload | events.ts:948 index.ts:331 |
| `events.server.publicUrl` | reload | events.ts:915 core/server-endpoint.ts:203 |
| `events.server.url` | reload | events.ts:914 core/server-endpoint.ts:177 |
| `events.subscriptions` | reload | events.ts:849-860 events.ts:948 |
| `events.tools.agent` | reload | events.ts:923 core/tools-run.ts:143 |
| `events.tools.allow` | reload | events.ts:923 core/tools-run.ts:60-62 |
| `events.tools.deny` | reload | events.ts:923 core/tools-run.ts:60-61 |
| `events.tools.enabled` | reload | events.ts:923,933 core/tools-run.ts:138 |
| `events.tools.timeoutMs` | reload | events.ts:923 core/tools-run.ts:172,184 |
| `extras.astGrep.enabled` | reload | extras.ts:95-110,56-67 |
| `extras.astGrep.environment` | reload | extras.ts:56-67,100-115 |
| `extras.astGrep.package` | reload | extras.ts:56-67,100-115 |
| `extras.astGrep.root` | reload | extras.ts:56-67,100-115 |
| `extras.credentialUse.approvalMinutes` | reload | core/config.ts:340-356 extras.ts:73-79 |
| `extras.credentialUse.approvalUses` | reload | core/config.ts:340-356 extras.ts:73-79 |
| `extras.credentialUse.enabled` | reload | extras.ts:73-79 |
| `extras.credentialUse.environment` | reload | index.ts:301-306 core/cred-migrate.ts:46-68 |
| `extras.credentialUse.package` | reload | core/config.ts:340-356 extras.ts:73-79 |
| `extras.credentialUse.secretInput` | reload | core/config.ts:340-356 extras.ts:73-79 |
| `extras.credentialUse.urlAccess` | reload | core/config.ts:340-356 extras.ts:73-79 |
| `extras.mcp` | reload | extras.ts:70-85,100-115 |
| `maintenance.stuck.busyActMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.busyWarnMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.childBusyActMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.childBusyWarnMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.childEscalateMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.childIdleMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.childJobSilentMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.childMaxActionsPerHour` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.childMaxActionsPerHourAll` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.drainMax` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.drainWindowMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.gate` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.gateCloseAtFalsePositives` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.gateWindowHours` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.jobSilentMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.maxActionsPerHour` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.mcpRetrySec` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.mode` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.orphanMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.pendingMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.personQuietMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.postCompactionMin` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.standalone` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.unattendedMaxFalsePositives` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `maintenance.stuck.unattendedMinDetections` | reload | index.ts:405 maintenance.ts:979-1001,598-601 core/stuck-rules.ts:205 |
| `memory.import.claude.enabled` | reload | index.ts:524-528, memory-import.ts:222-253 (timers + Symbol.for apex.memory-import.v1 owner cell, finalizer memory-import.ts:247-252) |
| `memory.import.claude.intervalMinutes` | reload | memory-import.ts:243 setInterval(tick, max(5, intervalMinutes)*60000), finalizer memory-import.ts:247-252 |
| `memory.sources` | reload | index.ts:231 (advisor.memorySourcePaths), index.ts:499-505 createSourceIndex + warm timer, index.ts:527, memory-import.ts:196-219 (ingest timers, Symbol.for apex.memory-ingest.v1, finalizer 211-218) |
| `memory.store` | reload | index.ts:207-208 applyMemoryStore(...) at load, core/memory-store.ts:213-224 (wiki dir becomes OpenCode's memory/), index.ts:423-426 docsDir, index.ts:493-526; memory.ts:91 activeWikiDir overwritten o |
| `memorySync.branch` | reload | memory-sync.ts:87; memory-sync.ts:171-208 (register: syncConfigFrom(options), setInterval/setTimeout), index.ts:421-427 (only if modules.memorySync), memory-sync.ts:200-208 finalizer clears timers and |
| `memorySync.dir` | reload | memory-sync.ts:88; memory-sync.ts:171-208 (register: syncConfigFrom(options), setInterval/setTimeout), index.ts:421-427 (only if modules.memorySync), memory-sync.ts:200-208 finalizer clears timers and |
| `memorySync.intervalMinutes` | reload | memory-sync.ts:90,198; memory-sync.ts:171-208 (register: syncConfigFrom(options), setInterval/setTimeout), index.ts:421-427 (only if modules.memorySync), memory-sync.ts:200-208 finalizer clears timers |
| `memorySync.machine` | reload | memory-sync.ts:89; memory-sync.ts:171-208 (register: syncConfigFrom(options), setInterval/setTimeout), index.ts:421-427 (only if modules.memorySync), memory-sync.ts:200-208 finalizer clears timers and |
| `memorySync.repo` | reload | memory-sync.ts:82-84,176; memory-sync.ts:171-208 (register: syncConfigFrom(options), setInterval/setTimeout), index.ts:421-427 (only if modules.memorySync), memory-sync.ts:200-208 finalizer clears tim |
| `modules.advisor` | reload | index.ts:476-500 advisor.ts:502-509 |
| `modules.agentRequest` | reload | index.ts:327-329 agent-request.ts:57 |
| `modules.automations` | reload | index.ts:511-515 endpoints.ts:149,354-370 |
| `modules.browser` | reload | index.ts:520-526 browser.ts:348,415 |
| `modules.cred` | reload | index.ts:299-315 cred.ts:316-322 |
| `modules.endpoints` | reload | index.ts:508-518 endpoints.ts:107-149 |
| `modules.events` | reload | index.ts:329 events.ts:937-945 |
| `modules.extras` | reload | index.ts:318-323 extras.ts:81-120 |
| `modules.guard` | reload | index.ts:434-440 guard.ts:280,347,381 |
| `modules.idleCompact` | reload | index.ts:424-433 idle-compact.ts:301,481 |
| `modules.memorySync` | reload | index.ts:437-443 memory-sync.ts:55,213-240 |
| `modules.plan` | reload | index.ts:261,380-404 core/plan-env.ts:48-59 |
| `modules.redact` | reload | index.ts:113-114,289 redact.ts:125-138,165 |
| `modules.swarm` | reload | index.ts:260,337-370 swarm.ts:601-665,804-808 |
| `modules.tempAccess` | reload | index.ts:447-449 core/temp-access.ts:60 |
| `modules.ui` | reload | index.ts:406-411 ui.ts:834-880 |
| `redact.allowlist` | reload | redact.ts:83-90,141 |
| `redact.bundles` | reload | redact.ts:82,141 |
| `redact.key` | reload | redact.ts:93,142 core/crypto.ts:59-136 |
| `redact.minConfidence` | reload | redact.ts:82,141 |
| `redact.mode` | reload | index.ts:113 redact.ts:125,141,164-165,181 |
| `redact.patterns` | reload | redact.ts:82-90,141 |
| `redact.prefix` | reload | redact.ts:99-100,144,230-250 |
| `redact.restore.toolInput` | reload | redact.ts:125-137,161,220 |
| `redact.source.enabled` | reload | redact.ts:181,213 core/redact-source.ts:51-84 |
| `redact.source.incremental` | reload | redact.ts:178-190 |
| `redact.suffix` | reload | redact.ts:99-100,144,230-250 |
| `voice.call.brain.enabled` | reload | core/wb-voice-call-rpc.ts:439-441 (brain/brainOn from loaded config, per call start); daemon/voice.ts:35 brain flag (3 s), daemon/call.ts:646; index.ts:222 (workbenchInstance(validatedConfig) = closur |
| `voice.call.brain.model` | reload | core/wb-voice-call-rpc.ts:440 liveBrainServer(() => settings()?.call.brain.model); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: () => wo |
| `voice.call.enabled` | reload | core/wb-voice-call-rpc.ts:126-129,317 (plugin gate from loaded config); daemon/voice.ts:34 (3 s TTL); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts: |
| `voice.call.instructions` | instant | daemon/voice.ts:35-36, daemon/call.ts:633 |
| `voice.call.model` | reload | core/wb-voice-call-rpc.ts:319,346 (plugin resolves loaded value for status/toggle); daemon/voice.ts:35,daemon/call.ts:610,621 (real connection, 3 s); core/voice/call-config.ts:48 reads opencode.json p |
| `voice.call.prompt` | instant | daemon/voice.ts:34-35,41-53 (promptOf re-reads the file: path too), daemon/call.ts:633 |
| `voice.call.silenceSeconds` | instant | daemon/voice.ts:35 silenceMs, daemon/call.ts:560,728 (cfg captured at call start, checkSilence) |
| `voice.call.source` | instant | daemon/voice.ts:35 (source), daemon/call.ts:560,590,595 (read when audio capture starts) |
| `voice.call.tools.custom` | instant | daemon/voice.ts:35 (tools: call.tools), daemon/call.ts:260 |
| `voice.call.tools.hangUp` | instant | daemon/voice.ts:35 (tools: call.tools), daemon/call.ts:261,673 |
| `voice.call.tools.mute` | instant | daemon/voice.ts:35 (tools: call.tools), daemon/call.ts:261,673 |
| `voice.call.transcription.enabled` | instant | daemon/voice.ts:35 (transcription: call.transcription), daemon/call.ts:627 |
| `voice.call.transcription.languages` | instant | daemon/voice.ts:35 (transcription: call.transcription), daemon/call.ts:628 |
| `voice.call.transcription.model` | instant | daemon/voice.ts:35 (transcription: call.transcription), daemon/call.ts:635 |
| `voice.call.turnDetection.silenceMs` | instant | daemon/voice.ts:35, daemon/call.ts:636 |
| `voice.call.turnDetection.type` | instant | daemon/voice.ts:35 (turnDetection), daemon/call.ts:636 |
| `voice.call.voice` | instant | daemon/voice.ts:35-36 (CALL_CONFIG_TTL_MS 3 s), daemon/call.ts:632 used when the call starts |
| `voice.call.workMinutes` | instant | daemon/voice.ts:35 workMs, daemon/call.ts:541,728 |
| `voice.enabled` | reload | core/wb-voice-rpc.ts:158-160 enabledConfig; core/wb-voice-call-rpc.ts:126-129 enabled(); daemon/voice.ts:34 (enabled && call.enabled, 3 s); index.ts:222 (workbenchInstance(validatedConfig) = closure o |
| `voice.maxSeconds` | reload | core/wb-voice-rpc.ts:152-153,655; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: |
| `voice.stt.lang` | reload | core/wb-voice-rpc.ts:261,655; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: ()  |
| `voice.stt.model` | reload | core/wb-voice-rpc.ts:235,257,655; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: |
| `voice.stt.prompt` | reload | core/wb-voice-rpc.ts:262; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: () => w |
| `voice.tts.format` | reload | core/wb-voice-rpc.ts:499,510; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: ()  |
| `voice.tts.instructions` | reload | core/wb-voice-rpc.ts:499; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: () => w |
| `voice.tts.linked` | reload | core/wb-voice-rpc.ts:495; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: () => w |
| `voice.tts.model` | reload | core/wb-voice-rpc.ts:470,655; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: ()  |
| `voice.tts.speed` | reload | core/wb-voice-rpc.ts:501,518; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: ()  |
| `voice.tts.speeds` | reload | core/wb-voice-rpc.ts:502,518; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: ()  |
| `voice.tts.stream` | reload | core/wb-voice-rpc.ts:505,510; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: ()  |
| `voice.tts.voice` | reload | core/wb-voice-rpc.ts:454; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: () => w |
| `voice.tts.voices` | reload | core/wb-voice-rpc.ts:454; core/wb-voice-rpc.ts:158-160 (deps.config() per request); index.ts:222 (workbenchInstance(validatedConfig) = closure over the config this load read), ui.ts:742 voice: () => w |

## Part 2: every key

Where it is read | verdict | what was wrong. "vague:" = true but unclear or incomplete.

| key | read at | verdict | what was wrong |
|---|---|---|---|
| `advisor.model` | advisor.ts:554; advisor.ts:561; core/advisor-failover.ts:78 | fixed | vague: Does not say what a list or empty value means, nor that the model also answers questions and reviews sessions. |
| `advisor.silentSentinel` | index.ts:484; core/silent-sentinel.ts:259; docs/CONFIG.md:423 | fixed | False: nothing to do with the advisor answering; it makes apex's silent notes in Claude Code ACP bridge sessions ask for an invisible character as the reply (and drops invisible-only text blocks). Works even with the advisor module off. |
| `advisor.failover.breakerAfterFailures` | advisor.ts:553; advisor.ts:1411; core/advisor-failover.ts:158 | fixed | Misleading: the breaker pauses the whole advisor (prompts come straight to you), not just one model. |
| `advisor.failover.breakerMinutes` | advisor.ts:553; advisor.ts:1417; core/advisor-failover.ts:8-12 | fixed | Misleading: the whole advisor is paused (prompts go to you), not just a failing model; afterwards it tries again with the next model if several are listed. |
| `advisor.feed.maxPermissionChars` | advisor.ts:558; advisor.ts:1392; advisor.ts:1406 | fixed | It does not cap the permission request itself but the recent session activity attached to it (and never goes above the recent-activity limit). |
| `advisor.feed.maxChars` | advisor.ts:559; advisor.ts:644; advisor.ts:1110; learn.ts:248 | fixed | False: it is not 'everything sent to the advisor'; it is the window of new activity read for a background review and for a learning pass (the permission request uses the other limits). |
| `advisor.feed.maxActivityChars` | advisor.ts:557; core/activity.ts:74 | right |  |
| `advisor.related.enabled` | advisor.ts:1307; advisor.ts:1484; advisor.ts:1260; advisor.ts:784 | fixed | vague: Omits that it also turns a write into a question for you when another session changed the same thing recently (even if it was allowed), and that it is what hint reviews rely on. |
| `advisor.related.content` | advisor.ts:1198; advisor.ts:1232; core/config.ts:470 | fixed | vague: Does not say it needs related sessions on and OpenCode's session search; it finds older related sessions. |
| `advisor.related.conflictWindowMinutes` | advisor.ts:570; advisor.ts:1484; core/related.ts:289-296 | fixed | vague: 'Possible clash' is unclear: it is what turns a write into a question for you. |
| `advisor.related.activeWindowMinutes` | advisor.ts:571; core/related.ts:416 | right |  |
| `advisor.related.similarity` | advisor.ts:1243; core/related.ts:408-410 | fixed | vague: It compares session titles only (word overlap), and only matters when the sessions share no file or plan. |
| `advisor.related.maxResults` | advisor.ts:1244; advisor.ts:1235; core/related.ts:423 | right |  |
| `advisor.related.groups` | advisor.ts:1245; core/related.ts:404-406; core/related.ts:71-74 | fixed | vague: Does not say groups are lists of project folder names (last folder name of the project) nor what is shared. |
| `advisor.related.extractors` | advisor.ts:573; core/related.ts:233-252 | right |  |
| `advisor.hints.enabled` | advisor.ts:1117; docs/ADVISOR.md:399 | fixed | vague: Does not say it is a background review that costs a model turn; Spanish 'se atasca' does not match a plan slip (step skipped or out of order). |
| `advisor.hints.minIntervalMinutes` | advisor.ts:572; advisor.ts:1136 | right |  |
| `advisor.hints.maxPerSession` | advisor.ts:572; core/advisor-signals.ts:161 | right |  |
| `advisor.hints.manyCallsThreshold` | core/config.ts:508; core/config.ts:2292-2334; advisor.ts:219 (only copied into settings); core/advisor-signals.ts:112 (detectSignals, never called outside tests) | unused | Texts carry a version tag (3.0); no code reads it (searched *.ts outside tests). |
| `advisor.ask.timeoutMs` | advisor.ts:569; advisor.ts:715; core/advisor-ask.ts:134-185 | fixed | False: it is not the advisor waiting for you; it is how long a working agent waits for the advisor's answer to its own question (apex_advisor_ask). |
| `advisor.ask.maxPerSession` | advisor.ts:716; core/advisor-ask.ts:153 | fixed | False: the advisor never asks you; it is the number of questions one working session may ask the advisor. |
| `advisor.system` | advisor.ts:686; core/advisor-agent.ts:89-92 | right |  |
| `advisor.promptTemplate` | advisor.ts:533-541; advisor.ts:1407; core/templates.ts:72 | fixed | vague: It is the template of the permission request only (not questions or reviews), with placeholders. |
| `advisor.promptTemplateFile` | advisor.ts:533-541; core/templates.ts:72-99 | fixed | vague: Does not say it must be a relative path inside the project or home, that it is created with the default if missing, and that it wins over the inline template. |
| `advisor.actions` | advisor.ts:543; advisor.ts:1314; core/safe-defaults.ts:34 | fixed | vague: Does not say names are exact (no wildcards) and that other tools are left as they were. |
| `advisor.decisive` | advisor.ts:530; advisor.ts:1434 (applyDecision); core/advisor-agent.ts:92 | fixed | vague: Does not say what happens: on, its allow/deny is applied (a deny blocks the call); off, you still get the prompt with its opinion shown. |
| `advisor.evaluate` | advisor.ts:542; advisor.ts:1315 | fixed | vague: 'All reviews every permission' is loose: it also covers requests already allowed (denied ones never reach the advisor) and costs a model call per tool call. |
| `advisor.timeoutMs` | advisor.ts:531; advisor.ts:1405; core/advisor-session.ts:1142 | fixed | vague: Unit (milliseconds) and what happens on timeout are missing. |
| `advisor.location` | advisor.ts:1355; advisor.ts:1389; docs/ADVISOR.md:612-621 | fixed | vague: Does not say what empty means or why the folder matters. |
| `advisor.processContext` | advisor.ts:544; advisor.ts:1335; core/process-context.ts:1-30 | fixed | Misleading: it is not all running processes; only for kill, pkill and killall requests it tells the advisor which processes would be hit and who started them (Linux only). |
| `advisor.conversationContext` | advisor.ts:545; advisor.ts:1378; core/advisor-session.ts:755-800 | fixed | vague: Understates it: your recent messages (yours only, redacted and clipped) are sent to the advisor's model so it can see permissions you granted in chat. |
| `advisor.conversationMessages` | advisor.ts:546; advisor.ts:1381; advisor.ts:548 | fixed | vague: Only YOUR messages count, and it needs 'Share the conversation' on. |
| `advisor.markRead` | advisor.ts:968; advisor.ts:981; core/quiet-sessions.ts:88-97 | right |  |
| `advisor.learn.enabled` | index.ts:234; advisor.ts:601,636; index.ts:497 | fixed | vague: Said the librarian learns when a session 'ends'; it runs once a session has been idle, and this switch also turns off recall, reminders and the memory saves around compaction. |
| `advisor.learn.afterIdleMinutes` | learn.ts:462; core/learn-proposals.ts:104 | right |  |
| `advisor.learn.minUserTurns` | core/learn-proposals.ts:104-107; learn.ts:476; learn.ts:727 | fixed | Said a session needs at least this many messages; it is enough to reach either this or the tool-call minimum (OR), counted since the last review. |
| `advisor.learn.minToolCalls` | core/learn-proposals.ts:104-107; learn.ts:476; learn.ts:727 | fixed | Said a session needs at least this many tool calls; it is enough to reach either this or the message minimum (OR), counted since the last review. |
| `advisor.learn.memoryTools` | advisor.ts:610; core/memory-track.ts:75-84; core/ephemeral-notes.ts:78; core/memory-fork.ts:99 | fixed | Said the librarian uses it to know the agent already saved; it is read by the memory reminder counters (and memory-only turns / copies), not by the librarian. |
| `advisor.learn.nudge.enabled` | core/memory-track.ts:31,113; advisor.ts:609-614,864 | right |  |
| `advisor.learn.nudge.maxTurns` | core/memory-track.ts:113-115; core/memory-track.ts:100-105 | fixed | vague: Did not say the count restarts whenever the agent saves to memory. |
| `advisor.learn.nudge.maxToolCalls` | core/memory-track.ts:113-115; core/memory-track.ts:93-98 | fixed | vague: Did not say the count restarts whenever the agent saves to memory. |
| `advisor.learn.nudge.cooldownMinutes` | core/memory-track.ts:117-118 | right |  |
| `advisor.learn.nudge.hidden` | core/config.ts:523 (schema only; no code reads it); core/memory-track.ts:52 | unused | No code reads it (searched *.ts for nudge settings.hidden): since 2026-12-20 the reminder always goes to the model only, so the text 'sends it as a hidden message' is misleading. |
| `advisor.learn.wiki.dir` | advisor.ts:618; index.ts:424; core/learn-librarian.ts:64 | right |  |
| `advisor.learn.wiki.apply` | learn.ts:1139; core/learn-proposals.ts:247 | fixed | vague: Did not say what happens when off: approved items go back to the session that raised them to save with its own tools, and automatic writes stop. |
| `advisor.learn.autoApply` | core/learn-proposals.ts:243-267; learn.ts:578-593 | fixed | vague: 'in your own words' is inaccurate (it needs a quote of your message as evidence); 'ask for everything' omits that nothing is written automatically unless the wiki apply switch is on. |
| `advisor.learn.recall.enabled` | core/wiki-recall-hook.ts:164-167,413; index.ts:508-511 | right |  |
| `advisor.learn.recall.maxItems` | core/wiki-recall-hook.ts:413,457; core/wiki-recall-hook.ts:165 | fixed | vague: Did not say 0 turns recall off. |
| `advisor.learn.recall.maxChars` | core/wiki-recall-hook.ts:457 | right |  |
| `advisor.learn.recall.maxSessionChars` | core/wiki-recall-hook.ts:457 | right |  |
| `advisor.learn.recall.sessions` | core/wiki-recall-hook.ts:620,632 | right |  |
| `advisor.learn.recall.holdoutPct` | core/wiki-recall-hook.ts:467-470; core/recall-ledger.ts:65; index.ts:226 | fixed | vague: Did not say it only works while the workbench is on, and only affects your own messages (not hints). |
| `advisor.learn.recall.embeddings.mode` | core/wiki-recall-hook.ts:227-232,436; index.ts:514 | fixed | vague: Did not say it does nothing unless the workbench is on, nor that hybrid only applies once a quality check has passed. |
| `advisor.learn.recall.embeddings.model` | index.ts:515; core/wiki-recall-hook.ts:249; daemon/embed.ts:65 | right |  |
| `advisor.learn.recall.embeddings.dim` | core/config.ts:438 (schema only; no code reads it; docs/CONFIG.md:864 agrees) | unused | No code reads it (searched *.ts for embeddings.dim / embeddings?.dim; docs/CONFIG.md:864 says the same): the size comes from the model. |
| `advisor.learn.memoryPaths` | advisor.ts:619 | fixed | Said learning may edit these files; they only mark files whose writing by the agent's file tools counts as saving to memory. |
| `advisor.learn.beforeCompact.enabled` | index.ts:411; idle-compact.ts:278 | fixed | Said it 'learns from' the session; it really asks the agent to save notes to memory before an idle compaction, and only when idle compact is on. |
| `advisor.learn.beforeCompact.timeoutMinutes` | idle-compact.ts:283; idle-compact.ts:126; core/hold-compactor.ts:85 | fixed | 'That learning pass' is wrong: it is how long apex waits for the agent's save before compacting anyway. |
| `advisor.learn.daily.enabled` | learn.ts:700-710,1306; core/learn-daily.ts:43 | fixed | vague: Did not say it uses the librarian model (costs usage) and runs by itself. |
| `advisor.learn.daily.hour` | learn.ts:696; core/learn-daily.ts:43 | right |  |
| `advisor.learn.daily.maxSessions` | learn.ts:716,727 | right |  |
| `advisor.learn.daily.maxChars` | learn.ts:711,728 | right |  |
| `advisor.learn.afterCompact.enabled` | advisor.ts:621,893,917 | fixed | Said it 'learns from' the session; it really makes the summary list pending memory and asks the agent to save it after compaction. |
| `advisor.learn.consolidate.enabled` | learn.ts:800-805,1281; learn.ts:778 | fixed | vague: Did not say the librarian does it, that it only runs when the wiki changed, and what it does (duplicates, long pages). |
| `advisor.learn.consolidate.everyHours` | core/wiki.ts:474-477; learn.ts:803 | fixed | vague: It is the minimum gap, and a tidy-up also needs the wiki to have changed. |
| `advisor.learn.consolidate.maxLinesPerPage` | learn.ts:1044; core/wiki.ts (consolidationCandidates) | right |  |
| `advisor.learn.promote.dir` | advisor.ts:648; learn.ts:437,795 | fixed | It is not where 'promoted learnings' go: it is where /learn-promote copies a learned skill; empty means OpenCode's config skills folder. |
| `advisor.learn.deliver` | index.ts:412; advisor.ts:869-878,935; core/memory-fork.ts:55 | fixed | These are not learnings: they are the memory notes (reminders, saves around compaction); fork only works with the ACP bridge and is a throwaway copy. |
| `advisor.librarian.model` | advisor.ts:628-630 | fixed | vague: Stated a default (not wanted) and did not say it accepts a provider/model, a tier or a list tried in order. |
| `advisor.librarian.location` | advisor.ts:374,640 | right |  |
| `advisor.librarian.rotateAfterPasses` | advisor.ts:645; core/learn-librarian.ts:404 | right |  |
| `advisor.librarian.nightly` | learn.ts:761-768,1288; core/cron.ts:48 | fixed | Example '03:00' is not valid: it must be a 5-field cron expression (local time); it also does more than 'run' (marks unused learned skills stale/archived, tidies the wiki). |
| `voice.enabled` | core/wb-voice-rpc.ts:158; daemon/voice.ts:35; core/config.ts:1140 | fixed | vague: Omits that it also gates calls, that the workbench must be on, and that each part needs its own model. |
| `voice.call.enabled` | daemon/voice.ts:35; core/wb-voice-call-rpc.ts:128; core/config.ts:1073 | fixed | vague: Does not say your voice goes to the model's provider and costs money, nor that Workbench is needed. |
| `voice.call.model` | core/wb-voice-call-rpc.ts:320; core/voice/call-config.ts:98; core/config.ts:1076 | fixed | vague: Does not say the entry must be a realtime model (openai-realtime or openai-live) in the global opencode.json. |
| `voice.call.voice` | daemon/call.ts:632; daemon/voice.ts:35; core/config.ts:1078 | right |  |
| `voice.call.instructions` | daemon/call.ts:633; core/voice/spoken.ts:120; core/config.ts:1080 | right |  |
| `voice.call.prompt` | daemon/call.ts:633; daemon/voice.ts:34; core/config.ts:1083 | right |  |
| `voice.call.tools.hangUp` | daemon/call.ts:261,673; core/config.ts:1089 | fixed | vague: Does not say it only works with OpenAI Realtime models, not GPT-Live. |
| `voice.call.tools.mute` | daemon/call.ts:261,673; core/config.ts:1090 | fixed | vague: Does not say it only works with OpenAI Realtime models, not GPT-Live. |
| `voice.call.tools.custom` | daemon/call.ts:260; core/config.ts:1091 | fixed | vague: Does not say what a call to one does (handed over as a request), the limit of 12, nor that it is Realtime-only. |
| `voice.call.transcription.enabled` | daemon/call.ts:627; core/config.ts:1107 | fixed | vague: Applies only to OpenAI Realtime models; not said. |
| `voice.call.transcription.model` | daemon/call.ts:635; core/voice/call.ts:298; core/config.ts:1109 | fixed | vague: Does not say it only matters with transcription on and a Realtime model. |
| `voice.call.transcription.languages` | daemon/call.ts:628; core/voice/call.ts:299; core/config.ts:1111 | fixed | vague: 'Empty' and 'an empty list' read as the same thing; they mean not set vs []. |
| `voice.call.turnDetection.type` | daemon/call.ts:636; core/voice/call.ts:313; core/config.ts:1117 | fixed | vague: Does not say it only applies to OpenAI Realtime models. |
| `voice.call.turnDetection.silenceMs` | core/voice/call.ts:313; daemon/call.ts:636; core/config.ts:1119 | fixed | vague: Does not say it is ignored unless Turn detection is set to server_vad. |
| `voice.call.source` | daemon/call.ts:590,595; daemon/call.ts:860-875; core/config.ts:1123 | fixed | vague: Does not say what the default does (echo cancellation) versus a source set by hand (used as it is). |
| `voice.call.brain.enabled` | core/wb-voice-call-rpc.ts:423,427; daemon/voice.ts:35; core/config.ts:1128 | fixed | vague: Does not say it costs an extra model call per turn nor that it can also open sessions. |
| `voice.call.brain.model` | core/wb-voice-call-rpc.ts:425; core/config.ts:1130 | fixed | vague: 'tier:fast' is jargon and not explained. |
| `voice.call.silenceSeconds` | daemon/call.ts:527-552,728; daemon/voice.ts:35; core/config.ts:1134 | fixed | vague: Does not say it only counts while no work is under way (then Hang up while work runs applies), nor the warning step. |
| `voice.call.workMinutes` | daemon/call.ts:538-541,728; daemon/voice.ts:35; core/config.ts:1136 | right |  |
| `voice.stt.model` | core/wb-voice-rpc.ts:235-236; core/config.ts:1026 | right |  |
| `voice.stt.lang` | core/wb-voice-rpc.ts:261; gui/voice.ts:196,244; core/config.ts:1027 | fixed | Says any language code works, but the composer only offers auto, es and en; any other value is ignored. The strip in the composer can change it. |
| `voice.stt.prompt` | core/wb-voice-rpc.ts:262; core/config.ts:1029 | right |  |
| `voice.tts.model` | core/wb-voice-rpc.ts:470-487; core/config.ts:1047 | fixed | vague: Does not say read-aloud refuses to work while apex redaction is off. |
| `voice.tts.voice` | core/wb-voice-rpc.ts:453; core/config.ts:1049 | right |  |
| `voice.tts.voices` | core/wb-voice-rpc.ts:453; core/voice/speakable.ts:39; core/config.ts:1051 | fixed | vague: Only es and en are ever looked up, and it wins over the general voice; not said. |
| `voice.tts.speed` | core/wb-voice-rpc.ts:501,519; core/config.ts:1053 | right |  |
| `voice.tts.speeds` | core/wb-voice-rpc.ts:502,519; core/voice/speakable.ts:39; core/config.ts:1055 | fixed | vague: Only es and en are ever looked up; not said. |
| `voice.tts.instructions` | core/wb-voice-rpc.ts:499; core/config.ts:1057 | right |  |
| `voice.tts.format` | core/wb-voice-rpc.ts:499,510; core/voice/speech.ts:91; core/config.ts:1060 | right |  |
| `voice.tts.stream` | core/wb-voice-rpc.ts:505,510; core/config.ts:1063 | right |  |
| `voice.tts.linked` | core/wb-voice-rpc.ts:495; core/config.ts:1066 | right |  |
| `voice.maxSeconds` | core/wb-voice-rpc.ts:152; core/wb-voice-rpc.ts:61; gui/voice.ts:211; core/config.ts:1145 | fixed | vague: Allowed up to 600 but the plugin caps dictation clips at 24 seconds, so larger values do nothing more; not said. |
| `swarm.tiers.orchestrator` | swarm.ts:170; core/model-tiers.ts:220; swarm.ts:155 | fixed | vague: Names the plan role, but the plan agent runs on the deep tier; it is the build agent. Nothing said about the format, a list, or what is tried first. |
| `swarm.tiers.fast` | swarm.ts:170; core/model-tiers.ts:220; swarm.ts:157,161 | fixed | vague: Does not say which agents use it, the list format, or that models saved by the orchestrator come first. |
| `swarm.tiers.specialist` | swarm.ts:170; core/model-tiers.ts:220; swarm.ts:158,159 | fixed | vague: Does not say which agents use it, the list format, or that models saved by the orchestrator come first. |
| `swarm.tiers.deep` | swarm.ts:170; core/model-tiers.ts:220; swarm.ts:156,160 | fixed | vague: Does not say which agents use it (plan and oracle), the list format, or that models saved by the orchestrator come first. |
| `swarm.tiers.vision` | swarm.ts:170; core/model-tiers.ts:220; swarm.ts:162 | fixed | vague: Does not say which agent uses it (observer), the list format, or that models saved by the orchestrator come first. |
| `swarm.agents` | swarm.ts:176; swarm.ts:528; core/config.ts:693 | fixed | Called 'subagent' settings, but it also covers build and plan, and only two things can be set (a pinned model, or turning the agent off); the text did not say which. |
| `swarm.house` | index.ts:277; core/agent-append.ts:39 | fixed | Said every swarm agent gets the text; only build and plan do (subagents get none). |
| `swarm.reviewDays` | swarm.ts:259 | fixed | 'Empty: not limited' is false: when empty the review limit is 7 days. |
| `swarm.quotaCooldownMinutes` | swarm.ts:568; advisor.ts:552; index.ts:126 | fixed | vague: The block is on the whole provider (all its models), counted from the last quota error; the text said only 'a model'. |
| `swarm.fallbackProviders` | swarm.ts:763; swarm.ts:327; swarm.ts:965 | fixed | It is not a list to try automatically: it lists providers the orchestrator may use as replacements without asking you; for any other replacement it asks first. |
| `swarm.resumeOnQuota` | swarm.ts:923; swarm.ts:858-900 | fixed | False: it does not wait for the quota to come back; it restarts the build or plan session at once on a model of another provider. |
| `swarm.autoAllow` | swarm.ts:646; core/swarm-policy.ts | fixed | vague: Said agents use their tools without asking; really only the harmless things of each role are lifted from ask to allow, and denies stay. |
| `swarm.strictLanes` | swarm.ts:644; core/swarm-policy.ts:124; core/safe-defaults.ts:60 | fixed | vague: 'git agent runs only git and gh' is incomplete: its shell also keeps package-registry queries and inspection commands. |
| `swarm.safeDefaults` | swarm.ts:650,655; core/safe-defaults.ts:54; index.ts:342 | fixed | Last clause is wrong: it does not limit the advisor's tools. It also turns on strict lanes and gives the advisor a time limit, a shorter view and a narrower set of actions, for settings you did not set. |
| `swarm.compactionAgent` | swarm.ts:551,626,766 | fixed | vague: True but silent about the cost: the cheap model reads the whole history without the session's prompt cache. |
| `swarm.stateFile` | swarm.ts:532; advisor.ts:551; index.ts:127 | fixed | vague: 'State' is unclear: it holds the models the orchestrator learned and the providers blocked by quota (shared with the advisor). |
| `swarm.explore.enabled` | swarm.ts:575; core/explore.ts:31 | right |  |
| `swarm.explore.rate` | swarm.ts:584; core/explore.ts:31 | fixed | vague: Only used with the explore switch on; did not say 0 means never. |
| `swarm.fanout.enabled` | swarm.ts:1229; core/fanout-core.ts:43 | right |  |
| `swarm.fanout.maxConcurrent` | core/fanout-core.ts:46,139 | right |  |
| `swarm.fanout.maxPerHour` | core/fanout-core.ts:47,105 | right |  |
| `swarm.fanout.deadlineMinutes` | core/fanout-core.ts:48; core/fanout.ts:371,556 | right |  |
| `swarm.fanout.overflow` | core/fanout-core.ts:49,153; core/fanout.ts:139 | fixed | vague: Only concerns the limit of subagents at once (queue waits up to ten minutes); the hourly limit always fails. |
| `swarm.fanout.llm.enabled` | core/fanout.ts:585-587; core/fanout-core.ts:50 | fixed | vague: Only has an effect when fan-out is on, and needs an OpenCode that can generate text. |
| `swarm.fanout.llm.maxPerHour` | core/fanout.ts:587; core/fanout-core.ts:50 | right |  |
| `swarm.fanout.workers.enabled` | core/fanout.ts:670; core/fanout-core.ts:51 | fixed | vague: Only has an effect when fan-out is on. |
| `swarm.fanout.workers.idleMinutes` | core/fanout.ts:677,683; core/fanout-core.ts:51 | right |  |
| `idleCompact.afterMinutes` | idle-compact.ts:277-282; index.ts:408 | fixed | vague: Only used in eager mode and only with the idle-compact module on (off by default); fractions of a minute are allowed. |
| `idleCompact.minContextTokens` | idle-compact.ts:160-165,282 | fixed | vague: Only used in eager mode; if the size cannot be read it compacts anyway. |
| `idleCompact.mode` | idle-compact.ts:275; core/hold-compactor.ts:5 | right |  |
| `idleCompact.minTokens` | idle-compact.ts:399; core/hold-compactor.ts:218 | right |  |
| `idleCompact.cacheMinutes` | idle-compact.ts:400; core/hold-compactor.ts:185 | right |  |
| `idleCompact.applyOn` | idle-compact.ts:401; core/hold-compactor.ts:324,412 | right |  |
| `idleCompact.maxSummariesPerDay` | idle-compact.ts:402 | fixed | vague: Does not say each summary costs a model call over the whole context, that the count is per UTC day, or that 0 prepares none. |
| `shell.unbuffer` | index.ts:400; core/shell-env.ts:32 | right |  |
| `shell.liveOutput.autoOpen` | ui.ts:718; core/shell-live-ctx.ts:20 | right |  |
| `agents` | index.ts:277; core/agent-append.ts:39; core/config.ts:949 | fixed | False: only promptAppend is read; no model can be set here (models are set with swarm.agents or the tiers). |
| `notes.ephemeral` | core/ephemeral-notes.ts:1-20; index.ts:563; core/notes.ts:116 | fixed | Notes are not left out of the session (the person still sees them): only their finished turn is hidden from the model's context, and only for wake notes whose turn used memory tools only. |
| `maintenance.stuck.mode` | core/stuck-rules.ts:728-742; maintenance.ts:362-371; maintenance.ts:978-989 | fixed | vague: Said 'acts on the recovery ladder' for supervised and unattended, but supervised only reports and prepares actions for you to approve; only unattended acts by itself (and only with its gate open). |
| `maintenance.stuck.busyWarnMin` | core/stuck-rules.ts:483; core/stuck-rules.ts:591 | fixed | vague: True for ordinary sessions only; subagents use their own limits, and the report only appears in supervised/unattended mode. |
| `maintenance.stuck.busyActMin` | core/stuck-rules.ts:484; core/stuck-rules.ts:486 | fixed | vague: At this point the ladder starts with a note to the agent (rung 1) and only then an interrupt (rung 2); 'before an interrupt is proposed' skips the note. |
| `maintenance.stuck.jobSilentMin` | core/stuck-rules.ts:519 | right |  |
| `maintenance.stuck.pendingMin` | core/stuck-rules.ts:544 | right |  |
| `maintenance.stuck.drainMax` | core/stuck-rules.ts:556-570 | fixed | Said the failures 'stop' the session; the rule only reports a failure loop to you (rung 6), it never interrupts. |
| `maintenance.stuck.drainWindowMin` | core/stuck-rules.ts:558 | right |  |
| `maintenance.stuck.mcpRetrySec` | core/stuck-rules.ts:572-582; core/stuck-rules.ts:707 | fixed | Said 'warning'; rung 4 is never an alert nor automatic: after this time apex only offers to reconnect the MCP server and waits for your approval. |
| `maintenance.stuck.maxActionsPerHour` | core/stuck-rules.ts:709; maintenance.ts:775 | right |  |
| `maintenance.stuck.unattendedMinDetections` | core/stuck-rules.ts:182-203 | fixed | Said 'logged detections'; only detections YOU reviewed in the Stuck tab count, and only with the earned gate. |
| `maintenance.stuck.unattendedMaxFalsePositives` | core/stuck-rules.ts:182-203 | fixed | It is a ratio (false alarms allowed per that many reviewed detections), not a plain total; and it only counts reviewed ones. |
| `maintenance.stuck.childBusyWarnMin` | core/stuck-rules.ts:483 | right |  |
| `maintenance.stuck.childBusyActMin` | core/stuck-rules.ts:484 | right |  |
| `maintenance.stuck.childJobSilentMin` | core/stuck-rules.ts:519-524 | fixed | vague: Did not say before what. |
| `maintenance.stuck.childIdleMin` | core/stuck-rules.ts:463 | right |  |
| `maintenance.stuck.postCompactionMin` | core/stuck-rules.ts:449; core/stuck-rules.ts:460 | right |  |
| `maintenance.stuck.orphanMin` | core/stuck-rules.ts:650; core/stuck-rules.ts:661 | fixed | vague: Left out the second case: also a stalled subagent whose own note did not help. |
| `maintenance.stuck.childEscalateMin` | core/stuck-rules.ts:524; core/stuck-rules.ts:659; core/stuck-rules.ts:701 | right |  |
| `maintenance.stuck.personQuietMin` | core/stuck-rules.ts:389-390; core/stuck-rules.ts:445; core/stuck-rules.ts:478; core/stuck-rules.ts:518; core/stuck-rules.ts:642 | fixed | Does not protect any session you write in: it is only read by the subagent and orchestrator rules; an ordinary session busy for long is still reported. |
| `maintenance.stuck.childMaxActionsPerHour` | core/stuck-rules.ts:721 | right |  |
| `maintenance.stuck.childMaxActionsPerHourAll` | core/stuck-rules.ts:724 | right |  |
| `maintenance.stuck.gate` | maintenance.ts:527; core/stuck-rules.ts:734 | fixed | vague: Did not say it only matters in unattended mode, nor what 'earned' needs. |
| `maintenance.stuck.gateWindowHours` | core/stuck-rules.ts:848; maintenance.ts:554 | right |  |
| `maintenance.stuck.gateCloseAtFalsePositives` | core/stuck-rules.ts:849; maintenance.ts:554 | right |  |
| `maintenance.stuck.standalone` | maintenance.ts:978-979 | fixed | vague: 'The workbench' was not named: it means the Workbench setting (workbench.enabled). |
| `notifications.quietAgents` | core/quiet-sessions.ts:99-123; index.ts:568 | right |  |
| `redact.mode` | core/redact.ts:268; redact.ts:104 | fixed | vague: warn does not just 'report': it leaves text unchanged and only writes a debug log line; unclear where. |
| `redact.patterns` | core/patterns.ts:392; redact.ts:83 | right |  |
| `redact.bundles` | core/patterns.ts:381; redact.ts:83 | fixed | vague: Does not say the list replaces the default one, nor that sets like pii or network are off until added. |
| `redact.minConfidence` | core/patterns.ts:371-383; redact.ts:83 | right |  |
| `redact.allowlist` | core/redact.ts:161; redact.ts:84 | fixed | Says 'values' but entries are regular expressions tested against each detected secret. |
| `redact.prefix` | core/redact.ts:260-263; redact.ts:101 | fixed | The prefix is part of the marker itself (not text before it), and changing it stops older markers from being restored. |
| `redact.suffix` | core/redact.ts:260-263; redact.ts:102 | fixed | The suffix is part of the marker itself (not text after it), and changing it stops older markers from being restored. |
| `redact.key` | redact.ts:93; core/crypto.ts:59 | fixed | There is no 'vault'; this is the encryption key behind the markers; it also accepts plain text, hex or base64, and empty uses a key apex saves itself. |
| `redact.restore.toolInput` | redact.ts:137; redact.ts:220; redact.ts:247 | right |  |
| `redact.source.enabled` | redact.ts:213; core/redact-source.ts:57 | fixed | vague: Does not say it only works in strict mode. |
| `redact.source.incremental` | redact.ts:180-181; core/redact-incremental.ts | fixed | vague: Does not say it only has an effect together with 'Hide before saving' in strict mode. |
| `cred.minLength` | cred.ts:199; core/cred.ts:320; core/cred-tools.ts:348; core/cred-capture.ts:161 | fixed | vague: Also refuses adding or editing a secret shorter than this, not only skipping it when hiding. |
| `cred.group` | cred.ts:187; core/kdbx.ts:276; core/env-mirror.ts:364 | fixed | It is the folder (group) inside the KDBX file where new entries are created, not a 'group the store belongs to'; entries in other groups are still read. |
| `cred.approval.minutes` | core/cred-tools.ts:620-638; cred.ts:264 | fixed | vague: Applies only to local proxy approvals when the person picks the time option; show and reveal approvals are always one-time. |
| `cred.approval.uses` | core/cred-tools.ts:620-639 | fixed | '0: no limit' is false: when the person picks the requests option, 0 gives 20 requests. |
| `cred.kdbx.enabled` | cred.ts:200; cred.ts:176 | right |  |
| `cred.kdbx.path` | cred.ts:169; cred.ts:174 | right |  |
| `cred.kdbx.password` | cred.ts:170; cred.ts:181 | right |  |
| `cred.kdbx.keyFile` | cred.ts:171; cred.ts:177 | right |  |
| `cred.kdbx.createIfMissing` | cred.ts:172; core/cred-store.ts | right |  |
| `cred.kdbx.watch` | cred.ts:188; core/cred-store.ts:281-286 | right |  |
| `cred.mobile.enabled` | core/cred-ui.ts:421; core/cred-ui.ts:787; docs/CRED.md:83 | fixed | vague: Only a noun phrase; does not say what is answered nor that off cancels requests no apex window answers. |
| `cred.mobile.mode` | core/cred-ui.ts:422; core/cred-ui.ts:803; docs/CRED.md:25 | fixed | vague: 'Always: it answers every time' is inexact: the phone form opens at once next to the windows and the first answer wins; fallback also opens at once when the open windows are idle. |
| `cred.mobile.showSeconds` | core/cred-ui.ts:723; core/cred-ui.ts:423 | right |  |
| `cred.mobile.allowTyped` | core/config.ts:321; core/config.ts:2338 | unused | No code reads it; only a warning is logged if present (searched all .ts outside tests/node_modules). |
| `cred.env.inject` | cred.ts:277; core/env-inject.ts:1-25 | fixed | vague: Does not say it needs the KeePassXC file, strict redaction and OpenCode's own env secrets off, nor that it only covers the agent's own commands. |
| `cred.env.mirror` | cred.ts:207; cred.ts:225-296; core/env-mirror.ts:1-40 | fixed | vague: 'Those entries' refers to another key; does not say it syncs both ways and needs the KeePassXC file. |
| `extras.credentialUse.enabled` | extras.ts:43-48 | unused | Says it starts the credential-use MCP server; it does not (only logs a warning when true, or auto with the KeePassXC file on). |
| `extras.credentialUse.package` | core/config.ts:343 (schema only); searched extras.ts, index.ts, cred*.ts | unused | Says it names the package providing the server; nothing starts it any more. |
| `extras.credentialUse.secretInput` | core/config.ts:344 (schema only); searched extras.ts, index.ts, cred*.ts | unused | Describes how secrets are entered into a server that no longer exists; entry is now apex's own forms. |
| `extras.credentialUse.urlAccess` | core/config.ts:345 (schema only); searched extras.ts, index.ts, cred*.ts | unused | Describes who can open an address of a server that no longer exists. |
| `extras.credentialUse.approvalMinutes` | core/config.ts:346 (schema only); the live setting is cred.approval.minutes (core/cred-tools.ts:638) | unused | Looks live but nothing reads it; the real setting is cred.approval.minutes. |
| `extras.credentialUse.approvalUses` | core/config.ts:347 (schema only); the live setting is cred.approval.uses (core/cred-tools.ts:639) | unused | Looks live but nothing reads it; the real setting is cred.approval.uses. |
| `extras.credentialUse.environment` | core/cred-migrate.ts:44-58; index.ts:301-305 | fixed | Says it gives variables to a server, but no server starts; the only use is reading old CREDUSE_KDBX_PATH / _PASSWORD_ENV / _KEYFILE to find an existing credential file. |
| `extras.astGrep.enabled` | extras.ts:50-60; docs/EXTRAS.md | fixed | vague: Does not say it is downloaded and run with npx on first use, nor that the ast-grep program must be installed. |
| `extras.astGrep.package` | extras.ts:53 | fixed | vague: Does not say apex runs it with npx -y, so whatever package is named is downloaded and run. |
| `extras.astGrep.root` | extras.ts:55 | right |  |
| `extras.astGrep.environment` | extras.ts:56-57; core/settings.ts:244 | right |  |
| `extras.mcp` | extras.ts:63-72 | right |  |
| `events.routing` | events.ts:493; core/config.ts:425 | fixed | vague: Does not say which subscription 'first' picks. |
| `events.subscriptions` | events.ts:743; events.ts:787 | fixed | vague: 'Wake' is misleading: by default an event only leaves a silent note in the session, it wakes the agent only if the rule says so. |
| `events.server.url` | events.ts:914; core/server-endpoint.ts:8 | fixed | vague: It is the address of this OpenCode server as local scripts reach it (found automatically when empty), not a separate 'events server'. |
| `events.server.publicUrl` | events.ts:915; core/server-endpoint.ts:203 | right |  |
| `events.tools.enabled` | core/tools-run.ts:138; events.ts:923 | fixed | False: tools.run is a call for programs outside OpenCode (watchers, scripts holding the server password), not a function given to agents. |
| `events.tools.allow` | core/tools-run.ts:62 | right |  |
| `events.tools.deny` | core/tools-run.ts:61 | right |  |
| `events.tools.agent` | core/tools-run.ts:143 | fixed | vague: Not 'the agent that runs' it: it is the agent whose permissions apply, and a call can name another. |
| `events.tools.timeoutMs` | core/tools-run.ts:172 | fixed | vague: Unit (milliseconds) missing; a call can set its own limit. |
| `guard.mode` | guard.ts:263; core/guard.ts:64 | fixed | vague: Enforce also applies allow and ask from rules (including built-in ones), not only denies. |
| `guard.fallback` | core/guard.ts:192 | right |  |
| `guard.keep` | core/guard.ts:277; guard.ts:206 | right |  |
| `guard.agents` | core/guard.ts:155 | fixed | vague: Does not say the * key holds rules for every agent. |
| `grants.enabled` | index.ts:454; core/grants.ts:1487 | fixed | Off also turns off the built-in safe profile and grants.allow (they live in the same module); text mentions only remembering. |
| `grants.fromUser` | core/grants.ts:1250 | fixed | vague: 'Always' answers also create the same narrow permission, not only 'once'. |
| `grants.fromAdvisor` | advisor.ts:523 | right |  |
| `grants.ttlDays` | core/grants.ts:750; core/grants.ts:775 | right |  |
| `grants.maxPerProject` | core/grants.ts:765 | right |  |
| `grants.profile` | core/grants.ts:1487; core/grants.ts:1017 | right |  |
| `grants.profileTests` | core/grants.ts:1487; core/grants.ts:890 | right |  |
| `grants.allow` | core/grants.ts:1468; core/grants.ts:1017 | fixed | vague: Rules only work while the safe profile is on, and only from global settings. |
| `memorySync.repo` | memory-sync.ts:82; core/config.ts:830 | fixed | vague: Does not say your memory is uploaded there, nor that it is required for memory sync. |
| `memorySync.branch` | memory-sync.ts:88 | right |  |
| `memorySync.dir` | memory-sync.ts:89 | right |  |
| `memorySync.intervalMinutes` | memory-sync.ts:91; memory-sync.ts:229 | right |  |
| `memorySync.machine` | memory-sync.ts:75; memory-sync.ts:90 | right |  |
| `memory.store` | core/memory-store.ts:221 | right |  |
| `memory.import.claude.enabled` | index.ts:526; memory-import.ts:5 | right |  |
| `memory.import.claude.intervalMinutes` | index.ts:526; memory-import.ts:5 | right |  |
| `memory.sources` | index.ts:499; core/memory-sources.ts:2; memory-import.ts:166 | fixed | vague: Does not explain the list entries (path, optional glob, mode) nor that ingest sends text to the librarian model. |
| `plan.minSteps` | core/config.ts:745 (no reader); swarm-prompts.ts:249 | unused | No code reads it: the agent prompt says 'several steps' without this number (searched config.plan.minSteps, plan?.minSteps, minSteps across *.ts excluding tests; only schema, type and texts match). |
| `plan.closeCheck` | core/plan-tracking.ts:438 | fixed | 'Checks the plan is done before it closes' is wrong: when the main agent goes idle with open steps it gets one note listing them, and the plan closes itself once all are done. |
| `plan.dependencies` | core/plan-tracking.ts:42; core/plan-tree.ts:379 | fixed | vague: Does not say what each value does. |
| `plan.recite` | core/plan-recite.ts:25; docs/CONFIG.md:338 | fixed | vague: Does not say what each value does. |
| `plan.projectDir` | index.ts:487; core/plan-env.ts:135 | fixed | vague: Does not say it is Plan mode's files, saved in the project's .opencode/plan as well as the home folder. |
| `plan.reminderEvery` | core/plan-env.ts:212; core/plan-tracking.ts:411 | fixed | 'Steps' reads as plan steps, but it counts turns of the main agent with an open plan and no delegation. |
| `plan.checks` | core/plan-tools.ts:22; core/plan-env.ts:154; core/plan-check-flow.ts | fixed | vague: Does not say apex runs shell commands by itself, under the writing agent's permissions, and only from global settings. |
| `plan.checkTimeoutSec` | core/plan-check-flow.ts:48 | right |  |
| `plan.progress` | core/plan-env.ts:155 | right |  |
| `plan.todoAlias` | core/plan-tools.ts:324 | right |  |
| `plan.bar` | ui.ts:761; gui/plan-bar-model.ts:85 | fixed | vague: Does not say it needs the UI module, and the bar shows nothing while there is no plan. |
| `projectConfig.trust` | core/config.ts:2109; core/project-trust.ts | fixed | vague: 'Always counts' is unclear; does not say ask ignores them until accepted and asks again when they change. |
| `projectConfig.accepted` | core/config.ts:2113; core/project-trust.ts:75 | right |  |
| `projectConfig.rejected` | core/config.ts:2113; core/project-trust.ts:75 | right |  |
| `tour.notice` | tour.ts:242; core/tour-state.ts:56 | fixed | Says it shows a notice, but the code only writes one line to the plugin log once per version; nothing reaches the chat. |
| `tour.model` | core/config.ts:902-903; tour.ts:45 (no code reads it) | unused | Nothing reads it: the tour runs in the current session with that session's model. Searched tour.ts, core/*.ts, index.ts (only the schema, RETIRED_CONFIG_KEYS and project-config.ts:112 mention it). |
| `tour.demos.webhook` | tour.ts:132; tour.ts:74,101 | fixed | vague: True but does not say what the demo does: it publishes a temporary public web address, only with your yes. |
| `tour.demos.cred` | core/config.ts:909; tour.ts:74,101 (only passed to the script, no tool) | unused | No code acts on it: the credentials step is only explained, there is no demo tool. Searched tour.ts, core/tour-script.ts, core/*.ts. |
| `ui.forms` | index.ts:463,493; ui.ts:155,198 | fixed | Does not say it only works with the ui module (off by default) nor which forms it covers (plan approval, clashes, advisor stopped, tour setup); with it off apex answers in text. |
| `ui.clashForm` | index.ts:493; advisor.ts:1508,1550 | fixed | vague: Does not say what a clash is nor what the form offers; also needs the advisor, ui.forms and the ui module. |
| `ui.breakerForm` | index.ts:493; advisor.ts:1419,1574,1582 | right |  |
| `ui.panel.backend` | index.ts:375-378; core/plan-panel.ts:160-165 | fixed | vague: Lists the three values without saying what each does or what they need. |
| `workbench.enabled` | core/workbench-gate.ts:23; index.ts:405,517; core/config.ts:955 | fixed | vague: Incomplete: it is the one switch of an experimental area that also runs the stuck-session watcher and reads OpenCode's database; off, none of it runs. |
| `workbench.autonomy` | core/proposals.ts:118-123; ui.ts:697 | fixed | vague: "acts within its limits" does not say what acts alone or what the limit is (kind ceilings and the daily cap). |
| `workbench.unattendedDailyCap` | core/proposals.ts:122; ui.ts:698 | fixed | vague: Does not say what 0 means (no change is applied on its own). |
| `workbench.watchDays` | core/proposal-apply.ts:89; ui.ts:699 | right |  |
| `usage.dbPath` | core/opencode-db.ts:18-24; daemon/usage.ts:50-56; cred.ts:213; index.ts:310 | fixed | Says the database is only read; true for the usage figures, but the credential env mirror (cred.env.mirror, off by default) opens the same file and writes to it. |
| `usage.rollupMinutes` | daemon/usage.ts:99,106-111; core/config.ts:969 | fixed | vague: "Rollup" is jargon, and it only runs while the workbench is on; the daemon rejects 0 and anything above 1440. |
| `browser.mode` | browser.ts:105,324; core/config.ts:663-668 | fixed | Calls the module "retired" but index.ts:543 still registers it when modules.browser is true; it only does nothing while that module is off. |
| `browser.cdpUrl` | browser.ts:111,130; browser/cdp.ts:74 | fixed | Says "retired", but it is used whenever the browser module is on (deprecated, not removed). |
| `browser.profile` | browser.ts:111,131 | fixed | Says "retired" and does not say what it does: it names a Chromium profile folder, wins over the address, and is used with the browser module on. |
| `browser.connectTimeoutMs` | browser.ts:134; browser/cdp.ts:74,89 | fixed | Says "retired", but it is the time each connection attempt waits while the browser module is on; it must be above 0. |
| `browser.reconnectSeconds` | browser.ts:332 | fixed | Says "retired", but apex waits this long before re-attaching a lost browser while the module is on; 0 re-attaches at once. |
| `browser.headers` | browser.ts:132; browser/cdp.ts:597-599 | fixed | Says "retired", but the headers are sent when connecting to the browser address while the module is on. |
| `browser.caFile` | browser.ts:580-583 | fixed | Says "retired"; it is read when the module is on and the address is wss://, otherwise ignored. |
| `browser.insecureSkipVerify` | browser.ts:580-584 | fixed | Says "retired"; it really turns off the certificate check for wss:// addresses while the module is on (a security risk, not said). |
| `modules.redact` | index.ts:113; redact.ts:3-12; docs/REDACT.md:51-54 | fixed | Says secrets are hidden from "saved history", but by default only what is sent to the model is cleaned; the history keeps the originals unless redact.source.enabled is on. |
| `modules.cred` | index.ts:299; cred.ts:200; core/cred-tools.ts:132 | fixed | vague: Without cred.kdbx.enabled (off by default) there is no store: only old secrets are hidden. The forms to enter credentials also need the ui module. |
| `modules.extras` | index.ts:318 | right |  |
| `modules.agentRequest` | index.ts:327 | right |  |
| `modules.swarm` | index.ts:268; index.ts:130 | right |  |
| `modules.idleCompact` | index.ts:408; docs/CONFIG.md:479-494 | fixed | vague: "A while" is vague and it does not say each summary costs a model call (idleCompact.afterMinutes sets the wait). |
| `modules.memorySync` | index.ts:421; docs/MEMORY-SYNC.md:1-30 | fixed | vague: Does not say it sends your memory to a git repository (memorySync.repo, required) and that it runs by itself on a timer. |
| `modules.plan` | index.ts:339 | right |  |
| `modules.ui` | index.ts:393; docs/SETTINGS.md:13; docs/CONFIG.md:368-380 | fixed | vague: Lists the plan panel, which does not need this module (its link comes from plan.ts and the events and tunnels modules); the module really enables the apex-ui RPC: this page, decision and credential forms, live shell output. |
| `modules.events` | index.ts:331; docs/EVENTS.md:1-15 | fixed | vague: Webhooks reach apex through the tunnels module; this one is the local entry that lets outside programs send events and run tools, and automations and the plan link depend on it. |
| `modules.advisor` | index.ts:489-495; index.ts:125,234 | fixed | Says it "can" answer for you; by default (advisor.decisive on) its allow or deny is applied. Also the memory tools are registered inside this module, so turning it off removes them. |
| `modules.guard` | index.ts:434; index.ts:143 | fixed | vague: Says "your" rules, but with none the built-in rules still act; and mode report only records. |
| `modules.browser` | index.ts:543-547; core/config.ts:1247 | fixed | Says "retired", but the module still works when on (deprecated, off by default); it serves OpenCode's browser tools from a headless or remote Chromium. (gui/settings-layout.ts RETIRED and RETIRED_CONFIG_KEYS also call it a no-op.) |
| `modules.tempAccess` | index.ts:447; core/temp-access.ts:1-14 | right |  |
| `modules.endpoints` | index.ts:534; endpoints.ts; docs/ENDPOINTS.md:1-30 | fixed | Does not say the addresses are public Internet URLs and that a background helper process runs. |
| `modules.automations` | index.ts:539; docs/AUTOMATIONS.md:1-10 | fixed | vague: Does not say it needs the events and tunnels modules on, or that it works through a local MCP server named apex. |

## Later additions

- `voice.call.brain.enabled` / `model` renamed in the page texts to "Super-orchestrator" (checked in `core/voice/brain.ts` and `core/voice-call-brain.ts`: it directs up to 6 sessions at once, chains steps, watches sessions, reads memory, risky orders go to the advisor); `voice.call.model` help says any OpenAI Realtime or GPT-Live compatible server works.

## Layout changes

- `extras.credentialUse.*`, `tour.model`, `tour.demos.cred`, `advisor.learn.nudge.hidden`, `advisor.learn.recall.embeddings.dim` and `plan.minSteps` do nothing: they count as retired (`RETIRED`/`isRetired` in `gui/settings-layout.ts`). The `extras.credentialUse.*`, `tour.*`, `nudge.hidden` and `embeddings.dim` keys moved to "Retired and rarely used"; `plan.minSteps` stays in Plan (a test quotes its group) but is flagged retired.
- Taken out of the common list because they do nothing or are rarely changed: `extras.credentialUse.enabled`, `plan.minSteps`, `tour.notice` (it only writes a log line), `maintenance.stuck.personQuietMin` (it only affects subagent and orchestrator rules).

## Doubts for the owner

- `notes.ephemeral`: the code comment (`core/ephemeral-notes.ts`) says the person still sees the notes, `docs/CONFIG.md:231` says they paint nothing. Not settled; the help text no longer says either.
- `browser.*` and `modules.browser` are shown as retired, but `index.ts:543` still registers the module when `modules.browser` is true (deprecated, not removed); their texts now say "only with the browser module on".
- `core/config.ts` uses `.positive()` or `.int().positive()` for many minute, second and day keys, so 0 is refused, while the page's minimum shows 0. The texts do not claim 0 is valid.
- `docs/ADVISOR.md` gives defaults that differ from `core/config.ts` for `advisor.feed.maxPermissionChars` and `advisor.conversationMessages`; the code was followed and the doc left alone. `docs/CONFIG.md` says only `multilingual-e5-small` exists, the code has `hs-embed-1` too.
- `swarm.safeDefaults` fills `advisor.timeoutMs`, `advisor.conversationMessages` and `advisor.actions` when unset, so the effective values differ from the plain defaults.
- `modules.ui`: the plan link is registered in `plan.ts` and does not need `modules.ui`; not checked whether the panel page itself calls the `apex-ui` RPC.
- Several memory-sync/import timers are owned by one plugin instance per process; with several projects open and a project file overriding those keys, which value wins was not tested.

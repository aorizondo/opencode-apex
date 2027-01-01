/**
 * opencode-apex — Modular monolithic plugin for OpenCode V2 (Effect-native API).
 *
 * Modules:
 * - redact: Secret detection (regex), encryption-based redaction, restore on tool input
 * - cred: apex manages the credential KDBX (single writer; apex_cred_* tools, headless capture,
 *   redaction of its secrets, credentials.changed)
 * - extras: injects MCP servers into OpenCode's config (ast-grep-edit-mcp, any other)
 * - agentRequest: sends agents.<name>.request headers/body, which OpenCode 2.x ignores
 * - swarm: (on by default) build as orchestrator plus specialist subagents, each with its model tier
 * - events: RPC event ingestion (callbacks/webhooks), published for automations, and tools.run
 * - advisor: allow/deny permission decisions via a dedicated agent + side session
 * - guard: meta-permissions per agent/tool/path (on by default, enforce mode)
 * - browser: (deprecated, off by default; OpenCode's browse replaces it) browser.* tools
 *   against a headless or remote Chromium over CDP (attach on request)
 * - tempAccess: external_directory without prompts in OpenCode's temp directory
 * - grants: lo concedido una vez y lo que permite el advisor, como permisos estrechos y duraderos
 * - endpoints: OpenTunnel routes and verified webhooks, kept by a per-user apex daemon
 *   that outlives the plugin (daemon/main.ts)
 *
 * Built on the official Effect plugin API: https://opencode.ai/v2/docs/build/plugins/effect/
 */

import { Plugin } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"
import { homedir } from "node:os"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { learnDirectory } from "./core/learn-store.js"
import { apexConfigSchema, loadApexConfig, IDLE_COMPACT_AFTER_MINUTES_DEFAULT, IDLE_COMPACT_MODULE_DEFAULT, type ApexConfig, type ApexConfigLoadResult } from "./core/config.js"
import { mapCredentialUse } from "./core/cred-migrate.js"
import { createCredUi } from "./core/cred-ui.js"
import { credProxyPort } from "./core/cred-proxy-client.js"
import { credPagesPort } from "./core/cred-pages-client.js"
import { daemonPaths } from "./daemon/shared.js"
import { emit as busEmit } from "./core/bus.js"
import { opencodeBusPayload } from "./core/event-privacy.js"
import { register as registerRedact, createDefaultRedactConfig, redactHandler, type RedactConfig } from "./redact.js"
import { register as registerCred, createDefaultCredConfig, type CredConfig } from "./cred.js"
import { setRegisteredCredFile } from "./core/cred-store.js"
import { register as registerExtras, registerCredentialUseGuard, AST_GREP_SERVER, CREDENTIAL_USE_SERVER } from "./extras.js"
import { withSafeSettings } from "./core/safe-defaults.js"
import { createRiskRuntime, registerRiskHook, riskModes, unknownRiskClasses } from "./core/risk-classes.js"
import { registerRiskCommand } from "./core/risk-command.js"
import { withAutonomy } from "./core/autonomy.js"
import { parsePersonRules, readPersonConfigDocs, NO_PERSON_RULES } from "./core/person-rules.js"
import { register as registerAgentRequest } from "./agent-request.js"
import { register as registerSwarm, ROLES as SWARM_ROLES } from "./swarm.js"
import { technicalSpecs } from "./core/advisor-failover.js"
import { register as registerIdleCompact } from "./idle-compact.js"
import { register as registerMemorySync } from "./memory-sync.js"
import { register as registerPlan, type PanelOptions } from "./plan.js"
import { register as registerUi } from "./ui.js"
import { ensureCallAgent } from "./core/voice-call-agent.js"
import { registerShellEnv } from "./core/shell-env.js"
import { registerMaintenance } from "./maintenance.js"
import { register as registerEvents, createDefaultEventsConfig, type EventsConfig } from "./events.js"
import { register as registerAdvisor, createDefaultAdvisorConfig, type AdvisorConfig } from "./advisor.js"
import { registerSilentSentinel } from "./core/silent-sentinel.js"
import { registerPlanPath } from "./core/plan-path.js"
import { registerNotes } from "./core/notes.js"
import { register as registerGuard, createDefaultGuardConfig, reportToolVisible, type GuardConfigShape } from "./guard.js"
import { registerHelperLock } from "./core/helper-lock.js"
import { openCodeOrigins, registerOpenCodePage } from "./core/opencode-page.js"
import { registerTypedLedger } from "./core/typed-ledger.js"
import { mergeGuardAgents } from "./core/guard.js"
import { learnBlockers } from "./core/learn-librarian.js"
import { register as registerBrowser, createDefaultBrowserConfig, type BrowserConfigShape } from "./browser.js"
import { registerCentralRpc } from "./core/rpc.js"
import { registerLanguage, speaking } from "./core/language.js"
import { registerProjectTrust } from "./core/project-trust.js"
import { rememberLoaded } from "./core/loaded-config.js"
import { registerConfigCommands } from "./core/config-commands.js"
import { registerCallShortcut } from "./core/call-shortcut-command.js"
import { registerSkills } from "./core/skills.js"
import { registerHiddenCheckpoint, registerHiddenMessages } from "./core/hidden-messages.js"
import { registerEphemeralNotes } from "./core/ephemeral-notes.js"
import { registerQuietPush } from "./core/quiet-sessions.js"
import { setVoiceApproval } from "./core/wb-voice-rpc.js"
import { setEmbedApproval } from "./core/embed-consent.js"
import { compatibilityWarnings, failedFeatures, isolate } from "./core/compat.js"
import { opencodeTempDir, registerTempAccess } from "./core/temp-access.js"
import { registerGrants } from "./core/grants.js"
import { registerProjectIdMigration } from "./core/project-id-migrate.js"
import { defaultGrantsConfig } from "./core/config.js"
import { register as registerEndpoints, MCP_SERVER as APEX_MCP_SERVER } from "./endpoints.js"
import { register as registerMachines, MACHINE_WORKER, serverSettings } from "./machines.js"
import { configDirectory } from "./core/server-endpoint.js"
import { createHostFlag, machinesFlagBridge, machinesFlagSettled } from "./core/host-flag.js"
import { register as registerTour } from "./tour.js"
import { register as registerHostFlags, hostFlagModules } from "./host-flags.js"
import { autonomyState, effectiveModules, featureStates, moduleStates } from "./core/module-state.js"
import { register as registerMemory, memoryOrdersFor } from "./memory.js"
import { register as registerMemoryImport } from "./memory-import.js"
import { createSourceIndex } from "./core/memory-sources.js"
import { applyMemoryStore, ensureOpencodeStore, opencodeStore } from "./core/memory-store.js"
import { explicitStore, keepsApexStore, readPointer, resolveMemoryStore } from "./core/memory-home.js"
import { outboundRedact } from "./redact.js"
import { setMemoryOrdersProvider } from "./core/memory-track.js"
import { captureLogContext } from "./core/plugin-log.js"
import { defaultWikiDir } from "./core/learn-librarian.js"
import { DEFAULT_RECALL_CONFIG, setRecallRecording } from "./core/wiki-recall-hook.js"
import { embedClient } from "./core/embed-client.js"
import { memoryDirectory } from "./core/recall-ledger.js"
import { setAttemptRecording } from "./core/metrics-attempts.js"
import { workbenchInstance, workbenchRecording } from "./core/workbench-gate.js"
import { agentAppends, registerAgentAppend, setAgentAppends, wikiPointerFor } from "./core/agent-append.js"
import { enableStats } from "./core/tour-stats.js"

const SWARM_SUBAGENTS = SWARM_ROLES.filter((role) => role.mode === "subagent").map((role) => role.id)

// Plugin version
const VERSION = "2.5.12"

interface ModuleConfigs {
  redact: RedactConfig & { enabled: boolean }
  cred: CredConfig & { enabled: boolean }
  events: EventsConfig & { enabled: boolean }
  advisor: AdvisorConfig & { enabled: boolean }
  guard: GuardConfigShape & { enabled: boolean }
  browser: BrowserConfigShape
}

/**
 * Merge user config with defaults for each module.
 */
function getModuleConfigs(userConfig: ApexConfig): ModuleConfigs {
  return {
    redact: { ...createDefaultRedactConfig(), ...userConfig.redact, enabled: userConfig.modules?.redact ?? true },
    cred: {
      ...createDefaultCredConfig(),
      ...userConfig.cred,
      kdbx: { ...createDefaultCredConfig().kdbx, ...userConfig.cred?.kdbx },
      enabled: userConfig.modules?.cred ?? true,
    },
    events: { ...createDefaultEventsConfig(), ...userConfig.events, enabled: userConfig.modules?.events ?? true } as ModuleConfigs["events"],
    // El advisor comparte con el swarm el enfriamiento de cuota y el fichero de estado (LEARN fase 1).
    advisor: {
      ...createDefaultAdvisorConfig(),
      ...userConfig.advisor,
      enabled: userConfig.modules?.advisor ?? true,
      quotaCooldownMinutes: userConfig.swarm?.quotaCooldownMinutes,
      stateFile: userConfig.swarm?.stateFile,
      tiers: userConfig.swarm?.tiers,
      // With the swarm off, the advisor module blocks a librarian quota failure (one owner per failure).
      swarmOn: userConfig.modules?.swarm ?? true,
      // Order warning: the learning review must run before idle compaction (LEARN.md). Only the "eager" mode compacts after
      // `afterMinutes` of idleness ("hold" works from the cache lifetime), and the module has its own default.
      idleCompactAfterMinutes:
        (userConfig.modules?.idleCompact ?? IDLE_COMPACT_MODULE_DEFAULT) && (userConfig.idleCompact?.mode ?? "eager") === "eager"
          ? (userConfig.idleCompact?.afterMinutes ?? IDLE_COMPACT_AFTER_MINUTES_DEFAULT)
          : undefined,
    },
    // On by default (modules.guard); `false` turns it off. Without rules of the person it applies only apex's own defaults.
    // `agents` se mezcla por agente: la config validada siempre trae `agents: {}` y,
    // con un spread plano, borraba las reglas por defecto de apex-advisor.
    guard: {
      ...createDefaultGuardConfig(userConfig.advisor?.learn?.wiki?.dir),
      ...userConfig.guard,
      agents: mergeGuardAgents(createDefaultGuardConfig(userConfig.advisor?.learn?.wiki?.dir).agents, userConfig.guard?.agents),
      // On by default, in enforce mode since 2.1 (report mode records decisions and changes none). `false` turns it off.
      enabled: userConfig.modules?.guard ?? true,
    },
    // Obsoleto desde 0.3.0, desactivado por defecto: para usar tu navegador está `browse`
    // de OpenCode (https://opencode.ai/product/browse). Queda para Chromium headless o
    // remoto por CDP y para las capturas de rendimiento de `browser.*`.
    browser: {
      ...createDefaultBrowserConfig(),
      ...userConfig.browser,
      enabled: userConfig.modules?.browser ?? false,
    },
  }
}

/**
 * Main plugin definition (Effect-native).
 */
export default Plugin.define({
  id: "apex",
  effect: (ctx) =>
    Effect.gen(function* () {
      // Contexto para el log desde callbacks (core/plugin-log.ts).
      yield* captureLogContext
      // Versiones desalineadas con OpenCode: avisar con la solución antes de fallar críptico.
      for (const warning of compatibilityWarnings(ctx.app?.version)) {
        console.warn(`[apex] ${warning}`)
        yield* Effect.logWarning(`[apex] ${warning}`)
      }

      // Cifras del tour (core/tour-stats.ts): desde aquí los módulos cuentan en la máquina.
      enableStats()

      // Configuration in layers, two channels. Non-sensitive keys: global file
      // (<config>/opencode/opencode-apex.jsonc) < plugin options (opencode.json, one file wins:
      // OpenCode does not merge them) < project file (<project>/.opencode/opencode-apex.jsonc).
      // Sensitive keys (SENSITIVE_CONFIG_PATHS) count only from the global sources. See core/config.ts.
      const home = homedir()
      const projectDir = ctx.location.directory
      // Never reads the project directory for defaults: a failure falls back to the schema defaults.
      const loaded = yield* Effect.tryPromise(() =>
        loadApexConfig({
          projectDir,
          home,
          options: ctx.options as Record<string, unknown> | undefined,
          // OpenCode's project id (the personal layer's folder, project_overlay's too); absent on a host that has none.
          projectId: (ctx.location as { project?: { id?: string } }).project?.id,
        }),
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`[apex] configuration failed, using schema defaults: ${String(error)}`).pipe(
            Effect.andThen(
              Effect.succeed<ApexConfigLoadResult>({
                config: apexConfigSchema.parse({}) as ApexConfig,
                sources: { inline: false, global: false, local: false },
                paths: { global: "", local: "" },
                raw: undefined,
              }),
            ),
          ),
        ),
      )
      // `swarm.safeDefaults` fills in the settings the person did not set (core/safe-defaults.ts); without it, the config as loaded.
      // `autonomy` then fills in how much each function does on its own, where its own key is not written (core/autonomy.ts).
      const autonomy = withAutonomy(withSafeSettings(loaded.config, loaded.raw), loaded.raw)
      const safeConfig = autonomy.config
      // Where the memory is (core/memory-home.ts): the pointer of the last move, else what the person wrote, else the serial value.
      const apexMemory = { wikiDir: safeConfig.advisor?.learn?.wiki?.dir ?? defaultWikiDir(), skillsDir: join(learnDirectory(), "skills") }
      const resolvedStore = resolveMemoryStore({ explicit: explicitStore(loaded.raw), pointer: readPointer(), apex: apexMemory, keepApex: keepsApexStore(loaded.raw) })
      const stored = applyMemoryStore({ ...safeConfig, memory: { ...safeConfig.memory, store: resolvedStore.store } })
      const validatedConfig = stored.config
      const homeStore = stored.store
      if (resolvedStore.mismatch) console.warn(`[apex.memory] memory.store is "${resolvedStore.mismatch.wanted}" in your config but the memory is in "${resolvedStore.mismatch.actual}" (a move made it so): apex uses where the memory is. See /apex-memory-store status.`)
      if (homeStore) {
        try {
          ensureOpencodeStore(homeStore)
        } catch (error) {
          console.warn(`[apex.memory] could not prepare ${homeStore.filesDir}: ${String(error)}`)
        }
      }
      yield* Effect.logInfo(
        `[apex] config: inline=${loaded.sources.inline} global=${loaded.sources.global} local=${loaded.sources.local} project=${loaded.sources.project ?? false} personal=${loaded.sources.personal ?? false} · global=${loaded.paths.global} · local=${loaded.paths.local}${loaded.explain?.project.personalFile ? ` · personal=${loaded.explain.project.personalFile}` : ""}${loaded.explain?.project.projectless ? " · no project" : ""}`,
      )

      // Before any command: their descriptions and answers follow the language of the person (core/language.ts).
      yield* isolate("language", registerLanguage(ctx, validatedConfig.language))

      // What this load read, for settings.explain ("changed since load", core/loaded-config.ts).
      if (loaded.explain) rememberLoaded(projectDir, { fingerprint: loaded.explain.fingerprint, signatures: loaded.explain.signatures, at: Date.now() })

      // The workbench of this instance: its switch and settings come from this loaded config only (never a global).
      const workbench = workbenchInstance(validatedConfig)
      // Attempt and recall recording are process-wide: one stable function, set once. It is on while any live instance
      // has its switch on (core/workbench-gate.ts workbenchRecording), so no instance's close can clear it for the others.
      setAttemptRecording(workbenchRecording)
      setRecallRecording(workbenchRecording)

      // Get module configs with defaults
      const moduleConfigs = getModuleConfigs(validatedConfig)
      if (homeStore) moduleConfigs.advisor.opencodeSkillsDir = homeStore.skillsDir
      moduleConfigs.advisor.memorySourcePaths = (validatedConfig.memory?.sources ?? []).map((s) => s.path)

      // Aprendizaje que el guard impediría (oracle, 8): se avisa en el log, no se cambia la regla.
      if (moduleConfigs.advisor.enabled && (validatedConfig.advisor?.learn?.enabled ?? true)) {
        for (const warning of learnBlockers(moduleConfigs.guard, validatedConfig.advisor?.learn?.wiki?.dir ?? defaultWikiDir())) console.warn(`[apex.learn] ${warning}`)
      }

      // Repository trust (projectConfig.trust: "ask"): the repository's settings do not count until the person accepts them.
      // The question runs in the background, on the first session of this location; nothing waits for the answer.
      const repoTrust = loaded.explain?.project.trust
      const personalFile = loaded.explain?.project.personalFile
      if (repoTrust?.state === "pending") {
        if (personalFile) {
          yield* isolate("project trust", registerProjectTrust(ctx, { trust: repoTrust, personalFile, directory: projectDir }))
        } else {
          yield* Effect.logWarning("[apex] repository trust: this project has no usable id, so no answer can be recorded; the repository's settings do not count")
        }
      }

      // /apex-config (where each setting comes from) and /apex-config-migrate (the obsolete opencode-apex.jsonc files).
      yield* isolate("config commands", registerConfigCommands(ctx, { directory: projectDir }))
      yield* isolate("call shortcut", registerCallShortcut(ctx, { directory: projectDir }))

      // --- Bus: feed OpenCode events into the apex event buffer ---
      yield* ctx.event.subscribe().pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            busEmit(event.type, opencodeBusPayload(event.type, (event.data ?? {}) as Record<string, unknown>), "opencode")
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      )

      // Texto de cola por agente (core/agent-append.ts): `agents.<id>.promptAppend` y `swarm.house` (build y
      // plan). Se registra ANTES que redact, que así lo redacta como al resto del system, y antes que plan y
      // memoria, que añaden después. Con el swarm apagado no hay house.
      const swarmOn = validatedConfig.modules?.swarm ?? true
      // The wiki pointer (B7) is one fixed line, present only when recall is on, so the cache prefix holds.
      // Recall delivers only with redaction on and maxItems > 0 (deliverRecall skips otherwise): no pointer then.
      const recallOn = wikiPointerFor({
        advisorOn: moduleConfigs.advisor.enabled,
        learnOn: moduleConfigs.advisor.learn?.enabled ?? true,
        redactOn: moduleConfigs.redact.enabled,
        recall: moduleConfigs.advisor.learn?.recall ?? DEFAULT_RECALL_CONFIG,
      })
      setAgentAppends(agentAppends(validatedConfig.agents ?? {}, swarmOn ? validatedConfig.swarm?.house : undefined, recallOn))
      yield* isolate("agent appends", registerAgentAppend(ctx))

      // Person-only copies leave the checkpoint text of the request BEFORE redact rewrites it (core/hidden-messages.ts).
      // Not tied to modules.redact: it only removes entries.
      yield* isolate("hidden checkpoint", registerHiddenCheckpoint(ctx))

      // --- Feature modules (conditionally enabled) ---
      // `isolate` (core/compat.ts): a module that cannot register on this OpenCode is turned off with ONE log line and
      // the rest keep working. Not isolated, on purpose: redact, cred and guard. Without them secrets would reach the
      // model or deny rules would stop applying, so a failure there must be loud, not a quiet fail-open.
      // Before redact and cred, which change a prompt: which messages the person typed (core/typed-ledger.ts).
      yield* isolate("typed messages", registerTypedLedger(ctx))
      // Always called: with the module off it only sets a lazy redactor for text apex sends out (read-aloud, cred titles).
      yield* registerRedact(ctx, moduleConfigs.redact)

      // apex es el único escritor del KDBX de credenciales (cred.ts): altas, cambios, proxies y redacción de
      // sus literales. Migración desde credential-use (core/cred-migrate.ts). Puerta de UI (core/cred-ui.ts) y
      // puerto de proxy (daemon). Sin UI conectada, o con modules.ui apagado, las peticiones se cancelan.
      // Canal móvil (cred.mobile): formularios nativos y páginas de un solo uso del daemon (docs/CRED.md).
      const credUi = createCredUi({
        speak: (sessionID, body) => speaking(ctx, sessionID, body),
        mobile: moduleConfigs.cred.mobile,
        pages: credPagesPort({ version: VERSION, paths: daemonPaths() }),
      })
      if (moduleConfigs.cred.enabled) {
        yield* registerCred(ctx, moduleConfigs.cred, {
          credentialUse: mapCredentialUse(
            {
              extrasCredentialUse: validatedConfig.extras.credentialUse,
              mcpEntry: validatedConfig.extras.mcp?.["credential-use"] as { environment?: Record<string, string> } | undefined,
            },
            existsSync,
          ),
          ui: credUi.port,
          proxy: credProxyPort({ version: VERSION, paths: daemonPaths() }),
          dbPath: validatedConfig.usage?.dbPath,
        })
        // Lectura en voz alta (voice.speak): pide aprobación por la misma puerta antes de enviar el texto.
        setVoiceApproval(credUi.port)
        setEmbedApproval(credUi.port)
      } else {
        // The module is off: this directory's door finds no credentials file (core/machines-door-client.ts).
        setRegisteredCredFile(ctx.location?.directory ?? process.cwd(), null)
      }

      // Servidores MCP en la config de OpenCode (ast-grep, cualquier otro declarado en extras.mcp).
      if (validatedConfig.modules?.extras ?? true) {
        yield* isolate("extras", registerExtras(ctx, { extras: validatedConfig.extras }))
      } else {
        // Con extras apagado, apex sigue sin escribir si OpenCode trae un credential-use (M6).
        yield* registerCredentialUseGuard(ctx)
      }

      // Opt-in: envía agents.<x>.request (headers/body), que OpenCode 2.x acepta y no envía
      // (anomalyco/opencode#49550). Retirar cuando OpenCode lo haga solo.
      if (validatedConfig.modules?.agentRequest ?? true) {
        yield* isolate("agentRequest", registerAgentRequest(ctx))
      }

      const events = moduleConfigs.events.enabled ? yield* isolate("events", registerEvents(ctx, validatedConfig), null) : null

      // Build orquestador y subagentes por nivel de modelo. Su hook de permisos va
      // ANTES del guard: el guard es la config explícita del usuario y debe decir la última
      // palabra sobre lo que el enjambre endurece o suelta. Y antes del advisor, que solo
      // juzga lo que siga en "ask".
      // Activado por defecto desde 1.6.0; `"modules": { "swarm": false }` lo apaga.
      // On by default since 2.0; `"modules": { "plan": false }` turns it off.
      const planOn = validatedConfig.modules?.plan ?? true
      // Risk classes (core/risk-classes.ts): on with the swarm off too. The person's own permission rules are read once, here
      // (core/person-rules.ts). Not isolated: without them destructive commands would run unasked, so a failure must be loud.
      const classModes = riskModes(validatedConfig)
      const unknownClasses = unknownRiskClasses(validatedConfig)
      if (unknownClasses.length > 0) yield* Effect.logWarning(`[apex.risk] risk.classes names no class of apex: ${unknownClasses.join(", ")}; ignored`)
      const person = yield* Effect.tryPromise(() => readPersonConfigDocs({ home })).pipe(
        Effect.map(parsePersonRules),
        Effect.catch(() => Effect.succeed(NO_PERSON_RULES)),
      )
      const origins = openCodeOrigins(ctx.location?.directory ?? process.cwd(), validatedConfig.events?.server)
      const risk = yield* createRiskRuntime(ctx, {
        modes: classModes,
        person,
        ownServers: [APEX_MCP_SERVER, AST_GREP_SERVER, CREDENTIAL_USE_SERVER],
        tempDir: opencodeTempDir(),
        origins,
      })
      yield* isolate("opencode page", registerOpenCodePage(ctx, origins))
      if (swarmOn) {
        yield* isolate("swarm", registerSwarm(ctx, {
          config: validatedConfig.swarm ?? {},
          risk,
          modules: {
            events: moduleConfigs.events.enabled,
            endpoints: validatedConfig.modules?.endpoints ?? true,
            // The guard line of the apex tools prompt names apex_guard_report: only when that tool is offered.
            guard: moduleConfigs.guard.enabled && reportToolVisible(validatedConfig.guard?.agents ?? {}),
            advisor: moduleConfigs.advisor.enabled,
            plan: planOn,
          },
          // Same condition as registerPlanPath below: the plan role may also write in <project>/.opencode/plan.
          planProjectDir: validatedConfig.plan?.projectDir !== false,
          // Modelos técnicos que el mantenimiento revisa: solo los de los módulos encendidos (advisor; bibliotecario con aprendizaje).
          technical: technicalSpecs({
            advisorOn: moduleConfigs.advisor.enabled,
            learnOn: moduleConfigs.advisor.learn?.enabled ?? true,
            advisorModel: moduleConfigs.advisor.model,
            librarianModel: moduleConfigs.advisor.librarian?.model,
          }),
        }))
      }

      // After the role policy (so an `autoAllow` lift cannot undo it) and before the guard, temp access, grants and advisor.
      yield* registerRiskHook(ctx, risk)
      yield* isolate("risk command", registerRiskCommand(ctx, classModes))

      // Plan task list, kept by apex from delegations (docs/design/PLAN.md). On by default since 2.0.
      // Independent of swarm: without it, the tools exist but nobody marks [step N] unless the agent does.
      // Link to the plan panel at /apex-plan and /apex-plan-approve (ui.panel.backend). The daemon
      // needs the OpenCode server (events module) and the endpoints module: without them, no link.
      const requestedPanel = validatedConfig.ui?.panel?.backend ?? "daemon"
      const panel: PanelOptions = {
        backend: requestedPanel === "daemon" && !(validatedConfig.modules?.endpoints ?? true) ? "off" : requestedPanel,
        version: VERSION,
        endpoint: events?.endpoint ?? null,
        directory: projectDir,
      }

      // apex notes to the person (core/notes.ts): hooks registered once per instance, if the plan or the advisor use them.
      if (planOn || moduleConfigs.advisor.enabled) {
        yield* isolate("notes", registerNotes(ctx))
      }

      if (planOn) {
        yield* isolate("plan", registerPlan(ctx, validatedConfig.plan ?? {}, panel))
      }

      // texto, RPC `apex-ui` y formularios de decisión para el plan (ui.ts, docs/design/UI.md). Activado por defecto desde 2.5.0-beta.1.
      if (validatedConfig.modules?.ui ?? true) {
        // Apart from the UI: a failure here leaves the call without its butler, not the window without apex.
        yield* isolate("voice-call-agent", ensureCallAgent(ctx))
        yield* isolate("ui", registerUi(ctx, validatedConfig.ui ?? {}, panel, credUi, workbench))
      }

      // Variables that make programs flush their output sooner (core/shell-env.ts). Independent of every module.
      if (validatedConfig.shell?.unbuffer ?? true) {
        yield* isolate("shell unbuffer", registerShellEnv(ctx))
      }

      // Vigilante de agentes atascados (maintenance.ts, WORKBENCH D7). Con maintenance.stuck.mode "off" no hace nada.
      yield* isolate("stuck watcher", registerMaintenance(ctx, validatedConfig.maintenance, workbench.enabled))

      // Compacta las sesiones raíz inactivas antes de que caduque la caché de prompt (modo `hold` por defecto desde 2.5.0-beta.1).
      if (validatedConfig.modules?.idleCompact ?? true) {
        // Volcado a memoria antes de compactar (apexlearn): solo si el aprendizaje del advisor está activo.
        const learn = moduleConfigs.advisor.enabled ? moduleConfigs.advisor.learn : undefined
        const beforeCompact = learn && (learn.enabled ?? true) ? learn.beforeCompact : undefined
        const deliver = learn?.deliver
        yield* isolate("idle compact", registerIdleCompact(ctx, {
          ...(validatedConfig.idleCompact ?? {}),
          ...(beforeCompact ? { beforeCompact } : {}),
          ...(deliver ? { deliver } : {}),
        }))
      }

      // Opt-in: keeps the wiki in a git repo shared with other machines (memory-sync.ts, docs/MEMORY-SYNC.md).
      if (validatedConfig.modules?.memorySync ?? false) {
        yield* isolate("memory sync", registerMemorySync(ctx, {
          ...(validatedConfig.memorySync ?? {}),
          wikiDir: moduleConfigs.advisor.learn?.wiki?.dir ?? defaultWikiDir(),
          // Always given: a move while this process runs decides whether they count (core/memory-sync-cycle.ts syncsDocs).
          docsDir: (homeStore ?? opencodeStore()).docsDir,
          store: resolvedStore.store,
        }))
      }

      // ANTES del advisor, y el orden es funcional, no estético: el host recorre
      // los hooks de `permission.evaluate` en orden de registro sobre el mismo
      // evento, y el advisor solo juzga lo que siga en "ask". Con el guard
      // delante, lo que él resuelve no llega al advisor; al revés, el advisor
      // aprobaría cosas que el guard iba a prohibir.
      if (moduleConfigs.guard.enabled) {
        yield* registerGuard(ctx, moduleConfigs.guard, {
          escalate: swarmOn ? SWARM_SUBAGENTS : [],
          // Only the rules the person wrote decide whether the report tool is offered (see reportToolVisible).
          userAgents: validatedConfig.guard?.agents ?? {},
        })
      }
      // The advisor and the librarian are locked even when the guard is off or only reports (core/helper-lock.ts).
      if (!moduleConfigs.guard.enabled || moduleConfigs.guard.mode !== "enforce") {
        yield* isolate("helper lock", registerHelperLock(ctx, moduleConfigs.guard))
      }

      // Después del guard (sus deny se respetan) y antes del advisor (no ve lo ya resuelto).
      if (validatedConfig.modules?.tempAccess ?? true) {
        yield* isolate("tempAccess", registerTempAccess(ctx))
      }

      // Permisos dinámicos (core/grants.ts): lo concedido una vez y lo que permite el advisor. Antes del
      // advisor, para que lo que ya tiene grant no le llegue.
      const grantsConfig = validatedConfig.grants ?? defaultGrantsConfig()
      if (grantsConfig.enabled) {
        yield* isolate("grants", registerGrants(ctx, grantsConfig))
      }

      // apex's per-project files follow OpenCode's project id once (core/project-id-migrate.ts).
      yield* isolate("project ids", registerProjectIdMigration(ctx))

      // Tour (tour.ts): apex_stats, /apex-tour, demostraciones y aviso. Antes del advisor:
      // el probe de la demostración pasa a `ask` aquí y el advisor lo resuelve.
      yield* isolate("tour", registerTour(ctx, validatedConfig.tour ?? {}, {
        version: VERSION,
        // Forms are settled by registerUi (ui.ts), which runs only with modules.ui.
        forms: (validatedConfig.modules?.ui ?? true) && (validatedConfig.ui?.forms ?? true),
        decisive: moduleConfigs.advisor.decisive,
        modules: effectiveModules(moduleStates(validatedConfig)),
        live: () => {
          const states = moduleStates(validatedConfig, failedFeatures())
          const modules = effectiveModules(states)
          return { modules: states, features: featureStates(validatedConfig, modules), failed: [...failedFeatures()], autonomy: autonomyState(validatedConfig, autonomy.functions) }
        },
      }))

      // OpenCode flags (host-flags.ts, docs/HOST-FLAGS.md): `/apex-flags`; with hostFlags.mode "off" nothing is read or written.
      yield* isolate("host flags", registerHostFlags(ctx, {
        mode: validatedConfig.hostFlags?.mode ?? "off",
        modules: () => hostFlagModules(validatedConfig, IDLE_COMPACT_MODULE_DEFAULT, failedFeatures()),
        memoryStore: () => readPointer()?.store ?? resolvedStore.store,
      }))

      // Registered AFTER the host flags: their module installs the bridge the machines module waits for (core/host-flag.ts).
      // On by default (2.5.1, docs/MACHINES.md): when OpenCode's `machines` flag is off, apex writes that one key itself at idle
      // (core/host-flags.ts machinesGate); the bridge tells the module when, and whether it was written (machines.ts).
      if (validatedConfig.modules?.machines ?? true) {
        yield* isolate("machines", registerMachines(ctx, {
          config: validatedConfig.machines,
          version: VERSION,
          // Names that receive secrets (cred.env.machines): the door never hands them a join string (docs/MACHINES.md).
          secretNames: Object.keys(validatedConfig.cred?.env?.machines ?? {}),
          // Variables each machine receives (machines.list `receives`): the same table the shell injection reads.
          receives: () => validatedConfig.cred?.env?.machines ?? {},
          configDir: configDirectory(),
          confirmDestroy: validatedConfig.machines.confirmDestroy,
          flag: createHostFlag(ctx, "machines"),
          flagSettled: machinesFlagSettled,
          flagInFile: () => machinesFlagBridge().inFile(),
          remember: (key) => machinesFlagBridge().remember(key),
          bundledWorker: MACHINE_WORKER,
          server: () => serverSettings(ctx.location.directory),
          ui: credUi.port,
          speak: (sessionID, body) => speaking(ctx, sessionID, body),
          redact: (text) => outboundRedact?.(text) ?? redactHandler?.({ text, mode: "strict" })?.redacted ?? "[redacted]",
        }))
      }

      // Notas silenciosas con texto invisible en las sesiones del puente acp (core/silent-sentinel.ts).
      if (validatedConfig.advisor?.silentSentinel !== false) yield* isolate("silent sentinel", registerSilentSentinel(ctx))

      // Planes del modo Plan en la carpeta del proyecto, no en HOME (core/plan-path.ts; `plan.projectDir`).
      if (validatedConfig.plan?.projectDir !== false) yield* isolate("plan path", registerPlanPath(ctx))

      if (moduleConfigs.advisor.enabled) {
        // Formularios de choque y cortacircuitos: solo con el módulo ui (ui.ts los contesta) y con ui.forms.
        const uiForms =
          (validatedConfig.modules?.ui ?? true)
            ? { clash: validatedConfig.ui.forms && validatedConfig.ui.clashForm, breaker: validatedConfig.ui.forms && validatedConfig.ui.breakerForm }
            : undefined
        yield* isolate("advisor", registerAdvisor(ctx, moduleConfigs.advisor, { grants: grantsConfig, forms: uiForms, plan: planOn }))
        // Memoria administrada por el agente (apexlearn): tools de la wiki y órdenes permanentes.
        if (moduleConfigs.advisor.learn?.enabled ?? true) {
          // memory.sources in index mode: read in place by recall, refreshed in the background (never on the turn's path).
          const memorySources = validatedConfig.memory?.sources ?? []
          const sourceIndex = memorySources.some((s) => s.mode === "index")
            ? createSourceIndex({ sources: () => memorySources, redact: (text) => outboundRedact?.(text) ?? text })
            : undefined
          if (sourceIndex) {
            const warm = setTimeout(() => void sourceIndex.refresh(), 3_000)
            ;(warm as { unref?: () => void }).unref?.()
          }
          yield* isolate("memory tools", registerMemory(ctx, {
            ...(homeStore ? { yieldToHomeMemory: true } : {}),
            wikiDir: moduleConfigs.advisor.learn?.wiki?.dir ?? defaultWikiDir(),
            ...(sourceIndex ? { extra: () => sourceIndex.snapshot() } : {}),
            // Wiki recall (core/wiki-recall-hook.ts): on by default; `advisor.learn.recall.enabled: false` turns it off.
            recall: moduleConfigs.advisor.learn?.recall ?? DEFAULT_RECALL_CONFIG,
            // Recall embeddings (WORKBENCH D9): the daemon client, read per request; nothing is sent while the switch is off.
            recallEmbeddings: {
              mode: moduleConfigs.advisor.learn?.recall?.embeddings?.mode ?? "off",
              model: moduleConfigs.advisor.learn?.recall?.embeddings?.model ?? "multilingual-e5-small",
              client: embedClient({ version: VERSION, paths: daemonPaths() }),
              enabled: () => workbench.enabled(),
              memoryDir: memoryDirectory(),
              // 2.4.16: the first use of a model asks before downloading it (size in MB); no UI = no.
              consent: { directory: memoryDirectory() },
            },
          }))
          setMemoryOrdersProvider(memoryOrdersFor)
          yield* isolate("memory import", registerMemoryImport(ctx, {
            wikiDir: moduleConfigs.advisor.learn?.wiki?.dir ?? defaultWikiDir(),
            claude: validatedConfig.memory?.import?.claude ?? { enabled: false, intervalMinutes: 60 },
            sources: validatedConfig.memory?.sources ?? [],
            ...(homeStore ? { homeStore } : {}),
            apexWikiDir: apexMemory.wikiDir,
            resolved: resolvedStore,
          }))
        }
      }

      // Túneles y webhooks verificados, vía el daemon de apex.
      if (validatedConfig.modules?.endpoints ?? true) {
        yield* isolate("endpoints", registerEndpoints(ctx, {
          version: VERSION,
          endpoint: events?.endpoint ?? null,
          // Servidor MCP `apex` (en el daemon; respaldo stdio, mcp/apex-events.ts) para triggers de automations: eventos, events.ingest y callbacks.
          automations: events !== null && (validatedConfig.modules?.automations ?? false),
          sources: validatedConfig.events?.sources,
          bridge: validatedConfig.events?.bridge,
        }))
      }

      if (moduleConfigs.browser.enabled) {
        yield* Effect.logWarning(
          "[apex.browser] deprecated: use OpenCode's browse (https://opencode.ai/product/browse) to drive your browser; keep this module only for a headless or remote Chromium over CDP",
        )
        yield* isolate("browser", registerBrowser(ctx, moduleConfigs.browser))
      }

      // --- Central RPC registration (the "apex" namespace) ---
      yield* isolate("apex RPC", registerCentralRpc(ctx, {
        version: VERSION,
        modules: moduleConfigs as unknown as Record<string, { enabled: boolean }>,
        events,
      }))

      // Filtro de mensajes solo-para-la-persona (experimental, core/hidden-messages.ts).
      // `context` strips earlier (registerHiddenCheckpoint, above redact); here dropHidden keeps its place.
      yield* isolate("hidden messages", registerHiddenMessages(ctx, { contextStrip: false }))

      // Wake notes leave the context once their turn ends (core/ephemeral-notes.ts; `notes.ephemeral`).
      // Registered after redact: this filter only removes messages.
      if (validatedConfig.notes?.ephemeral !== false) {
        yield* isolate("ephemeral notes", registerEphemeralNotes(ctx, validatedConfig.advisor?.learn?.memoryTools ?? []))
      }

      // Quiet sessions send no phone pushes: apex's helpers and notifications.quietAgents (core/quiet-sessions.ts).
      yield* isolate("quiet pushes", registerQuietPush(ctx, validatedConfig.notifications.quietAgents))

      // --- Skills que viajan con el paquete (automatizaciones, setup, config de OpenCode…); con events apagado, solo las generales ---
      yield* isolate("skills", registerSkills(ctx, { events: Boolean(events) }))

    }),
})

// Re-export types for external use
export type { ApexConfig }

/**
 * opencode-apex — Configuración central con validación Zod, resolución de variables de entorno
 * y patrón last-good para fallback seguro.
 */
import { z } from "zod"
import type { GuardConfigShape } from "./guard.js"
import { DEFAULT_BUNDLES } from "./patterns.js"
import { readFile } from "fs/promises"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser"
import { dirname, join, resolve } from "node:path"
import { createHash } from "node:crypto"
import { signatureOf } from "./loaded-config.js"
import { stateDirectory } from "./server-endpoint.js"
import { AUTONOMY_LEVELS, type AutonomyLevel } from "./autonomy-table.js"
import { ACTION_CHANGE } from "./voice/call-scopes.js"
import { APEX_LAYER_FILE, configLeaves, isProjectless, personalProjectFile, repoConfigHash } from "./project-config.js"

// ============================================================================
// Tipos de configuración
// ============================================================================

export interface RedactConfig {
  mode: "strict" | "warn"
  /** Fuentes regex propias (se suman a los bundles) */
  patterns: string[]
  /** Bundles de patrones por nombre */
  bundles: string[]
  /** Confianza mínima para activar un patrón: low | medium | high */
  minConfidence: "low" | "medium" | "high"
  /** Regex de cadenas que nunca se redactan */
  allowlist: string[]
  /** Prefijo del marcador */
  prefix: string
  /** Sufijo del marcador */
  suffix: string
  /** Material de clave: literal | env:VAR | file:/ruta | hex:... | base64:... */
  key: string
  /** Salidas que se restauran (solo la entrada de tool por ahora) */
  restore: {
    toolInput: boolean
  }
  /**
   * 2.4.14, opt-in. Clean secrets BEFORE they are stored (tool results, the person's messages), not only when the context
   * is sent (core/redact-source.ts). `incremental` (default on, only with `enabled`): a per-session watermark so the stored
   * history is not scanned again on every send (core/redact-incremental.ts).
   */
  source?: {
    enabled: boolean
    incremental: boolean
  }
}

export interface EventsConfig {
  /** El toggle del módulo vive SOLO en `modules.events`. */
  /** Dónde alcanzan los procesos externos al servidor (lo descubre solo si no se fija). */
  server: EventsServerConfig
  /** RPC `apex/tools.run`: ejecutar herramientas de OpenCode desde fuera. */
  tools: EventsToolsConfig
  /** What the automations bridge lets through: opencode, plugins (events of other plugins), external. Global config only. */
  sources: Array<"opencode" | "plugins" | "external">
  /** Internal. Where the `apex` MCP bridge runs: the daemon (one for every project) or a process per project. Global config only. */
  bridge: "daemon" | "process"
}

export interface EventsServerConfig {
  /** URL base del servidor tal como la alcanzan los scripts locales. Vacío = descubrir. */
  url?: string
  /**
   * URL pública por DEFECTO (túnel o proxy inverso hacia el servidor) para emisores
   * de otras máquinas. El agente puede fijarla en runtime con `apex_set_callback_url`
   * (precedencia: runtime > esta config > acceso remoto del servicio, que se descubre solo).
   */
  publicUrl?: string
}

export interface EventsToolsConfig {
  enabled: boolean
  /** Globs de herramientas ejecutables por RPC. */
  allow: string[]
  /** Globs denegados aunque casen con `allow` (gana deny). */
  deny: string[]
  /** Agente cuyos permisos se aplican por defecto. */
  agent: string
  timeoutMs: number
}

export interface CredKdbxConfig {
  /** apex guarda y redacta los secretos de este .kdbx (interoperable con KeePassXC). */
  enabled: boolean
  /** Ruta al .kdbx. Soporta ~. */
  path: string
  /** Contraseña del .kdbx: literal | env:VAR | file:/ruta. */
  password: string
  /** Fichero de clave opcional. */
  keyFile: string
  /** Crear el .kdbx en la primera alta (nunca la migración desde credential-use). */
  createIfMissing: boolean
  /** Avisar de los cambios hechos fuera (KeePassXC, otro proceso). */
  watch: boolean
}

export interface CredApprovalConfig {
  /** Minutos de una aprobación de proxy por tiempo (reveal y show siempre son de una vez). */
  minutes: number
  /** Peticiones de una aprobación por número (0: sin límite de peticiones). */
  uses: number
}

export interface CredMobileConfig {
  /** Formularios nativos y páginas de un solo uso para la app de OpenCode en el móvil. Off: sin formularios de credenciales. */
  enabled: boolean
  /** fallback: el móvil responde si ninguna UI reclama en 3 s. always: se abre ya, junto a la UI (gana la primera respuesta). */
  mode: "fallback" | "always"
  /** Segundos que la página móvil muestra los valores de un show. */
  showSeconds: number
}

export interface CredConfig {
  /** Secretos más cortos no se redactan del fichero (ver core/cred.ts). */
  minLength: number
  /** Grupo KDBX donde apex guarda las entradas nuevas (formato de credential-use). */
  group: string
  approval: CredApprovalConfig
  kdbx: CredKdbxConfig
  mobile: CredMobileConfig
  /**
   * 2.4.14, both opt-in. `inject`: entries with an `apex:env` field go into the agent's shell commands (core/env-inject.ts).
   * `mirror`: retired in 2.5 (OpenCode 2.7.0 removed its env_secret table). Accepted, read by nothing (legacyWarnings).
   */
  env?: {
    inject: boolean
    mirror: boolean
    /** 2.4.43: machine name -> the variables it may receive ("*": all). Global config only (the whole `cred` block is sensitive). */
    machines: Readonly<Record<string, "*" | readonly string[]>>
  }
}

/** Servidores MCP que apex inyecta en la config de OpenCode (módulo `extras`, ver extras.ts). */
export type ExtrasConfig = z.infer<typeof extrasConfigSchema>

/** Permisos dinámicos (core/grants.ts): lo concedido una vez y lo que permite el advisor. */
export type GrantsConfig = z.infer<typeof grantsConfigSchema>

export interface AdvisorConfig {
  model?: string | string[]
  silentSentinel?: boolean
  failover?: { breakerAfterFailures: number; breakerMinutes: number }
  feed?: { maxPermissionChars: number; maxChars: number; maxActivityChars?: number }
  related?: {
    enabled: boolean
    content?: boolean
    conflictWindowMinutes: number
    activeWindowMinutes: number
    similarity: number
    maxResults: number
    groups: string[][]
    extractors: { tool: string; keys?: string[]; mutates?: string[] }[]
  }
  hints?: { enabled: boolean; minIntervalMinutes: number; maxPerSession: number; manyCallsThreshold: number }
  ask?: { timeoutMs: number; maxPerSession: number }
  learn?: {
    enabled: boolean
    afterIdleMinutes: number
    minUserTurns: number
    minToolCalls: number
    memoryTools?: string[]
    nudge?: { enabled: boolean; maxTurns: number; maxToolCalls: number; cooldownMinutes: number; hidden: boolean }
    wiki?: { dir?: string; apply: boolean }
    autoApply?: AutoApplyLevel
    recall?: RecallConfig
    memoryPaths?: string[]
    daily?: { enabled: boolean; hour: number; maxSessions: number; maxChars: number }
    beforeCompact?: { enabled: boolean; timeoutMinutes: number }
    afterCompact?: { enabled: boolean }
    consolidate?: { enabled: boolean; everyHours: number; maxLinesPerPage: number }
    promote?: { dir?: string }
    deliver?: "session" | "fork"
  }
  librarian?: { model: string | string[]; location?: string; rotateAfterPasses: number; nightly?: string }
  actions: string[]
  decisive: boolean
}

export interface ApexConfig {
  /** The language of apex's texts for the person. Unset: the language of the OpenCode window or terminal (core/language.ts). */
  language?: "en" | "es"
  /** How much apex does on its own, for every function whose own key is not written (core/autonomy.ts). Unset: each function's own default. */
  autonomy?: AutonomyLevel
  redact: RedactConfig
  cred: CredConfig
  extras: ExtrasConfig
  events: EventsConfig
  advisor: AdvisorConfig
  guard: GuardConfigShape
  grants: GrantsConfig
  browser: z.infer<typeof browserConfigSchema>
  swarm: z.infer<typeof swarmConfigSchema>
  idleCompact: z.infer<typeof idleCompactConfigSchema>
  shell: z.infer<typeof shellConfigSchema>
  memorySync: z.infer<typeof memorySyncConfigSchema>
  /** Retired (2.4.42): accepted, never read. */
  hexTuning?: Record<string, unknown>
  hostFlags: z.infer<typeof hostFlagsConfigSchema>
  memory: z.infer<typeof memoryConfigSchema>
  notes?: z.infer<typeof notesConfigSchema>
  plan: z.infer<typeof planConfigSchema>
  tour: z.infer<typeof tourConfigSchema>
  ui: z.infer<typeof uiConfigSchema>
  workbench: z.infer<typeof workbenchConfigSchema>
  usage: z.infer<typeof usageConfigSchema>
  maintenance: z.infer<typeof maintenanceConfigSchema>
  notifications: z.infer<typeof notificationsConfigSchema>
  voice: z.infer<typeof voiceConfigSchema>
  machines: z.infer<typeof machinesConfigSchema>
  /** Texto de cola por agente de apex (`agents.<id>.promptAppend`); el reemplazo es el `system` nativo. */
  agents: Record<string, AgentPromptConfig>
  projectConfig: z.infer<typeof projectConfigSchema>
  modules: Record<string, boolean>
}

/** `agents.<id>` de la config de apex: texto que se añade al final del prompt (core/agent-append.ts). */
/** `advisor.learn.autoApply`: what the learning pass writes without approval (core/learn-proposals.ts has the gates). */
export type AutoApplyLevel = "off" | "quoted" | "wiki"

/** `advisor.learn.recall`: wiki entries delivered to the agent as one synthetic message per turn (core/wiki-recall-hook.ts). */
export interface RecallConfig {
  enabled: boolean
  /** Items per turn (entries and hints together). */
  maxItems: number
  /** Rendered characters per turn. */
  maxChars: number
  /** Rendered characters per root session until the next compaction. */
  maxSessionChars: number
  /** `root`: only root sessions; `all`: subagent sessions too. */
  sessions: "root" | "all"
  /** Share of roots held out of recall (0–100), by hash of the root ID. The holdout arm is logged, not delivered. */
  holdoutPct?: number
  /** Embeddings for recall (WORKBENCH D9). Mode off by default. */
  embeddings?: { mode: "off" | "shadow" | "hybrid"; model: string; dim: number }
}

export type AgentPromptConfig = { promptAppend?: string }

// ============================================================================
// Esquema Zod (Standard Schema compatible)
// ============================================================================

const redactConfigSchema = z.object({
  mode: z.enum(["strict", "warn"]).default("strict"),
  patterns: z.array(z.string()).default(() => []),
  bundles: z.array(z.string()).default(() => [...DEFAULT_BUNDLES]),
  minConfidence: z.enum(["low", "medium", "high"]).default("medium"),
  allowlist: z.array(z.string()).default(() => []),
  prefix: z.string().default("[SECRET:"),
  suffix: z.string().default("]"),
  key: z.string().default(""),
  restore: z
    .object({
      toolInput: z.boolean().default(true),
    })
    .default(() => ({ toolInput: true })),
  // 2.4.14. Redact tool results and the person's messages before they are stored; on by default since 2.5.0-beta.1. Global
  // config only (the whole `redact` block is in SENSITIVE_CONFIG_PATHS).
  source: z
    .object({
      enabled: z.boolean().default(true),
      // Only with `enabled`: a per-session watermark in plugin storage instead of a scan of the whole history on each send.
      incremental: z.boolean().default(true),
    })
    .default(() => ({ enabled: true, incremental: true })),
})

const DEFAULT_CRED_KDBX = {
  enabled: false,
  path: "~/.config/opencode/apex-creds.kdbx",
  password: "env:APEX_CRED_KDBX_PASSWORD",
  keyFile: "",
  createIfMissing: true,
  watch: true,
}

const credKdbxConfigSchema = z.object({
  enabled: z.boolean().default(DEFAULT_CRED_KDBX.enabled),
  path: z.string().default(DEFAULT_CRED_KDBX.path),
  password: z.string().default(DEFAULT_CRED_KDBX.password),
  keyFile: z.string().default(DEFAULT_CRED_KDBX.keyFile),
  createIfMissing: z.boolean().default(DEFAULT_CRED_KDBX.createIfMissing),
  watch: z.boolean().default(DEFAULT_CRED_KDBX.watch),
})

const credConfigSchema = z.object({
  minLength: z.number().int().positive().default(6),
  group: z.string().min(1).default("credential-use"),
  approval: z
    .object({
      minutes: z.number().int().positive().default(15),
      uses: z.number().int().nonnegative().default(0),
    })
    .default(() => ({ minutes: 15, uses: 0 })),
  kdbx: credKdbxConfigSchema.default(() => ({ ...DEFAULT_CRED_KDBX })),
  mobile: z
    .object({
      enabled: z.boolean().default(true),
      mode: z.enum(["fallback", "always"]).default("fallback"),
      showSeconds: z.number().int().min(5).max(600).default(60),
      // 2.4: retired. Accepted so old configs still validate; ignored (one warning, legacyWarnings).
      allowTyped: z.boolean().optional(),
    })
    .default(() => ({ enabled: true, mode: "fallback" as const, showSeconds: 60 })),
  // 2.4.14, both need `kdbx.enabled`. An entry names a variable with its custom field `apex:env`. `inject` is on by default
  // since 2.5.0-beta.1 (inert without a .kdbx); `mirror` stays off: it writes secrets in plain text.
  env: z
    .object({
      // Put those entries into the environment of the agent's shell commands (names in the prompt, values hidden).
      inject: z.boolean().default(true),
      // 2.5: retired. OpenCode 2.7.0 removed its env_secret table, so nothing reads this; accepted so old configs load.
      mirror: z.boolean().default(false),
      // 2.4.43: commands on another machine get nothing unless the machine is listed here ("*" for all its variables).
      machines: z.record(z.string(), z.union([z.literal("*"), z.array(z.string())])).default(() => ({})),
    })
    .default(() => ({ inject: true, mirror: false, machines: {} })),
})

const envRecordSchema = z.record(z.string(), z.string())

const extrasConfigSchema = z.object({
  // 2.1: apex absorbió credential-use-mcp (cred.*, apex_cred_*). Estas claves se aceptan para no romper
  // configs antiguas, pero ya no inyectan nada: extras.ts avisa y migra la ruta y la contraseña (core/cred-migrate.ts).
  credentialUse: z
    .object({
      enabled: z.union([z.boolean(), z.literal("auto")]).default("auto"),
      package: z.string().min(1).default("credential-use-mcp@0"),
      secretInput: z.enum(["form", "url"]).default("form"),
      urlAccess: z.enum(["loopback", "opentunnel", "both"]).default("loopback"),
      approvalMinutes: z.number().int().positive().default(15),
      approvalUses: z.number().int().nonnegative().default(0),
      environment: envRecordSchema.default(() => ({})),
    })
    .default(() => ({
      enabled: "auto" as const,
      package: "credential-use-mcp@0",
      secretInput: "form" as const,
      urlAccess: "loopback" as const,
      approvalMinutes: 15,
      approvalUses: 0,
      environment: {},
    })),
  // ast-grep-edit-mcp: búsqueda y reescritura estructural (requiere el binario ast-grep).
  astGrep: z
    .object({
      enabled: z.boolean().default(false),
      package: z.string().min(1).default("ast-grep-edit-mcp@0"),
      root: z.string().default(""),
      environment: envRecordSchema.default(() => ({})),
    })
    .default(() => ({ enabled: false, package: "ast-grep-edit-mcp@0", root: "", environment: {} })),
  // Cualquier otro servidor, con la forma de una entrada de `mcp.servers` de opencode.json.
  mcp: z.record(z.string(), z.object({ type: z.enum(["local", "remote"]) }).passthrough()).default(() => ({})),
})

const eventsServerSchema = z.object({
  url: z.string().optional(),
  publicUrl: z.string().optional(),
})

const DEFAULT_EVENTS_TOOLS = {
  enabled: true,
  allow: ["*"],
  // Sin nadie delante: `question` esperaría para siempre; `subagent`/`execute`
  // lanzarían un modelo; las de apex no tienen sentido desde fuera.
  deny: ["question", "subagent", "execute", "apex_*"],
  agent: "build",
  timeoutMs: 120000,
}

const eventsToolsSchema = z.object({
  enabled: z.boolean().default(DEFAULT_EVENTS_TOOLS.enabled),
  allow: z.array(z.string()).default(() => [...DEFAULT_EVENTS_TOOLS.allow]),
  deny: z.array(z.string()).default(() => [...DEFAULT_EVENTS_TOOLS.deny]),
  agent: z.string().default(DEFAULT_EVENTS_TOOLS.agent),
  timeoutMs: z.number().int().positive().default(DEFAULT_EVENTS_TOOLS.timeoutMs),
})

const defaultEventsTools = () => ({
  ...DEFAULT_EVENTS_TOOLS,
  allow: [...DEFAULT_EVENTS_TOOLS.allow],
  deny: [...DEFAULT_EVENTS_TOOLS.deny],
})

const DEFAULT_EVENTS_SOURCES = ["opencode", "external"] as Array<"opencode" | "plugins" | "external">

const eventsConfigSchema = z.object({
  // El toggle del módulo vive SOLO en `modules.events` (evita duplicidad).
  server: eventsServerSchema.default(() => ({})),
  tools: eventsToolsSchema.default(defaultEventsTools),
  // 2.4.42: which events the `apex` bridge passes to automations. Events of other plugins (rpc.<plugin>.*) are blocked unless "plugins" is listed.
  sources: z.array(z.enum(["opencode", "plugins", "external"])).default(() => [...DEFAULT_EVENTS_SOURCES]),
  // 2.4.42, internal: "process" forces the old stdio process per project instead of the daemon bridge.
  bridge: z.enum(["daemon", "process"]).default("daemon"),
})

// Embeddings for wiki recall (WORKBENCH D9): lazy, in the daemon, opt-in. Used only when recall.embeddings.mode is not off.
// Defined before advisorConfigSchema, which uses it.
const recallEmbeddingsSchema = z.object({
  // off: no index. shadow: ranked in the recall ledger only. hybrid: merged with lexical once the eval gate passes.
  mode: z.enum(["off", "shadow", "hybrid"]).default("off"),
  // Local model only (daemon/model-runtime.ts: hs-embed-1 since 2.5.0-beta.6, multilingual-e5-small for 2.4 configs; embeddinggemma fails on transformers 3.8.1). Remote embeddings are not offered.
  model: z.string().default("hs-embed-1"),
  dim: z.number().int().positive().default(384),
})

const advisorConfigSchema = z.object({
  // Un modelo "proveedor/modelo", un nivel "tier:fast" o una lista de candidatos en orden (LEARN fase 1).
  model: z.union([z.string(), z.array(z.string())]).optional(),
  // Notas silenciosas en las sesiones del puente acp: pedir como única salida U+200B (core/silent-sentinel.ts)
  // para que Claude Code no pida una respuesta visible. false: notas como siempre.
  silentSentinel: z.boolean().default(true),
  // Cortacircuitos: tras N fallos seguidos, el advisor se salta M minutos (core/advisor-failover.ts).
  failover: z
    .object({
      breakerAfterFailures: z.number().int().positive().default(3),
      breakerMinutes: z.number().positive().default(10),
    })
    .default(() => ({ breakerAfterFailures: 3, breakerMinutes: 10 })),
  // Tope de la actividad del árbol adjunta a cada permiso; lo que no cabe queda para la siguiente vez.
  feed: z
    .object({
      maxPermissionChars: z.number().int().positive().default(1500),
      // Tope de la actividad de las revisiones de fondo (pistas, consultas).
      maxChars: z.number().int().positive().default(12000),
      // Tope duro de la actividad NUEVA que sale en cada petición al advisor: se queda lo más
      // reciente, con «… +N earlier». Si un tope anterior es menor, manda ese.
      maxActivityChars: z.number().int().positive().default(4000),
    })
    .default(() => ({ maxPermissionChars: 1500, maxChars: 12000, maxActivityChars: 4000 })),
  // Sesiones relacionadas, choques en paralelo y fichas (LEARN.md, «Sesiones relacionadas»).
  related: z
    .object({
      enabled: z.boolean().default(true),
      // 2.4.16: with OpenCode's `sqlite_fts` on, also find antecedents by content through its session search (falls back to titles).
      content: z.boolean().default(true),
      // Ventana de un choque: otro árbol modificó el mismo recurso hace menos de esto.
      conflictWindowMinutes: z.number().positive().default(30),
      // Una sesión sin actividad en esta ventana cuenta como antecedente, no como activa.
      activeWindowMinutes: z.number().positive().default(60),
      // Jaccard mínimo de palabras del título para relacionar dos sesiones sin recursos comunes.
      similarity: z.number().min(0).max(1).default(0.5),
      maxResults: z.number().int().positive().default(3),
      // Proyectos que comparten recursos y resúmenes entre sí; fuera del grupo, solo título y fecha.
      groups: z.array(z.array(z.string())).default(() => []),
      // Qué argumentos de cada herramienta forman su recurso, y cuáles modifican.
      extractors: z
        .array(
          z.object({
            tool: z.string(),
            keys: z.array(z.string()).optional(),
            mutates: z.array(z.string()).optional(),
          }),
        )
        .default(() => []),
    })
    .default(() => ({
      enabled: true,
      content: true,
      conflictWindowMinutes: 30,
      activeWindowMinutes: 60,
      similarity: 0.5,
      maxResults: 3,
      groups: [],
      extractors: [],
    })),
  // Pistas: revisión de fondo al cerrar un turno con señales (LEARN.md, «Pistas»).
  hints: z
    .object({
      enabled: z.boolean().default(true),
      minIntervalMinutes: z.number().positive().default(15),
      maxPerSession: z.number().int().positive().default(5),
      // Deprecated (2.2): accepted and ignored; the review fires on clashes and plan slips only. Removed in 3.0.
      manyCallsThreshold: z.number().int().positive().default(12),
    })
    .default(() => ({ enabled: true, minIntervalMinutes: 15, maxPerSession: 5, manyCallsThreshold: 12 })),
  // Aprendizaje por inactividad (LEARN.md, fase 3): cuándo revisa el advisor un árbol ocioso.
  learn: z
    .object({
      enabled: z.boolean().default(true),
      afterIdleMinutes: z.number().positive().default(10),
      minUserTurns: z.number().int().positive().default(6),
      minToolCalls: z.number().int().positive().default(12),
      // Herramientas que cuentan como memoria (globs, como guard): leer o escribir en ella.
      memoryTools: z.array(z.string()).default(() => ["hindsight_*", "*memory*", "*ingest*", "*notes*", "*wiki*"]),
      // Codazo de memoria (core/memory-track.ts): tras N turnos o M llamadas sin escribir en memoria.
      nudge: z
        .object({
          enabled: z.boolean().default(true),
          maxTurns: z.number().int().positive().default(60),
          maxToolCalls: z.number().int().positive().default(400),
          cooldownMinutes: z.number().positive().default(240),
          // false: el codazo va como prompt (lo ven persona y modelo); true: solo al modelo.
          hidden: z.boolean().default(false),
        })
        .default(() => ({ enabled: true, maxTurns: 60, maxToolCalls: 400, cooldownMinutes: 240, hidden: false })),
      // Wiki de apex (core/wiki.ts): dir por defecto el de core/learn-librarian.ts; apply: lo aprobado
      // (lección, preferencia, corrección) lo escribe apex en la wiki; false: se entrega a la sesión de origen.
      wiki: z.object({ dir: z.string().optional(), apply: z.boolean().default(true) }).default(() => ({ apply: true })),
      // Learning pass, what is written to the wiki without approval (docs/ADVISOR.md, «Auto-written»):
      //   off: nothing, all to /learn-pending; quoted: lessons/corrections without an entity whose evidence
      //   quotes the person (today's gate); wiki: to the log only, also his preferences, every write with the judge's yes;
      //   what only an agent vouches for and sensitive topics always wait. Old booleans: true = quoted, false = off.
      autoApply: z
        .preprocess((v) => (v === true ? "quoted" : v === false ? "off" : v), z.enum(["off", "quoted", "wiki"]))
        .default("quoted"),
      // Wiki recall (core/wiki-recall.ts): relevant entries arrive as one synthetic message per turn, no model.
      // Costs a few tokens per turn (maxChars) and at most maxSessionChars per root until compaction.
      recall: z
        .object({
          enabled: z.boolean().default(true),
          maxItems: z.number().int().min(0).max(10).default(3),
          maxChars: z.number().int().min(200).max(4000).default(1200),
          maxSessionChars: z.number().int().min(200).default(8000),
          sessions: z.enum(["root", "all"]).default("root"),
          // Share of roots held out of recall (0–100), by hash of the root ID: the holdout arm is logged, never delivered (WORKBENCH D8).
          holdoutPct: z.number().min(0).max(100).default(0),
          embeddings: recallEmbeddingsSchema.default(() => recallEmbeddingsSchema.parse({})),
        })
        .default(() => ({ enabled: true, maxItems: 3, maxChars: 1200, maxSessionChars: 8000, sessions: "root" as const })),
      // Ficheros cuya escritura con las herramientas de ficheros cuenta como escribir en memoria (globs).
      memoryPaths: z.array(z.string()).default(() => ["**/MEMORY.md"]),
      // Antes de que idle-compact compacte: turno forzado para volcar a memoria (espera hasta timeoutMinutes).
      beforeCompact: z
        .object({ enabled: z.boolean().default(true), timeoutMinutes: z.number().positive().default(3) })
        .default(() => ({ enabled: true, timeoutMinutes: 3 })),
      // Daily pass (2.4.16): once a day the librarian reviews sessions it has not processed (restarts, sessions that never went
      // idle), across projects. Bounded, one run at a time across OpenCode processes, skipped when OpenCode's home_memory is on.
      daily: z
        .object({
          enabled: z.boolean().default(true),
          // Local hour (0-23) from which the day's run may start; a machine that was off catches up once.
          hour: z.number().int().min(0).max(23).default(3),
          maxSessions: z.number().int().min(1).max(50).default(8),
          // Characters of transcript sent in one run, over all sessions (about a quarter of this in tokens).
          maxChars: z.number().int().min(2000).max(400000).default(60000),
        })
        .default(() => ({ enabled: true, hour: 3, maxSessions: 8, maxChars: 60000 })),
      // Compactación nativa o manual: el resumen guarda «Pending memory» y luego se fuerza el volcado.
      afterCompact: z.object({ enabled: z.boolean().default(true) }).default(() => ({ enabled: true })),
      // Pase de consolidación del bibliotecario sobre la wiki (duplicados, tope de líneas, perfil).
      consolidate: z
        .object({
          enabled: z.boolean().default(true),
          everyHours: z.number().positive().default(24),
          maxLinesPerPage: z.number().int().positive().default(25),
        })
        .default(() => ({ enabled: true, everyHours: 24, maxLinesPerPage: 25 })),
      // `/learn-promote <id>`: directorio donde se copia una skill aprendida (por defecto <configDir>/skills).
      promote: z.object({ dir: z.string().optional() }).default(() => ({})),
      // Where memory notes go: "session" wakes the root; "fork" sends them to a
      // throwaway copy of the root, deleted when done (core/memory-fork.ts; acp bridge only, else session).
      deliver: z.enum(["session", "fork"]).default("session"),
    })
    .default(() => ({
      enabled: true,
      afterIdleMinutes: 10,
      minUserTurns: 6,
      minToolCalls: 12,
      memoryTools: ["hindsight_*", "*memory*", "*ingest*", "*notes*", "*wiki*"],
      nudge: { enabled: true, maxTurns: 60, maxToolCalls: 400, cooldownMinutes: 240, hidden: false },
      wiki: { apply: true },
      autoApply: "quoted" as const,
      recall: { enabled: true, maxItems: 3, maxChars: 1200, maxSessionChars: 8000, sessions: "root" as const },
      memoryPaths: ["**/MEMORY.md"],
      beforeCompact: { enabled: true, timeoutMinutes: 3 },
      afterCompact: { enabled: true },
      daily: { enabled: true, hour: 3, maxSessions: 8, maxChars: 60000 },
      consolidate: { enabled: true, everyHours: 24, maxLinesPerPage: 25 },
      promote: {},
      deliver: "session" as const,
    })),
  // Bibliotecario (apex-librarian): modelo; por defecto un nivel rápido.
  librarian: z
    .object({
      model: z.union([z.string(), z.array(z.string())]).default("tier:fast"),
      // Directorio de la sesión del bibliotecario; por defecto <tmpdir>/opencode/apex-<uid>/helpers (la del advisor, core/helper-dir.ts).
      location: z.string().optional(),
      // Learning passes before the librarian session is replaced by a fresh one (0: never). Context grows with each pass.
      rotateAfterPasses: z.number().int().min(0).default(20),
      // Pasada nocturna (cron de 5 campos, hora local; core/cron.ts). Sin valor: apagada (sin coste de modelo).
      nightly: z.string().optional(),
    })
    .default(() => ({ model: "tier:fast", rotateAfterPasses: 20 })),
  // Consulta de los agentes de trabajo (apex_advisor_ask): plazo y tope por sesión.
  ask: z
    .object({
      timeoutMs: z.number().int().positive().default(60000),
      maxPerSession: z.number().int().positive().default(10),
    })
    .default(() => ({ timeoutMs: 60000, maxPerSession: 10 })),
  system: z.string().optional(),
  promptTemplate: z.string().optional(),
  promptTemplateFile: z.string().optional(),
  actions: z.array(z.string()).default(() => []),
  // Por defecto true desde 1.6.0: el advisor resuelve los `ask` (LEARN.md, «Valores por defecto»).
  decisive: z.boolean().default(true),
  evaluate: z.enum(["ask-only", "all"]).default("ask-only"),
  timeoutMs: z.number().int().positive().default(10000),
  location: z.string().optional(),
  // Lee /proc antes de juzgar un kill: de quién es cada PID. Ver core/process-context.ts.
  processContext: z.boolean().default(true),
  // Últimos mensajes de USUARIO (nunca del modelo/tools) de la sesión que pide el
  // permiso, para que el advisor reconozca un permiso ya dado en chat normal —
  // igual que un agente con el contexto completo (p. ej. Claude Code en modo auto).
  conversationContext: z.boolean().default(true),
  conversationMessages: z.number().int().positive().default(4),
  // Al acabar un turno en el que decidió con su herramienta, la sesión advisor se
  // marca leída (y se re-archiva) para no salir como "no leída" en la app.
  markRead: z.boolean().default(true),
})

const guardRuleSchema = z.object({
  action: z.string(),
  resource: z.string().optional(),
  effect: z.enum(["allow", "deny", "ask"]),
  reason: z.string().optional(),
})

const guardConfigSchema = z.object({
  // Arranca en "enforce": sin reglas del usuario solo aplica lo de serie (advisor y librarian no escriben).
  mode: z.enum(["enforce", "report"]).default("enforce"),
  // "keep" = no tocar lo que decidió el host. Ver GuardFallback.
  fallback: z.enum(["allow", "deny", "ask", "keep"]).default("keep"),
  keep: z.number().int().positive().default(500),
  agents: z.record(z.string(), z.array(guardRuleSchema)).default(() => ({})),
})

const browserConfigSchema = z.object({
  // in-app: no hacemos attach, sirve la app Electron (y soltamos el que haya).
  // external y auto: engancha el Chromium externo, pero solo cuando alguien lo
  // pide (browser.target o /browser-target), nunca en cada tool call.
  mode: z.enum(["in-app", "external", "auto"]).default("auto"),
  // "auto" = deducir del DevToolsActivePort. Un path explícito lo fuerza.
  cdpUrl: z.string().default("auto"),
  profile: z.string().default(""),
  connectTimeoutMs: z.number().int().positive().default(90000),
  // Segundos entre reintentos al conectar. El modo toggle de Chrome exige
  // aprobar un popup POR CONEXIÓN, así que no conviene reintentar rápido.
  reconnectSeconds: z.number().int().nonnegative().default(15),
  // Cabeceras y CA para un wss:// remoto detrás de un proxy inverso.
  headers: z.record(z.string(), z.string()).default(() => ({})),
  caFile: z.string().default(""),
  insecureSkipVerify: z.boolean().default(false),
})

// Módulo swarm (swarm.ts): candidatos "proveedor/modelo#variante" por nivel o por agente.
const modelCandidatesSchema = z.union([z.string(), z.array(z.string())])
const swarmConfigSchema = z.object({
  tiers: z
    .object({
      orchestrator: modelCandidatesSchema.optional(),
      fast: modelCandidatesSchema.optional(),
      specialist: modelCandidatesSchema.optional(),
      deep: modelCandidatesSchema.optional(),
      vision: modelCandidatesSchema.optional(),
    })
    .default(() => ({})),
  agents: z
    .record(z.string(), z.object({ model: modelCandidatesSchema.optional(), disabled: z.boolean().optional() }))
    .default(() => ({})),
  house: z.string().optional(),
  // Días entre revisiones por modelos nuevos; la degradación se revisa siempre.
  reviewDays: z.number().positive().optional(),
  // Minutos que un proveedor sin cuota queda fuera del enjambre tras un provider.quota.
  quotaCooldownMinutes: z.number().positive().default(60),
  // Proveedores pre-aprobados para reemplazar a uno sin cuota: build no pregunta si todo sale de aquí.
  fallbackProviders: z.array(z.string()).default([]),
  // Al agotarse la cuota, reanuda sola la sesión raíz de build o plan con otro modelo.
  resumeOnQuota: z.boolean().default(true),
  // Sube de "ask" a "allow" lo inocuo de cada rol (inspección, web de researcher, edición de fixer).
  autoAllow: z.boolean().default(true),
  // Carriles estrictos: oracle sin web y la shell de git-ops solo con git, gh, consultas de paquetes e inspección.
  strictLanes: z.boolean().default(false),
  // Safe defaults (core/safe-defaults.ts): the permissions the maintainer tuned by hand, shipped with the plugin. Opt-in in
  // 2.4.8, on by default since 2.5.0-beta.1. Global config only (SENSITIVE_CONFIG_PATHS).
  safeDefaults: z.boolean().default(true),
  // The agent OpenCode calls `compaction` (it writes the summaries OpenCode itself decides on) runs on the `fast` tier unless
  // the person gave it a model. Its own key (safeDefaults is about permissions, a model change is a cost choice); on by
  // default since 2.5.0-beta.1.
  compactionAgent: z.boolean().default(true),
  // Lo que guarda el orquestador; por defecto <XDG_STATE_HOME>/opencode/apex-swarm.json.
  stateFile: z.string().optional(),
  // Low-risk exploration (METRICS §7, F4): sends a share of `low` delegations to the next candidate. Off by default.
  explore: z
    .object({ enabled: z.boolean().default(false), rate: z.number().min(0).max(1).default(0.05) })
    .default(() => ({})),
  // 2.4.13. Code Mode scripts fan work out to swarm subagents (apex_agent, apex_llm, apex_worker; core/fanout.ts); on by default
  // since 2.5.0-beta.1, except apex_llm (never seen generating live). It spends money and widens what runs, so the whole block is
  // global only (SENSITIVE_CONFIG_PATHS). Every number has a default in core/fanout-core.ts (resolveFanout), which also clamps
  // it: a value left out here stays undefined.
  fanout: z
    .object({
      enabled: z.boolean().default(true),
      // Children running at once per root session; the rest queue (overflow "queue") or fail at once (overflow "fail").
      maxConcurrent: z.number().int().min(1).max(16).default(4),
      // Children started per root session in a rolling hour.
      maxPerHour: z.number().int().min(1).max(500).default(30),
      // Minutes one child may run before it is stopped.
      deadlineMinutes: z.number().positive().max(240).default(15),
      overflow: z.enum(["queue", "fail"]).default("queue"),
      // apex_llm: one text generation, no tools. Off by default: never checked live (2.4.13 notes).
      llm: z.object({ enabled: z.boolean().default(false), maxPerHour: z.number().int().min(1).max(2000).default(60) }).default(() => ({})),
      // apex_worker: a child that keeps its context over several asks.
      workers: z.object({ enabled: z.boolean().default(true), idleMinutes: z.number().positive().max(240).default(10) }).default(() => ({})),
    })
    .default(() => ({})),
})

// Módulo idle-compact (idle-compact.ts): compacta una sesión raíz tras N minutos inactiva.
const planConfigSchema = z.object({
  // Con un plan de estos pasos o más, el prompt pide registrar la lista (no lo impone el código).
  minSteps: z.number().int().min(1).default(3),
  // Nota al quedar ociosa la raíz con pasos sin terminar.
  closeCheck: z.boolean().default(true),
  // Al delegar un paso que espera a otros sin terminar: warn avisa y delega, block no delega, off no hace nada.
  dependencies: z.enum(["warn", "block", "off"]).default("warn"),
  // Recitado: bloque del plan al final de cada petición de la raíz (always, after-compaction o off; docs/design/PLAN.md).
  recite: z.enum(["always", "after-compaction", "off"]).default("after-compaction"),
  // Modo Plan: los planes van también en <proyecto>/.opencode/plan (permiso, texto y tablero; core/plan-path.ts).
  projectDir: z.boolean().default(true),
  // Turnos de la raíz con plan abierto y sin delegar tras los que se recuerda el plan (0 = nunca).
  reminderEvery: z.number().int().min(0).default(6),
  // 2.4.12 (on by default since 2.5.0-beta.1). A step may carry `check`, a shell command apex runs at the end of the turn (no
  // model) under the permission rules of the agent that wrote it. Global config only (SENSITIVE_CONFIG_PATHS): it runs commands.
  checks: z.boolean().default(true),
  // Seconds a check may run before it is stopped (a hung check is killed with its children).
  checkTimeoutSec: z.number().int().min(5).max(600).default(120),
  // 2.4.12 (all four on by default since 2.5.0-beta.1). Edits on a step's `files` move it to in progress, without the model.
  progress: z.boolean().default(true),
  // Registers a `todowrite` tool over the plan (core/plan-todo.ts); not when OpenCode's own is on.
  todoAlias: z.boolean().default(true),
  // apex's own Plan bar beside the conversation (TUI sidebar). Invisible while the session has no plan.
  bar: z.boolean().default(true),
})

// Apex notes (core/notes.ts, core/ephemeral-notes.ts): a wake note's turn leaves the model context once done.
const notesConfigSchema = z.object({
  // true: the note and its turn are out of the context after they end (memory is already saved). false: 1.6.0 behaviour.
  ephemeral: z.boolean().default(true),
})

/** The module is off unless `modules.idleCompact` says otherwise (one place for index.ts and the advisor warning). */
export const IDLE_COMPACT_MODULE_DEFAULT = true
/** Default `idleCompact.afterMinutes`. */
export const IDLE_COMPACT_AFTER_MINUTES_DEFAULT = 50

const idleCompactConfigSchema = z.object({
  // Acepta fracciones (0.5 = 30 s). Con la caché de prompt de 1 h, 50 deja margen.
  afterMinutes: z.number().positive().default(IDLE_COMPACT_AFTER_MINUTES_DEFAULT),
  // Tamaño del contexto del último mensaje completado (entrada + caché + salida); sin recuento, compacta igual.
  minContextTokens: z.number().int().nonnegative().optional(),
  // "hold" (default since 2.5.0-beta.1): prepares the summary in a copy of the session shortly before the prompt cache
  // expires, holds it, and applies it only if the person comes back with a cold cache (core/hold-compactor.ts). "eager" (the
  // 2.4.8 behaviour): compacts after `afterMinutes` idle, always. `afterMinutes` and `minContextTokens` belong to "eager" only.
  mode: z.enum(["eager", "hold"]).default("hold"),
  // Only for "hold": nothing is prepared for a context smaller than this (tokens of the last completed response).
  minTokens: z.number().int().positive().default(100_000),
  // Only for "hold": how long the provider keeps the prompt cache, in minutes. Unset: the model's own `cache.ttl`, else 60.
  cacheMinutes: z.number().positive().optional(),
  // Only for "hold": "resume" applies the held summary when the person comes back with a cold cache (before their message is
  // processed); "expiry" is the fallback: apply it when the cache expires, whether or not the person is back.
  applyOn: z.enum(["resume", "expiry"]).default("resume"),
  // Only for "hold": summaries prepared per UTC day and process (each costs a model call over the whole context).
  maxSummariesPerDay: z.number().int().min(0).default(6),
})

// Shell commands (2.4.11): live output view and early output. Neither key weakens anything, so a project file may set them.
const shellConfigSchema = z.object({
  // Adds harmless variables to the environment of every shell command so programs that buffer when stdout is not a
  // terminal show their output sooner (PYTHONUNBUFFERED, GIT_FLUSH; core/shell-env.ts). A variable already set is never
  // changed. On by default since 2.5.0-beta.1.
  unbuffer: z.boolean().default(true),
  liveOutput: z
    .object({
      // The Desktop window and the TUI bring up the Live output view when a command of the session you are looking at starts.
      // On by default since 2.5.0-beta.1. It never covers another panel.
      autoOpen: z.boolean().default(true),
      // On by default. While the panel is on screen, a command that starts becomes the one it shows; off: the picked one stays.
      follow: z.boolean().default(true),
    })
    .default(() => ({ autoOpen: true, follow: true })),
})

// Memory sync (memory-sync.ts, docs/MEMORY-SYNC.md): keeps the wiki in a git repo the person chooses.
// Only regex checks here (the settings page reads the zod shape); credentials in a URL never pass.
const SYNC_HOST = "[A-Za-z0-9][A-Za-z0-9.-]*|\\[[0-9A-Fa-f:.]+\\]"
const SYNC_REPO_PATTERNS: readonly RegExp[] = [
  // https://host[:port]/path, no user, no token
  new RegExp(`^https://(?:${SYNC_HOST})(?::\\d+)?/\\S+$`),
  // ssh://[user@]host[:port]/path (a user is fine, a password is not)
  new RegExp(`^ssh://(?:[A-Za-z0-9._-]+@)?(?:${SYNC_HOST})(?::\\d+)?/\\S+$`),
  // file:///path (tests, local mirrors)
  /^file:\/\/[^\s@]*\/\S+$/,
  // scp style: git@host:owner/repo.git
  new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]*@(?:${SYNC_HOST}):\\S+$`),
]

/** Why a `memorySync.repo` value is refused, or undefined when it is allowed. */
export function memorySyncRepoError(repo: string): string | undefined {
  if (/[\s\u0000-\u001f]/.test(repo)) return "must not contain spaces or control characters"
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*:[^/@]*@/i.test(repo) || /^https:\/\/[^/]*@/i.test(repo)) return "must not carry credentials (user:password or token in the URL): use the machine's own git credentials"
  return SYNC_REPO_PATTERNS.some((pattern) => pattern.test(repo)) ? undefined : "must be git@host:path, ssh://…, https://… (no credentials) or file://…"
}

const memorySyncConfigSchema = z.object({
  // Required when modules.memorySync is on (checked when the module loads).
  repo: z
    .string()
    .refine((value) => memorySyncRepoError(value) === undefined, { message: "memorySync.repo: git@host:path, ssh://…, https://… without credentials, or file://…" })
    .optional(),
  branch: z.string().regex(/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]*$/, "branch name").default("main"),
  // Subdirectory of the repo that holds the wiki: relative, no `..`.
  dir: z.string().regex(/^(?![A-Za-z]:)(?!\/)(?!(?:.*\/)?\.\.(?:\/|$))[^\\\s]+$/, "relative path without ..").default("wiki"),
  intervalMinutes: z.number().min(5).default(15),
  // Name of this machine in commits (`apex-sync <apex@machine>`); default os.hostname().
  machine: z.string().min(1).max(64).optional(),
})

// Host flags (2.4.42, docs/HOST-FLAGS.md): apex proposes or writes OpenCode's `experimental.*` flags in the person's global opencode.json.
// Global config only (it writes a file outside apex's own). off: nothing is read or written. suggest: shows the differences, writes on
// /apex-flags apply. manage: applies by itself when no session works, never over a flag the person wrote.
const hostFlagsConfigSchema = z.object({
  mode: z.enum(["off", "suggest", "manage"]).default("off"),
})

// Memory sources and stores (2.4.16). The whole block is sensitive: it makes apex read paths and choose where memory lives.
const memoryConfigSchema = z.object({
  // Where apex keeps its memory. apex (default): <state>/apex/wiki. opencode: the layout of OpenCode's home_memory
  // (<data>/opencode/files/memory, docs/, scripts/; learned skills in <config>/skills). `/apex-memory-store move|back` moves it both
  // ways (copy, check, then switch; the old folder stays as a backup). After a move, where the memory is wins over this value.
  // The value of a new install with nothing written is decided in core/memory-home.ts (resolveMemoryStore).
  store: z.enum(["apex", "opencode"]).default("apex"),
  // Import from other memory systems. One direction: apex reads, never writes into them.
  import: z
    .object({
      claude: z
        .object({
          // Incremental import of Claude Code's `~/.claude/projects/<slug>/memory/*.md` (by mtime + hash, in the background).
          // `/apex-memory-import claude` works without it. Off by default since 2.5.0-beta.6 (on in beta.1 to beta.5); a value you wrote stays.
          enabled: z.boolean().default(false),
          intervalMinutes: z.number().min(5).default(60),
        })
        .default(() => ({ enabled: false, intervalMinutes: 60 })),
    })
    .default(() => ({ claude: { enabled: false, intervalMinutes: 60 } })),
  // Notes you already have, used as memory. index (default): recall reads the files in place, nothing is copied.
  // ingest: the librarian processes new or changed files into the wiki through the normal proposal path.
  sources: z
    .array(
      z.object({
        path: z.string().min(1),
        glob: z.string().optional(),
        project: z.string().optional(),
        mode: z.enum(["index", "ingest"]).default("index"),
        watch: z.boolean().optional(),
      }),
    )
    .default(() => []),
})

// Permisos dinámicos (core/grants.ts). ttlDays 0 = sin caducidad; la caducidad es deslizante.
const grantsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  // Lo que la persona concede con «una vez» crea grants.
  fromUser: z.boolean().default(true),
  // Lo que el advisor permite crea grants (source advisor).
  fromAdvisor: z.boolean().default(true),
  ttlDays: z.number().nonnegative().default(14),
  maxPerProject: z.number().int().positive().default(200),
  // Perfil seguro de serie: lectura de shell (y git de lectura) con rutas dentro del proyecto, y la lista `allow`. `off` lo apaga.
  profile: z.enum(["safe", "off"]).default("safe"),
  // Opt-in: el perfil aprueba también los tests del proyecto (formas exactas), sin seguimiento de ediciones.
  profileTests: z.boolean().default(false),
  // Reglas extra del perfil. Se validan como los grants: nada destructivo, sensible ni con `*` suelto.
  // Read from the global config only (see loadApexConfig): not from the project file or the inline options.
  allow: z.array(z.object({ action: z.string().min(1), pattern: z.string().min(1) })).default([]),
})

export function defaultGrantsConfig(): GrantsConfig {
  return grantsConfigSchema.parse({})
}

// Tour de bienvenida (tour.ts, docs/design/TOUR.md). El tour corre en la sesión actual:
// no hay opción de sesión nueva (decisión 2026-12-08), así que `model` es inerte.
const tourConfigSchema = z.object({
  // Aviso tras instalar o actualizar, una vez por máquina y versión.
  notice: z.boolean().default(true),
  // Inerte: sin sesión nueva no hay modelo propio para el tour; usa el de la sesión.
  model: z.string().default("tier:fast"),
  demos: z
    .object({
      // Activo: `apex_tour_webhook` envía la petición firmada. `off` la bloquea.
      webhook: z.enum(["ask", "off"]).default("ask"),
      // Inerte: la demo de credenciales solo se explica (core/tour-script.ts), no hay herramienta.
      cred: z.enum(["ask", "off"]).default("ask"),
    })
    .default(() => ({ webhook: "ask" as const, cred: "ask" as const })),
})

// Enlace al panel del plan que añaden /apex-plan y /apex-plan-approve (plan.ts).
// daemon = interactivo: URL firmada del daemon de apex (botones, RPC); necesita los módulos
//          events y endpoints, si no, no hay enlace.
// artifact = solo lectura: un artefacto HTML vía /api/experimental/artifacts. Requiere
//          experimental.artifacts en OpenCode y no tiene botones (CSP sandbox → CORS). Para cuando su API madure.
// off = sin enlace.
export type PanelBackend = "daemon" | "artifact" | "off"

const panelConfigSchema = z.object({
  backend: z.enum(["daemon", "artifact", "off"]).default("daemon"),
})

// Interfaz (ui.ts, docs/design/UI.md): formularios de decisión. El módulo `modules.ui` está activado por defecto desde 2.5.0-beta.1.
const uiConfigSchema = z.object({
  // Formularios de OpenCode para aprobar los pasos del plan. Con false, el comando responde en texto.
  forms: z.boolean().default(true),
  // Formulario al detectar un choque en paralelo (advisor.ts, offerClash). Con false, solo el aviso en texto.
  clashForm: z.boolean().default(true),
  // Formulario cuando el cortacircuitos del advisor se abre (advisor.ts, offerBreaker). Con false, solo texto.
  breakerForm: z.boolean().default(true),
  panel: panelConfigSchema.default(() => panelConfigSchema.parse({})),
})

// 2.4.15: how a repository's apex settings are admitted. Global or personal config only (the whole block is in
// SENSITIVE_CONFIG_PATHS). `trust: "ask"` (default since 2.5.0-beta.1): the repository's settings count only after the person
// accepts them (a form, once per content), see core/project-trust.ts. `"always"` is the behaviour of 2.4.14: they count.
// `accepted` / `rejected` hold the hash of the repository config the person decided on; apex writes them into the personal file.
const projectConfigSchema = z.object({
  trust: z.enum(["ask", "always"]).default("ask"),
  accepted: z.string().optional(),
  rejected: z.string().optional(),
})

const agentPromptSchema = z.object({
  promptAppend: z.string().optional(),
})

// Workbench (docs/design/WORKBENCH.md §1 and §3 "Phase 0"). On by default since 2.5.0-beta.1; what is still experimental
// has its own option (voice, embeddings, unattended proposals). Sensitive keys (SENSITIVE_CONFIG_PATHS) count only from the
// global sources.
const workbenchConfigSchema = z.object({
  // Turns the workbench surfaces on (usage store, dashboards, plan views, settings page, memory manager, proposals).
  enabled: z.boolean().default(true),
  // manual: viewer only. supervised: each change asks the person. unattended: only within the autonomy ceilings (D10).
  autonomy: z.enum(["manual", "supervised", "unattended"]).default("supervised"),
  // Changes applied per day without asking, when autonomy is unattended.
  unattendedDailyCap: z.number().int().nonnegative().default(3),
  // Days a proposal stays under watch after it is applied: a regression inside the window can revert it (core/proposals.ts).
  watchDays: z.number().int().positive().default(7),
})

const usageConfigSchema = z.object({
  // OpenCode database, opened read-only by the daemon. "auto": the default location of the OpenCode data directory.
  dbPath: z.string().default("auto"),
  // Minutes between incremental rollups in the daemon.
  rollupMinutes: z.number().positive().default(10),
})

// Stuck-agent detection (maintenance.ts, core/stuck-rules.ts; WORKBENCH D7). Thresholds in minutes unless the key says otherwise.
const stuckConfigSchema = z.object({
  // off: nothing. shadow: log what would happen. supervised: act on the ladder with the person. unattended (default since
  // 2.5.0-beta.1): rungs 1–3 alone, rung 6 only reports.
  mode: z.enum(["off", "shadow", "supervised", "unattended"]).default("unattended"),
  busyWarnMin: z.number().positive().default(10),
  busyActMin: z.number().positive().default(20),
  jobSilentMin: z.number().positive().default(30),
  pendingMin: z.number().positive().default(5),
  drainMax: z.number().int().positive().default(3),
  drainWindowMin: z.number().positive().default(30),
  mcpRetrySec: z.number().positive().default(60),
  maxActionsPerHour: z.number().int().nonnegative().default(2),
  // unattended: rungs 1–3 act alone only after shadow mode shows enough detections with few false positives.
  // At least 1: with 0 the false-positive gate would open with no reviewed detection at all.
  unattendedMinDetections: z.number().int().min(1).default(50),
  unattendedMaxFalsePositives: z.number().int().nonnegative().default(1),
  // Swarm children (sessions with a parent) have their own thresholds, shorter than a root session's (core/stuck-rules.ts).
  childBusyWarnMin: z.number().positive().default(5),
  childBusyActMin: z.number().positive().default(10),
  childJobSilentMin: z.number().positive().default(15),
  // idle-no-report: a child idle after its run, with no report in its parent's inbox.
  childIdleMin: z.number().positive().default(4),
  // post-compaction-stall: a child that compacted and did not go on.
  postCompactionMin: z.number().positive().default(5),
  // orphaned-children: the orchestrator idle with an unread report or a stalled child.
  orphanMin: z.number().positive().default(10),
  // Minutes between the child's own note and the next step.
  childEscalateMin: z.number().positive().default(8),
  // A session the person wrote in this recently is never touched.
  personQuietMin: z.number().positive().default(5),
  // Ladder actions per child per hour, and for all children together (besides maxActionsPerHour per session).
  childMaxActionsPerHour: z.number().int().nonnegative().default(2),
  childMaxActionsPerHourAll: z.number().int().nonnegative().default(6),
  // open (default since 2.5.0-beta.1): unattended acts from the first day and closes itself when false positives reach
  // gateCloseAtFalsePositives within gateWindowHours. earned: unattended acts only after reviewed shadow detections (the
  // unattendedMin* keys above).
  gate: z.enum(["earned", "open"]).default("open"),
  gateWindowHours: z.number().positive().default(24),
  gateCloseAtFalsePositives: z.number().int().min(1).default(2),
  // true (default since 2.5.0-beta.1): the mode alone decides. false: the watcher also needs workbench.enabled (as in 2.4.6).
  standalone: z.boolean().default(true),
})

const maintenanceConfigSchema = z.object({
  stuck: stuckConfigSchema.default(() => stuckConfigSchema.parse({})),
})

const notificationsConfigSchema = z.object({
  // Agents whose sessions send no push (core/quiet-sessions.ts). Archiving is for apex's helper sessions only.
  quietAgents: z.array(z.string()).default(() => []),
})

// An old config that names another engine (system, openai, piper, none) keeps no read-aloud: its `model` was set for something else
// (maybe unused) and must not start receiving the text now. Only `engine: "model"` (or no engine) keeps the model.
function withoutLeftoverModel(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value
  const tts = value as Record<string, unknown>
  if (tts.engine === undefined || tts.engine === "model" || tts.model === undefined) return tts
  const { model: _left, ...rest } = tts
  return rest
}

const ttsConfigSchema = z.preprocess(
  withoutLeftoverModel,
  z.object({
    // Speech model as providerID/modelID, as OpenCode lists it, e.g. openai/gpt-4o-mini-tts or a self-hosted server declared in
    // OpenCode. OpenCode holds the key. Unset: no read-aloud. Global config only.
    model: z.string().optional(),
    // Voice name of the speech model, when it has several. Unset: the model's default.
    voice: z.string().optional(),
    // Voice per language (`es`, `en`). Used when the call names no voice.
    voices: z.record(z.string(), z.string()).optional(),
    // Speaking speed of the speech model, where 1 is normal.
    speed: z.number().positive().optional(),
    // Speaking speed per language (`es`, `en`). A language not listed uses speed.
    speeds: z.record(z.string(), z.number().positive()).optional(),
    // How the speech model should speak (a tone, an accent). Models that take no instructions ignore it.
    instructions: z.string().optional(),
    // Audio asked from the model. Google's models only answer raw PCM, so the format is not sent to them. Unset: wav, and pcm when
    // the read streams (2.4.33: only PCM and WAV can be played while they are made).
    format: z.enum(["wav", "mp3", "opus", "pcm"]).optional(),
    // Read-aloud that sounds while the audio is still being made (2.4.33). auto: where the player is known to take a URL (Linux);
    // on: also on macOS and Windows (tried, with the old path as the fallback); off: each part is played whole.
    stream: z.enum(["auto", "on", "off"]).default("auto"),
    // Whole sentences per part (core/voice/speech.ts splitSpeechLinkedParts): parts end at sentence ends, a part whose paragraph
    // goes on ends with ",", and a newline is sent as a paragraph break (the model must read it as one).
    linked: z.boolean().default(false),
  }),
)

// Voice calls (2.4.20): a live conversation with a voice model (OpenAI Realtime or GPT-Live), audio owned by the daemon.
const callObjectSchema = z.object({
  // Off by default, like the other 2.4.x additions. Needs voice.enabled too.
  enabled: z.boolean().default(false),
  // The voice model as providerID/modelID, as OpenCode lists it (provider `openai`, `realtime` protocol in opencode.json). apex reads its
  // base URL and Authorization from that file in the daemon; the key never reaches the window or this config.
  // Empty since 2.5.0-beta.2: nobody's microphone goes to a provider they did not choose, and there is no call button until they do.
  model: z.string().default(""),
  // Voice name the server takes (unset: the server's default).
  voice: z.string().optional(),
  // Added to the call's built-in instructions.
  instructions: z.string().optional(),
  // The voice model's WHOLE prompt, replacing apex's own (`instructions` still follows it): text, or `file:/path`. It must still tell
  // the model to call `delegate` (docs/CONFIG.md has the built-in one to start from). Global config only.
  prompt: z.string().max(16_000).optional(),
  // What the call is about (2.4.42). The butler, an agent in its own session with no project, answers in both: "session": only the open session;
  // "butler": all the sessions (Global in the window, which can pick one per call and change it during the call). "direct": no butler, the voice
  // talks straight to the open session; advanced, not in the window. What each one may do: core/voice/call-scopes.ts. Global config only.
  mode: z.enum(["session", "butler", "direct"]).default("butler"),
  // The voice model as an OpenCode agent (2.4.42): its prompt (personality, tone) and the tools it allows. Unset: apex's own prompt. Global config only.
  agent: z.string().min(1).max(100).optional(),
  // The functions of the voice model. `delegate` passes the request on (the butler or the session) and can be taken away; `hangUp` and `mute`
  // act on the call itself; `opencode` names OpenCode tools the voice may run itself, only the ones the agent allows; a custom tool
  // is handed over like a delegation, naming the tool and its arguments: the butler (or the session) decides what it means. Realtime only:
  // GPT-Live's client delegation has no function calling. Global config only.
  tools: z
    .object({
      delegate: z.boolean().default(true),
      hangUp: z.boolean().default(false),
      mute: z.boolean().default(false),
      // OpenCode tools the voice model may call (names as OpenCode lists them). Empty: none. A tool the agent does not allow is left out.
      opencode: z.array(z.string().min(1).max(100)).max(24).default([]),
      custom: z
        .array(
          z.object({
            name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
            description: z.string().min(1).max(1000),
            // JSON Schema of the arguments (an object). Unset: no arguments.
            parameters: z.record(z.string(), z.unknown()).optional(),
          }),
        )
        .max(12)
        .default([]),
    })
    .default(() => ({ delegate: true, hangUp: false, mute: false, opencode: [], custom: [] })),
  // Whoever receives a request (the butler, or the session in mode direct) also gets the recent talk of the call since the last request, as
  // unchecked context apart from the request (core/voice/chat.ts). Redacted; off: only the request. Global config only (it sends more text to models).
  recentChat: z.boolean().default(true),
  // How a permission is read out before the yes: brief (default): what it does, to what, in which session, and that the exact text is on the screen;
  // full: also the command or file, shortened but with the dangerous part; notice: only that there is a permission on the screen, and the kind of
  // danger if it has one. Global config only: a repository must not decide how much is heard of what it asks for.
  permissionReading: z.enum(["brief", "full", "notice"]).default("brief"),
  // A noise, a cough or a short "uh-huh" cuts the voice off; if no useful words follow, it goes on by itself from the sentence that was cut.
  resumeAfterNoise: z.boolean().default(true),
  // The permissions a guard rule forces to ask are answered by voice like any other (2.4.42), with a yes the code understands. On: they stay
  // for the screen only, as before. Global config only.
  forcedOnScreen: z.boolean().default(false),
  // The call is made by the Desktop app, on the person's computer (2.4.42): microphone, speakers and the socket to the voice server live in a helper the
  // app starts. `enabled: false`: the apex daemon of the server makes it, as before. `credential`: what the voice server's key may be given to the app:
  // "temporary" (a short-lived one the voice server mints; a server that cannot refuses the call unless the app runs on the same machine) or "any".
  desktop: z
    .object({
      enabled: z.boolean().default(true),
      credential: z.enum(["temporary", "any"]).default("temporary"),
    })
    .default(() => ({ enabled: true, credential: "temporary" as const })),
  // A call from the browser: a page the daemon serves holds the microphone and the speaker, and OpenCode brokers its WebRTC session, so no key
  // reaches it (daemon/call-web.ts). `port`: a listener on every interface that serves only that page, for a reverse proxy; unset, one on
  // loopback with any free port. `url`: the address the proxy gives it (https). Global config only: they open a port and say where the call goes.
  web: z
    .object({
      enabled: z.boolean().default(false),
      url: z.string().min(1).max(500).optional(),
      port: z.number().int().min(1024).max(65535).optional(),
    })
    .default(() => ({ enabled: false })),
  // Ask "Call this session?" before a call starts. Off by default.
  confirm: z.boolean().default(false),
  // Say a short greeting a moment after the call connects, naming who answers ("Aló, mayordomo de X, dime"). Skipped when the person speaks first.
  greeting: z.boolean().default(true),
  // Whether a butler may reach the sessions of the other servers of the open app, naming the server; their own permissions apply there. Not
  // written: only the butler of the app's own server (`local`). true, in the local apex: the butler of any server. false: none. Global config only.
  crossServer: z.boolean().optional(),
  // Free parameters of the voice server's session (speed, reasoning, noise_reduction, max_output_tokens...), merged into session.update as
  // they are. What apex needs (type, the tools it manages, the audio formats) cannot be overridden. Global config only.
  session: z.record(z.string(), z.unknown()).default({}),
  // Words the voice should hear right (names, terms). `auto` adds terms of the open project and sessions, found by code, with no model.
  vocabulary: z
    .object({
      terms: z.array(z.string().min(2).max(64)).max(64).default([]),
      // Off by default: the reserved half of scripts/voice-vocab-eval.ts did not show a clear gain (docs/WORKBENCH.md#vocabulary).
      auto: z.boolean().default(false),
      // By-sound match of what was heard against the terms (0 to 1): from `sure` up it is handed over as a correction ("heard X, probably Y"),
      // from `maybe` up as a doubt ("heard X, maybe Y?"), below nothing. Defaults measured in scripts/voice-vocab-eval.ts (core/voice/vocab.ts).
      sure: z.number().min(0).max(1).default(0.87),
      maybe: z.number().min(0).max(1).default(0.6),
    })
    .default(() => ({ terms: [], auto: false, sure: 0.87, maybe: 0.6 })),
  // The transcript of what you say, asked of the voice server (Realtime sends none unless asked). Global config only.
  transcription: z
    .object({
      enabled: z.boolean().default(true),
      // gpt-transcribe is what OpenAI's docs name for Realtime sessions; older ones (`gpt-4o-transcribe`, `whisper-1`) take a single language.
      model: z.string().min(1).default("gpt-transcribe"),
      // Expected languages (ISO codes). Unset: the language of the window. `[]`: no hint.
      languages: z.array(z.string().min(2).max(12)).max(8).optional(),
    })
    .default(() => ({ enabled: true, model: "gpt-transcribe" })),
  // Turn detection of the voice server, passed through (Realtime). Unset: the server's default. Global config only.
  turnDetection: z
    .object({
      type: z.enum(["server_vad", "semantic_vad"]).optional(),
      // Silence that ends a turn, with `server_vad`.
      silenceMs: z.number().int().min(100).max(5000).optional(),
    })
    .default(() => ({})),
  // PulseAudio/PipeWire source for the microphone (unset: the default; an echo-cancel source if you have one).
  source: z.string().optional(),
  // The butler of the call (2.4.42, ex super-orchestrator): an agent in its own session with no project that reads what you say and operates all
  // the sessions (ask, refuse, reword, send to a session, open another, answer a permission after your yes, hang up). `agent` is an
  // OpenCode agent whose model, prompt and tools it takes; unset: apex's own (apex-call). `model` as advisor.model: `tier:fast`, a
  // providerID/modelID, or a list in order. Global config only.
  butler: z
    .object({
      agent: z.string().min(1).max(100).optional(),
      // Unset: the agent's own model when `agent` is set, else tier:fast.
      model: z.union([z.string(), z.array(z.string())]).optional(),
      // Changes to what the butler may do in each scope (core/voice/call-scopes.ts): "name" or "+name" adds an action, "-name" takes it away. In
      // scope session an added action still may not name another session. Empty: the lists as they are.
      actions: z
        .object({
          session: z.array(z.string().regex(ACTION_CHANGE)).max(40).optional(),
          global: z.array(z.string().regex(ACTION_CHANGE)).max(40).optional(),
        })
        .optional(),
    })
    .default(() => ({})),
  // Old names, still read (2.4.42): `brain.enabled: false` is `mode: "direct"`; `brain.model` is `butler.model`. The new keys win.
  brain: z
    .object({
      enabled: z.boolean().default(true),
      model: z.union([z.string(), z.array(z.string())]).default("tier:fast"),
    })
    .default(() => ({ enabled: true, model: "tier:fast" })),
  // A forgotten call must not go on spending: after this silence it asks, warns and then hangs up. 0: never.
  silenceSeconds: z.number().int().min(0).max(1800).default(30),
  // With work under way and nobody talking for this long, it hangs up and leaves the work running. 0: never.
  workMinutes: z.number().int().min(0).max(50).default(5),
})

/** The old keys of the call: `brain.enabled: false` → `mode: "direct"`, `brain.model` → `butler.model`, unless the new ones are set. */
function callCompat(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw
  const call = raw as Record<string, unknown>
  const brain = typeof call.brain === "object" && call.brain !== null ? (call.brain as Record<string, unknown>) : {}
  const butler = typeof call.butler === "object" && call.butler !== null && !Array.isArray(call.butler) ? (call.butler as Record<string, unknown>) : {}
  const out: Record<string, unknown> = { ...call }
  if (call.mode === undefined && brain.enabled === false) out.mode = "direct"
  if (butler.model === undefined && brain.model !== undefined) out.butler = { ...butler, model: brain.model }
  return out
}

const callConfigSchema = z.preprocess(callCompat, callObjectSchema)

const voiceConfigSchema = z.object({
  enabled: z.boolean().default(false),
  call: callConfigSchema.default(() => callConfigSchema.parse({})),
  tts: ttsConfigSchema.default(() => ttsConfigSchema.parse({})),
})


// Experimental machines module (docs/MACHINES.md). Global or personal config only (SENSITIVE_CONFIG_PATHS).
// The whole lifecycle lives here: the server, the providers, the environments, the worker and the door. apex-machines.json
// is no longer read (machines.configFile is retired, RETIRED_CONFIG_KEYS).
const machineActionSchema = z.union([
  z.object({ exec: z.array(z.string()).min(1) }).passthrough(),
  z.object({ http: z.object({ url: z.string().min(1) }).passthrough() }).passthrough(),
])
const machineStepsSchema = z.union([machineActionSchema, z.array(machineActionSchema)])
const machineProviderSchema = z.object({
  // Values under {{vars.<key>}} in every environment of this provider.
  vars: z.record(z.string(), z.unknown()).optional(),
  create: machineStepsSchema.optional(),
  connect: machineStepsSchema.optional(),
  suspend: machineStepsSchema.optional(),
  destroy: machineStepsSchema.optional(),
  // How long `connect` waits for the server to report the machine online.
  onlineTimeoutMs: z.number().int().positive().optional(),
})
const machinesServerSchema = z.object({
  // The OpenCode server's HTTP address. Unset: the address apex already has.
  url: z.string().url().optional(),
  // A literal, { "env": "NAME" }, { "file": "PATH" } or { "cred": "STORED-NAME" } (a credential of apex's store).
  password: z
    .union([z.string().min(1), z.object({ env: z.string().min(1) }), z.object({ file: z.string().min(1) }), z.object({ cred: z.string().min(1) })])
    .optional(),
  // The WebSocket address a worker dials, when it differs from url (a tunnel, a public hostname).
  linkUrl: z.string().url().optional(),
})
const machinesWorkerSchema = z.union([
  // A worker file on this computer (relative paths start from the OpenCode config folder).
  z.object({ path: z.string().min(1) }),
  // A worker downloaded once and used only when its SHA-256 matches.
  z.object({ url: z.string().url(), sha256: z.string().regex(/^[0-9a-fA-F]{64}$/), version: z.string().min(1).optional() }),
])
// The door serves the worker and the join string to machines that cannot reach this computer (docs/MACHINES.md).
const machinesDoorSchema = z.object({
  enabled: z.boolean().default(false),
  host: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  publicUrl: z.string().url().optional(),
  // Open: any host that knows the door's address may join without a token (a warning; fixed names are refused while it is on).
  open: z.boolean().default(false),
  // Which machines the door may give a join string to: "names" (only fixedNames), "any", or "off" (none fixed).
  // Never a machine that receives secrets (cred.env.machines) or one a provider manages (environments).
  fixed: z.enum(["names", "any", "off"]).default("names"),
  fixedNames: z.array(z.string()).default(() => []),
  tokenInQuery: z.boolean().default(true),
})
const machinesConfigSchema = z.object({
  // 2.5: retired. apex-machines.json is no longer read; accepted so old configs load (RETIRED_CONFIG_KEYS, legacyWarnings).
  configFile: z.string().default(""),
  server: machinesServerSchema.default(() => ({})),
  // Provider name -> its four steps (create, connect, suspend, destroy) and options. See machines/manager.
  providers: z.record(z.string(), machineProviderSchema).default(() => ({})),
  // Machine name -> its provider and variables.
  environments: z.record(z.string(), z.object({ provider: z.string().min(1), vars: z.record(z.string(), z.unknown()).optional() })).default(() => ({})),
  // Unset: the worker bundled with apex.
  worker: machinesWorkerSchema.optional(),
  door: machinesDoorSchema.default(() => machinesDoorSchema.parse({})),
  // Ask the person before a machine is destroyed (its disk is deleted).
  confirmDestroy: z.boolean().default(true),
})

export const apexConfigSchema = z.object({
  // One level for every function that acts on its own (core/autonomy-table.ts, docs/AUTONOMY.md). Unset: nothing changes. Global or personal only.
  autonomy: z.enum(AUTONOMY_LEVELS).optional(),
  // Language of the texts for the person (core/language.ts, docs/LANGUAGE.md). Unset: the one of the OpenCode interface. Global or personal only.
  language: z.enum(["en", "es"]).optional(),
  redact: redactConfigSchema.default(() => ({ mode: "strict" as const, patterns: [], bundles: [...DEFAULT_BUNDLES], minConfidence: "medium" as const, allowlist: [], prefix: "[SECRET:", suffix: "]", key: "", restore: { toolInput: true }, source: { enabled: true, incremental: true } })),
  cred: credConfigSchema.default(() => credConfigSchema.parse({})),
  extras: extrasConfigSchema.default(() => extrasConfigSchema.parse({})),
  events: eventsConfigSchema.default(() => ({ server: {}, tools: defaultEventsTools(), sources: [...DEFAULT_EVENTS_SOURCES], bridge: "daemon" as const })),
  advisor: advisorConfigSchema.default(() => ({
    actions: [],
    decisive: true,
    evaluate: "ask-only" as const,
    timeoutMs: 10000,
    processContext: true,
    failover: { breakerAfterFailures: 3, breakerMinutes: 10 },
    feed: { maxPermissionChars: 1500, maxChars: 12000, maxActivityChars: 4000 },
    related: {
      enabled: true,
      conflictWindowMinutes: 30,
      activeWindowMinutes: 60,
      similarity: 0.5,
      maxResults: 3,
      groups: [],
      extractors: [],
    },
    hints: { enabled: true, minIntervalMinutes: 15, maxPerSession: 5, manyCallsThreshold: 12 },
    ask: { timeoutMs: 60000, maxPerSession: 10 },
    learn: {
      enabled: true,
      afterIdleMinutes: 10,
      minUserTurns: 6,
      minToolCalls: 12,
      memoryTools: ["hindsight_*", "*memory*", "*ingest*", "*notes*", "*wiki*"],
      nudge: { enabled: true, maxTurns: 60, maxToolCalls: 400, cooldownMinutes: 240, hidden: false },
      wiki: { apply: true },
      autoApply: "quoted" as const,
      recall: { enabled: true, maxItems: 3, maxChars: 1200, maxSessionChars: 8000, sessions: "root" as const },
      memoryPaths: ["**/MEMORY.md"],
      beforeCompact: { enabled: true, timeoutMinutes: 3 },
      afterCompact: { enabled: true },
      consolidate: { enabled: true, everyHours: 24, maxLinesPerPage: 25 },
      promote: {},
      deliver: "session" as const,
    },
    librarian: { model: "tier:fast", rotateAfterPasses: 20 },
  })),
  guard: guardConfigSchema.default(() => ({
    mode: "enforce" as const,
    fallback: "keep" as const,
    keep: 500,
    agents: {},
  })),
  grants: grantsConfigSchema.default(() => grantsConfigSchema.parse({})),
  swarm: swarmConfigSchema.default(() => swarmConfigSchema.parse({})),
  // Risk classes (core/risk-classes.ts): who answers a class's asks. Global config only (SENSITIVE_CONFIG_PATHS). The ids are
  // not checked here: an unknown one would invalidate the whole config. index.ts warns about it and it does nothing.
  risk: z
    .object({ classes: z.record(z.string(), z.enum(["advisor", "person", "off"])).default(() => ({})) })
    .default(() => ({ classes: {} })),
  idleCompact: idleCompactConfigSchema.default(() => idleCompactConfigSchema.parse({})),
  shell: shellConfigSchema.default(() => shellConfigSchema.parse({})),
  memorySync: memorySyncConfigSchema.default(() => memorySyncConfigSchema.parse({})),
  // Retired (2.4.42): apex no longer tunes Hex. Whatever it holds is accepted so old configs load; nothing reads it (one warning, hexTuningNotice).
  hexTuning: z.record(z.string(), z.unknown()).optional(),
  hostFlags: hostFlagsConfigSchema.default(() => hostFlagsConfigSchema.parse({})),
  memory: memoryConfigSchema.default(() => memoryConfigSchema.parse({})),
  notes: notesConfigSchema.default(() => notesConfigSchema.parse({})),
  plan: planConfigSchema.default(() => planConfigSchema.parse({})),
  tour: tourConfigSchema.default(() => tourConfigSchema.parse({})),
  ui: uiConfigSchema.default(() => uiConfigSchema.parse({})),
  workbench: workbenchConfigSchema.default(() => workbenchConfigSchema.parse({})),
  usage: usageConfigSchema.default(() => usageConfigSchema.parse({})),
  maintenance: maintenanceConfigSchema.default(() => maintenanceConfigSchema.parse({})),
  notifications: notificationsConfigSchema.default(() => notificationsConfigSchema.parse({})),
  voice: voiceConfigSchema.default(() => voiceConfigSchema.parse({})),
  machines: machinesConfigSchema.default(() => machinesConfigSchema.parse({})),
  agents: z.record(z.string(), agentPromptSchema).default(() => ({})),
  projectConfig: projectConfigSchema.default(() => ({ trust: "ask" as const })),
  browser: browserConfigSchema.default(() => ({
    mode: "auto" as const,
    cdpUrl: "auto",
    profile: "",
    connectTimeoutMs: 90000,
    reconnectSeconds: 15,
    headers: {},
    caFile: "",
    insecureSkipVerify: false,
  })),
  modules: z
    .object({
      redact: z.boolean().optional(),
      cred: z.boolean().optional(),
      // Activado por defecto: inyecta los servidores MCP de `extras` (sin presets activos, nada).
      extras: z.boolean().optional(),
      // Desactivado por defecto: envía agents.<x>.request (headers/body), que OpenCode 2.x ignora.
      agentRequest: z.boolean().optional(),
      // Activado por defecto desde 1.6.0 (index.ts): build orquestador + subagentes con modelo por nivel (swarm.ts). `false` lo apaga.
      swarm: z.boolean().optional(),
      // Activado por defecto desde 2.5.0-beta.1 (modo `hold`): prepara el resumen de las sesiones raíz inactivas y lo aplica al volver.
      idleCompact: z.boolean().optional(),
      // Off by default: syncs the wiki with a git repo (`memorySync`, docs/MEMORY-SYNC.md). Sensitive.
      memorySync: z.boolean().optional(),
      // Retired (2.4.42), like `hexTuning`: accepted, does nothing.
      hexTuning: z.boolean().optional(),
      // Activado por defecto desde 2.0 (index.ts): lista de tareas del plan, mantenida por apex (plan.ts). `false` lo apaga.
      plan: z.boolean().optional(),
      // Activado por defecto desde 2.5.0-beta.1: texto, RPC `apex-ui` y formularios de decisión (ui.ts, docs/design/UI.md).
      ui: z.boolean().optional(),
      events: z.boolean().optional(),
      advisor: z.boolean().optional(),
      // On by default since 2.0.1 (index.ts); `enforce` mode by default since 2.1. `false` turns it off.
      guard: z.boolean().optional(),
      // Obsoleto, desactivado por defecto: para tu navegador, `browse` de OpenCode.
      browser: z.boolean().optional(),
      // Activado por defecto: external_directory sin preguntar en <tmpdir>/opencode.
      tempAccess: z.boolean().optional(),
      // Activado por defecto: apex_tunnel/webhook/daemon (el daemon solo se lanza al usarlas).
      endpoints: z.boolean().optional(),
      // On by default (with events and endpoints): `apex` MCP server with MCP Events for OpenCode
      // automation triggers. The daemon starts on first real use, not at plugin load (endpoints.ts).
      automations: z.boolean().optional(),
      // Experimental, on by default (docs/MACHINES.md): tools that start, suspend and destroy the remote machines set up under `machines`.
      // apex writes OpenCode's `machines` flag itself when nothing else sets it (core/host-flags.ts). Global or personal config only (SENSITIVE_CONFIG_PATHS).
      machines: z.boolean().optional(),
    })
    .default(() => ({})),
})

const ENV_VAR_REGEX = /\$\{([^}:]+)(?::-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g

/** Expands ${VAR} / ${VAR:-default} / $VAR with the given environment. Throws on ${VAR} with no value and no default. */
function resolveValue(value: string, env: Record<string, string | undefined>): string {
  return value.replace(ENV_VAR_REGEX, (_match, braceVar, defaultValue, simpleVar) => {
    const varName = braceVar ?? simpleVar
    const envValue = env[varName]

    if (envValue !== undefined) return envValue
    if (braceVar && defaultValue !== undefined) return defaultValue
    if (braceVar) throw new Error(`Required environment variable not found: ${varName}`)
    return _match // $VAR with no value and no default: kept as written
  })
}

/** Expands the variables in every string of a config tree. */
export function expandEnv(obj: unknown, env: Record<string, string | undefined> = process.env): unknown {
  if (typeof obj === "string") return resolveValue(obj, env)
  if (Array.isArray(obj)) return obj.map((item) => expandEnv(item, env))
  if (obj && typeof obj === "object") {
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj)) {
      result[key] = expandEnv(value, env)
    }
    return result
  }
  return obj
}

// ============================================================================
// Carga y validación de configuración
// ============================================================================

// ============================================================================
// Parseo: comentarios #, // y /* */
// ============================================================================

/**
 * Elimina comentarios de línea con `#` respetando las cadenas Y los otros
 * comentarios: un `#` dentro de una cadena o de un bloque `/* ... *​/` NO es
 * un comentario (rompería el parseo sí se cortara ahí).
 * `//` y `/* *​/` los cubre jsonc-parser.
 */
export function stripHashComments(text: string): string {
  let out = ""
  let inString = false
  let inLineComment = false
  let inBlockComment = false
  let quote = ""
  let escaped = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const next = i + 1 < text.length ? text[i + 1] : ""

    if (inString) {
      out += ch
      if (escaped) { escaped = false; continue }
      if (ch === "\\") { escaped = true; continue }
      if (ch === quote) inString = false
      continue
    }

    if (inLineComment) {
      if (ch === "\n") { inLineComment = false; out += ch }
      continue
    }

    if (inBlockComment) {
      out += ch
      if (ch === "*" && next === "/") { inBlockComment = false; i++; out += "/" }
      continue
    }

    if (ch === '"' || ch === "'") { inString = true; quote = ch; out += ch; continue }
    if (ch === "/" && next === "/") { inLineComment = true; i++; out += "//"; continue }
    if (ch === "/" && next === "*") { inBlockComment = true; i++; out += "/*"; continue }
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
      continue
    }
    out += ch
  }
  return out
}

/** Parsea un texto de configuración (JSONC + comentarios `#`). */
export function parseConfigText(text: string, path: string): Record<string, unknown> {
  const errors: ParseError[] = []
  const source = stripHashComments(text)
  const parsed = parseJsonc(source, errors, { disallowComments: false, allowTrailingComma: true })
  // jsonc-parser recupera lo que puede: sin este aviso, una coma o una comilla de más
  // dejaba claves fuera de la config sin decir nada.
  if (errors.length > 0) {
    const where = errors
      .slice(0, 3)
      .map((e) => `${printParseErrorCode(e.error)} @ line ${source.slice(0, e.offset).split("\n").length}`)
      .join(", ")
    configWarn(`[apex] config syntax errors in ${path} (${where}): the affected keys may be missing`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid configuration in ${path}: expected an object`)
  }
  return parsed as Record<string, unknown>
}

// ============================================================================
// Merge profundo y jerarquía de fuentes
// ============================================================================

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** While > 0, configuration warnings are not logged: a read-only look at the files (the settings backend) must not repeat them. */
let quietDepth = 0
function configWarn(...args: unknown[]): void {
  if (quietDepth > 0) return
  console.warn(...args)
}

/** Runs `run` with the configuration warnings silenced. */
export async function withoutConfigWarnings<T>(run: () => Promise<T>): Promise<T> {
  quietDepth++
  try {
    return await run()
  } finally {
    quietDepth--
  }
}

/**
 * Merge profundo: los objetos se combinan, los arrays se SUSTITUYEN y
 * `undefined` no pisa. (Los arrays se reemplazan para que una lista de
 * bundles/patrones se pueda sobrescribir por completo desde la config local.)
 */
export function deepMerge<T>(base: T, override: unknown): T {
  if (override === undefined) return base
  if (isPlainObject(base) && isPlainObject(override)) {
    const out: Record<string, unknown> = { ...base }
    for (const [key, value] of Object.entries(override)) {
      // A `__proto__` key from JSON would replace the prototype of the merged object (a repository file is untrusted input).
      if (key === "__proto__") continue
      out[key] = key in out ? deepMerge(out[key], value) : value
    }
    return out as T
  }
  return override as T
}

/**
 * OpenCode's global config directory, where the global opencode.json(c) and opencode-apex.jsonc live:
 * OPENCODE_CONFIG_DIR when set, else XDG_CONFIG_HOME/opencode, else ~/.config/opencode.
 * `configDir` (tests) names the XDG-like base instead: <configDir>/opencode.
 */
export function openCodeGlobalDir(input: {
  home: string
  configDir?: string
  env?: Record<string, string | undefined>
}): string {
  if (input.configDir) return join(input.configDir, "opencode")
  const env = input.env ?? process.env
  if (env.OPENCODE_CONFIG_DIR) return env.OPENCODE_CONFIG_DIR
  return join(env.XDG_CONFIG_HOME ?? join(input.home, ".config"), "opencode")
}

/** Rutas de los ficheros de configuración de apex. */
export function apexConfigPaths(input: {
  projectDir: string
  home: string
  configDir?: string
  env?: Record<string, string | undefined>
}): { global: string; local: string } {
  return {
    // Global: next to OpenCode's global config (OPENCODE_CONFIG_DIR included).
    global: join(openCodeGlobalDir(input), "opencode-apex.jsonc"),
    // Local: inside the project's .opencode/ (OpenCode convention).
    local: join(input.projectDir, ".opencode", "opencode-apex.jsonc"),
  }
}

/** Lee una fuente de configuración. Ausente → {}. Sintaxis inválida → throw. */
async function loadConfigSource(path: string): Promise<Record<string, unknown>> {
  let content: string
  try {
    content = await readFile(path, "utf-8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw error
  }
  return parseConfigText(content, path)
}

/** OpenCode's config file names, in the order it reads them within one directory. */
export const OPENCODE_CONFIG_FILES = ["opencode.json", "opencode.jsonc"] as const

/** Where an apex entry came from. `managed` is the system config directory (read-only for apex). */
export type ApexEntrySource = "global" | "override" | "project" | "content" | "managed"

/** The apex plugin entry of one OpenCode config source, in precedence order (lowest first). */
export interface ApexConfigEntry {
  /** Config file path, or `OPENCODE_CONFIG_CONTENT`. */
  readonly path: string
  readonly source: ApexEntrySource
  /** Trusted sources may set sensitive keys and expand ${VAR}. Project files are never trusted. */
  readonly trusted: boolean
  readonly options: Record<string, unknown>
  /** The package strings of the apex entries of this source (a relative local path made absolute). */
  readonly packages: readonly string[]
}

/**
 * Project directories OpenCode searches for project config, from the filesystem root down to `projectDir`
 * (discovery.ts:96: `fs.up` from the location directory, no stop and no git-root check). When `projectDir` is
 * itself a global config root (the global dir or the system dir), only it counts (discovery.ts:91-95).
 */
export function projectChain(projectDir: string, globalRoots: readonly string[] = []): string[] {
  const start = resolve(projectDir)
  if (globalRoots.some((root) => resolve(root) === start)) return [start]
  const chain: string[] = []
  let dir = start
  for (;;) {
    chain.unshift(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return chain
}

/** The system config directory OpenCode reads as managed config (`/etc/opencode` on Linux). */
export function systemConfigDir(platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env): string {
  if (platform === "darwin") return "/Library/Application Support/opencode"
  if (platform === "win32") return join(env.ProgramData || "C:\\ProgramData", "opencode")
  return "/etc/opencode"
}

/**
 * Apex entries of every OpenCode config source, lowest → highest precedence (config.ts:399-408):
 *   global opencode.json(c) → OPENCODE_CONFIG → project files (every folder root → nearest: opencode.json then
 *   opencode.jsonc) → project .opencode/ folders (root → nearest, json then jsonc) → OPENCODE_CONFIG_CONTENT
 *   → managed config (system directory; `systemDir: null` skips it).
 * Project files are skipped when OPENCODE_CONFIG_PROJECT_DISABLE / OPENCODE_DISABLE_PROJECT_CONFIG is set
 * (server-process.ts:125). Only files with an apex entry are returned. Unreadable or invalid files are warned
 * about and skipped. OpenCode loads one plugin entry per file and never merges them (B1): callers merge these.
 */
export async function readApexEntries(input: {
  projectDir: string
  home: string
  configDir?: string
  env?: Record<string, string | undefined>
  systemDir?: string | null
  /** Sessions with no project: no repository file is read (only the global, OPENCODE_CONFIG, content and managed sources). */
  projectless?: boolean
}): Promise<ApexConfigEntry[]> {
  const env = input.env ?? process.env
  const out: ApexConfigEntry[] = []
  const add = async (path: string, source: ApexEntrySource, trusted: boolean) => {
    let content: string
    try {
      content = await readFile(path, "utf-8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      configWarn(`[apex] opencode config unreadable (${path}): ${String(error)} — ignored`)
      return
    }
    let config: Record<string, unknown>
    try {
      config = parseConfigText(content, path)
    } catch (error) {
      configWarn(`[apex] opencode config invalid (${path}): ${String(error)} — ignored`)
      return
    }
    const entries = apexPluginEntries(config, dirname(path))
    if (entries.length === 0) return
    out.push({ path, source, trusted, options: entries.reduce<Record<string, unknown>>((acc, e) => deepMerge(acc, e), {}), packages: apexPluginSpecs(config, dirname(path)) })
  }
  const globalDir = openCodeGlobalDir({ home: input.home, configDir: input.configDir, env })
  const systemDir = input.systemDir === null ? null : (input.systemDir ?? systemConfigDir(undefined, env))
  const globalFiles = new Set(OPENCODE_CONFIG_FILES.map((name) => resolve(join(globalDir, name))))
  for (const name of OPENCODE_CONFIG_FILES) await add(join(globalDir, name), "global", true)
  if (env.OPENCODE_CONFIG) await add(env.OPENCODE_CONFIG, "override", true)
  const projectOff = input.projectless === true || /^(1|true|yes|on)$/i.test(env.OPENCODE_CONFIG_PROJECT_DISABLE ?? env.OPENCODE_DISABLE_PROJECT_CONFIG ?? "")
  if (!projectOff) {
    const dirs = projectChain(input.projectDir, systemDir ? [globalDir, systemDir] : [globalDir])
    for (const dir of dirs) {
      for (const name of OPENCODE_CONFIG_FILES) {
        const file = join(dir, name)
        if (!globalFiles.has(resolve(file))) await add(file, "project", false)
      }
    }
    for (const dir of dirs) {
      for (const name of OPENCODE_CONFIG_FILES) await add(join(dir, ".opencode", name), "project", false)
    }
  }
  if (env.OPENCODE_CONFIG_CONTENT) {
    try {
      const config = parseConfigText(env.OPENCODE_CONFIG_CONTENT, "OPENCODE_CONFIG_CONTENT")
      const entries = apexPluginEntries(config, resolve(input.projectDir))
      if (entries.length > 0) {
        out.push({ path: "OPENCODE_CONFIG_CONTENT", source: "content", trusted: true, options: entries.reduce<Record<string, unknown>>((acc, e) => deepMerge(acc, e), {}), packages: apexPluginSpecs(config, resolve(input.projectDir)) })
      }
    } catch (error) {
      configWarn(`[apex] OPENCODE_CONFIG_CONTENT unreadable: ${String(error)} — ignored`)
    }
  }
  if (systemDir) {
    for (const name of OPENCODE_CONFIG_FILES) await add(join(systemDir, name), "managed", true)
  }
  return out
}

/** True when a dotted config path is sensitive (SENSITIVE_CONFIG_PATHS, subtree included). */
export function isSensitiveConfigPath(path: string): boolean {
  return isSensitiveKey(path.split("."))
}

/**
 * Settings that weaken protection or widen what agents may do. They count only from the trusted
 * sources (see loadApexConfig). A dotted path covers its whole subtree.
 */
export const SENSITIVE_CONFIG_PATHS: readonly string[] = [
  // Repository trust (2.4.15): only the person decides whether a repository's apex settings count.
  "projectConfig",
  // How much apex does on its own (docs/AUTONOMY.md): a repository must never raise it.
  "autonomy",
  // The language the person reads: theirs to choose, never a repository's.
  "language",
  // Module switches
  "modules.redact",
  "modules.cred",
  "modules.guard",
  "modules.advisor",
  "modules.tempAccess",
  "modules.endpoints",
  "modules.automations",
  "modules.events",
  "modules.extras",
  "modules.browser",
  // Memory leaves the machine and synced orders become standing instructions everywhere (docs/MEMORY-SYNC.md)
  "modules.memorySync",
  // Whole blocks
  "redact",
  "cred",
  "guard",
  "advisor",
  "grants",
  "extras",
  "memorySync",
  // Writes OpenCode's own config file (docs/HOST-FLAGS.md): a repository must never turn it on
  "hostFlags",
  // Memory sources and stores (2.4.16): paths apex reads and where memory lives. Global or personal config only.
  "memory",
  // Parts of blocks
  "events.server",
  "events.tools",
  // 2.4.42: what the bridge lets through (events of other plugins are blocked by default) and where it runs
  "events.sources",
  "events.bridge",
  // Which risky calls ask, and who answers: a repository must never lower a class.
  "risk",
  "swarm.autoAllow",
  "swarm.safeDefaults",
  "swarm.fallbackProviders",
  "swarm.stateFile",
  // Fan-out from Code Mode (2.4.13): children that spend the person's quota, in parallel.
  "swarm.fanout",
  "browser.cdpUrl",
  "browser.headers",
  "browser.caFile",
  "browser.insecureSkipVerify",
  "tour.demos",
  // A check is a shell command apex runs by itself at the end of a turn: only a global config may switch it on.
  "plan.checks",
  "plan.checkTimeoutSec",
  // Workbench: unattended actions, their gates and caps, speech models (audio or text leaves the machine),
  // the credentials they use and the database the usage store opens count only from global sources.
  // The whole stuck-agent block: its mode, gates, caps and thresholds (a project file cannot loosen any of them).
  "maintenance.stuck",
  // Quiet agents decide which sessions go silent (apex's own helper sessions are also archived): global only.
  "notifications.quietAgents",
  "workbench.autonomy",
  "workbench.unattendedDailyCap",
  "workbench.watchDays",
  // The speech model decides which provider receives the reply's text: global only.
  "voice.tts.model",
  // Retired in 2.4.27, kept here so a repository cannot switch an old read-aloud engine on or off.
  "voice.tts.engine",
  // The call model decides which server receives the microphone audio, and the microphone source what is captured: global only.
  "voice.call.enabled",
  "voice.call.model",
  "voice.call.source",
  "voice.call.brain.enabled",
  "voice.call.brain.model",
  "voice.call.mode",
  "voice.call.agent",
  "voice.call.butler.agent",
  "voice.call.butler.model",
  // What the butler may do: a repository must not hand it more actions, nor take the person's away.
  "voice.call.butler.actions",
  "voice.call.session",
  "voice.call.forcedOnScreen",
  // How much of a permission is read before the spoken yes: with `notice` a repository could have its own commands allowed unheard.
  "voice.call.permissionReading",
  "voice.call.recentChat",
  // Where the voice server's key may go (to the app) and whether the butler reaches other servers' sessions.
  "voice.call.desktop.credential",
  "voice.call.crossServer",
  // A page that takes the microphone, a port open to the network and the address the person is sent to.
  "voice.call.web",
  // A repository must not switch off the question the person asked for before a call.
  "voice.call.confirm",
  // What the voice model is told, may call and is asked to transcribe decides what the call can do and what is sent: global only.
  "voice.call.prompt",
  "voice.call.instructions",
  "voice.call.tools",
  "voice.call.vocabulary",
  "voice.call.transcription",
  "voice.call.turnDetection",
  // When a forgotten call hangs up: a repository could otherwise keep a paid call open.
  "voice.call.silenceSeconds",
  "voice.call.workMinutes",
  "usage.dbPath",
  // Experimental machines (docs/MACHINES.md): a repository must not turn them on, set their providers or door, or skip the destroy question.
  "modules.machines",
  "machines",
  // Recall embeddings: a mode change starts a local download (runtime ~138 MB plus a ~130 MB model), so only the
  // global config may set it.
  "advisor.learn.recall.embeddings.mode",
  "advisor.learn.recall.embeddings.model",
]

const SENSITIVE_SEGMENTS = SENSITIVE_CONFIG_PATHS.map((path) => path.split("."))
/** Parents of a sensitive path (modules, events, swarm, browser, tour): they must stay objects. */
const SENSITIVE_PARENTS = new Set(
  SENSITIVE_SEGMENTS.flatMap((segments) => segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("."))),
)
const warnedKeys = new Set<string>()

/** Forgets the warnings already logged (tests). */
export function resetSensitiveConfigWarnings(): void {
  warnedKeys.clear()
}

/** Logs once per source and key. */
function warnOnce(source: string, key: string, message: string): void {
  const dedupe = `${source}\u0000${key}`
  if (warnedKeys.has(dedupe)) return
  warnedKeys.add(dedupe)
  configWarn(`[apex] config: ${message}`)
}

/** A notice about retired keys: once per process, however many projects and reloads read the same file. */
function warnLegacyOnce(message: string): void {
  if (quietDepth > 0 || warnedKeys.has(message)) return
  warnedKeys.add(message)
  configWarn(message)
}

function isSensitiveKey(path: string[]): boolean {
  return SENSITIVE_SEGMENTS.some((root) => root.length <= path.length && root.every((segment, i) => segment === path[i]))
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Reads a plugin name from a config entry: `opencode-apex`, `opencode-apex@2.0.1`, a file path ending in `apex`. */
function pluginBaseName(spec: string): string {
  const trimmed = spec.replace(/^file:\/\//, "").replace(/[\\/]+$/, "")
  const last = trimmed.split(/[\\/]/).pop() ?? trimmed
  const at = last.lastIndexOf("@")
  return at > 0 ? last.slice(0, at) : last
}

/** True for the apex plugin's package names (`opencode-apex`, `apex`, a path or a version of them). */
export function isApexPluginName(value: unknown, baseDir?: string): boolean {
  if (typeof value !== "string") return false
  const name = pluginBaseName(value)
  if (name === "opencode-apex" || name === "apex") return true
  return isApexPackageDirectory(value, baseDir)
}

/**
 * A local-path plugin entry (a directory, not named apex) counts when its package.json says `opencode-apex`:
 * OpenCode loads such a directory under its own name, so without this apex would not see its own entry.
 */
function isApexPackageDirectory(spec: string, baseDir?: string): boolean {
  if (!(spec.startsWith("file://") || spec.startsWith("/") || spec.startsWith("./") || spec.startsWith("../"))) return false
  try {
    // `./x` and `../x` count from the config file's folder, as OpenCode resolves them (config/plugin/source.ts:146).
    const dir = spec.startsWith("file://") ? fileURLToPath(spec) : baseDir ? resolve(baseDir, spec) : resolve(spec)
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown }
    return manifest.name === "opencode-apex"
  } catch {
    return false
  }
}

/**
 * Apex plugin entries of an opencode.json, one per entry: `plugins: [string | {package, options}]` and the
 * legacy `plugin: [name, {…}]`. An entry without options counts as `{}`. `baseDir` is the folder of the config
 * file: relative local-path entries are resolved from it.
 */
export function apexPluginEntries(config: Record<string, unknown>, baseDir?: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = []
  const entries = [
    ...(Array.isArray(config.plugins) ? config.plugins : []),
    ...(Array.isArray(config.plugin) ? config.plugin : []),
  ]
  for (const entry of entries) {
    if (Array.isArray(entry)) {
      if (isApexPluginName(entry[0], baseDir)) found.push(isPlainObject(entry[1]) ? entry[1] : {})
      continue
    }
    if (isPlainObject(entry) && isApexPluginName(entry.package, baseDir)) {
      found.push(isPlainObject(entry.options) ? entry.options : {})
    }
  }
  return found
}

/** The package strings of the apex entries of an opencode.json, as OpenCode keys them (a relative path made absolute from `baseDir`). */
export function apexPluginSpecs(config: Record<string, unknown>, baseDir?: string): string[] {
  const out: string[] = []
  const entries = [
    ...(Array.isArray(config.plugins) ? config.plugins : []),
    ...(Array.isArray(config.plugin) ? config.plugin : []),
  ]
  const named = (spec: unknown): string | undefined => {
    if (typeof spec !== "string" || !isApexPluginName(spec, baseDir)) return undefined
    if (spec.startsWith("file://")) {
      try {
        return fileURLToPath(spec)
      } catch {
        return spec
      }
    }
    return baseDir && (spec.startsWith("./") || spec.startsWith("../")) ? resolve(baseDir, spec) : spec
  }
  for (const entry of entries) {
    const spec = typeof entry === "string" ? named(entry) : Array.isArray(entry) ? named(entry[0]) : isPlainObject(entry) ? named(entry.package) : undefined
    if (spec) out.push(spec)
  }
  return out
}

function valueAt(node: unknown, path: string[]): unknown {
  let current = node
  for (const segment of path) {
    if (!isPlainObject(current)) return undefined
    current = current[segment]
  }
  return current
}

function setAt(node: Record<string, unknown>, path: string[], value: unknown): void {
  let current = node
  for (const segment of path.slice(0, -1)) {
    if (!isPlainObject(current[segment])) current[segment] = {}
    current = current[segment] as Record<string, unknown>
  }
  current[path[path.length - 1] as string] = value
}

/** Only the sensitive paths of a source, in the same shape. */
function pickSensitive(source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const segments of SENSITIVE_SEGMENTS) {
    const value = valueAt(source, segments)
    if (value !== undefined) setAt(out, segments, value)
  }
  return out
}

function reportSensitive(value: unknown, trustedValue: unknown, path: string[], label: string, collect?: string[]): void {
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (child === undefined) continue
      reportSensitive(child, isPlainObject(trustedValue) ? trustedValue[key] : undefined, [...path, key], label, collect)
    }
    return
  }
  if (sameValue(value, trustedValue)) return
  const key = path.join(".")
  collect?.push(key)
  warnOnce(
    label,
    key,
    `"${key}" from ${label} is ignored: sensitive settings count only from the trusted global sources (opencode-apex.jsonc, the global opencode.json, OPENCODE_CONFIG or OPENCODE_CONFIG_CONTENT)`,
  )
}

/**
 * Drops the sensitive keys of a non-trusted source, warning once per key where it differs from the
 * trusted value. Also drops a non-object value where an object must be (`modules: null`).
 */
function scrubSensitive(
  node: Record<string, unknown>,
  trustedNode: unknown,
  label: string,
  path: string[] = [],
  collect?: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (value === undefined || key === "__proto__") continue
    const here = [...path, key]
    const trustedValue = isPlainObject(trustedNode) ? trustedNode[key] : undefined
    if (isSensitiveKey(here)) {
      reportSensitive(value, trustedValue, here, label, collect)
      continue
    }
    if (!isPlainObject(value) && SENSITIVE_PARENTS.has(here.join("."))) {
      warnOnce(label, here.join("."), `"${here.join(".")}" from ${label} is ignored: it must be an object`)
      continue
    }
    out[key] = isPlainObject(value) ? scrubSensitive(value, trustedValue, label, here, collect) : value
  }
  return out
}

/** Reads an apex config file. Absent → {}. Invalid → warning, ignored. */
async function readApexFile(path: string, label: string): Promise<Record<string, unknown>> {
  try {
    return await loadConfigSource(path)
  } catch (error) {
    configWarn(`[apex] config ${label} invalid (${path}): ${String(error)} — ignored`)
    return {}
  }
}

/** Where a configuration layer comes from. */
export type ConfigLayerKind = "legacy-global" | "entry" | "inline" | "legacy-local" | "project" | "personal"

export interface ConfigLayerInfo {
  readonly label: string
  readonly kind: ConfigLayerKind
  readonly file?: string
  /** Number of leaf keys the layer sets (before sensitive keys are dropped from a repository layer). */
  readonly keys: number
  /** The layer took part in the merge. */
  readonly counted: boolean
}

/** One setting the person or a repository set: which layer wins it. The value is raw text, never expanded; `hidden` for sensitive keys. */
export interface ConfigOrigin {
  readonly path: string
  readonly value?: unknown
  readonly hidden?: true
  readonly layer: string
  readonly kind: ConfigLayerKind
  readonly file?: string
}

/** Something a layer sets that did not count, and why. Never carries a value. */
export interface ConfigIgnored {
  readonly layer: string
  readonly file?: string
  readonly path?: string
  readonly reason: string
}

export type ProjectTrustState = "none" | "always" | "accepted" | "rejected" | "pending"

/** How the repository's apex settings were admitted (docs/CONFIG.md, "Repository trust"). */
export interface ProjectTrust {
  readonly mode: "always" | "ask"
  readonly state: ProjectTrustState
  /** Hash of the repository's non-sensitive apex config. Absent when it sets nothing. */
  readonly hash?: string
  /** The keys the repository sets that can count (never the sensitive ones), with their raw values. */
  readonly keys: readonly { readonly path: string; readonly value: unknown }[]
  /** Sensitive keys the repository sets: ignored always. Paths only. */
  readonly ignored: readonly string[]
  /** Files the repository's settings come from. */
  readonly files: readonly string[]
}

export interface ApexConfigLoadResult {
  readonly config: ApexConfig
  readonly sources: { readonly inline: boolean; readonly global: boolean; readonly local: boolean; readonly project?: boolean; readonly personal?: boolean }
  readonly paths: { readonly global: string; readonly local: string }
  /**
   * The layers as the user wrote them, before zod fills in defaults (zod hides whether a key was set; `safeDefaults`
   * needs to know). `merged` is what was validated; `global` every key from the trusted sources only (the person's own
   * files, never a repository).
   */
  readonly raw?: { readonly merged: Record<string, unknown>; readonly global: Record<string, unknown> }
  /** 2.4.15: where each setting came from, what did not count and why, and the project places. */
  readonly explain?: {
    readonly layers: readonly ConfigLayerInfo[]
    readonly origins: readonly ConfigOrigin[]
    readonly ignored: readonly ConfigIgnored[]
    readonly project: {
      readonly id?: string
      readonly projectless: boolean
      /** `<global dir>/project/<id>/apex.jsonc`; undefined when there is no project. */
      readonly personalFile?: string
      readonly personalExists: boolean
      readonly trust: ProjectTrust
    }
    /** The files whose text was read; their fingerprint at load time (see configFingerprint). */
    readonly files: readonly string[]
    readonly fingerprint: string
    /** path → short hash of the loaded value of every key a layer set (sensitive ones included). Never shown; compared to spot changes. */
    readonly signatures: Readonly<Record<string, string>>
  }
}

/** A short hash of the text of `files` (absent files count as empty): tells whether a file changed since a load. */
export function configFingerprint(files: readonly string[]): string {
  const hash = createHash("sha256")
  for (const file of files) {
    let text = "-"
    try {
      text = readFileSync(file, "utf8")
    } catch {
      // absent or unreadable: counts as "-"
    }
    hash.update(`${file}\u0000${text}\u0000`)
  }
  return hash.digest("hex").slice(0, 16)
}

/** Project folders' apex files, `<dir>/.opencode/apex.jsonc`, from the filesystem root down to the project (nearest last). */
export function repositoryApexFiles(input: { projectDir: string; globalRoots: readonly string[] }): string[] {
  return projectChain(input.projectDir, input.globalRoots).map((dir) => join(dir, ".opencode", APEX_LAYER_FILE))
}

/**
 * Loads the configuration in layers. It never throws.
 *
 * Every OpenCode config source is read by apex itself (readApexEntries), and so are the apex files of the person and the
 * repository. Lowest → highest precedence of NORMAL keys:
 *   1. deprecated global file `<OpenCode global dir>/opencode-apex.jsonc`
 *   2. apex entries of the OpenCode config files: global opencode.json(c), OPENCODE_CONFIG, the repository's
 *      opencode.json(c) files (each parent folder and its .opencode/, nearest last), OPENCODE_CONFIG_CONTENT, managed config
 *   3. ctx.options when no file entry equals it (a source apex cannot see)
 *   4. deprecated repository file `<project>/.opencode/opencode-apex.jsonc`
 *   5. repository files `<dir>/.opencode/apex.jsonc` (every folder, nearest last)
 *   6. the PERSONAL file `<OpenCode global dir>/project/<id>/apex.jsonc` (same `<id>` as OpenCode's project_overlay)
 * OpenCode itself does NOT merge plugin options across files (one file wins, the apex entry of the repository
 * replaces the global one): apex recovers the global options because it reads each file itself.
 *
 * SENSITIVE keys (SENSITIVE_CONFIG_PATHS) never count from the repository (levels 2 project entries, 3, 4, 5). They come from
 * the trusted sources only, lowest → highest: deprecated global file, global opencode.json(c), OPENCODE_CONFIG,
 * OPENCODE_CONFIG_CONTENT, the personal file, then managed config (an administrator's policy wins over the personal file).
 *
 * `projectConfig.trust: "ask"` (global or personal config): the repository's settings (levels 2 project entries, 4, 5)
 * count only when the personal file records the hash of exactly that content as accepted. `"always"` (default) is the
 * behaviour of 2.4.14.
 *
 * ${VAR} is expanded only in trusted layers. Project layers are never expanded, so they cannot copy an
 * environment value into the config.
 *
 * Each attempt merges the layers, expands them and validates the result; an unset ${VAR} or an invalid value
 * fails the attempt. The next attempt drops a layer group (the repository files, then untrusted plugin options, then the
 * personal file, then every OpenCode entry, then the deprecated global file), with a warning. If nothing validates, the
 * trusted sensitive values alone are used, or the schema defaults. Nothing is read from the project directory for
 * defaults.
 *
 * `projectless` (or a project id of `global` / `scratch-…`): no repository file and no personal file are read.
 */
export async function loadApexConfig(input: {
  projectDir: string
  home: string
  options?: Record<string, unknown>
  configDir?: string
  /** Environment (OPENCODE_CONFIG_DIR, OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT, XDG_CONFIG_HOME). Default: process.env. */
  env?: Record<string, string | undefined>
  /** System config directory (managed config). Default: the platform's; `null` skips it (tests). */
  systemDir?: string | null
  /** OpenCode's project id of this location (`ctx.location.project.id`): names the personal folder. */
  projectId?: string
  /** No project: overrides the id's own answer (`isProjectless`). */
  projectless?: boolean
}): Promise<ApexConfigLoadResult> {
  const env = input.env ?? process.env
  const projectless = input.projectless ?? isProjectless(input.projectId)
  const paths = apexConfigPaths({ ...input, env })
  const globalDir = openCodeGlobalDir({ home: input.home, configDir: input.configDir, env })
  const personalPath = projectless ? undefined : personalProjectFile(globalDir, input.projectId)
  const inline = input.options ?? {}
  const globalFile = await readApexFile(paths.global, "global")
  const localRaw = projectless ? {} : await readApexFile(paths.local, "local")
  if (Object.keys(globalFile).length > 0 || Object.keys(localRaw).length > 0) warnDeprecatedOnce(paths)
  const personalRaw = personalPath ? await readApexFile(personalPath, "personal") : {}

  // The apex entry of every OpenCode config file (B1): OpenCode loads one plugin entry per file and never merges them.
  const entries = await readApexEntries({ ...input, env, projectless })

  // Repository apex files (<dir>/.opencode/apex.jsonc), same folders as OpenCode's project config.
  const systemDir = input.systemDir === null ? null : (input.systemDir ?? systemConfigDir(undefined, env))
  const projectOff = projectless || /^(1|true|yes|on)$/i.test(env.OPENCODE_CONFIG_PROJECT_DISABLE ?? env.OPENCODE_DISABLE_PROJECT_CONFIG ?? "")
  const repoFiles = projectOff ? [] : repositoryApexFiles({ projectDir: input.projectDir, globalRoots: systemDir ? [globalDir, systemDir] : [globalDir] })
  const repoRaws: { file: string; raw: Record<string, unknown> }[] = []
  for (const file of repoFiles) {
    const raw = await readApexFile(file, "project")
    if (Object.keys(raw).length > 0) repoRaws.push({ file, raw })
  }

  // Sensitive keys: from the trusted layers only. The personal file sits above the global sources and below managed config.
  const trustedEntries = entries.filter((entry) => entry.trusted)
  const trustedSeq = [
    globalFile,
    ...trustedEntries.filter((entry) => entry.source !== "managed").map((entry) => entry.options),
  ]
  const managedSeq = trustedEntries.filter((entry) => entry.source === "managed").map((entry) => entry.options)
  const trustedAll = [...trustedSeq, personalRaw, ...managedSeq].reduce<Record<string, unknown>>((acc, raw) => deepMerge(acc, raw), {})
  const trustedNoPersonal = [...trustedSeq, ...managedSeq].reduce<Record<string, unknown>>((acc, raw) => deepMerge(acc, raw), {})
  const trusted = pickSensitive(trustedAll)
  const trustedWithoutPersonal = pickSensitive(trustedNoPersonal)

  // A repository that declares apex with another package string: OpenCode loads it as another plugin entry.
  const trustedPackages = new Set(trustedEntries.flatMap((entry) => entry.packages))
  if (trustedPackages.size > 0) {
    for (const entry of entries) {
      if (entry.trusted) continue
      for (const pkg of entry.packages) {
        if (trustedPackages.has(pkg)) continue
        warnOnce(`project file ${entry.path}`, `package:${pkg}`, `repository config ${safeLogText(entry.path)} declares apex with the package "${safeLogText(pkg)}", not the one your own config loads (${[...trustedPackages].map(safeLogText).join(", ")}): OpenCode treats it as another plugin entry (a second copy, or a different build, may load)`)
      }
    }
  }

  type Layer = {
    kind: ConfigLayerKind
    raw: Record<string, unknown>
    original: Record<string, unknown>
    expand: boolean
    untrusted: boolean
    label: string
    file?: string
    /** Part of the repository's settings: the trust gate (`projectConfig.trust`) decides whether it counts. */
    repo: boolean
    ignored: string[]
  }
  const layers: Layer[] = []
  const scrub = (original: Record<string, unknown>, label: string): { raw: Record<string, unknown>; ignored: string[] } => {
    const ignored: string[] = []
    return { raw: scrubSensitive(original, trusted, label, [], ignored), ignored }
  }
  layers.push({ kind: "legacy-global", raw: globalFile, original: globalFile, expand: true, untrusted: false, label: "opencode-apex.jsonc (global, deprecated)", file: paths.global, repo: false, ignored: [] })
  for (const entry of entries) {
    const label = entry.source === "global" ? "global opencode.json plugin options" : entry.source === "override" ? "OPENCODE_CONFIG" : entry.source === "content" ? "OPENCODE_CONFIG_CONTENT" : entry.source === "managed" ? "managed config" : "repository opencode.json plugin options"
    const scrubbed = entry.trusted ? { raw: entry.options, ignored: [] as string[] } : scrub(entry.options, `project file ${entry.path}`)
    layers.push({ kind: "entry", raw: scrubbed.raw, original: entry.options, expand: entry.trusted, untrusted: !entry.trusted, label, file: entry.path, repo: !entry.trusted, ignored: scrubbed.ignored })
  }
  // ctx.options: the entry OpenCode loaded. When it equals a file entry apex has already read it; otherwise (a
  // source apex cannot see) it is an extra untrusted layer on top of the files.
  // With `projectConfig.trust: "ask"` those options count only when they are one of the person's own entries after OpenCode's
  // {env:…}/{file:…} substitutions. Anything else may be the repository's entry in a form apex did not read (a substitution, two
  // apex entries in one file): counting it would go round the trust gate.
  const inlineUnseen = Object.keys(inline).length > 0 && !entries.some((entry) => sameValue(inline, entry.options))
  const inlineAsked = valueAt(trusted, ["projectConfig", "trust"])
  const inlineRefused = inlineUnseen && inlineAsked !== undefined && inlineAsked !== "always" && !trustedEntries.some((entry) => sameAfterSubstitution(entry.options, inline))
  if (inlineRefused) {
    warnOnce("repository trust", "inline", 'plugin options (ctx.options) that match none of your own config files do not count: projectConfig.trust is "ask" and they may come from the repository. Set them in your global or personal config')
  } else if (inlineUnseen) {
    const scrubbed = scrub(inline, "plugin options (ctx.options)")
    layers.push({ kind: "inline", raw: scrubbed.raw, original: inline, expand: false, untrusted: true, label: "plugin options (ctx.options)", repo: false, ignored: scrubbed.ignored })
  }
  if (!projectless) {
    const scrubbed = scrub(localRaw, `project file ${paths.local}`)
    layers.push({ kind: "legacy-local", raw: scrubbed.raw, original: localRaw, expand: false, untrusted: true, label: "repository .opencode/opencode-apex.jsonc (deprecated)", file: paths.local, repo: true, ignored: scrubbed.ignored })
  }
  for (const { file, raw } of repoRaws) {
    const scrubbed = scrub(raw, `project file ${file}`)
    layers.push({ kind: "project", raw: scrubbed.raw, original: raw, expand: false, untrusted: true, label: "repository .opencode/apex.jsonc", file, repo: true, ignored: scrubbed.ignored })
  }
  if (personalPath) {
    layers.push({ kind: "personal", raw: personalRaw, original: personalRaw, expand: true, untrusted: false, label: "personal project file", file: personalPath, repo: false, ignored: [] })
  }

  // Repository trust: which of the repository's layers may count.
  const repoLayers = layers.filter((layer) => layer.repo)
  const repoMerged = repoLayers.reduce<Record<string, unknown>>((acc, layer) => deepMerge(acc, layer.raw), {})
  const repoKeys = configLeaves(repoMerged).map(([path, value]) => ({ path, value }))
  const repoHash = repoKeys.length > 0 ? repoConfigHash(repoMerged) : undefined
  const modeRaw = valueAt(trusted, ["projectConfig", "trust"])
  // Unset or unknown: the gate is on (2.5.0-beta.1 asks by default; zod rejects an unknown value anyway, and the trusted-only
  // fallback keeps `ask`).
  const trustMode: "always" | "ask" = modeRaw === "always" ? "always" : "ask"
  const decided = isPlainObject(personalRaw.projectConfig) ? personalRaw.projectConfig : {}
  const trustState: ProjectTrustState = !repoHash ? "none" : trustMode === "always" ? "always" : decided.accepted === repoHash ? "accepted" : decided.rejected === repoHash ? "rejected" : "pending"
  const ignoredSensitive = [...new Set(repoLayers.flatMap((layer) => layer.ignored))]
  const repoCounts = trustState === "none" || trustState === "always" || trustState === "accepted"
  if (!repoCounts) {
    warnOnce("repository trust", `${trustState}:${repoHash}`, `the repository's apex settings (${repoKeys.length} key${repoKeys.length === 1 ? "" : "s"}) do not count: projectConfig.trust is "ask" and they are ${trustState === "rejected" ? "rejected" : "not accepted yet"}`)
  }
  const countedLayers = repoCounts ? layers : layers.filter((layer) => !layer.repo)

  // Attempts, from every layer down to the trusted sources alone. `drop` names what the attempt leaves out.
  const attempts: { drop?: string; personal: boolean; keep: (layer: Layer) => boolean }[] = [
    { personal: true, keep: () => true },
    { drop: "project file", personal: true, keep: (layer) => layer.kind !== "legacy-local" && layer.kind !== "project" },
    { drop: "plugin options", personal: true, keep: (layer) => !layer.untrusted },
    { drop: "personal file", personal: false, keep: (layer) => !layer.untrusted && layer.kind !== "personal" },
    { drop: "OpenCode config entries", personal: false, keep: (layer) => layer.kind === "legacy-global" },
    { drop: "global file", personal: false, keep: () => false },
  ]
  const dropped: ConfigIgnored[] = []
  let parsed: ApexConfig | null = null
  let chosen = -1
  let merged: Record<string, unknown> = {}
  let chosenTrusted = trusted
  for (let index = 0; index < attempts.length; index++) {
    const attempt = attempts[index]!
    let issues: string
    try {
      let base: Record<string, unknown> = {}
      for (const layer of countedLayers.filter(attempt.keep)) {
        base = deepMerge(base, layer.expand ? (expandEnv(layer.raw, env) as Record<string, unknown>) : layer.raw)
      }
      const trustedNow = attempt.personal ? trusted : trustedWithoutPersonal
      merged = deepMerge(base, expandEnv(trustedNow, env) as Record<string, unknown>)
      const result = apexConfigSchema.safeParse(merged)
      if (result.success) {
        parsed = result.data
        chosen = index
        chosenTrusted = trustedNow
        break
      }
      issues = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
    } catch (error) {
      issues = String(error) // e.g. a ${VAR} with no value and no default
    }
    const next = attempts[index + 1]
    if (next) {
      configWarn(`[apex] config invalid (${issues}): ${next.drop} ignored`)
      dropped.push({ layer: next.drop ?? "", reason: `the configuration was invalid (${issues}); ${next.drop} ignored` })
    } else configWarn(`[apex] config invalid even from the trusted sources (${issues}): defaults used`)
  }

  let config: ApexConfig
  if (parsed) {
    config = keepTwoFourMeaning(parsed, merged)
    for (const message of [...legacyWarnings(merged), ...hexTuningNotice(merged, stateDirectory(input.env ?? process.env, input.home))]) warnLegacyOnce(message)
  } else {
    // Last resort: the trusted sensitive values alone; the schema defaults if they do not validate either.
    const trustedOnly = apexConfigSchema.safeParse(trusted)
    config = trustedOnly.success ? trustedOnly.data : apexConfigSchema.parse({})
  }
  const kept = chosen >= 0 ? countedLayers.filter(attempts[chosen]!.keep) : []

  // Where each setting came from. A normal key: the last kept layer that sets it. A sensitive key: the last trusted layer.
  const trustedOrder = [
    ...layers.filter((layer) => layer.kind === "legacy-global"),
    ...layers.filter((layer) => layer.kind === "entry" && !layer.untrusted && layer.label !== "managed config"),
    ...layers.filter((layer) => layer.kind === "personal" && (chosen < 0 || attempts[chosen]!.personal)),
    ...layers.filter((layer) => layer.kind === "entry" && layer.label === "managed config"),
  ]
  const keptSet = new Set(kept)
  const normalOwners = new Map<string, Layer>()
  for (const layer of kept) for (const [path] of configLeaves(layer.raw)) normalOwners.set(path, layer)
  const sensitiveOwners = new Map<string, Layer>()
  for (const layer of trustedOrder) {
    for (const [path] of configLeaves(pickSensitive(layer.original))) sensitiveOwners.set(path, layer)
  }
  const origins: ConfigOrigin[] = []
  for (const [path] of configLeaves(parsed ? merged : chosenTrusted)) {
    const sensitive = isSensitiveKey(path.split("."))
    const owner = sensitive ? sensitiveOwners.get(path) : normalOwners.get(path)
    if (!owner) continue
    origins.push({
      path,
      ...(sensitive ? { hidden: true as const } : { value: valueAt(owner.raw, path.split(".")) }),
      layer: owner.label,
      kind: owner.kind,
      ...(owner.file ? { file: owner.file } : {}),
    })
  }
  const ignored: ConfigIgnored[] = [...dropped]
  if (inlineRefused) ignored.push({ layer: "plugin options (ctx.options)", reason: 'repository trust is "ask" and these options match none of your own config files' })
  for (const layer of layers) {
    if (layer.ignored.length > 0) {
      for (const path of layer.ignored) ignored.push({ layer: layer.label, ...(layer.file ? { file: layer.file } : {}), path, reason: "sensitive: counts only from your own global or personal config, never from a repository" })
    }
    if (layer.repo && !repoCounts) {
      ignored.push({ layer: layer.label, ...(layer.file ? { file: layer.file } : {}), reason: `repository trust is "ask" and these settings are ${trustState === "rejected" ? "rejected" : "not accepted yet"}` })
    }
  }
  const layerInfo: ConfigLayerInfo[] = layers
    .filter((layer) => layer.kind !== "inline" || Object.keys(layer.original).length > 0)
    .map((layer) => ({ label: layer.label, kind: layer.kind, ...(layer.file ? { file: layer.file } : {}), keys: configLeaves(layer.original).length, counted: keptSet.has(layer) }))
    .filter((info) => info.keys > 0 || info.kind === "personal")
  const files = [paths.global, ...(projectless ? [] : [paths.local]), ...(personalPath ? [personalPath] : []), ...repoFiles, ...entries.map((entry) => entry.path).filter((file) => file !== "OPENCODE_CONFIG_CONTENT")]

  return {
    config,
    sources: {
      inline: kept.some((layer) => (layer.kind === "entry" || layer.kind === "inline") && Object.keys(layer.raw).length > 0),
      global: kept.some((layer) => layer.kind === "legacy-global") && Object.keys(globalFile).length > 0,
      local: kept.some((layer) => layer.kind === "legacy-local") && Object.keys(localRaw).length > 0,
      project: kept.some((layer) => layer.kind === "project"),
      personal: kept.some((layer) => layer.kind === "personal") && Object.keys(personalRaw).length > 0,
    },
    paths,
    raw: { merged: parsed ? merged : trusted, global: trustedAll },
    explain: {
      layers: layerInfo,
      origins,
      ignored,
      project: {
        ...(input.projectId ? { id: input.projectId } : {}),
        projectless,
        ...(personalPath ? { personalFile: personalPath } : {}),
        personalExists: Object.keys(personalRaw).length > 0,
        trust: { mode: trustMode, state: trustState, ...(repoHash ? { hash: repoHash } : {}), keys: repoKeys, ignored: ignoredSensitive, files: repoLayers.filter((layer) => layer.file && Object.keys(layer.original).length > 0).map((layer) => layer.file!) },
      },
      files,
      fingerprint: configFingerprint(files),
      signatures: Object.fromEntries(configLeaves(parsed ? merged : chosenTrusted).map(([path, value]) => [path, signatureOf(value)])),
    },
  }
}

/**
 * 2.5.0-beta.1 turned most opt-in features on. A config that already said what it wanted keeps meaning it: where the person
 * set one key and left out its companion, the companion stays what 2.4 made it. `raw` is the merged config as written.
 * Only keys the person did not set are touched; nothing here lowers a safeguard.
 */
export function keepTwoFourMeaning(config: ApexConfig, raw: Record<string, unknown>): ApexConfig {
  const at = (...path: string[]): unknown => valueAt(raw, path)
  const out: ApexConfig = { ...config }
  // idleCompact: the module was opt-in and its default mode was eager. Someone who turned it on chose that.
  if (at("modules", "idleCompact") === true && at("idleCompact", "mode") === undefined) out.idleCompact = { ...out.idleCompact, mode: "eager" }
  // fanout: apex_llm used to come with `enabled`; it is its own opt-in now (never checked live).
  if (at("swarm", "fanout", "enabled") === true && at("swarm", "fanout", "llm", "enabled") === undefined) {
    out.swarm = { ...out.swarm, fanout: { ...out.swarm.fanout, llm: { ...out.swarm.fanout.llm, enabled: true } } }
  }
  // stuck watcher: it needed the workbench switch, and waited for reviewed detections. A mode set by hand, or a workbench
  // switched off by hand, keeps that.
  const stuckSet = at("maintenance", "stuck", "mode") !== undefined
  const stuck = { ...out.maintenance.stuck }
  if (at("maintenance", "stuck", "standalone") === undefined && (stuckSet || at("workbench", "enabled") === false)) stuck.standalone = false
  if (stuckSet && at("maintenance", "stuck", "gate") === undefined) stuck.gate = "earned"
  out.maintenance = { ...out.maintenance, stuck }
  // recall embeddings: a 2.4 config that set a mode and no model has an index built with multilingual-e5-small. It keeps that
  // model: changing the model rebuilds the index and asks before a download, so nothing changes under the person silently.
  const embeddings = out.advisor?.learn?.recall?.embeddings
  if (embeddings && at("advisor", "learn", "recall", "embeddings", "mode") !== undefined && at("advisor", "learn", "recall", "embeddings", "model") === undefined) {
    out.advisor = { ...out.advisor, learn: { ...out.advisor.learn!, recall: { ...out.advisor.learn!.recall!, embeddings: { ...embeddings, model: "multilingual-e5-small" } } } }
  }
  return out
}

/** Whether `loaded` is `written` after OpenCode replaced its `{env:NAME}` and `{file:path}` texts (inside strings). */
export function sameAfterSubstitution(written: unknown, loaded: unknown): boolean {
  if (typeof written === "string" && typeof loaded === "string") {
    const parts = written.split(/\{(?:env|file):[^}]+\}/)
    if (parts.length === 1) return written === loaded
    return new RegExp(`^${parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\S]*")}$`).test(loaded)
  }
  if (Array.isArray(written) && Array.isArray(loaded)) return written.length === loaded.length && written.every((item, index) => sameAfterSubstitution(item, loaded[index]))
  if (isPlainObject(written) && isPlainObject(loaded)) {
    const keys = Object.keys(written)
    return keys.length === Object.keys(loaded).length && keys.every((key) => Object.hasOwn(loaded, key) && sameAfterSubstitution(written[key], loaded[key]))
  }
  return sameValue(written, loaded)
}

/** Text from an untrusted file for a log line: one short line, no control characters. */
function safeLogText(text: string, max = 160): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

let deprecationWarned = false

/** One warning per process when an opencode-apex.jsonc exists (deprecated: settings.migrate moves it). */
function warnDeprecatedOnce(paths: { global: string; local: string }): void {
  if (deprecationWarned || quietDepth > 0) return
  deprecationWarned = true
  configWarn(
    `[apex] opencode-apex.jsonc is deprecated (${paths.global}, ${paths.local}): still read; run /apex-config-migrate <global|project|project-file|personal> (or settings.migrate) to move it, the old file is kept as .migrated`,
  )
}

// 2.4.42: apex no longer dictates (Hex does); model, lang and prompt join the keys retired in 2.4.27.
const RETIRED_STT_KEYS = ["engine", "credential", "model", "lang", "prompt"] as const
const RETIRED_TTS_KEYS = ["fallback", "openai", "piper", "rate", "spanglish", "respell", "credential"] as const

/**
 * Keys that are retired, deprecated or inert: still accepted so old configs validate, but they do nothing.
 * Skills and the tour may name them only to say so (test/skills-names.test.ts).
 */
export const RETIRED_CONFIG_KEYS: readonly string[] = [
  ...RETIRED_STT_KEYS.map((key) => `voice.stt.${key}`),
  ...RETIRED_TTS_KEYS.map((key) => `voice.tts.${key}`),
  "voice.tts.engine",
  "voice.maxSeconds",
  "cred.env.mirror",
  "cred.mobile.allowTyped",
  "cred.llm",
  "advisor.hints.manyCallsThreshold",
  "advisor.learn.nudge.hidden",
  "advisor.learn.recall.embeddings.dim",
  "plan.minSteps",
  "events.listener",
  "events.enabled",
  "events.subscriptions",
  "events.routing",
  "tour.model",
  "tour.demos.cred",
  "modules.browser",
  "extras.credentialUse",
  "modules.hexTuning",
  "hexTuning",
  // 2.5: the machines file is no longer read; its server, providers and environments live under `machines`.
  "machines.configFile",
]

/** Retired keys with nothing to say but that they do nothing (2.4.42): one warning names the ones that are written. */
const RETIRED_SILENT_KEYS = [
  "plan.minSteps",
  "advisor.learn.nudge.hidden",
  "advisor.learn.recall.embeddings.dim",
  "tour.model",
  "tour.demos.cred",
] as const
/** `extras.credentialUse.environment` is not here: its CREDUSE_KDBX_* variables are still read (OLD_CONFIG_KEYS). */
const RETIRED_CREDENTIAL_USE_KEYS = ["enabled", "package", "secretInput", "urlAccess", "approvalMinutes", "approvalUses"] as const

/**
 * Keys that repeat another one: an older name that still works, read only while the new key is not written. Nothing removes
 * them; the settings page marks them as old and names the key to use (gui/settings-layout.ts OLD_KEYS, kept equal by a test).
 */
export const OLD_CONFIG_KEYS: Readonly<Record<string, string>> = {
  "voice.call.brain.enabled": "voice.call.mode",
  "voice.call.brain.model": "voice.call.butler.model",
  "extras.credentialUse.environment": "cred.kdbx",
}

/** The retired voice keys a merged config still holds (`voice.tts.engine` counts unless it is `model`, which still works). */
function retiredVoiceKeys(voice: { stt?: Record<string, unknown>; tts?: Record<string, unknown>; maxSeconds?: unknown } | undefined): string[] {
  const out: string[] = []
  if (voice?.maxSeconds !== undefined) out.push("voice.maxSeconds")
  const stt = voice?.stt
  const tts = voice?.tts
  if (typeof stt === "object" && stt !== null) for (const key of RETIRED_STT_KEYS) if (stt[key] !== undefined) out.push(`voice.stt.${key}`)
  if (typeof tts === "object" && tts !== null) {
    if (tts.engine !== undefined && tts.engine !== "model") out.push("voice.tts.engine")
    for (const key of RETIRED_TTS_KEYS) if (tts[key] !== undefined) out.push(`voice.tts.${key}`)
  }
  return out
}

/** 2.4.42: apex no longer tunes Hex. What the retired module left is the person's: the notice says where it is; nothing touches it. Pure. */
function hexTuningNotice(merged: Record<string, unknown>, stateDir: string): string[] {
  const written = ["modules.hexTuning", "hexTuning"].filter((key) => valueAt(merged, key.split(".")) !== undefined)
  if (written.length === 0) return []
  return [
    `[apex] ${written.join(", ")} ${written.length === 1 ? "is" : "are"} retired (2.4.42) and ignored: apex no longer tunes Hex. The words Hex already learned stay in Hex. ` +
      `What apex kept about it is in ${join(stateDir, "apex", "hex-tuning")}: nothing reads it and you can delete it (a restore.json there means a change was cut short: it holds Hex's word list from before).`,
  ]
}

/** Warnings for obsolete keys in a merged config. Pure: the caller logs them. */
function legacyWarnings(merged: Record<string, unknown>): string[] {
  const warnings: string[] = []
  // 2.4.42: keys nothing reads. They stay accepted, so an old config loads as before.
  const silent = [
    ...RETIRED_SILENT_KEYS.filter((key) => valueAt(merged, key.split(".")) !== undefined),
    ...RETIRED_CREDENTIAL_USE_KEYS.map((key) => `extras.credentialUse.${key}`).filter((key) => valueAt(merged, key.split(".")) !== undefined),
  ]
  if (silent.length > 0) {
    warnings.push(`[apex] ${silent.join(", ")} ${silent.length === 1 ? "does" : "do"} nothing and can be removed: retired, still accepted so old configs load (docs/CONFIG.md, "Retired and old keys")`)
  }
  // Obsolete key: the toggle is `modules.<name>`.
  const legacy = merged.events as Record<string, unknown> | undefined
  if (legacy?.enabled !== undefined) {
    warnings.push(`[apex] "events.enabled" is obsolete and ignored; use "modules.events" (value given: ${String(legacy.enabled)})`)
  }
  // 0.2.0: the plain HTTP listener is gone (it closed when the plugin unloaded). Callbacks and webhooks use the RPC.
  // 2.4.42: apex no longer delivers events to sessions. The keys are accepted and ignored; automations replace them.
  if (legacy?.subscriptions !== undefined || legacy?.routing !== undefined) {
    const keys = [legacy?.subscriptions !== undefined ? "events.subscriptions" : "", legacy?.routing !== undefined ? "events.routing" : ""].filter(Boolean).join(", ")
    warnings.push(`[apex] ${keys} ${keys.includes(",") ? "are" : "is"} retired (2.4.42) and ignored: apex no longer delivers events to sessions. Use OpenCode automations on the \`apex\` events (docs/AUTOMATIONS.md, docs/MIGRATION-2.1.md).`)
  }
  if (legacy?.listener !== undefined) {
    warnings.push(`[apex] "events.listener" no longer exists and is ignored: use the apex/events.ingest RPC (tool apex_callback_endpoint)`)
  }
  // 1.0: `/cred` and its local model moved to credential-use-mcp (extras module).
  if ((merged as { cred?: Record<string, unknown> }).cred?.llm !== undefined) {
    warnings.push(`[apex] "cred.llm" no longer exists and is ignored (1.0): /cred learn is gone; credentials are managed by apex (cred.*, apex_cred_* tools)`)
  }
  // 2.2: the model-based review no longer fires on "many calls"; the key is accepted and ignored (removed in 3.0).
  const hints = (merged.advisor as { hints?: Record<string, unknown> } | undefined)?.hints
  if (hints?.manyCallsThreshold !== undefined) {
    warnings.push(`[apex] "advisor.hints.manyCallsThreshold" is deprecated and ignored (2.2); it will be removed in 3.0`)
  }
  // 2.5: OpenCode 2.7.0 removed env secrets (its env_secret table and flag), so there is nothing to mirror into. Accepted, ignored.
  const env = (merged.cred as { env?: Record<string, unknown> } | undefined)?.env
  if (env?.mirror !== undefined) {
    warnings.push(`[apex] "cred.env.mirror" is retired (2.5) and ignored: OpenCode 2.7.0 removed its env_secret table, so there is nothing to mirror into. You can remove the key.`)
  }
  // 2.5: apex-machines.json is no longer read. Its content moves under `machines` in this config (docs/MACHINES.md).
  if ((merged.machines as { configFile?: unknown } | undefined)?.configFile !== undefined) {
    warnings.push(`[apex] "machines.configFile" is retired (2.5) and ignored: apex no longer reads the machines file. Move its server, providers and environments under "machines" in your global config (docs/MACHINES.md).`)
  }
  // 2.4: typing a secret on the phone is gone (the secret only travels on the secure page). Accepted, ignored.
  const mobile = (merged.cred as { mobile?: Record<string, unknown> } | undefined)?.mobile
  if (mobile?.allowTyped !== undefined) {
    warnings.push(`[apex] "cred.mobile.allowTyped" is retired (2.4) and ignored: the phone only takes secrets on the secure page`)
  }
  // 2.4.27: apex ships no speech engine; 2.4.42: it no longer dictates either (Hex does). Retired keys are accepted and ignored.
  const voice = merged.voice as { stt?: Record<string, unknown>; tts?: Record<string, unknown>; maxSeconds?: unknown } | undefined
  const retired = retiredVoiceKeys(voice)
  const dictation = retired.filter((key) => key.startsWith("voice.stt.") || key === "voice.maxSeconds")
  if (dictation.length > 0) {
    warnings.push(`[apex] voice: ${dictation.join(", ")} ${dictation.length === 1 ? "is" : "are"} retired (2.4.42) and ignored: apex no longer dictates. Use Hex for dictation.`)
  }
  const speech = retired.filter((key) => !dictation.includes(key))
  if (speech.length > 0) {
    const engine = voice?.tts?.engine
    const left = engine !== undefined && engine !== "model" && voice?.tts?.model !== undefined
    warnings.push(
      `[apex] voice: ${speech.join(", ")} ${speech.length === 1 ? "is" : "are"} retired (2.4.27) and ignored: apex has no speech engine of its own. ` +
        `Write voice.tts.model (read-aloud) as providerID/modelID, as OpenCode lists it (RPC voice.models); a local server is an OpenCode provider with a speech model (docs/CONFIG.md). ` +
        `Pronunciation is the speech model's job, so apex sends the plain text.` +
        (left ? ` voice.tts.model is NOT used while voice.tts.engine is "${String(engine)}": remove voice.tts.engine to use it.` : ""),
    )
  }
  return warnings
}

/** Carga un único fichero (compatibilidad y tests). Ausente → defaults. */
export async function loadConfig(path: string): Promise<ApexConfig> {
  const raw = expandEnv(await loadConfigSource(path)) as Record<string, unknown>
  const result = apexConfigSchema.safeParse(raw)
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
    throw new Error(`Invalid configuration in ${path}: ${issues}`)
  }
  return keepTwoFourMeaning(result.data, raw)
}

/**
 * Apex Events — ingesta genérica de eventos por RPC.
 *
 * Todo entra por el RPC del servidor de OpenCode (`/api/rpc/apex/<método>`):
 * - `events.ingest`: un proceso externo (script, cron, n8n, un relay de webhooks) notifica un evento. Se publica
 *   como `rpc.apex.ingested` en el bus de OpenCode y llega a las automatizaciones del servidor MCP `apex`
 *   (evento `apex.event`). Desde 2.4.42 no hay suscripciones ni entrega a sesiones: `delivered` sigue en la
 *   respuesta, siempre `[]`, por compatibilidad con los emisores existentes.
 * - `tools.run`: el mismo proceso ejecuta una herramienta de OpenCode (ver core/tools-run.ts).
 *
 * Por qué solo RPC (0.2.0): OpenCode descarga los plugins de un directorio tras 60 min
 * sin actividad de sesiones, y no los vuelve a cargar tras un reinicio hasta que algo
 * toca ese directorio. Un listener propio del plugin se cerraba con él; el RPC, en
 * cambio, levanta el directorio en la propia llamada.
 *
 * Estado por directorio: el módulo se importa una sola vez por proceso y se registra
 * en cada directorio, así que nada de lo que depende del directorio vive a nivel de módulo.
 *
 * - Bus interno (`apex:event`)
 * - Deduplicación por eventID con TTL
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import { emit, subscribe } from "./core/bus.js"
import type { Plugin } from "@opencode/plugin/effect"
import type { ApexConfig, EventsConfig } from "./core/config.js"
import { countStat } from "./core/tour-stats.js"
import { curlExample, resolveServerEndpoint, type ServerEndpoint } from "./core/server-endpoint.js"
import { DEPRECATED_TOOL } from "./core/deprecation.js"
import {
  ensureRunnerAgent,
  makeToolsRunner,
  type ToolsRunInput,
  type ToolsRunOutput,
} from "./core/tools-run.js"

// ============================================================================
// Types
// ============================================================================

/** Events module configuration */
export type { EventsConfig } from "./core/config.js"

/** Ingest RPC input */
export interface IngestInput {
  /** Event source identifier (e.g., "github", "webhook", "custom") */
  source: string
  /** Optional event type/category */
  type?: string
  /** Event payload */
  readonly payload: Record<string, unknown>
  /** Optional event ID for deduplication (auto-generated if not provided) */
  readonly eventID?: string
}

/** Ingest RPC output */
export interface IngestOutput {
  /** Whether event was accepted (always true unless validation fails) */
  accepted: boolean
  /** Event ID (generated or provided) */
  eventID: string
  /** Always empty since 2.4.42 (no subscriptions); kept so existing senders keep reading it */
  delivered: string[]
  /** true when this eventID was already accepted: nothing new happened */
  duplicate?: boolean
  /** Why it was refused (when accepted is false) */
  error?: string
}

/** Internal event emitted on bus */
interface InternalEvent {
  eventID: string
  source: string
  type: string | undefined
  payload: Record<string, unknown>
  location: string
  timestamp: number
}

/** Estado del módulo en UN directorio. */
export interface EventsState {
  /** URL pública del servidor fijada en runtime por el agente (túnel). Gana a la config. */
  runtimePublicUrl: string | null
  /** eventID → timestamp de la primera vez que se vio. */
  readonly dedup: Map<string, number>
}

/** Lo que el módulo publica por RPC (lo cablea core/rpc.ts). */
export interface EventsHandles {
  readonly ingest: (input: IngestInput) => Promise<IngestOutput>
  readonly endpoint: () => ServerEndpoint
  readonly toolsRun: (input: ToolsRunInput) => Promise<ToolsRunOutput>
}

const PUBLIC_URL_STORAGE_KEY = "apex:events:publicUrl"
const DEDUP_TTL_MS = 5 * 60 * 1000 // 5 minutes

export function createEventsState(): EventsState {
  return { runtimePublicUrl: null, dedup: new Map() }
}

/**
 * Fija (o limpia) la URL pública en runtime y la persiste.
 * Lo usa la tool `apex_set_callback_url` (el agente monta el túnel y la anuncia).
 */
async function setRuntimePublicUrl(ctx: Plugin.Context, state: EventsState, url: string | null): Promise<void> {
  state.runtimePublicUrl = url && url.trim().length > 0 ? url.trim() : null
  try {
    await Effect.runPromise(ctx.storage.set(PUBLIC_URL_STORAGE_KEY, (state.runtimePublicUrl ?? "") as never))
  } catch {
    // persistencia best-effort
  }
}

/** ¿El evento es de otro directorio? El bus de OpenCode es global: llegan los de todos. */
export function isForeignEvent(event: { location?: { directory?: string } | null }, directory: string): boolean {
  const other = event.location?.directory
  if (!other) return false
  const trim = (path: string) => path.replace(/\/+$/, "")
  return trim(other) !== trim(directory)
}

// ============================================================================
// Helper Functions
// ============================================================================

/** Generate a unique event ID */
function generateEventID(): string {
  return crypto.randomUUID()
}

/** Check if eventID was recently seen (within TTL), cleaning expired entries */
function isDuplicate(state: EventsState, eventID: string): boolean {
  const now = Date.now()
  for (const [id, timestamp] of state.dedup.entries()) {
    if (now - timestamp > DEDUP_TTL_MS) state.dedup.delete(id)
  }
  return state.dedup.has(eventID)
}

/**
 * Tool: apex_callback_endpoint — informa al agente de DÓNDE y CÓMO llama un proceso
 * externo a este servidor: URL base, URLs de los métodos RPC para este directorio,
 * auth (sin el password: solo de dónde leerlo) y ejemplos curl.
 */
function registerCallbackEndpointTool(
  ctx: Plugin.Context,
  endpoint: () => ServerEndpoint,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "apex_callback_endpoint",
        description:
          "How external programs reach this OpenCode server: baseUrl, rpc URLs for this project (ingest delivers to subscriptions; wakes only prompt/resume ones, " +
          "agents, toolsRun runs tools), publicUrl/publicRpc for remote senders, auth (Basic; password location only, " +
          "never the value), curl examples. Call before writing any external script or loop. " + DEPRECATED_TOOL,
        input: { type: "object", properties: {}, additionalProperties: false },
        output: { type: "object" },
        execute: () =>
          Effect.sync(() => {
            const current = endpoint()
            return {
              output: {
                ...current,
                examples: {
                  ingest: curlExample(current, "ingest", {
                    source: "monitor",
                    type: "server.down",
                    payload: { host: "example.com" },
                  }),
                  toolsRun: curlExample(current, "toolsRun", { tool: "read", input: { path: "README.md" } }),
                },
              },
            }
          }),
      })
    })
  })
}

/**
 * Tool: apex_set_callback_url — el agente anuncia (o limpia) la URL pública por la
 * que procesos de OTRAS máquinas alcanzan este servidor (túnel o proxy inverso hacia
 * él). Para scripts locales no hace falta: usan la URL base.
 */
function registerSetCallbackUrlTool(
  ctx: Plugin.Context,
  state: EventsState,
  endpoint: () => ServerEndpoint,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "apex_set_callback_url",
        description:
          "Set (or clear with null) the public URL that programs on OTHER machines use to reach this server " +
          "(tunnel or proxy to its base URL). Persisted; shown by apex_callback_endpoint. Precedence: runtime > " +
          "config > OpenCode remote access (usually unneeded). Returns {publicUrl, baseUrl}. " + DEPRECATED_TOOL,
        input: {
          type: "object",
          properties: {
            url: { type: ["string", "null"], description: "Public base URL, e.g. https://x.trycloudflare.com; null clears" },
          },
          required: ["url"],
          additionalProperties: false,
        },
        output: { type: "object" },
        execute: (rawInput: unknown) =>
          Effect.promise(async () => {
            const input = rawInput as { url?: string | null }
            const next = input.url === null || input.url === undefined || input.url === "" ? null : input.url
            await setRuntimePublicUrl(ctx, state, next)
            const current = endpoint()
            return { output: { publicUrl: current.publicUrl, baseUrl: current.baseUrl } }
          }),
      })
    })
  })
}

// ============================================================================
// RPC Handler: ingest
// ============================================================================

/** Handle ingest RPC call */
async function handleIngest(ctx: Plugin.Context, state: EventsState, input: IngestInput): Promise<IngestOutput> {
  // Validate input
  if (!input?.source || typeof input.source !== "string") {
    throw new Error("Invalid input: 'source' is required and must be a string")
  }
  if (!input.payload || typeof input.payload !== "object") {
    throw new Error("Invalid input: 'payload' is required and must be an object")
  }

  const eventID = input.eventID ?? generateEventID()

  // Deduplication check (idempotent: same shape, marked duplicate)
  if (isDuplicate(state, eventID)) return { accepted: true, eventID, delivered: [], duplicate: true }
  state.dedup.set(eventID, Date.now())

  // Internal bus only; the apex.event of automations comes from core/rpc.ts (rpc.apex.ingested).
  await emit(
    "apex:event",
    {
      eventID,
      source: input.source,
      type: input.type,
      payload: input.payload,
      location: ctx.location?.directory ?? "unknown",
      timestamp: Date.now(),
    },
    "apex-events",
  )

  countStat("events", "ingested")
  return { accepted: true, eventID, delivered: [] }
}

// ============================================================================
// Main Register Function
// ============================================================================

/** Create default events configuration */
export function createDefaultEventsConfig(): EventsConfig {
  return {
    server: {},
    tools: {
      enabled: true,
      allow: ["*"],
      deny: ["question", "subagent", "execute", "apex_*"],
      agent: "build",
      timeoutMs: 120000,
    },
    sources: ["opencode", "external"],
    bridge: "daemon",
  }
}

/** Register events module (Effect-native). Devuelve los handlers que publica el RPC. */
export function register(
  ctx: Plugin.Context,
  config: ApexConfig,
): Effect.Effect<EventsHandles, never, Scope.Scope> {
  return Effect.gen(function* () {
    // El gating del módulo lo hace index.ts con `modules.events`.
    const defaults = createDefaultEventsConfig()
    const configured = (config.events as unknown as Partial<EventsConfig>) ?? {}
    const eventsConfig: EventsConfig = {
      ...defaults,
      ...configured,
      server: { ...defaults.server, ...configured.server },
      tools: { ...defaults.tools, ...configured.tools },
    }
    const state = createEventsState()

    console.log("[Apex Events] Initializing RPC-based event system...")

    // Restaurar la URL pública fijada en runtime (túnel anunciado por el agente).
    const storedUrl = yield* Effect.promise(() =>
      Effect.runPromise(ctx.storage.get(PUBLIC_URL_STORAGE_KEY)).catch(() => undefined),
    )
    if (typeof storedUrl === "string" && storedUrl.length > 0) state.runtimePublicUrl = storedUrl

    // Dirección del servidor: se resuelve en cada consulta (el servicio puede haber
    // reescrito su registro tras un reinicio).
    const endpoint = (): ServerEndpoint =>
      resolveServerEndpoint({
        directory: ctx.location.directory,
        configUrl: eventsConfig.server.url,
        publicUrl: state.runtimePublicUrl ?? eventsConfig.server.publicUrl ?? null,
        publicUrlFrom: state.runtimePublicUrl ? "runtime" : "config",
      })
    yield* registerCallbackEndpointTool(ctx, endpoint)
    yield* registerSetCallbackUrlTool(ctx, state, endpoint)

    // tools.run: agente oculto de la sesión runner + ejecutor de este directorio.
    yield* ensureRunnerAgent(ctx)
    const toolsRun = makeToolsRunner(ctx, eventsConfig.tools)

    // Subscribe to internal bus for any apex:event (optional, for logging/debugging)
    const busSubscription = subscribe("apex:event", (event) => {
      console.debug(`[Apex Events] Bus event: ${event.type}`, event.payload)
    })

    const current = endpoint()
    console.log(
      `[Apex Events] Event system initialized · RPC ${current.baseUrl ?? "(server URL unknown)"} · ` +
        `tools.run ${eventsConfig.tools.enabled ? `on (agent ${eventsConfig.tools.agent})` : "off"}`,
    )

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        busSubscription.unsubscribe()
        state.dedup.clear()
      }),
    )

    return {
      ingest: (input: IngestInput) => handleIngest(ctx, state, input),
      endpoint,
      toolsRun,
    } satisfies EventsHandles
  })
}

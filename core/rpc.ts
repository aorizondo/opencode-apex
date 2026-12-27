/**
 * Core RPC module for opencode-apex (Effect-native).
 * Registers the "apex" RPC namespace: `POST /api/rpc/apex/<method>?location[directory]=<dir>`.
 *
 * OpenCode registra los RPC por `definition.id` (antes de 0.2.0 apex declaraba `name`
 * y su RPC quedaba registrado sin nombre: `rpc.unavailable`). Cada directorio registra
 * el suyo, con los handlers de ESE directorio: nada sale de variables de módulo.
 *
 * La llamada RPC espera a que los plugins del directorio estén activos (y lo levanta
 * si OpenCode lo había descargado por inactividad), así que es una entrada fiable
 * para procesos externos de larga duración.
 */

import { Effect, Schema } from "effect"
import { emit as busEmit } from "./bus.js"
import type { EventsHandles, IngestInput, IngestOutput } from "../events.js"
import type { ServerEndpoint } from "./server-endpoint.js"
import type { ToolsRunInput } from "./tools-run.js"
import { redactHandler } from "../redact.js"
import { redactEvents, type EventItem } from "./event-privacy.js"
import { fixedLanguage, parseLanguageReport, reportLanguage } from "./language.js"
import { LANGUAGE_INPUT } from "../rpc-ui.js"

const ANY = { type: "object", additionalProperties: true } as const

/** Contrato del namespace "apex" (JSON Schema, igual que las tools). */
export const APEX_RPC_DEFINITION = {
  id: "apex",
  methods: {
    /** Salud: `{ pong, timestamp }`. */
    ping: { input: ANY, output: ANY },
    /** `{ modules, version, uptimeMs, endpoint }`. */
    status: { input: ANY, output: ANY },
    /** `{ text, mode? }` → `{ redacted, findings }`. */
    "redact.process": {
      input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: true },
      output: ANY,
    },
    /** `{ source, type?, payload, eventID? }` → `{ accepted, eventID, delivered }`. */
    "events.ingest": {
      input: {
        type: "object",
        properties: {
          source: { type: "string" },
          type: { type: "string" },
          payload: { type: "object" },
          eventID: { type: "string" },
        },
        required: ["source", "payload"],
        additionalProperties: true,
      },
      output: ANY,
    },
    /** `{ tool, input?, agent?, timeoutMs? }` → `{ ok, tool, output?, content?, error?, durationMs }`. */
    "tools.run": {
      input: {
        type: "object",
        properties: {
          tool: { type: "string" },
          input: { type: "object" },
          agent: { type: "string" },
          timeoutMs: { type: "number" },
        },
        required: ["tool"],
        additionalProperties: true,
      },
      output: ANY,
    },
    /** A window or terminal says its interface language (core/language.ts): `{ client, instance, locale, sessionID?, activeAt }` → `{ status, language? }`. */
    "ui.language": { input: LANGUAGE_INPUT, output: ANY },
    /** Dónde y cómo llamar a este servidor (lo mismo que la tool apex_callback_endpoint). */
    "server.info": { input: ANY, output: ANY },
    /**
     * `{ events: [{ id, type, data }] }` → `{ events: [{ id, data, truncated }] }`: suelta, redacta y acota
     * lo que el servidor MCP `apex` (mcp/) reenvía a las automations. Solo lo llama esa child, en su proyecto.
     */
    redact: {
      input: {
        type: "object",
        properties: { events: { type: "array", items: { type: "object", additionalProperties: true } } },
        required: ["events"],
        additionalProperties: true,
      },
      output: ANY,
    },
  },
  events: {
    "config.changed": { schema: ANY },
    /** Un events.ingest aceptado: lo sirve el feed de OpenCode como `rpc.apex.ingested` (mcp/apex-events.ts). */
    ingested: { schema: Schema.Record(Schema.String, Schema.Unknown) },
  },
} as const

export interface CentralRpcInput {
  readonly version: string
  readonly modules: Record<string, { enabled: boolean }>
  /** null si el módulo events está desactivado. */
  readonly events: EventsHandles | null
}

/**
 * Register the central "apex" RPC namespace (Effect-native).
 */
export function registerCentralRpc(
  ctx: { rpc: import("@opencode/plugin/effect").Plugin.Context["rpc"] },
  input: CentralRpcInput,
): Effect.Effect<void, never, import("effect").Scope.Scope> {
  return Effect.gen(function* () {
    const startedAt = Date.now()
    const { modules, events } = input
    const eventsOff = "the events module is disabled (modules.events=false)"
    const endpoint = (): ServerEndpoint | null => events?.endpoint() ?? null

    const apexRpc = yield* ctx.rpc.register(APEX_RPC_DEFINITION as never, {
      ping: (rpcInput: { payload?: string }) =>
        Effect.succeed({ pong: rpcInput?.payload ?? "pong", timestamp: Date.now() }),
      status: () =>
        Effect.sync(() => ({
          modules: Object.fromEntries(Object.entries(modules).map(([name, module]) => [name, module?.enabled === true])),
          version: input.version,
          uptimeMs: Date.now() - startedAt,
          endpoint: endpoint(),
        })),
      "ui.language": (rpcInput: unknown) =>
        Effect.sync(() => {
          const report = parseLanguageReport(rpcInput)
          if ("error" in report) return { error: report.error }
          reportLanguage(report)
          const fixed = fixedLanguage(ctx)
          return { status: "ok", ...(fixed ? { language: fixed } : {}) }
        }),
      "server.info": () => Effect.sync(() => endpoint() ?? { error: eventsOff }),
      "redact.process": (rpcInput: { text: string; mode?: "strict" | "warn" }) =>
        redactHandler
          ? Effect.sync(() => redactHandler!(rpcInput))
          : Effect.succeed({ redacted: rpcInput.text, findings: [] }),
      // Una entrada inválida vuelve como `error` legible, no como fallo interno opaco.
      "events.ingest": (rpcInput: IngestInput) =>
        events
          ? Effect.promise(() =>
              events.ingest(rpcInput).catch((error: unknown) => ({
                accepted: false,
                eventID: "",
                delivered: [],
                error: error instanceof Error ? error.message : String(error),
              })),
            ).pipe(
              // Un evento nuevo (no duplicado) va también al feed de OpenCode, para las automations del servidor MCP `apex`.
              Effect.tap((output: IngestOutput) =>
                output.accepted && output.duplicate !== true && !output.error
                  ? announceIngested(output.eventID, rpcInput)
                  : Effect.void,
              ),
            )
          : Effect.succeed({ accepted: false, eventID: "", delivered: [], error: eventsOff }),
      // Redacción para el servidor MCP `apex` (mcp/events-core.ts): el motor vive aquí, en el proceso.
      redact: (rpcInput: { events?: EventItem[] }) =>
        Effect.sync(() =>
          redactHandler
            ? { events: redactEvents(rpcInput?.events ?? [], (text) => redactHandler!({ text }).redacted) }
            : { events: [], error: "the redact module is off (modules.redact): events are not delivered" },
        ),
      "tools.run": (rpcInput: ToolsRunInput) =>
        events
          ? Effect.promise(() => events.toolsRun(rpcInput))
          : Effect.succeed({ ok: false, tool: rpcInput?.tool ?? "", error: eventsOff, durationMs: 0 }),
    } as never)

    // Emit a config.changed event on the bus for subscribers
    busEmit("config.changed", { modules }, "apex-rpc")

    const announceIngested = (eventID: string, input: IngestInput) =>
      (apexRpc.events.emit as unknown as (name: string, data: Record<string, unknown>) => Effect.Effect<unknown, unknown>)(
        "ingested",
        { id: eventID, source: input.source, ...(input.type ? { type: input.type } : {}), payload: input.payload, receivedAt: new Date().toISOString() },
      ).pipe(Effect.catch(() => Effect.void))
  }) as Effect.Effect<void, never, import("effect").Scope.Scope>
}

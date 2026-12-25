/**
 * Apex Agent request: aplica `agents.<nombre>.request` de la config de OpenCode, que el esquema
 * acepta pero OpenCode 2.x no envía (issue anomalyco/opencode#49550; arreglo en el PR #68039).
 * Parche temporal (`modules.agentRequest`, encendido desde la 2.5; inerte si ningún agente define `request`): se retira cuando OpenCode lo envíe solo.
 *
 * - `headers` → hook `model.request`. No pisa las cabeceras que OpenCode pone para la sesión
 *   (`x-opencode-session-id`…), comparadas sin mayúsculas, igual que el PR.
 * - `body` → hook `http.request`: se fusiona con el JSON de la petición (objetos por clave; lo
 *   demás sustituye). `temperature` y `top_p` se omiten si el modelo declara que no admite
 *   temperatura (`capabilities.temperature: false`): las configs V1 migran ahí la temperatura del
 *   agente, y un proveedor que no la admite rechazaría la petición.
 *
 * Lee el agente ya resuelto (`ctx.agent.get`): vale para agentes de opencode.json, de Markdown y
 * los integrados que la config amplía, y sigue los cambios al recargar. Aplicarlo dos veces da lo
 * mismo, así que no rompe nada si OpenCode empieza a enviarlo.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type JsonObject = { [key: string]: Json }

export interface AgentRequestOverlay {
  readonly headers: Record<string, string>
  readonly body: JsonObject
}

/** Claves de muestreo que un modelo sin temperatura no acepta. */
const SAMPLING_KEYS = ["temperature", "top_p"] as const
/** Cuánto se fía del catálogo de modelos antes de volver a pedirlo. */
const MODEL_CACHE_MS = 60_000

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value)

/** Fusiona `overlay` sobre `base`: los objetos por clave, cualquier otro valor sustituye. */
export function mergeBody(base: JsonObject, overlay: JsonObject): JsonObject {
  const out: JsonObject = { ...base }
  for (const [key, value] of Object.entries(overlay)) {
    const current = out[key]
    out[key] = isObject(current) && isObject(value) ? mergeBody(current, value) : value
  }
  return out
}

/** Cabeceras del agente que no chocan con las que ya trae la petición (las de la sesión ganan). */
export function headersToAdd(existing: Record<string, string>, agent: Record<string, string>): Record<string, string> {
  const taken = new Set(Object.keys(existing).map((name) => name.toLowerCase()))
  return Object.fromEntries(Object.entries(agent).filter(([name]) => !taken.has(name.toLowerCase())))
}

/** El body del agente sin `temperature`/`top_p` cuando el modelo no admite temperatura. */
export function bodyForModel(body: JsonObject, supportsTemperature: boolean | undefined): JsonObject {
  if (supportsTemperature !== false) return body
  return Object.fromEntries(Object.entries(body).filter(([key]) => !(SAMPLING_KEYS as readonly string[]).includes(key)))
}

export function register(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const overlayOf = (agentID: string): Effect.Effect<AgentRequestOverlay | null> =>
      ctx.agent.get({ agentID: agentID as never }).pipe(
        Effect.map(({ data }) => {
          const request = (data as { request?: Partial<AgentRequestOverlay> }).request
          const headers = request?.headers ?? {}
          const body = request?.body ?? {}
          return Object.keys(headers).length + Object.keys(body).length > 0 ? { headers, body } : null
        }),
        Effect.catch(() => Effect.succeed(null)),
      )

    // capabilities.temperature por "proveedor/modelo", del catálogo de OpenCode.
    let catalog = new Map<string, boolean | undefined>()
    let loadedAt = 0
    const supportsTemperature = (model: { providerID: string; id: string }): Effect.Effect<boolean | undefined> =>
      Effect.gen(function* () {
        const key = `${model.providerID}/${model.id}`
        if (Date.now() - loadedAt > MODEL_CACHE_MS || !catalog.has(key)) {
          const listed = yield* ctx.model.list().pipe(Effect.catch(() => Effect.succeed(null)))
          if (listed) {
            catalog = new Map(
              listed.data.map((info) => {
                const entry = info as { providerID: string; id: string; capabilities?: { temperature?: boolean } }
                return [`${entry.providerID}/${entry.id}`, entry.capabilities?.temperature] as const
              }),
            )
            loadedAt = Date.now()
          }
        }
        return catalog.get(key)
      })

    yield* ctx.session.hook("model.request", (event) =>
      overlayOf(event.agent).pipe(
        Effect.map((overlay) => {
          if (overlay) Object.assign(event.headers, headersToAdd(event.headers, overlay.headers))
        }),
      ),
    )

    yield* ctx.session.hook("http.request", (event) =>
      Effect.gen(function* () {
        const overlay = yield* overlayOf(event.agent)
        if (!overlay || Object.keys(overlay.body).length === 0) return
        if (!(event.request.headers.get("content-type") ?? "").includes("json")) return
        const body = bodyForModel(overlay.body, yield* supportsTemperature(event.model))
        if (Object.keys(body).length === 0) return
        const replaced = yield* Effect.promise(async () => {
          let parsed: unknown
          try {
            parsed = JSON.parse(await event.request.clone().text())
          } catch {
            return null
          }
          if (!isObject(parsed)) return null
          const headers = new Headers(event.request.headers)
          headers.delete("content-length")
          return new Request(event.request, { body: JSON.stringify(mergeBody(parsed, body)), headers })
        })
        if (replaced) event.request = replaced
      }),
    )
  })
}

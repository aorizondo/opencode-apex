/**
 * Agentes ocultos de apex (`apex-librarian`, `apex-advisor`): decisiones de permiso y modo de herramientas.
 *
 * 1. Hook `permission.evaluate` (`registerHiddenAgentAsks`): una sesión oculta no tiene quién conteste
 *    un `ask`, así que apex decide TODO `ask` de estos agentes: allow si cae en su allowlist, deny si no.
 *    Un `allow` (del usuario o de apex) no se toca; un `deny` nunca llega aquí. Cada decisión se registra.
 *    Va después del guard (su veredicto manda) y antes del advisor (que no juzga estos `ask`).
 *
 * 2. Modo de herramientas por agente (`ToolsetMode`):
 *    - `strip` (por defecto, lo más barato): `*` deny y las allows de apex. Las herramientas nativas
 *      que no están en las allows salen del toolset.
 *    - `zen-safe`: `*` deny, cada herramienta nativa como `ask` (core/native-tools.ts) y luego las allows.
 *      Ninguna herramienta nativa queda denegada en config (el «trampa Zen» de docs/GUARD.md). El hook
 *      decide cada `ask`. Se usa cuando el modelo EFECTIVO es un modelo gratis de OpenCode Zen.
 *    El modo se decide en `syncHiddenAgent`, al asegurar la sesión (después del arranque y del merge
 *    nativo): lee el modelo con `ctx.agent.get` y llama a `ctx.agent.reload()` solo si el modo cambia.
 */

import { Effect, Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { pluginLog } from "./plugin-log.js"
import { nativeDrift } from "./native-tools.js"

export type ToolsetMode = "strip" | "zen-safe"

export interface ApexRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

/** Lo que apex deja pasar a un agente oculto cuando llega un `ask`. Sin `resource`: cualquier recurso. */
export interface HiddenAllow {
  readonly action: string
  /** Cada recurso pedido debe cumplirlo (y debe haber al menos uno). */
  readonly resource?: (resource: string) => boolean
}

export interface HiddenAgentSpec {
  readonly agentID: string
  readonly allow: readonly HiddenAllow[]
  /** Reglas de apex del agente en cada modo. Las del usuario se añaden después (OpenCode). */
  readonly rules: (mode: ToolsetMode) => readonly ApexRule[]
  /** Guarda el prompt EFECTIVO leído con `ctx.agent.get`, para la huella de sus sesiones. */
  readonly recordPrompt: (system: string) => void
  /** Scope del plugin (capturado al asegurar el agente): el transform de permisos vive ahí. */
  readonly scope: Scope.Scope
}

const SPECS_KEY = Symbol.for("apex.hidden.specs.v1")
const MODES_KEY = Symbol.for("apex.hidden.modes.v1")
const DRIFT_KEY = Symbol.for("apex.hidden.drift.v1")

type Holder = Record<symbol, unknown>
const specs = (): Map<string, HiddenAgentSpec> => {
  const holder = globalThis as unknown as Holder
  return (holder[SPECS_KEY] ??= new Map()) as Map<string, HiddenAgentSpec>
}
const modes = (): Map<string, ToolsetMode> => {
  const holder = globalThis as unknown as Holder
  return (holder[MODES_KEY] ??= new Map()) as Map<string, ToolsetMode>
}

/** Registra (o reemplaza) el agente oculto: lo llaman `ensureLibrarianAgent` y `ensureAdvisorAgent`. */
export function registerHiddenSpec(spec: HiddenAgentSpec): void {
  specs().set(spec.agentID, spec)
}

/** Modo vigente del agente (por defecto `strip`). */
export function currentToolsetMode(agentID: string): ToolsetMode {
  return modes().get(agentID) ?? "strip"
}

/** Decisión pura: allow si alguna allow de apex cubre la acción y sus recursos; deny si no. */
export function decideHiddenAsk(
  allow: readonly HiddenAllow[],
  action: string,
  resources: readonly string[],
): { readonly effect: "allow" | "deny"; readonly reason: string } {
  const hit = allow.find(
    (rule) => rule.action === action && (!rule.resource || (resources.length > 0 && resources.every((resource) => rule.resource!(resource)))),
  )
  if (hit) return { effect: "allow", reason: `apex allowlist (${action})` }
  return { effect: "deny", reason: `${action} is not in this hidden agent's apex allowlist` }
}

/** Evento de `permission.evaluate` que usa este módulo. */
export interface HiddenEvaluation {
  readonly agent?: string
  readonly action: string
  readonly resources?: readonly string[]
  effect: "allow" | "deny" | "ask"
}

/**
 * Resuelve un `ask` de un agente oculto registrado. Devuelve true si lo tocó. Nunca cambia un allow
 * ni un deny, ni un ask de agentes que no son ocultos de apex.
 */
export function applyHiddenAsk(event: HiddenEvaluation): boolean {
  if (event.effect !== "ask" || !event.agent) return false
  const spec = specs().get(event.agent)
  if (!spec) return false
  const resources = event.resources ?? []
  const verdict = decideHiddenAsk(spec.allow, event.action, resources)
  event.effect = verdict.effect
  pluginLog("info", `[apex.hidden] ${event.agent} ${event.action} ${verdict.effect}: ${verdict.reason}`)
  return true
}

/** Hook `permission.evaluate` de los agentes ocultos. Va antes del advisor (advisor.ts). */
export function registerHiddenAgentAsks(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    // Envuelto como en guard.ts: un fallo aquí no debe cortar los hooks de detrás.
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.sync(() => {
        try {
          applyHiddenAsk(event as unknown as HiddenEvaluation)
        } catch (error) {
          console.error(`[apex.hidden] evaluation failed, left as it was: ${String(error)}`)
        }
      }),
    )
  })
}

/** Un modelo de OpenCode Zen sin coste: el proveedor `opencode` y precio de entrada y salida 0. */
export function isFreeZenModel(ref: string, costIn: number | undefined, costOut: number | undefined): boolean {
  return ref.startsWith("opencode/") && costIn === 0 && costOut === 0
}

interface ListedModel {
  readonly providerID: string
  readonly id: string
  readonly cost?: { input?: number; output?: number } | readonly { input?: number; output?: number }[]
}

/**
 * Modo para el modelo efectivo: `zen-safe` solo si es gratis en OpenCode Zen; sin modelo, sin catálogo
 * o sin precio conocido, `strip`. Lee el precio igual que `toCard` de swarm.ts (primer elemento si es lista).
 */
export function toolsetModeFor(model: { providerID: string; id: string } | undefined, listed: readonly ListedModel[]): ToolsetMode {
  if (!model) return "strip"
  const info = listed.find((entry) => entry.providerID === model.providerID && entry.id === model.id)
  if (!info) return "strip"
  const cost = Array.isArray(info.cost) ? info.cost[0] : (info.cost as { input?: number; output?: number } | undefined)
  return isFreeZenModel(`${info.providerID}/${info.id}`, cost?.input, cost?.output) ? "zen-safe" : "strip"
}

/**
 * Lee el agente EFECTIVO (con el merge nativo), guarda su prompt para la huella, decide el modo por
 * su modelo efectivo y, solo si cambia, reescribe sus permisos y llama a `ctx.agent.reload()`.
 */
export function syncHiddenAgent(ctx: Plugin.Context, agentID: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    const spec = specs().get(agentID)
    if (!spec) return
    const got = yield* ctx.agent.get({ agentID: agentID as never }).pipe(Effect.catch(() => Effect.succeed(null)))
    if (!got) return
    const data = got.data as { system?: unknown; model?: { providerID: string; id: string } }
    if (typeof data.system === "string" && data.system.length > 0) spec.recordPrompt(data.system)

    const listed = yield* ctx.model.list().pipe(Effect.catch(() => Effect.succeed(null)))
    const mode = toolsetModeFor(data.model, (listed?.data ?? []) as unknown as ListedModel[])

    const holder = globalThis as unknown as Holder
    if (!holder[DRIFT_KEY]) {
      holder[DRIFT_KEY] = true
      const tools = yield* ctx.tool.list().pipe(Effect.catch(() => Effect.succeed(null)))
      if (tools) {
        const drift = nativeDrift(tools.map((tool) => tool.id))
        if (drift.missingFromOpenCode.length > 0) {
          pluginLog("warn", `[apex.hidden] native tools in core/native-tools.ts not listed by OpenCode: ${drift.missingFromOpenCode.join(", ")}`)
        }
      }
    }

    if (mode === currentToolsetMode(agentID)) return
    modes().set(agentID, mode)
    yield* ctx.agent
      .transform((editor) => {
        editor.update(agentID, (agent) => {
          agent.permissions = spec.rules(mode) as never
        })
      })
      .pipe(Effect.provideService(Scope.Scope, spec.scope))
    yield* ctx.agent.reload()
    pluginLog("info", `[apex.hidden] ${agentID} toolset ${mode} (effective model ${data.model ? `${data.model.providerID}/${data.model.id}` : "none"})`)
  })
}

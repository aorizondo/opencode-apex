/**
 * Agentes ocultos de apex (`apex-librarian`, `apex-advisor`): decisiones de permiso y modo de herramientas.
 *
 * 1. Hook `permission.evaluate` (`registerHiddenAgentAsks`): una sesión oculta no tiene quién conteste
 *    un `ask`, así que apex decide TODO `ask` de estos agentes: allow si cae en su allowlist, deny si no.
 *    Un `ask` forzado por una regla explícita del guard (core/forced-ask.ts) siempre es deny.
 *    Un `allow` (del usuario o de apex) no se toca; un `deny` nunca llega aquí. Cada decisión se registra.
 *    Va después del guard (su veredicto manda) y antes del advisor (que no juzga estos `ask`).
 *
 * 2. Modo de herramientas por agente (`ToolsetMode`):
 *    - `strip` (por defecto, lo más barato): `*` deny y las allows de apex. Las herramientas nativas
 *      que no están en las allows salen del toolset.
 *    - `zen-safe`: `*` deny, cada herramienta nativa como `ask` (core/native-tools.ts) y luego las allows.
 *      Ninguna herramienta nativa queda denegada en config (el «trampa Zen» de docs/GUARD.md). El hook
 *      decide cada `ask`. Se usa cuando algún modelo en el que corre una sesión oculta es gratis de Zen.
 *    El modo sale del modelo en el que corre cada sesión: las del advisor cambian con `switchModel`
 *    (`noteHiddenSessionModel`, ANTES de cambiar); el bibliotecario no cambia de modelo, así que usa el
 *    modelo efectivo de su agente (`ctx.agent.get`, leído una vez por instancia). Un cambio de modo
 *    reescribe los permisos (los transform de ensure leen `currentToolsetMode`) y llama a `ctx.agent.reload()`
 *    una vez por instancia.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { pluginLog } from "./plugin-log.js"
import { nativeDrift } from "./native-tools.js"
import { isForcedAsk } from "./forced-ask.js"
import { singleFlight } from "./single-flight.js"
import { effectivePrompt } from "./agent-append.js"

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
}

const SPECS_KEY = Symbol.for("apex.hidden.specs.v1")
const MODES_KEY = Symbol.for("apex.hidden.modes.v1")
const SESSIONS_KEY = Symbol.for("apex.hidden.sessions.v1")
const DRIFT_KEY = Symbol.for("apex.hidden.drift.v1")

type Holder = Record<symbol, unknown>
const holder = (): Holder => globalThis as unknown as Holder
const specs = (): Map<string, HiddenAgentSpec> => (holder()[SPECS_KEY] ??= new Map()) as Map<string, HiddenAgentSpec>
const modes = (): Map<string, ToolsetMode> => (holder()[MODES_KEY] ??= new Map()) as Map<string, ToolsetMode>
/**
 * Nota de una sesión oculta: el modelo «proveedor/modelo» con el que se le ha pedido correr y cuándo
 * se renovó por última vez. Una nota sin renovar durante `HIDDEN_SESSION_TTL_MS` deja de contar.
 */
export interface SessionNote {
  readonly model: string
  readonly at: number
}

/** Backstop: una sesión que no se renueva en 30 min deja de forzar zen-safe (aunque no se borre). */
export const HIDDEN_SESSION_TTL_MS = 30 * 60_000

/** Por agente: sesión → nota de modelo. */
const sessionsOf = (agentID: string): Map<string, SessionNote> => {
  const all = (holder()[SESSIONS_KEY] ??= new Map()) as Map<string, Map<string, SessionNote>>
  let map = all.get(agentID)
  if (!map) all.set(agentID, (map = new Map()))
  return map
}

/** Registra (o reemplaza) el agente oculto: lo llaman `ensureLibrarianAgent` y `ensureAdvisorAgent`. */
export function registerHiddenSpec(spec: HiddenAgentSpec): void {
  specs().set(spec.agentID, spec)
}

/** Modo vigente del agente en este proceso (por defecto `strip`). Los transform de ensure lo leen. */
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
 * ni un deny, ni un ask de agentes que no son ocultos de apex. Un `ask` forzado por el guard es deny.
 */
export function applyHiddenAsk(event: HiddenEvaluation): boolean {
  if (event.effect !== "ask" || !event.agent) return false
  const spec = specs().get(event.agent)
  if (!spec) return false
  if (isForcedAsk(event as unknown as object)) {
    event.effect = "deny"
    pluginLog("info", `[apex.hidden] ${event.agent} ${event.action} deny: forced ask from a guard rule, never allowed here`)
    return true
  }
  const verdict = decideHiddenAsk(spec.allow, event.action, event.resources ?? [])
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
 * Modo para un modelo: `zen-safe` solo si es gratis en OpenCode Zen; sin modelo, sin catálogo o sin
 * precio conocido, `strip`. Lee el precio igual que `toCard` de swarm.ts (primer elemento si es lista).
 */
export function toolsetModeFor(model: { providerID: string; id: string } | undefined, listed: readonly ListedModel[]): ToolsetMode {
  if (!model) return "strip"
  const info = listed.find((entry) => entry.providerID === model.providerID && entry.id === model.id)
  if (!info) return "strip"
  const cost = Array.isArray(info.cost) ? info.cost[0] : (info.cost as { input?: number; output?: number } | undefined)
  return isFreeZenModel(`${info.providerID}/${info.id}`, cost?.input, cost?.output) ? "zen-safe" : "strip"
}

/** «proveedor/modelo» → par, o undefined si no tiene forma válida. */
export function parseModelSpec(spec: string): { providerID: string; id: string } | undefined {
  const slash = spec.indexOf("/")
  if (slash <= 0 || slash === spec.length - 1) return undefined
  return { providerID: spec.slice(0, slash), id: spec.slice(slash + 1) }
}

/**
 * El advisor anota el modelo que va a usar una sesión ANTES de `switchModel`, y lo renueva en cada
 * petición (así el TTL no vence una sesión en uso). Devuelve la nota anterior para restaurarla si el
 * cambio falla (`restoreHiddenSessionModel`).
 */
export function noteHiddenSessionModel(agentID: string, sessionID: string, model: string, at: number = Date.now()): SessionNote | undefined {
  const map = sessionsOf(agentID)
  const previous = map.get(sessionID)
  map.set(sessionID, { model, at })
  return previous
}

export function restoreHiddenSessionModel(agentID: string, sessionID: string, previous: SessionNote | undefined): void {
  const map = sessionsOf(agentID)
  if (previous === undefined) map.delete(sessionID)
  else map.set(sessionID, previous)
}

/** Quita la nota de una sesión que rotó, se reemplazó o se borró. Hay que reconciliar después. */
export function forgetHiddenSession(agentID: string, sessionID: string): void {
  sessionsOf(agentID).delete(sessionID)
}

/** Modelo "proveedor/modelo" anotado para una sesión oculta, si la nota sigue vigente. */
export function hiddenSessionModel(agentID: string, sessionID: string, now: number = Date.now()): string | undefined {
  const note = sessionsOf(agentID).get(sessionID)
  return note && now - note.at <= HIDDEN_SESSION_TTL_MS ? note.model : undefined
}

/** Modelos de las notas vigentes; las vencidas se borran aquí. */
function liveSessionModels(agentID: string, now: number): string[] {
  const map = sessionsOf(agentID)
  for (const [sessionID, note] of map) if (now - note.at > HIDDEN_SESSION_TTL_MS) map.delete(sessionID)
  return [...map.values()].map((note) => note.model)
}

// ---------------------------------------------------------------------------
// Estado por instancia (cada plugin tiene su propio registro de agentes)
// ---------------------------------------------------------------------------

interface Loaded {
  readonly system?: string
  readonly model?: { providerID: string; id: string }
  readonly listed: readonly ListedModel[]
}

const loadedOf = new WeakMap<object, Map<string, Loaded>>()
const appliedOf = new WeakMap<object, Map<string, ToolsetMode>>()
const chainsOf = new WeakMap<object, Map<string, Promise<void>>>()
const instanceIDs = new WeakMap<object, number>()
let nextInstance = 0

function instanceKey(ctx: object): string {
  let id = instanceIDs.get(ctx)
  if (id === undefined) instanceIDs.set(ctx, (id = ++nextInstance))
  return String(id)
}

function perInstance<T>(store: WeakMap<object, Map<string, T>>, ctx: object): Map<string, T> {
  let map = store.get(ctx)
  if (!map) store.set(ctx, (map = new Map()))
  return map
}

/**
 * Llamar dentro de un transform de ensure: el permiso que esa instancia acaba de escribir es el modo
 * vigente. Así el próximo `reconcileToolset` no recarga de más.
 */
export function markToolsetApplied(ctx: object, agentID: string): void {
  perInstance(appliedOf, ctx).set(agentID, currentToolsetMode(agentID))
}

/** Lectura del agente EFECTIVO, una vez por instancia y proceso (tras el merge nativo). Null si falla. */
async function loadOnce(ctx: Plugin.Context, agentID: string): Promise<Loaded | null> {
  const cache = perInstance(loadedOf, ctx)
  const cached = cache.get(agentID)
  if (cached) return cached
  return singleFlight(`hidden-load|${instanceKey(ctx)}|${agentID}`, async () => {
    const again = cache.get(agentID)
    if (again) return again
    const spec = specs().get(agentID)
    const got = await Effect.runPromise(ctx.agent.get({ agentID: agentID as never }).pipe(Effect.catch(() => Effect.succeed(null))))
    if (!got || !spec) return null
    const data = got.data as { system?: unknown; model?: { providerID: string; id: string } }
    const system = typeof data.system === "string" && data.system.length > 0 ? data.system : undefined
    // La huella es del prompt EFECTIVO: el system (nativo o de apex) más el texto de cola.
    if (system !== undefined) spec.recordPrompt(effectivePrompt(agentID, system))
    const listed = await Effect.runPromise(ctx.model.list().pipe(Effect.catch(() => Effect.succeed(null))))
    // Catálogo vacío o fallido: no se cachea (sin él, un modelo Zen gratis se leería como de pago). Se reintenta.
    if (!listed || listed.data.length === 0) return null
    if (!holder()[DRIFT_KEY]) {
      holder()[DRIFT_KEY] = true
      const tools = await Effect.runPromise(ctx.tool.list().pipe(Effect.catch(() => Effect.succeed(null))))
      if (tools) {
        const drift = nativeDrift(tools.map((tool) => tool.id))
        if (drift.missingFromOpenCode.length > 0) {
          pluginLog("warn", `[apex.hidden] native tools in core/native-tools.ts not listed by OpenCode: ${drift.missingFromOpenCode.join(", ")}`)
        }
      }
    }
    const loaded: Loaded = { ...(system !== undefined ? { system } : {}), ...(data.model ? { model: data.model } : {}), listed: listed.data as unknown as ListedModel[] }
    cache.set(agentID, loaded)
    return loaded
  })
}

/** Modo que piden las sesiones que el agente tiene ahora: si hay sesiones del advisor, sus modelos; si no, el del agente. */
function desiredMode(agentID: string, loaded: Loaded): ToolsetMode {
  const sessions = liveSessionModels(agentID, Date.now())
  if (sessions.length > 0) {
    return sessions.some((spec) => {
      const parsed = parseModelSpec(spec)
      return parsed !== undefined && toolsetModeFor(parsed, loaded.listed) === "zen-safe"
    })
      ? "zen-safe"
      : "strip"
  }
  return toolsetModeFor(loaded.model, loaded.listed)
}

/**
 * Pone el modo del agente al que piden sus sesiones y, solo si esta instancia lo tiene distinto, recarga.
 * Serializado por instancia y agente: cada llamada ve la última nota de modelo. El modo se fija en el
 * registro global ANTES de recargar, así que la recarga reescribe los permisos con el modo nuevo.
 */
export function reconcileToolset(ctx: Plugin.Context, agentID: string): Promise<void> {
  const chains = perInstance(chainsOf, ctx)
  const previous = chains.get(agentID) ?? Promise.resolve()
  const next = previous.then(() => doReconcile(ctx, agentID))
  chains.set(agentID, next)
  return next
}

async function doReconcile(ctx: Plugin.Context, agentID: string): Promise<void> {
  try {
    const loaded = await loadOnce(ctx, agentID)
    if (!loaded) return
    const mode = desiredMode(agentID, loaded)
    modes().set(agentID, mode)
    const applied = perInstance(appliedOf, ctx)
    if (applied.get(agentID) === mode) return
    await Effect.runPromise(ctx.agent.reload())
    applied.set(agentID, mode)
    pluginLog("info", `[apex.hidden] ${agentID} toolset ${mode}`)
  } catch (error) {
    pluginLog("warn", `[apex.hidden] toolset sync failed for ${agentID}, left as it was: ${String(error)}`)
  }
}

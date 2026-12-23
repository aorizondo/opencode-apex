/**
 * Niveles de modelo compartidos por swarm, advisor y bibliotecario: candidatos
 * `proveedor/modelo#variante` por nivel, catálogo, bloqueos por cuota y el fichero de
 * estado común (`apex-swarm.json`, de momento).
 *
 * Extraído de swarm.ts en LEARN fase 1 (docs/design/LEARN.md, «Diseño (fase 1)», punto 1).
 * swarm.ts vuelve a exportar estos nombres, así que sus importadores no cambian. Las
 * escrituras del fichero van bajo `withFileLock` (core/registry.ts), como pide la fase 0.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { logOnce } from "./compat.js"
import { stateDirectory } from "./server-endpoint.js"
import { withFileLock } from "./registry.js"

export type Tier = "orchestrator" | "fast" | "specialist" | "deep" | "vision"
export const TIERS: readonly Tier[] = ["orchestrator", "fast", "specialist", "deep", "vision"]
export interface ModelChoice {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
  /** `@speed` of a candidate spec (2.4.13): a service tier of the model (fast, flex…). Only `parseModel` sets it; `resolveSpeed` removes it. */
  readonly speed?: string
}

/** Lo que el catálogo dice de un modelo: si existe y qué variantes tiene. */
export type Catalog = ReadonlyMap<string, readonly string[]>
/** Lo que guarda el orquestador, más lo necesario para saber qué es nuevo. */
export interface SwarmState {
  tiers: Partial<Record<Tier, string[]>>
  /** Modelos del catálogo en la última revisión, para detectar los nuevos. */
  known: string[]
  lastReview?: number
  note?: string
  /** Proveedores sin cuota: providerID → hasta cuándo (epoch ms). */
  blocked?: Record<string, number>
  /** Bloqueos ya resueltos (reemplazos guardados o descartados): no vuelve a pedirse la nota. */
  handled?: string[]
}
/**
 * Niveles por defecto: opencode-go primero, Zen gratis de respaldo.
 * - orchestrator: razonamiento medio, sigue bien instrucciones largas.
 * - fast: barato y directo, para búsquedas y tareas mecánicas.
 * - specialist: mismo modelo barato con más esfuerzo, para implementar.
 * - deep: el más capaz, para planificar y revisar.
 * - vision: entrada de imagen.
 */
export const DEFAULT_TIERS: Record<Tier, readonly string[]> = {
  orchestrator: ["opencode-go/minimax-m4#medium", "opencode-go/glm-5.4#low", "opencode/seaglass-alpha-free#medium"],
  fast: ["opencode-go/deepseek-v4.1-flash#low", "opencode/deepseek-v4.1-flash-free#low", "opencode/hy4-flash-free#none"],
  specialist: ["opencode-go/deepseek-v4.1-flash#high", "opencode/deepseek-v4.1-flash-free#high", "opencode/seaglass-alpha-free#high"],
  deep: ["opencode-go/qwen3.8-max#xhigh", "opencode-go/glm-5.4#high", "opencode/tidepool-alpha-free#high"],
  vision: ["opencode-go/mimo-v2.6-flash", "opencode/nemotron-3.5-super-vl-free#medium", "opencode/hy4-flash-free#none"],
}
/**
 * "proveedor/modelo#variante" o "proveedor/modelo#variante@velocidad"; el modelo puede llevar "/" (claude-acp/claude/haiku).
 * `@velocidad` (2.4.13) pide el modelo `<id>-<velocidad>` que OpenCode lista con `experimental.model_speeds` (models-dev.ts
 * `speedID`), p. ej. `openai/gpt-5.5#high@fast` → `gpt-5.5-fast`: `resolveSpeed` lo decide contra el catálogo.
 */
export function parseModel(spec: string): ModelChoice | null {
  let raw = spec.trim()
  const at = /@([A-Za-z][A-Za-z0-9_-]*)$/.exec(raw)
  const speed = at ? at[1] : undefined
  if (at) raw = raw.slice(0, at.index)
  const hash = raw.lastIndexOf("#")
  const ref = hash > 0 ? raw.slice(0, hash) : raw
  const variant = hash > 0 ? raw.slice(hash + 1) : undefined
  const slash = ref.indexOf("/")
  if (slash <= 0 || slash === ref.length - 1) return null
  return { providerID: ref.slice(0, slash), id: ref.slice(slash + 1), ...(variant ? { variant } : {}), ...(speed ? { speed } : {}) }
}

/**
 * The model a candidate with `@speed` stands for: `<id>-<speed>` when the catalogue has it, else the base model (one log line per
 * model and speed). Without a catalogue yet nothing can be checked, so the base model. The result never carries `speed`.
 */
export function resolveSpeed(choice: ModelChoice, catalog: Catalog | null): ModelChoice {
  const base: ModelChoice = { providerID: choice.providerID, id: choice.id, ...(choice.variant ? { variant: choice.variant } : {}) }
  if (!choice.speed) return base
  const fast = catalog?.get(`${choice.providerID}/${choice.id}-${choice.speed}`)
  if (!fast) {
    if (catalog) logOnce(`swarm.speed.${refOf(choice)}@${choice.speed}`, "info", `[apex.swarm] ${refOf(choice)}@${choice.speed}: the catalogue has no ${choice.id}-${choice.speed} (OpenCode lists speeds with experimental.model_speeds); using ${refOf(choice)}`)
    return base
  }
  return { providerID: choice.providerID, id: `${choice.id}-${choice.speed}`, ...(choice.variant && fast.includes(choice.variant) ? { variant: choice.variant } : {}) }
}

export const refOf = (choice: ModelChoice) => `${choice.providerID}/${choice.id}`
export const formatModel = (choice: ModelChoice | null): string =>
  choice ? `${refOf(choice)}${choice.variant ? `#${choice.variant}` : ""}${choice.speed ? `@${choice.speed}` : ""}` : "(none)"

export const asList = (value: string | readonly string[] | undefined): readonly string[] =>
  value === undefined ? [] : typeof value === "string" ? [value] : value

/**
 * Primer candidato que está en el catálogo, sin variantes que no tenga y sin proveedores
 * bloqueados por cuota. Sin catálogo (todavía no cargado) se toma el primero tal cual.
 */
export function pickModel(candidates: readonly string[], catalog: Catalog | null, blocked: ReadonlySet<string> = new Set()): ModelChoice | null {
  const parsed = candidates
    .map(parseModel)
    .filter((choice): choice is ModelChoice => choice !== null)
    .filter((choice) => !blocked.has(choice.providerID))
  if (parsed.length === 0) return null
  if (!catalog) return resolveSpeed(parsed[0]!, null)
  for (const choice of parsed) {
    const variants = catalog.get(refOf(choice))
    if (!variants) continue
    if (choice.variant && !variants.includes(choice.variant)) return resolveSpeed({ providerID: choice.providerID, id: choice.id, ...(choice.speed ? { speed: choice.speed } : {}) }, catalog)
    return resolveSpeed(choice, catalog)
  }
  return null
}
/** Bloqueos por cuota todavía vigentes en `now`; los vencidos no cuentan. */
export function liveBlocks(blocked: Record<string, number> | undefined, now = Date.now()): Record<string, number> {
  return Object.fromEntries(Object.entries(blocked ?? {}).filter(([, until]) => until > now))
}

export const blockedSet = (learned: SwarmState | null | undefined, now = Date.now()): Set<string> =>
  new Set(Object.keys(liveBlocks(learned?.blocked, now)))
/**
 * Errores de OpenCode que significan «sin cuota» en un proveedor (opencode-v2
 * packages/core/src/session/to-session-error.ts:47-60). `rate-limit` es temporal y
 * `model-budget-limit` afecta a un solo modelo: ninguno de los dos bloquea.
 */
export const QUOTA_ERROR_TYPES: ReadonlySet<string> = new Set([
  "provider.quota",
  "provider.go-limit",
  "provider.free-limit",
  "provider.budget-limit",
  "provider.chatgpt-limit",
  "provider.chatgpt-workspace-limit",
])
/**
 * ¿Fallo de cuota o saldo? Los tipos de QUOTA_ERROR_TYPES, o un 402 («balance is empty»). OpenCode
 * mapea todo 402 a error de cuota, incluido el tope de gasto de un modelo (`model-budget-limit`), que
 * no bloquea al proveedor (opencode-v2 packages/ai/src/provider-error.ts:89, 247-252).
 */
export function isQuotaFailure(error: { type: string; status?: number }): boolean {
  return QUOTA_ERROR_TYPES.has(error.type) || (error.status === 402 && error.type !== "provider.model-budget-limit")
}
export function defaultStateFile(): string {
  return join(stateDirectory(), "apex-swarm.json")
}

export function readState(file: string, now = Date.now()): SwarmState {
  try {
    if (!existsSync(file)) return { tiers: {}, known: [] }
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<SwarmState>
    const tiers: Partial<Record<Tier, string[]>> = {}
    for (const tier of TIERS) {
      const list = raw.tiers?.[tier]
      if (Array.isArray(list)) tiers[tier] = list.filter((spec): spec is string => typeof spec === "string")
    }
    const rawBlocked: Record<string, unknown> = typeof raw.blocked === "object" && raw.blocked !== null ? raw.blocked : {}
    const blocked = liveBlocks(
      Object.fromEntries(Object.entries(rawBlocked).filter((entry): entry is [string, number] => typeof entry[1] === "number")),
      now,
    )
    const handled = Array.isArray(raw.handled)
      ? raw.handled.filter((id): id is string => typeof id === "string" && blocked[id] !== undefined)
      : []
    return {
      tiers,
      known: Array.isArray(raw.known) ? raw.known.filter((ref): ref is string => typeof ref === "string") : [],
      ...(typeof raw.lastReview === "number" ? { lastReview: raw.lastReview } : {}),
      ...(typeof raw.note === "string" ? { note: raw.note } : {}),
      ...(Object.keys(blocked).length > 0 ? { blocked } : {}),
      ...(handled.length > 0 ? { handled } : {}),
    }
  } catch (error) {
    console.error(`[apex.swarm] could not read ${file}, ignored: ${String(error)}`)
    return { tiers: {}, known: [] }
  }
}

/** Escritura atómica: un fichero a medias dejaría al enjambre sin lo aprendido. */
export function writeState(file: string, state: SwarmState): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`)
  renameSync(tmp, file)
}

/**
 * Relee el fichero (varias instancias del plugin escriben el mismo), aplica el cambio sobre
 * lo que hay ahora y escribe. Devuelve lo escrito.
 */
export function commitState(file: string, change: (disk: SwarmState) => SwarmState): SwarmState {
  // Con bloqueo entre procesos: sin él, releer-cambiar-escribir perdía el 70 % de las
  // escrituras concurrentes (medido en la fase 0 de 2.0, ver core/registry.ts).
  return withFileLock(file, () => {
    const next = change(readState(file))
    writeState(file, next)
    return next
  })
}

/** Bloquea un proveedor. Si ya estaba bloqueado, gana el vencimiento más tardío. */
export function withBlock(state: SwarmState, providerID: string, until: number): SwarmState {
  const live = liveBlocks(state.blocked)
  return { ...state, blocked: { ...live, [providerID]: Math.max(live[providerID] ?? 0, until) } }
}

export function withoutBlock(state: SwarmState, providerID: string): SwarmState {
  const handled = (state.handled ?? []).filter((id) => id !== providerID)
  return {
    ...state,
    blocked: Object.fromEntries(Object.entries(liveBlocks(state.blocked)).filter(([id]) => id !== providerID)),
    handled,
  }
}

/** Marca como resueltos todos los bloqueos vigentes. */
export function withHandled(state: SwarmState): SwarmState {
  return { ...state, handled: Object.keys(liveBlocks(state.blocked)) }
}
/** Candidatos de un nivel: lo aprendido, luego la configuración de niveles, luego los de fábrica; sin repetir. */
export function tierCandidatesOf(
  tier: Tier,
  tiers: Partial<Record<Tier, string | readonly string[]>> | undefined,
  learned?: SwarmState | null,
): readonly string[] {
  const all = [...(learned?.tiers[tier] ?? []), ...asList(tiers?.[tier]), ...DEFAULT_TIERS[tier]]
  return [...new Set(all.map((spec) => spec.trim()).filter(Boolean))]
}

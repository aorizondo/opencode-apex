/**
 * Cifras «lo que apex ya ha hecho por ti» (docs/design/TOUR.md, fase 1).
 *
 * Almacén local `<stateDirectory>/apex-stats.json`: contadores por módulo y por día
 * (UTC) y valores «último visto» (gauges). Solo números y nombres: nunca contenido.
 * Escritura bajo el bloqueo de `core/registry.ts` y volcado atómico (tmp + rename).
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { stateDirectory } from "./server-endpoint.js"
import { withFileLock } from "./registry.js"
import { CAUTIOUS_FEATURES, type AutonomyState } from "./module-state.js"

/** Días de contadores que se conservan; lo anterior se poda al escribir. */
export const KEEP_DAYS = 120

export interface StatsFile {
  version: 1
  /** día UTC (YYYY-MM-DD) → módulo → clave → cuenta */
  days: Record<string, Record<string, Record<string, number>>>
  /** módulo → clave → último valor (no acumula) */
  gauges: Record<string, Record<string, number>>
  /** `módulo.clave` → huellas ya contadas (secretos distintos), con tope */
  seen: Record<string, string[]>
}

/** Huellas guardadas por contador distinto; las más viejas se olvidan. */
export const SEEN_CAP = 5000

/**
 * Contadores de swarm que ya no se muestran (2.5.2, auditoría M6): `repicks` y `tierSwitches` contaban cargas del plugin,
 * no cambios, y `firstTry` (tarjetas que alguna vez dijeron «a la primera») se sustituye por la cuenta del ledger.
 */
const SWARM_HIDDEN = new Set(["repicks", "tierSwitches", "firstTry"])

/** Etiquetas de las cifras, en el orden en que se muestran. */
export const STAT_LABELS: Record<string, string> = {
  redact: "Redact: distinct secrets hidden from the model, and restores for tools",
  cred: "Cred: .kdbx secrets watched",
  advisor: "Advisor: permissions resolved without asking",
  recall: "Recall: wiki messages sent to agents (deliveries = messages sent, entries in them, chars, empty lookups)",
  swarm:
    "Swarm: delegations opened (attempts, including interrupted and never closed; role.<name> by role), escalations (tunes), quota failovers (failovers), first try from the ledger (firstTry = k of n judged; unjudged and flagged apart)",
  idleCompact: "Idle compact: sessions compacted before the cache expired (hold mode: summaries prepared, used, discarded, applied at expiry, tokens spent)",
  guard: "Guard: calls blocked or allowed by rule",
  events: "Events: events received by events.ingest",
}

export function statsFile(base: string = stateDirectory()): string {
  return join(base, "apex-stats.json")
}

function emptyStats(): StatsFile {
  return { version: 1, days: {}, gauges: {}, seen: {} }
}

/** Lee el almacén; si falta o está corrupto devuelve uno vacío (no revienta). */
export function readStats(file: string = statsFile()): StatsFile {
  try {
    if (!existsSync(file)) return emptyStats()
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<StatsFile>
    if (typeof raw !== "object" || raw === null) return emptyStats()
    return {
      version: 1,
      days: typeof raw.days === "object" && raw.days !== null ? raw.days : {},
      gauges: typeof raw.gauges === "object" && raw.gauges !== null ? raw.gauges : {},
      seen: typeof raw.seen === "object" && raw.seen !== null ? raw.seen : {},
    }
  } catch (error) {
    console.error(`[apex.tour] no se pudo leer ${file}, se ignora: ${String(error)}`)
    return emptyStats()
  }
}

function writeStats(file: string, stats: StatsFile): void {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(stats, null, 2)}\n`)
  renameSync(tmp, file)
}

/** Quita los días fuera de la ventana de `KEEP_DAYS` (las cadenas YYYY-MM-DD ordenan bien). */
export function pruneDays(stats: StatsFile, now: Date = new Date()): StatsFile {
  const cutoff = new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10)
  const days = Object.fromEntries(Object.entries(stats.days).filter(([day]) => day >= cutoff))
  return { ...stats, days }
}

/** Suma `by` a un contador del día de hoy (UTC). Escribe bajo bloqueo. */
export function bumpStat(
  module: string,
  key: string,
  by = 1,
  opts: { file?: string; now?: Date } = {},
): void {
  if (!Number.isFinite(by) || by <= 0) return
  const file = opts.file ?? statsFile()
  const now = opts.now ?? new Date()
  const day = now.toISOString().slice(0, 10)
  withFileLock(file, () => {
    const stats = readStats(file)
    const today = stats.days[day] ?? {}
    const mod = today[module] ?? {}
    mod[key] = (mod[key] ?? 0) + by
    today[module] = mod
    stats.days[day] = today
    writeStats(file, pruneDays(stats, now))
  })
}

/** Fija un valor «último visto» (p. ej. secretos vigilados del .kdbx). */
export function setGauge(module: string, key: string, value: number, opts: { file?: string } = {}): void {
  const file = opts.file ?? statsFile()
  withFileLock(file, () => {
    const stats = readStats(file)
    stats.gauges[module] = { ...(stats.gauges[module] ?? {}), [key]: value }
    writeStats(file, stats)
  })
}

/**
 * Cuenta una vez cada huella (un secreto distinto) en `module.key`. Las huellas se
 * guardan en el almacén, así que reiniciar el servidor no vuelve a contar lo mismo.
 */
export function bumpDistinct(
  module: string,
  key: string,
  fingerprint: string,
  opts: { file?: string; now?: Date } = {},
): boolean {
  const file = opts.file ?? statsFile()
  const now = opts.now ?? new Date()
  const day = now.toISOString().slice(0, 10)
  const slot = `${module}.${key}`
  return withFileLock(file, () => {
    const stats = readStats(file)
    const list = stats.seen[slot] ?? []
    if (list.includes(fingerprint)) return false
    list.push(fingerprint)
    stats.seen[slot] = list.length > SEEN_CAP ? list.slice(list.length - SEEN_CAP) : list
    const today = stats.days[day] ?? {}
    const mod = today[module] ?? {}
    mod[key] = (mod[key] ?? 0) + 1
    today[module] = mod
    stats.days[day] = today
    writeStats(file, pruneDays(stats, now))
    return true
  })
}

// --- Recogida desde los módulos ---------------------------------------------
// Los módulos llaman a estas funciones en sus hooks. Nunca lanzan y NO tocan el disco en el
// camino caliente (oracle, 7): cada cuenta va a un búfer de memoria, y el búfer se escribe de
// una vez (con bloqueo) cada `FLUSH_MS`, cuando llega a `FLUSH_AT` entradas, y al salir del
// proceso. Así un hook que cuenta un permiso no espera un bloqueo de fichero.
// `enableStats()` (index.ts) enciende la recogida; hasta entonces no se cuenta nada, y los
// tests de cada módulo no tocan la máquina.

/** Una cuenta pendiente de escribir. */
export type StatOp =
  | { readonly kind: "bump"; readonly module: string; readonly key: string; readonly by: number; readonly day: string }
  | { readonly kind: "distinct"; readonly module: string; readonly key: string; readonly fingerprint: string; readonly day: string }
  | { readonly kind: "gauge"; readonly module: string; readonly key: string; readonly value: number }

export const FLUSH_MS = 30_000
export const FLUSH_AT = 200

let recording = false
let target = ""
let queue: StatOp[] = []
let timer: ReturnType<typeof setInterval> | undefined
let exitHook = false
const known = new Set<string>()

/** Aplica cuentas pendientes sobre un almacén (función pura: la usa el volcado y los tests). */
export function applyOps(stats: StatsFile, ops: readonly StatOp[], now: Date = new Date()): StatsFile {
  let next: StatsFile = { ...stats, days: { ...stats.days }, gauges: { ...stats.gauges }, seen: { ...stats.seen } }
  for (const op of ops) {
    if (op.kind === "gauge") {
      next.gauges = { ...next.gauges, [op.module]: { ...(next.gauges[op.module] ?? {}), [op.key]: op.value } }
      continue
    }
    if (op.kind === "distinct") {
      const slot = `${op.module}.${op.key}`
      const list = next.seen[slot] ?? []
      if (list.includes(op.fingerprint)) continue
      const grown = [...list, op.fingerprint]
      next.seen = { ...next.seen, [slot]: grown.length > SEEN_CAP ? grown.slice(grown.length - SEEN_CAP) : grown }
      addTo(next, op.day, op.module, op.key, 1)
      continue
    }
    addTo(next, op.day, op.module, op.key, op.by)
  }
  return pruneDays(next, now)
}

function addTo(stats: StatsFile, day: string, module: string, key: string, by: number): void {
  const today = { ...(stats.days[day] ?? {}) }
  const mod = { ...(today[module] ?? {}) }
  mod[key] = (mod[key] ?? 0) + by
  today[module] = mod
  stats.days = { ...stats.days, [day]: today }
}

/** Escribe el búfer en el almacén, en una sola operación con bloqueo. Sin cuentas, no hace nada. */
export function flushStats(file: string = target): void {
  if (queue.length === 0 || !file) return
  const ops = queue
  queue = []
  try {
    withFileLock(file, () => {
      writeStats(file, applyOps(readStats(file), ops))
    })
  } catch (error) {
    console.error(`[apex.stats] no se pudieron volcar ${ops.length} cuentas: ${String(error)}`)
  }
}

/** Cuentas esperando a escribirse (diagnóstico y tests). */
export function pendingStatOps(): number {
  return queue.length
}

function enqueue(op: StatOp): void {
  queue.push(op)
  if (queue.length >= FLUSH_AT) flushStats()
}

/**
 * Enciende la recogida hacia `file` (por defecto el almacén de la máquina). Con `on=false` se
 * apaga y se vuelca lo pendiente.
 */
export function enableStats(on = true, file: string = statsFile()): void {
  if (!on) {
    flushStats()
    recording = false
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    return
  }
  recording = true
  target = file
  if (timer === undefined) {
    timer = setInterval(() => flushStats(), FLUSH_MS)
    ;(timer as { unref?: () => void }).unref?.()
  }
  if (!exitHook) {
    exitHook = true
    process.once("exit", () => flushStats())
  }
}

/** True once `enableStats()` has turned recording on: callers skip work that only feeds the counters. */
export function statsRecording(): boolean {
  return recording
}

export function countStat(module: string, key: string, by = 1): void {
  if (!recording || !Number.isFinite(by) || by <= 0) return
  try {
    enqueue({ kind: "bump", module, key, by, day: new Date().toISOString().slice(0, 10) })
  } catch (error) {
    console.error(`[apex.stats] no se pudo contar ${module}.${key}: ${String(error)}`)
  }
}

export function countDistinctStat(module: string, key: string, fingerprint: string): void {
  if (!recording) return
  const id = `${module}.${key}:${fingerprint}`
  if (known.has(id)) return
  known.add(id)
  try {
    enqueue({ kind: "distinct", module, key, fingerprint, day: new Date().toISOString().slice(0, 10) })
  } catch (error) {
    console.error(`[apex.stats] no se pudo contar ${module}.${key}: ${String(error)}`)
  }
}

export function gaugeStat(module: string, key: string, value: number): void {
  if (!recording) return
  try {
    // Solo cuenta el último valor: se quita el anterior de la misma clave.
    queue = queue.filter((op) => !(op.kind === "gauge" && op.module === module && op.key === key))
    enqueue({ kind: "gauge", module, key, value })
  } catch (error) {
    console.error(`[apex.stats] no se pudo fijar ${module}.${key}: ${String(error)}`)
  }
}

/** Suma de todos los días por módulo y clave. */
export function totalsOf(stats: StatsFile): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  for (const modules of Object.values(stats.days)) {
    for (const [module, counters] of Object.entries(modules)) {
      const target = (out[module] ??= {})
      for (const [key, count] of Object.entries(counters)) target[key] = (target[key] ?? 0) + count
    }
  }
  return out
}

export interface StatsReport {
  version: string
  modules: { on: string[]; off: string[] }
  /** Desde el primer día con cifras (UTC), o null si aún no hay ninguna. */
  since: string | null
  totals: Record<string, Record<string, number>>
  gauges: Record<string, Record<string, number>>
  /** Módulos sin cifra propia todavía (ver STAT_LABELS). */
  rendered: string[]
  /** 2.4.42: functions switched on by their own key (voice, workbench, plan options…), effective values; `modes` for the ones with a mode. */
  features?: { on: string[]; off: string[]; modes: Record<string, string>; optional: Record<string, string> }
  /** 2.4.42: modules that turned themselves off while loading (not counted as on). */
  failed?: string[]
  /** 2.4.42: the general autonomy level and, per function, the value in force and where it comes from (docs/AUTONOMY.md). */
  autonomy?: AutonomyState
}

/** Informe para `apex_stats` y para el paso 1 del tour. Sin contenido, solo números. */
export function statsReport(input: {
  version: string
  modules: Record<string, boolean>
  stats: StatsFile
  features?: readonly { name: string; on: boolean; mode?: string }[]
  failed?: readonly string[]
  autonomy?: AutonomyState
  /** First try computed from the swarm ledger when read (`ledgerFirstTry`, core/metrics-stats.ts). */
  swarmFirstTry?: { k: number; n: number; unjudged: number; flagged: number }
}): StatsReport {
  const on = Object.entries(input.modules).filter(([, enabled]) => enabled).map(([name]) => name)
  const off = Object.entries(input.modules).filter(([, enabled]) => !enabled).map(([name]) => name)
  const totals = totalsOf(input.stats)
  const ledger = input.swarmFirstTry
  // Hidden swarm counters leave the output too (old totals keep them on disk); firstTry is the ledger's when given.
  if (totals.swarm) {
    const kept = Object.fromEntries(Object.entries(totals.swarm).filter(([key]) => !SWARM_HIDDEN.has(key)))
    if (Object.keys(kept).length || ledger) totals.swarm = kept
    else delete totals.swarm
  }
  if (ledger) totals.swarm = { ...(totals.swarm ?? {}), firstTry: ledger.k }
  const since = Object.keys(input.stats.days).sort()[0] ?? null
  const rendered: string[] = []
  for (const [module, label] of Object.entries(STAT_LABELS)) {
    const swarm = module === "swarm"
    const counters = swarm ? Object.fromEntries(Object.entries(totals.swarm ?? {}).filter(([key]) => !SWARM_HIDDEN.has(key))) : totals[module]
    const gauge = input.stats.gauges[module]
    const fromLedger = swarm && ledger && ledger.n + ledger.unjudged + ledger.flagged > 0 ? ledger : undefined
    if ((!counters || Object.keys(counters).length === 0) && !gauge && !fromLedger) continue
    const parts = [
      ...Object.entries(counters ?? {}).map(([key, count]) => `${key}=${count}`),
      ...Object.entries(gauge ?? {}).map(([key, value]) => `${key}=${value}`),
      ...(fromLedger ? [`firstTry=${fromLedger.k} of ${fromLedger.n} judged`, `unjudged=${fromLedger.unjudged}`, `flagged=${fromLedger.flagged}`] : []),
    ]
    rendered.push(`${label}: ${parts.join(", ")}`)
  }
  const features = input.features
    ? {
        on: input.features.filter((f) => f.on).map((f) => f.name),
        off: input.features.filter((f) => !f.on).map((f) => f.name),
        modes: Object.fromEntries(input.features.filter((f) => f.mode !== undefined).map((f) => [f.name, f.mode as string])),
        // Off on purpose, each with its catch: options to offer, not gaps to list.
        optional: Object.fromEntries(input.features.filter((f) => !f.on && f.name in CAUTIOUS_FEATURES).map((f) => [f.name, CAUTIOUS_FEATURES[f.name] as string])),
      }
    : undefined
  return {
    version: input.version,
    modules: { on, off },
    since,
    totals,
    gauges: input.stats.gauges,
    rendered,
    ...(features ? { features } : {}),
    ...(input.autonomy ? { autonomy: input.autonomy } : {}),
    ...(input.failed && input.failed.length > 0 ? { failed: [...input.failed] } : {}),
  }
}

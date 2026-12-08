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

/** Etiquetas de las cifras, en el orden en que se muestran. */
export const STAT_LABELS: Record<string, string> = {
  redact: "Redact: secretos distintos ocultados al modelo y restauraciones para herramientas",
  cred: "Cred: secretos del .kdbx vigilados",
  advisor: "Advisor: permisos resueltos sin preguntar",
  swarm: "Swarm: tareas delegadas por rol",
  idleCompact: "Idle compact: sesiones compactadas antes de que caducara la caché",
  guard: "Guard: llamadas frenadas o permitidas por regla",
  events: "Events: eventos recibidos por events.ingest",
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
// Los módulos llaman a estas funciones en sus hooks. Nunca lanzan (un fallo de disco
// no debe cortar al módulo que cuenta) y no escriben nada hasta `enableStats()`, que
// index.ts llama al cargar: así los tests de cada módulo no tocan la máquina.

let recording = false
const known = new Set<string>()

export function enableStats(on = true): void {
  recording = on
}

export function countStat(module: string, key: string, by = 1): void {
  if (!recording) return
  try {
    bumpStat(module, key, by)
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
    bumpDistinct(module, key, fingerprint)
  } catch (error) {
    console.error(`[apex.stats] no se pudo contar ${module}.${key}: ${String(error)}`)
  }
}

export function gaugeStat(module: string, key: string, value: number): void {
  if (!recording) return
  try {
    setGauge(module, key, value)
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
}

/** Informe para `apex_stats` y para el paso 1 del tour. Sin contenido, solo números. */
export function statsReport(input: {
  version: string
  modules: Record<string, boolean>
  stats: StatsFile
}): StatsReport {
  const on = Object.entries(input.modules).filter(([, enabled]) => enabled).map(([name]) => name)
  const off = Object.entries(input.modules).filter(([, enabled]) => !enabled).map(([name]) => name)
  const totals = totalsOf(input.stats)
  const since = Object.keys(input.stats.days).sort()[0] ?? null
  const rendered: string[] = []
  for (const [module, label] of Object.entries(STAT_LABELS)) {
    const counters = totals[module]
    const gauge = input.stats.gauges[module]
    if (!counters && !gauge) continue
    const parts = [
      ...Object.entries(counters ?? {}).map(([key, count]) => `${key}=${count}`),
      ...Object.entries(gauge ?? {}).map(([key, value]) => `${key}=${value}`),
    ]
    rendered.push(`${label}: ${parts.join(", ")}`)
  }
  return { version: input.version, modules: { on, off }, since, totals, gauges: input.stats.gauges, rendered }
}

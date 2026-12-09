/**
 * Contador por nivel de los grants: cuántas peticiones resolvió cada capa, por proyecto y día.
 *
 *   - profile:  aprobado por el perfil seguro;
 *   - grants:   aprobado por un grant guardado;
 *   - uncovered: ask que ninguna capa cubrió (pasa al advisor o a la persona);
 *   - user:     permission.asked de ese proyecto (lo vio la persona);
 *   - matched:  de los uncovered, los que llegaron a la persona (mismo id de petición);
 *   - once / always / reject: respuestas de la persona.
 *
 * «advisor» se calcula como uncovered − matched: lo no cubierto que el advisor resolvió sin llegar a la
 * persona. Las peticiones del bus se cuentan en UNA instancia (claimForInstance en grants.ts).
 *
 * En memoria se acumula y se vuelca como mucho una vez por minuto, o al cerrar, bajo el bloqueo del
 * store. Si no se consigue el bloqueo no se escribe: los contadores siguen pendientes.
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { acquireLock, writeAtomic } from "./grants-io.js"

export type Level = "profile" | "grants" | "uncovered" | "user" | "matched" | "once" | "always" | "reject"
export const LEVELS: readonly Level[] = ["profile", "grants", "uncovered", "user", "matched", "once", "always", "reject"]
export type DayCounts = Record<Level, number>
export interface StatsFile {
  version: 1
  /** día (AAAA-MM-DD, UTC) → clave de proyecto → contadores. */
  days: Record<string, Record<string, DayCounts>>
}

const DAY_MS = 24 * 60 * 60 * 1000
/** Días que se guardan (hoy incluido). */
export const RETENTION_DAYS = 30
const FLUSH_MS = 60_000
const UNCOVERED_TTL_MS = 10 * 60_000
const UNCOVERED_MAX = 2000

export const emptyCounts = (): DayCounts => ({ profile: 0, grants: 0, uncovered: 0, user: 0, matched: 0, once: 0, always: 0, reject: 0 })

/** Fichero de contadores dentro del directorio del store (`<state>/apex/grants/stats.json`). */
export function statsFile(storeDir: string): string {
  return join(storeDir, "stats.json")
}

const dayOf = (now: number): string => new Date(now).toISOString().slice(0, 10)

interface PendingCell {
  readonly file: string
  readonly day: string
  readonly key: string
  readonly counts: DayCounts
}
const pending = new Map<string, PendingCell>()
const lastFlushAt = new Map<string, number>()

/** Suma 1 al nivel del proyecto hoy. Vuelca si toca (como mucho cada minuto). */
export function bump(file: string, key: string, level: Level, now: number = Date.now()): void {
  const day = dayOf(now)
  const id = `${file}\u0000${day}\u0000${key}`
  let cell = pending.get(id)
  if (!cell) {
    cell = { file, day, key, counts: emptyCounts() }
    pending.set(id, cell)
  }
  cell.counts[level] += 1
  if (now - (lastFlushAt.get(file) ?? 0) >= FLUSH_MS) flushStats(file, now)
}

/** Lee el fichero de contadores; vacío si no existe o está corrupto (se avisa en el log). */
export function readStats(file: string): StatsFile {
  if (!existsSync(file)) return { version: 1, days: {} }
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<StatsFile>
    return { version: 1, days: raw.days && typeof raw.days === "object" ? raw.days : {} }
  } catch (error) {
    console.error(`[apex.grants] no se pudo leer ${file}, se ignora: ${String(error)}`)
    return { version: 1, days: {} }
  }
}

/** Quita los días fuera de la retención (los AAAA-MM-DD se comparan como texto). */
function pruneDays(stats: StatsFile, now: number): void {
  const cutoff = dayOf(now - (RETENTION_DAYS - 1) * DAY_MS)
  for (const day of Object.keys(stats.days)) if (day < cutoff) delete stats.days[day]
}

/**
 * Vuelca los contadores pendientes de este fichero. Va en el camino de cada petición, así que
 * intenta el bloqueo UNA vez y sin esperar: si está ocupado, se salta y los contadores quedan
 * pendientes. El intento cuenta como volcado (también si falla), así no se reintenta en cada petición.
 */
export function flushStats(file: string, now: number = Date.now(), options: { force?: boolean; waitMs?: number } = {}): boolean {
  const cells = [...pending.values()].filter((cell) => cell.file === file)
  if (cells.length === 0) return true
  if (!options.force && now - (lastFlushAt.get(file) ?? 0) < FLUSH_MS) return true
  lastFlushAt.set(file, now)
  const release = acquireLock(file, options.waitMs ?? 0)
  if (!release) return false
  try {
    const stats = readStats(file)
    for (const cell of cells) {
      const day = (stats.days[cell.day] ??= {})
      const counts = (day[cell.key] ??= emptyCounts())
      for (const level of LEVELS) counts[level] += cell.counts[level]
    }
    pruneDays(stats, now)
    writeAtomic(file, `${JSON.stringify(stats)}\n`)
    for (const cell of cells) pending.delete(`${file}\u0000${cell.day}\u0000${cell.key}`)
    return true
  } finally {
    release()
  }
}

// ---------------------------------------------------------------------------
// Peticiones no cubiertas (para restar al contar «advisor»)
// ---------------------------------------------------------------------------

/**
 * Clave de una petición: la misma en el hook (evaluate) y en el bus (permission.asked). Usa el id del
 * origen de la llamada cuando existe; si no, sesión + acción + recursos.
 */
export function requestKey(sessionID: string, source: unknown, action: string, resources: readonly string[]): string {
  const id = (source as { id?: unknown } | null | undefined)?.id
  return [sessionID, typeof id === "string" ? id : "", action, ...resources].join("\n")
}

const UNCOVERED_CELL = Symbol.for("apex.grants.uncovered.v1")

function uncovered(): Map<string, number> {
  const holder = globalThis as Record<symbol, Map<string, number> | undefined>
  return (holder[UNCOVERED_CELL] ??= new Map())
}

/** Anota una petición que ninguna capa cubrió (de proceso: el hook y el bus pueden ser instancias distintas). */
export function markUncovered(key: string, now: number = Date.now()): void {
  const map = uncovered()
  if (map.size >= UNCOVERED_MAX) {
    const oldest = map.keys().next()
    if (!oldest.done) map.delete(oldest.value)
  }
  map.set(key, now)
}

/** ¿Era una petición no cubierta (y reciente)? Consume la marca. */
export function takeUncovered(key: string, now: number = Date.now()): boolean {
  const map = uncovered()
  const at = map.get(key)
  map.delete(key)
  return at !== undefined && now - at < UNCOVERED_TTL_MS
}

// ---------------------------------------------------------------------------
// Resumen
// ---------------------------------------------------------------------------

/** Lo no cubierto que el advisor resolvió sin llegar a la persona. */
export function advisorShare(c: DayCounts): number {
  return Math.max(0, c.uncovered - c.matched)
}

/**
 * Tabla de los últimos `days` días de un proyecto, en español. El último porcentaje es lo que no llegó
 * a la persona: (perfil + grants + advisor) / (perfil + grants + no cubiertos).
 */
export function renderStats(stats: StatsFile, key: string, now: number = Date.now(), days = 7): string {
  const header = ["día", "perfil", "grants", "advisor", "tú", "una vez", "siempre", "rechazar", "no llegó a ti"]
  const rows: string[][] = []
  const total = emptyCounts()
  for (let back = 0; back < days; back++) {
    const day = dayOf(now - back * DAY_MS)
    const c = stats.days[day]?.[key] ?? emptyCounts()
    const askTotal = c.profile + c.grants + c.uncovered
    const notReached = c.profile + c.grants + advisorShare(c)
    rows.push([day, String(c.profile), String(c.grants), String(advisorShare(c)), String(c.user), String(c.once), String(c.always), String(c.reject), askTotal ? `${Math.round((100 * notReached) / askTotal)}%` : "—"])
    for (const level of LEVELS) total[level] += c[level]
  }
  const totalAsk = total.profile + total.grants + total.uncovered
  const totalNot = total.profile + total.grants + advisorShare(total)
  const totalRow = ["total", String(total.profile), String(total.grants), String(advisorShare(total)), String(total.user), String(total.once), String(total.always), String(total.reject), totalAsk ? `${Math.round((100 * totalNot) / totalAsk)}%` : "—"]
  const all = [header, ...rows, totalRow]
  const widths = header.map((_, i) => Math.max(...all.map((row) => (row[i] ?? "").length)))
  const line = (row: string[]) => row.map((cell, i) => (i === 0 ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0))).join("  ")
  return [
    `[apex · grants] Peticiones de los últimos ${days} días en este proyecto:`,
    ...all.map(line),
    "perfil y grants: resueltas sin preguntar. advisor: no cubiertas que resolvió el advisor sin llegar a ti. «tú»: peticiones que te llegaron.",
  ].join("\n")
}

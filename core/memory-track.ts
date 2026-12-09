/**
 * Codazo de memoria: cuánto lleva cada árbol sin escribir en su memoria.
 *
 * Funciones puras (sin Plugin.Context). El estado vive en la ficha de la raíz, bajo la
 * parcela `memory` (core/registry.ts): el llamador lee y escribe con commitRecord.
 *
 * Heurística de escritura: una herramienta es de memoria si su nombre casa con
 * `memoryTools` (globs, como guard); es ESCRITURA si además su nombre dice escribir
 * (*ingest*, *write*, *save*, *capture*, *retain*, *set*). Es una aproximación: una
 * herramienta mal nombrada cuenta como lectura, y el peor caso es un codazo de más.
 */

import { matches } from "./guard.js"

/** Clave de la parcela en la ficha de la raíz. */
export const MEMORY_KEY = "memory"

/** Mismos valores que el default de config.learn (core/config.ts). */
export const DEFAULT_MEMORY_TOOLS: readonly string[] = ["hindsight_*", "*memory*", "*ingest*", "*notes*", "*wiki*"]
export const DEFAULT_NUDGE: NudgeSettings = { enabled: true, maxTurns: 15, maxToolCalls: 20, cooldownMinutes: 30, hidden: false }

/** Nombres que dicen «escribir» (solo dentro de las herramientas de memoria). */
const WRITE_PATTERNS = ["*ingest*", "*write*", "*save*", "*capture*", "*retain*", "*set*"]

/** Estado de un árbol respecto a su memoria. Contadores desde la última escritura. */
export interface MemoryParcel {
  lastReadAt?: number
  lastWriteAt?: number
  turnsSince: number
  toolsSince: number
  lastNudgeAt?: number
}

/** Ajustes del codazo (config.learn.nudge). */
export interface NudgeSettings {
  readonly enabled: boolean
  readonly maxTurns: number
  readonly maxToolCalls: number
  readonly cooldownMinutes: number
  readonly hidden: boolean
}

export type MemoryKind = "read" | "write"

export function emptyParcel(): MemoryParcel {
  return { turnsSince: 0, toolsSince: 0 }
}

/** Lee la parcela de la ficha con tolerancia: cualquier forma rara vuelve a vacía. */
export function parcelOf(value: unknown): MemoryParcel {
  if (typeof value !== "object" || value === null) return emptyParcel()
  const raw = value as Record<string, unknown>
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
  const count = (v: unknown): number => {
    const n = num(v)
    return n !== undefined && n >= 0 ? Math.floor(n) : 0
  }
  const lastReadAt = num(raw.lastReadAt)
  const lastWriteAt = num(raw.lastWriteAt)
  const lastNudgeAt = num(raw.lastNudgeAt)
  return {
    turnsSince: count(raw.turnsSince),
    toolsSince: count(raw.toolsSince),
    ...(lastReadAt !== undefined ? { lastReadAt } : {}),
    ...(lastWriteAt !== undefined ? { lastWriteAt } : {}),
    ...(lastNudgeAt !== undefined ? { lastNudgeAt } : {}),
  }
}

/** ¿La herramienta es de memoria según los globs configurados? */
export function isMemoryTool(name: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matches(pattern, name))
}

/** Clasifica una herramienta de memoria como lectura o escritura (heurística del nombre). */
export function classifyMemoryTool(name: string): MemoryKind {
  return WRITE_PATTERNS.some((pattern) => matches(pattern, name)) ? "write" : "read"
}

/**
 * Una llamada a herramienta. Toda llamada suma a `toolsSince`. Una escritura en memoria
 * reinicia los contadores; una lectura solo anota `lastReadAt`.
 */
export function onToolCall(parcel: MemoryParcel, tool: string, patterns: readonly string[], now: number): MemoryParcel {
  if (!isMemoryTool(tool, patterns)) return { ...parcel, toolsSince: parcel.toolsSince + 1 }
  if (classifyMemoryTool(tool) === "write") {
    return { ...parcel, lastWriteAt: now, turnsSince: 0, toolsSince: 0 }
  }
  return { ...parcel, lastReadAt: now, toolsSince: parcel.toolsSince + 1 }
}

/** Un turno de trabajo cerrado en el árbol. */
export function onTurn(parcel: MemoryParcel): MemoryParcel {
  return { ...parcel, turnsSince: parcel.turnsSince + 1 }
}

/**
 * ¿Toca el codazo? Activo, con un umbral cruzado (turnos O llamadas) y fuera del enfriamiento
 * desde el último codazo.
 */
export function shouldNudge(parcel: MemoryParcel, settings: NudgeSettings, now: number): boolean {
  if (!settings.enabled) return false
  const crossed = parcel.turnsSince >= settings.maxTurns || parcel.toolsSince >= settings.maxToolCalls
  if (!crossed) return false
  if (parcel.lastNudgeAt === undefined) return true
  return now - parcel.lastNudgeAt >= settings.cooldownMinutes * 60_000
}

/** Texto del codazo, con las cifras reales del árbol. */
export function nudgeText(parcel: MemoryParcel): string {
  return `[apex·memory] ${parcel.turnsSince} turns, ${parcel.toolsSince} tools since last memory write. Check: anything worth saving? (lesson / procedure / preference / entity)`
}

/**
 * Turno cerrado: suma el turno y, si toca, devuelve el texto del codazo y marca el momento.
 * Pura; el llamador guarda `parcel` en la ficha y entrega `text` si lo hay.
 */
export function planNudge(
  parcel: MemoryParcel,
  settings: NudgeSettings,
  now: number,
): { parcel: MemoryParcel; text?: string } {
  const turned = onTurn(parcel)
  if (!shouldNudge(turned, settings, now)) return { parcel: turned }
  return { parcel: { ...turned, lastNudgeAt: now }, text: nudgeText(turned) }
}

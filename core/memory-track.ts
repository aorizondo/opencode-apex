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
import { shadow } from "./shadow.js"

/** Clave de la parcela en la ficha de la raíz. */
export const MEMORY_KEY = "memory"

/** Mismos valores que el default de config.learn (core/config.ts). */
export const DEFAULT_MEMORY_TOOLS: readonly string[] = ["hindsight_*", "*memory*", "*ingest*", "*notes*", "*wiki*"]
export const DEFAULT_NUDGE: NudgeSettings = { enabled: true, maxTurns: 60, maxToolCalls: 400, cooldownMinutes: 240, hidden: false }

/**
 * Memory gates (advisor.ts). `track`: tracking of memory writes and calls (each tree's parcel);
 * the nudge uses it and it stays on while learning is on. `nudge`: the nudge, with its own switch
 * (`learn.nudge.enabled`, on by default since 2.5.0-beta.1). The dumps after and before compaction do not go through here:
 * they depend only on `learn`. Pure.
 */
export function memoryGates(learnEnabled: boolean, nudge: NudgeSettings): { readonly track: boolean; readonly nudge: boolean } {
  const track = learnEnabled
  return { track, nudge: track && nudge.enabled }
}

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

/** Bloque de órdenes permanentes (vacío si no hay ninguna). */
function ordersBlock(orders: readonly string[]): string {
  const clean = orders.map((order) => order.trim()).filter((order) => order.length > 0)
  return clean.length === 0 ? "" : `\nStanding orders:\n${clean.map((order) => `- ${order}`).join("\n")}`
}

/** Nudge text for the model (shadow note), with real counts and standing orders. */
export function nudgeText(parcel: MemoryParcel, orders: readonly string[] = []): string {
  return shadow(
    `[apex·memory] ${parcel.turnsSince} turns, ${parcel.toolsSince} tools since last memory write. Anything worth saving? (lesson / procedure / preference / entity)${ordersBlock(orders)}`,
  )
}

/** Copy for the person (kept name `nudgeTextEs` for callers): what is happening, not an order. */
export function nudgeTextEs(parcel: MemoryParcel): string {
  return `[apex·memory] ${parcel.turnsSince} turns and ${parcel.toolsSince} tools without a memory write: the agent checks whether anything is worth saving.`
}

/**
 * Turno cerrado: suma el turno y, si toca, devuelve el texto del codazo y marca el momento.
 * Pura; el llamador guarda `parcel` en la ficha y entrega `text` si lo hay.
 */
export function planNudge(
  parcel: MemoryParcel,
  settings: NudgeSettings,
  now: number,
  orders: readonly string[] = [],
): { parcel: MemoryParcel; text?: string; personText?: string } {
  const turned = onTurn(parcel)
  if (!shouldNudge(turned, settings, now)) return { parcel: turned }
  return { parcel: { ...turned, lastNudgeAt: now }, text: nudgeText(turned, orders), personText: nudgeTextEs(turned) }
}

/**
 * Turno de despertar: el codazo y la nota tras compactar despiertan al agente (`resume`). Ese turno
 * no puede abrir otro codazo al terminar: la raíz queda marcada desde que se despierta al agente
 * hasta el siguiente cierre de turno suyo (con éxito o con fallo). El conjunto vive en la celda de
 * proceso del advisor (sobrevive a la recarga en caliente; el llamador lo valida al leerlo).
 */
export function markWake(pending: Set<string>, rootID: string): void {
  pending.add(rootID)
}

/** Consume la marca de despertar de la raíz. true = ese turno no codea. */
export function takeWake(pending: Set<string>, rootID: string): boolean {
  return pending.delete(rootID)
}

// ---------------------------------------------------------------------------
// Escrituras con herramientas de ficheros: la wiki y los MEMORY.md cuentan como memoria
// ---------------------------------------------------------------------------

/**
 * Herramientas de ficheros que escriben. Copia de FILE_WRITE_TOOLS (core/related.ts), que
 * no se importa para no arrastrar el registro a esta capa; test/memory-track.test.ts vigila
 * que coincidan.
 */
export const FILE_WRITE_NAMES: readonly string[] = ["edit", "write", "multiedit", "apply_patch", "patch"]

/**
 * Rutas que escribe una llamada de ficheros: `filePath` (o `file_path`, `path`) y, en un parche,
 * las de sus cabeceras `*** Add File:`, `*** Update File:`, `*** Delete File:` y `*** Move to:`.
 * Cualquier otra herramienta no escribe rutas: devuelve [].
 */
export function writtenPaths(tool: string, input: unknown): string[] {
  if (!FILE_WRITE_NAMES.includes(tool)) return []
  const args = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {}
  const out: string[] = []
  for (const key of ["filePath", "file_path", "path"]) {
    const value = args[key]
    if (typeof value === "string" && value.trim().length > 0) out.push(value.trim())
  }
  // Clave del parche sin verificar en vivo: se acepta `patchText` (esquema habitual de apply_patch).
  const patch = args.patchText
  if (typeof patch === "string") {
    for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) {
      out.push(match[1]!.trim())
    }
  }
  return [...new Set(out)]
}

/**
 * ¿La ruta es un fichero de memoria? Globs como los de guard (p. ej. el MEMORY.md de cualquier
 * carpeta, o la carpeta de la wiki). Una ruta relativa también casa, anclada en la raíz.
 */
export function isMemoryPath(path: string, patterns: readonly string[]): boolean {
  const value = path.trim()
  if (value.length === 0) return false
  const candidates = value.startsWith("/") ? [value] : [value, `/${value}`]
  return patterns.some((pattern) => candidates.some((candidate) => matches(pattern, candidate)))
}

/**
 * Other memory systems whose files count as "memory saved" for the nudge (2.4.16): OpenCode's home_memory folder
 * (`<files>/memory`), Claude Code's per-project memory folders (`<claude config>/projects/<slug>/memory`), and the folders
 * (or single files) of `memory.sources`. Pure: the caller passes the paths. A source that is a file matches itself and, as a
 * folder, everything below it.
 */
export function otherMemoryPatterns(input: { readonly opencodeFilesDir?: string; readonly claudeConfigDir?: string; readonly sourcePaths?: readonly string[] }): string[] {
  const clean = (p: string): string => p.replace(/\/+$/, "")
  const out: string[] = []
  if (input.opencodeFilesDir) out.push(`${clean(input.opencodeFilesDir)}/memory/**`)
  if (input.claudeConfigDir) out.push(`${clean(input.claudeConfigDir)}/projects/*/memory/**`)
  for (const p of input.sourcePaths ?? []) {
    const path = clean(p)
    if (path.startsWith("/")) out.push(path, `${path}/**`)
  }
  return out
}

/** Escritura en un fichero de memoria: reinicia los contadores, igual que una herramienta de memoria. */
export function onMemoryWrite(parcel: MemoryParcel, now: number): MemoryParcel {
  return { ...parcel, lastWriteAt: now, turnsSince: 0, toolsSince: 0 }
}

// ---------------------------------------------------------------------------
// Volcado alrededor de la compactación («anota lo importante antes de dormir»)
// ---------------------------------------------------------------------------

export type DumpKind = "before-compact" | "after-compact"

const DUMP_BEFORE =
  "[apex·memory] Context compacts soon. Save now what must survive: lessons, working procedures, corrections, user preferences, entities. Use memory tools."
const DUMP_AFTER =
  "[apex·memory] Context compacted. If the summary lists 'Pending memory', save those items with memory tools (skip saved ones)."

/** Texto del volcado para el modelo (nota en la sombra), con las órdenes permanentes si las hay. */
export function dumpText(kind: DumpKind, orders: readonly string[] = []): string {
  return shadow((kind === "before-compact" ? DUMP_BEFORE : DUMP_AFTER) + ordersBlock(orders))
}

/** Copy of the dump for the person (kept name `dumpTextEs` for callers). */
export function dumpTextEs(kind: DumpKind): string {
  return kind === "before-compact"
    ? "[apex·memory] Context is about to compact: the agent saves what matters to memory first."
    : "[apex·memory] Context compacted: the agent saves pending memory items on its next turn."
}

/** Added to the compaction summary system prompt: asks for a «Pending memory» section. */
export function compactionInstruction(): string {
  return "Final section '## Pending memory': facts worth keeping across sessions, not yet saved (lessons, procedures, corrections, user preferences, people/projects). Bullets; empty if none."
}

/** De dónde salen las órdenes permanentes de un árbol. Por defecto ninguna. */
let ordersProvider: (rootID: string) => readonly string[] = () => []

/** Inyecta el proveedor de órdenes permanentes (el módulo de órdenes lo registra al cargar). */
export function setMemoryOrdersProvider(fn: (rootID: string) => readonly string[]): void {
  ordersProvider = fn
}

/** Órdenes permanentes de un árbol. Nunca lanza: un fallo deja la lista vacía. */
export function currentMemoryOrders(rootID: string): string[] {
  try {
    return [...ordersProvider(rootID)]
  } catch {
    return []
  }
}

/**
 * Estado compartido del volcado, en globalThis (`Symbol.for`, como las demás celdas de apex).
 * Es el único estado global de este fichero: lo usan advisor.ts (volcado tras compactar) e
 * idle-compact.ts (volcado antes de compactar), que son módulos distintos.
 */
const DUMP_CELL = Symbol.for("apex.memory.dump.v1")

export interface DumpState {
  /** Sesión → hasta cuándo (ms) hay un volcado de apex en curso. Sus eventos no son actividad de la persona. */
  inFlight: Map<string, number>
  /**
   * Sesión → hasta cuándo (ms) su compactación ya tuvo volcado previo (idle-compact): el volcado
   * posterior se omite. Lo consume `takePredumped` al llegar `compaction.ended`, que puede llegar
   * después de que `compact()` vuelva (visto en vivo 2026-12-09); por eso caduca y no se borra al volver.
   */
  predumped: Map<string, number>
}

/** Plazo de la marca de volcado previo. */
export const PREDUMP_TTL_MS = 10 * 60_000

export function markPredumped(sessionID: string, now: number): void {
  dumpState().predumped.set(sessionID, now + PREDUMP_TTL_MS)
}

/** Consume la marca: true si la compactación de la sesión ya tuvo volcado previo vigente. */
export function takePredumped(sessionID: string, now: number): boolean {
  const until = dumpState().predumped.get(sessionID)
  if (until === undefined) return false
  dumpState().predumped.delete(sessionID)
  return until > now
}

export function dumpState(): DumpState {
  const bag = globalThis as Record<symbol, DumpState | undefined>
  bag[DUMP_CELL] ??= { inFlight: new Map(), predumped: new Map() }
  // La celda vive en globalThis y sobrevive a las recargas en caliente: si la creó una versión
  // anterior con otra forma (predumped era un Set), se migra. Visto en vivo el 2026-12-09: el Set
  // viejo hacía fallar markPredumped y la compactación no llegaba a hacerse.
  const cell = bag[DUMP_CELL]!
  if (!(cell.inFlight instanceof Map)) cell.inFlight = new Map()
  if (!(cell.predumped instanceof Map)) cell.predumped = new Map()
  return cell
}

/** Ventana de ruido propio tras una nota de apex (aviso de memoria, pista). */
export const QUIET_WINDOW_MS = 15_000

/**
 * Abre una ventana corta en la que los eventos de la sesión no cuentan como actividad de la persona:
 * los de una nota que apex acaba de mandar cancelaban idle-compact (visto en vivo el 2026-12-09: el
 * aviso de memoria llegaba 70 ms después de armarse el temporizador). Seguro: antes de compactar,
 * idle-compact vuelve a leer la inactividad real de la sesión. No acorta una ventana más larga.
 */
export function quietWindow(sessionID: string, now: number, ms: number = QUIET_WINDOW_MS): void {
  const state = dumpState()
  const until = now + ms
  if ((state.inFlight.get(sessionID) ?? 0) < until) state.inFlight.set(sessionID, until)
}

/** ¿Hay un volcado de apex en curso en la sesión, y no ha vencido su plazo? */
export function isDumping(sessionID: string, now: number): boolean {
  const until = dumpState().inFlight.get(sessionID)
  return until !== undefined && until > now
}

/**
 * Apex — fichas de sesión y sesiones relacionadas (LEARN.md, «Sesiones relacionadas», fase 2).
 *
 * Una ficha por árbol, guardada en la clave `card` de la ficha de la RAÍZ del registro de la
 * máquina (`core/registry.ts`). Lo que pone el código, sin tokens:
 *   - título, proyecto (último directorio del registro), actividad, tema actual;
 *   - huella: recursos leídos y modificados, con la hora de cada modificación;
 *   - resumen corto (lo escribe el advisor con `apex_advisor_card`);
 *   - pistas dadas (contador, horas y huellas para no repetir).
 *
 * Detección por código, en funciones puras:
 *   - choques: otro árbol modificó el mismo recurso dentro de la ventana;
 *   - relacionadas: recursos o títulos parecidos (activas o antecedentes).
 * Entre proyectos de un mismo grupo (`related.groups`) se comparten recursos; fuera de él,
 * solo título, proyecto y fecha. Los choques se avisan siempre.
 *
 * Los embeddings del diseño no están: la similitud de títulos es Jaccard sobre palabras.
 */

import { createHash } from "node:crypto"
import { basename } from "node:path"
import { commitRecord, listRecords, readRecord, registryDirectory, type RootRecord } from "./registry.js"

export interface FootprintWrite {
  readonly resource: string
  readonly at: number
}

export interface CardHints {
  count: number
  lastAt?: number
  /** Huellas (hash corto) de las pistas dadas: no se repite la misma. */
  hashes: string[]
}

export interface SessionCard {
  readonly rootID: string
  title?: string
  /** Último proyecto por el que pasó la raíz (basename de su directorio). */
  project?: string
  /** Tema actual: primer mensaje del usuario de la tarea, recortado. */
  topic?: string
  lastActivityAt?: number
  /** Última vez que se pidió una revisión de fondo (pistas): limita las peticiones, no las pistas. */
  lastRequestAt?: number
  footprint: { reads: string[]; writes: FootprintWrite[] }
  summary?: { text: string; at: number }
  hints: CardHints
  /** Huella del último conjunto de relacionadas mostrado (no repetirlo). */
  relatedShown?: string
  /** Raíz de la que nace esta sesión (bifurcación). */
  forkedFrom?: string
  /** Plan activo de la raíz, saneado: objetivo y título del paso actual (relacionadas por plan, PLAN.md). */
  plan?: RelatedPlan
}

/** Objetivo y paso actual de un plan, como los guarda la ficha. */
export interface RelatedPlan {
  readonly goal: string
  readonly step?: string
}

export const READ_CAP = 200
export const WRITE_CAP = 100
export const HINT_HASH_CAP = 50
export const SUMMARY_MAX = 1200

const CARD_KEY = "card"

/** Proyecto de una ficha del registro: basename del último directorio. */
export function projectOf(record: RootRecord): string | undefined {
  const last = record.projects?.[record.projects.length - 1]?.directory
  return last ? basename(last) : undefined
}

/** Ficha de una raíz a partir de su registro; campos ausentes con valor vacío. */
export function cardOf(record: RootRecord, rootID: string = record.rootID): SessionCard {
  const raw = (record[CARD_KEY] ?? {}) as Partial<SessionCard>
  const reads = Array.isArray(raw.footprint?.reads) ? raw.footprint.reads.filter((x): x is string => typeof x === "string") : []
  const writes = Array.isArray(raw.footprint?.writes)
    ? raw.footprint.writes.filter((w): w is FootprintWrite => typeof w?.resource === "string" && typeof w?.at === "number")
    : []
  const hashes = Array.isArray(raw.hints?.hashes) ? raw.hints.hashes.filter((x): x is string => typeof x === "string") : []
  return {
    rootID,
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(projectOf(record) ? { project: projectOf(record) } : {}),
    ...(typeof raw.topic === "string" ? { topic: raw.topic } : {}),
    ...(typeof raw.lastActivityAt === "number" ? { lastActivityAt: raw.lastActivityAt } : {}),
    ...(typeof raw.lastRequestAt === "number" ? { lastRequestAt: raw.lastRequestAt } : {}),
    footprint: { reads, writes },
    ...(raw.summary && typeof raw.summary.text === "string" ? { summary: raw.summary } : {}),
    hints: {
      count: typeof raw.hints?.count === "number" ? raw.hints.count : 0,
      ...(typeof raw.hints?.lastAt === "number" ? { lastAt: raw.hints.lastAt } : {}),
      hashes,
    },
    ...(typeof raw.relatedShown === "string" ? { relatedShown: raw.relatedShown } : {}),
    ...(typeof raw.forkedFrom === "string" ? { forkedFrom: raw.forkedFrom } : {}),
    ...(raw.plan && typeof raw.plan.goal === "string"
      ? { plan: { goal: raw.plan.goal, ...(typeof raw.plan.step === "string" ? { step: raw.plan.step } : {}) } }
      : {}),
  }
}

/** Lee la ficha de una raíz (vacía si no hay). `dir` inyectable en tests. */
export function readCard(rootID: string, dir: string = registryDirectory()): SessionCard {
  return cardOf(readRecord(rootID, dir), rootID)
}

/**
 * Cambia la ficha de una raíz bajo el bloqueo del registro. `change` recibe la ficha
 * actual y el registro (para leer el proyecto). Devuelve lo escrito.
 */
export function updateCard(
  rootID: string,
  change: (card: SessionCard, record: RootRecord) => SessionCard,
  dir: string = registryDirectory(),
  now: number = Date.now(),
): SessionCard {
  let written: SessionCard | undefined
  commitRecord(
    rootID,
    (record) => {
      const next = change(cardOf(record, rootID), record)
      written = next
      return { ...record, [CARD_KEY]: stripDerived(next) }
    },
    dir,
    now,
  )
  return written ?? readCard(rootID, dir)
}

/** Lo que se guarda: `project` se deriva del registro, no se guarda. */
function stripDerived(card: SessionCard): Omit<SessionCard, "project" | "rootID"> {
  const { project: _project, rootID: _rootID, ...rest } = card
  return rest
}

/** Fichas de todas las raíces con ficha, las más recientes primero. */
export function listCards(dir: string = registryDirectory(), limit = 200): SessionCard[] {
  return listRecords(dir, limit)
    .filter((record) => record[CARD_KEY] !== undefined)
    .map((record) => cardOf(record, record.rootID))
}

// ---------------------------------------------------------------------------
// Huella: qué recursos toca una llamada
// ---------------------------------------------------------------------------

/** Herramientas de archivos (OpenCode): la ruta va en sus argumentos. */
export const FILE_WRITE_TOOLS: readonly string[] = ["edit", "write", "multiedit", "apply_patch", "patch"]
export const FILE_READ_TOOLS: readonly string[] = ["read", "glob", "grep", "list"]
/** Shell y ejecución de código: no se extrae nada con seguridad (LEARN.md, «Extracción»). */
const UNTRACKED_TOOLS: readonly string[] = ["bash", "shell", "execute"]
const PATH_KEYS = ["filePath", "file_path", "path", "file", "files", "paths"]
/** Argumentos de MCP y plugins que suelen nombrar un recurso (servicio, base, dominio…). */
const DEFAULT_KEY_RE = /^(name|path|url|domain|host)$|(id|Id|Name)$/
/** Claves de identificadores de la propia apex u OpenCode: no son recursos. */
const NOT_RESOURCE_RE = /session|request|call|message|requestID|callID/i
/** Por defecto, una herramienta de MCP o plugin modifica si su nombre lo sugiere. */
export const DEFAULT_MUTATES: readonly string[] = [
  "*mutation*",
  "*destructive*",
  "*delete*",
  "*remove*",
  "*create*",
  "*update*",
  "*deploy*",
  "*restart*",
  "*write*",
  "*patch*",
  "*post*",
]

/** Extractor por herramienta (`related.extractors` de la configuración). */
export interface ExtractorConfig {
  /** Patrón del nombre de la herramienta (`*` como comodín). */
  readonly tool: string
  /** Claves de los argumentos que forman el recurso (se unen con «/»). */
  readonly keys?: readonly string[]
  /** Patrones de nombre que modifican; sin él, los por defecto. */
  readonly mutates?: readonly string[]
}

/** Coincidencia de patrón con `*` como comodín (sin distinguir nada más). */
export function globMatch(pattern: string, name: string): boolean {
  const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")
  return new RegExp(`^${source}$`).test(name)
}

export interface CallFootprintResult {
  readonly reads: string[]
  readonly writes: string[]
}

const EMPTY: CallFootprintResult = { reads: [], writes: [] }

function pathsOf(args: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const key of PATH_KEYS) {
    const value = args[key]
    if (typeof value === "string" && value.trim().length > 0) out.push(value.trim())
    else if (Array.isArray(value)) for (const item of value) if (typeof item === "string" && item.trim()) out.push(item.trim())
  }
  return [...new Set(out)]
}

function defaultKeyValues(args: Record<string, unknown>): string[] {
  return Object.keys(args)
    .sort()
    .filter((key) => DEFAULT_KEY_RE.test(key) && !NOT_RESOURCE_RE.test(key))
    .map((key) => args[key])
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim())
}

/** ¿Modifica esta herramienta? Por el nombre, con los patrones del extractor o los por defecto. */
export function mutatesTool(tool: string, extractor?: ExtractorConfig): boolean {
  const patterns = extractor?.mutates ?? DEFAULT_MUTATES
  return patterns.some((pattern) => globMatch(pattern, tool))
}

/**
 * Qué recursos toca una llamada, por nombre de herramienta y argumentos. Archivos: rutas.
 * Shell: nada. Resto: los argumentos con nombre de recurso (`keys` del extractor, o los
 * por defecto), unidos con «/»; modifica si `mutatesTool`.
 */
export function footprintOfCall(
  tool: string,
  input: unknown,
  extractors: readonly ExtractorConfig[] = [],
  sanitize: Sanitize = identity,
): CallFootprintResult {
  const args = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
  // Los valores llegan con los secretos ya restaurados (redact corre antes): se sanean aquí,
  // antes de que nada se guarde en la ficha o vaya a un prompt.
  const clean = (list: readonly string[]) => list.map((value) => safeResource(value, sanitize))
  if (UNTRACKED_TOOLS.includes(tool)) return EMPTY
  if (FILE_WRITE_TOOLS.includes(tool)) return { reads: [], writes: clean(pathsOf(args)) }
  if (FILE_READ_TOOLS.includes(tool)) return { reads: clean(pathsOf(args)), writes: [] }

  const extractor = extractors.find((entry) => globMatch(entry.tool, tool))
  const values = extractor?.keys
    ? extractor.keys.map((key) => args[key]).filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
    : defaultKeyValues(args)
  if (values.length === 0) return EMPTY
  // Cada valor se sanea ANTES de unirlos: una URL unida con otra cosa dejaría de parecer URL y su
  // query con el token saldría sin tocar (oracle, 1: el test lo detectó).
  const resource = values.map((value) => safeResource(value, sanitize)).join("/")
  return mutatesTool(tool, extractor) ? { reads: [], writes: [resource] } : { reads: [resource], writes: [] }
}

/** Añade lecturas y modificaciones a la huella, con tope y la hora de cada cambio. */
export function recordFootprint(card: SessionCard, reads: readonly string[], writes: readonly string[], now: number): SessionCard {
  const readSet = [...card.footprint.reads.filter((r) => !reads.includes(r)), ...reads]
  const writeList = [
    ...card.footprint.writes.filter((w) => !writes.includes(w.resource)),
    ...writes.map((resource) => ({ resource, at: now })),
  ]
  return {
    ...card,
    lastActivityAt: now,
    footprint: { reads: readSet.slice(-READ_CAP), writes: writeList.slice(-WRITE_CAP) },
  }
}

// ---------------------------------------------------------------------------
// Choques y relacionadas
// ---------------------------------------------------------------------------

export interface Conflict {
  readonly rootID: string
  readonly title?: string
  readonly resource: string
  readonly at: number
}

/**
 * Otros árboles que modificaron alguno de `writes` dentro de la ventana. Se avisan siempre,
 * entre grupos y proyectos: el recurso es el mismo.
 */
export function findConflicts(
  cards: readonly SessionCard[],
  selfRoot: string,
  writes: readonly string[],
  now: number,
  windowMs: number,
): Conflict[] {
  const out: Conflict[] = []
  for (const card of cards) {
    if (card.rootID === selfRoot) continue
    for (const write of card.footprint.writes) {
      if (!writes.includes(write.resource)) continue
      if (now - write.at > windowMs) continue
      out.push({ rootID: card.rootID, ...(card.title ? { title: card.title } : {}), resource: write.resource, at: write.at })
    }
  }
  // Una entrada por (árbol, recurso): la modificación más reciente.
  const seen = new Map<string, Conflict>()
  for (const conflict of out) {
    const key = `${conflict.rootID}|${conflict.resource}`
    const prev = seen.get(key)
    if (!prev || conflict.at > prev.at) seen.set(key, conflict)
  }
  return [...seen.values()].sort((a, b) => b.at - a.at)
}

const STOPWORDS = new Set([
  "para", "como", "con", "sin", "este", "esta", "esto", "desde", "hasta", "sobre", "entre", "pero", "porque", "que",
  "del", "las", "los", "por", "una", "uno", "unos", "unas", "hay", "the", "and", "for", "with", "from", "this", "that",
])

/** Palabras significativas de un título: minúsculas, sin acentos, de 4 letras o más. */
export function titleWords(text: string | undefined): Set<string> {
  if (!text) return new Set()
  const words = text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 4 && !STOPWORDS.has(word))
  return new Set(words)
}

/** Jaccard de dos conjuntos de palabras (0 si alguno está vacío). */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const word of a) if (b.has(word)) inter++
  return inter / (a.size + b.size - inter)
}

/** Dos proyectos comparten recursos si son el mismo o están en un mismo grupo. */
export function sameGroup(a: string | undefined, b: string | undefined, groups: readonly (readonly string[])[]): boolean {
  if (!a || !b) return false
  if (a === b) return true
  return groups.some((group) => group.includes(a) && group.includes(b))
}

export interface RelatedQuery {
  readonly resources: readonly string[]
  readonly title?: string
  readonly project?: string
  readonly plan?: RelatedPlan
}

export interface RelatedOptions {
  readonly now: number
  readonly activeWindowMs: number
  /** Jaccard mínimo de títulos para considerar relacionada una sesión sin recursos comunes. */
  readonly similarity: number
  readonly maxResults: number
  readonly groups: readonly (readonly string[])[]
}

export interface RelatedHit {
  readonly rootID: string
  readonly title?: string
  readonly project?: string
  readonly lastActivityAt: number
  /** Actividad dentro de la ventana activa. */
  readonly active: boolean
  /** Recursos en común (vacío si el proyecto queda fuera del grupo). */
  readonly shared: readonly string[]
  readonly titleSimilarity: number
  /** Mismo plan: "step" si además comparten paso actual, "goal" si solo el objetivo. */
  readonly planTie?: "step" | "goal"
  /** 2.4.16: found by OpenCode's content search (`sqlite_fts`), not by title or resources. */
  readonly byContent?: boolean
}

/** Relación por plan: mismo objetivo y mismo paso → "step"; solo mismo objetivo → "goal". Pura. */
export function planTieOf(query: RelatedPlan | undefined, card: RelatedPlan | undefined): "step" | "goal" | undefined {
  if (!query || !card || query.goal !== card.goal) return undefined
  return query.step !== undefined && query.step === card.step ? "step" : "goal"
}

/** Lo que comparten dos sesiones para las peticiones: recursos y/o plan. Vacío si no comparten nada. */
export function relatedTail(hit: RelatedHit): string {
  const parts = [hit.shared.length > 0 ? `shared: ${hit.shared.join(", ")}` : "", hit.planTie ? `same plan ${hit.planTie}` : "", hit.byContent ? "same content" : ""].filter(
    (part) => part !== "",
  )
  return parts.length > 0 ? ` · ${parts.join(" · ")}` : ""
}

/**
 * Sesiones de otros árboles relacionadas con la consulta: por recursos en común, por título parecido
 * o por plan (mismo objetivo o paso). Activas primero, luego las más recientes. Sin entradas de la propia raíz.
 */
export function findRelated(
  cards: readonly SessionCard[],
  selfRoot: string,
  query: RelatedQuery,
  options: RelatedOptions,
): RelatedHit[] {
  const titleSelf = titleWords(query.title)
  const hits: RelatedHit[] = []
  for (const card of cards) {
    if (card.rootID === selfRoot) continue
    const at = card.lastActivityAt ?? 0
    const touched = new Set([...card.footprint.reads, ...card.footprint.writes.map((w) => w.resource)])
    const sharedAll = query.resources.filter((resource) => touched.has(resource))
    const sameProject = query.project !== undefined && query.project === card.project
    const shareable = sameProject || sameGroup(query.project, card.project, options.groups)
    const shared = shareable ? sharedAll : []
    const similarity = jaccard(titleSelf, titleWords(card.title))
    const planTie = planTieOf(query.plan, card.plan)
    if (shared.length === 0 && similarity < options.similarity && planTie === undefined) continue
    hits.push({
      rootID: card.rootID,
      ...(card.title ? { title: card.title } : {}),
      ...(card.project ? { project: card.project } : {}),
      lastActivityAt: at,
      active: options.now - at <= options.activeWindowMs,
      shared,
      titleSimilarity: similarity,
      ...(planTie ? { planTie } : {}),
    })
  }
  hits.sort((a, b) => Number(b.active) - Number(a.active) || b.lastActivityAt - a.lastActivityAt)
  return hits.slice(0, options.maxResults)
}

/** Huella corta de un conjunto de relacionadas: para no volver a mostrar el mismo. */
export function relatedKey(hits: readonly RelatedHit[]): string {
  const ids = hits.map((hit) => hit.rootID).sort().join(",")
  return createHash("sha256").update(ids).digest("hex").slice(0, 16)
}

// ---------------------------------------------------------------------------
// Llamadas en vuelo: huella de execute.before, para el freno de choques
// ---------------------------------------------------------------------------

interface CallEntry {
  readonly reads: readonly string[]
  readonly writes: readonly string[]
  readonly at: number
}

const CALLS_KEY = Symbol.for("apex.advisor.calls.v1")
const CALL_TTL_MS = 10 * 60_000
const CALL_CAP = 500

function calls(): Map<string, CallEntry> {
  const holder = globalThis as Record<symbol, Map<string, CallEntry> | undefined>
  return (holder[CALLS_KEY] ??= new Map())
}

/**
 * Guarda la huella de una llamada al llegar a `execute.before` (corre antes que el permiso de la
 * misma llamada; el `source.id` del permiso es el mismo CallID, ver ROADMAP fase 0, punto 2).
 */
export function rememberCall(callID: string, footprint: CallFootprintResult, now: number = Date.now()): void {
  const map = calls()
  for (const [id, entry] of map) if (now - entry.at > CALL_TTL_MS) map.delete(id)
  while (map.size >= CALL_CAP) map.delete(map.keys().next().value as string)
  map.set(callID, { reads: footprint.reads, writes: footprint.writes, at: now })
}

/** Huella de una llamada, consumida: el permiso se evalúa una vez por llamada. */
export function recallCall(callID: string): CallFootprintResult | undefined {
  const map = calls()
  const entry = map.get(callID)
  if (!entry) return undefined
  map.delete(callID)
  return { reads: [...entry.reads], writes: [...entry.writes] }
}

/** Ficha de una bifurcación: copia huella y resumen de la original, sin pistas. */
export function forkCard(source: SessionCard, rootID: string, now: number): SessionCard {
  return {
    ...source,
    rootID,
    forkedFrom: source.rootID,
    lastActivityAt: now,
    hints: { count: 0, hashes: [] },
    relatedShown: undefined,
  }
}

// ---------------------------------------------------------------------------
// Saneado de recursos: lo que se guarda en la ficha no lleva credenciales ni secretos
// ---------------------------------------------------------------------------

/** Motor de redact (texto → texto con los secretos enmascarados). Identidad si no hay motor. */
export type Sanitize = (text: string) => string

const identity: Sanitize = (text) => text

/**
 * Recurso seguro para guardar: en una URL se quitan usuario, contraseña, query y fragmento
 * (ahí van los tokens); después, el motor de redact (`sanitize`). Lo que queda es el
 * recurso (host y ruta), no lo que da acceso.
 */
export function safeResource(value: string, sanitize: Sanitize = identity): string {
  let text = value.trim()
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const url = new URL(text)
      url.username = ""
      url.password = ""
      url.search = ""
      url.hash = ""
      text = url.toString().replace(/\/$/, "")
    } catch {
      text = text.replace(/\/\/[^/@]*@/, "//").split(/[?#]/)[0] ?? ""
    }
  }
  return sanitize(text)
}

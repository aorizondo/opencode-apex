/**
 * Wiki de apex: páginas por entidad y bitácora cronológica (la memoria que administra el agente).
 *
 * Dos almacenes bajo `<wiki>/` (plantilla y esquema en core/learn-librarian.ts):
 *   - entities/<Name>.md: una página por entidad (personas, proyectos, servicios, preferencias),
 *     secciones facts / prefers / avoid / links; tope de 25 líneas por página.
 *   - log/YYYY-MM.md: lecciones fechadas; solo se añade al final.
 *
 * Todo acceso se confina a esas dos carpetas: las rutas relativas se validan y nunca se lee ni
 * escribe fuera. Las rutas que devuelven estas funciones son relativas a la wiki (`entities/X.md`).
 * Sin dependencias de OpenCode: testeable con un directorio temporal. `now` inyectable.
 */

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { entityPageTemplate } from "./learn-librarian.js"
import { withFileLock } from "./registry.js"
import { assertWritable, liveDir, MemoryMovedError } from "./memory-home.js"

export const ENTITY_SECTIONS = ["facts", "prefers", "avoid", "links"] as const
export type EntitySection = (typeof ENTITY_SECTIONS)[number]

/** Tope de líneas por página de entidad (esquema del bibliotecario). */
export const PAGE_LINE_CAP = 25

/** Carpetas de la wiki: las únicas donde se lee o escribe. */
const FOLDERS = ["entities", "log"] as const
const MAX_NAME = 80
const MAX_SNIPPET = 200

const pad = (n: number): string => String(n).padStart(2, "0")

/** Fecha y hora locales «YYYY-MM-DD HH:MM» (cabecera de cada entrada del log). */
export function stamp(now: Date): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
}

/** Sello para nombres de fichero (copias de historial): «YYYYMMDD-HHMMSS-mmm». */
function fileStamp(now: Date): string {
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${String(now.getMilliseconds()).padStart(3, "0")}`
}

/** «YYYY-MM» del mes de `now`: nombre del fichero de log. */
function monthOf(now: Date): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}`
}

/** Escritura atómica (tmp + rename) en el mismo directorio: nunca queda un fichero a medias. */
export function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, content)
  renameSync(tmp, file)
}

/**
 * Runs a write on the folder the memory is in now. A writer that waited for the lock while a move switched the folder finds the
 * old one retired when it gets the lock: it asks again where the memory is and writes there (once).
 */
export function followMemory<T>(dir: string, run: (live: string) => T): T {
  try {
    return run(liveDir(dir))
  } catch (error) {
    if (error instanceof MemoryMovedError) return run(liveDir(dir))
    throw error
  }
}

/** Locks held by this process (keyed by wiki dir). Reentrant: the wrappers below call each other. */
const heldWikiLocks = new Set<string>()

/**
 * Runs `fn` under the wiki lock of `dir` (`<dir>/.wiki.lock`, a directory made with mkdir): excludes other
 * processes (apex instances, the memory sync) and, through `heldWikiLocks`, nested calls in this one. The
 * critical sections are milliseconds, so the withFileLock rules apply (stale after 10 s; after 15 s it writes
 * without the lock and logs it). Never put a network call or a model call inside.
 */
export function withWikiLock<T>(dir: string, fn: () => T): T {
  const key = join(dir, ".wiki")
  // A folder that memory moved away from (core/memory-home.ts) takes no more writes: checked inside the lock, so a move
  // that holds the lock decides for every writer that was waiting.
  const guarded = (): T => {
    assertWritable(dir)
    return fn()
  }
  if (heldWikiLocks.has(key)) return guarded()
  heldWikiLocks.add(key)
  try {
    return withFileLock(key, guarded)
  } finally {
    heldWikiLocks.delete(key)
  }
}

/** Mtime (ms) de un fichero, o undefined si no existe. Sirve para detectar cambios ajenos a apex. */
export function mtimeMs(file: string): number | undefined {
  try {
    return statSync(file).mtimeMs
  } catch {
    return undefined
  }
}

/** Valida una ruta relativa de la wiki (`entities/X.md` o `log/X.md`) y la devuelve normalizada. */
function checkRel(relPath: string): string {
  const rel = String(relPath ?? "").replace(/\\/g, "/")
  const parts = rel.split("/")
  const absolute = rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)
  if (absolute || parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`path outside the wiki: "${relPath}"`)
  }
  if (parts.length !== 2 || !(FOLDERS as readonly string[]).includes(parts[0] ?? "") || !parts[1]?.endsWith(".md")) {
    throw new Error(`only entities/ or log/ (.md) can be written: "${relPath}"`)
  }
  return rel
}

/**
 * Nombre de entidad saneado: sin `/`, `\` ni `..`; espacios → `-`; solo letras, dígitos, `_`, `.`, `-`.
 * Lanza si no queda nada.
 */
export function sanitizeName(name: string): string {
  const cleaned = String(name ?? "")
    .normalize("NFC")
    .trim()
    .replace(/[\\/]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_.-]/gu, "")
    .replace(/\.{2,}/g, "")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, MAX_NAME)
    .replace(/[._-]+$/g, "")
  if (!cleaned) throw new Error(`invalid entity name: "${name}"`)
  return cleaned
}

/** Ruta relativa de la página de una entidad: `entities/<Name>.md`. */
export function entityRelPath(name: string): string {
  return `entities/${sanitizeName(name)}.md`
}

/** Ruta absoluta de la página de una entidad, siempre dentro de `entities/`. */
export function entityPath(dir: string, name: string): string {
  return join(dir, entityRelPath(name))
}

/**
 * Añade una entrada al log del mes de `now`: «## YYYY-MM-DD HH:MM · <primera línea>» y el resto debajo.
 * Crea el fichero con cabecera si no existe. Devuelve la ruta relativa (`log/YYYY-MM.md`).
 * Con `source` («user · prop_x»), la última línea de la entrada es `Source: <source>` (2.2): con ella
 * `/learn-rollback` encuentra y quita exactamente esa entrada. Las líneas del cuerpo que empiezan por
 * «## » o «Superseded:» se escapan para que nadie pueda fingir otra entrada ni marcarla como sustituida.
 */
export function appendLog(dir: string, text: string, now: Date = new Date(), source?: string): string {
  // Under the wiki lock: an atomic rewrite of the same file (rewritePage, sync) cannot drop this append.
  return followMemory(dir, (live) => withWikiLock(live, () => appendLogUnlocked(live, text, now, source)))
}

function appendLogUnlocked(dir: string, text: string, now: Date, source?: string): string {
  const [first = "", ...rest] = String(text ?? "").trim().split(/\r?\n/)
  const title = first.trim()
  if (!title) throw new Error("empty log entry")
  const sourceLine = source?.replace(/\s+/g, " ").trim()
  // Structure lines are only ours: a body line that starts like a heading or a `Superseded:` mark would split the entry
  // or hide it from recall. Escaped with or without a source (it used to be only with one).
  const body = rest.map((line) => (/^\s*(?:##\s|Superseded:)/i.test(line) ? `\\${line}` : line)).join("\n").trim()
  const rel = `log/${monthOf(now)}.md`
  const file = join(dir, rel)
  mkdirSync(dirname(file), { recursive: true })
  const head = existsSync(file) ? "" : `# Log ${monthOf(now)}\n\n`
  const lines = [body, sourceLine ? `Source: ${sourceLine}` : ""].filter(Boolean).join("\n")
  appendFileSync(file, `${head}## ${stamp(now)} · ${title}\n${lines ? `${lines}\n` : ""}\n`)
  return rel
}

/**
 * Is an entry with this title already in the log of the month of `now`? Compared case-insensitively
 * against the `## <stamp> · <title>` headings that appendLog writes. `monthsBack` also looks at that many
 * previous months (the `wiki` level checks the previous one too).
 */
export function logHasTitle(dir: string, title: string, now: Date = new Date(), monthsBack = 0): boolean {
  dir = liveDir(dir)
  const wanted = title.trim().toLowerCase()
  for (let back = 0; back <= monthsBack; back++) {
    const when = new Date(now.getFullYear(), now.getMonth() - back, 1)
    const file = join(dir, "log", `${monthOf(when)}.md`)
    if (!existsSync(file)) continue
    const found = readFileSync(file, "utf8")
      .split("\n")
      .some((line) => {
        const at = line.indexOf(" · ")
        return line.startsWith("## ") && at >= 0 && line.slice(at + 3).trim().toLowerCase() === wanted
      })
    if (found) return true
  }
  return false
}

/** Marca de origen al final de una viñeta de entidad: « ⟨src:user⟩» (2.2). Sin marca = anterior a 2.2. */
const SOURCE_TAG = / ⟨src:[a-z]+(?::[^⟩\n]{1,200})?⟩$/

/**
 * Does a rewrite of an entity page drop source tags that the old page had? Refuses (returns the reason) when a bullet
 * keeps its text but loses its ` ⟨src:x⟩` tag, or when the old page had tags and the new one has none.
 * Bullets that were condensed or merged into new text carry no tag of their own: that is allowed while any remain.
 */
export function droppedSourceTags(oldText: string, newText: string): string | undefined {
  const bullets = (text: string): string[] => text.replace(/\r\n/g, "\n").split("\n").map((line) => line.trim())
  const oldLines = bullets(oldText)
  const after = bullets(newText)
  const before = oldLines.filter((line) => SOURCE_TAG.test(line))
  if (before.length > 0) {
    if (!after.some((line) => SOURCE_TAG.test(line))) return "the page had source tags (⟨src:…⟩) and the new content has none: keep them"
    const lost = before.find((line) => after.includes(line.replace(SOURCE_TAG, "")))
    if (lost) return `a bullet lost its source tag: keep "${lost.slice(0, 80)}" as it is`
  }
  // Tag lock: a kept bullet keeps its exact tag. A changed tag (agent→user) or a new tag on an untagged bullet is refused.
  const tagOf = (line: string): string => SOURCE_TAG.exec(line)?.[0] ?? ""
  const oldTags = new Map<string, Set<string>>()
  for (const line of oldLines) {
    if (!line.startsWith("- ")) continue
    const text = line.replace(SOURCE_TAG, "")
    oldTags.set(text, (oldTags.get(text) ?? new Set()).add(tagOf(line)))
  }
  for (const line of after) {
    const tag = tagOf(line)
    if (!line.startsWith("- ") || !tag) continue
    const known = oldTags.get(line.replace(SOURCE_TAG, ""))
    if (known && !known.has(tag)) {
      return known.has("")
        ? `a bullet got a source tag it never had: remove${tag} from "${line.slice(0, 80)}"`
        : `a bullet changed its source tag: keep the original on "${line.slice(0, 80)}"`
    }
  }
  return undefined
}

export interface UpsertResult {
  /** Ruta relativa de la página (`entities/X.md`). */
  path: string
  created: boolean
  /** La línea exacta ya estaba en la sección: no se escribe nada. */
  duplicate: boolean
  /** Líneas de la página tras la operación. */
  lines: number
  overCap: boolean
  /** The exact bullet line written (`- text ⟨src:x⟩`); the ledger keeps it so a rollback can remove just that line. */
  bullet: string
}

/**
 * Crea la página de la entidad si no existe (desde `entityPageTemplate`) y añade `- line` bajo
 * la sección indicada. Si esa línea exacta ya está en la sección, no duplica. Con `source` (user, agent, tool,
 * approved) la viñeta termina en « ⟨src:<source>⟩».
 * Una página con más de `PAGE_LINE_CAP` líneas se escribe igualmente y se marca `overCap`.
 */
export function upsertEntity(
  dir: string,
  name: string,
  section: EntitySection,
  line: string,
  now: Date = new Date(),
  source?: string,
): UpsertResult {
  return followMemory(dir, (live) => withWikiLock(live, () => upsertEntityUnlocked(live, name, section, line, now, source)))
}

function upsertEntityUnlocked(
  dir: string,
  name: string,
  section: EntitySection,
  line: string,
  now: Date,
  source?: string,
): UpsertResult {
  void now
  if (!(ENTITY_SECTIONS as readonly string[]).includes(section)) throw new Error(`invalid section: "${section}"`)
  // With a source, a forged tag at the end of the text is dropped: the only tag is the one apex writes.
  const flatText = String(line ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim().replace(/^-\s+/, "")
  const text = source ? flatText.replace(SOURCE_TAG, "") : flatText
  if (!text) throw new Error("empty line")
  const bullet = `- ${text}`
  const tagged = source ? `${bullet} ⟨src:${source}⟩` : bullet
  const rel = entityRelPath(name)
  const file = join(dir, rel)
  const created = !existsSync(file)
  const page = created ? entityPageTemplate(name) : readFileSync(file, "utf8")
  const lines = page.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")

  let head = lines.findIndex((l) => l.trim() === `## ${section}`)
  if (head === -1) {
    lines.push("", `## ${section}`)
    head = lines.length - 1
  }
  let end = head + 1
  while (end < lines.length && !lines[end]!.startsWith("## ")) end++

  // The duplicate check ignores the source tag: the same text from another source is the same fact.
  if (lines.slice(head + 1, end).some((l) => l.trim().replace(SOURCE_TAG, "") === bullet)) {
    return { path: rel, created: false, duplicate: true, lines: lines.length, overCap: lines.length > PAGE_LINE_CAP, bullet: tagged }
  }

  // Tras la última línea con contenido de la sección (o tras su cabecera si está vacía).
  let at = head
  for (let i = head + 1; i < end; i++) if (lines[i]!.trim() !== "") at = i
  lines.splice(at + 1, 0, tagged)

  writeAtomic(file, `${lines.join("\n")}\n`)
  return { path: rel, created, duplicate: false, lines: lines.length, overCap: lines.length > PAGE_LINE_CAP, bullet: tagged }
}

export interface WikiHit {
  /** Ruta relativa de la página o del log. */
  path: string
  /** Línea (1-based). */
  line: number
  snippet: string
}

function markdownFiles(folder: string): string[] {
  try {
    if (!existsSync(folder)) return []
    return readdirSync(folder)
      .filter((name) => name.endsWith(".md") && !name.startsWith("."))
      .sort()
  } catch {
    return []
  }
}

/**
 * Búsqueda por palabras en `entities/*.md` y `log/*.md`, sin distinguir mayúsculas.
 * Un fichero sólo cuenta si contiene TODAS las palabras; dentro, cada línea con alguna palabra
 * es una coincidencia, ordenada por cuántas palabras trae. Solo lee dentro de la wiki.
 */
export function searchWiki(dir: string, query: string, limit = 8): WikiHit[] {
  dir = liveDir(dir)
  const words = [...new Set(String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean))]
  if (words.length === 0) return []
  const hits: (WikiHit & { score: number })[] = []
  for (const folder of FOLDERS) {
    for (const file of markdownFiles(join(dir, folder))) {
      const rel = `${folder}/${file}`
      let text: string
      try {
        text = readFileSync(join(dir, rel), "utf8")
      } catch {
        continue
      }
      const lower = text.toLowerCase()
      if (!words.every((word) => lower.includes(word))) continue
      text.split("\n").forEach((raw, index) => {
        const low = raw.toLowerCase()
        const score = words.filter((word) => low.includes(word)).length
        if (score > 0) hits.push({ path: rel, line: index + 1, snippet: raw.trim().slice(0, MAX_SNIPPET), score })
      })
    }
  }
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line)
  return hits.slice(0, Math.max(0, limit)).map(({ score: _score, ...hit }) => hit)
}

/**
 * Copia previa de una página en `<dir>/.history/<rel>.<sello>`. Devuelve la ruta relativa de la
 * copia, o null si la página no existe todavía.
 */
export function backupPage(dir: string, relPath: string, now: Date = new Date()): string | null {
  dir = liveDir(dir)
  const rel = checkRel(relPath)
  const file = join(dir, rel)
  if (!existsSync(file)) return null
  const backupRel = `.history/${rel}.${fileStamp(now)}`
  mkdirSync(dirname(join(dir, backupRel)), { recursive: true })
  copyFileSync(file, join(dir, backupRel))
  return backupRel
}

/**
 * Reescribe una página de `entities/` o `log/`: copia previa (backupPage) y escritura atómica.
 * Rechaza cualquier ruta fuera de esas carpetas.
 */
export function rewritePage(
  dir: string,
  relPath: string,
  content: string,
  now: Date = new Date(),
): { path: string; backup: string | null } {
  // Copy and write under the wiki lock: the copy is the page the rewrite replaces, so nothing may land between.
  return followMemory(dir, (live) => withWikiLock(live, () => {
    const rel = checkRel(relPath)
    const backup = backupPage(live, rel, now)
    writeAtomic(join(live, rel), content)
    return { path: rel, backup }
  }))
}

/** Mtime más reciente de las páginas y del log (0 si no hay nada). Sirve para saber si la wiki cambió. */
export function newestWikiMtime(dir: string): number {
  dir = liveDir(dir)
  let newest = 0
  for (const folder of FOLDERS) {
    for (const file of markdownFiles(join(dir, folder))) {
      try {
        newest = Math.max(newest, statSync(join(dir, folder, file)).mtimeMs)
      } catch {
        // desapareció entre el listado y la lectura: no cuenta
      }
    }
  }
  return newest
}

interface EntityPage {
  readonly rel: string
  readonly name: string
  readonly text: string
}

/** Páginas de `entities/` (sin el índice `_index.md`). Solo lee. */
function entityPages(dir: string): EntityPage[] {
  const pages: EntityPage[] = []
  for (const file of markdownFiles(join(dir, "entities"))) {
    if (file.startsWith("_")) continue
    try {
      pages.push({ rel: `entities/${file}`, name: file.slice(0, -".md".length), text: readFileSync(join(dir, "entities", file), "utf8") })
    } catch {
      // ilegible: se salta
    }
  }
  return pages
}

/** Líneas con contenido de una página, sin encabezados ni vacías, recortadas. */
function contentLines(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
}

export interface ConsolidationCandidate {
  /** Páginas implicadas (`entities/X.md`). */
  readonly paths: readonly string[]
  /** Motivo corto, en inglés (lo lee el bibliotecario). */
  readonly reason: string
}

/**
 * Candidatos a consolidar en `entities/`: páginas por encima de `maxLines`, páginas con nombres
 * casi iguales (sin mayúsculas, guiones, guiones bajos, puntos ni espacios) y páginas cuyo
 * contenido ya está entero en otra. Solo lee; nunca escribe.
 */
/**
 * Página retirada por una fusión: su contenido es solo `- merged into [[Destino]]` (la reescritura
 * no borra páginas). No cuenta para la consolidación: si no, el par fusionado volvería a salir como
 * «similar names» en cada pase (visto en vivo, 2026-12-09).
 */
export function isRedirectPage(text: string): boolean {
  const lines = text.replace(/\r\n/g, "\n").split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"))
  return lines.length > 0 && lines.every((line) => /^-\s*merged into \[\[[^\]]+\]\]\.?$/i.test(line))
}

export function consolidationCandidates(dir: string, maxLines: number = PAGE_LINE_CAP): ConsolidationCandidate[] {
  const pages = entityPages(dir).filter((page) => !isRedirectPage(page.text))
  const out: ConsolidationCandidate[] = []
  for (const page of pages) {
    const lines = page.text.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n").length
    if (lines > maxLines) out.push({ paths: [page.rel], reason: `${lines} lines (cap ${maxLines})` })
  }
  const byKey = new Map<string, string[]>()
  for (const page of pages) {
    const key = page.name.toLowerCase().replace(/[\s_.-]+/g, "")
    byKey.set(key, [...(byKey.get(key) ?? []), page.rel])
  }
  for (const rels of byKey.values()) {
    if (rels.length > 1) out.push({ paths: rels, reason: "similar names" })
  }
  const sets = pages.map((page) => ({ rel: page.rel, lines: new Set(contentLines(page.text)) }))
  for (const a of sets) {
    if (a.lines.size === 0) continue
    for (const b of sets) {
      if (a.rel === b.rel || b.lines.size === 0) continue
      const aInB = [...a.lines].every((line) => b.lines.has(line))
      const bInA = [...b.lines].every((line) => a.lines.has(line))
      // Iguales: se marca una sola vez (la del nombre menor).
      if (aInB && (!bInA || a.rel < b.rel)) out.push({ paths: [a.rel, b.rel], reason: `content of ${a.rel} already in ${b.rel}` })
    }
  }
  return out
}

/**
 * ¿Toca un pase de consolidación? Solo si pasó el intervalo (`everyHours`) desde el último pase Y
 * la wiki cambió después de él. Sin cambios no se gasta modelo.
 */
export function shouldConsolidate(lastAt: number, newestWikiMtime: number, now: number, everyHours: number): boolean {
  if (!(newestWikiMtime > lastAt)) return false
  return now - lastAt >= everyHours * 3_600_000
}

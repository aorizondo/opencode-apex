/**
 * Apex learn — almacén de propuestas, registro (ledger), skills aprendidas y vuelta atrás
 * (docs/design/LEARN.md, «Skills aprendidas» y «Registro y vuelta atrás»).
 *
 * Todo vive bajo `<stateDirectory>/apex/learn/` (inyectable en tests):
 *   - `proposals.json`: cola de propuestas (escrita bajo bloqueo de fichero).
 *   - `ledger.jsonl`: cada escritura que apex hace en disco, con copia previa para deshacerla.
 *   - `skills/<id>/SKILL.md`: skills aprendidas (`learned-` como prefijo).
 *   - `backups/<id>/<ts>/SKILL.md`: copia de una skill antes de cambiarla.
 *   - `suggestions/<id>.md`: cambios sugeridos a skills que no son de apex (nunca se editan solas).
 *
 * Las escrituras en la biblioteca de la persona (Hindsight, notas…) no pasan por aquí: apex no
 * conoce esos backends. Se entregan a la sesión de trabajo como texto aprobado (learn.ts).
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { withFileLock } from "./registry.js"
import { stateDirectory } from "./server-endpoint.js"
import { parseSkillFile, type PackagedSkill } from "./skills.js"
import { isLearnedSkillId, type Confidence, type ProposalType } from "./learn-proposals.js"

export type ProposalStatus = "queued" | "staged" | "approved" | "rejected" | "applied" | "delegated" | "discarded"

export interface StagedDecision {
  readonly action: "create" | "update" | "discard"
  readonly target?: string
  readonly note?: string
}

export interface StoredProposal {
  readonly id: string
  /** Raíz del árbol que la originó (a ella va el aviso de lo aprobado). */
  readonly rootID: string
  readonly project?: string
  readonly person?: string
  readonly type: ProposalType
  readonly title: string
  readonly body: string
  readonly evidence: string
  readonly confidence: Confidence
  readonly flags: readonly string[]
  readonly status: ProposalStatus
  readonly createdAt: number
  readonly updatedAt: number
  readonly staged?: StagedDecision
  readonly error?: string
  /** Learning passes that offered this proposal to the librarian without a decision. */
  readonly offers?: number
}

/**
 * Operaciones del registro. `wiki` y `consolidate` son escrituras de una página de entidad (con
 * copia previa, reversibles); `wiki-log` es una línea añadida al registro cronológico (no se
 * deshace: el log solo se añade); `wiki-rollback` anula una escritura de la wiki.
 */
export type LedgerOp =
  | "skill-write"
  | "skill-rollback"
  | "suggestion"
  | "delegate"
  | "wiki"
  | "wiki-log"
  | "wiki-rollback"
  | "consolidate"
  | "promote"

export interface LedgerEntry {
  readonly ts: number
  readonly op: LedgerOp
  readonly proposalID?: string
  readonly skillID?: string
  /** La skill no existía antes: deshacer = borrarla. */
  readonly created?: boolean
  /** Copia previa de la skill (si existía). */
  readonly backup?: string
  readonly path?: string
  readonly note?: string
}

const PROPOSALS_FILE = "proposals.json"
const LEDGER_FILE = "ledger.jsonl"

/** Directorio del almacén (por defecto bajo el estado de OpenCode). */
export function learnDirectory(base: string = stateDirectory()): string {
  return join(base, "apex", "learn")
}

export function writeAtomic(file: string, content: string): void {
  mkdirSync(join(file, ".."), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, content)
  renameSync(tmp, file)
}

/** Lista de propuestas; vacía si no hay fichero o está corrupto. */
export function readProposals(dir: string): StoredProposal[] {
  const file = join(dir, PROPOSALS_FILE)
  try {
    if (!existsSync(file)) return []
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown
    return Array.isArray(raw) ? (raw as StoredProposal[]) : []
  } catch (error) {
    console.error(`[apex.learn] could not read ${file}, ignored: ${String(error)}`)
    return []
  }
}

/** Aplica un cambio a la lista de propuestas bajo bloqueo y la devuelve. */
export function mutateProposals(dir: string, change: (list: StoredProposal[]) => StoredProposal[]): StoredProposal[] {
  const file = join(dir, PROPOSALS_FILE)
  return withFileLock(file, () => {
    const next = change(readProposals(dir))
    writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
    return next
  })
}

export function addProposals(dir: string, items: readonly StoredProposal[]): void {
  mutateProposals(dir, (list) => [...list, ...items])
}

/** Cambia una propuesta. Devuelve la nueva, o undefined si no existe. */
export function patchProposal(dir: string, id: string, patch: Partial<StoredProposal>, now: number = Date.now()): StoredProposal | undefined {
  let updated: StoredProposal | undefined
  mutateProposals(dir, (list) =>
    list.map((item) => {
      if (item.id !== id) return item
      updated = { ...item, ...patch, updatedAt: now }
      return updated
    }),
  )
  return updated
}

export function appendLedger(dir: string, entry: LedgerEntry): void {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, LEDGER_FILE)
  writeFileSync(file, `${JSON.stringify(entry)}\n`, { flag: "a" })
}

/**
 * Registro completo. Una línea corrupta (corte a mitad de escritura) se salta; las demás
 * cuentan. Antes, una sola línea mala dejaba el registro vacío y la vuelta atrás fallaba (oracle, 9).
 */
export function readLedger(dir: string): LedgerEntry[] {
  const file = join(dir, LEDGER_FILE)
  if (!existsSync(file)) return []
  const entries: LedgerEntry[] = []
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim().length === 0) continue
    try {
      const entry = JSON.parse(line) as LedgerEntry
      if (typeof entry === "object" && entry !== null && typeof entry.op === "string") entries.push(entry)
    } catch {
      console.error(`[apex.learn] corrupt line in ${file}, skipped`)
    }
  }
  return entries
}

// ---------------------------------------------------------------------------
// Skills aprendidas
// ---------------------------------------------------------------------------

export function learnedSkillPath(dir: string, id: string): string {
  return join(dir, "skills", id, "SKILL.md")
}

/**
 * Escribe (o reemplaza) una skill aprendida. Si ya existía, guarda su copia antes. Devuelve si
 * se creó y dónde quedó la copia. Id inválido → error (no se escribe nada).
 */
export function writeLearnedSkill(
  dir: string,
  skill: { readonly proposalID: string; readonly id: string; readonly description: string; readonly body: string },
  now: number = Date.now(),
): { created: boolean; backup?: string; path: string } {
  if (!isLearnedSkillId(skill.id)) throw new Error(`invalid skill id: ${skill.id}`)
  const path = learnedSkillPath(dir, skill.id)
  const created = !existsSync(path)
  let backup: string | undefined
  if (!created) {
    backup = join(dir, "backups", skill.id, String(now), "SKILL.md")
    mkdirSync(join(backup, ".."), { recursive: true })
    copyFileSync(path, backup)
  }
  const frontmatter = [
    "---",
    `name: ${skill.id}`,
    `description: ${skill.description.replace(/\s+/g, " ").trim()}`,
    "learned: true",
    "---",
    "",
  ].join("\n")
  writeAtomic(path, `${frontmatter}${skill.body.trim()}\n`)
  appendLedger(dir, { ts: now, op: "skill-write", proposalID: skill.proposalID, skillID: skill.id, created, path, ...(backup ? { backup } : {}) })
  return { created, path, ...(backup ? { backup } : {}) }
}

/** Clave de la pila de deshacer: `skill:<id>` o `wiki:<ruta absoluta de la página>`. */
function writeKey(entry: LedgerEntry): string | undefined {
  if (entry.op === "skill-write" && entry.skillID) return `skill:${entry.skillID}`
  if ((entry.op === "wiki" || entry.op === "consolidate") && entry.path) return `wiki:${entry.path}`
  return undefined
}

function undoKey(entry: LedgerEntry): string | undefined {
  if (entry.op === "skill-rollback" && entry.skillID) return `skill:${entry.skillID}`
  if (entry.op === "wiki-rollback" && entry.path) return `wiki:${entry.path}`
  return undefined
}

/**
 * Escritura más reciente que sigue sin deshacer y cuya clave cumple `wanted`. Cada vuelta atrás
 * anula la escritura más reciente de su clave que aún no esté anulada (pila por clave): dos
 * vueltas seguidas deshacen dos escrituras, no la misma dos veces.
 */
export function findUndoable(dir: string, wanted: (key: string) => boolean): LedgerEntry | undefined {
  const ledger = readLedger(dir)
  const pendingUndo = new Map<string, number>()
  for (let i = ledger.length - 1; i >= 0; i--) {
    const entry = ledger[i]!
    const undo = undoKey(entry)
    if (undo) {
      pendingUndo.set(undo, (pendingUndo.get(undo) ?? 0) + 1)
      continue
    }
    const key = writeKey(entry)
    if (!key) continue
    const pending = pendingUndo.get(key) ?? 0
    if (pending > 0) {
      pendingUndo.set(key, pending - 1)
      continue
    }
    if (wanted(key)) return entry
  }
  return undefined
}

/**
 * Deshace la última escritura de una skill (`which` = id, o `last` para la más reciente sin
 * deshacer). Si era nueva, la borra; si cambiaba una existente, restaura la copia.
 */
export function rollbackSkill(dir: string, which: string, now: number = Date.now()): { ok: boolean; message: string; skillID?: string } {
  const target = findUndoable(dir, (key) => key.startsWith("skill:") && (which === "last" || key === `skill:${which}`))
  if (!target?.skillID) return { ok: false, message: `nothing to undo (${which})` }
  const skillID = target.skillID
  const path = learnedSkillPath(dir, skillID)
  if (target.created) {
    rmSync(join(dir, "skills", skillID), { recursive: true, force: true })
  } else if (target.backup && existsSync(target.backup)) {
    copyFileSync(target.backup, path)
  } else {
    return { ok: false, message: `no copy to restore ${skillID}` }
  }
  appendLedger(dir, { ts: now, op: "skill-rollback", skillID })
  return { ok: true, skillID, message: target.created ? `${skillID} deleted (was new)` : `${skillID} restored to previous version` }
}

/**
 * Deshace la última escritura de la wiki (la más reciente sin deshacer, de entidades): restaura
 * su copia previa, o borra la página si era nueva. Las líneas del registro cronológico no se
 * deshacen (el log solo se añade).
 */
export function rollbackWiki(dir: string, now: number = Date.now()): { ok: boolean; message: string; path?: string } {
  const target = findUndoable(dir, (key) => key.startsWith("wiki:"))
  if (!target?.path) return { ok: false, message: "no wiki write to undo" }
  const page = target.path
  const name = basename(page)
  // Solo las páginas de entidades: nunca se borra nada fuera de ahí.
  if (basename(dirname(page)) !== "entities") return { ok: false, message: `path outside entities/: ${name}` }
  if (target.created) {
    rmSync(page, { force: true })
  } else if (target.backup && existsSync(target.backup)) {
    writeAtomic(page, readFileSync(target.backup, "utf8"))
  } else {
    return { ok: false, message: `no copy to restore ${name}` }
  }
  appendLedger(dir, { ts: now, op: "wiki-rollback", path: page, ...(target.note ? { note: target.note } : {}) })
  return { ok: true, path: page, message: target.created ? `${name} deleted (was new)` : `${name} restored to previous version` }
}

const CONSOLIDATE_FILE = "consolidate.json"

/** Instante (ms) del último pase de consolidación guardado en el almacén; 0 si no hay. */
export function readConsolidatedAt(dir: string): number {
  try {
    const raw = JSON.parse(readFileSync(join(dir, CONSOLIDATE_FILE), "utf8")) as { lastAt?: unknown }
    return typeof raw.lastAt === "number" ? raw.lastAt : 0
  } catch {
    return 0
  }
}

export function writeConsolidatedAt(dir: string, lastAt: number): void {
  writeAtomic(join(dir, CONSOLIDATE_FILE), `${JSON.stringify({ lastAt })}\n`)
}

/**
 * Skills aprendidas que hay en disco, en el formato que carga `ctx.skill.transform`. `skip`: ids
 * que no se cargan (archivadas, core/learn-usage.ts); siguen en disco.
 */
export function loadLearnedSkills(dir: string, skip: ReadonlySet<string> = new Set()): PackagedSkill[] {
  const root = join(dir, "skills")
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isLearnedSkillId(entry.name) && !skip.has(entry.name) && existsSync(join(root, entry.name, "SKILL.md")))
    .map((entry) => {
      const path = join(root, entry.name, "SKILL.md")
      return parseSkillFile(entry.name, path, readFileSync(path, "utf8"))
    })
}

/** Sugerencia para una skill que no es de apex (nunca se edita sola). */
export function writeSuggestion(dir: string, proposalID: string, id: string, text: string, now: number = Date.now()): string {
  const path = join(dir, "suggestions", `${id}.md`)
  writeAtomic(path, `${text.trim()}\n`)
  appendLedger(dir, { ts: now, op: "suggestion", proposalID, path })
  return path
}

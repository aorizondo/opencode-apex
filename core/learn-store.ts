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
import { join } from "node:path"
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
}

export type LedgerOp = "skill-write" | "skill-rollback" | "suggestion" | "delegate"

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

function writeAtomic(file: string, content: string): void {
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
    console.error(`[apex.learn] no se pudo leer ${file}, se ignora: ${String(error)}`)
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
      console.error(`[apex.learn] línea corrupta en ${file}, se salta`)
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
  if (!isLearnedSkillId(skill.id)) throw new Error(`id de skill no válido: ${skill.id}`)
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

/**
 * Deshace la última escritura de una skill (`which` = id, o `last` para la más reciente sin
 * deshacer). Si era nueva, la borra; si cambiaba una existente, restaura la copia.
 */
export function rollbackSkill(dir: string, which: string, now: number = Date.now()): { ok: boolean; message: string; skillID?: string } {
  // Cada vuelta atrás anula la escritura más reciente de su skill que aún no esté anulada
  // (pila por skill): dos vueltas seguidas deshacen dos escrituras, no la misma dos veces.
  const ledger = readLedger(dir)
  const pendingUndo = new Map<string, number>()
  let target: LedgerEntry | undefined
  for (let i = ledger.length - 1; i >= 0; i--) {
    const entry = ledger[i]!
    if (!entry.skillID) continue
    if (entry.op === "skill-rollback") {
      pendingUndo.set(entry.skillID, (pendingUndo.get(entry.skillID) ?? 0) + 1)
      continue
    }
    if (entry.op !== "skill-write") continue
    const pending = pendingUndo.get(entry.skillID) ?? 0
    if (pending > 0) {
      pendingUndo.set(entry.skillID, pending - 1)
      continue
    }
    if (which === "last" || which === entry.skillID) {
      target = entry
      break
    }
  }
  if (!target?.skillID) return { ok: false, message: `no hay escritura que deshacer (${which})` }
  const skillID = target.skillID
  const path = learnedSkillPath(dir, skillID)
  if (target.created) {
    rmSync(join(dir, "skills", skillID), { recursive: true, force: true })
  } else if (target.backup && existsSync(target.backup)) {
    copyFileSync(target.backup, path)
  } else {
    return { ok: false, message: `no hay copia para restaurar ${skillID}` }
  }
  appendLedger(dir, { ts: now, op: "skill-rollback", skillID })
  return { ok: true, skillID, message: target.created ? `${skillID} borrada (era nueva)` : `${skillID} restaurada a su versión anterior` }
}

/** Skills aprendidas que hay en disco, en el formato que carga `ctx.skill.transform`. */
export function loadLearnedSkills(dir: string): PackagedSkill[] {
  const root = join(dir, "skills")
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isLearnedSkillId(entry.name) && existsSync(join(root, entry.name, "SKILL.md")))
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

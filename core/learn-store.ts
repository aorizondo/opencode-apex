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
import { tryFileLock, withFileLock } from "./registry.js"
import { stateDirectory } from "./server-endpoint.js"
import { parseSkillFile, type PackagedSkill } from "./skills.js"
import { expiredPending, isLearnedSkillId, SIGHTINGS_MAX, type Confidence, type ProposalType, type Sighting, type WriteSource } from "./learn-proposals.js"
import type { JudgeDecision } from "./learn-judge.js"
import { mtimeMs, withWikiLock } from "./wiki.js"
import { assertWritable, forwardPath } from "./memory-home.js"
import { personSay } from "./speaking.js"
import { EN, ES } from "./text/learn-text.js"

const say = personSay(EN, ES)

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
  /** Who vouched for it when it was written (2.2). */
  readonly source?: WriteSource
  /** 2.4.15, skills only: `project` = it belongs to the project `projectId` and is written in that project's skills folder. */
  readonly scope?: "project"
  readonly projectId?: string
  /** 2.5.4: later sightings of the same item (title match), folded into this proposal instead of a new row. */
  readonly seen?: readonly Sighting[]
  /** 2.5.4, skills: the earlier proposals whose recurrence let this skill through the gate. */
  readonly matched?: readonly string[]
  /** `autoApply: "wiki"`: what the judge decided and why (core/learn-judge.ts). */
  readonly judge?: JudgeDecision
  /** `autoApply: "wiki"`: why it waits for the person, when the code decided it and not the judge. */
  readonly waits?: string
  /** 2.5.4: brought back from the archive; the expiry clock starts again here. */
  readonly restoredAt?: number
}

/** 2.5.4: an expired pending proposal in `proposals-archive.json`, restorable. */
export interface ArchivedProposal extends StoredProposal {
  readonly archivedAt: number
}

/**
 * Operaciones del registro. `wiki` y `consolidate` son escrituras de una página de entidad (con
 * copia previa, reversibles); `wiki-log` es una entrada añadida al registro cronológico (desde 2.2 lleva
 * una línea `Source: … · <prop_id>` y se quita con `wiki-log-rollback`; las anteriores, a mano);
 * `wiki-rollback` anula una escritura de entidad de la wiki; `wiki-bullet-rollback` (2.2) quita solo la viñeta de una
 * propuesta cuando otras escrituras posteriores siguen en la misma página: no toca la pila de deshacer de la página.
 */
export type LedgerOp =
  | "skill-write"
  | "skill-rollback"
  | "suggestion"
  | "delegate"
  | "wiki"
  | "wiki-log"
  | "wiki-log-rollback"
  | "wiki-rollback"
  | "wiki-bullet-rollback"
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
  /** Who vouched for the write (user, agent, tool, approved). */
  readonly source?: string
  /** `wiki` ops: the exact bullet line written to the entity page (a rollback by proposal removes just that line). */
  readonly bullet?: string
  /**
   * Page ops (`wiki`, `consolidate`, `wiki-rollback`, `wiki-bullet-rollback`, 2.3+): the page's mtime (ms) right after
   * apex wrote it. A later mtime means something else (memory sync, the person) touched the page: the entity undo then
   * removes only the bullet. Absent before 2.3.
   */
  readonly writtenAt?: number
}

const PROPOSALS_FILE = "proposals.json"
const ARCHIVE_FILE = "proposals-archive.json"
const LEDGER_FILE = "ledger.jsonl"
const JUDGE_CALLS_FILE = "judge-calls.json"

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

/**
 * Takes one judge call of the local day's budget (`autoApply: "wiki"`, core/learn-auto.ts). The check and the count are one step
 * under the file lock of `judge-calls.json`, so two passes at once cannot both take the last call. False, and the item waits, when
 * the budget is spent and also when that cannot be known: no lock within `waitMs`, or a count that cannot be read or saved. A
 * corrupt count is replaced by a spent day, so the next day starts again.
 */
export function takeJudgeCall(dir: string, now: number, cap: number, waitMs = 2_000): boolean {
  const file = join(dir, JUDGE_CALLS_FILE)
  const day = new Date(now).toDateString()
  const save = (count: number) => writeAtomic(file, JSON.stringify({ day, count }))
  try {
    return (
      tryFileLock(file, () => {
        if (!existsSync(file)) {
          save(1)
          return cap > 0
        }
        const stored = storedCalls(readFileSync(file, "utf8"))
        if (!stored) {
          save(cap)
          return false
        }
        const count = stored.day === day ? stored.count : 0
        if (count >= cap) return false
        save(count + 1)
        return true
      }, waitMs) ?? false
    )
  } catch {
    return false
  }
}

/** The stored count, or undefined when it is not one. */
function storedCalls(text: string): { readonly day: string; readonly count: number } | undefined {
  try {
    const value = JSON.parse(text) as { day?: unknown; count?: unknown } | null
    return typeof value?.day === "string" && !Number.isNaN(Date.parse(value.day)) && Number.isInteger(value.count) && (value.count as number) >= 0 ? { day: value.day, count: value.count as number } : undefined
  } catch {
    return undefined
  }
}

/** Folds one more sighting into a pending proposal (2.5.4). Undefined when it is gone or no longer pending. */
export function addSighting(dir: string, id: string, sighting: Sighting, now: number = Date.now()): StoredProposal | undefined {
  let updated: StoredProposal | undefined
  mutateProposals(dir, (list) =>
    list.map((item) => {
      if (item.id !== id || (item.status !== "queued" && item.status !== "staged")) return item
      updated = { ...item, seen: [...(item.seen ?? []), sighting].slice(-SIGHTINGS_MAX), updatedAt: now }
      return updated
    }),
  )
  return updated
}

/** Archived proposals (expired from the queue); empty when there is no file or it is corrupt. */
export function readArchive(dir: string): ArchivedProposal[] {
  const file = join(dir, ARCHIVE_FILE)
  try {
    if (!existsSync(file)) return []
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown
    return Array.isArray(raw) ? (raw as ArchivedProposal[]) : []
  } catch (error) {
    console.error(`[apex.learn] could not read ${file}, ignored: ${String(error)}`)
    return []
  }
}

/** 2.5.4: the archive file is not a readable list. Nothing was written over it; `copy` is the copy kept aside. */
export class ArchiveUnreadable extends Error {
  constructor(
    readonly path: string,
    readonly copy: string,
    cause: string,
  ) {
    super(`archive ${path} is unreadable (${cause}); a copy is at ${copy}; nothing was written`)
  }
}

/**
 * The archive, read for a write. A corrupt file is never read as empty and overwritten: a copy goes aside once
 * (`proposals-archive.json.corrupt`) and this throws ArchiveUnreadable, so expiry and restore change nothing until a
 * person repairs or removes the file.
 */
function archiveForWrite(dir: string): ArchivedProposal[] {
  const file = join(dir, ARCHIVE_FILE)
  if (!existsSync(file)) return []
  let cause: string
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown
    if (Array.isArray(raw)) return raw as ArchivedProposal[]
    cause = "not a list"
  } catch (error) {
    cause = String(error)
  }
  const copy = `${file}.corrupt`
  if (!existsSync(copy)) copyFileSync(file, copy)
  throw new ArchiveUnreadable(file, copy, cause)
}

/**
 * Moves pending proposals not seen for `days` to `proposals-archive.json` (never deleted). Both files change under the
 * proposals lock, so two processes cannot archive the same item twice. Returns what moved. Throws ArchiveUnreadable when
 * the archive is corrupt; then nothing moves.
 */
export function archiveExpired(dir: string, now: number, days?: number): ArchivedProposal[] {
  let moved: ArchivedProposal[] = []
  mutateProposals(dir, (list) => {
    const expired = new Set(expiredPending(list, now, days).map((item) => item.id))
    if (expired.size === 0) return list
    const archive = archiveForWrite(dir)
    moved = list.filter((item) => expired.has(item.id)).map((item) => ({ ...item, archivedAt: now }))
    writeAtomic(join(dir, ARCHIVE_FILE), `${JSON.stringify([...archive, ...moved], null, 2)}\n`)
    return list.filter((item) => !expired.has(item.id))
  })
  return moved
}

/**
 * Brings archived proposals back to the queue with their status (`all` or ids). Returns what came back. Each id comes
 * back once (2.5.4): an id archived twice comes back as its latest copy, and an id already in the queue is not added
 * again; every archived copy of a restored id leaves the archive. Throws ArchiveUnreadable when the archive is corrupt.
 */
export function restoreArchived(dir: string, ids: readonly string[], now: number = Date.now()): StoredProposal[] {
  const every = ids.some((id) => id.toLowerCase() === "all")
  let restored: StoredProposal[] = []
  mutateProposals(dir, (list) => {
    const archive = archiveForWrite(dir)
    const latest = new Map<string, ArchivedProposal>()
    for (const item of archive) if (every || ids.includes(item.id)) latest.set(item.id, item)
    if (latest.size === 0) return list
    const live = new Set(list.map((item) => item.id))
    restored = [...latest.values()].filter((item) => !live.has(item.id)).map(({ archivedAt: _archivedAt, ...item }) => ({ ...item, restoredAt: now, updatedAt: now }))
    writeAtomic(join(dir, ARCHIVE_FILE), `${JSON.stringify(archive.filter((item) => !latest.has(item.id)), null, 2)}\n`)
    return [...list, ...restored]
  })
  return restored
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
      if (typeof entry === "object" && entry !== null && typeof entry.op === "string") {
        // After a memory move the old absolute paths mean the same files in the new folder (core/memory-home.ts).
        entries.push(typeof entry.path === "string" ? { ...entry, path: forwardPath(entry.path) } : entry)
      }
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
  /** A project's own skills folder (`<global dir>/project/<id>/skills`, core/project-config.ts): the skill goes there instead of the store. */
  skillsRoot?: string,
  /** 2.4.16: the skill goes to OpenCode's skills folder (`memory.store: "opencode"`): marked in its frontmatter as written by apex. */
  mark = false,
): { created: boolean; backup?: string; path: string } {
  if (!isLearnedSkillId(skill.id)) throw new Error(`invalid skill id: ${skill.id}`)
  const path = skillsRoot ? join(skillsRoot, skill.id, "SKILL.md") : learnedSkillPath(dir, skill.id)
  assertWritable(path)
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
    ...(mark ? ["apex: learned"] : []),
    "---",
    "",
  ].join("\n")
  writeAtomic(path, `${frontmatter}${skill.body.trim()}\n`)
  appendLedger(dir, { ts: now, op: "skill-write", proposalID: skill.proposalID, skillID: skill.id, created, path, ...(backup ? { backup } : {}) })
  return { created, path, ...(backup ? { backup } : {}) }
}

/** Clave de la pila de deshacer: `skill:<id>`, `wiki:<ruta absoluta de la página>` o `log:<prop_id>`. */
function writeKey(entry: LedgerEntry): string | undefined {
  if (entry.op === "skill-write" && entry.skillID) return `skill:${entry.skillID}`
  if ((entry.op === "wiki" || entry.op === "consolidate") && entry.path) return `wiki:${entry.path}`
  if (entry.op === "wiki-log" && entry.proposalID) return `log:${entry.proposalID}`
  return undefined
}

function undoKey(entry: LedgerEntry): string | undefined {
  if (entry.op === "skill-rollback" && entry.skillID) return `skill:${entry.skillID}`
  if (entry.op === "wiki-rollback" && entry.path) return `wiki:${entry.path}`
  if (entry.op === "wiki-log-rollback" && entry.proposalID) return `log:${entry.proposalID}`
  return undefined
}

/**
 * Escritura más reciente que sigue sin deshacer y cuya clave cumple `wanted`. Cada vuelta atrás
 * anula la escritura más reciente de su clave que aún no esté anulada (pila por clave): dos
 * vueltas seguidas deshacen dos escrituras, no la misma dos veces.
 */
export function findUndoable(dir: string, wanted: (key: string, entry: LedgerEntry) => boolean): LedgerEntry | undefined {
  const ledger = readLedger(dir)
  const pendingUndo = new Map<string, number>()
  // Writes whose bullet was removed on its own (wiki-bullet-rollback): done, and they leave the page's stack alone.
  const bulletUndone = new Map<string, number>()
  for (let i = ledger.length - 1; i >= 0; i--) {
    const entry = ledger[i]!
    if (entry.op === "wiki-bullet-rollback" && entry.proposalID && entry.path) {
      const mark = `${entry.proposalID}\u0000${entry.path}`
      bulletUndone.set(mark, (bulletUndone.get(mark) ?? 0) + 1)
      continue
    }
    const undo = undoKey(entry)
    if (undo) {
      pendingUndo.set(undo, (pendingUndo.get(undo) ?? 0) + 1)
      continue
    }
    const key = writeKey(entry)
    if (!key) continue
    if (entry.op === "wiki" && entry.proposalID && entry.path) {
      const mark = `${entry.proposalID}\u0000${entry.path}`
      const done = bulletUndone.get(mark) ?? 0
      if (done > 0) {
        bulletUndone.set(mark, done - 1)
        continue
      }
    }
    const pending = pendingUndo.get(key) ?? 0
    if (pending > 0) {
      pendingUndo.set(key, pending - 1)
      continue
    }
    if (wanted(key, entry)) return entry
  }
  return undefined
}

/**
 * Deshace la última escritura de una skill (`which` = id, o `last` para la más reciente sin
 * deshacer). Si era nueva, la borra; si cambiaba una existente, restaura la copia.
 */
export function rollbackSkill(dir: string, which: string, now: number = Date.now()): { ok: boolean; message: string; skillID?: string } {
  const target = findUndoable(dir, (key) => key.startsWith("skill:") && (which === "last" || key === `skill:${which}`))
  if (!target?.skillID) return { ok: false, message: say("nothingToUndo", { which }) }
  const skillID = target.skillID
  // The ledger says where the write went (the store, or a project's own skills folder); older entries carry the store path.
  const recorded = target.path && target.path.endsWith(join(skillID, "SKILL.md")) ? target.path : undefined
  const path = recorded ?? learnedSkillPath(dir, skillID)
  assertWritable(path)
  if (target.created) {
    rmSync(dirname(path), { recursive: true, force: true })
  } else if (target.backup && existsSync(target.backup)) {
    copyFileSync(target.backup, path)
  } else {
    return { ok: false, message: say("noCopy", { name: skillID }) }
  }
  appendLedger(dir, { ts: now, op: "skill-rollback", skillID })
  return { ok: true, skillID, message: say(target.created ? "deletedNew" : "restored", { name: skillID }) }
}

/** Result of an undo. `unfixable`: the write cannot be undone by apex (a pre-2.2 log entry); the loops skip it. */
interface UndoResult {
  readonly ok: boolean
  readonly message: string
  readonly path?: string
  readonly skillID?: string
  readonly unfixable?: boolean
}

/** Heading that wiki.ts appendLog writes for a log entry (kept in step with it). */
const LOG_HEADING = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · /
/** Last line of a 2.2 log entry: who vouched for it and which proposal it came from. */
const LOG_SOURCE = /^Source: (?:user|agent|tool|approved) · (\S+)$/

/**
 * The log entry (heading to the next heading, or to the end) whose last non-empty line is
 * `Source: … · <id>`. Line indexes in `lines`; undefined if there is none (pre-2.2 entry).
 */
export function findLogEntry(lines: readonly string[], id: string): { start: number; end: number } | undefined {
  const heads = lines.flatMap((line, index) => (LOG_HEADING.test(line) ? [index] : []))
  for (let n = 0; n < heads.length; n++) {
    const start = heads[n]!
    const end = heads[n + 1] ?? lines.length
    let last = end - 1
    while (last > start && (lines[last] ?? "").trim() === "") last--
    if (LOG_SOURCE.exec(lines[last] ?? "")?.[1] === id) return { start, end }
  }
  return undefined
}

/**
 * Removes the log entry of a proposal from its log file: a copy of the whole file goes to
 * `backups/log/<ts>/` first, then the file is rewritten atomically. Entries from before 2.2 have no Source line:
 * apex does not guess, it says so and leaves the entry for the person to edit by hand.
 */
function undoLogEntry(dir: string, target: LedgerEntry, now: number): UndoResult {
  const file = target.path
  const id = target.proposalID
  const name = file ? basename(file) : "(none)"
  if (!file || !id) return { ok: false, unfixable: true, message: say("noPath") }
  if (basename(dirname(file)) !== "log") return { ok: false, unfixable: true, message: say("outside", { folder: "log/", name }) }
  const title = target.note ? ` "${target.note}"` : ""
  const byHand = say("logByHand", { title, id, name })
  if (!existsSync(file)) return { ok: false, unfixable: true, message: byHand }
  const lines = readFileSync(file, "utf8").split("\n")
  const found = findLogEntry(lines, id)
  if (!found) return { ok: false, unfixable: true, message: byHand }
  const backup = join(dir, "backups", "log", String(now), name)
  mkdirSync(dirname(backup), { recursive: true })
  copyFileSync(file, backup)
  lines.splice(found.start, found.end - found.start)
  writeAtomic(file, lines.join("\n"))
  appendLedger(dir, { ts: now, op: "wiki-log-rollback", proposalID: id, path: file, backup, ...(target.note ? { note: target.note } : {}) })
  return { ok: true, path: file, message: say("logRemoved", { title, name, backup }) }
}

/** Same ledger write (a ledger is append-only, so these fields identify an entry). */
function sameWrite(a: LedgerEntry, b: LedgerEntry): boolean {
  return a.ts === b.ts && a.op === b.op && a.path === b.path && a.proposalID === b.proposalID && a.backup === b.backup
}

/**
 * Removes just the bullet one proposal wrote, when later writes sit on the page after it: the whole-page restore
 * would erase them. A copy of the page goes to `backups/entities/<ts>/` first. The ledger op it records leaves the
 * page's undo stack alone. No bullet recorded or not on the page: apex does not guess, the entry is for the person to edit.
 */
function undoBullet(dir: string, target: LedgerEntry, now: number): UndoResult {
  const page = target.path ?? ""
  const name = basename(page)
  const title = target.note ? ` "${target.note}"` : ""
  const byHand = say(target.bullet ? "bulletGone" : "bulletUnknown", { name, title, id: target.proposalID ?? "?" })
  if (!target.bullet || !target.proposalID || !existsSync(page)) return { ok: false, unfixable: true, message: byHand }
  const lines = readFileSync(page, "utf8").split("\n")
  const at = lines.findIndex((line) => line.trim() === target.bullet)
  if (at < 0) return { ok: false, unfixable: true, message: byHand }
  const backup = join(dir, "backups", "entities", String(now), name)
  mkdirSync(dirname(backup), { recursive: true })
  copyFileSync(page, backup)
  lines.splice(at, 1)
  writeAtomic(page, lines.join("\n"))
  const writtenAt = mtimeMs(page)
  appendLedger(dir, {
    ts: now,
    op: "wiki-bullet-rollback",
    proposalID: target.proposalID,
    path: page,
    bullet: target.bullet,
    backup,
    ...(target.note ? { note: target.note } : {}),
    ...(writtenAt !== undefined ? { writtenAt } : {}),
  })
  return { ok: true, path: page, message: say("bulletRemoved", { title, name, backup }) }
}

/**
 * Bullets removed on their own from this page before `target` was written (their proposals' writes precede it):
 * they are in `target`'s backup, so restoring it must take them out again.
 */
function bulletsRemovedBefore(dir: string, target: LedgerEntry): string[] {
  const ledger = readLedger(dir)
  const at = ledger.findIndex((entry) => sameWrite(entry, target))
  const earlier = new Set(ledger.slice(0, Math.max(0, at)).filter((entry) => entry.op === "wiki" && entry.path === target.path).map((entry) => entry.proposalID))
  return ledger.flatMap((entry) => (entry.op === "wiki-bullet-rollback" && entry.path === target.path && entry.bullet && earlier.has(entry.proposalID) ? [entry.bullet] : []))
}

/** Slack between a ledger entry's `ts` and the mtime of the write it records, for entries without `writtenAt`. */
const LEGACY_WRITE_SLACK_MS = 2000

/** The page's mtime right after apex's last write to it (latest ledger entry with `writtenAt`). Undefined before 2.3. */
function lastApexMtime(dir: string, page: string): number | undefined {
  let found: number | undefined
  for (const entry of readLedger(dir)) if (entry.path === page && entry.writtenAt !== undefined) found = entry.writtenAt
  return found
}

/**
 * Entity page. When the write is the newest live one on its page: restores the previous copy, or deletes the page if
 * it was new. When later writes sit on top: removes only that proposal's bullet (undoBullet). Never touches anything
 * outside entities/.
 */
function undoEntityWrite(dir: string, target: LedgerEntry, now: number): UndoResult {
  const page = target.path ?? ""
  const name = basename(page)
  // Solo las páginas de entidades: nunca se borra nada fuera de ahí.
  if (basename(dirname(page)) !== "entities") return { ok: false, message: say("outside", { folder: "entities/", name }) }
  const newest = findUndoable(dir, (key) => key === writeKey(target))
  if (newest && !sameWrite(newest, target)) return undoBullet(dir, target, now)
  // Something else (memory sync, the person) touched the page after apex's last write to it: a whole-page restore
  // would erase that. Apex's own writes (this undo's included) are recorded with `writtenAt`, so they do not count.
  // Pre-2.3 entries have no `writtenAt`: the entry's own timestamp (plus the write's own latency) stands in, but only
  // when the bullet is recorded, so the fallback has something to remove (otherwise the whole-page restore stays).
  const known = lastApexMtime(dir, page) ?? (target.bullet ? target.ts + LEGACY_WRITE_SLACK_MS : undefined)
  const touched = mtimeMs(page)
  if (known !== undefined && touched !== undefined && touched > known) return undoBullet(dir, target, now)
  if (target.created) {
    rmSync(page, { force: true })
  } else if (target.backup && existsSync(target.backup)) {
    const gone = new Set(bulletsRemovedBefore(dir, target))
    const restored = readFileSync(target.backup, "utf8").split("\n").filter((line) => !gone.has(line.trim()))
    writeAtomic(page, restored.join("\n"))
  } else {
    return { ok: false, message: say("noCopy", { name }) }
  }
  const writtenAt = mtimeMs(page)
  appendLedger(dir, { ts: now, op: "wiki-rollback", path: page, ...(target.note ? { note: target.note } : {}), ...(writtenAt !== undefined ? { writtenAt } : {}) })
  return { ok: true, path: page, message: say(target.created ? "deletedNew" : "restored", { name }) }
}

/** Undo of one ledger write, by kind. The entry must be the newest undoable one of its key. */
function undoEntry(dir: string, target: LedgerEntry, now: number): UndoResult {
  if (target.op === "wiki-log") return undoUnderWikiLock(target, () => undoLogEntry(dir, target, now))
  if (target.op === "skill-write" && target.skillID) {
    const result = rollbackSkill(dir, target.skillID, now)
    return { ok: result.ok, message: result.message, ...(result.skillID ? { skillID: result.skillID } : {}) }
  }
  return undoUnderWikiLock(target, () => undoEntityWrite(dir, target, now))
}

/** Wiki undos run under the wiki lock (core/wiki.ts): the page read and the page write are one step. */
function undoUnderWikiLock(target: LedgerEntry, run: () => UndoResult): UndoResult {
  // `path` is <wiki>/entities/X.md or <wiki>/log/YYYY-MM.md: two levels up is the wiki dir.
  return target.path ? withWikiLock(dirname(dirname(target.path)), run) : run()
}

const isWikiKey = (key: string): boolean => key.startsWith("wiki:") || key.startsWith("log:")

/** Skipped writes (pre-2.2 log entries, bullets to edit by hand) for a message: the first 5, then «… +N more». */
function skippedText(skipped: readonly string[]): string[] {
  return skipped.length > 5 ? [...skipped.slice(0, 5), say("moreSkipped", { n: skipped.length - 5 })] : [...skipped]
}

/**
 * Undoes the newest undoable write whose key `accept`s, and the other undoable wiki and log writes of the
 * same proposal (an applied proposal with an entity wrote both). Pre-2.2 log entries cannot be undone by apex:
 * they are skipped and named in the message. `empty` is the answer when nothing is left to undo.
 */
function rollbackNewest(dir: string, now: number, accept: (key: string) => boolean, empty: string): UndoResult {
  const skipped: string[] = []
  const blocked = new Set<string>()
  let first: UndoResult | undefined
  const lines: string[] = []
  for (;;) {
    const target = findUndoable(dir, (key) => accept(key) && !blocked.has(key))
    if (!target) break
    const result = undoEntry(dir, target, now)
    if (result.unfixable) {
      blocked.add(writeKey(target) ?? "")
      skipped.push(result.message)
      continue
    }
    if (!result.ok) return { ...result, message: [result.message, ...skippedText(skipped)].join("; ") }
    first = result
    lines.push(result.message)
    const proposal = target.proposalID
    if (proposal && target.op !== "skill-write") {
      for (;;) {
        const sibling = findUndoable(dir, (key, entry) => isWikiKey(key) && entry.proposalID === proposal && !blocked.has(key))
        if (!sibling) break
        const more = undoEntry(dir, sibling, now)
        if (more.unfixable) {
          blocked.add(writeKey(sibling) ?? "")
          skipped.push(more.message)
          continue
        }
        lines.push(more.message)
        if (!more.ok) break
      }
    }
    break
  }
  if (!first) return { ok: false, message: skipped.length > 0 ? skippedText(skipped).join("; ") : empty }
  return { ...first, message: [...lines, ...skippedText(skipped)].join("; ") }
}

/**
 * Deshace la última escritura de la wiki (la más reciente sin deshacer: una página de entidad o, desde 2.2, una
 * entrada del registro): restaura su copia previa, o borra la página si era nueva, o quita la entrada. Si esa
 * propuesta escribió también otra cosa en la wiki, se deshace con ella.
 */
export function rollbackWiki(dir: string, now: number = Date.now()): { ok: boolean; message: string; path?: string } {
  const { ok, message, path } = rollbackNewest(dir, now, isWikiKey, say("noWikiWrite"))
  return { ok, message, ...(path ? { path } : {}) }
}

/** `last`: la escritura más reciente sin deshacer, de skills, entidades o registro. */
export function rollbackLast(dir: string, now: number = Date.now()): { ok: boolean; message: string; skillID?: string } {
  const { ok, message, skillID } = rollbackNewest(dir, now, () => true, say("nothingToUndo", { which: "last" }))
  return { ok, message, ...(skillID ? { skillID } : {}) }
}

/** `<prop_id>`: everything undoable that one proposal wrote (skill, entity page, log entry). */
export function rollbackProposal(dir: string, id: string, now: number = Date.now()): { ok: boolean; message: string; skillChanged: boolean } {
  const lines: string[] = []
  const skipped: string[] = []
  const blocked = new Set<string>()
  let skillChanged = false
  let failed = false
  for (;;) {
    const target = findUndoable(dir, (key, entry) => entry.proposalID === id && !blocked.has(key))
    if (!target) break
    const result = undoEntry(dir, target, now)
    if (result.unfixable) {
      blocked.add(writeKey(target) ?? "")
      skipped.push(result.message)
      continue
    }
    lines.push(result.message)
    if (result.skillID) skillChanged = true
    if (!result.ok) {
      failed = true
      break
    }
  }
  if (lines.length === 0 && skipped.length === 0) {
    const known = readLedger(dir).some((entry) => entry.proposalID === id)
    return { ok: false, skillChanged, message: say(known ? "alreadyUndone" : "nothingToUndo", { which: id }) }
  }
  return { ok: !failed && lines.length > 0, skillChanged, message: [...lines, ...skippedText(skipped)].join("; ") }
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
  return loadSkillsFromRoot(join(dir, "skills"), skip)
}

/** Learned skills (`learned-…/SKILL.md`) under a skills folder: the store's, or a project's own (core/project-config.ts). */
export function loadSkillsFromRoot(root: string, skip: ReadonlySet<string> = new Set()): PackagedSkill[] {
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

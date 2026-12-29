/**
 * Where apex's memory lives, as a fact (2.4.42). Leaf module: imports nothing from the modules that use it.
 *
 * `memory.store` in the config is the person's wish; `<state>/apex/memory-store.json` (the pointer) is where the memory IS
 * after a `/apex-memory-store move`. The pointer is written under the lock of the old wiki folder, in one atomic step, and it
 * names the retired folder: from then on no writer may write there (`assertWritable`, called inside `withWikiLock` and by every
 * other writer), a process that loaded the old folder gets `MemoryMovedError`, and old ledger paths are mapped to the new
 * folder (`forwardPath`). Without a pointer nothing changes: a 2.4.41 config behaves as it did.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import { stateDirectory } from "./server-endpoint.js"

export type MemoryStoreName = "apex" | "opencode"

/**
 * The store a NEW install gets when the person wrote nothing: OpenCode's folder since 2.5.0-beta.6 (2.4.42 kept `apex`).
 * Nobody with memory in apex's folder, and nobody who wrote `memory.store`, is ever affected (see `resolveMemoryStore`).
 */
export const NEW_INSTALL_STORE: MemoryStoreName = "opencode"

export interface StoreSide {
  readonly store: MemoryStoreName
  readonly wikiDir: string
  readonly skillsDir: string
}

export interface StorePointer {
  readonly v: 1
  readonly store: MemoryStoreName
  /** Incremented by every move. */
  readonly epoch: number
  readonly at: number
  /** Where the memory is now. */
  readonly active: StoreSide
  /** Where it was before the last move: a read-only backup, never written again by apex. Absent: no move was made. */
  readonly retired?: StoreSide
  /** Made by `/apex-memory-store move`. */
  readonly via: "move"
}

export class MemoryMovedError extends Error {
  readonly code = "MEMORY_MOVED"
  constructor(readonly dir: string, readonly activeDir: string) {
    super(`apex memory moved to ${activeDir}; ${dir} is a backup now. Reload OpenCode (opencode reload) to use the new folder.`)
  }
}

export const pointerFile = (base: string = stateDirectory()): string => join(base, "apex", "memory-store.json")
export const journalFile = (base: string = stateDirectory()): string => join(base, "apex", "memory-move.json")

const isSide = (value: unknown): value is StoreSide => {
  const side = value as Partial<StoreSide> | null
  return typeof side === "object" && side !== null && (side.store === "apex" || side.store === "opencode") && typeof side.wikiDir === "string" && typeof side.skillsDir === "string"
}

let cache: { file: string; stamp: string; pointer: StorePointer | undefined } | undefined

/** The pointer, or undefined (absent or unreadable). Re-read only when the file changed. */
export function readPointer(base: string = stateDirectory()): StorePointer | undefined {
  const file = pointerFile(base)
  let stamp: string
  try {
    const info = statSync(file)
    stamp = `${info.mtimeMs}|${info.size}|${info.ino}`
  } catch {
    cache = { file, stamp: "", pointer: undefined }
    return undefined
  }
  if (cache && cache.file === file && cache.stamp === stamp) return cache.pointer
  let pointer: StorePointer | undefined
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<StorePointer>
    if (raw.v === 1 && (raw.store === "apex" || raw.store === "opencode") && isSide(raw.active) && typeof raw.epoch === "number" && (raw.retired === undefined || isSide(raw.retired))) {
      pointer = { v: 1, store: raw.store, epoch: raw.epoch, at: typeof raw.at === "number" ? raw.at : 0, active: raw.active, ...(raw.retired ? { retired: raw.retired } : {}), via: "move" }
    }
  } catch {
    pointer = undefined
  }
  cache = { file, stamp, pointer }
  return pointer
}

const norm = (path: string): string => resolve(path).replace(/[\\/]+$/, "")
const within = (path: string, dir: string): boolean => {
  const p = norm(path)
  const d = norm(dir)
  return p === d || p.startsWith(d + sep)
}

/** A learned skill of a skills folder: `<skillsDir>/learned-*` (apex never owns the person's other skills). */
const inLearnedSkills = (path: string, skillsDir: string): boolean => {
  if (!within(path, skillsDir)) return false
  const first = norm(path).slice(norm(skillsDir).length + 1).split(sep)[0] ?? ""
  return first.startsWith("learned-")
}

/** The retired side that holds `path`, with the active side that replaces it. */
function retiredPair(path: string, base: string): { from: string; to: string; kind: "wiki" | "skills" } | undefined {
  const pointer = readPointer(base)
  if (!pointer?.retired) return undefined
  const { retired, active } = pointer
  if (within(path, retired.wikiDir) && !within(path, active.wikiDir)) return { from: retired.wikiDir, to: active.wikiDir, kind: "wiki" }
  if (inLearnedSkills(path, retired.skillsDir) && !inLearnedSkills(path, active.skillsDir)) return { from: retired.skillsDir, to: active.skillsDir, kind: "skills" }
  return undefined
}

/** Throws when `path` is inside the retired folder of the last move (wiki folder, or a learned skill of the skills folder). */
export function assertWritable(path: string, base: string = stateDirectory()): void {
  const pair = retiredPair(path, base)
  if (pair) throw new MemoryMovedError(path, pair.to)
}

/** Same as `assertWritable`, as a boolean. */
export function isRetired(path: string, base: string = stateDirectory()): boolean {
  return retiredPair(path, base) !== undefined
}

/** An absolute path inside a retired folder, mapped to the same relative path in the active one. Other paths come back as they are. */
export function forwardPath(path: string, base: string = stateDirectory()): string {
  const pair = retiredPair(path, base)
  return pair ? join(pair.to, norm(path).slice(norm(pair.from).length)) : path
}

/** A wiki folder a process still holds after a move, as the folder the memory is in now. Anything else comes back as it is. */
export function liveDir(dir: string, base: string = stateDirectory()): string {
  const pair = retiredPair(dir, base)
  return pair && pair.kind === "wiki" ? forwardPath(dir, base) : dir
}

/** The sync lease (core/memory-sync-cycle.ts), which a move holds from start to end and keeps fresh. */
const LEASE_STALE_MS = 10 * 60_000

/**
 * A move running right now: who and which way, else undefined. Its journal names a live process AND that process holds a fresh sync
 * lease. The process number alone is not enough: after a cut the system can give it to another program.
 */
export function movingNow(base: string = stateDirectory()): string | undefined {
  try {
    const journal = JSON.parse(readFileSync(journalFile(base), "utf8")) as { pid?: number; ended?: boolean; from?: StoreSide; to?: StoreSide }
    if (typeof journal.pid !== "number" || journal.ended === true) return undefined
    const lease = JSON.parse(readFileSync(join(base, "apex", "memory-sync", "sync.lease"), "utf8")) as { pid?: number; ts?: number }
    if (lease.pid !== journal.pid || typeof lease.ts !== "number" || Date.now() - lease.ts >= LEASE_STALE_MS) return undefined
    try {
      process.kill(journal.pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") return undefined
    }
    return `process ${journal.pid}, ${journal.from?.store ?? "?"} → ${journal.to?.store ?? "?"}`
  } catch {
    return undefined
  }
}

/** The store memory is in now: where the last move left it, else the one this process started with. Read it at every use. */
export const liveStore = (configured: MemoryStoreName, base: string = stateDirectory()): MemoryStoreName => readPointer(base)?.store ?? configured

/**
 * Where learned skills are now: the folder of the last move, else what this process was configured with (`opencodeDir` when it started
 * with `memory.store: "opencode"`). Read it at every use: a move can happen while the process runs.
 */
export function liveSkills(apexDir: string, opencodeDir?: string, base: string = stateDirectory()): { store: MemoryStoreName; dir: string } {
  const pointer = readPointer(base)
  const configured = opencodeDir ?? apexDir
  if (pointer && [pointer.active, pointer.retired].some((side) => side && norm(side.skillsDir) === norm(configured))) return { store: pointer.store, dir: pointer.active.skillsDir }
  return { store: opencodeDir === undefined ? "apex" : "opencode", dir: configured }
}

// ---------------------------------------------------------------------------
// Value of the setting
// ---------------------------------------------------------------------------

/** Is there any memory in apex's own store? Entity pages (not the generated index), log files, orders, or learned skills. */
export function hasApexMemory(side: { wikiDir: string; skillsDir: string }): boolean {
  const names = (dir: string): string[] => {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  }
  if (names(join(side.wikiDir, "entities")).some((n) => n.endsWith(".md") && !n.startsWith("_"))) return true
  if (names(join(side.wikiDir, "log")).some((n) => n.endsWith(".md"))) return true
  try {
    const orders = JSON.parse(readFileSync(join(side.wikiDir, "orders.json"), "utf8")) as unknown
    if (Array.isArray(orders) && orders.length > 0) return true
  } catch {
    // none
  }
  if (names(side.skillsDir).some((n) => /^learned-/.test(n) && existsSync(join(side.skillsDir, n, "SKILL.md")))) return true
  return false
}

export interface ResolvedStore {
  readonly store: MemoryStoreName
  /** Where the value comes from. */
  readonly source: "pointer" | "config" | "serial" | "kept"
  /** The config says one thing and the memory is in the other (the memory wins): what to tell the person. */
  readonly mismatch?: { readonly wanted: MemoryStoreName; readonly actual: MemoryStoreName }
}

/**
 * THE one place that decides the store.
 *  1. A pointer exists (a move was made): the memory is where the pointer says.
 *  2. The person wrote `memory.store`: that value (as in 2.4.41).
 *  3. Otherwise the serial value: `apex` when apex already holds memory; a new install (no memory in apex's store, no value
 *     written) gets `NEW_INSTALL_STORE`. 2.5.0 only has to change that constant.
 */
export function resolveMemoryStore(input: {
  readonly explicit: MemoryStoreName | undefined
  readonly pointer: StorePointer | undefined
  readonly apex: { wikiDir: string; skillsDir: string }
  /** The person wrote a folder of apex's own (`advisor.learn.wiki.dir`) or memory sync (`keepsApexStore`): apex until they move it. */
  readonly keepApex?: boolean
  readonly newInstall?: MemoryStoreName
}): ResolvedStore {
  const { explicit, pointer } = input
  if (pointer) {
    return { store: pointer.store, source: "pointer", ...(explicit !== undefined && explicit !== pointer.store ? { mismatch: { wanted: explicit, actual: pointer.store } } : {}) }
  }
  if (explicit !== undefined) return { store: explicit, source: "config" }
  if (hasApexMemory(input.apex)) return { store: "apex", source: "serial" }
  // A written wiki folder or memory sync: the folder may be empty (new, or not pulled yet) but the memory is apex's.
  if (input.keepApex === true) return { store: "apex", source: "kept" }
  return { store: input.newInstall ?? NEW_INSTALL_STORE, source: "serial" }
}

/**
 * Whether the person wrote something that points at apex's own folder: `advisor.learn.wiki.dir`, or memory sync (`memorySync.repo`
 * or `modules.memorySync: true`). Read from the written layers only (merged or global), never from a default.
 */
export function keepsApexStore(raw: { merged?: Record<string, unknown>; global?: Record<string, unknown> } | undefined): boolean {
  const at = (layer: Record<string, unknown> | undefined, path: string[]): unknown => path.reduce<unknown>((node, key) => (node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined), layer)
  return [raw?.merged, raw?.global].some((layer) => at(layer, ["advisor", "learn", "wiki", "dir"]) !== undefined || at(layer, ["memorySync", "repo"]) !== undefined || at(layer, ["modules", "memorySync"]) === true)
}

/** `memory.store` as the person wrote it (the merged raw config), or undefined. */
export function explicitStore(raw: { merged?: Record<string, unknown>; global?: Record<string, unknown> } | undefined): MemoryStoreName | undefined {
  for (const layer of [raw?.merged, raw?.global]) {
    const value = (layer?.memory as { store?: unknown } | undefined)?.store
    if (value === "apex" || value === "opencode") return value
  }
  return undefined
}

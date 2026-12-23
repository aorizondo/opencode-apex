/**
 * Wiki entry administration (WORKBENCH §2 `memory.*`, W10): list, get, update, supersede, restore.
 *
 * Ids are the entry keys of core/wiki-recall.ts (`path#stamp` for a log block, `b:<hash>` for an entity bullet).
 * An id changes when the text of a bullet changes (its key is a hash of the text); the write results carry the new id.
 *
 * Marks live inside the item, so a memory sync merge keeps them (docs/MEMORY-SYNC.md):
 *   - log block: a line `Superseded: <by>` right after the heading;
 *   - entity bullet: `⟨sup:<by>⟩` before the `⟨src:x⟩` tag.
 * wiki-recall.ts never ranks a superseded entry. An entry is stale when it is not superseded and `at` is older
 * than STALE_DAYS; stale is a flag for the person, it does not hide the entry.
 *
 * Snapshots: `<memoryDir>/snapshots/<sha1(id)[0:16]>.json` = `{ id, states: [{ at, op, text }] }`. `text` is the raw
 * block of the entry (log: heading through the line before the next heading; bullet: the one line). states[0] is
 * the block before the first admin write; every write appends the block it produced. `version` is an index into
 * states. A restore writes states[version] back and appends it, so a restore is itself revertible.
 * A page block that differs from the last state when a write or baseline runs (outside edit) is first appended as an
 * `external` state. An update that changes an entity bullet's id writes `snapshots/<sha1(old id)[0:16]>.alias.json`
 * = `{ "to": new id }`; find, readSnapshot and restore follow it (MAX_ALIAS_HOPS, then not-found).
 *
 * Every write runs under the wiki lock (withWikiLock) and goes through rewritePage, which keeps the usual
 * `.history/` copy of the page.
 *
 * Scope: "global" lists every entry. "project" lists entries delivered at least once in a session of the current
 * project; the glue step wires that filter with setProjectFilter (ledger × usage-store session→project map). Until
 * it is wired, "project" answers every entry and reports scopeApplied "global".
 */

import { createHash } from "node:crypto"
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { rewritePage, withWikiLock, writeAtomic } from "./wiki.js"
import {
  buildRecallIndex,
  loadRecallIndex,
  parseEntityEntries,
  parseLogEntries,
  type RecallFile,
  type RecallSource,
  type WikiEntry,
} from "./wiki-recall.js"
import { readRecallLedger, memoryDirectory, type RecallLine } from "./recall-ledger.js"
import { effectiveLabels, readLabels } from "./memory-effect.js"

export const STALE_DAYS = 180
const DAY_MS = 86_400_000
const SOURCE_TAG_RE = /\s*⟨src:(?:user|agent|tool|approved|[a-z]+:[^⟩\n]{1,200})⟩\s*$/
const SUP_TAG_RE = /\s*⟨sup(?::[^⟩]*)?⟩/
const META_LINE_RE = /^(Source:|Evidence:|Superseded:)/i

export interface MemoryAdminDeps {
  /** The wiki dir (`<stateDirectory>/apex/wiki` by default). */
  readonly wikiDir: string
  /** `<stateDirectory>/apex/memory`: snapshots and the recall ledger live here. */
  readonly memoryDir: string
  readonly now: () => number
}

export interface EntryRow {
  readonly id: string
  readonly title: string
  readonly source: RecallSource
  readonly kind: string
  readonly path: string
  readonly line: number
  readonly deliveries: number
  readonly lastDelivered: number | null
  readonly superseded?: string
  readonly stale: boolean
  readonly chars: number
  readonly at: number
}

export interface SnapshotState {
  readonly at: number
  readonly op: string
  readonly text: string
}

export interface Snapshot {
  readonly id: string
  readonly states: readonly SnapshotState[]
}

// Type aliases, not interfaces: the RPC replies must be assignable to Record<string, unknown> (WbHandler).
export type AdminError = {
  readonly error: string
  readonly code: "invalid-input" | "not-found"
}

export type WriteResult = {
  readonly status: "ok"
  readonly version: number
  readonly id: string
}

export interface MemoryUpdated {
  readonly op: string
  readonly id: string
  readonly previousId?: string
  readonly version?: number
}

export type MemoryUpdatedSink = (data: MemoryUpdated) => void

/** Set by ui.ts: forwards `memory.updated` to the GUIs (rpc-ui.ts:279). Stored on globalThis like the maint registry. */
const SINK = Symbol.for("apex.memory.updated.v1")
export function setMemoryUpdatedSink(sink: MemoryUpdatedSink | undefined): void {
  ;(globalThis as unknown as Record<symbol, MemoryUpdatedSink | undefined>)[SINK] = sink
}

/** Sends one event. A failing sink never fails the write. */
export function publishMemoryUpdated(data: MemoryUpdated): void {
  try {
    ;(globalThis as unknown as Record<symbol, MemoryUpdatedSink | undefined>)[SINK]?.(data)
  } catch {
    // the GUI sink is not the writer's problem
  }
}

/** Every page of `entities/` and `log/` (same listing rules as loadRecallIndex). Gone files are skipped. */
export function readPages(wikiDir: string): RecallFile[] {
  const out: RecallFile[] = []
  for (const folder of ["entities", "log"]) {
    let names: string[]
    try {
      names = readdirSync(join(wikiDir, folder))
        .filter((name) => name.endsWith(".md") && !name.startsWith(".") && !name.startsWith("_"))
        .sort()
    } catch {
      continue
    }
    for (const name of names) {
      try {
        const file = join(wikiDir, folder, name)
        out.push({ path: `${folder}/${name}`, text: readFileSync(file, "utf8"), mtime: statSync(file).mtimeMs })
      } catch {
        // gone between the listing and the read: skipped
      }
    }
  }
  return out
}

/** All entries of the wiki, superseded ones included. */
export function allEntries(wikiDir: string): WikiEntry[] {
  return buildRecallIndex(readPages(wikiDir)).entries.slice()
}

interface Found {
  readonly rel: string
  readonly entry: WikiEntry
  readonly lines: string[]
  readonly start: number
  readonly end: number
}

function locate(wikiDir: string, id: string): Found | undefined {
  for (const file of readPages(wikiDir)) {
    const parsed = file.path.startsWith("log/") ? parseLogEntries(file.path, file.text) : parseEntityEntries(file.path, file.text, file.mtime)
    const entry = parsed.find((candidate) => candidate.key === id)
    if (!entry) continue
    const lines = file.text.replace(/\r\n/g, "\n").split("\n")
    const start = entry.line - 1
    let end = start + 1
    if (entry.kind === "lesson") while (end < lines.length && !lines[end]!.startsWith("## ")) end++
    return { rel: file.path, entry, lines, start, end }
  }
  return undefined
}

/**
 * The entry with this id, with its raw block. An id that no page has is followed through the alias files (an entry
 * rewritten by `update` keeps answering to its old id). Undefined when no page has it or the alias chain loops.
 */
function find(deps: MemoryAdminDeps, id: string): Found | undefined {
  const literal = locate(deps.wikiDir, id)
  if (literal) return literal
  const target = resolveSnapshotId(deps.memoryDir, id)
  return target !== undefined && target !== id ? locate(deps.wikiDir, target) : undefined
}

/** The current raw block of a found entry, as stored in snapshot states. */
const blockOf = (found: Found): string => found.lines.slice(found.start, found.end).join("\n")

function snapshotFile(memoryDir: string, id: string): string {
  return join(memoryDir, "snapshots", `${createHash("sha1").update(id, "utf8").digest("hex").slice(0, 16)}.json`)
}

function aliasFile(memoryDir: string, id: string): string {
  return join(memoryDir, "snapshots", `${createHash("sha1").update(id, "utf8").digest("hex").slice(0, 16)}.alias.json`)
}

/** Hops followed through alias files before giving up (a loop or a chain this long is not a valid id history). */
export const MAX_ALIAS_HOPS = 8

function aliasTarget(memoryDir: string, id: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(aliasFile(memoryDir, id), "utf8")) as { to?: unknown }
    return typeof parsed?.to === "string" && parsed.to !== "" ? parsed.to : undefined
  } catch {
    return undefined
  }
}

/**
 * The id that owns the snapshot of `id`: follows alias files (old id → id it was rewritten to) up to MAX_ALIAS_HOPS.
 * Returns undefined when the chain loops or is longer than the limit.
 */
export function resolveSnapshotId(memoryDir: string, id: string): string | undefined {
  let current = id
  for (let hop = 0; hop <= MAX_ALIAS_HOPS; hop++) {
    const next = aliasTarget(memoryDir, current)
    if (next === undefined) return current
    current = next
  }
  return undefined
}

export function readSnapshot(memoryDir: string, id: string): Snapshot | undefined {
  const owner = resolveSnapshotId(memoryDir, id)
  if (owner === undefined) return undefined
  try {
    const parsed = JSON.parse(readFileSync(snapshotFile(memoryDir, owner), "utf8")) as Snapshot
    return parsed && Array.isArray(parsed.states) && parsed.states.length > 0 ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Writes the snapshot under its id. That id now owns its history, so an alias pointing at it is removed. */
function writeSnapshot(memoryDir: string, snapshot: Snapshot): void {
  rmSync(aliasFile(memoryDir, snapshot.id), { force: true })
  writeAtomic(snapshotFile(memoryDir, snapshot.id), `${JSON.stringify(snapshot, null, 2)}\n`)
}

/** Records that `from` (an id that no longer exists after a text change) now lives as `to`. */
function writeAlias(memoryDir: string, from: string, to: string): void {
  writeAtomic(aliasFile(memoryDir, from), `${JSON.stringify({ to }, null, 2)}\n`)
}

/**
 * The stored states plus the current block when it differs from the last stored state (an outside edit by the
 * librarian, a memory sync or a hand edit). The outside text becomes a state of its own, so a later restore can
 * return to it instead of the older stored text.
 */
function withCurrent(states: readonly SnapshotState[], current: string, at: number): SnapshotState[] {
  const last = states[states.length - 1]!
  return last.text === current ? [...states] : [...states, { at, op: "external", text: current }]
}

/** Rewrites the entry's block, records the state, and returns the id of the entry afterwards. */
function commit(deps: MemoryAdminDeps, found: Found, block: readonly string[], op: string): WriteResult {
  const oldId = found.entry.key
  const prior = readSnapshot(deps.memoryDir, oldId)
  const at = deps.now()
  const current = found.lines.slice(found.start, found.end).join("\n")
  const initial: SnapshotState = { at, op: "initial", text: current }
  const states: SnapshotState[] = [...withCurrent(prior?.states ?? [initial], current, at), { at, op, text: block.join("\n") }]
  const next = [...found.lines.slice(0, found.start), ...block, ...found.lines.slice(found.end)].join("\n")
  rewritePage(deps.wikiDir, found.rel, next, new Date(at))
  // The entry starts at the same line afterwards; a bullet's key may have changed with its text.
  const after = found.rel.startsWith("log/") ? parseLogEntries(found.rel, next) : parseEntityEntries(found.rel, next, at)
  const id = after.find((candidate) => candidate.line === found.entry.line)?.key ?? oldId
  writeSnapshot(deps.memoryDir, { id, states })
  if (id !== oldId) writeAlias(deps.memoryDir, oldId, id)
  const version = states.length - 1
  publishMemoryUpdated({ op, id, previousId: oldId, version })
  return { status: "ok", version, id }
}

/** Replaces the body of a log block (keeps heading and the meta lines) or the text of a bullet (keeps its tags). */
function blockWithText(found: Found, text: string): string[] | AdminError {
  const first = found.lines[found.start]!
  if (found.entry.kind === "lesson") {
    const body = text.split("\n").map((line) => line.trim()).filter((line) => line !== "")
    if (body.length === 0) return { error: "text is required", code: "invalid-input" }
    const meta = found.lines.slice(found.start + 1, found.end).filter((line) => META_LINE_RE.test(line.trim()))
    const trailing = found.lines[found.end - 1]?.trim() === "" && found.end - 1 > found.start ? [""] : []
    return [first, ...meta, ...body, ...trailing]
  }
  const line = first.trim()
  if (text.trim() === "" || /[\n⟨⟩]/.test(text)) return { error: "text must be one line without ⟨ ⟩", code: "invalid-input" }
  const tag = SOURCE_TAG_RE.exec(line)?.[0] ?? ""
  const sup = SUP_TAG_RE.exec(line)?.[0] ?? ""
  return [`- ${text.trim()}${sup}${tag}`]
}

/** Writes a mark on the entry: log heading + `Superseded:` line, or bullet `⟨sup:by⟩` before its src tag. */
function markedBlock(found: Found, by: string): string[] {
  const line = found.lines[found.start]!
  if (found.entry.kind === "lesson") {
    const rest = found.lines.slice(found.start + 1, found.end).filter((item) => !/^Superseded:/i.test(item.trim()))
    return [line, `Superseded: ${by}`.trimEnd(), ...rest]
  }
  const trimmed = line.trim()
  const tag = SOURCE_TAG_RE.exec(trimmed)?.[0] ?? ""
  const plain = trimmed.slice(0, trimmed.length - tag.length).replace(SUP_TAG_RE, "")
  const mark = by === "" ? " ⟨sup⟩" : ` ⟨sup:${by}⟩`
  return [`${plain}${mark}${tag}`]
}

function validBy(by: unknown): string | AdminError {
  if (by === undefined || by === null) return ""
  if (typeof by !== "string" || by.length > 200 || /[\n⟨⟩]/.test(by)) return { error: "by must be a short one-line text", code: "invalid-input" }
  return by.trim()
}

function isError(value: unknown): value is AdminError {
  return typeof value === "object" && value !== null && "code" in value
}

/** Replaces the text of an entry (WORKBENCH D10: snapshot first, revertible with restore). */
export function updateEntry(deps: MemoryAdminDeps, id: string, text: unknown): WriteResult | AdminError {
  if (typeof text !== "string") return { error: "text is required", code: "invalid-input" }
  return withWikiLock(deps.wikiDir, () => {
    const found = find(deps, id)
    if (!found) return { error: `no entry ${id}`, code: "not-found" } as AdminError
    const block = blockWithText(found, text)
    if (isError(block)) return block
    return commit(deps, found, block, "update")
  })
}

/** Marks an entry superseded. Recall never delivers it again; restore undoes the mark. */
export function supersedeEntry(deps: MemoryAdminDeps, id: string, by?: unknown): WriteResult | AdminError {
  const target = validBy(by)
  if (isError(target)) return target
  return withWikiLock(deps.wikiDir, () => {
    const found = find(deps, id)
    if (!found) return { error: `no entry ${id}`, code: "not-found" } as AdminError
    return commit(deps, found, markedBlock(found, target), "supersede")
  })
}

/**
 * Baseline snapshot of an entry: states[0] is its block before the first change, and a stored state that no longer
 * matches the page (an outside edit) is recorded first as its own state. Returns the version of the current state
 * (0 for a fresh baseline). Unknown ids answer not-found, unless a snapshot already exists under them.
 */
export function baselineEntry(deps: MemoryAdminDeps, id: string): number | AdminError {
  return withWikiLock(deps.wikiDir, () => {
    const prior = readSnapshot(deps.memoryDir, id)
    const found = find(deps, id)
    if (!found) {
      if (prior) return prior.states.length - 1
      return { error: `no entry ${id}`, code: "not-found" } as AdminError
    }
    const at = deps.now()
    if (!prior) {
      writeSnapshot(deps.memoryDir, { id: found.entry.key, states: [{ at, op: "initial", text: blockOf(found) }] })
      return 0
    }
    const states = withCurrent(prior.states, blockOf(found), at)
    if (states.length !== prior.states.length) writeSnapshot(deps.memoryDir, { id: found.entry.key, states })
    return states.length - 1
  })
}

/** Writes states[version] of the entry back. The restore is recorded as a new state. */
export function restoreEntry(deps: MemoryAdminDeps, id: string, version: unknown): WriteResult | AdminError {
  if (!Number.isInteger(version) || (version as number) < 0) return { error: "version must be a whole number", code: "invalid-input" }
  return withWikiLock(deps.wikiDir, () => {
    const snapshot = readSnapshot(deps.memoryDir, id)
    if (!snapshot) return { error: `no snapshot for ${id}`, code: "not-found" } as AdminError
    const state = snapshot.states[version as number]
    if (!state) return { error: `version ${String(version)} does not exist (0..${snapshot.states.length - 1})`, code: "invalid-input" } as AdminError
    const found = find(deps, id)
    if (!found) return { error: `no entry ${id}`, code: "not-found" } as AdminError
    return commit(deps, found, state.text.split("\n"), "restore")
  })
}

export interface ListInput {
  readonly scope: "global" | "project"
  readonly q?: string
  readonly state?: string
  readonly sort?: string
  /** Rows to return: LIST_LIMIT by default, at most LIST_LIMIT_MAX. The reply's `total` counts every match. */
  readonly limit?: number
}

/** Rows of a list reply unless the caller asks for more (the Memory tab pages by 100). */
export const LIST_LIMIT = 100
export const LIST_LIMIT_MAX = 1000

/**
 * Project filter for scope "project" (set by the glue step): true for an entry id delivered at least once in a session
 * of the current project. Unset → "project" answers every entry with scopeApplied "global".
 */
let projectFilter: ((id: string) => boolean) | undefined
export function setProjectFilter(filter: ((id: string) => boolean) | undefined): void {
  projectFilter = filter
}

/** Every entry as a row. `deliveries` counts recall ledger lines that delivered the entry. */
interface Deliveries {
  readonly count: number
  readonly last: number
}

/**
 * Deliveries per entry id, from one pass over the ledger. Before, every entry scanned the whole ledger, which is
 * O(entries × ledger lines) and blocked the server's event loop for seconds on a long ledger.
 */
function deliveriesOf(ledger: readonly RecallLine[]): Map<string, Deliveries> {
  const out = new Map<string, Deliveries>()
  for (const line of ledger) {
    if (line.arm !== "deliver") continue
    for (const id of new Set(line.ids)) {
      const found = out.get(id)
      out.set(id, found ? { count: found.count + 1, last: Math.max(found.last, line.at) } : { count: 1, last: line.at })
    }
  }
  return out
}

function rowOf(entry: WikiEntry, delivered: Deliveries | undefined, now: number): EntryRow {
  const superseded = entry.superseded
  return {
    id: entry.key,
    title: entry.title,
    source: entry.source,
    kind: entry.kind,
    path: entry.path,
    line: entry.line,
    deliveries: delivered?.count ?? 0,
    lastDelivered: delivered?.last ?? null,
    ...(superseded !== undefined ? { superseded } : {}),
    stale: superseded === undefined && now - entry.at > STALE_DAYS * DAY_MS,
    chars: entry.title.length + entry.body.length,
    at: entry.at,
  }
}

/**
 * Entries as rows, filtered, sorted and cut to `limit`. `total` counts every match before the cut. The index is the
 * cached one of loadRecallIndex (re-parsed only when a page changes), not a read of every page per call.
 */
export function listEntries(
  deps: MemoryAdminDeps,
  input: ListInput,
): { entries: EntryRow[]; scopeApplied: "global" | "project"; total: number } {
  const now = deps.now()
  const delivered = deliveriesOf(readRecallLedger(deps.memoryDir))
  const rows = loadRecallIndex(deps.wikiDir).entries.map((entry) => rowOf(entry, delivered.get(entry.key), now))
  const q = (input.q ?? "").trim().toLowerCase()
  const state = input.state ?? "all"
  const scopeApplied: "global" | "project" = input.scope === "project" && projectFilter ? "project" : "global"
  const filtered = rows.filter((row) => {
    if (scopeApplied === "project" && !projectFilter!(row.id)) return false
    if (state === "superseded" && row.superseded === undefined) return false
    if (state === "stale" && !row.stale) return false
    if (state === "active" && (row.superseded !== undefined || row.stale)) return false
    if (q !== "" && !`${row.title} ${row.id}`.toLowerCase().includes(q)) return false
    return true
  })
  const sort = input.sort ?? "recent"
  filtered.sort((a, b) => {
    if (sort === "deliveries") return b.deliveries - a.deliveries || b.at - a.at || a.id.localeCompare(b.id)
    if (sort === "title") return a.title.localeCompare(b.title) || a.id.localeCompare(b.id)
    return b.at - a.at || a.id.localeCompare(b.id)
  })
  const limit = Math.min(LIST_LIMIT_MAX, Math.max(1, Math.floor(input.limit ?? LIST_LIMIT)))
  return { entries: filtered.slice(0, limit), scopeApplied, total: filtered.length }
}

/** One recall delivery of an entry, with the person's or judge's effective label (memory-effect.ts), if any. */
export interface DeliveryRow {
  readonly deliveryAt: number
  readonly sessionID: string
  readonly label: boolean | null
  readonly labelSource: "person" | "judge" | null
}

const DELIVERY_LIMIT = 20

/** One entry with its body, the number of stored versions, and its most recent deliveries (newest first). */
export function getEntry(
  deps: MemoryAdminDeps,
  asked: string,
): { entry: Omit<EntryRow, "deliveries"> & { body: string; versions: number; deliveries: DeliveryRow[] } } | AdminError {
  // An old id (before an update) answers with the entry it became.
  const index = loadRecallIndex(deps.wikiDir).entries
  const direct = index.some((entry) => entry.key === asked)
  const id = direct ? asked : (resolveSnapshotId(deps.memoryDir, asked) ?? asked)
  const full = index.find((entry) => entry.key === id)
  if (!full) return { error: `no entry ${id}`, code: "not-found" }
  const ledger = readRecallLedger(deps.memoryDir)
  const row = rowOf(full, deliveriesOf(ledger).get(id), deps.now())
  const snapshot = readSnapshot(deps.memoryDir, id)
  const labels = new Map<string, { relevant: boolean; source: "person" | "judge" }>()
  for (const label of effectiveLabels(readLabels(deps.memoryDir))) {
    labels.set(`${label.deliveryAt}|${label.sessionID}|${label.id}`, { relevant: label.relevant, source: label.source })
  }
  const deliveries: DeliveryRow[] = ledger
    .filter((line) => line.arm === "deliver" && line.ids.includes(id))
    .sort((a, b) => b.at - a.at)
    .slice(0, DELIVERY_LIMIT)
    .map((line) => {
      const label = labels.get(`${line.at}|${line.sessionID}|${id}`)
      return { deliveryAt: line.at, sessionID: line.sessionID, label: label?.relevant ?? null, labelSource: label?.source ?? null }
    })
  return { entry: { ...row, body: full?.body ?? "", versions: snapshot ? snapshot.states.length - 1 : 0, deliveries } }
}

/** Default dirs of the apex state directory (the wiki path matches learn-librarian.ts defaultWikiDir). */
export function defaultAdminDeps(base: string, now: () => number = Date.now): MemoryAdminDeps {
  return { wikiDir: join(base, "apex", "wiki"), memoryDir: memoryDirectory(base), now }
}

/**
 * Memory sync merge (docs/design/MEMORY-SYNC.md, «Merge rules» and «Incoming safety»).
 *
 * Pure and deterministic: no IO, no Effect. Texts go in, merged texts come out; git and the wiki
 * lock live in the caller. Every synced file type is merged 3-way (base B, local L, remote R) with
 * set semantics: (L∩R) ∪ (L−B) ∪ (R−B).
 *
 * Conventions:
 *   - `null` = the file does not exist in that version (deleted).
 *   - An empty or whitespace-only text is not information: it is read as the base. It never means
 *     "delete everything". Missing (null) pages do mean deletion; the deletion guard catches mass ones.
 *   - Tree maps are keyed by path relative to the wiki dir (`entities/X.md`, `log/YYYY-MM.md`, `orders.json`).
 */

import { createHash } from "node:crypto"
import { sanitizeName } from "./wiki.js"
import type { MemoryOrder } from "./memory-orders.js"

/** Synced files: relative path → content. */
export type TreeFiles = ReadonlyMap<string, string>

/** Deletion guard thresholds: fraction of remote items and number of remote pages that a cycle may remove. */
export const GUARD_MAX_ITEM_FRACTION = 0.25
export const GUARD_MAX_PAGES = 3

/** Incoming caps: per-file size and file count. A month log holds every entry of the month, so it gets more room. */
export const INCOMING_MAX_BYTES = 64 * 1024
export const LOG_MAX_BYTES = 2 * 1024 * 1024
export const INCOMING_MAX_FILES = 2000

/** Size cap for one synced file: LOG_MAX_BYTES for `log/YYYY-MM.md`, INCOMING_MAX_BYTES for the rest. */
export function maxBytesFor(path: string): number {
  return path.startsWith("log/") ? LOG_MAX_BYTES : path.startsWith("docs/") ? DOCS_MAX_BYTES : INCOMING_MAX_BYTES
}

/** A document of the OpenCode workspace (`docs/`, 2.4.16): text or Markdown, at most this size. */
export const DOCS_MAX_BYTES = 256 * 1024
/** `docs/<a>[/<b>…]/<name>.md|.txt`, at most 4 levels, plain names (no dot-leading, no `..`, no spaces). Never `scripts/`. */
const DOCS_FILE = /^docs\/(?:[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/){0,3}[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.(?:md|txt)$/
export const isDocsPath = (rel: string): boolean => DOCS_FILE.test(rel) && !rel.includes("..")

/** Where a local-side conflict copy of a document goes: `docs/x.conflict-<hash>.md`, stable for the same remote text. */
export function docsConflictPath(rel: string, remoteText: string): string {
  const hash = createHash("sha1").update(remoteText).digest("hex").slice(0, 6)
  return rel.replace(/(\.[^./]+)$/, `.conflict-${hash}$1`)
}

/** 3-way merge of a document: no line-level merging. Both sides changed: local stays, the remote text is kept beside it. */
function mergeDoc(base: string | null, local: string | null, remote: string | null): { main: string | null; conflict?: string } {
  const b = base === null ? null : lf(base)
  const l = local === null ? null : lf(local)
  const r = remote === null ? null : lf(remote)
  if (l === r) return { main: local }
  if (l === b) return { main: remote }
  if (r === b) return { main: local }
  if (l === null) return { main: remote }
  if (r === null) return { main: local }
  return { main: local, conflict: remote ?? undefined }
}

/** Source tag at the end of an entity bullet (wiki.ts writes ` ⟨src:x⟩`). */
const SOURCE_TAG = / ⟨src:([a-z]+(?::[^⟩\n]{1,200})?)⟩$/
/** Precedence when both sides changed the tag: user > approved > agent > tool > none (unknown tags last). */
const TAG_RANK: Readonly<Record<string, number>> = { user: 4, approved: 3, agent: 2, tool: 1 }

const blank = (text: string): boolean => text.trim() === ""
const lf = (text: string): string => text.replace(/\r\n/g, "\n")
const unique = (keys: readonly string[]): string[] => [...new Set(keys)]

const ENTITY_FILE = /^entities\/([^/]+)\.md$/
const LOG_FILE = /^log\/\d{4}-\d{2}\.md$/

/**
 * Is `rel` a file the sync may read or write? `entities/<Name>.md` (name not starting with `_` or `.`,
 * already a sanitizeName fixed point), `log/YYYY-MM.md`, or `orders.json`. Nothing else.
 */
export function isSyncedPath(rel: string): boolean {
  if (rel === "orders.json" || LOG_FILE.test(rel) || isDocsPath(rel)) return true
  const stem = ENTITY_FILE.exec(rel)?.[1]
  if (!stem || stem.startsWith("_") || stem.startsWith(".")) return false
  try {
    return sanitizeName(stem) === stem
  } catch {
    return false
  }
}

/** 3-way set merge over keys. Output: local order (minus remote deletions), then remote additions. */
function mergeKeys(base: readonly string[], local: readonly string[], remote: readonly string[]): string[] {
  const b = new Set(base)
  const l = new Set(local)
  const r = new Set(remote)
  const kept = unique(local).filter((key) => r.has(key) || !b.has(key))
  const adds = unique(remote).filter((key) => !l.has(key) && !b.has(key))
  return [...kept, ...adds]
}

/** Tag of a shared item: the side that changed it since base wins; else user > approved > agent > tool > none. */
function resolveTag(base: string | undefined, local: string | undefined, remote: string | undefined): string {
  if (local === undefined || remote === undefined) return local ?? remote ?? ""
  if (local === remote) return local
  if (base !== undefined) {
    if (local === base) return remote
    if (remote === base) return local
  }
  const localRank = tagRank(local)
  const remoteRank = tagRank(remote)
  if (localRank !== remoteRank) return localRank > remoteRank ? local : remote
  return local > remote ? local : remote
}

function tagRank(tag: string): number {
  return tag === "" ? 0 : (TAG_RANK[tag] ?? -1)
}

/** Page-level 3-way logic shared by entity pages and log files (null, blank and equal cases). */
function mergeFile(
  base: string | null,
  local: string | null,
  remote: string | null,
  merge3: (base: string, local: string, remote: string) => string,
): string | null {
  if (local !== null && remote !== null && local === remote && !blank(local)) return local
  const b = base === null || blank(base) ? null : lf(base)
  const l = local === null ? null : blank(local) ? b : lf(local)
  const r = remote === null ? null : blank(remote) ? b : lf(remote)
  if (l === r) return l
  if (l === b) return r // unchanged locally: take remote, deletion included
  if (r === b) return l // unchanged remotely: keep local, deletion included
  if (l === null) return r // deleted vs edited: keep the edited one
  if (r === null) return l
  return merge3(b ?? "", l, r)
}

// ---------------------------------------------------------------------------
// Entity pages
// ---------------------------------------------------------------------------

interface Page {
  /** Non-empty lines before the first `## ` section (title and any preamble), joined. */
  readonly preamble: string
  /** Section name → item identity → source tag ("" = none). Item identity = trimmed line without the tag. */
  readonly sections: Map<string, Map<string, string>>
}

function parsePage(text: string): Page {
  const preamble: string[] = []
  const sections = new Map<string, Map<string, string>>()
  let current: Map<string, string> | undefined
  for (const raw of lf(text).split("\n")) {
    if (raw.startsWith("## ")) {
      const name = raw.slice(3).trim()
      current = sections.get(name) ?? new Map<string, string>()
      sections.set(name, current)
      continue
    }
    const line = raw.trim()
    if (line === "") continue
    if (!current) {
      preamble.push(line)
      continue
    }
    const identity = line.replace(SOURCE_TAG, "").trim()
    if (identity === "" || current.has(identity)) continue
    current.set(identity, SOURCE_TAG.exec(line)?.[1] ?? "")
  }
  return { preamble: preamble.join("\n"), sections }
}

function mergeEntity3(base: string, local: string, remote: string): string {
  const B = parsePage(base)
  const L = parsePage(local)
  const R = parsePage(remote)
  const parts: string[] = []
  const preamble = L.preamble === B.preamble ? R.preamble : L.preamble
  if (preamble !== "") parts.push(preamble)
  for (const name of unique([...L.sections.keys(), ...R.sections.keys()])) {
    const b = B.sections.get(name) ?? new Map<string, string>()
    const l = L.sections.get(name) ?? new Map<string, string>()
    const r = R.sections.get(name) ?? new Map<string, string>()
    const lines = [`## ${name}`]
    for (const identity of mergeKeys([...b.keys()], [...l.keys()], [...r.keys()])) {
      const tag = resolveTag(b.get(identity), l.get(identity), r.get(identity))
      lines.push(tag === "" ? identity : `${identity} ⟨src:${tag}⟩`)
    }
    parts.push(lines.join("\n"))
  }
  return `${parts.join("\n\n")}\n`
}

/**
 * Merge of one entity page. Deleted on one side and unchanged on the other → deleted; deleted vs
 * edited → the edited one. Title and preamble: local unless local == base. Sections and items: set
 * merge per section, local order kept, remote additions after the local items.
 */
export function mergeEntityPage(base: string | null, local: string | null, remote: string | null): string | null {
  return mergeFile(base, local, remote, mergeEntity3)
}

// ---------------------------------------------------------------------------
// Log files
// ---------------------------------------------------------------------------

interface LogFile {
  readonly preamble: string
  /** Entry blocks: from a `## ` header to the next one, trailing blank lines removed. */
  readonly blocks: string[]
}

function parseLog(text: string): LogFile {
  const preamble: string[] = []
  const groups: string[][] = []
  for (const raw of lf(text).split("\n")) {
    if (raw.startsWith("## ")) groups.push([raw.trimEnd()])
    else if (groups.length === 0) {
      if (raw.trim() !== "") preamble.push(raw.trim())
    } else groups[groups.length - 1]?.push(raw.trimEnd())
  }
  const blocks = groups.map((group) => {
    let end = group.length
    while (end > 0 && group[end - 1]?.trim() === "") end--
    return group.slice(0, end).join("\n")
  })
  return { preamble: preamble.join("\n"), blocks }
}

/** «YYYY-MM-DD HH:MM» of an entry header, or "" when the header has none. */
const stampOf = (block: string): string => /^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2})/.exec(block)?.[1] ?? ""

function mergeLog3(base: string, local: string, remote: string): string {
  const B = parseLog(base)
  const L = parseLog(local)
  const R = parseLog(remote)
  const preamble = L.preamble === B.preamble ? R.preamble : L.preamble
  // Identity = the whole block: a rolled-back entry is in base, not in local, so it is not resurrected.
  const blocks = mergeKeys(B.blocks, L.blocks, R.blocks).sort((a, b) => {
    const x = stampOf(a)
    const y = stampOf(b)
    return x < y ? -1 : x > y ? 1 : 0
  })
  const parts = preamble === "" ? blocks : [preamble, ...blocks]
  return `${parts.join("\n\n")}\n`
}

/** Merge of one `log/YYYY-MM.md`: 3-way set merge over entry blocks, then stable sort by header stamp. */
export function mergeLogFile(base: string | null, local: string | null, remote: string | null): string | null {
  return mergeFile(base, local, remote, mergeLog3)
}

// ---------------------------------------------------------------------------
// Orders (global scope only is synced)
// ---------------------------------------------------------------------------

type OrdersRead = { readonly ok: true; readonly list: MemoryOrder[] } | { readonly ok: false; readonly reason: string }

export type OrdersMerge = { readonly ok: true; readonly orders: MemoryOrder[] } | { readonly ok: false; readonly reason: string }

const ORDER_SCOPES: readonly string[] = ["session", "project", "global"]

function isOrderEntry(value: unknown): value is MemoryOrder {
  if (typeof value !== "object" || value === null) return false
  const order = value as Partial<MemoryOrder>
  return (
    typeof order.id === "string" &&
    typeof order.topic === "string" &&
    typeof order.instruction === "string" &&
    typeof order.scope === "string" &&
    ORDER_SCOPES.includes(order.scope) &&
    typeof order.createdAt === "number"
  )
}

/** Null or blank text is an empty list here; the callers decide what "no information" means. */
function readOrders(text: string | null): OrdersRead {
  if (text === null || blank(text)) return { ok: true, list: [] }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { ok: false, reason: `orders.json is not valid JSON: ${String(error)}` }
  }
  if (!Array.isArray(raw)) return { ok: false, reason: "orders.json is not a list" }
  if (!raw.every(isOrderEntry)) return { ok: false, reason: "orders.json has a malformed entry" }
  return { ok: true, list: raw }
}

/** Canonical orders.json text (same format as memory-orders.ts). */
export function ordersJson(orders: readonly MemoryOrder[]): string {
  return `${JSON.stringify(orders, null, 2)}\n`
}

const isGlobal = (order: MemoryOrder): boolean => order.scope === "global"

const orderKey = (order: MemoryOrder): string =>
  JSON.stringify([order.id, order.topic, order.instruction, order.scope, order.rootID ?? null, order.project ?? null, order.createdAt])

function byId(list: readonly MemoryOrder[]): Map<string, MemoryOrder> {
  const map = new Map<string, MemoryOrder>()
  for (const order of list) if (!map.has(order.id)) map.set(order.id, order)
  return map
}

/** Same id on both sides with different content: the side that changed wins; both changed → smaller key. */
function pickOrder(base: MemoryOrder | undefined, local: MemoryOrder | undefined, remote: MemoryOrder | undefined): MemoryOrder {
  if (local && remote) {
    const l = orderKey(local)
    const r = orderKey(remote)
    if (l === r) return local
    if (base && orderKey(base) === l) return remote
    if (base && orderKey(base) === r) return local
    return l < r ? local : remote
  }
  const only = local ?? remote
  if (!only) throw new Error("pickOrder: order missing on both sides")
  return only
}

/**
 * Merge of orders.json. Returns the full order list to write locally: local session and project orders
 * are kept untouched; global orders are a 3-way set merge by id. Remote session/project orders are
 * ignored. An unreadable local or remote file fails (skip orders this cycle); a missing or blank one
 * reads as the base.
 */
export function mergeOrders(base: string | null, local: string | null, remote: string | null): OrdersMerge {
  const baseRead = readOrders(base)
  const baseList = baseRead.ok ? baseRead.list : []
  const localRead: OrdersRead = local === null || blank(local) ? { ok: true, list: baseList } : readOrders(local)
  const remoteRead: OrdersRead = remote === null || blank(remote) ? { ok: true, list: baseList } : readOrders(remote)
  if (!localRead.ok) return { ok: false, reason: `local ${localRead.reason}` }
  if (!remoteRead.ok) return { ok: false, reason: `remote ${remoteRead.reason}` }

  const bG = byId(baseList.filter(isGlobal))
  const lG = byId(localRead.list.filter(isGlobal))
  const rG = byId(remoteRead.list.filter(isGlobal))
  const merged = mergeKeys([...bG.keys()], [...lG.keys()], [...rG.keys()]).map((id) => pickOrder(bG.get(id), lG.get(id), rG.get(id)))
  return { ok: true, orders: [...localRead.list.filter((order) => !isGlobal(order)), ...merged] }
}

// ---------------------------------------------------------------------------
// Trees, items and the deletion guard
// ---------------------------------------------------------------------------

/**
 * Items of one synced file, as identities: entity items per section, log entry blocks, global order ids.
 * Empty for null or blank text. Used for counting and for the guard.
 */
export function itemKeys(path: string, text: string | null): string[] {
  if (text === null || blank(text)) return []
  if (path === "orders.json") {
    const read = readOrders(text)
    return read.ok ? read.list.filter(isGlobal).map((order) => order.id) : []
  }
  if (isDocsPath(path)) return [path]
  if (path.startsWith("entities/")) {
    const keys: string[] = []
    for (const [section, items] of parsePage(text).sections) {
      for (const identity of items.keys()) keys.push(`${section}\u0000${identity}`)
    }
    return keys
  }
  return parseLog(text).blocks
}

/** Total items of a tree (synced paths only). */
export function countItems(tree: TreeFiles): number {
  let total = 0
  for (const [path, text] of tree) if (isSyncedPath(path)) total += itemKeys(path, text).length
  return total
}

export interface TreeMerge {
  /** Merged content for every synced path in the union of the three trees. `null` = delete. */
  readonly files: Map<string, string | null>
  /** Items in the merged tree that are not in remote. */
  readonly added: number
  /** Items in remote that are not in the merged tree. */
  readonly removed: number
  /**
   * Files that could not be merged (unreadable orders.json). Their merged value is the remote text, so
   * nothing is pushed for them; the caller must not apply them locally either.
   */
  readonly skipped: Array<{ readonly path: string; readonly reason: string }>
}

/** Merges the three synced trees file by file. Non-synced paths are ignored. Pure. */
export function mergeTree(base: TreeFiles, local: TreeFiles, remote: TreeFiles): TreeMerge {
  const paths = unique([...base.keys(), ...local.keys(), ...remote.keys()])
    .filter(isSyncedPath)
    .sort()
  const files = new Map<string, string | null>()
  const skipped: Array<{ path: string; reason: string }> = []
  let added = 0
  let removed = 0
  for (const path of paths) {
    const b = base.get(path) ?? null
    const l = local.get(path) ?? null
    const r = remote.get(path) ?? null
    let merged: string | null
    if (path === "orders.json") {
      const result = mergeOrders(b, l, r)
      if (result.ok) {
        // Only global orders are synced; session and project orders never leave the machine.
        const globals = result.orders.filter(isGlobal)
        merged = globals.length === 0 && r === null ? null : ordersJson(globals)
      } else {
        skipped.push({ path, reason: result.reason })
        merged = r
      }
    } else if (isDocsPath(path)) {
      const doc = mergeDoc(b, l, r)
      merged = doc.main
      if (doc.conflict !== undefined) {
        const copy = docsConflictPath(path, doc.conflict)
        if (!files.has(copy) && !local.has(copy) && isDocsPath(copy)) files.set(copy, doc.conflict)
      }
    } else {
      merged = path.startsWith("entities/") ? mergeEntityPage(b, l, r) : mergeLogFile(b, l, r)
    }
    files.set(path, merged)
    const mine = new Set(itemKeys(path, merged))
    const theirs = new Set(itemKeys(path, r))
    for (const key of mine) if (!theirs.has(key)) added++
    for (const key of theirs) if (!mine.has(key)) removed++
  }
  return { files, added, removed, skipped }
}

export interface GuardResult {
  readonly ok: boolean
  /** Remote items that the merged tree removes. */
  readonly removedItems: number
  /** Remote pages that the merged tree removes. */
  readonly removedPages: number
  /** Items in the remote tree. */
  readonly totalItems: number
  /** Why the guard refuses (only when `ok` is false). */
  readonly reason?: string
}

/**
 * Deletion guard: refuses (do not push) when the merged tree removes more than 25 % of the remote items
 * or more than 3 remote pages.
 */
export function deletionGuard(remote: TreeFiles, merged: ReadonlyMap<string, string | null>): GuardResult {
  let totalItems = 0
  let removedItems = 0
  let removedPages = 0
  for (const [path, text] of remote) {
    if (!isSyncedPath(path)) continue
    const theirs = itemKeys(path, text)
    totalItems += theirs.length
    const mine = merged.get(path) ?? null
    if (mine === null) {
      removedPages++
      removedItems += theirs.length
      continue
    }
    const kept = new Set(itemKeys(path, mine))
    removedItems += theirs.filter((key) => !kept.has(key)).length
  }
  const reasons: string[] = []
  if (removedPages > GUARD_MAX_PAGES) reasons.push(`removes ${removedPages} pages (max ${GUARD_MAX_PAGES})`)
  if (removedItems > GUARD_MAX_ITEM_FRACTION * totalItems) {
    reasons.push(`removes ${removedItems} of ${totalItems} items (max ${GUARD_MAX_ITEM_FRACTION * 100} %)`)
  }
  return {
    ok: reasons.length === 0,
    removedItems,
    removedPages,
    totalItems,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
  }
}

export interface IncomingCheck {
  readonly accepted: Map<string, string>
  readonly rejected: Array<{ readonly path: string; readonly reason: string }>
}

/**
 * Incoming name and size checks: only synced paths, at most INCOMING_MAX_FILES files, each at most
 * maxBytesFor(path). Files are visited in path order, so the result is deterministic.
 */
export function checkIncoming(files: TreeFiles): IncomingCheck {
  const accepted = new Map<string, string>()
  const rejected: Array<{ path: string; reason: string }> = []
  const encoder = new TextEncoder()
  const entries = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  for (const [path, text] of entries) {
    if (!isSyncedPath(path)) rejected.push({ path, reason: "not a synced file name" })
    else if (accepted.size >= INCOMING_MAX_FILES) rejected.push({ path, reason: `more than ${INCOMING_MAX_FILES} files` })
    else if (encoder.encode(text).byteLength > maxBytesFor(path)) rejected.push({ path, reason: `larger than ${maxBytesFor(path)} bytes` })
    else accepted.set(path, text)
  }
  return { accepted, rejected }
}

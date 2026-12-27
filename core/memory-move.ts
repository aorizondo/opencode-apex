/**
 * Moving apex's memory between its own store and OpenCode's `home_memory` layout, in both directions (2.4.42).
 *
 * Steps: copy (temp file + rename, mtime kept) → copy the changes again under the locks → check every file (count and sha256)
 * → only then flip the pointer (core/memory-home.ts). The old folder is kept as a backup and takes no more writes.
 * The sync lease is held for the whole move, so no sync cycle and no second move runs meanwhile.
 *
 * What to do with a file is always decided from three texts (core/memory-move-merge.ts): the live one (source), the one the
 * destination had BEFORE this move touched it, and the base both come from:
 *   - Before this move: every write is noted first in `<state>/apex/memory-move.files.jsonl` with what was there. So the second pass, or a
 *     repeat after a cut, starts from the original and never from its own half-made copy.
 *   - Base: when the pointer flips, `<state>/apex/memory-move-base-<epoch>.json` keeps what the retired folder held. On the way back, a file
 *     that is still as it was is simply old: the live one replaces it, and one deleted while living elsewhere is deleted.
 * Without a base (a first move into a folder that already has files) nothing says which side is newer: both are kept.
 *
 * What moves: `entities/`, `log/`, `orders.json`, `.history/`, `.import/` (ledgers), `.conflicts/`, and the learned skills.
 * What does not: OpenCode's own files in `memory/` (`projects/`, hand-written notes) and `docs/`, `scripts/`: they stay where they are.
 */

import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { basename, dirname, join, sep } from "node:path"
import { WIKI_INDEX } from "./learn-librarian.js"
import { journalFile, pointerFile, readPointer, type StorePointer, type StoreSide, hasApexMemory } from "./memory-home.js"
import { decide, holdsAll, isMergeable, ordersOf, type Base } from "./memory-move-merge.js"
import { manifestFile, type MigrationManifest } from "./memory-store.js"
import { acquireLease, holdsLease, memorySyncDirectory, refreshLease, releaseLease } from "./memory-sync-cycle.js"
import { removeStaleLock } from "./registry.js"
import { stateDirectory } from "./server-endpoint.js"
import { writeAtomic } from "./wiki.js"

export type MovePoint = "start" | "copied" | "locked" | "delta" | "verified" | "flipped" | "noted"

export interface MoveOptions {
  readonly from: StoreSide
  readonly to: StoreSide
  readonly dryRun: boolean
  readonly stateBase?: string
  readonly now?: () => number
  /** Test seam: called at named points; a throw is a crash there. */
  readonly hook?: (point: MovePoint) => void
  /** Test seam: called after each file written (1, 2, 3…); a throw is a crash in the middle of a pass. */
  readonly step?: (n: number) => void
  /** How long to wait for the sync lease (a running sync cycle) before giving up. Default 20 s. */
  readonly waitMs?: number
}

/** `updated`: the old copy at the destination was replaced by the live file. `removed`: it was deleted because the live one was. */
export type Outcome = "copied" | "identical" | "updated" | "removed" | "merged" | "contained" | "conflict" | "failed"

export interface ItemRow {
  readonly key: string
  readonly rel: string
  readonly outcome: Outcome
  readonly detail?: string
  /** Where the other copy went (conflict), and its sha256. */
  readonly copy?: string
  readonly copySha?: string
  /** sha256 of the source file, and of what the destination must hold after the move (null: no file). */
  readonly src?: string | null
  readonly expect?: string | null
}

export interface MoveCounts {
  readonly items: number
  readonly copied: number
  readonly identical: number
  readonly updated: number
  readonly removed: number
  readonly merged: number
  readonly contained: number
  readonly conflicts: number
  readonly failed: number
}

export interface MoveRecord {
  readonly id: string
  readonly at: number
  readonly epoch: number
  readonly from: StoreSide
  readonly to: StoreSide
  readonly previous: StorePointer | null
  /** Files this move created in the destination (absolute path → sha256): `undo` removes the ones nobody edited. */
  readonly created: Record<string, string>
  readonly conflicts: { rel: string; kept: string; copy: string }[]
  readonly merged: string[]
  readonly counts: MoveCounts
}

export interface MoveReport {
  readonly ok: boolean
  readonly dryRun: boolean
  readonly direction: string
  readonly counts: MoveCounts
  readonly conflicts: { rel: string; kept: string; copy: string }[]
  readonly merged: string[]
  readonly problems: string[]
  readonly alreadyThere: boolean
  /** Learned skills that stay in the OpenCode folder after leaving it (put there by the person, or different there). */
  readonly skillsLeft: string[]
  readonly ms: number
  readonly bytes: number
}

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex")
const WIKI_TOP = ["entities", "log", "orders.json", ".history", ".import", ".conflicts"] as const
const TMP = /\.apexmove-[0-9a-f]+\.tmp$/
const SKIP_NAME = /^\.wiki\.lock$|^\.wiki$|^\.moved-to\.txt$/

interface Item {
  readonly kind: "wiki" | "skill"
  readonly rel: string
  readonly abs: string
  readonly key: string
}

function walk(root: string, rel: string, out: string[], problems: string[], depth = 0): void {
  let names: string[]
  try {
    names = readdirSync(join(root, rel)).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`${rel}: unreadable: ${(error as Error).message}`)
    return
  }
  for (const name of names) {
    if (SKIP_NAME.test(name) || TMP.test(name)) continue
    const r = rel ? `${rel}/${name}` : name
    try {
      const info = lstatSync(join(root, r))
      if (info.isSymbolicLink()) problems.push(linkProblem(join(root, r)))
      else if (info.isDirectory()) {
        if (depth < 8) walk(root, r, out, problems, depth + 1)
        else problems.push(`${r}: too many folders deep`)
      } else if (info.isFile()) out.push(r)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`${r}: unreadable: ${(error as Error).message}`)
      // else: gone while listing
    }
  }
}

/**
 * Links are not followed: their text may live anywhere and was never synced, and a copy would stop following the original. Leaving
 * them out would make the page disappear from the memory. So the move stops and the person decides.
 */
const linkProblem = (path: string): string => `${path} is a symbolic link: replace it with a copy of the file, or remove it, and run the move again`

/** Everything apex owns in a side, as relative paths, and what cannot be moved safely (links, unreadable folders). */
export function scanSide(side: StoreSide): { items: Item[]; problems: string[] } {
  const items: Item[] = []
  const problems: string[] = []
  for (const top of WIKI_TOP) {
    const rels: string[] = []
    if (top === "orders.json") {
      try {
        const info = lstatSync(join(side.wikiDir, top))
        if (info.isSymbolicLink()) problems.push(linkProblem(join(side.wikiDir, top)))
        else if (info.isFile()) rels.push(top)
      } catch {
        // none
      }
    } else walk(side.wikiDir, top, rels, problems)
    for (const rel of rels) items.push({ kind: "wiki", rel, abs: join(side.wikiDir, rel), key: `wiki:${rel}` })
  }
  for (const id of learnedIds(side.skillsDir)) {
    if (lstatSync(join(side.skillsDir, id), { throwIfNoEntry: false })?.isSymbolicLink()) {
      problems.push(linkProblem(join(side.skillsDir, id)))
      continue
    }
    const rels: string[] = []
    if (lstatSync(join(side.skillsDir, id), { throwIfNoEntry: false })?.isDirectory()) walk(side.skillsDir, id, rels, problems)
    for (const rel of rels) items.push({ kind: "skill", rel, abs: join(side.skillsDir, rel), key: `skill:${rel}` })
  }
  return { items, problems }
}

export const listItems = (side: StoreSide): Item[] => scanSide(side).items

function learnedIds(skillsDir: string): string[] {
  try {
    return readdirSync(skillsDir).filter((n) => n.startsWith("learned-")).sort()
  } catch {
    return [] // no skills folder
  }
}

/** A cut injected by a test (`step`): it is a crash, so it must not be turned into a failed row. */
class TestCut extends Error {
  constructor(readonly inner: unknown) {
    super(`cut: ${String(inner)}`)
  }
}

let steps = 0
let stepHook: ((n: number) => void) | undefined

function step(): void {
  try {
    stepHook?.(++steps)
  } catch (error) {
    throw new TestCut(error)
  }
}

function atomicWrite(file: string, data: string | Buffer, mtimeMs: number, id: string): void {
  mkdirSync(dirname(file), { recursive: true })
  step()
  const tmp = `${file}.apexmove-${id}.tmp`
  writeFileSync(tmp, data)
  const when = new Date(mtimeMs)
  utimesSync(tmp, when, when)
  renameSync(tmp, file)
}

const readOrNull = (file: string): Buffer | null => {
  try {
    return readFileSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}
const shaOrNull = (data: Buffer | null): string | null => (data === null ? null : sha(data))

// ---------------------------------------------------------------------------
// What this move wrote (journal of files)
// ---------------------------------------------------------------------------

export const filesLog = (base: string = stateDirectory()): string => join(base, "apex", "memory-move.files.jsonl")

interface Touched {
  /** What was there before the first write of this move (null: nothing). */
  readonly before: Buffer | null
  /** Every content this move put there (null: it deleted the file). */
  readonly wrote: Set<string | null>
}

/** The destination files this move has touched, over all its attempts. Each write is noted before it is made. */
class FileJournal {
  readonly touched = new Map<string, Touched>()
  constructor(private readonly file: string, resume: boolean) {
    if (!resume) return
    let text = ""
    try {
      text = readFileSync(file, "utf8")
    } catch {
      return
    }
    for (const line of text.split("\n")) {
      if (line === "") continue
      try {
        const e = JSON.parse(line) as { dst: string; wrote: string | null; before?: string | null }
        const known = this.touched.get(e.dst)
        // An entry with `before` starts over: that text was not ours.
        if (known && e.before === undefined) known.wrote.add(e.wrote)
        else this.touched.set(e.dst, { before: typeof e.before === "string" ? Buffer.from(e.before, "base64") : null, wrote: new Set([e.wrote]) })
      } catch {
        // the last line of a cut run: its write was never made
      }
    }
  }
  /** What the destination held before this move: the file as it is, unless it is still what this move left there. */
  original(dst: string, current: Buffer | null): Buffer | null {
    const t = this.touched.get(dst)
    return t && t.wrote.has(shaOrNull(current)) ? t.before : current
  }
  note(dst: string, wrote: string | null, current: Buffer | null): void {
    const t = this.touched.get(dst)
    if (t && t.wrote.has(shaOrNull(current))) {
      if (t.wrote.has(wrote)) return
      t.wrote.add(wrote)
      this.append({ dst, wrote })
      return
    }
    // First time, or somebody else wrote there since: what is there now is the original.
    this.touched.set(dst, { before: current, wrote: new Set([wrote]) })
    this.append({ dst, wrote, before: current === null ? null : current.toString("base64") })
  }
  private append(entry: object): void {
    mkdirSync(dirname(this.file), { recursive: true })
    appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
  }
}

// ---------------------------------------------------------------------------
// The base: what a retired folder held when memory left it
// ---------------------------------------------------------------------------

export const baseFile = (epoch: number, base: string = stateDirectory()): string => join(base, "apex", `memory-move-base-${epoch}.json`)

interface BaseRecord {
  readonly v: 1
  readonly epoch: number
  readonly wikiDir: string
  /** Files of the retired folder: sha256, and the text of the ones that can be merged. */
  readonly files: Record<string, { readonly sha: string; readonly text?: string }>
  /** Learned skills the new folder already had before the move: they are the person's (`/learn-promote`), not copies of the move. */
  readonly skillsBefore: string[]
  /** Learned skills of the retired folder to remove from it: equal in the new one (`skillsToRetire`). */
  readonly retire?: string[]
}

function readBase(epoch: number, base: string): BaseRecord | undefined {
  try {
    const raw = JSON.parse(readFileSync(baseFile(epoch, base), "utf8")) as BaseRecord
    return raw.v === 1 && raw.epoch === epoch && typeof raw.files === "object" && raw.files !== null && Array.isArray(raw.skillsBefore) ? raw : undefined
  } catch {
    return undefined
  }
}

/** Finds the base of a destination file. `missing`: the destination is a folder memory left, but the record of it is gone. */
interface BaseSource {
  readonly missing: boolean
  readonly of: (key: string, dst: string) => Base | undefined
}

function baseSource(from: StoreSide, to: StoreSide, base: string): BaseSource {
  const pointer = readPointer(base)
  if (pointer?.retired && sameSide(pointer.retired, to)) {
    const record = readBase(pointer.epoch, base)
    if (!record || record.wikiDir !== to.wikiDir) return { missing: true, of: () => undefined }
    return { missing: false, of: (key) => (Object.hasOwn(record.files, key) ? record.files[key] : undefined) }
  }
  // `/apex-memory-store migrate` (2.4.41) left copies there: one still as it was written is an old copy, not other memory.
  try {
    const manifest = JSON.parse(readFileSync(manifestFile(join(base, "apex", "learn")), "utf8")) as MigrationManifest
    if (manifest.from === from.wikiDir && manifest.to === to.wikiDir) {
      return { missing: false, of: (_key, dst) => (Object.hasOwn(manifest.created, dst) && !/\.from-(?:apex|opencode)\.[^.]+$/.test(dst) ? { sha: manifest.created[dst]! } : undefined) }
    }
  } catch {
    // no migration
  }
  return { missing: false, of: () => undefined }
}

// ---------------------------------------------------------------------------
// One pass
// ---------------------------------------------------------------------------

interface Pass {
  readonly rows: ItemRow[]
  /** Files that did not exist at the destination before the move (path → sha256). */
  readonly created: Record<string, string>
  /** Learned skill ids the destination had before the move. */
  readonly skillsBefore: string[]
  /** The source as it was read, for the base record. */
  readonly source: BaseRecord["files"]
  readonly problems: string[]
  readonly bytes: number
}

interface PassContext {
  readonly from: StoreSide
  readonly to: StoreSide
  readonly write: boolean
  readonly id: string
  readonly journal: FileJournal
  readonly base: BaseSource
  /** Called for every file: keeps the locks and the lease fresh. */
  readonly beat: () => void
}

/** One pass over both sides. It can be repeated any number of times: it always starts from what was there before the move. */
function transfer(ctx: PassContext): Pass {
  const { from, to, journal } = ctx
  const sourceScan = scanSide(from)
  const destScan = scanSide(to)
  const problems = [...sourceScan.problems, ...destScan.problems]
  const rows: ItemRow[] = []
  const created: Record<string, string> = {}
  const source: Record<string, { sha: string; text?: string }> = {}
  const skillsBefore = new Set<string>()
  /** Destination files this pass wants, with their sha256 (null: absent). */
  const wanted = new Map<string, string | null>()
  let bytes = 0

  const put = (dst: string, data: Buffer | null, mtime: number, record = true): void => {
    const current = readOrNull(dst)
    const hash = shaOrNull(data)
    wanted.set(dst, hash)
    if (data !== null && record && journal.original(dst, current) === null) created[dst] = hash!
    if (shaOrNull(current) === hash || !ctx.write) return
    journal.note(dst, hash, current)
    if (data !== null) atomicWrite(dst, data, mtime, ctx.id)
    else {
      step()
      rmSync(dst, { force: true })
      pruneEmpty(dirname(dst), [to.wikiDir, to.skillsDir])
    }
  }
  /** Keeps the page that is about to be replaced or deleted, once per content. */
  const keep = (item: Item, original: Buffer, mtime: number): void => {
    if (item.kind === "wiki" && item.rel.startsWith(".")) return
    put(join(to.wikiDir, ".history", `${item.kind === "skill" ? `skills/${item.rel}` : item.rel}.${sha(original).slice(0, 12)}.premove`), original, mtime, false)
  }
  /** Where a second version goes: `.conflicts/<rel>.from-<label>`, with a hash when another one has the name. */
  const putAside = (item: Item, data: Buffer, mtime: number, label: string): { copy: string; copySha: string } => {
    const stem = join(to.wikiDir, ".conflicts", item.kind === "skill" ? join("skills", item.rel) : item.rel)
    const hash = sha(data)
    let copy = `${stem}.from-${label}`
    const there = wanted.has(copy) ? wanted.get(copy)! : shaOrNull(journal.original(copy, readOrNull(copy)))
    if (there !== null && there !== hash) copy = `${stem}.from-${label}-${hash.slice(0, 6)}`
    put(copy, data, mtime)
    return { copy, copySha: hash }
  }

  // `.conflicts/` and `.history/` first: the copies made for the other files must not take the name of one that is moving.
  const order = (i: Item): number => (i.kind === "wiki" && i.rel.startsWith(".") ? 0 : 1)
  const inSource = new Set(sourceScan.items.map((i) => i.key))
  // A file an earlier pass deleted is no longer listed, but it was there before the move: it is decided again like the rest.
  const listed = new Set([...inSource, ...destScan.items.map((i) => i.key)])
  const deleted: Item[] = []
  for (const [dst, t] of journal.touched) {
    if (t.before === null || existsSync(dst)) continue
    const kind = dst.startsWith(to.wikiDir + sep) ? "wiki" : "skill"
    const rel = dst.slice((kind === "wiki" ? to.wikiDir : to.skillsDir).length + 1).split(sep).join("/")
    if (!listed.has(`${kind}:${rel}`)) deleted.push({ kind, rel, abs: dst, key: `${kind}:${rel}` })
  }
  const items = [...sourceScan.items, ...destScan.items.filter((i) => !inSource.has(i.key)), ...deleted].sort((a, b) => order(a) - order(b))
  for (const item of items) {
    ctx.beat()
    const dst = join(item.kind === "wiki" ? to.wikiDir : to.skillsDir, item.rel)
    const live = inSource.has(item.key)
    try {
      const src = live ? readFileSync(item.abs) : null
      const mtime = live ? statSync(item.abs).mtimeMs : 0
      if (src) {
        bytes += src.length
        source[item.key] = { sha: sha(src), ...(item.kind === "wiki" && isMergeable(item.rel) ? { text: src.toString("utf8") } : {}) }
      }
      const current = readOrNull(dst)
      const original = journal.original(dst, current)
      const oldMtime = current === null ? mtime : statSync(dst).mtimeMs
      if (original !== null && item.kind === "skill") skillsBefore.add(item.rel.split("/")[0]!)
      if (src === null && original === null) continue // a copy of an earlier attempt whose source is gone: cleaned below
      const base = ctx.base.of(item.key, dst)
      if (ctx.base.missing && original !== null && shaOrNull(src) !== sha(original) && !(src === null && item.rel.startsWith("."))) {
        rows.push({ key: item.key, rel: item.rel, outcome: "failed", detail: `${UNDECIDED} (${dst})` })
        wanted.set(dst, shaOrNull(current))
        continue
      }
      const verdict = decide({ kind: item.kind, rel: item.rel, live: src, original, base, generatedIndex: WIKI_INDEX })
      if (verdict.outcome === "untouched") {
        put(dst, original, oldMtime)
        continue
      }
      if (original !== null && verdict.keepOriginal) keep(item, original, oldMtime)
      const aside = verdict.aside ? putAside(item, verdict.aside.data, verdict.aside.live ? mtime : oldMtime, verdict.aside.live ? from.store : to.store) : undefined
      put(dst, verdict.result, verdict.result !== null && src !== null && sha(verdict.result) === sha(src) ? mtime : Math.max(mtime, oldMtime))
      rows.push({ key: item.key, rel: item.rel, outcome: verdict.outcome, src: shaOrNull(src), expect: shaOrNull(verdict.result), ...(aside ?? {}) })
    } catch (error) {
      if (error instanceof TestCut) throw error.inner
      wanted.set(dst, null)
      rows.push({ key: item.key, rel: item.rel, outcome: "failed", detail: `${live ? "" : "at the destination: "}${(error as Error).message}` })
    }
  }

  // What an earlier attempt left and this one does not want (its source was deleted or changed since): back to what was there.
  if (ctx.write) {
    for (const [dst, t] of [...journal.touched]) {
      if (wanted.has(dst)) continue
      const current = readOrNull(dst)
      if (!t.wrote.has(shaOrNull(current))) continue
      try {
        put(dst, t.before, Date.now(), false)
      } catch (error) {
        if (error instanceof TestCut) throw error.inner
        problems.push(`${dst}: ${(error as Error).message}`)
      }
    }
  }
  return { rows, created, skillsBefore: [...skillsBefore], source, problems, bytes }
}

const UNDECIDED = "it is not the same in the folder memory left, and the record of what that folder held is gone: apex cannot tell what is old, deleted or new. Move that file or the whole old folder aside and run this again"

/** Removes the folders a deletion left empty, up to (not including) the roots. */
function pruneEmpty(dir: string, roots: readonly string[]): void {
  // Never a top folder of the memory (`entities/`), only what is under it, and the folder of a learned skill.
  const removable = (): boolean => roots.some((r) => dir.startsWith(r + sep) && (dirname(dir) !== r || basename(dir).startsWith("learned-")))
  while (removable()) {
    try {
      rmdirSync(dir)
    } catch {
      return
    }
    dir = dirname(dir)
  }
}

function countsOf(rows: readonly ItemRow[]): MoveCounts {
  const n = (o: Outcome): number => rows.filter((r) => r.outcome === o).length
  return { items: rows.length, copied: n("copied"), identical: n("identical"), updated: n("updated"), removed: n("removed"), merged: n("merged"), contained: n("contained"), conflicts: n("conflict"), failed: n("failed") }
}

const conflictsOf = (rows: readonly ItemRow[], to: StoreSide): MoveReport["conflicts"] =>
  rows.filter((r) => r.outcome === "conflict").map((r) => ({ rel: r.rel, kept: join(r.key.startsWith("skill:") ? to.skillsDir : to.wikiDir, r.rel), copy: r.copy ?? "" }))

/** Independent check after the last pass: reads both sides again and compares them with what was decided. */
function verify(from: StoreSide, to: StoreSide, rows: readonly ItemRow[], beat: () => void): string[] {
  const { items, problems } = scanSide(from)
  const byKey = new Map(rows.map((r) => [r.key, r]))
  for (const item of items) if (!byKey.has(item.key)) problems.push(`${item.rel}: not accounted for`)
  const present = new Map(items.map((i) => [i.key, i]))
  for (const row of rows) {
    beat()
    if (row.outcome === "failed") {
      problems.push(`${row.rel}: ${row.detail ?? "failed"}`)
      continue
    }
    try {
      const item = present.get(row.key)
      const src = item ? readFileSync(item.abs) : null
      const dst = readOrNull(join(row.key.startsWith("skill:") ? to.skillsDir : to.wikiDir, row.rel))
      if (shaOrNull(src) !== (row.src ?? null)) problems.push(`${row.rel}: changed while it was being moved`)
      else if (shaOrNull(dst) !== (row.expect ?? null)) problems.push(`${row.rel}: hash differs after the copy`)
      else if (row.outcome === "conflict" && (!row.copy || shaOrNull(readOrNull(row.copy)) !== row.copySha)) problems.push(`${row.rel}: conflict copy missing or different`)
      else if ((row.outcome === "merged" || row.outcome === "contained") && src && dst && !holdsAll(row.rel, dst.toString("utf8"), src.toString("utf8"))) problems.push(`${row.rel}: destination does not hold everything of the source`)
    } catch (error) {
      problems.push(`${row.rel}: ${(error as Error).message}`)
    }
  }
  return problems
}

const recordFile = (base: string): string => join(base, "apex", "memory-move-last.json")

export function readMoveRecord(base: string = stateDirectory()): MoveRecord | undefined {
  try {
    return JSON.parse(readFileSync(recordFile(base), "utf8")) as MoveRecord
  } catch {
    return undefined
  }
}

interface Journal {
  id: string
  /** The run ended without finishing (an error or a failed check): the journal stays for the next run, but nothing is running. */
  ended?: boolean
  from: StoreSide
  to: StoreSide
  at: number
  pid: number
}

export function readJournal(base: string = stateDirectory()): Journal | undefined {
  try {
    return JSON.parse(readFileSync(journalFile(base), "utf8")) as Journal
  } catch {
    return undefined
  }
}

const sameSide = (a: StoreSide, b: StoreSide): boolean => a.wikiDir === b.wikiDir

/** Temporary files of a cut move: under the wiki folders, or under the learned skills of a skills folder (never the person's own). */
function cleanTmp(side: StoreSide): void {
  const clean = (dir: string, depth = 0): void => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      const path = join(dir, name)
      if (TMP.test(name)) rmSync(path, { force: true })
      else if (depth < 10 && lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) clean(path, depth + 1)
    }
  }
  try {
    for (const name of readdirSync(side.wikiDir)) if (TMP.test(name)) rmSync(join(side.wikiDir, name), { force: true })
  } catch {
    // no folder yet
  }
  for (const top of WIKI_TOP) clean(join(side.wikiDir, top))
  for (const id of learnedIds(side.skillsDir)) if (!lstatSync(join(side.skillsDir, id), { throwIfNoEntry: false })?.isSymbolicLink()) clean(join(side.skillsDir, id))
}

// ---------------------------------------------------------------------------
// Locks of the switch
// ---------------------------------------------------------------------------

interface Held {
  /** Still ours? Another process takes a lock that shows no life for 10 s (a very slow disk, a suspended computer). */
  readonly held: () => boolean
  readonly beat: () => void
  readonly release: () => void
}

/**
 * The lock of a wiki folder (the same `<dir>/.wiki.lock` as withWikiLock), but it can be lost and the move must know: a mark inside says
 * whose it is. Unlike withFileLock it never goes on without the lock.
 */
function lockFolder(wikiDir: string, waitMs = 60_000): Held | undefined {
  mkdirSync(wikiDir, { recursive: true })
  const lock = join(wikiDir, ".wiki.lock")
  const mark = join(lock, `move-${randomUUID()}`)
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      mkdirSync(lock)
      writeFileSync(mark, "")
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") continue // taken away between the two steps
      if (code !== "EEXIST") throw error
      if (removeStaleLock(lock, 10_000) === "retry") continue
      if (Date.now() >= deadline) return undefined
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
  const held = (): boolean => existsSync(mark)
  return {
    held,
    beat: () => {
      try {
        if (held()) utimesSync(lock, new Date(), new Date())
      } catch {
        // lost: held() says so before the switch
      }
    },
    release: () => {
      if (held()) rmSync(lock, { recursive: true, force: true })
    },
  }
}

const LOST = "the folder's lock was lost while checking (a very slow disk, or the computer was suspended), so another process may have written meanwhile"

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Leaving OpenCode's folder: it loads every skill in its skills folder, so the learned ones that are now, checked and equal, in the other
 * store would be active twice (and a rollback would remove only one). Ones the person put there before the move, and any that differ, stay.
 */
function skillsToRetire(from: StoreSide, rows: readonly ItemRow[], arrival: BaseRecord | undefined): { retire: string[]; left: string[] } {
  const retire: string[] = []
  const left: string[] = []
  if (from.store !== "opencode") return { retire, left }
  const files = rows.filter((r) => r.key.startsWith("skill:") && r.src)
  for (const id of new Set(files.map((r) => r.rel.split("/")[0]!))) {
    const mine = arrival ? !arrival.skillsBefore.includes(id) : /^apex: learned$/m.test(readOrNull(join(from.skillsDir, id, "SKILL.md"))?.toString("utf8") ?? "")
    const equal = files.filter((r) => r.rel.startsWith(`${id}/`)).every((r) => r.expect === r.src)
    ;(mine && equal ? retire : left).push(id)
  }
  return { retire, left }
}

/** Removes the copies `skillsToRetire` named, file by file and only as they were moved. It can be repeated (a cut after the switch). */
function retireSkills(skillsDir: string, record: BaseRecord | undefined): void {
  for (const id of record?.retire ?? []) {
    for (const [key, file] of Object.entries(record!.files)) {
      if (!key.startsWith(`skill:${id}/`)) continue
      const path = join(skillsDir, key.slice("skill:".length))
      try {
        if (shaOrNull(readOrNull(path)) !== file.sha) continue
        rmSync(path, { force: true })
        pruneEmpty(dirname(path), [skillsDir])
      } catch (error) {
        console.error(`[apex.memory] could not remove the old copy of ${id} from ${skillsDir}: ${String(error)}`)
      }
    }
  }
}

/** The move itself. Async only to wait for the sync lease. */
export async function moveMemory(options: MoveOptions): Promise<MoveReport> {
  const started = Date.now()
  const base = options.stateBase ?? stateDirectory()
  const { from, to } = options
  const direction = `${from.store} → ${to.store}`
  const empty = countsOf([])
  const report = (part: Partial<MoveReport>): MoveReport => ({ ok: false, dryRun: options.dryRun, direction, counts: empty, conflicts: [], merged: [], problems: [], alreadyThere: false, skillsLeft: [], ms: Date.now() - started, bytes: 0, ...part })
  const fail = (problems: string[], extra: Partial<MoveReport> = {}): MoveReport => report({ problems: problems.slice(0, 20), ...extra })
  if (sameSide(from, to)) return fail([`both sides are the same folder: ${from.wikiDir}`])
  const clearJournal = (): void => {
    rmSync(journalFile(base), { force: true })
    rmSync(filesLog(base), { force: true })
  }
  const already = (): MoveReport | undefined => {
    const current = readPointer(base)
    if (options.dryRun || !current || !sameSide(current.active, to)) return undefined
    // Already flipped (another process did it, or an earlier run was cut after the flip): nothing to copy, only leftovers to clear.
    clearJournal()
    if (current.retired) retireSkills(current.retired.skillsDir, readBase(current.epoch, base))
    return report({ ok: true, alreadyThere: true })
  }
  const done = already()
  if (done) return done
  const resumable = (): boolean => {
    const before = readJournal(base)
    return before !== undefined && sameSide(before.from, from) && sameSide(before.to, to)
  }
  const summary = (pass: Pass): Partial<MoveReport> => ({ counts: countsOf(pass.rows), conflicts: conflictsOf(pass.rows, to), merged: pass.rows.filter((r) => r.outcome === "merged").map((r) => r.rel), bytes: pass.bytes })

  if (options.dryRun) {
    const pass = transfer({ from, to, write: false, id: "dry", journal: new FileJournal(filesLog(base), resumable()), base: baseSource(from, to, base), beat: () => {} })
    const c = countsOf(pass.rows)
    const problems = [...pass.problems, ...pass.rows.filter((r) => r.outcome === "failed").map((r) => `${r.rel}: ${r.detail ?? "failed"}`)]
    return report({ ok: problems.length === 0, problems, alreadyThere: readPointer(base)?.store === to.store && c.copied + c.updated + c.removed + c.merged + c.conflicts === 0, ...summary(pass) })
  }

  // The sync lease: no sync cycle and no second move while this one runs.
  const syncDir = memorySyncDirectory(base)
  const now = options.now ?? Date.now
  let lease: string | undefined
  const deadline = Date.now() + (options.waitMs ?? 20_000)
  for (;;) {
    lease = acquireLease(syncDir, now())
    if (lease !== undefined || Date.now() >= deadline) break
    await sleep(250)
  }
  if (lease === undefined) return fail(["a memory sync or another move is running; try again in a minute"])
  const token = lease

  try {
    // Another mover may have finished while this one waited for the lease.
    const doneNow = already()
    if (doneNow) return doneNow
    const pointer = readPointer(base)
    steps = 0
    stepHook = options.step
    const id = randomUUID().slice(0, 8)
    if (!resumable()) rmSync(filesLog(base), { force: true })
    const journal = new FileJournal(filesLog(base), true)
    mkdirSync(dirname(journalFile(base)), { recursive: true })
    writeAtomic(journalFile(base), `${JSON.stringify({ id, from, to, at: now(), pid: process.pid } satisfies Journal)}\n`)
    options.hook?.("start")
    cleanTmp(to)

    let locks: Held[] = []
    let beatAt = Date.now()
    const beat = (): void => {
      if (Date.now() - beatAt < 1_000) return
      beatAt = Date.now()
      refreshLease(syncDir, now(), process.pid, token)
      for (const l of locks) l.beat()
    }
    const context: PassContext = { from, to, write: true, id, journal, base: baseSource(from, to, base), beat }

    // What cannot be moved is said before anything is written.
    const plan = transfer({ ...context, write: false })
    const blockers = [...plan.problems, ...plan.rows.filter((row) => row.outcome === "failed").map((row) => `${row.rel}: ${row.detail ?? "failed"}`)]
    if (blockers.length > 0) {
      // Nothing written by any attempt: there is no interrupted move to talk about.
      if (journal.touched.size === 0) clearJournal()
      else markEnded(base)
      return fail(blockers, summary(plan))
    }

    // Pass 1, no locks: writers keep working in the source meanwhile.
    transfer(context)
    options.hook?.("copied")

    // Pass 2 under the locks of both folders: nobody writes now, so what changed since pass 1 is copied and the result is checked.
    // If a lock is lost on the way, somebody may have written after the check: everything is looked at again, never switched.
    let result: MoveReport | undefined
    for (let attempt = 1; attempt <= 3 && result === undefined; attempt++) {
      try {
        for (const dir of [from.wikiDir, to.wikiDir].sort()) {
          const lock = lockFolder(dir)
          if (!lock) break
          locks.push(lock)
        }
        if (locks.length < 2) {
          result = fail(["another process keeps the memory folder locked; try again in a minute"])
          break
        }
        options.hook?.("locked")
        const pass = transfer(context)
        options.hook?.("delta")
        const problems = [...pass.problems, ...verify(from, to, pass.rows, beat)]
        if (problems.length > 0) {
          if (!locks.every((l) => l.held())) continue
          result = fail([...new Set(problems)], summary(pass))
          break
        }
        options.hook?.("verified")
        const epoch = (pointer?.epoch ?? 0) + 1
        const { counts, conflicts, merged } = summary(pass) as MoveReport
        const record: MoveRecord = { id, at: now(), epoch, from, to, previous: pointer ?? null, created: pass.created, conflicts, merged, counts }
        const arrival = pointer ? readBase(pointer.epoch, base) : undefined
        const skills = skillsToRetire(from, pass.rows, arrival)
        const kept: BaseRecord = { v: 1, epoch, wikiDir: from.wikiDir, files: pass.source, skillsBefore: pass.skillsBefore, retire: skills.retire }
        writeAtomic(baseFile(epoch, base), `${JSON.stringify(kept)}\n`)
        const next: StorePointer = { v: 1, store: to.store, epoch, at: now(), active: to, retired: from, via: "move" }
        if (!locks.every((l) => l.held()) || !holdsLease(syncDir, token)) continue
        writeAtomic(recordFile(base), `${JSON.stringify(record, null, 2)}\n`)
        writeAtomic(pointerFile(base), `${JSON.stringify(next, null, 2)}\n`)
        options.hook?.("flipped")
        retireSkills(from.skillsDir, kept)
        if (pointer) rmSync(baseFile(pointer.epoch, base), { force: true })
        result = report({ ok: true, skillsLeft: skills.left, ...summary(pass) })
      } finally {
        for (const l of locks) l.release()
        locks = []
      }
    }
    result ??= fail([LOST])
    if (!result.ok) {
      markEnded(base)
      return result
    }
    try {
      rmSync(join(to.wikiDir, ".moved-to.txt"), { force: true })
      writeFileSync(join(from.wikiDir, ".moved-to.txt"), `apex memory moved to ${to.wikiDir} (${new Date(now()).toISOString()}).\nThis folder is a backup: apex does not write here any more. Delete it when you no longer need it.\n`)
    } catch {
      // the note is a courtesy
    }
    options.hook?.("noted")
    clearJournal()
    return result
  } catch (error) {
    markEnded(base)
    throw error
  } finally {
    stepHook = undefined
    releaseLease(syncDir, token)
  }
}

function markEnded(base: string): void {
  const journal = readJournal(base)
  if (journal && !journal.ended) {
    try {
      writeAtomic(journalFile(base), `${JSON.stringify({ ...journal, ended: true })}\n`)
    } catch {
      // best effort
    }
  }
}

/** Undo of the last move: moves back (nothing written since is lost), then removes the copies that move made if nobody edited them. */
export async function undoMove(options: { stateBase?: string; dryRun: boolean; now?: () => number; hook?: (point: MovePoint) => void; waitMs?: number }): Promise<MoveReport | undefined> {
  const base = options.stateBase ?? stateDirectory()
  const record = readMoveRecord(base)
  const pointer = readPointer(base)
  if (!record || !pointer || pointer.epoch !== record.epoch) return undefined
  const report = await moveMemory({ from: record.to, to: record.from, dryRun: options.dryRun, stateBase: base, ...(options.now ? { now: options.now } : {}), ...(options.hook ? { hook: options.hook } : {}), ...(options.waitMs !== undefined ? { waitMs: options.waitMs } : {}) })
  if (report.ok && !options.dryRun) {
    for (const [path, hash] of Object.entries(record.created)) {
      try {
        if (sha(readFileSync(path)) === hash) rmSync(path, { force: true })
      } catch {
        // already gone
      }
    }
    rmSync(recordFile(base), { force: true })
  }
  return report
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export interface SideStats {
  readonly store: string
  readonly wikiDir: string
  readonly entities: number
  readonly logs: number
  readonly orders: number
  readonly history: number
  readonly skills: number
  readonly bytes: number
  readonly conflicts: number
}

export function sideStats(side: StoreSide): SideStats {
  const items = listItems(side)
  let bytes = 0
  for (const i of items) {
    try {
      bytes += statSync(i.abs).size
    } catch {
      // gone
    }
  }
  const count = (re: RegExp): number => items.filter((i) => i.kind === "wiki" && re.test(i.rel)).length
  let orders = 0
  try {
    orders = ordersOf(readFileSync(join(side.wikiDir, "orders.json"), "utf8"))?.length ?? 0
  } catch {
    // none
  }
  return {
    store: side.store,
    wikiDir: side.wikiDir,
    entities: count(/^entities\/(?!_)[^/]+\.md$/),
    logs: count(/^log\/[^/]+\.md$/),
    orders,
    history: count(/^\.history\//),
    skills: new Set(items.filter((i) => i.kind === "skill").map((i) => i.rel.split("/")[0])).size,
    bytes,
    conflicts: count(/^\.conflicts\//),
  }
}

export { hasApexMemory }

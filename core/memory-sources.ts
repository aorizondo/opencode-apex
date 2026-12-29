/**
 * `memory.sources` (2.4.16): folders or files of notes the person already has, used as memory.
 *
 * - `index` (default): recall reads the files in place, nothing is copied. Text and Markdown only (`.md`, `.markdown`, `.txt`),
 *   caps on files, bytes and entries, binary files skipped, symlinks that leave the folder refused, parsed once per
 *   mtime+size, and refreshed in the background: `snapshot()` never touches the disk on the caller's path.
 * - `ingest`: new or changed files go to the librarian as a learning pass (the normal proposal path: scanner, autonomy
 *   level, approval, ledger). A ledger (`<wiki>/.import/sources.json`) keeps mtime+hash per file.
 *
 * Everything read is untrusted text. Every chunk goes through the learn scanner: a secret or a flagged chunk is dropped,
 * external URLs are masked to `‹host›`. Recalled lines carry the file path (`file:<absolute path>`).
 * Pure of OpenCode: paths are injected.
 */

import { createHash } from "node:crypto"
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, relative, sep } from "node:path"
import { hasDirective, maskExternalUrls, scanProposal } from "./learn-scan.js"
import { withFileLock } from "./registry.js"
import { recallWords, type RecallExtra, type RecallFile, type WikiEntry } from "./wiki-recall.js"
import { withWikiLock, writeAtomic } from "./wiki.js"
import { liveDir } from "./memory-home.js"

export interface MemorySourceConfig {
  readonly path: string
  readonly glob?: string
  readonly project?: string
  readonly mode: "index" | "ingest"
  readonly watch?: boolean
}

export const SOURCE_LIMITS = {
  maxFilesPerSource: 200,
  maxFileBytes: 128 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
  maxEntriesPerFile: 60,
  maxChunkChars: 600,
  maxDepth: 6,
  /** Ingest: files handed to the librarian per tick, and characters per file (the scan cap is 6000 for the whole message). */
  ingestFilesPerTick: 2,
  ingestChars: 4500,
} as const

const TEXT_EXT = /\.(?:md|markdown|txt)$/i
const SKIP_DIRS = new Set(["node_modules", ".git"])

export function expandHome(path: string, home: string = homedir()): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path
}

/** `*` (no slash), `**` (any depth), `?`; matched against the path relative to the source folder, with `/`. */
export function globToRegExp(glob: string): RegExp {
  let re = ""
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++
        if (glob[i + 1] === "/") {
          i++
          re += "(?:.*/)?"
        } else re += ".*"
      } else re += "[^/]*"
    } else if (c === "?") re += "[^/]"
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${re}$`)
}

export interface ListedFile {
  readonly abs: string
  readonly rel: string
  readonly size: number
  readonly mtimeMs: number
}

const inside = (root: string, target: string): boolean => target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)

function looksBinary(file: string): boolean {
  try {
    const fd = openSync(file, "r")
    try {
      const buf = Buffer.alloc(4096)
      const n = readSync(fd, buf, 0, 4096, 0)
      return buf.subarray(0, n).includes(0)
    } finally {
      closeSync(fd)
    }
  } catch {
    return true
  }
}

/** Files of one source under the caps. Never follows a symlink out of the source folder. */
export function listSourceFiles(source: MemorySourceConfig, home: string = homedir()): { files: ListedFile[]; notes: string[] } {
  const notes: string[] = []
  const files: ListedFile[] = []
  const root = expandHome(source.path, home)
  let realRoot: string
  try {
    realRoot = realpathSync(root)
  } catch {
    return { files, notes: [`${source.path}: not found`] }
  }
  const glob = source.glob ? globToRegExp(source.glob) : undefined
  const add = (abs: string, rel: string, size: number, mtimeMs: number): void => {
    if (!TEXT_EXT.test(abs)) return
    if (glob && !glob.test(rel)) return
    if (size > SOURCE_LIMITS.maxFileBytes) {
      notes.push(`${rel}: larger than ${SOURCE_LIMITS.maxFileBytes / 1024} KB, skipped`)
      return
    }
    if (files.length >= SOURCE_LIMITS.maxFilesPerSource) return
    if (looksBinary(abs)) return
    files.push({ abs, rel, size, mtimeMs })
  }
  const rootStat = statSync(realRoot)
  if (rootStat.isFile()) {
    add(realRoot, realRoot.split(sep).pop() ?? realRoot, rootStat.size, rootStat.mtimeMs)
    return { files, notes }
  }
  const walk = (dir: string, depth: number): void => {
    if (depth > SOURCE_LIMITS.maxDepth || files.length >= SOURCE_LIMITS.maxFilesPerSource) return
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      return
    }
    for (const name of names) {
      if (name.startsWith(".") || SKIP_DIRS.has(name)) continue
      const full = join(dir, name)
      let stat
      try {
        stat = lstatSync(full)
        if (stat.isSymbolicLink()) {
          const target = realpathSync(full)
          if (!inside(realRoot, target)) {
            notes.push(`${relative(realRoot, full)}: symlink leaves the folder, refused`)
            continue
          }
          stat = statSync(target)
          if (stat.isDirectory()) continue // links to folders are not followed (loops); the folder itself is walked anyway
        }
      } catch {
        continue
      }
      if (stat.isDirectory()) walk(full, depth + 1)
      else if (stat.isFile()) add(full, relative(realRoot, full).split(sep).join("/"), stat.size, stat.mtimeMs)
    }
  }
  walk(realRoot, 0)
  if (files.length >= SOURCE_LIMITS.maxFilesPerSource) notes.push(`${source.path}: more than ${SOURCE_LIMITS.maxFilesPerSource} files, the rest are not read`)
  return { files, notes }
}

// ---------------------------------------------------------------------------
// Chunks and entries
// ---------------------------------------------------------------------------

export interface Chunk {
  readonly title: string
  readonly body: string
  readonly line: number
}

const flat = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, " ").replace(/\s+/g, " ").trim()

/** Splits Markdown or text into chunks by heading and paragraph, each at most `maxChars` of body. */
export function chunkText(text: string, fallbackTitle: string, maxChars: number = SOURCE_LIMITS.maxChunkChars): Chunk[] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/^﻿/, "")
  const fm = /^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(normalized)
  const bodyText = fm ? normalized.slice(fm[0].length) : normalized
  const skipped = fm ? fm[0].split("\n").length - 1 : 0
  const out: Chunk[] = []
  let heading = fallbackTitle
  let buf: string[] = []
  let start = 1 + skipped
  const flush = (): void => {
    const body = flat(buf.join(" "))
    buf = []
    if (body) out.push({ title: heading, body, line: start })
  }
  const lines = bodyText.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const h = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line)
    if (h) {
      flush()
      heading = flat(h[1] ?? "") || fallbackTitle
      start = i + 2 + skipped
      continue
    }
    if (line.trim() === "") {
      const size = buf.join(" ").length
      if (size >= maxChars / 2) {
        flush()
        start = i + 2 + skipped
      }
      continue
    }
    if (buf.length === 0) start = i + 1 + skipped
    buf.push(line.trim().replace(/^[-*]\s+/, ""))
    if (buf.join(" ").length >= maxChars) flush()
  }
  flush()
  return out.map((chunk) => ({ ...chunk, title: chunk.title.slice(0, 100), body: chunk.body.length <= maxChars ? chunk.body : `${chunk.body.slice(0, maxChars - 1).trimEnd()}…` }))
}

const isoDate = (ms: number): string => {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Entries of one file: scanned chunks only. Dropped chunks are counted, never shown. */
export function entriesOfFile(file: ListedFile, text: string, redact: (text: string) => string): { entries: WikiEntry[]; dropped: number } {
  const entries: WikiEntry[] = []
  let dropped = 0
  const stem = file.rel.split("/").pop()!.replace(/\.[^.]+$/, "")
  for (const chunk of chunkText(text, stem)) {
    if (entries.length >= SOURCE_LIMITS.maxEntriesPerFile) break
    const title = maskExternalUrls(chunk.title)
    const body = maskExternalUrls(chunk.body)
    const scan = scanProposal({ title, body, evidence: "" }, redact)
    if (scan.reject || scan.flags.length > 0 || hasDirective(`${title} ${body}`)) {
      dropped++
      continue
    }
    const titleWords = recallWords(title)
    const words = new Set(titleWords)
    for (const word of recallWords(body)) words.add(word)
    entries.push({
      key: `s:${createHash("sha1").update(`${file.abs}\n${chunk.line}\n${title}\n${body}`).digest("hex").slice(0, 12)}`,
      path: `file:${file.abs}`,
      line: chunk.line,
      kind: "fact",
      date: isoDate(file.mtimeMs),
      at: file.mtimeMs,
      title,
      body,
      source: "import",
      titleWords,
      words,
    })
  }
  return { entries, dropped }
}

// ---------------------------------------------------------------------------
// Index (mode "index")
// ---------------------------------------------------------------------------

export interface SourceIndexDeps {
  readonly sources: () => readonly MemorySourceConfig[]
  readonly redact: (text: string) => string
  readonly home?: string
  readonly now?: () => number
  /** Minimum time between two background refreshes. Default 30 s. */
  readonly ttlMs?: number
}

export interface SourceIndex {
  /** The last refreshed state. Never reads the disk; schedules a refresh when it is stale. */
  snapshot(): RecallExtra | undefined
  refresh(): Promise<RecallExtra | undefined>
  notes(): readonly string[]
}

const yieldTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

export function createSourceIndex(deps: SourceIndexDeps): SourceIndex {
  const parsed = new Map<string, { mtimeMs: number; size: number; entries: WikiEntry[]; dropped: number }>()
  let snap: RecallExtra | undefined
  let notes: string[] = []
  let refreshing: Promise<RecallExtra | undefined> | undefined
  let lastAt = -Infinity
  const now = deps.now ?? Date.now
  const ttl = deps.ttlMs ?? 30_000

  const run = async (): Promise<RecallExtra | undefined> => {
    const sources = deps.sources().filter((s) => s.mode === "index")
    if (sources.length === 0) {
      snap = undefined
      return undefined
    }
    const found: string[] = []
    const files: RecallFile[] = []
    const sig: string[] = []
    let total = 0
    for (const source of sources) {
      const listed = listSourceFiles(source, deps.home)
      found.push(...listed.notes)
      for (const file of listed.files) {
        total += file.size
        if (total > SOURCE_LIMITS.maxTotalBytes) {
          found.push("memory.sources: total size cap reached, the rest is not read")
          break
        }
        let hit = parsed.get(file.abs)
        if (!hit || hit.mtimeMs !== file.mtimeMs || hit.size !== file.size) {
          await yieldTurn()
          try {
            const result = entriesOfFile(file, readFileSync(file.abs, "utf8"), deps.redact)
            hit = { mtimeMs: file.mtimeMs, size: file.size, entries: result.entries, dropped: result.dropped }
            parsed.set(file.abs, hit)
          } catch {
            continue
          }
        }
        if (hit.dropped > 0) found.push(`${file.rel}: ${hit.dropped} passage(s) left out (secret or instruction-like text)`)
        files.push({ path: `file:${file.abs}`, text: "", mtime: file.mtimeMs, entries: hit.entries })
        sig.push(`${file.abs}:${file.mtimeMs}:${file.size}`)
      }
    }
    notes = found
    snap = { files, signature: createHash("sha1").update(sig.join("\n")).digest("hex").slice(0, 16) }
    return snap
  }

  const refresh = (): Promise<RecallExtra | undefined> => {
    lastAt = now()
    refreshing ??= run()
      .catch((error: unknown) => {
        console.error(`[apex.memory-sources] refresh failed: ${String(error)}`)
        return snap
      })
      .finally(() => {
        refreshing = undefined
      })
    return refreshing
  }
  return {
    snapshot() {
      if (!refreshing && now() - lastAt >= ttl) void refresh()
      return snap
    },
    refresh,
    notes: () => notes,
  }
}

// ---------------------------------------------------------------------------
// Ingest (mode "ingest")
// ---------------------------------------------------------------------------

interface IngestLedger {
  /** `next`: characters already sent of a file longer than one piece; absent when all of it was sent. */
  files: Record<string, { hash: string; mtimeMs: number; at: number; next?: number }>
}

export const ingestLedgerFile = (wikiDir: string): string => join(wikiDir, ".import", "sources.json")

function readIngestLedger(file: string): IngestLedger {
  try {
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<IngestLedger>
      if (raw && typeof raw === "object" && raw.files && typeof raw.files === "object") return { files: raw.files }
    }
  } catch {
    // unreadable: start empty; the file is only replaced by the next successful ingest
  }
  return { files: {} }
}

export interface IngestDeps {
  readonly sources: () => readonly MemorySourceConfig[]
  readonly wikiDir: string
  readonly redact: (text: string) => string
  readonly home?: string
  /** Hands the document to the librarian. True when it was sent. */
  readonly send: (job: { label: string; text: string; project?: string }) => Promise<boolean>
  readonly dryRun?: boolean
}

export interface IngestReport {
  readonly sent: string[]
  readonly pending: number
  readonly skipped: string[]
}

/** Where a piece of at most `max` characters starting at `from` ends: at a blank line, else a line end, else a space, in its second half. */
export function pieceEnd(text: string, from: number, max: number): number {
  if (text.length - from <= max) return text.length
  for (const mark of ["\n\n", "\n", " "]) {
    const at = text.lastIndexOf(mark, from + max - mark.length)
    if (at >= from + max / 2) return at + mark.length
  }
  return from + max
}

/** One bounded tick: at most `ingestFilesPerTick` new or changed files. The ledger moves only for files that were sent. */
export async function ingestTick(given: IngestDeps): Promise<IngestReport> {
  const deps: IngestDeps = { ...given, wikiDir: liveDir(given.wikiDir) }
  const ledgerPath = ingestLedgerFile(deps.wikiDir)
  const ledger = readIngestLedger(ledgerPath)
  const sent: string[] = []
  const skipped: string[] = []
  let pending = 0
  const sources = deps.sources().filter((s) => s.mode === "ingest")
  for (const source of sources) {
    const listed = listSourceFiles(source, deps.home)
    for (const file of listed.files) {
      const known = ledger.files[file.abs]
      if (known && known.mtimeMs === file.mtimeMs && known.next === undefined) continue
      let text: string
      try {
        text = readFileSync(file.abs, "utf8")
      } catch {
        continue
      }
      const hash = createHash("sha256").update(text).digest("hex")
      if (known && known.hash === hash && known.next === undefined) {
        ledger.files[file.abs] = { ...known, mtimeMs: file.mtimeMs }
        continue
      }
      if (sent.length >= SOURCE_LIMITS.ingestFilesPerTick || deps.dryRun) {
        pending++
        continue
      }
      const whole = maskExternalUrls(text)
      const from = known && known.hash === hash ? (known.next ?? 0) : 0
      const to = pieceEnd(whole, from, SOURCE_LIMITS.ingestChars)
      const masked = whole.slice(from, to)
      // A longer file goes on in the next tick, piece by piece.
      const row = { hash, mtimeMs: file.mtimeMs, at: Date.now(), ...(to < whole.length ? { next: to } : {}) }
      if (to < whole.length) pending++
      const scan = scanProposal({ title: file.rel, body: masked, evidence: "" }, deps.redact)
      if (scan.reject || scan.flags.length > 0) {
        skipped.push(`${file.rel}: ${scan.reject ?? scan.flags.join("; ")}`)
        ledger.files[file.abs] = row
        continue
      }
      const delivered = await deps.send({ label: file.abs, text: masked, ...(source.project ? { project: source.project } : {}) })
      if (!delivered) {
        if (to >= whole.length) pending++
        continue
      }
      sent.push(file.abs)
      ledger.files[file.abs] = row
    }
  }
  if (!deps.dryRun && (sent.length > 0 || skipped.length > 0 || Object.keys(ledger.files).length > 0)) {
    mkdirSync(join(ledgerPath, ".."), { recursive: true })
    withWikiLock(deps.wikiDir, () => withFileLock(ledgerPath, () => writeAtomic(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`)))
  }
  return { sent, pending, skipped }
}

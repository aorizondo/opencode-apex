/**
 * Import of Claude Code memories into the apex wiki (2.4.16). One direction only: apex reads
 * `<claude dir>/projects/<slug>/memory/*.md` and never writes under `~/.claude`.
 *
 * - `MEMORY.md` is an index and is never an entry. Each other `.md` file has a frontmatter (`name`, `description`,
 *   `metadata.type` or `type`: user | feedback | project | reference) and a body.
 * - Mapping: user → entity `User` (facts); feedback → entity `User` (prefers, keeping its Why / How to apply);
 *   project → the project's entity (facts), or `Claude-imports` when the folder cannot be resolved to one directory;
 *   reference → an entity named after the memory. `[[name]]` links become `links` bullets.
 * - Every bullet ends with ` ⟨src:claude:<slug>/<file>⟩`. The text is untrusted: it goes through the same scanner as
 *   learning proposals (secret → skipped, directive/invisible/pipe → skipped), URLs are masked, size is capped.
 * - A ledger (`<wiki>/.import/claude.json`) remembers per source file the mtime, the hash and the bullets written.
 *   An updated file marks its earlier bullets `⟨sup:claude-update⟩` (superseded, still on disk) and writes the new
 *   ones; a deleted source is only reported. `undoLastImport` removes the bullets of the last run and clears the
 *   marks it made; pages go through rewritePage, which keeps a `.history/` copy.
 * - The slug is the absolute path with every non-alphanumeric character turned into `-`: ambiguous. `resolveSlug`
 *   tests existing directories; several or no match → no project (said in the report).
 *
 * Pure of OpenCode: every path is injected (tests use temp dirs).
 */

import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { FLAG_DIRECTIVE, hasDirective, maskExternalUrls, scanProposal } from "./learn-scan.js"
import { wikiBootstrap } from "./learn-librarian.js"
import { withFileLock } from "./registry.js"
import { liveDir } from "./memory-home.js"
import { entityPath, entityRelPath, rewritePage, sanitizeName, upsertEntity, withWikiLock, writeAtomic } from "./wiki.js"
import { personSay, phrase } from "./speaking.js"
import { EN, ES, PHRASES_ES } from "./text/memory-text.js"

const say = personSay(EN, ES)

export const MAX_MEMORY_FILE_BYTES = 64 * 1024
export const MAX_FILES_PER_PROJECT = 300
export const MAX_BULLET_CHARS = 600
const SUPERSEDE_MARK = "⟨sup:claude-update⟩"
export const UNRESOLVED_ENTITY = "Claude-imports"

export type MemoryType = "user" | "feedback" | "project" | "reference"

export interface ParsedMemory {
  readonly name: string
  readonly description: string
  readonly type: MemoryType
  readonly body: string
  readonly links: readonly string[]
}

export interface ClaudeImportDeps {
  readonly wikiDir: string
  /** Ledger folder. Default `<wikiDir>/.import`. */
  readonly importDir?: string
  /** `<claude dir>`; default CLAUDE_CONFIG_DIR or `~/.claude` (use `claudeConfigDir`). */
  readonly claudeDir: string
  /** Text with secrets masked (the redaction engine). Identity when there is none: then nothing is auto-detected. */
  readonly redact: (text: string) => string
  readonly now?: () => Date
  /** Root the slug resolution walks from (tests). Default `/`. */
  readonly fsRoot?: string
}

export interface ClaudeImportOptions {
  readonly project?: string
  readonly dryRun?: boolean
}

export type FileAction = "new" | "updated" | "unchanged" | "skipped-secret" | "skipped-flagged" | "skipped-other" | "source-deleted"

export interface FileResult {
  readonly key: string
  readonly action: FileAction
  readonly reason?: string
  readonly target?: string
}

export interface ClaudeImportReport {
  readonly dryRun: boolean
  readonly claudeDir: string
  readonly projectsSeen: number
  readonly results: readonly FileResult[]
  /** Notes for the person: unresolved slugs, caps, conflicts. */
  readonly notes: readonly string[]
  readonly counts: Readonly<Record<FileAction, number>>
}

interface WriteRecord {
  readonly path: string
  readonly bullet: string
}

interface LedgerFile {
  hash: string
  mtimeMs: number
  size: number
  name: string
  status: "active" | "skipped" | "source-deleted"
  writes: WriteRecord[]
}

interface RunRecord {
  at: number
  writes: WriteRecord[]
  supersedes: { path: string; from: string; to: string }[]
}

interface Ledger {
  version: 1
  files: Record<string, LedgerFile>
  lastRun?: RunRecord
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** `CLAUDE_CONFIG_DIR` or `~/.claude`. */
export function claudeConfigDir(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  const fromEnv = env.CLAUDE_CONFIG_DIR?.trim()
  return fromEnv ? resolve(fromEnv) : join(home, ".claude")
}

/** Claude Code's folder name of a project: every non-alphanumeric character becomes `-`. */
export function encodeSlug(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, "-")
}

/**
 * Directories whose encoded path is `slug`. Walks the real file system level by level (one readdir per level, only
 * names whose encoding fits the rest of the slug), so the cost is bounded by the matching branches.
 */
export function resolveSlug(slug: string, fsRoot = "/", maxMatches = 3): string[] {
  const found: string[] = []
  const walk = (dir: string, rest: string, depth: number): void => {
    if (found.length >= maxMatches || depth > 40) return
    if (rest === "") {
      found.push(dir)
      return
    }
    if (!rest.startsWith("-")) return
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      const encoded = `-${encodeSlug(name)}`
      if (rest !== encoded && !rest.startsWith(`${encoded}-`) && !(rest === encoded)) continue
      const child = join(dir, name)
      try {
        if (!statSync(child).isDirectory()) continue
      } catch {
        continue
      }
      walk(child, rest.slice(encoded.length), depth + 1)
    }
  }
  walk(fsRoot, slug, 0)
  return found
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const TYPES: readonly MemoryType[] = ["user", "feedback", "project", "reference"]

function unquote(value: string): string {
  const v = value.trim()
  return (v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")) ? v.slice(1, -1) : v
}

/** Frontmatter subset (`key: value`, one level of nesting for `metadata:`), then the body. Never throws. */
export function parseMemoryFile(text: string, fallbackName: string): ParsedMemory {
  const normalized = text.replace(/\r\n/g, "\n").replace(/^﻿/, "")
  let front: Record<string, string> = {}
  let body = normalized
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized)
  if (match) {
    body = normalized.slice(match[0].length)
    let parent = ""
    for (const raw of match[1]!.split("\n")) {
      const line = /^(\s*)([A-Za-z_][\w-]*):\s*(.*)$/.exec(raw)
      if (!line) continue
      const indent = line[1]!.length
      const key = line[2]!
      const value = unquote(line[3] ?? "")
      if (indent === 0) {
        parent = value === "" ? key : ""
        front[key] = value
      } else if (parent) front[`${parent}.${key}`] = value
    }
  }
  const rawType = (front["metadata.type"] ?? front.type ?? "").toLowerCase()
  const type: MemoryType = (TYPES as readonly string[]).includes(rawType) ? (rawType as MemoryType) : "reference"
  const links = [...new Set([...body.matchAll(/\[\[([^\]\n|]{1,80})(?:\|[^\]\n]*)?\]\]/g)].map((m) => m[1]!.trim()).filter(Boolean))]
  return {
    name: (front.name || fallbackName).trim().slice(0, 120),
    description: (front.description ?? "").trim(),
    type,
    body: body.trim(),
    links,
  }
}

const flat = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, " ").replace(/\*\*/g, "").replace(/\s+/g, " ").trim()

/** One-line bullet text: `name: description — body`, cut to MAX_BULLET_CHARS. */
export function bulletText(memory: ParsedMemory): string {
  const parts = [memory.description, flat(memory.body.replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, "$1"))].filter(Boolean)
  const body = parts.join(" — ")
  const full = body ? `${flat(memory.name)}: ${body}` : flat(memory.name)
  return full.length <= MAX_BULLET_CHARS ? full : `${full.slice(0, MAX_BULLET_CHARS - 1).trimEnd()}…`
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

const ledgerFile = (deps: ClaudeImportDeps): string => join(deps.importDir ?? join(deps.wikiDir, ".import"), "claude.json")

function readLedger(file: string): Ledger {
  try {
    if (!existsSync(file)) return { version: 1, files: {} }
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Ledger>
    if (raw && typeof raw === "object" && raw.files && typeof raw.files === "object") return { version: 1, files: raw.files, ...(raw.lastRun ? { lastRun: raw.lastRun } : {}) }
  } catch (error) {
    console.error(`[apex.memory-import] ledger unreadable, starting empty (the file stays as it is): ${String(error)}`)
  }
  return { version: 1, files: {} }
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

interface Target {
  readonly entity: string
  readonly section: "facts" | "prefers" | "links"
}

function targetFor(memory: ParsedMemory, project: { entity: string } | undefined): Target {
  switch (memory.type) {
    case "user":
      return { entity: "User", section: "facts" }
    case "feedback":
      return { entity: "User", section: "prefers" }
    case "project":
      return { entity: project?.entity ?? UNRESOLVED_ENTITY, section: "facts" }
    default:
      return { entity: sanitizeSafe(memory.name) ?? UNRESOLVED_ENTITY, section: "facts" }
  }
}

function sanitizeSafe(name: string): string | undefined {
  try {
    return sanitizeName(name)
  } catch {
    return undefined
  }
}

const sourceTag = (key: string): string => `claude:${key.replace(/[⟩\r\n]/g, "_").slice(0, 190)}`

/** The exact bullet line `upsertEntity` writes for this text and source (so it can be found again). */
function bulletLine(text: string, key: string): string {
  return `- ${text} ⟨src:${sourceTag(key)}⟩`
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

interface SlugDir {
  readonly slug: string
  readonly memoryDir: string
}

function listSlugDirs(claudeDir: string, only?: string): SlugDir[] {
  const root = join(claudeDir, "projects")
  const slugs = only !== undefined ? [only] : (() => {
    try {
      return readdirSync(root)
    } catch {
      return []
    }
  })()
  const out: SlugDir[] = []
  for (const slug of slugs.sort()) {
    const memoryDir = join(root, slug, "memory")
    try {
      if (statSync(memoryDir).isDirectory()) out.push({ slug, memoryDir })
    } catch {
      // no memory folder for this project
    }
  }
  return out
}

const emptyCounts = (): Record<FileAction, number> => ({
  new: 0,
  updated: 0,
  unchanged: 0,
  "skipped-secret": 0,
  "skipped-flagged": 0,
  "skipped-other": 0,
  "source-deleted": 0,
})

/** Marks the exact bullet `from` of a page superseded (history copy kept). False when the line is not there any more. */
function markSuperseded(wikiDir: string, path: string, from: string, now: Date): string | undefined {
  return withWikiLock(wikiDir, () => {
    const file = join(wikiDir, path)
    if (!existsSync(file)) return undefined
    const lines = readFileSync(file, "utf8").split("\n")
    const at = lines.findIndex((line) => line.trim() === from)
    if (at < 0) return undefined
    const tagAt = lines[at]!.lastIndexOf(" ⟨src:")
    const marked = `${lines[at]!.slice(0, tagAt)} ${SUPERSEDE_MARK}${lines[at]!.slice(tagAt)}`
    lines[at] = marked
    rewritePage(wikiDir, path, lines.join("\n"), now)
    return marked.trim()
  })
}

export function runClaudeImport(given: ClaudeImportDeps, options: ClaudeImportOptions = {}): ClaudeImportReport {
  const deps: ClaudeImportDeps = { ...given, wikiDir: liveDir(given.wikiDir) }
  const now = deps.now?.() ?? new Date()
  const dry = options.dryRun === true
  const notes: string[] = []
  const results: FileResult[] = []
  const counts = emptyCounts()
  const push = (result: FileResult): void => {
    results.push(result)
    counts[result.action]++
  }
  const lfile = ledgerFile(deps)
  const ledger = readLedger(lfile)
  const run: RunRecord = { at: now.getTime(), writes: [], supersedes: [] }

  let only: string | undefined
  let explicitProject: string | undefined
  if (options.project) {
    explicitProject = resolve(options.project)
    only = encodeSlug(explicitProject)
  }
  const slugDirs = listSlugDirs(deps.claudeDir, only)
  if (only !== undefined && slugDirs.length === 0) notes.push(`no Claude memory folder for ${explicitProject} (looked for projects/${only}/memory)`)

  if (!dry) wikiBootstrap(deps.wikiDir)
  const seenKeys = new Set<string>()

  for (const { slug, memoryDir } of slugDirs) {
    let project: { dir?: string; entity: string } | undefined
    if (explicitProject) {
      const entity = sanitizeSafe(basename(explicitProject))
      project = entity ? { dir: explicitProject, entity } : undefined
    } else {
      const dirs = resolveSlug(slug, deps.fsRoot ?? "/")
      if (dirs.length === 1) {
        const entity = sanitizeSafe(basename(dirs[0]!))
        project = entity ? { dir: dirs[0]!, entity } : undefined
      } else {
        notes.push(`${slug}: ${dirs.length === 0 ? "no existing directory matches this folder name" : "several directories match this folder name"}; imported without a project (project memories go to ${UNRESOLVED_ENTITY})`)
      }
    }

    let names: string[]
    try {
      names = readdirSync(memoryDir).filter((n) => n.endsWith(".md") && n !== "MEMORY.md" && !n.startsWith(".")).sort()
    } catch {
      continue
    }
    if (names.length > MAX_FILES_PER_PROJECT) {
      notes.push(`${slug}: ${names.length} memory files, only the first ${MAX_FILES_PER_PROJECT} are read`)
      names = names.slice(0, MAX_FILES_PER_PROJECT)
    }

    for (const fileName of names) {
      const key = `${slug}/${fileName}`
      seenKeys.add(key)
      const path = join(memoryDir, fileName)
      let stat
      try {
        stat = lstatSync(path)
      } catch {
        continue
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        push({ key, action: "skipped-other", reason: "not a regular file (symlinks are not followed)" })
        continue
      }
      if (stat.size > MAX_MEMORY_FILE_BYTES) {
        push({ key, action: "skipped-other", reason: `larger than ${MAX_MEMORY_FILE_BYTES / 1024} KB` })
        continue
      }
      const known = ledger.files[key]
      if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size && known.status !== "source-deleted") {
        push({ key, action: "unchanged" })
        continue
      }
      let text: string
      try {
        text = readFileSync(path, "utf8")
      } catch {
        push({ key, action: "skipped-other", reason: "unreadable" })
        continue
      }
      if (text.includes("\u0000")) {
        push({ key, action: "skipped-other", reason: "binary" })
        continue
      }
      const hash = createHash("sha256").update(text).digest("hex")
      if (known && known.hash === hash && known.status !== "source-deleted") {
        // Touched without a change: remember the new mtime, write nothing.
        if (!dry) ledger.files[key] = { ...known, mtimeMs: stat.mtimeMs, size: stat.size }
        push({ key, action: "unchanged" })
        continue
      }

      const memory = parseMemoryFile(text, fileName.replace(/\.md$/, ""))
      const line = maskExternalUrls(bulletText(memory))
      const linkTexts = memory.links.map((name) => `related: [[${name.replace(/[\]\r\n]/g, "")}]]`)
      const scan = scanProposal({ title: memory.name, body: `${line}\n${linkTexts.join("\n")}`, evidence: "" }, deps.redact)
      const skipRecord = (status: "skipped", action: FileAction, reason: string): void => {
        if (!dry) ledger.files[key] = { hash, mtimeMs: stat.mtimeMs, size: stat.size, name: memory.name, status, writes: known?.writes ?? [] }
        push({ key, action, reason })
      }
      if (scan.reject) {
        skipRecord("skipped", scan.reject.startsWith("secret") ? "skipped-secret" : "skipped-other", scan.reject)
        continue
      }
      if (scan.flags.length > 0 || hasDirective(line)) {
        const why = scan.flags.length > 0 ? scan.flags.join("; ") : FLAG_DIRECTIVE
        skipRecord("skipped", "skipped-flagged", why)
        continue
      }

      const target = targetFor(memory, project)
      const targetPath = entityRelPath(target.entity)
      const tagged = bulletLine(line, key)
      const writes: WriteRecord[] = []

      if (!dry) {
        // Earlier bullets of an updated source: marked superseded, never deleted. Edited elsewhere → kept as they are.
        for (const old of known?.writes ?? []) {
          if (old.bullet === tagged) continue
          const marked = markSuperseded(deps.wikiDir, old.path, old.bullet, now)
          if (marked) run.supersedes.push({ path: old.path, from: old.bullet, to: marked })
          else notes.push(`${key}: the earlier bullet in ${old.path} was edited or removed elsewhere; left as it is and the new text added beside it`)
        }
        const result = upsertEntity(deps.wikiDir, target.entity, target.section, line, now, sourceTag(key))
        writes.push({ path: result.path, bullet: result.bullet })
        if (!result.duplicate) run.writes.push({ path: result.path, bullet: result.bullet })
        for (const link of linkTexts) {
          const r = upsertEntity(deps.wikiDir, target.entity, "links", link, now, sourceTag(key))
          writes.push({ path: r.path, bullet: r.bullet })
          if (!r.duplicate) run.writes.push({ path: r.path, bullet: r.bullet })
        }
        ledger.files[key] = { hash, mtimeMs: stat.mtimeMs, size: stat.size, name: memory.name, status: "active", writes }
      }
      push({ key, action: known ? "updated" : "new", target: `${targetPath} (${target.section})` })
    }
  }

  // Sources that disappeared: reported, never deleted from the wiki.
  for (const [key, file] of Object.entries(ledger.files)) {
    if (seenKeys.has(key) || file.status === "source-deleted") continue
    const slug = key.split("/")[0]!
    if (only !== undefined && slug !== only) continue
    if (!dry) file.status = "source-deleted"
    push({ key, action: "source-deleted", reason: "source file gone; its entries stay in the wiki" })
  }

  if (!dry) {
    withWikiLock(deps.wikiDir, () => withFileLock(lfile, () => {
      mkdirSync(join(lfile, ".."), { recursive: true })
      // Merge with what another process may have written meanwhile: our run's files win key by key.
      const current = readLedger(lfile)
      const merged: Ledger = { version: 1, files: { ...current.files, ...ledger.files } }
      if (run.writes.length > 0 || run.supersedes.length > 0) merged.lastRun = run
      else if (current.lastRun) merged.lastRun = current.lastRun
      writeAtomic(lfile, `${JSON.stringify(merged, null, 2)}\n`)
    }))
  }
  return { dryRun: dry, claudeDir: deps.claudeDir, projectsSeen: slugDirs.length, results, notes, counts }
}

/** Removes the bullets the last real run wrote and clears the supersede marks it made. Pages keep a `.history/` copy. */
export function undoLastImport(given: ClaudeImportDeps): { ok: boolean; message: string } {
  const deps: ClaudeImportDeps = { ...given, wikiDir: liveDir(given.wikiDir) }
  const lfile = ledgerFile(deps)
  const ledger = readLedger(lfile)
  const last = ledger.lastRun
  if (!last || (last.writes.length === 0 && last.supersedes.length === 0)) return { ok: false, message: say("importUndoNone") }
  const now = deps.now?.() ?? new Date()
  let removed = 0
  let cleared = 0
  let missing = 0
  const byPage = new Map<string, { remove: string[]; swap: { from: string; to: string }[] }>()
  for (const w of last.writes) {
    const page = byPage.get(w.path) ?? { remove: [], swap: [] }
    page.remove.push(w.bullet)
    byPage.set(w.path, page)
  }
  for (const s of last.supersedes) {
    const page = byPage.get(s.path) ?? { remove: [], swap: [] }
    page.swap.push({ from: s.to, to: s.from })
    byPage.set(s.path, page)
  }
  withWikiLock(deps.wikiDir, () => {
    for (const [path, change] of byPage) {
      const file = join(deps.wikiDir, path)
      if (!existsSync(file)) {
        missing += change.remove.length + change.swap.length
        continue
      }
      let lines = readFileSync(file, "utf8").split("\n")
      for (const bullet of change.remove) {
        const at = lines.findIndex((line) => line.trim() === bullet)
        if (at < 0) missing++
        else {
          lines.splice(at, 1)
          removed++
        }
      }
      for (const swap of change.swap) {
        const at = lines.findIndex((line) => line.trim() === swap.from)
        if (at < 0) missing++
        else {
          lines[at] = swap.to
          cleared++
        }
      }
      rewritePage(deps.wikiDir, path, lines.join("\n"), now)
    }
  })
  // Files written by that run are forgotten so the next import writes them again.
  const undone = new Set(last.writes.map((w) => w.bullet))
  for (const [key, file] of Object.entries(ledger.files)) {
    if (!file.writes.some((w) => undone.has(w.bullet))) continue
    // An updated file goes back to its earlier bullets, still tracked: the next import marks them superseded again instead of adding a second copy.
    const earlier = last.supersedes.filter((s) => s.from.endsWith(`⟨src:${sourceTag(key)}⟩`)).map((s) => ({ path: s.path, bullet: s.from }))
    if (earlier.length > 0) ledger.files[key] = { ...file, hash: "", mtimeMs: 0, size: -1, writes: earlier }
    else delete ledger.files[key]
  }
  delete ledger.lastRun
  withWikiLock(deps.wikiDir, () => withFileLock(lfile, () => writeAtomic(lfile, `${JSON.stringify(ledger, null, 2)}\n`)))
  return { ok: true, message: say("importUndone", { removed, cleared, missing: missing > 0 ? say("importMissing", { n: missing }) : "" }) }
}

/** Text for the person. Never prints memory content, only file names, counts and reasons. */
export function formatImportReport(report: ClaudeImportReport): string {
  const c = report.counts
  const head = say("importHead", { dry: report.dryRun ? say("dryRun") : "", folders: report.projectsSeen, new: c.new, updated: c.updated, unchanged: c.unchanged, secret: c["skipped-secret"], flagged: c["skipped-flagged"], other: c["skipped-other"], deleted: c["source-deleted"] })
  const detail = report.results
    .filter((r) => r.action !== "unchanged")
    .slice(0, 40)
    .map((r) => `- ${say(`action.${r.action}`)}: ${r.key}${r.target ? ` → ${r.target}` : ""}${r.reason ? ` (${phrase(PHRASES_ES, r.reason)})` : ""}`)
  const more = report.results.filter((r) => r.action !== "unchanged").length - detail.length
  return [head, ...detail, ...(more > 0 ? [say("more", { n: more })] : []), ...report.notes.map((n) => say("noteLine", { text: phrase(PHRASES_ES, n) }))].join("\n")
}

export { entityPath }

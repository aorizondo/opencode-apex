/**
 * Memory sync cycle (docs/design/MEMORY-SYNC.md, «Cycle», «Incoming safety» and «Failures»).
 *
 * One call to `runCycle` is one sync: lease, fetch, snapshot, 3-way merge, guard, secret scan, commit, push,
 * apply under the wiki lock, state. No Effect and no plugin context: the module (memory-sync.ts) supplies the
 * timers and the command, the tests supply temp dirs and a `file://` remote.
 *
 * No network call ever runs inside a lock: git runs before the snapshot and after the apply, never within them.
 */

import { createHash, randomUUID } from "node:crypto"
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { REDACTION_MARKER } from "./learn-scan.js"
import { ordersFile } from "./memory-orders.js"
import {
  INCOMING_MAX_FILES,
  maxBytesFor,
  deletionGuard,
  itemKeys,
  isSyncedPath,
  mergeEntityPage,
  mergeLogFile,
  mergeOrders,
  mergeTree,
  ordersJson,
} from "./memory-sync.js"
import {
  GitError,
  buildCommit,
  fetchRemote,
  isAncestor,
  pushCommit,
  readTree,
  type GitFailKind,
  type GitRemote,
} from "./memory-sync-git.js"
import { withFileLock } from "./registry.js"
import { stateDirectory } from "./server-endpoint.js"
import { backupPage, mtimeMs, withWikiLock, writeAtomic } from "./wiki.js"
import { liveDir, liveStore, movingNow, type MemoryStoreName } from "./memory-home.js"
import { personSay, phrase, sayN } from "./speaking.js"
import { EN, ES, PHRASES_ES } from "./text/memory-text.js"

const say = personSay(EN, ES)
const told = (text: string): string => phrase(PHRASES_ES, text)

/** `<state>/apex/memory-sync`: lease, state.json and the bare clone live here. */
export function memorySyncDirectory(base: string = stateDirectory()): string {
  return join(base, "apex", "memory-sync")
}

export const LEASE_STALE_MS = 10 * 60_000
export const MAX_BACKOFF_MS = 4 * 3_600_000
const MAX_PUSH_ATTEMPTS = 3

export interface SyncConfig {
  readonly repo: string
  readonly branch: string
  /** Wiki dir inside the repo. */
  readonly dir: string
  readonly machine: string
  readonly intervalMinutes: number
}

export interface SyncPaths {
  /** The local wiki (`<state>/apex/wiki` by default). */
  readonly wikiDir: string
  /** `memorySyncDirectory()`. */
  readonly stateDir: string
  /**
   * The OpenCode workspace `docs/` folder (2.4.16, only with `memory.store: "opencode"`). Synced as `docs/<file>` (text and
   * Markdown). Absent: docs paths in the repo are ignored. `scripts/` is never synced.
   */
  readonly docsDir?: string
  /** The store this process started with, when there was no move: `docsDir` counts only while memory is in OpenCode's folder. Default `opencode`. */
  readonly store?: MemoryStoreName
}

export interface SyncState {
  lastSyncedCommit?: string
  lastOkAt?: number
  lastAttemptAt?: number
  failures: number
  authFailed: boolean
  backoffUntil?: number
  lastError?: string
  /** Set while the deletion guard refuses a push; cleared by a good cycle. */
  guard?: { reason: string; at: number }
  /** Set while this machine only pulls (no way to scan outgoing files for secrets). */
  pushDisabled?: string
  /** `lastSyncedCommit` was merged with a docs folder (2.4.16). Absent: that commit's `docs/` are not a base for this machine. */
  docs?: boolean
  /** Entries held back for a secret that the person was already told about (hashes, newest last): one notice each. */
  secretSeen?: string[]
  /** Last good cycle, for `/memory-sync status`. */
  last?: { pushed: boolean; added: number; removed: number; applied: number }
}

export type CycleTrigger = "startup" | "interval" | "write" | "command"

export interface CycleOptions {
  readonly trigger: CycleTrigger
  /** Bypass the deletion guard once (`/memory-sync force`). */
  readonly force?: boolean
}

export type CycleStatus = "ok" | "skipped" | "failed" | "guard" | "rejected"

export interface CycleResult {
  readonly status: CycleStatus
  readonly detail: string
  /** Commit the wiki is synced with after the cycle. */
  readonly commit?: string | null
  readonly pushed?: string
  readonly added: number
  readonly removed: number
  /** Newest mtime of the files this cycle wrote locally (so the write tick does not chase its own writes). */
  readonly appliedMtime?: number
}

export interface CycleDeps {
  readonly now?: () => number
  readonly log: (level: "info" | "warn" | "error", text: string) => void
  /** A consolidation pass is active in this process: the cycle is skipped. */
  readonly busy?: () => boolean
  /** Returns a reason when the text holds a secret (outgoing files and incoming orders). */
  readonly scan?: SecretScan
  /** Called once when the auth fails or the deletion guard first trips (the module turns it into a notice for the person). */
  readonly alert?: (text: string) => void
  /**
   * A reason when this machine must not push (pull-only): the outgoing secret scan cannot be trusted, e.g. the redact
   * module is off. Incoming changes are still applied.
   */
  readonly pushDisabled?: () => string | undefined
  readonly gitTimeoutMs?: number
  readonly pid?: number
  /** Test seam: called at named points of the cycle (a crash is a throw). */
  readonly hook?: (point: "after-fetch" | "after-push") => void | Promise<void>
}

// ---------------------------------------------------------------------------
// Lease and state
// ---------------------------------------------------------------------------

const leaseFile = (stateDir: string): string => join(stateDir, "sync.lease")
const stateFile = (stateDir: string): string => join(stateDir, "state.json")

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

interface Lease {
  readonly pid: number
  readonly ts: number
  /** Random per acquisition: only the holder refreshes or releases it. */
  readonly token?: string
}

function readLease(file: string): Lease | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; ts?: unknown; token?: unknown }
    if (typeof raw.pid !== "number" || typeof raw.ts !== "number") return undefined
    return { pid: raw.pid, ts: raw.ts, ...(typeof raw.token === "string" ? { token: raw.token } : {}) }
  } catch {
    return undefined
  }
}

const leaseAlive = (lease: Lease | undefined, now: number): boolean => lease !== undefined && now - lease.ts < LEASE_STALE_MS && pidAlive(lease.pid)

/**
 * Takes the lease and returns its token, or undefined when it is held (never waits). Stale after 10 min or when
 * its process is gone. The lease appears with one atomic step (a hard link of a private temp file, which fails if
 * the lease exists); a stale one is moved aside, not deleted, so a fresh lease taken in the same instant by
 * another process is put back instead of destroyed; and the winner re-reads the file and backs off if it is not ours.
 */
export function acquireLease(stateDir: string, now: number, pid: number = process.pid): string | undefined {
  mkdirSync(stateDir, { recursive: true })
  const file = leaseFile(stateDir)
  const token = randomUUID()
  const mine = join(stateDir, `sync.lease.${pid}.${token}.tmp`)
  writeFileSync(mine, JSON.stringify({ pid, ts: now, token }))
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(mine, file)
        // Another process may have replaced it in between: the lease is ours only if the file says so.
        return readLease(file)?.token === token ? token : undefined
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      }
      if (leaseAlive(readLease(file), now)) return undefined
      const grave = join(stateDir, `sync.lease.stale-${pid}-${randomUUID()}`)
      try {
        renameSync(file, grave)
      } catch {
        continue // somebody else removed it first: try to create again
      }
      if (leaseAlive(readLease(grave), now)) {
        // We moved a live lease (it was replaced after our check): give it back and back off.
        try {
          linkSync(grave, file)
        } catch {
          // the file exists again: that holder is the live one
        }
        rmSync(grave, { force: true })
        return undefined
      }
      rmSync(grave, { force: true })
    }
    return undefined
  } finally {
    rmSync(mine, { force: true })
  }
}

export function refreshLease(stateDir: string, now: number, pid: number, token: string): void {
  try {
    if (readLease(leaseFile(stateDir))?.token !== token) return
    writeAtomic(leaseFile(stateDir), JSON.stringify({ pid, ts: now, token }))
  } catch {
    // best effort: the lease only prevents overlapping cycles
  }
}

/** Is the lease still the one this process took? */
export const holdsLease = (stateDir: string, token: string): boolean => readLease(leaseFile(stateDir))?.token === token

export function releaseLease(stateDir: string, token: string): void {
  if (readLease(leaseFile(stateDir))?.token !== token) return
  rmSync(leaseFile(stateDir), { force: true })
}

export function readSyncState(stateDir: string): SyncState {
  try {
    const raw = JSON.parse(readFileSync(stateFile(stateDir), "utf8")) as Partial<SyncState>
    return {
      ...raw,
      failures: typeof raw.failures === "number" ? raw.failures : 0,
      authFailed: raw.authFailed === true,
    }
  } catch {
    return { failures: 0, authFailed: false }
  }
}

function writeSyncState(stateDir: string, state: SyncState): void {
  writeAtomic(stateFile(stateDir), `${JSON.stringify(state, null, 2)}\n`)
}

// ---------------------------------------------------------------------------
// Local snapshot, secret scan
// ---------------------------------------------------------------------------

export interface LocalSnapshot {
  readonly files: Map<string, string>
  /** Synced names that could not be read or are too big: never pushed, never overwritten. */
  readonly frozen: Map<string, string>
}

function listMarkdown(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".md")).sort()
  } catch {
    return []
  }
}

/** `docs/<rel>` of the text files under the workspace docs folder (depth 4, no hidden entries, symlinks skipped). */
function listDocs(docsDir: string, prefix = "", depth = 0): string[] {
  const out: string[] = []
  let names: string[]
  try {
    names = readdirSync(join(docsDir, prefix)).sort()
  } catch {
    return out
  }
  for (const name of names) {
    if (name.startsWith(".")) continue
    const rel = prefix ? `${prefix}/${name}` : name
    try {
      const info = lstatSync(join(docsDir, rel))
      if (info.isDirectory()) {
        if (depth < 3) out.push(...listDocs(docsDir, rel, depth + 1))
      } else out.push(`docs/${rel}`)
    } catch {
      // gone while listing
    }
  }
  return out
}

/** Synced files of the wiki, read under the wiki lock (milliseconds). */
export function snapshotLocal(wikiDir: string, docsDir?: string): LocalSnapshot {
  wikiDir = liveDir(wikiDir)
  return withWikiLock(wikiDir, () => {
    const files = new Map<string, string>()
    const frozen = new Map<string, string>()
    const candidates = [
      ...listMarkdown(join(wikiDir, "entities")).map((name) => `entities/${name}`),
      ...listMarkdown(join(wikiDir, "log")).map((name) => `log/${name}`),
      "orders.json",
      ...(docsDir ? listDocs(docsDir) : []),
    ].filter(isSyncedPath)
    for (const rel of candidates) {
      const file = rel.startsWith("docs/") && docsDir ? join(docsDir, rel.slice("docs/".length)) : join(wikiDir, rel)
      if (!existsSync(file)) continue
      try {
        const info = lstatSync(file) // a symlink is not a plain file: never followed
        if (!info.isFile()) {
          frozen.set(rel, "not a plain file")
        } else if (files.size >= INCOMING_MAX_FILES) {
          frozen.set(rel, `more than ${INCOMING_MAX_FILES} files`)
        } else if (info.size > maxBytesFor(rel)) {
          frozen.set(rel, `larger than ${maxBytesFor(rel)} bytes`)
        } else {
          files.set(rel, readFileSync(file, "utf8"))
        }
      } catch (error) {
        frozen.set(rel, `unreadable: ${String(error)}`)
      }
    }
    return { files, frozen }
  })
}

/** Newest mtime among the synced files (0 when there are none). */
export function newestSyncedMtime(wikiDir: string): number {
  wikiDir = liveDir(wikiDir)
  let newest = 0
  const visit = (rel: string) => {
    const mtime = mtimeMs(join(wikiDir, rel))
    if (mtime !== undefined && mtime > newest) newest = mtime
  }
  for (const name of listMarkdown(join(wikiDir, "entities"))) if (isSyncedPath(`entities/${name}`)) visit(`entities/${name}`)
  for (const name of listMarkdown(join(wikiDir, "log"))) if (isSyncedPath(`log/${name}`)) visit(`log/${name}`)
  visit("orders.json")
  return newest
}

/** The secret scanner of the sync: a reason when the text holds a secret. `mask`: the same text with the secrets masked. */
export type SecretScan = ((text: string) => string | undefined) & { readonly mask?: (text: string) => string }

/** A BEGIN or END line of a private key (PEM, OpenSSH, PGP, SSH2), whole or cut, and the marks of the formats without one (or of a bare body). */
const KEY_BEGIN = /-{4,5} ?BEGIN [A-Z0-9 ]*PRIVATE KEY/gi
const KEY_END = /-{4,5} ?END [A-Z0-9 ]*PRIVATE KEY/gi
const KEY_OTHER = /PuTTY-User-Key-File-\d|\bPrivate-Lines: *\d|\bAGE-SECRET-KEY-1[A-Z0-9]|b3BlbnNzaC1rZXktdjE|\bMC4CAQAwBQYDK2VwBCIEI|\bMII(?!BIjAN|CIjAN)[A-Za-z0-9+/]{200}/i
const PUBLIC_BLOCK = /-----BEGIN ((?:(?!PRIVATE)[A-Z0-9 ])+)-----[\s\S]*?-----END \1-----/g
/** One line of an encoded body: base64 of the widths the key tools write, with upper case, lower case and digits (not a hex sum). */
const BODY_LINE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z0-9+/]{60,80}={0,2}$/

const count = (text: string, re: RegExp): number => (text.match(re) ?? []).length

/**
 * Any part of a private key: a BEGIN or END mark (the redact patterns need both), or two lines in a row that look like the encoded
 * body of one outside a public block (a certificate, a public key). In doubt the answer is yes: the text then stays on this machine.
 */
export function holdsKeyMaterial(text: string): boolean {
  if (count(text, KEY_BEGIN) + count(text, KEY_END) > 0 || KEY_OTHER.test(text)) return true
  let run = 0
  for (const raw of text.replace(PUBLIC_BLOCK, "\n\n").split(/\r?\n|\\r?\\n|\\n/)) {
    const line = raw.replace(/^[\s\-*>|"'`]+/, "").replace(/(?: ⟨[^⟩]*⟩)+$/, "").replace(/[\s"'`\\|,;]+$/, "")
    run = BODY_LINE.test(line) ? run + 1 : 0
    if (run >= 2) return true
  }
  return false
}

/** Every key in the text starts and ends in it: nothing of it can be in the text around. */
const wholeKeys = (text: string): boolean => count(text, KEY_BEGIN) > 0 && count(text, KEY_BEGIN) === count(text, KEY_END)

export interface StrippedFile {
  readonly text: string
  /** Left out of what is pushed. */
  readonly dropped: { line: number; item: string }[]
  /** Flagged, but the repository has them already: they stay there (taking them out would delete them on the other machines). */
  readonly synced: { line: number; item: string }[]
}

const untagged = (line: string): string => line.trim().replace(/ ⟨src:[^⟩\n]*⟩$/, "")

/**
 * An outgoing file with a secret in it: the entry (log) or line (entity page) that holds it is left out of what is pushed, and the
 * rest of the file goes. Undefined when that is not safe, and the whole file is then held back: nothing found per item, the rest
 * still scans as a secret, a secret that covers more than its line (what is kept must be exactly what the scanner leaves alone in the
 * whole text), or a private key that is not whole inside one log entry. `remote`: the file as the repository has it.
 * The local file is never touched here.
 */
export function stripSecretItems(path: string, text: string, scan: SecretScan, remote: string | null = null): StrippedFile | undefined {
  const isLog = path.startsWith("log/")
  if (!isLog && !path.startsWith("entities/")) return undefined
  if (!isLog && holdsKeyMaterial(text)) return undefined
  const lines = text.split("\n")
  /** The items in order: a flagged one has `item`. */
  const parts: { line: number; lines: string[]; item?: string }[] = []
  if (isLog) {
    const starts = lines.flatMap((l, i) => (l.startsWith("## ") ? [i] : []))
    parts.push({ line: 1, lines: lines.slice(0, starts[0] ?? lines.length) })
    for (const [n, s] of starts.entries()) {
      const block = lines.slice(s, starts[n + 1] ?? lines.length)
      const body = block.join("\n")
      if (holdsKeyMaterial(body) && !wholeKeys(body)) return undefined
      parts.push({ line: s + 1, lines: block, ...(scan(body) ? { item: "entry" } : {}) })
    }
  } else {
    lines.forEach((l, i) => parts.push({ line: i + 1, lines: [l], ...(l.trim() !== "" && scan(l) ? { item: "line" } : {}) }))
  }
  if (!parts.some((p) => p.item)) return undefined
  const safe = parts.filter((p) => !p.item).flatMap((p) => p.lines)
  if (scan(safe.join("\n"))) return undefined
  if (scan.mask) {
    // In the whole text, every line that is kept must be free of the secret: one that is part of a longer match is not.
    const masked = scan.mask(text).split("\n")
    let at = 0
    for (const line of safe) {
      while (at < masked.length && masked[at] !== line) at++
      if (at++ >= masked.length) return undefined
    }
  }
  const known = new Set(isLog ? itemKeys(path, remote) : (remote ?? "").replace(/\r\n/g, "\n").split("\n").map(untagged))
  const isKnown = (p: { lines: string[] }): boolean => known.has(isLog ? (itemKeys(path, p.lines.join("\n"))[0] ?? "") : untagged(p.lines[0] ?? ""))
  const dropped: { line: number; item: string }[] = []
  const synced: { line: number; item: string }[] = []
  const out: string[] = []
  for (const p of parts) {
    if (p.item && !isKnown(p)) {
      dropped.push({ line: p.line, item: p.item })
      continue
    }
    if (p.item) synced.push({ line: p.line, item: p.item })
    out.push(...p.lines)
  }
  return { text: out.join("\n"), dropped, synced }
}

/**
 * Secret scanner for sync. It reads the whole text at once: a private key is longer than any overlap between pieces, so a text cut in
 * pieces lets one through. `redact` returns the text with secrets masked (the redact module); without it only `[SECRET:`
 * markers and private keys count. The reason names the line, never the text.
 */
export function makeSecretScanner(redact: (text: string) => string | undefined): SecretScan {
  const mask = (text: string): string => redact(text) ?? text
  const scan = (text: string): string | undefined => {
    const masked = mask(text)
    if (masked === text && !REDACTION_MARKER.test(text)) return holdsKeyMaterial(text) ? "secret found: private key" : undefined
    const after = masked.split("\n")
    const at = text.split("\n").findIndex((line, i) => line !== after[i] || REDACTION_MARKER.test(line))
    return `secret found: not saved${at < 0 ? "" : ` (line ${at + 1})`}`
  }
  return Object.assign(scan, { mask })
}

// ---------------------------------------------------------------------------
// Cycle
// ---------------------------------------------------------------------------

const lower = (path: string): string => path.toLowerCase()

/**
 * Case-only name clash: a remote (or base) file whose name differs from a local one only in case is merged into
 * the local name. The real remote name is kept for the commit, so two machines never rename each other's files.
 */
function foldRemoteCase(
  tree: Map<string, string>,
  local: ReadonlyMap<string, string>,
  warn: (text: string) => void,
): { tree: Map<string, string>; real: Map<string, string> } {
  const byLower = new Map<string, string>()
  for (const path of local.keys()) byLower.set(lower(path), path)
  const out = new Map<string, string>()
  const real = new Map<string, string>()
  for (const [path, text] of tree) {
    const mine = byLower.get(lower(path))
    if (mine !== undefined && mine !== path && !local.has(path) && !tree.has(mine)) {
      warn(`case-only name clash: remote "${path}" merged into local "${mine}"`)
      out.set(mine, text)
      real.set(mine, path)
    } else {
      out.set(path, text)
    }
  }
  return { tree: out, real }
}

const backoffMs = (config: SyncConfig, failures: number): number =>
  Math.min(MAX_BACKOFF_MS, config.intervalMinutes * 60_000 * 2 ** Math.max(1, failures))

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface Plan {
  /** Merged files: path → text (null = delete). Frozen paths are absent. */
  readonly merged: Map<string, string | null>
  /** Files pushed without the entries that hold a secret: what the wiki gets is the full merge, not the pushed text. */
  readonly full?: ReadonlyMap<string, string>
  /** Paths the apply step must not touch. */
  readonly noApply: Set<string>
  readonly local: Map<string, string>
  readonly commit: string | null
  readonly pushed: string | null
  readonly added: number
  readonly removed: number
  /** Why nothing was pushed although M differs from R: the guard tripped, or this machine is pull-only. */
  readonly blocked?: { readonly kind: "guard" | "disabled"; readonly reason: string }
}

/** Do the OpenCode `docs/` go along now? Only while the memory is in OpenCode's folder; a move can change it while the process runs. */
export const syncsDocs = (paths: SyncPaths): boolean => paths.docsDir !== undefined && liveStore(paths.store ?? "opencode") === "opencode"

/** One sync cycle. Never throws: every failure is a `failed` result and a state update. */
export async function runCycle(config: SyncConfig, givenPaths: SyncPaths, deps: CycleDeps, options: CycleOptions): Promise<CycleResult> {
  // A process that still holds the folder memory moved away from syncs the folder it is in now (core/memory-home.ts).
  // After a move back to apex's own store the OpenCode docs/ folder is no longer synced, even by a process that started before it.
  const { docsDir: _docs, ...rest } = givenPaths
  const keepDocs = syncsDocs(givenPaths)
  const paths: SyncPaths = { ...rest, wikiDir: liveDir(givenPaths.wikiDir), ...(keepDocs ? { docsDir: givenPaths.docsDir } : {}) }
  const now = deps.now ?? Date.now
  const pid = deps.pid ?? process.pid
  const log = deps.log
  const skipped = (detail: string): CycleResult => ({ status: "skipped", detail, added: 0, removed: 0 })
  // Unsafe to sync now, said clearly and without a backoff: a move is copying the memory (the sync lease is held too).
  const moving = movingNow()
  if (moving) return skipped(`a memory move is running (${moving}): sync resumes when it ends`)
  if (paths.wikiDir !== givenPaths.wikiDir) log("warn", `memory sync: the memory moved to ${paths.wikiDir}; syncing it there (reload OpenCode to stop seeing this)`)

  mkdirSync(paths.stateDir, { recursive: true })
  let state = readSyncState(paths.stateDir)

  // Step 0: consolidation pass, auth failure, backoff and the lease. Startup and the command are always tried.
  if (deps.busy?.()) return skipped("a consolidation pass is running")
  const eager = options.trigger === "startup" || options.trigger === "command"
  if (!eager) {
    if (state.authFailed) return skipped("auth failed: fix the git credentials, then run /memory-sync now")
    if (state.backoffUntil !== undefined && now() < state.backoffUntil) {
      return skipped(`backing off after ${state.failures} failure(s), next try ${new Date(state.backoffUntil).toISOString()}`)
    }
  }
  const lease = acquireLease(paths.stateDir, now(), pid)
  if (lease === undefined) return skipped("another sync is running")

  const remote: GitRemote = {
    gitDir: join(paths.stateDir, "repo.git"),
    url: config.repo,
    branch: config.branch,
    ...(deps.gitTimeoutMs !== undefined ? { timeoutMs: deps.gitTimeoutMs } : {}),
  }
  const dir = config.dir
  state = { ...state, lastAttemptAt: now() }

  try {
    let plan: Plan | undefined
    let rejectedPush = false
    const seen = new Set<string>(state.secretSeen ?? [])

    for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt++) {
      refreshLease(paths.stateDir, now(), pid, lease)
      // Step 1: fetch (clone on first run, reclone when broken).
      const { sha: origin, recloned } = await fetchRemote(remote)
      if (recloned) log("info", "memory sync: bare clone (re)created")
      await deps.hook?.("after-fetch")

      // Step 2: snapshot L under the wiki lock.
      const snapshot = snapshotLocal(paths.wikiDir, paths.docsDir)

      // Step 3: B and R.
      const incoming = await readTree(remote, origin, dir)
      let baseFiles = new Map<string, string>()
      if (state.lastSyncedCommit && origin && (await isAncestor(remote, state.lastSyncedCommit, origin))) {
        baseFiles = (await readTree(remote, state.lastSyncedCommit, dir)).files
      }

      // Paths that are neither pushed nor applied this cycle.
      const frozen = new Map<string, string>([...snapshot.frozen])
      for (const item of incoming.rejected) frozen.set(item.path, `incoming: ${item.reason}`)
      const incomingOrders = incoming.files.get("orders.json")
      if (incomingOrders !== undefined && deps.scan) {
        const hit = deps.scan(incomingOrders)
        if (hit) frozen.set("orders.json", `incoming orders: ${hit}`)
      }
      // Without a docs folder, `docs/` files of the repo (another machine's workspace) are not this machine's business.
      const strip = (files: ReadonlyMap<string, string>): Map<string, string> =>
        new Map([...files].filter(([path]) => !frozen.has(path) && (paths.docsDir !== undefined || !path.startsWith("docs/"))))
      const local = strip(snapshot.files)
      const folded = foldRemoteCase(strip(incoming.files), local, (text) => log("warn", `memory sync: ${text}`))
      const remoteFiles = folded.tree
      // A base this machine never had on disk would read "absent here" as "deleted here" and delete the others' documents.
      if (!state.docs) for (const path of [...baseFiles.keys()]) if (path.startsWith("docs/")) baseFiles.delete(path)
      const base = foldRemoteCase(strip(baseFiles), local, () => {}).tree

      // Step 4: M = merge(B, L, R), then the outgoing secret scan and the deletion guard.
      const result = mergeTree(base, local, remoteFiles)
      const merged = new Map(result.files)
      const noApply = new Set<string>(frozen.keys())
      const full = new Map<string, string>()
      const freeze = (path: string, reason: string) => {
        log("warn", `memory sync: ${path} skipped this cycle (${reason})`)
        noApply.add(path)
        // Unchanged remote: nothing to push for it, and the apply step leaves the local file alone.
        const theirs = remoteFiles.get(path)
        if (theirs === undefined) merged.delete(path)
        else merged.set(path, theirs)
      }
      for (const [path, reason] of frozen) log("warn", `memory sync: ${path} not synced (${reason})`)
      for (const item of result.skipped) freeze(item.path, item.reason)
      let held = false
      if (deps.scan) {
        const keyOf = (...parts: string[]): string => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16)
        const tellOnce = (key: string, text: string): void => {
          if (seen.has(key)) return
          seen.add(key)
          deps.alert?.(text)
        }
        for (const [path, text] of [...merged]) {
          if (text === null || noApply.has(path)) continue
          const holdKey = keyOf(path, "held")
          if (text === remoteFiles.get(path)) {
            seen.delete(holdKey)
            continue
          }
          // The local text is looked at too: the merge drops repeated lines, so a second key could reach it without its marks.
          const mine = local.get(path)
          const hit = deps.scan(text) ?? (mine !== undefined && holdsKeyMaterial(mine) ? "secret found: private key" : undefined)
          if (!hit) {
            seen.delete(holdKey)
            continue
          }
          held = true
          const theirs = remoteFiles.get(path) ?? null
          const cut = stripSecretItems(path, text, deps.scan, theirs)
          if (!cut) {
            freeze(path, `outgoing: ${hit}`)
            tellOnce(holdKey, `memory sync: ${path} holds something that looks like a secret (${holdsKeyMaterial(text) ? "a private key or a part of one" : "it cannot be told apart from the rest"}). The whole file stays on this machine and is not synced. Take it out of the file, then run /memory-sync now.`)
            continue
          }
          seen.delete(holdKey)
          merged.set(path, cut.text)
          full.set(path, text)
          for (const d of cut.dropped) {
            log("warn", `memory sync: ${path} line ${d.line}: ${d.item} not synced (looks like a secret); the rest of the file is`)
            tellOnce(keyOf(path, d.item, lines0(text, d.line)), `memory sync: ${path} line ${d.line} holds something that looks like a secret. That ${d.item} stays on this machine and is not synced; the rest of the file is. Edit or remove it, then run /memory-sync now.`)
          }
          for (const d of cut.synced) {
            log("warn", `memory sync: ${path} line ${d.line}: ${d.item} looks like a secret and is already in the repository; left there`)
            tellOnce(keyOf(path, "synced", d.item, lines0(text, d.line)), `memory sync: ${path} line ${d.line} holds something that looks like a secret and is already in the repository (it was synced before). Nothing was deleted on your other machines. If it is a secret, change it; removing the ${d.item} here removes it from all of them, but the git history keeps it.`)
          }
        }
      }
      for (const path of frozen.keys()) merged.delete(path)

      // What is really pushed: held files and entries do not count.
      let { added, removed } = result
      if (held) {
        added = 0
        removed = 0
        for (const [path, text] of merged) {
          const mine = new Set(itemKeys(path, text))
          const theirs = new Set(itemKeys(path, remoteFiles.get(path) ?? null))
          for (const key of mine) if (!theirs.has(key)) added++
          for (const key of theirs) if (!mine.has(key)) removed++
        }
      }

      // A blocked push (pull-only machine, deletion guard) still applies the incoming changes: M never deletes a
      // file the remote did not delete or the person did not already delete, and every overwrite keeps a .history copy.
      let blocked: Plan["blocked"]
      const disabled = deps.pushDisabled?.()
      if (disabled) {
        blocked = { kind: "disabled", reason: disabled }
      } else if (!options.force) {
        const guard = deletionGuard(remoteFiles, merged)
        if (!guard.ok) blocked = { kind: "guard", reason: `${guard.reason ?? "too many deletions"}; run /memory-sync force to push anyway` }
      }

      // Step 5: commit and push when M differs from R.
      const changes = new Map<string, string | null>()
      for (const [path, text] of merged) {
        const theirs = remoteFiles.get(path) ?? null
        if (text !== theirs) changes.set(folded.real.get(path) ?? path, text)
      }
      let pushed: string | null = null
      if (changes.size > 0 && !blocked) {
        const message = `sync: ${config.machine} +${added} -${removed}`
        const commit = await buildCommit(remote, { parent: origin, dir, changes, machine: config.machine, message })
        try {
          await pushCommit(remote, commit)
          pushed = commit
        } catch (error) {
          if (error instanceof GitError && error.kind === "rejected") {
            log("info", `memory sync: push rejected (attempt ${attempt} of ${MAX_PUSH_ATTEMPTS}), fetching again`)
            rejectedPush = true
            continue
          }
          throw error
        }
        await deps.hook?.("after-push")
      }
      rejectedPush = false
      plan = { merged, full, noApply, local, commit: pushed ?? origin, pushed, added, removed, ...(blocked ? { blocked } : {}) }
      break
    }

    if (!plan) {
      const detail = rejectedPush ? `push rejected ${MAX_PUSH_ATTEMPTS} times, trying again on the next tick` : "no plan"
      writeSyncState(paths.stateDir, { ...state, lastError: detail })
      return { status: "rejected", detail, added: 0, removed: 0 }
    }

    // Step 6: apply under the wiki lock, re-reading the current file (writes made during the network phase survive).
    const applied = applyMerged(paths.wikiDir, paths.docsDir, plan, (text) => log("warn", `memory sync: ${text}`))

    // Step 7: state. A crash between 5 and here is safe: the next cycle merges again against the old base.
    const guarded = plan.blocked?.kind === "guard" ? plan.blocked : undefined
    const disabledPush = plan.blocked?.kind === "disabled" ? plan.blocked : undefined
    const lastOkAt = guarded ? state.lastOkAt : now()
    const next: SyncState = {
      ...(plan.commit ? { lastSyncedCommit: plan.commit } : state.lastSyncedCommit ? { lastSyncedCommit: state.lastSyncedCommit } : {}),
      ...(lastOkAt !== undefined ? { lastOkAt } : {}),
      lastAttemptAt: state.lastAttemptAt,
      failures: 0,
      authFailed: false,
      ...(guarded ? { guard: { reason: guarded.reason, at: state.guard?.at ?? now() } } : {}),
      ...(disabledPush ? { pushDisabled: disabledPush.reason } : {}),
      ...(paths.docsDir !== undefined ? { docs: true } : {}),
      ...(seen.size > 0 ? { secretSeen: [...seen].slice(-100) } : {}),
      last: { pushed: plan.pushed !== null, added: plan.added, removed: plan.removed, applied: applied.count },
    }
    writeSyncState(paths.stateDir, next)
    const updated = `${applied.count} local file(s) updated`
    if (guarded) {
      // One notice per trip, like an auth failure: the guard keeps refusing quietly until the person decides.
      if (!state.guard) deps.alert?.(`memory sync: not pushed, ${guarded.reason}. Incoming changes were applied. Check the wiki, then run /memory-sync force if the deletions are intended.`)
      log("warn", `memory sync: not pushed, ${guarded.reason}; ${updated}`)
      return { status: "guard", detail: `${guarded.reason} (${updated} from the remote)`, commit: plan.commit, added: 0, removed: 0, ...(applied.newestMtime > 0 ? { appliedMtime: applied.newestMtime } : {}) }
    }
    const detail = disabledPush
      ? `pull only (push disabled: ${disabledPush.reason}), ${updated}`
      : `${plan.pushed ? `pushed +${plan.added} -${plan.removed}` : "nothing to push"}, ${updated}`
    log("info", `memory sync: ok, ${detail}`)
    return {
      status: "ok",
      detail,
      commit: plan.commit,
      ...(plan.pushed ? { pushed: plan.pushed } : {}),
      added: plan.added,
      removed: plan.removed,
      ...(applied.newestMtime > 0 ? { appliedMtime: applied.newestMtime } : {}),
    }
  } catch (error) {
    return failCycle(config, paths, deps, state, error)
  } finally {
    releaseLease(paths.stateDir, lease)
  }
}

function failCycle(config: SyncConfig, paths: SyncPaths, deps: CycleDeps, state: SyncState, error: unknown): CycleResult {
  const now = deps.now ?? Date.now
  const kind: GitFailKind = error instanceof GitError ? error.kind : "other"
  const message = describe(error).slice(0, 300)
  const next: SyncState = { ...state, lastError: message }
  if (kind === "auth") {
    // Retried only on startup, config change or /memory-sync now.
    if (!state.authFailed) deps.alert?.(`memory sync: git refused the credentials for ${config.machine} (${message}). Fix them and run /memory-sync now.`)
    next.authFailed = true
    deps.log("error", `memory sync: auth failed: ${message}`)
  } else if (kind === "rejected") {
    deps.log("warn", `memory sync: push rejected: ${message}`)
  } else {
    next.failures = state.failures + 1
    next.backoffUntil = now() + backoffMs(config, next.failures)
    deps.log("warn", `memory sync: failed (${kind}): ${message}; next try after ${new Date(next.backoffUntil).toISOString()}`)
  }
  try {
    writeSyncState(paths.stateDir, next)
  } catch (stateError) {
    deps.log("error", `memory sync: state not saved: ${describe(stateError)}`)
  }
  return { status: "failed", detail: `${kind}: ${message}`, added: 0, removed: 0 }
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

function readIfExists(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return null
  }
}

/**
 * Copy of a local file kept before the sync replaces or deletes it (`<wiki>/.history/<rel>.<stamp>`, the wiki
 * backup helper; orders.json, which that helper does not cover, gets the same name pattern). Best effort.
 */
function keepDocCopy(docsDir: string, rel: string, warn: (text: string) => void): void {
  try {
    const file = join(docsDir, rel.slice("docs/".length))
    if (!existsSync(file)) return
    mkdirSync(join(docsDir, ".history"), { recursive: true })
    copyFileSync(file, join(docsDir, ".history", `${rel.slice("docs/".length).replace(/\//g, "__")}.${Date.now()}`))
  } catch (error) {
    warn(`could not keep a copy of ${rel} before changing it: ${describe(error)}`)
  }
}

function keepCopy(wikiDir: string, rel: string, warn: (text: string) => void): void {
  try {
    if (rel === "orders.json") {
      const file = join(wikiDir, rel)
      if (!existsSync(file)) return
      mkdirSync(join(wikiDir, ".history"), { recursive: true })
      copyFileSync(file, join(wikiDir, ".history", `orders.json.${Date.now()}`))
    } else {
      backupPage(wikiDir, rel)
    }
  } catch (error) {
    warn(`could not keep a copy of ${rel} before changing it: ${describe(error)}`)
  }
}

/**
 * Writes the merged tree into the wiki. Under the wiki lock, for every file with M ≠ L: re-read Lnow and, when it
 * is not L, write merge(L, Lnow, M) instead; delete only when Lnow == L. Orders go through `withFileLock(ordersFile)`
 * and keep the local session and project orders (the merged orders.json is the global-only view).
 */
function applyMerged(wikiDir: string, docsDir: string | undefined, plan: Plan, warn: (text: string) => void): { count: number; newestMtime: number } {
  let count = 0
  let newestMtime = 0
  const wrote = (rel: string) => {
    count++
    newestMtime = Math.max(newestMtime, mtimeMs(join(wikiDir, rel)) ?? 0)
  }
  withWikiLock(wikiDir, () => {
    for (const [path, fullTarget] of plan.merged) {
      if (plan.noApply.has(path)) continue
      const target = plan.full?.get(path) ?? fullTarget
      const snap = plan.local.get(path) ?? null
      const isDoc = path.startsWith("docs/")
      if (isDoc && !docsDir) continue
      const file = isDoc ? join(docsDir!, path.slice("docs/".length)) : join(wikiDir, path)
      if (path === "orders.json") {
        if (target === null) continue
        withFileLock(ordersFile(wikiDir), () => {
          const current = readIfExists(file)
          const result = mergeOrders(snap, current, target)
          if (!result.ok) return warn(`orders not applied: ${result.reason}`)
          if (result.orders.length === 0 && current === null) return
          const json = ordersJson(result.orders)
          if (json === current) return
          if (current !== null) keepCopy(wikiDir, path, warn)
          writeAtomic(file, json)
          wrote(path)
        })
        continue
      }
      if (target === snap) continue
      const current = readIfExists(file)
      const merged =
        current === snap ? target : isDoc ? current : path.startsWith("entities/") ? mergeEntityPage(snap, current, target) : mergeLogFile(snap, current, target)
      if (merged === current) continue
      if (current !== null) {
        if (isDoc) keepDocCopy(docsDir!, path, warn)
        else keepCopy(wikiDir, path, warn)
      }
      if (merged === null) {
        try {
          unlinkSync(file)
          count++
        } catch {
          // already gone
        }
      } else {
        writeAtomic(file, merged)
        wrote(path)
      }
    }
  })
  return { count, newestMtime }
}

// ---------------------------------------------------------------------------
// Status text
// ---------------------------------------------------------------------------

const ago = (at: number | undefined, now: number): string => {
  if (at === undefined) return say("never")
  const minutes = Math.max(0, Math.round((now - at) / 60_000))
  return minutes < 1 ? say("justNow") : minutes < 90 ? say("minutesAgo", { n: minutes }) : say("hoursAgo", { n: Math.round(minutes / 60) })
}

/** Text of `/memory-sync status`. */
export function statusText(config: SyncConfig, state: SyncState, now: number, running: boolean, pushDisabled?: string): string {
  const lines = [
    say("syncHead", { state: say(running ? "running" : "idle"), machine: config.machine, repo: config.repo, branch: config.branch, dir: config.dir }),
    say("lastOk", { when: ago(state.lastOkAt, now), last: state.last ? (state.last.pushed ? say("lastPushed", { added: state.last.added, removed: state.last.removed, applied: state.last.applied }) : say("lastNothing", { applied: state.last.applied })) : "" }),
    say("every", { n: config.intervalMinutes }),
  ]
  // `pushDisabled` is the live answer when the caller knows it ("" = push is available); the saved flag may be old.
  const disabled = pushDisabled === undefined ? state.pushDisabled : pushDisabled
  if (disabled) lines.push(say("pushDisabled", { reason: told(disabled) }))
  if (state.authFailed) lines.push(say("authFailed"))
  if (state.guard) lines.push(say("notPushed", { when: ago(state.guard.at, now), reason: told(state.guard.reason) }))
  if (state.failures > 0) {
    lines.push(sayN(say, "failures", state.failures, { error: state.lastError ? `: ${told(state.lastError)}` : "", next: state.backoffUntil && state.backoffUntil > now ? say("nextTry", { when: new Date(state.backoffUntil).toISOString() }) : "" }))
  } else if (state.lastError && !state.authFailed) {
    lines.push(say("lastProblem", { error: told(state.lastError) }))
  }
  return lines.join("\n")
}

/** The text of one line, for the notice key (never logged). */
function lines0(text: string, line: number): string {
  return (text.split("\n")[line - 1] ?? "").slice(0, 200)
}

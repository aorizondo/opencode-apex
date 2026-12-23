/**
 * Mirror between .kdbx entries that name an environment variable (`apex:env`, core/env-secrets.ts) and OpenCode's own
 * `env_secret` table (2.4.14, `cred.env.mirror`, opt-in, off by default), so the person can switch between apex's
 * injection and OpenCode's `experimental.env_secrets`.
 *
 * ┌ THE TABLE IS PLAIN TEXT. OpenCode keeps `env_secret.value` as ordinary text in its SQLite database. Turning the mirror
 * │ on copies every value of those entries there, readable by anything that can read the file. Do not turn it on if you
 * │ would not keep these values in plain text next to your sessions.
 * └
 *
 * Format (packages/core/src/env-secret.ts and env-secret/sql.ts, OpenCode 2.6.x): table `env_secret(id, name, scope,
 * scope_key, project_id, value, time_created, time_updated)`, `id` = "sec_" + a 26-character ascending id (12 hex digits of
 * time and counter, then 14 base-62 characters), `value` stored as it is (no encoding, no encryption), unique on
 * `(scope_key, name)`. The API only answers while `experimental.env_secrets` is on, so apex writes the database directly.
 *
 * Scope: only GLOBAL rows (`scope = 'global'`, `scope_key = 'global'`, `project_id` null). A project row is never read,
 * written or deleted. Rows apex did not create are touched only to import them into the .kdbx (a new entry).
 * apex never creates or migrates the table: if the table or one of those columns is missing, nothing is done and one
 * line is logged. Writes are one short `BEGIN IMMEDIATE` transaction with `busy_timeout`.
 *
 * Rules (three-way, with the last agreed value of each name kept as a fingerprint in plugin storage, never the value):
 *  - same value on both sides: nothing.
 *  - one side changed since the last agreement: that side's value goes to the other.
 *  - both changed, or no agreement yet: the NEWEST wins (the entry's last modification against the row's `time_updated`;
 *    a tie goes to the .kdbx) and the other value is kept as a new .kdbx entry "<name> (OpenCode conflict <date>)", so
 *    no value is lost. A replaced .kdbx value also stays in the entry's own history, as in KeePass.
 *  - DELETIONS NEVER PROPAGATE. A row deleted in OpenCode leaves the .kdbx entry alone and apex stops re-creating it
 *    (a tombstone, until the entry's value changes); an entry (or its `apex:env` field) removed from the .kdbx leaves the
 *    row alone (a tombstone, until the row's value changes, which imports it again). The only deletion apex ever makes in
 *    the table is `removeMirrored`, below.
 *  - a row that only exists in OpenCode is imported as a new entry titled with its name, never over an existing entry.
 *
 * Turning the mirror off removes nothing by itself. `removeMirrored()` (RPC `apex/env.mirror.remove`) deletes the rows apex
 * mirrored, one by one, only when the row still holds the last agreed value AND the .kdbx entry holds it too; any other
 * row stays and is reported.
 */

import { createHmac, randomBytes } from "node:crypto"
import { ENV_FIELD, envNameProblem, envValueOf } from "./env-secrets.js"
import type { KdbxEntryRecord, KdbxStore } from "./kdbx.js"
import { secretFieldsOf, type CredEntry } from "./cred.js"
import { logOnce } from "./compat.js"
import { pluginLog } from "./plugin-log.js"

export const MIRROR_STORAGE_KEY = "apex:env-mirror:v1"
const MAX_VALUE = 65536
const REQUIRED_COLUMNS = ["id", "name", "scope", "scope_key", "project_id", "value", "time_created", "time_updated"] as const

// ---------------------------------------------------------------------------
// OpenCode ids
// ---------------------------------------------------------------------------

const ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
let lastTimestamp = 0
let counter = 0

/** `sec_` + packages/schema/src/identifier.ts `ascending()`: 6 bytes of time*4096+counter as hex, then 14 base-62 characters. */
export function newSecretID(timestamp = Date.now()): string {
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp
    counter = 0
  }
  counter++
  const current = BigInt(timestamp) * 0x1000n + BigInt(counter)
  const time = Array.from({ length: 6 }, (_, index) => Number((current >> BigInt(40 - 8 * index)) & 0xffn).toString(16).padStart(2, "0")).join("")
  const bytes = randomBytes(14)
  return "sec_" + time + Array.from(bytes, (byte) => ID_CHARS[byte % 62]).join("")
}

// ---------------------------------------------------------------------------
// State kept in plugin storage: fingerprints, never values
// ---------------------------------------------------------------------------

export interface MirrorBase {
  /** Fingerprint of the last agreed value. */
  fp: string
  rowId?: string
  uuid?: string
  /** `db`: the row was deleted in OpenCode; `kdbx`: the entry (or its apex:env field) left the .kdbx. */
  tomb?: "db" | "kdbx"
  /** Fingerprint of the value the tombstone was made for. */
  tombFp?: string
}

export interface MirrorState {
  readonly v: 1
  rows: Record<string, MirrorBase>
}

export const emptyState = (): MirrorState => ({ v: 1, rows: {} })

export function fingerprintOf(key: Buffer, value: string): string {
  return createHmac("sha256", key).update("env-mirror\0").update(value).digest("hex").slice(0, 24)
}

// ---------------------------------------------------------------------------
// The two sides
// ---------------------------------------------------------------------------

export interface KdbxSide {
  readonly name: string
  readonly title: string
  readonly uuid?: string
  readonly value: string
  readonly modified: number
}

export interface DbRow {
  readonly id: string
  readonly name: string
  readonly value: string
  readonly timeUpdated: number
}

export interface MirrorSkip {
  readonly name: string
  readonly reason: string
}

/** The entries that name a variable, as the mirror sees them (any value length; invalid names and values are skipped). */
export function kdbxSideOf(records: readonly KdbxEntryRecord[]): { side: Map<string, KdbxSide>; skipped: MirrorSkip[] } {
  const side = new Map<string, KdbxSide>()
  const skipped: MirrorSkip[] = []
  for (const record of [...records].sort((a, b) => a.name.localeCompare(b.name))) {
    const name = (record.fields?.[ENV_FIELD] ?? "").trim()
    if (name === "") continue
    const problem = envNameProblem(name)
    if (problem) {
      skipped.push({ name, reason: problem })
      continue
    }
    const entry = recordToEntry(record)
    const value = envValueOf(entry)
    if (value === undefined || value === "" || value.includes("\0") || value.length > MAX_VALUE) {
      skipped.push({ name, reason: "the entry has no usable value (empty, a NUL character, or over 65536 characters)" })
      continue
    }
    if (side.has(name)) {
      skipped.push({ name, reason: `the entry "${side.get(name)!.title}" already names this variable` })
      continue
    }
    side.set(name, { name, title: record.name, ...(record.uuid ? { uuid: record.uuid } : {}), value, modified: record.modified ?? 0 })
  }
  return { side, skipped }
}

function recordToEntry(record: KdbxEntryRecord): CredEntry {
  return { name: record.name, password: record.password || undefined, value: record.password || undefined, fields: record.fields, protectedFields: record.protectedFields }
}

// ---------------------------------------------------------------------------
// The plan: pure, no I/O
// ---------------------------------------------------------------------------

export type DbAction =
  | { readonly kind: "insert"; readonly name: string; readonly value: string }
  | { readonly kind: "update"; readonly id: string; readonly name: string; readonly value: string; /** The value the plan was made from. */ readonly from: string }

export type KdbxAction =
  | { readonly kind: "set-value"; readonly name: string; readonly title: string; readonly uuid?: string; readonly value: string }
  | { readonly kind: "create"; readonly name: string; readonly value: string }
  | { readonly kind: "conflict-copy"; readonly name: string; readonly title: string; readonly value: string; readonly from: "OpenCode" | "KeePass" }

export interface MirrorPlan {
  readonly db: DbAction[]
  readonly kdbx: KdbxAction[]
  readonly state: MirrorState
  /** One line per notable decision (names only, never values). */
  readonly notes: string[]
}

export interface PlanInput {
  readonly kdbx: ReadonlyMap<string, KdbxSide>
  readonly db: ReadonlyMap<string, DbRow>
  readonly base: MirrorState
  readonly fp: (value: string) => string
}

export function planMirror(input: PlanInput): MirrorPlan {
  const { kdbx, db, base, fp } = input
  const db_: DbAction[] = []
  const kd: KdbxAction[] = []
  const notes: string[] = []
  const next: MirrorState = emptyState()
  const names = new Set<string>([...kdbx.keys(), ...db.keys(), ...Object.keys(base.rows)])
  for (const name of [...names].sort()) {
    const k = kdbx.get(name)
    const d = db.get(name)
    const b = base.rows[name]
    const agreed = b?.tomb ? b.tombFp : b?.fp
    if (k && d) {
      if (k.value === d.value) {
        next.rows[name] = { fp: fp(k.value), rowId: d.id, ...(k.uuid ? { uuid: k.uuid } : {}) }
        continue
      }
      const kChanged = agreed === undefined || fp(k.value) !== agreed
      const dChanged = agreed === undefined || fp(d.value) !== agreed
      let kdbxWins: boolean
      if (kChanged && !dChanged) kdbxWins = true
      else if (dChanged && !kChanged) kdbxWins = false
      else {
        kdbxWins = k.modified >= d.timeUpdated
        const date = new Date(Math.min(Date.now(), Math.max(k.modified, d.timeUpdated)) || Date.now()).toISOString().slice(0, 10)
        kd.push({ kind: "conflict-copy", name, title: `${k.title} (${kdbxWins ? "OpenCode" : "KeePass"} conflict ${date})`, value: kdbxWins ? d.value : k.value, from: kdbxWins ? "OpenCode" : "KeePass" })
        notes.push(`${name}: changed on both sides, the newest (${kdbxWins ? "the .kdbx" : "OpenCode"}) wins; the other value was kept as a new .kdbx entry`)
      }
      if (kdbxWins) db_.push({ kind: "update", id: d.id, name, value: k.value, from: d.value })
      else kd.push({ kind: "set-value", name, title: k.title, ...(k.uuid ? { uuid: k.uuid } : {}), value: d.value })
      const winner = kdbxWins ? k.value : d.value
      next.rows[name] = { fp: fp(winner), rowId: d.id, ...(k.uuid ? { uuid: k.uuid } : {}) }
      continue
    }
    if (k && !d) {
      if (b?.tomb === "db" && fp(k.value) === b.tombFp) {
        next.rows[name] = { ...b, ...(k.uuid ? { uuid: k.uuid } : {}) }
        continue
      }
      if (b?.rowId && !b.tomb) {
        // It was mirrored and the row is gone: the person deleted it in OpenCode. The entry stays; no row is re-created.
        next.rows[name] = { fp: b.fp, ...(k.uuid ? { uuid: k.uuid } : {}), tomb: "db", tombFp: fp(k.value) }
        notes.push(`${name}: the row was deleted in OpenCode; the .kdbx entry was kept and the row will not be re-created until the entry's value changes`)
        continue
      }
      db_.push({ kind: "insert", name, value: k.value })
      next.rows[name] = { fp: fp(k.value), ...(k.uuid ? { uuid: k.uuid } : {}) }
      continue
    }
    if (!k && d) {
      if (b?.tomb === "kdbx" && fp(d.value) === b.tombFp) {
        next.rows[name] = { ...b, rowId: d.id }
        continue
      }
      if (b?.uuid && !b.tomb) {
        // It was mirrored and the entry (or its apex:env field) is gone from the .kdbx: the row is kept, never deleted.
        next.rows[name] = { fp: b.fp, rowId: d.id, uuid: b.uuid, tomb: "kdbx", tombFp: fp(d.value) }
        notes.push(`${name}: the entry left the .kdbx; the OpenCode row was kept and will not be imported again until its value changes`)
        continue
      }
      kd.push({ kind: "create", name, value: d.value })
      next.rows[name] = { fp: fp(d.value), rowId: d.id }
      continue
    }
    // neither side has it: forget it
  }
  return { db: db_, kdbx: kd, state: next, notes }
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

/** What the mirror needs from SQLite (bun:sqlite in OpenCode; a fake in tests). */
export interface MirrorDb {
  /** Null when the database, the table or a column is missing; else the global rows. */
  readonly read: () => { rows: DbRow[] } | { missing: string }
  /** One short transaction (BEGIN IMMEDIATE ... COMMIT). */
  readonly write: (actions: readonly DbAction[], now: number) => Map<string, string>
  readonly deleteRows: (ids: readonly string[]) => void
  readonly close: () => void
}

/** Opens OpenCode's database with bun:sqlite. Null when the file or the module is not there. */
export async function openMirrorDb(path: string): Promise<MirrorDb | null> {
  let Database: typeof import("bun:sqlite").Database
  try {
    Database = (await import("bun:sqlite")).Database
  } catch {
    return null
  }
  const { existsSync } = await import("node:fs")
  if (!existsSync(path)) return null
  const db = new Database(path)
  db.run("PRAGMA busy_timeout = 5000")
  const missing = (): string | undefined => {
    const table = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'env_secret'").get()
    if (!table) return "the env_secret table does not exist (apex never creates or migrates it)"
    const columns = new Set((db.query("PRAGMA table_info(env_secret)").all() as Array<{ name: string }>).map((c) => c.name))
    const lacking = REQUIRED_COLUMNS.filter((c) => !columns.has(c))
    return lacking.length > 0 ? `env_secret has no column ${lacking.join(", ")}: the table changed` : undefined
  }
  return {
    read: () => {
      const problem = missing()
      if (problem) return { missing: problem }
      const rows = db
        .query("SELECT id, name, value, time_updated FROM env_secret WHERE scope = 'global' AND scope_key = 'global' AND project_id IS NULL")
        .all() as Array<{ id: string; name: string; value: string; time_updated: number }>
      return { rows: rows.map((row) => ({ id: row.id, name: row.name, value: row.value, timeUpdated: row.time_updated })) }
    },
    write: (actions, now) => {
      const ids = new Map<string, string>()
      db.run("BEGIN IMMEDIATE")
      try {
        for (const action of actions) {
          if (action.kind === "insert") {
            const id = newSecretID(now)
            db.query(
              "INSERT INTO env_secret (id, name, scope, scope_key, project_id, value, time_created, time_updated) VALUES (?, ?, 'global', 'global', NULL, ?, ?, ?)",
            ).run(id, action.name, action.value, now, now)
            ids.set(action.name, id)
          } else {
            // Saving the .kdbx takes a moment: a row OpenCode changed meanwhile is not overwritten, the next sync looks at it again.
            const done = db.query("UPDATE env_secret SET value = ?, time_updated = ? WHERE id = ? AND scope = 'global' AND scope_key = 'global' AND value = ?").run(action.value, now, action.id, action.from)
            if (done.changes === 0) throw new Error(`the row ${action.name} changed in OpenCode during the sync`)
            ids.set(action.name, action.id)
          }
        }
        db.run("COMMIT")
      } catch (error) {
        try {
          db.run("ROLLBACK")
        } catch {
          // already closed by the failure
        }
        throw error
      }
      return ids
    },
    deleteRows: (ids) => {
      db.run("BEGIN IMMEDIATE")
      try {
        for (const id of ids) db.query("DELETE FROM env_secret WHERE id = ? AND scope = 'global' AND scope_key = 'global'").run(id)
        db.run("COMMIT")
      } catch (error) {
        try {
          db.run("ROLLBACK")
        } catch {
          // idem
        }
        throw error
      }
    },
    close: () => db.close(),
  }
}

// ---------------------------------------------------------------------------
// The .kdbx side of an action
// ---------------------------------------------------------------------------

/** Applies the .kdbx actions of a plan to an open store. Titles of new entries never collide with an existing one. */
export function applyKdbxActions(kdbx: KdbxStore, actions: readonly KdbxAction[], group?: string): void {
  const titles = () => new Set(kdbx.entries().map((entry) => entry.name))
  const freeTitle = (wanted: string): string => {
    const used = titles()
    if (!used.has(wanted)) return wanted
    for (let n = 2; ; n++) if (!used.has(`${wanted} (${n})`)) return `${wanted} (${n})`
  }
  for (const action of actions) {
    if (action.kind === "set-value") {
      const record = (action.uuid ? kdbx.find(action.uuid) : undefined) ?? kdbx.get(action.title)
      if (!record) continue
      kdbx.set(withValue(record, action.value))
    } else if (action.kind === "create") {
      kdbx.set({
        name: freeTitle(action.name),
        username: "",
        password: action.value,
        url: "",
        notes: "Imported from OpenCode's env_secret table by apex (cred.env.mirror).",
        fields: { [ENV_FIELD]: action.name },
        protectedFields: [],
        kind: "generic",
        ...(group ? { group } : {}),
      })
    } else {
      // A sync that failed after saving the .kdbx is made again: the copy is already there.
      if (kdbx.entries().some((entry) => entry.name.startsWith(action.title) && entry.password === action.value)) continue
      kdbx.set({
        name: freeTitle(action.title),
        username: "",
        password: action.value,
        url: "",
        notes: `The ${action.from} value of ${action.name} that lost a conflict (cred.env.mirror). It has no apex:env field, so nothing syncs it.`,
        fields: {},
        protectedFields: [],
        kind: "generic",
        ...(group ? { group } : {}),
      })
    }
  }
}

/** The record with its env value replaced: the field the value was read from (password, else the first protected field). */
function withValue(record: KdbxEntryRecord, value: string): KdbxEntryRecord {
  if (record.password) return { ...record, password: value }
  const first = secretFieldsOf(recordToEntry(record))[0]
  if (first && first.field !== "password" && first.field !== "value") return { ...record, fields: { ...record.fields, [first.field]: value } }
  return { ...record, password: value }
}

// ---------------------------------------------------------------------------
// The controller
// ---------------------------------------------------------------------------

export interface MirrorFile {
  readonly read: <T>(run: (kdbx: KdbxStore) => T | Promise<T>) => Promise<T>
  readonly write: <T>(run: (kdbx: KdbxStore) => T | Promise<T>) => Promise<T>
}

export interface MirrorOptions {
  readonly file: MirrorFile
  readonly group?: string
  readonly key: Buffer
  readonly openDb: () => Promise<MirrorDb | null>
  readonly loadState: () => Promise<MirrorState | undefined>
  readonly saveState: (state: MirrorState) => Promise<void>
  readonly unlocked: () => boolean
  readonly now?: () => number
  readonly log?: (text: string) => void
}

export interface RemoveReport {
  readonly removed: string[]
  readonly kept: Array<{ name: string; reason: string }>
}

export interface Mirror {
  /** Cheap check (reads only OpenCode's table): runs a sync only when the rows changed since the last look. */
  readonly poll: () => Promise<void>
  /** One sync; calls made while one runs are folded into a single re-run. */
  readonly sync: () => Promise<{ changed: boolean; notes: string[] } | undefined>
  readonly removeMirrored: () => Promise<RemoveReport>
  /** How many rows apex mirrored (names with a row id in its state). */
  readonly mirroredCount: () => Promise<number>
}

export function createMirror(options: MirrorOptions): Mirror {
  const now = options.now ?? Date.now
  const log = options.log ?? ((text: string) => pluginLog("info", text))
  const fp = (value: string) => fingerprintOf(options.key, value)
  let running: Promise<{ changed: boolean; notes: string[] } | undefined> | null = null
  let again = false

  const once = async (): Promise<{ changed: boolean; notes: string[] } | undefined> => {
    if (!options.unlocked()) return undefined
    const db = await options.openDb()
    if (!db) {
      logOnce("cred.env.mirror:nodb", "info", "[apex.cred.env] mirror: OpenCode's database was not found (or bun:sqlite is missing); nothing was done")
      return undefined
    }
    try {
      const read = db.read()
      if ("missing" in read) {
        logOnce(`cred.env.mirror:${read.missing}`, "info", `[apex.cred.env] mirror: ${read.missing}; nothing was done`)
        return undefined
      }
      const base = (await options.loadState()) ?? emptyState()
      const dbSide = new Map(read.rows.map((row) => [row.name, row] as const))
      const { side, skipped } = await options.file.read((kdbx) => kdbxSideOf(kdbx.entries()))
      for (const item of skipped) logOnce(`cred.env.mirror:skip:${item.name}:${item.reason}`, "info", `[apex.cred.env] mirror: ${item.name}: ${item.reason}; skipped`)
      // Rows of OpenCode that the mirror may not carry (a dangerous or invalid name) are never imported.
      for (const name of [...dbSide.keys()]) {
        const problem = envNameProblem(name)
        if (problem) {
          dbSide.delete(name)
          logOnce(`cred.env.mirror:dbskip:${name}`, "info", `[apex.cred.env] mirror: the OpenCode row ${name} is left alone (${problem})`)
        }
      }
      let plan = planMirror({ kdbx: side, db: dbSide, base, fp })
      if (plan.kdbx.length > 0) {
        // The .kdbx is written once; the plan is made again from the fresh file inside the write (another app may have saved).
        plan = await options.file.write((kdbx) => {
          const fresh = planMirror({ kdbx: kdbxSideOf(kdbx.entries()).side, db: dbSide, base, fp })
          applyKdbxActions(kdbx, fresh.kdbx, options.group)
          return fresh
        })
      }
      if (plan.db.length > 0) {
        const ids = db.write(plan.db, now())
        for (const [name, id] of ids) if (plan.state.rows[name]) plan.state.rows[name]!.rowId = id
      }
      for (const note of plan.notes) log(`[apex.cred.env] mirror: ${note}`)
      await options.saveState(plan.state)
      return { changed: plan.db.length + plan.kdbx.length > 0, notes: plan.notes }
    } finally {
      db.close()
    }
  }

  const sync = (): Promise<{ changed: boolean; notes: string[] } | undefined> => {
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      try {
        let result = await once()
        while (again) {
          again = false
          result = await once()
        }
        return result
      } catch (error) {
        log(`[apex.cred.env] mirror: a sync failed (${String((error as Error)?.message ?? error)}); it will be tried again`)
        return undefined
      } finally {
        running = null
      }
    })()
    return running
  }

  let lastRows = ""
  const poll = async (): Promise<void> => {
    if (running || !options.unlocked()) return
    let signature: string
    try {
      const db = await options.openDb()
      if (!db) return
      try {
        const read = db.read()
        if ("missing" in read) return
        signature = read.rows.map((row) => `${row.id}:${row.timeUpdated}:${fp(row.value)}`).sort().join(",")
      } finally {
        db.close()
      }
    } catch {
      return
    }
    if (signature === lastRows) return
    if ((await sync()) === undefined) return // it failed: the next look tries again
    // After the sync the table may differ (our own writes): the next look compares with what is there now.
    try {
      const db = await options.openDb()
      if (db) {
        try {
          const read = db.read()
          if (!("missing" in read)) lastRows = read.rows.map((row) => `${row.id}:${row.timeUpdated}:${fp(row.value)}`).sort().join(",")
        } finally {
          db.close()
        }
      }
    } catch {
      lastRows = ""
    }
  }

  const removeMirrored = async (): Promise<RemoveReport> => {
    const report: { removed: string[]; kept: Array<{ name: string; reason: string }> } = { removed: [], kept: [] }
    const base = (await options.loadState()) ?? emptyState()
    const mirrored = Object.entries(base.rows).filter(([, row]) => row.rowId)
    if (mirrored.length === 0) return report
    const db = await options.openDb()
    if (!db) throw new Error("OpenCode's database was not found: nothing was removed")
    try {
      const read = db.read()
      if ("missing" in read) throw new Error(`${read.missing}: nothing was removed`)
      const rows = new Map(read.rows.map((row) => [row.id, row] as const))
      const { side } = await options.file.read((kdbx) => kdbxSideOf(kdbx.entries()))
      const ids: string[] = []
      const next = emptyState()
      for (const [name, row] of Object.entries(base.rows)) {
        const live = row.rowId ? rows.get(row.rowId) : undefined
        if (!row.rowId) {
          next.rows[name] = row
          continue
        }
        if (!live) continue // already gone
        const entry = side.get(name)
        if (live.name !== name) report.kept.push({ name, reason: "the row no longer has this name" })
        else if (fp(live.value) !== (row.tomb ? row.tombFp : row.fp)) report.kept.push({ name, reason: "the row was changed in OpenCode after the last sync" })
        else if (!entry || entry.value !== live.value) report.kept.push({ name, reason: "the .kdbx does not hold this value (deleting the row could lose it)" })
        else {
          ids.push(live.id)
          report.removed.push(name)
          continue
        }
        next.rows[name] = row
      }
      if (ids.length > 0) db.deleteRows(ids)
      await options.saveState(next)
    } finally {
      db.close()
    }
    return report
  }

  return {
    sync,
    poll,
    removeMirrored,
    mirroredCount: async () => Object.values(((await options.loadState()) ?? emptyState()).rows).filter((row) => row.rowId).length,
  }
}

// ---------------------------------------------------------------------------
// RPC `apex-env` (registered only with the mirror on, or while rows apex mirrored remain)
// ---------------------------------------------------------------------------

/** Contract of the `apex-env` namespace: what the person uses to see and to remove the mirrored rows. */
export const ENV_RPC_DEFINITION = {
  id: "apex-env",
  methods: {
    /** `{}` → `{ mirrored }`: how many OpenCode rows apex mirrored (names only elsewhere, never values). */
    "mirror.status": { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    /** `{}` → `{ removed: string[], kept: [{ name, reason }] }`: deletes the rows apex mirrored that are safe to delete. */
    "mirror.remove": { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
  },
} as const

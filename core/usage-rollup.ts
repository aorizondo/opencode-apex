/**
 * Usage rollup (docs/design/WORKBENCH.md D1, D2, W1). Reads the OpenCode session DB read-only and keeps an
 * incremental SQLite rollup of hourly buckets. It runs in the apex daemon (Bun), never in the OpenCode
 * server: paths are arguments and nothing here imports plugin context.
 *
 * Watermarks. Steps: (time_created, id) of `session_message` rows of type assistant. Tools: (time_created,
 * message_id, ordinal) of `session_part` rows of type tool. The stream is read in order. A row is counted
 * once its state is final: an assistant message with `time.completed`, a tool part `completed` or `error`,
 * or any row older than SETTLE_MS (then it is counted as it stands and marked `unsettled`). A row that is
 * still in flight goes to `pending` and the stream moves on; every run re-reads the pending rows and counts
 * the ones that have finished. A row is counted exactly once: either it was counted, or it is pending.
 *
 * Attempts (swarm ledger) are not bucketed. They are re-read on every rollup into `attempt` and joined to
 * the steps by child session ID at query time (D2). A second run over an unchanged DB adds nothing.
 *
 * Durations are kept as a histogram with HIST_PER_OCTAVE buckets per doubling (about 9 % error on p50/p95).
 */

import { Database } from "bun:sqlite"
import { existsSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { doneList, historyOf } from "./metrics-stats.js"
import { mergeAttempts, readLedger, type BaselineLine } from "./metrics-ledger.js"
import { classifyStepError, classifyToolState } from "./usage-errors.js"

/** 3 (2.5.2): `attempt.judged`; an unjudged attempt is no longer stored as a failed first try. */
export const ROLLUP_VERSION = 3
export const HOUR_MS = 3_600_000
/** A row not final after this long is counted as it stands. */
export const SETTLE_MS = 30 * 60_000
export const HIST_PER_OCTAVE = 8
const BATCH = 2000
const SEP = "\u0001"

type Json = Record<string, any>

/** UTC hour start of an instant. */
export const hourOf = (t: number): number => Math.floor(t / HOUR_MS) * HOUR_MS

/** Histogram bucket of a duration in ms (log scale, HIST_PER_OCTAVE per doubling). */
export function histBucket(ms: number): number {
  return Math.floor(HIST_PER_OCTAVE * Math.log2(Math.max(0, ms) + 1))
}

/** Representative duration (ms) of a histogram bucket: its geometric middle. */
export function bucketMs(bucket: number): number {
  return Math.round(2 ** ((bucket + 0.5) / HIST_PER_OCTAVE) - 1)
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)
const text = (value: unknown, fallback: string): string => (typeof value === "string" && value.length > 0 ? value : fallback)

function parse(raw: unknown): Json | null {
  if (typeof raw !== "string") return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === "object" ? (value as Json) : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Databases
// ---------------------------------------------------------------------------

/** Throws unless the connection refuses a write. A write that succeeds is dropped and reported. */
export function assertReadOnly(db: Database): void {
  let wrote = false
  try {
    db.run("CREATE TABLE wb_write_probe (x INTEGER)")
    wrote = true
  } catch {
    // refused, as required
  }
  if (!wrote) return
  try {
    db.run("DROP TABLE wb_write_probe")
  } catch {
    // nothing else to do
  }
  throw new Error("usage: the source database accepted a write; refusing to read it")
}

/** The OpenCode DB, read-only (`readonly` plus `query_only`), asserted. Live WAL DBs open fine. */
export function openSource(path: string): Database {
  const db = new Database(path, { readonly: true })
  // OpenCode writes this file while we read it: without a timeout a read that meets its lock fails at once with
  // SQLITE_BUSY (a rollup or a failures query dies for a moment's contention). The write side already waits (below).
  db.run("PRAGMA busy_timeout = 5000")
  db.run("PRAGMA query_only = 1")
  assertReadOnly(db)
  return db
}

const TABLES = ["meta", "session_dim", "step_bucket", "step_hist", "step_error", "tool_bucket", "tool_hist", "attempt", "pending"]

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS session_dim (
  session_id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT NOT NULL, model_id TEXT, provider_id TEXT,
  variant TEXT, project TEXT NOT NULL, directory TEXT
);
CREATE TABLE IF NOT EXISTS step_bucket (
  hour INTEGER NOT NULL, session_id TEXT NOT NULL, model TEXT NOT NULL, variant TEXT NOT NULL,
  agent TEXT NOT NULL, project TEXT NOT NULL,
  steps INTEGER NOT NULL, timed INTEGER NOT NULL, dur_ms INTEGER NOT NULL,
  token_n INTEGER NOT NULL, tokens INTEGER NOT NULL, cost REAL NOT NULL, cost_n INTEGER NOT NULL,
  unsettled INTEGER NOT NULL,
  PRIMARY KEY (hour, session_id, model, variant, agent, project)
);
CREATE TABLE IF NOT EXISTS step_hist (
  hour INTEGER NOT NULL, session_id TEXT NOT NULL, model TEXT NOT NULL, variant TEXT NOT NULL,
  agent TEXT NOT NULL, project TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY (hour, session_id, model, variant, agent, project, bucket)
);
CREATE TABLE IF NOT EXISTS step_error (
  hour INTEGER NOT NULL, model TEXT NOT NULL, variant TEXT NOT NULL, agent TEXT NOT NULL, project TEXT NOT NULL,
  cls TEXT NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY (hour, model, variant, agent, project, cls)
);
CREATE TABLE IF NOT EXISTS tool_bucket (
  hour INTEGER NOT NULL, tool TEXT NOT NULL, agent TEXT NOT NULL, project TEXT NOT NULL, cls TEXT NOT NULL,
  n INTEGER NOT NULL, timed INTEGER NOT NULL, ms_total INTEGER NOT NULL,
  PRIMARY KEY (hour, tool, agent, project, cls)
);
CREATE TABLE IF NOT EXISTS tool_hist (
  hour INTEGER NOT NULL, tool TEXT NOT NULL, agent TEXT NOT NULL, project TEXT NOT NULL, cls TEXT NOT NULL,
  bucket INTEGER NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY (hour, tool, agent, project, cls, bucket)
);
CREATE TABLE IF NOT EXISTS attempt (
  attempt_id TEXT PRIMARY KEY, child_session_id TEXT, at INTEGER NOT NULL, role TEXT, model TEXT, variant TEXT,
  task_class TEXT, outcome TEXT, counted INTEGER NOT NULL, judged INTEGER NOT NULL, first_try INTEGER NOT NULL, minutes REAL
);
CREATE INDEX IF NOT EXISTS attempt_child ON attempt (child_session_id);
CREATE TABLE IF NOT EXISTS pending (
  kind TEXT NOT NULL, id TEXT NOT NULL, time_created INTEGER NOT NULL, PRIMARY KEY (kind, id)
);
`

function ensureSchema(db: Database): void {
  db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  const row = db.query("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | null
  if (row && row.value !== String(ROLLUP_VERSION)) {
    // Derived data: a different layout is rebuilt from the source, not migrated.
    for (const table of TABLES) db.run(`DROP TABLE IF EXISTS ${table}`)
  }
  db.exec(SCHEMA)
  db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema', ?)", [String(ROLLUP_VERSION)])
}

/** The rollup DB (writable, WAL). Creates the folder and the schema if missing. */
export function openRollup(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  db.run("PRAGMA journal_mode = WAL")
  db.run("PRAGMA busy_timeout = 5000")
  ensureSchema(db)
  return db
}

interface Mark {
  t: number
  id: string
  ord: number
}

const START_MARK: Mark = { t: 0, id: "", ord: -1 }

function readMark(db: Database, key: string): Mark {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(`wm.${key}`) as { value: string } | null
  if (!row) return { ...START_MARK }
  return { ...START_MARK, ...(JSON.parse(row.value) as Partial<Mark>) }
}

function writeMark(db: Database, key: string, mark: Mark): void {
  db.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [`wm.${key}`, JSON.stringify(mark)])
}

function setMeta(db: Database, key: string, value: string): void {
  db.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [key, value])
}

// ---------------------------------------------------------------------------
// Rollup
// ---------------------------------------------------------------------------

export interface RollupOptions {
  sourceDb: string
  rollupDb: string
  ledgerDir: string
  now?: number
  /** Rows per read (tests use small pages). */
  batch?: number
}

export interface RollupReport {
  /** Assistant messages counted by this run. */
  steps: number
  /** Completed or errored tool calls counted by this run. */
  tools: number
  stepErrors: number
  /** Steps counted before they completed (older than SETTLE_MS, never finished). */
  unsettledSteps: number
  /** Tool calls counted while still running (older than SETTLE_MS). */
  unsettledTools: number
  /** Rows still in flight after this run (re-read next run). */
  pendingSteps: number
  pendingTools: number
  sessions: number
  attempts: number
  /** Closed delegations with class and member, after baselines: the ones the figures count. */
  counted: number
  /** Oldest watermark across steps and tools (epoch ms). */
  watermark: number
  ms: number
}

interface Dim {
  agent: string
  project: string
  provider: string | null
}

/** Copies every session's dimensions (small: one row per session). Returns them by session ID. */
function refreshSessions(src: Database, db: Database): Map<string, Dim> {
  const rows = src.query("SELECT id, parent_id, agent, model, project_id, directory FROM session_v2").all() as Json[]
  const dims = new Map<string, Dim>()
  db.transaction(() => {
    db.run("DELETE FROM session_dim")
    const insert = db.prepare("INSERT INTO session_dim (session_id, parent_id, agent, model_id, provider_id, variant, project, directory) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    for (const r of rows) {
      const model = parse(r.model)
      const agent = text(r.agent, "(none)")
      const project = text(r.project_id, text(r.directory, "(none)"))
      const provider = typeof model?.providerID === "string" ? model.providerID : null
      insert.run(r.id, r.parent_id ?? null, agent, typeof model?.id === "string" ? model.id : null, provider, typeof model?.variant === "string" ? model.variant : null, project, r.directory ?? null)
      dims.set(String(r.id), { agent, project, provider })
    }
  })()
  return dims
}

/** In-memory aggregates of one batch, written in one transaction with the marks. */
interface Batch {
  steps: Map<string, { row: [number, string, string, string, string, string]; steps: number; timed: number; durMs: number; tokenN: number; tokens: number; cost: number; costN: number; unsettled: number }>
  stepHist: Map<string, { row: [number, string, string, string, string, string, number]; n: number }>
  stepErrors: Map<string, { row: [number, string, string, string, string, string]; n: number }>
  tools: Map<string, { row: [number, string, string, string, string]; n: number; timed: number; ms: number }>
  toolHist: Map<string, { row: [number, string, string, string, string, number]; n: number }>
}

const newBatch = (): Batch => ({ steps: new Map(), stepHist: new Map(), stepErrors: new Map(), tools: new Map(), toolHist: new Map() })

const isStepFinal = (d: Json | null, created: number, now: number): boolean => !d || typeof d.time?.completed === "number" || now - created >= SETTLE_MS
const isToolFinal = (d: Json | null, created: number, now: number): boolean => !d || d.state?.status === "completed" || d.state?.status === "error" || now - created >= SETTLE_MS

/** Counts one assistant message into the batch. `completed` false means it was counted before finishing. */
function addStep(batch: Batch, row: Json, d: Json, dims: Map<string, Dim>, report: RollupReport): void {
  const info = dims.get(String(row.session_id))
  const created = num(d.time?.created) || num(row.time_created)
  const hour = hourOf(num(row.time_created))
  const model = text(d.model?.id, "(none)")
  const variant = text(d.model?.variant, "(none)")
  const agent = text(d.agent, info?.agent ?? "(none)")
  const project = info?.project ?? "(none)"
  const session = String(row.session_id)
  const completed = typeof d.time?.completed === "number"
  const key = [hour, session, model, variant, agent, project].join(SEP)
  let acc = batch.steps.get(key)
  if (!acc) {
    acc = { row: [hour, session, model, variant, agent, project], steps: 0, timed: 0, durMs: 0, tokenN: 0, tokens: 0, cost: 0, costN: 0, unsettled: 0 }
    batch.steps.set(key, acc)
  }
  acc.steps++
  report.steps++
  if (!completed) {
    acc.unsettled++
    report.unsettledSteps++
  }
  if (completed && num(d.time.completed) >= created) {
    const ms = num(d.time.completed) - created
    acc.timed++
    acc.durMs += ms
    const hKey = `${key}${SEP}${histBucket(ms)}`
    const h = batch.stepHist.get(hKey) ?? { row: [hour, session, model, variant, agent, project, histBucket(ms)], n: 0 }
    h.n++
    batch.stepHist.set(hKey, h)
  }
  if (d.tokens && typeof d.tokens === "object") {
    acc.tokenN++
    acc.tokens += num(d.tokens.input) + num(d.tokens.output) + num(d.tokens.reasoning) + num(d.tokens.cache?.read) + num(d.tokens.cache?.write)
  }
  if (typeof d.cost === "number" && Number.isFinite(d.cost)) {
    acc.cost += d.cost
    acc.costN++
  }
  const cls = classifyStepError(d)
  if (cls) {
    const eKey = [hour, model, variant, agent, project, cls].join(SEP)
    const e = batch.stepErrors.get(eKey) ?? { row: [hour, model, variant, agent, project, cls], n: 0 }
    e.n++
    batch.stepErrors.set(eKey, e)
    report.stepErrors++
  }
}

/** Counts one tool part into the batch: completed or errored calls only. */
function addTool(batch: Batch, row: Json, d: Json, dims: Map<string, Dim>, report: RollupReport): void {
  const outcome = classifyToolState(d.state)
  if (!outcome) {
    report.unsettledTools++
    return
  }
  const info = dims.get(String(row.session_id))
  const hour = hourOf(num(row.time_created))
  const tool = text(d.name, "(unknown)")
  const agent = info?.agent ?? "(none)"
  const project = info?.project ?? "(none)"
  const key = [hour, tool, agent, project, outcome].join(SEP)
  const entry = batch.tools.get(key) ?? { row: [hour, tool, agent, project, outcome], n: 0, timed: 0, ms: 0 }
  entry.n++
  const ran = d.time?.ran
  const completed = d.time?.completed
  if (typeof ran === "number" && typeof completed === "number" && completed >= ran) {
    const ms = completed - ran
    entry.timed++
    entry.ms += ms
    const hKey = `${key}${SEP}${histBucket(ms)}`
    const h = batch.toolHist.get(hKey) ?? { row: [hour, tool, agent, project, outcome, histBucket(ms)], n: 0 }
    h.n++
    batch.toolHist.set(hKey, h)
  }
  batch.tools.set(key, entry)
  report.tools++
}

/** Writes one batch: additive upserts, the pending changes, and the stream marks, in one transaction. */
function flush(db: Database, batch: Batch, marks: { steps?: Mark; tools?: Mark }, pendingChanges: () => void): void {
  db.transaction(() => {
    const upsertStep = db.prepare(
      "INSERT INTO step_bucket (hour, session_id, model, variant, agent, project, steps, timed, dur_ms, token_n, tokens, cost, cost_n, unsettled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (hour, session_id, model, variant, agent, project) DO UPDATE SET steps = steps + excluded.steps, timed = timed + excluded.timed, dur_ms = dur_ms + excluded.dur_ms, token_n = token_n + excluded.token_n, tokens = tokens + excluded.tokens, cost = cost + excluded.cost, cost_n = cost_n + excluded.cost_n, unsettled = unsettled + excluded.unsettled",
    )
    for (const s of batch.steps.values()) upsertStep.run(...s.row, s.steps, s.timed, s.durMs, s.tokenN, s.tokens, s.cost, s.costN, s.unsettled)
    const upsertStepHist = db.prepare(
      "INSERT INTO step_hist (hour, session_id, model, variant, agent, project, bucket, n) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (hour, session_id, model, variant, agent, project, bucket) DO UPDATE SET n = n + excluded.n",
    )
    for (const h of batch.stepHist.values()) upsertStepHist.run(...h.row, h.n)
    const upsertError = db.prepare(
      "INSERT INTO step_error (hour, model, variant, agent, project, cls, n) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (hour, model, variant, agent, project, cls) DO UPDATE SET n = n + excluded.n",
    )
    for (const e of batch.stepErrors.values()) upsertError.run(...e.row, e.n)
    const upsertTool = db.prepare(
      "INSERT INTO tool_bucket (hour, tool, agent, project, cls, n, timed, ms_total) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (hour, tool, agent, project, cls) DO UPDATE SET n = n + excluded.n, timed = timed + excluded.timed, ms_total = ms_total + excluded.ms_total",
    )
    for (const t of batch.tools.values()) upsertTool.run(...t.row, t.n, t.timed, t.ms)
    const upsertToolHist = db.prepare(
      "INSERT INTO tool_hist (hour, tool, agent, project, cls, bucket, n) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (hour, tool, agent, project, cls, bucket) DO UPDATE SET n = n + excluded.n",
    )
    for (const h of batch.toolHist.values()) upsertToolHist.run(...h.row, h.n)
    pendingChanges()
    if (marks.steps) writeMark(db, "steps", marks.steps)
    if (marks.tools) writeMark(db, "tools", marks.tools)
  })()
}

const STEP_SELECT = "SELECT id, session_id, time_created, data FROM session_message WHERE type = 'assistant'"
const TOOL_SELECT = "SELECT message_id, ordinal, session_id, time_created, data FROM session_part WHERE type = 'tool'"

/** Steps: pending rows that finished, then the stream after the watermark. */
function rollSteps(src: Database, db: Database, dims: Map<string, Dim>, now: number, batch: number, report: RollupReport): void {
  const byId = src.query(`${STEP_SELECT} AND id = ?`)
  const pendingIds = db.query("SELECT id FROM pending WHERE kind = 'step'").all() as { id: string }[]
  const resolved = newBatch()
  const finished: string[] = []
  for (const { id } of pendingIds) {
    const row = byId.get(id) as Json | null
    if (!row) {
      finished.push(id)
      continue
    }
    const d = parse(row.data)
    if (!isStepFinal(d, num(row.time_created), now)) continue
    if (d) addStep(resolved, row, d, dims, report)
    finished.push(id)
  }
  flush(db, resolved, {}, () => {
    const del = db.prepare("DELETE FROM pending WHERE kind = 'step' AND id = ?")
    for (const id of finished) del.run(id)
  })

  let mark = readMark(db, "steps")
  const select = src.query(`${STEP_SELECT} AND (time_created > ? OR (time_created = ? AND id > ?)) ORDER BY time_created, id LIMIT ?`)
  for (;;) {
    const page = select.all(mark.t, mark.t, mark.id, batch) as Json[]
    if (page.length === 0) break
    const acc = newBatch()
    const newPending: Json[] = []
    for (const r of page) {
      mark = { t: num(r.time_created), id: String(r.id), ord: -1 }
      const d = parse(r.data)
      if (!isStepFinal(d, num(r.time_created), now)) {
        newPending.push(r)
        continue
      }
      if (d) addStep(acc, r, d, dims, report)
    }
    flush(db, acc, { steps: mark }, () => {
      const add = db.prepare("INSERT OR REPLACE INTO pending (kind, id, time_created) VALUES ('step', ?, ?)")
      for (const r of newPending) add.run(String(r.id), num(r.time_created))
    })
    if (page.length < batch) break
  }
}

/** Tools: pending parts that finished, then the stream after the watermark. */
function rollTools(src: Database, db: Database, dims: Map<string, Dim>, now: number, batch: number, report: RollupReport): void {
  const byKey = src.query(`${TOOL_SELECT} AND message_id = ? AND ordinal = ?`)
  const pendingKeys = db.query("SELECT id FROM pending WHERE kind = 'tool'").all() as { id: string }[]
  const resolved = newBatch()
  const finished: string[] = []
  for (const { id } of pendingKeys) {
    const [messageID = "", ordinal = "0"] = id.split(SEP)
    const row = byKey.get(messageID, Number(ordinal)) as Json | null
    if (!row) {
      finished.push(id)
      continue
    }
    const d = parse(row.data)
    if (!isToolFinal(d, num(row.time_created), now)) continue
    if (d) addTool(resolved, row, d, dims, report)
    finished.push(id)
  }
  flush(db, resolved, {}, () => {
    const del = db.prepare("DELETE FROM pending WHERE kind = 'tool' AND id = ?")
    for (const id of finished) del.run(id)
  })

  let mark = readMark(db, "tools")
  const select = src.query(
    `${TOOL_SELECT} AND (time_created > ? OR (time_created = ? AND (message_id > ? OR (message_id = ? AND ordinal > ?)))) ORDER BY time_created, message_id, ordinal LIMIT ?`,
  )
  for (;;) {
    const page = select.all(mark.t, mark.t, mark.id, mark.id, mark.ord, batch) as Json[]
    if (page.length === 0) break
    const acc = newBatch()
    const newPending: Json[] = []
    for (const r of page) {
      mark = { t: num(r.time_created), id: String(r.message_id), ord: num(r.ordinal) }
      const d = parse(r.data)
      if (!isToolFinal(d, num(r.time_created), now)) {
        newPending.push(r)
        continue
      }
      if (d) addTool(acc, r, d, dims, report)
    }
    flush(db, acc, { tools: mark }, () => {
      const add = db.prepare("INSERT OR REPLACE INTO pending (kind, id, time_created) VALUES ('tool', ?, ?)")
      for (const r of newPending) add.run(`${String(r.message_id)}${SEP}${num(r.ordinal)}`, num(r.time_created))
    })
    if (page.length < batch) break
  }
}

/**
 * Replaces the `attempt` table from the ledger. `counted` = the figures' rule (closed, classed, not before a baseline).
 * `judged` = somebody said whether it was a first try (METRICS.md §5); `first_try` is 1 only for a judged yes, so an
 * unjudged attempt is neither a success nor a failure. The whole rule applies (`historyOf`: failed then delivered,
 * `verified` false then true, legacy verdicts), and a flagged attempt (METRICS.md §7) is stored as not judged: its
 * tokens and cost stay.
 */
function syncAttempts(db: Database, dims: Map<string, Dim>, ledgerDir: string, now: number, report: RollupReport): void {
  const lines = readLedger(ledgerDir)
  const views = mergeAttempts(lines)
  const baselines = lines.filter((line): line is BaselineLine => line.t === "baseline")
  const done = new Map(doneList(views, baselines, now, undefined, historyOf(lines)).map((d) => [d.attemptID, d] as const))
  db.transaction(() => {
    db.run("DELETE FROM attempt")
    const insert = db.prepare(
      "INSERT INTO attempt (attempt_id, child_session_id, at, role, model, variant, task_class, outcome, counted, judged, first_try, minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    for (const view of views) {
      const d = done.get(view.attemptID)
      const child = view.child ?? null
      const provider = child ? (dims.get(child)?.provider ?? null) : null
      let role: string | null = view.role ?? null
      let model: string | null = null
      let variant: string | null = null
      if (d) {
        // member = role|model|variant; the provider prefix goes when the child session says which provider it is.
        const parts = d.member.split("|")
        role = parts[0] ?? role
        variant = parts[parts.length - 1] || "(none)"
        model = parts.slice(1, -1).join("|")
        if (provider && model.startsWith(`${provider}/`)) model = model.slice(provider.length + 1)
      }
      insert.run(view.attemptID, child, view.open.at, role, model, variant, view.open.taskClass ?? null, view.close?.outcome ?? null, d ? 1 : 0, d && d.first !== undefined ? 1 : 0, d?.first === true ? 1 : 0, d?.minutes ?? null)
      report.attempts++
      if (d) report.counted++
    }
  })()
}

/**
 * Epoch ms of the last completed rollup of this DB, or null when there is none (no file, never completed, or a
 * rollup of another ROLLUP_VERSION: the next rollup then rebuilds it, so a query never reads an old layout).
 */
export function rolledAt(rollupDb: string): number | null {
  if (!existsSync(rollupDb)) return null
  let db: Database | null = null
  try {
    db = new Database(rollupDb, { readonly: true })
    db.run("PRAGMA busy_timeout = 5000")
    const schema = db.query("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | null
    if (schema?.value !== String(ROLLUP_VERSION)) return null
    const row = db.query("SELECT value FROM meta WHERE key = 'rolled_at'").get() as { value: string } | null
    return row ? Number(row.value) : null
  } catch {
    return null // no meta table yet, or not a rollup
  } finally {
    db?.close()
  }
}

/**
 * One incremental pass: sessions, pending rows, steps and tools after their watermarks, then the ledger
 * attempts. Idempotent: an unchanged source adds nothing.
 */
export function rollup(options: RollupOptions): RollupReport {
  const started = performance.now()
  const now = options.now ?? Date.now()
  const batch = options.batch ?? BATCH
  const src = openSource(options.sourceDb)
  const db = openRollup(options.rollupDb)
  const report: RollupReport = {
    steps: 0,
    tools: 0,
    stepErrors: 0,
    unsettledSteps: 0,
    unsettledTools: 0,
    pendingSteps: 0,
    pendingTools: 0,
    sessions: 0,
    attempts: 0,
    counted: 0,
    watermark: 0,
    ms: 0,
  }
  try {
    const dims = refreshSessions(src, db)
    report.sessions = dims.size
    rollSteps(src, db, dims, now, batch, report)
    rollTools(src, db, dims, now, batch, report)
    syncAttempts(db, dims, options.ledgerDir, now, report)
    report.pendingSteps = (db.query("SELECT COUNT(*) AS n FROM pending WHERE kind = 'step'").get() as { n: number }).n
    report.pendingTools = (db.query("SELECT COUNT(*) AS n FROM pending WHERE kind = 'tool'").get() as { n: number }).n
    const marks = [readMark(db, "steps").t, readMark(db, "tools").t].filter((t) => t > 0)
    report.watermark = marks.length ? Math.min(...marks) : 0
    setMeta(db, "watermark", String(report.watermark))
    setMeta(db, "rolled_at", String(now))
  } finally {
    src.close()
    db.close()
  }
  report.ms = Math.round(performance.now() - started)
  return report
}

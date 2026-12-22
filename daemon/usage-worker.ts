/**
 * Worker of the usage store (WORKBENCH D1, W1). The rollup and the queries run here, never on the daemon's main
 * thread: bun:sqlite is synchronous, and a rollup on the main thread would stall the credential pages and every
 * other route. One message in, one reply out (`id` pairs them). Messages are handled in order, so a query waits
 * for a rollup in progress. The OpenCode DB is only read; message content is never logged or returned.
 */

import { existsSync } from "node:fs"
import { isMainThread } from "node:worker_threads"
import { openSource, rolledAt, rollup, type RollupReport } from "../core/usage-rollup.js"
import { usageFailures, type FailureGroup } from "../core/usage-failures.js"
import {
  UsageError,
  usageAudit,
  usageModels,
  usageSummary,
  usageTimeseries,
  usageTools,
  type ModelDim,
  type TimeseriesMetric,
} from "../core/usage-query.js"

export interface UsagePaths {
  readonly sourceDb: string
  readonly rollupDb: string
  readonly ledgerDir: string
}

/**
 * `sessions` and `stats` (WORKBENCH memory glue) read the OpenCode DB directly, like `failures`: `sessions` is the
 * session → project map, `stats` the per-root session metrics of the recall effect. Neither needs the rollup.
 */
export const USAGE_KINDS = ["summary", "models", "tools", "failures", "timeseries", "audit", "sessions", "stats"] as const
export type UsageKind = (typeof USAGE_KINDS)[number]

/** `ensure`: roll up if stale (the timer). `query`: roll up if stale, then answer from the rollup. */
export type WorkerJob =
  | { op: "ensure"; paths: UsagePaths; rollupMs: number }
  | { op: "query"; kind: UsageKind; paths: UsagePaths; rollupMs: number; input: Record<string, unknown> }

export type WorkerRequest = WorkerJob & { id: number }

export type WorkerReply = { id: number; ok: true; value: unknown } | { id: number; ok: false; code: string; error: string }

export class WorkerError extends Error {
  constructor(
    readonly code: "no-source" | "rollup-failed",
    message: string,
  ) {
    super(message)
    this.name = "WorkerError"
  }
}

/** Rolls up when the rollup is missing or older than `rollupMs`. Returns the report, or null when it was fresh. */
export function ensureFresh(paths: UsagePaths, rollupMs: number, now: number): RollupReport | null {
  const last = rolledAt(paths.rollupDb)
  if (last !== null && now - last < rollupMs) return null
  if (!existsSync(paths.sourceDb)) throw new WorkerError("no-source", "OpenCode database not found; set usage.dbPath")
  try {
    return rollup({ sourceDb: paths.sourceDb, rollupDb: paths.rollupDb, ledgerDir: paths.ledgerDir, now })
  } catch (error) {
    throw new WorkerError("rollup-failed", `usage rollup failed: ${(error as Error).message}`)
  }
}

/** One session row of the OpenCode DB. `parentID` is null for a root session. */
export interface SessionRow {
  readonly id: string
  readonly parentID: string | null
  readonly projectID: string | null
  readonly directory: string | null
}

/** Per-root metrics of the recall effect (memory-effect.ts SessionStats, without the fields the DB cannot give). */
export interface RootStats {
  readonly steps: number
  readonly tokens: number
  readonly toolCalls: number
  readonly toolErrors: number
  readonly corrections: number
}

type Row = Record<string, unknown>

/** One field of a row's JSON `data`, read in SQL (json_extract); NULL when the data is not JSON. Paths are constants. */
const field = (path: string): string => `CASE WHEN json_valid(data) THEN json_extract(data, '${path}') END`

const numOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)

function openOrFail(sourceDb: string) {
  if (!existsSync(sourceDb)) throw new WorkerError("no-source", "OpenCode database not found; set usage.dbPath")
  return openSource(sourceDb)
}

/** Every session of the OpenCode DB: id, parent, project and directory. The worker reads it only. */
export function sessionsQuery(sourceDb: string): { sessions: SessionRow[] } {
  const db = openOrFail(sourceDb)
  try {
    const rows = db.query("SELECT id, parent_id, project_id, directory FROM session_v2").all() as Row[]
    const sessions = rows.map((row) => ({
      id: String(row.id),
      parentID: row.parent_id === null || row.parent_id === undefined ? null : String(row.parent_id),
      projectID: row.project_id === null || row.project_id === undefined ? null : String(row.project_id),
      directory: row.directory === null || row.directory === undefined ? null : String(row.directory),
    }))
    return { sessions }
  } finally {
    db.close()
  }
}

/**
 * Metrics of each requested root session and its children, from `sinceMs` on. Only roots with steps appear. A
 * step's tokens are input + output + reasoning + cache read/write (as the rollup counts them). `corrections` is
 * the number of person messages after the first one in the tree (a follow-up the person had to send).
 */
export function statsQuery(sourceDb: string, rootIDs: readonly string[], sinceMs: number): { stats: Record<string, RootStats> } {
  const db = openOrFail(sourceDb)
  try {
    const parent = new Map<string, string | null>()
    for (const row of db.query("SELECT id, parent_id FROM session_v2").all() as Row[]) {
      parent.set(String(row.id), row.parent_id === null || row.parent_id === undefined ? null : String(row.parent_id))
    }
    const rootOf = (id: string): string => {
      let current = id
      for (let hop = 0; hop < 64; hop++) {
        const up = parent.get(current)
        if (up === null || up === undefined) return current
        current = up
      }
      return current
    }
    const wanted = new Set(rootIDs)
    const acc = new Map<string, { steps: number; tokens: number; toolCalls: number; toolErrors: number; persons: number }>()
    const bucket = (session: string) => {
      const root = rootOf(session)
      if (!wanted.has(root)) return null
      const row = acc.get(root) ?? { steps: 0, tokens: 0, toolCalls: 0, toolErrors: 0, persons: 0 }
      acc.set(root, row)
      return row
    }
    const steps = `SELECT session_id, ${field("$.tokens.input")} AS input, ${field("$.tokens.output")} AS output, ${field("$.tokens.reasoning")} AS reasoning, ${field("$.tokens.cache.read")} AS cacheRead, ${field("$.tokens.cache.write")} AS cacheWrite FROM session_message WHERE type = 'assistant' AND json_valid(data) AND time_created >= ?`
    for (const row of db.query(steps).all(sinceMs) as Row[]) {
      const target = bucket(String(row.session_id))
      if (!target) continue
      target.steps++
      target.tokens += numOf(row.input) + numOf(row.output) + numOf(row.reasoning) + numOf(row.cacheRead) + numOf(row.cacheWrite)
    }
    for (const row of db.query("SELECT session_id FROM session_message WHERE type = 'user' AND time_created >= ?").all(sinceMs) as Row[]) {
      const target = bucket(String(row.session_id))
      if (target) target.persons++
    }
    const tools = `SELECT session_id, ${field("$.state.status")} AS status FROM session_part WHERE type = 'tool' AND time_created >= ?`
    for (const row of db.query(tools).all(sinceMs) as Row[]) {
      const target = bucket(String(row.session_id))
      if (!target) continue
      if (row.status !== "completed" && row.status !== "error") continue
      target.toolCalls++
      if (row.status === "error") target.toolErrors++
    }
    const stats: Record<string, RootStats> = {}
    for (const [root, row] of acc) {
      if (row.steps === 0) continue
      stats[root] = {
        steps: row.steps,
        tokens: row.tokens,
        toolCalls: row.toolCalls,
        toolErrors: row.toolErrors,
        corrections: Math.max(0, row.persons - 1),
      }
    }
    return { stats }
  } finally {
    db.close()
  }
}

/** The query of one kind, read from the rollup (and the ledger for audit). Only the fields each query takes are passed on. */
export function runQuery(kind: UsageKind, paths: UsagePaths, input: Record<string, unknown>, now: number): unknown {
  const rollupDb = paths.rollupDb
  const days = input.days as number
  const projectID = input.projectID as string | undefined
  switch (kind) {
    case "sessions":
      return sessionsQuery(paths.sourceDb)
    case "stats": {
      const rootIDs = Array.isArray(input.rootIDs) ? input.rootIDs.filter((id): id is string => typeof id === "string") : []
      const sinceMs = typeof input.sinceMs === "number" && Number.isFinite(input.sinceMs) ? input.sinceMs : 0
      return statsQuery(paths.sourceDb, rootIDs, sinceMs)
    }
    case "summary":
      return usageSummary({ rollupDb, days, projectID, now })
    case "models":
      return usageModels({ rollupDb, days, projectID, by: input.by as ModelDim[] | undefined, now })
    case "tools":
      return usageTools({ rollupDb, days, projectID, agent: input.agent as string | undefined, now })
    case "failures":
      return usageFailures({ sourceDb: paths.sourceDb, days, by: input.by as FailureGroup, now })
    case "timeseries":
      return usageTimeseries({
        rollupDb,
        metric: input.metric as TimeseriesMetric,
        days,
        bucket: input.bucket as "hour" | "day",
        by: input.by as "model" | "agent" | "tool" | undefined,
        projectID,
        now,
      })
    case "audit":
      return usageAudit({ rollupDb, ledgerDir: paths.ledgerDir, days, now })
  }
}

function handle(job: WorkerJob): unknown {
  const now = Date.now()
  // failures, sessions and stats read the OpenCode DB directly: no rollup needed, so a missing rollup never blocks them.
  if (job.op === "query" && (job.kind === "failures" || job.kind === "sessions" || job.kind === "stats")) return runQuery(job.kind, job.paths, job.input, now)
  const report = ensureFresh(job.paths, job.rollupMs, now)
  if (job.op === "ensure") return { rolledUp: report !== null }
  return runQuery(job.kind, job.paths, job.input, now)
}

function failure(error: unknown): { code: string; error: string } {
  if (error instanceof UsageError || error instanceof WorkerError) return { code: error.code, error: error.message }
  return { code: "internal", error: "usage store failed" }
}

/** The worker's own global scope (`self` is not in this project's lib typings). */
interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null
  postMessage(message: WorkerReply): void
}

if (!isMainThread) {
  const scope = globalThis as unknown as WorkerScope
  scope.onmessage = (event) => {
    const request = event.data
    let reply: WorkerReply
    try {
      reply = { id: request.id, ok: true, value: handle(request) }
    } catch (error) {
      reply = { id: request.id, ok: false, ...failure(error) }
    }
    scope.postMessage(reply)
  }
}

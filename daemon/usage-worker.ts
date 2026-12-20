/**
 * Worker of the usage store (WORKBENCH D1, W1). The rollup and the queries run here, never on the daemon's main
 * thread: bun:sqlite is synchronous, and a rollup on the main thread would stall the credential pages and every
 * other route. One message in, one reply out (`id` pairs them). Messages are handled in order, so a query waits
 * for a rollup in progress. The OpenCode DB is only read; message content is never logged or returned.
 */

import { existsSync } from "node:fs"
import { isMainThread } from "node:worker_threads"
import { rolledAt, rollup, type RollupReport } from "../core/usage-rollup.js"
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

export const USAGE_KINDS = ["summary", "models", "tools", "timeseries", "audit"] as const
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

/** The query of one kind, read from the rollup (and the ledger for audit). Only the fields each query takes are passed on. */
export function runQuery(kind: UsageKind, paths: UsagePaths, input: Record<string, unknown>, now: number): unknown {
  const rollupDb = paths.rollupDb
  const days = input.days as number
  const projectID = input.projectID as string | undefined
  switch (kind) {
    case "summary":
      return usageSummary({ rollupDb, days, projectID, now })
    case "models":
      return usageModels({ rollupDb, days, projectID, by: input.by as ModelDim[] | undefined, now })
    case "tools":
      return usageTools({ rollupDb, days, projectID, agent: input.agent as string | undefined, now })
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

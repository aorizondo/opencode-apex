/**
 * Usage store of the daemon (WORKBENCH D1, W1): `/workbench/usage/<summary|models|tools|timeseries|audit>` on the
 * control port (daemon/routes.ts sends the prefix here). The OpenCode DB is read-only; the rollup and the queries run
 * in a Worker (daemon/usage-worker.ts), so the other routes never wait for them. A request rolls up first when the
 * rollup is older than `usage.rollupMinutes`; a timer does the same while the plugin asks (requests with `workbench: true`
 * renew a lease, USAGE_LEASE_MS; the timer stops when it runs out). Errors: `{error, code}`.
 * `usage.failures` (W8) is a worker kind like the others: it reads the OpenCode DB directly (core/usage-failures.ts),
 * so it needs no rollup; the rollup timer is not involved.
 */

import { homedir } from "node:os"
import { join } from "node:path"
import { loadApexConfig } from "../core/config.js"
import { FAILURE_GROUPS } from "../core/usage-failures.js"
import { ledgerDirectory } from "../core/metrics-ledger.js"
import { stateDirectory } from "../core/server-endpoint.js"
import type { RouteReply } from "./routes.js"
import { USAGE_KINDS, type UsageKind, type UsagePaths, type WorkerJob, type WorkerReply, type WorkerRequest } from "./usage-worker.js"

/** Longest a request may wait, rollup included. Past it the worker is restarted (a rollup is transactional per batch). */
export const USAGE_LIMIT_MS = 90_000
/** How often the timer checks the rollup age; the rollup itself waits for `usage.rollupMinutes`. */
export const USAGE_TICK_MS = 60_000
/**
 * The timer runs only while the plugin asks: each request with `workbench: true` (sent only while the switch is on)
 * renews this lease. Without one for this long, the timer stops; the next request rolls up on demand anyway.
 */
export const USAGE_LEASE_MS = 30 * 60_000
const PREFIX = "/workbench/usage/"
const MINUTE_MS = 60_000

export interface UsageConfig {
  /** `auto` or a path (`~` allowed). */
  readonly dbPath: string
  readonly rollupMinutes: number
}

export const DEFAULT_USAGE_CONFIG: UsageConfig = { dbPath: "auto", rollupMinutes: 10 }

/**
 * Which OpenCode database the store opens: decided HERE, never by the request. The daemon opens whatever file this
 * names, read-only, and answers queries over it, so a path in a request body (any local client with the control token
 * could send one) would turn the route into a reader of arbitrary SQLite files. The sources, in order: the daemon's own
 * `APEX_USAGE_DB` variable, then `usage.dbPath` from the global apex config (a global-only key, config.ts), then "auto".
 * The plugin still sends its `usage.dbPath` (older plugins and 2.4.1 do); it is validated and ignored.
 */
export async function serverDbPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): Promise<string> {
  const fromEnv = env.APEX_USAGE_DB
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv
  try {
    // projectDir = home: no project layer, so only the global and trusted sources can answer.
    const { config } = await loadApexConfig({ projectDir: home, home, env })
    return config.usage.dbPath
  } catch {
    return DEFAULT_USAGE_CONFIG.dbPath
  }
}

/** `usage.dbPath`: `auto` is `${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db`. */
export function resolveSourceDb(dbPath: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (dbPath === "~") return home
  if (dbPath.startsWith("~/")) return join(home, dbPath.slice(2))
  if (dbPath !== "auto") return dbPath
  const data = env.XDG_DATA_HOME && env.XDG_DATA_HOME.length > 0 ? env.XDG_DATA_HOME : join(home, ".local", "share")
  return join(data, "opencode", "opencode.db")
}

/** The store's files: the OpenCode DB (read-only), `<state>/apex/usage/rollup.sqlite` and the swarm ledger folder. */
export function usagePaths(config: UsageConfig, env: NodeJS.ProcessEnv = process.env, home = homedir()): UsagePaths {
  const state = stateDirectory(env, home)
  return {
    sourceDb: resolveSourceDb(config.dbPath, env, home),
    rollupDb: join(state, "apex", "usage", "rollup.sqlite"),
    ledgerDir: ledgerDirectory(state),
  }
}

/** A failure with the HTTP status and the code the plugin gets. */
export class UsageRouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "UsageRouteError"
  }
}

const STATUS: Record<string, number> = {
  "bad-input": 400,
  "no-source": 404,
  "no-rollup": 404,
  stopped: 503,
  timeout: 504,
  "worker-failed": 500,
  "rollup-failed": 500,
  internal: 500,
}

const statusOf = (code: string): number => STATUS[code] ?? 500
const rollupMsOf = (config: UsageConfig): number => Math.round(config.rollupMinutes * MINUTE_MS)
const isKind = (name: string): name is UsageKind => (USAGE_KINDS as readonly string[]).includes(name)

function parseConfig(value: unknown): UsageConfig {
  if (typeof value !== "object" || value === null) throw new UsageRouteError(400, "bad-input", "config must be an object")
  const raw = value as Partial<Record<keyof UsageConfig, unknown>>
  const dbPath = raw.dbPath ?? DEFAULT_USAGE_CONFIG.dbPath
  const rollupMinutes = raw.rollupMinutes ?? DEFAULT_USAGE_CONFIG.rollupMinutes
  if (typeof dbPath !== "string" || dbPath.length === 0) throw new UsageRouteError(400, "bad-input", "dbPath must be a non-empty string")
  if (typeof rollupMinutes !== "number" || !Number.isFinite(rollupMinutes) || rollupMinutes <= 0 || rollupMinutes > 1440) {
    throw new UsageRouteError(400, "bad-input", "rollupMinutes must be a number above 0 and at most 1440")
  }
  return { dbPath, rollupMinutes }
}

export interface UsageStoreOptions {
  /** Replaces the default layout (tests). */
  readonly paths?: UsagePaths
  /** Replaces the server-side database path (tests); default `serverDbPath`. */
  readonly dbPath?: () => string | Promise<string>
  /** Per-request time limit in ms (default USAGE_LIMIT_MS). */
  readonly limitMs?: number
  /** Timer period in ms (default USAGE_TICK_MS); 0 disables the timer. */
  readonly tickMs?: number
  /** Lease in ms (default USAGE_LEASE_MS): how long the timer runs after the last `workbench: true` request. */
  readonly leaseMs?: number
  /** Clock in ms (default Date.now; tests). */
  readonly now?: () => number
  /** Config until a request names one. */
  readonly config?: UsageConfig
  /** Worker script (tests); default daemon/usage-worker.ts. */
  readonly workerUrl?: URL
}

export interface UsageStore {
  /** The reply for a usage path, or null when the path is not one of this store's. */
  route(method: string, pathname: string, body: Record<string, unknown>): Promise<RouteReply | null>
  /** One timer pass: stops the timer when the lease has run out, otherwise rolls up when the rollup is old. */
  tickNow(): void
  /** True while the rollup timer runs. */
  running(): boolean
  /** Stops the timer and the worker; pending requests fail with `stopped`. */
  stop(): void
}

interface Pending {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: UsageRouteError) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export function createUsageStore(options: UsageStoreOptions = {}): UsageStore {
  const limitMs = options.limitMs ?? USAGE_LIMIT_MS
  const workerUrl = options.workerUrl ?? new URL("./usage-worker.ts", import.meta.url)
  let config: UsageConfig = options.config ?? DEFAULT_USAGE_CONFIG
  let worker: Worker | null = null
  let seq = 0
  const pending = new Map<number, Pending>()

  // The path is re-read now and then (the config may change under a long-lived daemon), not on every request.
  const DB_PATH_TTL_MS = 60_000
  let dbPathCache: { value: string; until: number } | null = null
  const pathsFor = async (): Promise<UsagePaths> => {
    if (options.paths) return options.paths
    const at = Date.now()
    if (!dbPathCache || dbPathCache.until <= at) dbPathCache = { value: await (options.dbPath ?? serverDbPath)(), until: at + DB_PATH_TTL_MS }
    return usagePaths({ dbPath: dbPathCache.value, rollupMinutes: config.rollupMinutes })
  }

  /** Ends the worker and fails every request waiting on it. A stalled worker is replaced by the next request. */
  function drop(error: UsageRouteError): void {
    const current = worker
    worker = null
    current?.terminate()
    for (const [id, entry] of pending) {
      pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }

  function spawn(): Worker {
    if (worker) return worker
    const created = new Worker(workerUrl)
    created.onmessage = (event: MessageEvent<WorkerReply>) => {
      const reply = event.data
      const entry = pending.get(reply.id)
      if (!entry) return
      pending.delete(reply.id)
      clearTimeout(entry.timer)
      if (reply.ok) entry.resolve(reply.value)
      else entry.reject(new UsageRouteError(statusOf(reply.code), reply.code, reply.error))
    }
    created.onerror = () => {
      if (worker === created) drop(new UsageRouteError(500, "worker-failed", "usage worker failed"))
    }
    // The worker must not keep the process alive by itself: a pending request's timer does that.
    created.unref()
    worker = created
    return created
  }

  function call(job: WorkerJob): Promise<unknown> {
    const current = spawn()
    const id = ++seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => drop(new UsageRouteError(504, "timeout", "usage request timed out")), limitMs)
      pending.set(id, { resolve, reject, timer })
      current.postMessage({ ...job, id } satisfies WorkerRequest)
    })
  }

  const tickMs = options.tickMs ?? USAGE_TICK_MS
  const leaseMs = options.leaseMs ?? USAGE_LEASE_MS
  const now = options.now ?? Date.now
  let leaseUntil = 0
  let timer: ReturnType<typeof setInterval> | null = null

  const stopTimer = (): void => {
    if (timer) clearInterval(timer)
    timer = null
  }
  const tickNow = (): void => {
    if (now() >= leaseUntil) return stopTimer()
    void pathsFor()
      .then((paths) => call({ op: "ensure", paths, rollupMs: rollupMsOf(config) }))
      .catch(() => undefined)
  }
  /** A request from the plugin with the switch on: renews the lease and starts the timer if it is stopped. */
  const arm = (): void => {
    leaseUntil = now() + leaseMs
    if (tickMs <= 0 || timer) return
    timer = setInterval(tickNow, tickMs)
    timer.unref()
  }

  return {
    async route(method, pathname, body) {
      if (!pathname.startsWith(PREFIX)) return null
      const name = pathname.slice(PREFIX.length)
      if (!isKind(name)) return null
      if (body.workbench === true) arm()
      if (method !== "POST") return { status: 405, body: { error: "POST only", code: "method" } }
      try {
        if (body.config !== undefined) config = parseConfig(body.config)
        if (name === "models" && body.by !== undefined && !Array.isArray(body.by)) throw new UsageRouteError(400, "bad-input", "by must be a list")
        if (name === "failures" && !(FAILURE_GROUPS as readonly unknown[]).includes(body.by)) {
          throw new UsageRouteError(400, "bad-input", "by must be instruction, agent or tool")
        }
        if (name === "stats" && (!Array.isArray(body.rootIDs) || body.rootIDs.some((id) => typeof id !== "string"))) {
          throw new UsageRouteError(400, "bad-input", "rootIDs must be a list of session ids")
        }
        const { config: _config, ...input } = body
        const value = await call({ op: "query", kind: name, paths: await pathsFor(), rollupMs: rollupMsOf(config), input })
        return { status: 200, body: value as Record<string, unknown> }
      } catch (error) {
        if (error instanceof UsageRouteError) return { status: error.status, body: { error: error.message, code: error.code } }
        return { status: 500, body: { error: "usage store failed", code: "internal" } }
      }
    },
    tickNow,
    running: () => timer !== null,
    stop() {
      stopTimer()
      drop(new UsageRouteError(503, "stopped", "usage store stopped"))
    },
  }
}

let fallback: UsageStore | null = null

/**
 * Starts the default store and its timer. Without this call the store (and so the timer) starts on the first usage
 * request; daemon/main.ts can call it at boot so the rollup runs while the daemon runs.
 */
export function startUsageStore(): void {
  fallback ??= createUsageStore()
}

/** daemon/routes.ts entry: the default store, created on the first usage request. */
export function usageRoute(method: string, pathname: string, body: Record<string, unknown>): Promise<RouteReply | null> {
  startUsageStore()
  return fallback!.route(method, pathname, body)
}

/** Stops the default store (scripts; the daemon exits with its process). */
export function stopUsageStore(): void {
  fallback?.stop()
  fallback = null
}

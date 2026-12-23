/**
 * Plugin side of the usage store (WORKBENCH D1, W1): POSTs to the daemon's `/workbench/usage/<name>` routes on the
 * control port, the way core/callbacks-client.ts does (daemon.json port and token, "daemon not running" handling).
 * The daemon answers `{error, code}` on failure; this client keeps the code so the RPC can pass it on.
 * The config (`usage.rollupMinutes`) travels with each request; `usage.dbPath` still does but the daemon ignores it: the database path is the daemon's own (daemon/usage.ts serverDbPath).
 */

import type { DaemonPaths } from "../daemon/shared.js"
import { ensureDaemon, type DaemonClient } from "./daemon-client.js"

export class UsageClientError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
    this.name = "UsageClientError"
  }
}

export interface UsageSettings {
  readonly dbPath: string
  readonly rollupMinutes: number
}

export const DEFAULT_USAGE_SETTINGS: UsageSettings = { dbPath: "auto", rollupMinutes: 10 }

export type UsageMethod = "summary" | "models" | "tools" | "failures" | "timeseries" | "audit" | "sessions" | "stats"

/** Longer than the daemon's own limit (90 s), so the daemon's `timeout` code arrives first. */
const DEFAULT_TIMEOUT_MS = 100_000

export interface UsageClientOptions {
  readonly version: string
  readonly paths?: DaemonPaths
  /** The current `usage` settings (read per request). */
  readonly settings?: () => UsageSettings
  readonly timeoutMs?: number
  /** Finds or starts the daemon (tests replace it; default core/daemon-client.ts ensureDaemon). */
  readonly ensure?: (options: { version: string; paths?: DaemonPaths }) => Promise<Pick<DaemonClient, "info"> | null>
}

export interface UsageClient {
  call(method: UsageMethod, input: Record<string, unknown>): Promise<Record<string, unknown>>
}

export function usageClient(options: UsageClientOptions): UsageClient {
  const settings = options.settings ?? (() => DEFAULT_USAGE_SETTINGS)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const ensure = options.ensure ?? ((input: { version: string; paths?: DaemonPaths }) => ensureDaemon({ ...input, spawn: true }))

  return {
    async call(method, input) {
      let daemon: Awaited<ReturnType<typeof ensure>>
      try {
        daemon = await ensure({ version: options.version, paths: options.paths })
      } catch (error) {
        throw new UsageClientError(`apex daemon did not start: ${(error as Error).message}`, "daemon-unavailable")
      }
      if (!daemon) throw new UsageClientError("apex daemon is not running", "daemon-not-running")

      let response: Response
      try {
        response = await fetch(`http://127.0.0.1:${daemon.info.port}/workbench/usage/${method}`, {
          method: "POST",
          headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
          // `workbench: true`: the daemon route answers 404 without it (daemon/routes.ts); the daemon has no plugin config.
          body: JSON.stringify({ ...input, config: settings(), workbench: true }),
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
        throw timedOut
          ? new UsageClientError("usage request timed out", "timeout")
          : new UsageClientError("apex daemon unreachable; its usage store is not answering", "daemon-unreachable")
      }

      const text = await response.text()
      let data: unknown = null
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
      if (!response.ok) {
        const reply = (data ?? {}) as { error?: unknown; code?: unknown }
        const code = typeof reply.code === "string" ? reply.code : response.status === 404 ? "no-route" : "daemon-error"
        const message = typeof reply.error === "string" ? reply.error : `daemon HTTP ${response.status} on ${method}`
        throw new UsageClientError(message, code)
      }
      if (typeof data !== "object" || data === null) throw new UsageClientError("daemon sent no usage data", "daemon-error")
      return data as Record<string, unknown>
    },
  }
}

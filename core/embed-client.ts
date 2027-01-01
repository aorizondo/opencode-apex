/**
 * Plugin side of the recall embeddings (WORKBENCH D9, W14): POSTs to the daemon's `/workbench/embed/<name>` routes
 * on the control port, the way core/usage-client.ts does. Every request carries `workbench: true`: the daemon route
 * answers 404 without it. Callers only use this while the workbench switch is on.
 *
 * Also the eval gate file (`apex/memory/embed-gate.json`): written by `memory.embeddings.eval`, read by the recall
 * hook. Hybrid order is used only while the stored gate says `pass` (WORKBENCH §3, D9).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DaemonPaths } from "../daemon/shared.js"
import { ensureDaemon, type DaemonClient } from "./daemon-client.js"
import type { EvalGate } from "./recall-hybrid.js"

export class EmbedClientError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
    this.name = "EmbedClientError"
  }
}

/** Route names under `/workbench/embed/`. */
export type EmbedRoute = "status" | "update" | "query" | "install" | "remove"

export interface EmbedClientOptions {
  readonly version: string
  readonly paths?: DaemonPaths
  /**
   * Finds or starts the daemon (tests replace it; default core/daemon-client.ts ensureDaemon). `spawn: false` only
   * finds a running daemon: a recall query never starts one itself (the hook warms it in the background afterwards).
   */
  readonly ensure?: (options: { version: string; paths?: DaemonPaths; spawn: boolean }) => Promise<Pick<DaemonClient, "info"> | null>
  /** Injected for tests. Defaults to the global fetch. */
  readonly fetch?: typeof fetch
}

export interface EmbedCallOptions {
  /** Start the daemon when it is not running (default true). A recall query passes false. */
  readonly spawn?: boolean
}

export interface EmbedClient {
  call(route: EmbedRoute, body: Record<string, unknown>, timeoutMs: number, options?: EmbedCallOptions): Promise<Record<string, unknown>>
}

/** Rejects with a timeout when `work` does not settle within `ms`: bounds the daemon lookup and the request together. */
function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new EmbedClientError("embedding request timed out", "timeout")), ms)
  })
  return Promise.race([work, limit]).finally(() => clearTimeout(timer))
}

export function embedClient(options: EmbedClientOptions): EmbedClient {
  const ensure = options.ensure ?? ((input: { version: string; paths?: DaemonPaths; spawn: boolean }) => ensureDaemon(input))
  const doFetch = options.fetch ?? fetch
  return {
    async call(route, body, timeoutMs, callOptions) {
      const started = Date.now()
      let daemon: Awaited<ReturnType<typeof ensure>>
      try {
        daemon = await bounded(ensure({ version: options.version, paths: options.paths, spawn: callOptions?.spawn ?? true }), timeoutMs)
      } catch (error) {
        if (error instanceof EmbedClientError) throw error
        throw new EmbedClientError(`apex daemon did not start: ${(error as Error).message}`, "daemon-unavailable")
      }
      if (!daemon) throw new EmbedClientError("apex daemon is not running", "daemon-not-running")

      let response: Response
      try {
        response = await doFetch(`http://127.0.0.1:${daemon.info.port}/workbench/embed/${route}`, {
          method: "POST",
          headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
          body: JSON.stringify({ ...body, workbench: true }),
          signal: AbortSignal.timeout(Math.max(1, timeoutMs - (Date.now() - started))),
        })
      } catch (error) {
        const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
        throw timedOut
          ? new EmbedClientError("embedding request timed out", "timeout")
          : new EmbedClientError("apex daemon unreachable; its embedding index is not answering", "daemon-unreachable")
      }

      let data: unknown = null
      try {
        data = JSON.parse(await response.text())
      } catch {
        data = null
      }
      if (typeof data !== "object" || data === null) throw new EmbedClientError(`daemon HTTP ${response.status} on ${route}`, "daemon-error")
      const reply = data as { error?: unknown; code?: unknown }
      if (typeof reply.error === "string" || !response.ok) {
        const code = typeof reply.code === "string" ? reply.code : response.status === 404 ? "no-route" : "daemon-error"
        const message = typeof reply.error === "string" ? reply.error : `daemon HTTP ${response.status} on ${route}`
        throw new EmbedClientError(message, code)
      }
      return data as Record<string, unknown>
    },
  }
}

// ---------------------------------------------------------------------------
// Eval gate file
// ---------------------------------------------------------------------------

export const EMBED_GATE_FILE = "embed-gate.json"

/**
 * What `memory.embeddings.eval` stores: the gate result, when it ran, and the state it ran on (model, daemon dim when
 * the daemon reported it, indexed entry count). The hook matches these before it orders by the gate (recall-hybrid.ts).
 */
export interface StoredGate extends EvalGate {
  readonly at: number
  readonly model: string
  readonly dim?: number
  readonly indexed: number
}

export const embedGatePath = (memoryDir: string): string => join(memoryDir, EMBED_GATE_FILE)

/** The stored gate, or undefined when none was run or the file is broken. */
export function readEmbedGate(memoryDir: string): StoredGate | undefined {
  const path = embedGatePath(memoryDir)
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as StoredGate
    return parsed && (parsed.gate === "pass" || parsed.gate === "fail") ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Writes the gate atomically (temp file, then rename). */
export function writeEmbedGate(memoryDir: string, gate: StoredGate): void {
  mkdirSync(memoryDir, { recursive: true })
  const path = embedGatePath(memoryDir)
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify(gate, null, 2)}\n`, "utf8")
  renameSync(tmp, path)
}

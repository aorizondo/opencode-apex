/**
 * Plugin side of the `apex` MCP bridge (daemon/bridge.ts): which MCP entry this project registers in OpenCode,
 * and what keeps it working.
 *
 * - `daemon` (default): a remote entry on the daemon's loopback listener, with this project's secret in a header.
 *   The entry is built from two 0600 files the daemon writes (mcp.json: port; bridge.json: key), so it does not need
 *   the daemon to be up. The first run ever (no files) waits for the daemon once; later loads never wait.
 * - `process`: the stdio process of mcp/apex-events.ts, one per project. Chosen by `events.bridge: "process"` and used as
 *   the fallback when the daemon cannot run the bridge. Said once to the person.
 *
 * While the plugin is loaded, a watch (one timer per machine, shared by every project of this process) keeps the daemon alive
 * (a crashed one is started again on the same port and key, so the entries stay valid), tells it where this project's OpenCode
 * server is, and reloads the MCP config when the port moved. Two failed rounds in a row turn the project to `process`.
 */

import { readFileSync } from "node:fs"
import type { DaemonClient } from "./daemon-client.js"
import type { DaemonPaths } from "../daemon/shared.js"
import { bridgeEntryParts } from "../daemon/bridge-id.js"

export interface BridgeInfo {
  readonly port: number
  readonly key: string
}

/** Port (mcp.json) and key (bridge.json) of the daemon, or null when it never ran here. */
export function readBridgeInfo(paths: Pick<DaemonPaths, "mcp" | "bridge">): BridgeInfo | null {
  try {
    const port = (JSON.parse(readFileSync(paths.mcp, "utf8")) as { port?: unknown }).port
    const key = (JSON.parse(readFileSync(paths.bridge, "utf8")) as { key?: unknown }).key
    return typeof port === "number" && Number.isInteger(port) && port > 0 && typeof key === "string" && key.length >= 32 ? { port, key } : null
  } catch {
    return null
  }
}

/** The remote MCP entry of one project. `pool: false`: the connection is this project's alone (the secret differs per project anyway). */
export function bridgeRemoteEntry(info: BridgeInfo, identity: { directory: string; server: string; sources: string }) {
  const { path, secret } = bridgeEntryParts(info.key, identity)
  return {
    type: "remote" as const,
    url: `http://127.0.0.1:${info.port}${path}`,
    headers: { authorization: `Bearer ${secret}` },
    oauth: false as const,
    protocol: "2026-07-28" as const,
    pool: false,
  }
}

export interface BridgeLinkOptions {
  readonly paths: DaemonPaths
  readonly directory: string
  /** "process" forces the stdio fallback (`events.bridge`). */
  readonly forced: "daemon" | "process"
  readonly sources: readonly string[]
  readonly server: () => string
  /** The daemon, started if it is not running; throws or answers null when it cannot be. */
  readonly ensure: () => Promise<DaemonClient | null>
  /** Tells the daemon where this project's OpenCode server is (POST /v1/server). */
  readonly register: (client: DaemonClient) => Promise<void>
  /** The entry of the stdio process (endpoints.ts mcpEntry). */
  readonly processEntry: () => unknown
  /** ctx.mcp.reload: OpenCode rebuilds the MCP config and so calls `entry()` again. */
  readonly reload: () => Promise<void>
  /** A line for the person, once (endpoints.ts leaves it in the next idle session) and the log. */
  readonly notify: (text: string) => void
  readonly log?: (text: string) => void
  /** Rounds of failure before the project falls back to `process` (default 2). */
  readonly failuresBeforeFallback?: number
  readonly intervalMs?: number
}

export interface BridgeLink {
  readonly mode: () => "daemon" | "process"
  /** The entry to register, now. Never waits. */
  readonly entry: () => unknown
  /** Before the first `entry()`: waits for the daemon only when it never ran on this machine. */
  readonly start: () => Promise<void>
  /** One round of the watch: daemon alive, server known, port unchanged. Exposed for tests. */
  readonly tick: () => Promise<void>
  /** Starts the shared watch; returns how to stop this project's part of it. */
  readonly watch: () => () => void
}

export const WATCH_MS = Number(process.env.APEX_BRIDGE_WATCH_MS ?? 10_000)

// One timer per machine (daemon home): the rounds of every project of this process run from it.
const watchers = new Map<string, { timer: ReturnType<typeof setInterval>; ticks: Set<() => Promise<void>> }>()

function subscribeWatch(home: string, tick: () => Promise<void>, intervalMs: number): () => void {
  let watcher = watchers.get(home)
  if (!watcher) {
    const ticks = new Set<() => Promise<void>>()
    const timer = setInterval(() => {
      for (const run of [...ticks]) void run().catch(() => undefined)
    }, intervalMs)
    timer.unref?.()
    watcher = { timer, ticks }
    watchers.set(home, watcher)
  }
  watcher.ticks.add(tick)
  return () => {
    const current = watchers.get(home)
    if (!current) return
    current.ticks.delete(tick)
    if (current.ticks.size === 0) {
      clearInterval(current.timer)
      watchers.delete(home)
    }
  }
}

export function createBridgeLink(options: BridgeLinkOptions): BridgeLink {
  const log = options.log ?? (() => undefined)
  const needed = options.failuresBeforeFallback ?? 2
  let mode: "daemon" | "process" = options.forced
  let registeredPort: number | null = null
  let failures = 0
  let lastPid: number | null = null
  let stop: (() => void) | null = null

  const identity = () => ({ directory: options.directory, server: options.server(), sources: options.sources.join(",") })

  const fallback = (reason: string): void => {
    if (mode === "process") return
    mode = "process"
    stop?.()
    stop = null
    options.notify(`apex: the automations bridge could not run in the daemon (${reason}); it runs as one local process per project instead.`)
    // An entry already registered as remote must be replaced.
    if (registeredPort !== null) void options.reload().catch(() => undefined)
  }

  /** Daemon alive and listening for this project: its server known, and the port the entry points to still the right one. */
  const sync = async (): Promise<boolean> => {
    const client = await options.ensure()
    if (!client) throw new Error("the daemon is not running and did not start")
    if (lastPid !== client.info.pid) {
      await options.register(client)
      lastPid = client.info.pid
    }
    const mcp = await client.request<{ port?: number; bridge?: boolean }>("GET", "/v1/mcp")
    if (mcp.bridge !== true) throw new Error("the daemon runs without the bridge")
    if (registeredPort !== null && mcp.port !== undefined && mcp.port !== registeredPort) {
      log(`daemon port moved ${registeredPort} → ${mcp.port}: reloading the MCP config`)
      await options.reload()
    }
    return true
  }

  const tick = async (): Promise<void> => {
    if (mode !== "daemon") return
    try {
      await sync()
      failures = 0
    } catch (error) {
      failures++
      log(`bridge watch round failed (${failures}/${needed}): ${String((error as Error)?.message ?? error)}`)
      if (failures >= needed) fallback(String((error as Error)?.message ?? error))
    }
  }

  return {
    mode: () => mode,
    entry: () => {
      if (mode === "daemon") {
        const info = readBridgeInfo(options.paths)
        if (info) {
          registeredPort = info.port
          return bridgeRemoteEntry(info, identity())
        }
        // Not reachable by design (start() ran first); safe anyway.
        fallback("no bridge key yet")
      }
      return options.processEntry()
    },
    start: async () => {
      if (mode !== "daemon") return
      if (readBridgeInfo(options.paths)) {
        // Known machine: do not wait. The first round runs in the background (see watch()).
        return
      }
      try {
        await sync()
      } catch (error) {
        fallback(String((error as Error)?.message ?? error))
        return
      }
      if (!readBridgeInfo(options.paths)) fallback("the daemon wrote no bridge key")
    },
    tick,
    watch: () => {
      if (mode !== "daemon") return () => undefined
      // First round now (in the background), then every interval.
      void tick()
      stop = subscribeWatch(options.paths.home, tick, options.intervalMs ?? WATCH_MS)
      return () => {
        stop?.()
        stop = null
      }
    },
  }
}

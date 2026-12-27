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
 * server is, and reloads the MCP config when the port moved. Two failed rounds in a row turn the project to `process`; rounds never
 * overlap, so one slow start counts once. In `process` it keeps trying, less and less often, and goes back when the daemon answers.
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
  /** ctx.mcp.reload: OpenCode rebuilds the MCP config and so calls `entry()` again. null: this OpenCode has no such call, so an entry already registered stays. */
  readonly reload: (() => Promise<void>) | null
  /** A line for the person, once (endpoints.ts leaves it in the next idle session) and the log. */
  readonly notify: (text: string) => void
  readonly log?: (text: string) => void
  /** Rounds of failure before the project falls back to `process` (default 2). */
  readonly failuresBeforeFallback?: number
  readonly intervalMs?: number
  /** After a fallback, how long until the daemon is tried again (default 1 minute, doubled each time up to 10). */
  readonly retryMs?: number
}

export interface BridgeLink {
  readonly mode: () => "daemon" | "process"
  /** The entry to register, now. Never waits. */
  readonly entry: () => unknown
  /** `start()` would wait: the daemon never ran on this machine. */
  readonly waits: () => boolean
  /** Before the first `entry()`: waits for the daemon only when it never ran on this machine. */
  readonly start: () => Promise<void>
  /** One round of the watch: daemon alive, server known, port unchanged. Exposed for tests. */
  readonly tick: () => Promise<void>
  /** Starts the shared watch; returns how to stop this project's part of it. */
  readonly watch: () => () => void
}

const RETRY_MS = 60_000
const RETRY_MAX_MS = 10 * 60_000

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
  /** The round in progress: a second one joins it instead of counting the same failure twice. */
  let round: Promise<void> | null = null
  /** The project was unloaded (or its watch stopped): a round that ends later changes nothing. */
  let stopped = false
  let retryMs = options.retryMs ?? RETRY_MS
  let retryAt = 0

  const identity = () => ({ directory: options.directory, server: options.server(), sources: options.sources.join(",") })

  const fallback = (reason: string): void => {
    if (mode === "process") return
    if (registeredPort !== null && !options.reload) {
      // The remote entry cannot be replaced here: saying "it runs as a process" would be false. The watch goes on.
      options.notify(`apex: the automations bridge is down (${reason}). It comes back by itself when the daemon starts.`)
      return
    }
    mode = "process"
    retryAt = Date.now() + retryMs
    options.notify(`apex: the automations bridge could not run in the daemon (${reason}); it runs as one local process per project instead.`)
    // An entry already registered as remote must be replaced.
    if (registeredPort !== null) void reload()
    registeredPort = null
  }

  /** OpenCode asks for the entry again. A reload that fails is OpenCode's problem, not the daemon's: it does not count as a failed round. */
  const reload = (): Promise<void> =>
    options.reload!().catch((error) => log(`the MCP config could not be reloaded: ${String((error as Error)?.message ?? error)}`))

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
      if (options.reload) {
        log(`daemon port moved ${registeredPort} → ${mcp.port}: reloading the MCP config`)
        if (!stopped) await reload()
      } else options.notify("apex: the daemon changed port and this OpenCode cannot reload one MCP server. Restart OpenCode to get the automations back.")
    }
    return true
  }

  const tick = (): Promise<void> => (round ??= check().finally(() => (round = null)))

  const check = async (): Promise<void> => {
    if (options.forced === "process") return
    if (mode === "process") {
      // After a fallback: the daemon again, now and then.
      if (!options.reload || Date.now() < retryAt) return
      try {
        await sync()
      } catch {
        retryMs = Math.min(retryMs * 2, Math.max(RETRY_MAX_MS, options.retryMs ?? 0))
        retryAt = Date.now() + retryMs
        return
      }
      if (stopped) return
      mode = "daemon"
      failures = 0
      log("the daemon runs the automations bridge again: leaving the local process")
      await reload()
      return
    }
    try {
      await sync()
      failures = 0
    } catch (error) {
      if (stopped) return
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
    waits: () => mode === "daemon" && !readBridgeInfo(options.paths),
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
      if (options.forced === "process") return () => undefined
      stopped = false
      // First round now (in the background), then every interval.
      void tick()
      stop = subscribeWatch(options.paths.home, tick, options.intervalMs ?? WATCH_MS)
      return () => {
        stopped = true
        stop?.()
        stop = null
      }
    },
  }
}

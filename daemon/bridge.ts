/**
 * The `apex` MCP bridge of the daemon: ONE server for every project of the machine, in place of one
 * stdio process per project (mcp/apex-events.ts, which stays as the fallback).
 *
 * Each project connects as a remote MCP server on loopback:
 *
 *   url      http://127.0.0.1:<port>/apex/<id>          id = base64url({ d: directory, s: server, e: sources })
 *   header   authorization: Bearer <mac>                 mac = HMAC-SHA256(key, "apex-bridge/1\n" + id)
 *
 * The daemon makes `key` (bridge.json, 0600) and checks every request against it, so a project can
 * only ask for its own directory: changing the path breaks the mac, and nobody can compute another
 * mac without the key. The mac travels in a header, never in the URL, so it is not in logs or listings.
 * `s` is the OpenCode server the project runs on: two servers are never mixed. `e` is `events.sources`.
 *
 * Per project the bridge keeps one `createEvents` (mcp/events-core.ts: filters, privacy, rate limit,
 * loop guard, cursors) and the plan and workbench tools of mcp/plan-app.ts and mcp/workbench-app.ts.
 * Per OpenCode server it keeps ONE feed connection (`GET /api/event`), open only while some project
 * has a subscription, shared by all its projects and closed after a grace without any. Callbacks come
 * from the daemon's own store, in process: each `callback.received` stream resumes from the last callback in its own
 * cursor, so neither a restart nor the order in which the streams come back loses one.
 *
 * Cost at rest: no timers, no sockets to OpenCode. A project that connects only for the plan view
 * holds an HTTP stream (`subscriptions/listen`) and nothing else.
 */

import { createMcpHandler, ProtocolError, Server } from "@modelcontextprotocol/server"
import { z } from "zod"
import { runSse } from "../mcp/feed.js"
import { createEvents, EVENT_EXTENSION, EVENT_TYPES, normalizeSources, type EventSource, type EventsServer } from "../mcp/events-core.js"
import { lookupSessionVia, lookupTurnVia, redactVia } from "../mcp/opencode-io.js"
import { createSessionCache, type SessionCache, type SessionLocation } from "../mcp/session-location.js"
import { PLAN_REFRESH_TOOL, PLAN_RESOURCE_INFO, PLAN_TOOL, PLAN_TOOLS, PLAN_URI, planResource, planToolCall } from "../mcp/plan-app.js"
import {
  WORKBENCH_REFRESH_TOOL,
  WORKBENCH_RESOURCE_INFO,
  WORKBENCH_TOOL,
  WORKBENCH_TOOLS,
  WORKBENCH_URI,
  workbenchResource,
  workbenchToolCall,
} from "../mcp/workbench-app.js"
import { announce, type CallbackMessageMeta } from "./callbacks.js"
import { BRIDGE_PREFIX, bridgeMac, parseBridgePath, sameSecret, type BridgeIdentity } from "./bridge-id.js"

export { BRIDGE_PREFIX }
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId"
/** A feed with no subscribed project closes after this long (a re-subscription inside it reuses the connection). */
export const BRIDGE_GRACE_MS = 60_000
/** A project with no connection and no subscription is forgotten after this long. */
const PROJECT_TTL_MS = 10 * 60_000
/** Events of one session that wait while OpenCode is asked where it is. */
const SESSION_QUEUE_CAP = 500

// ---------------------------------------------------------------------------
// The bridge
// ---------------------------------------------------------------------------

export interface CallbackSource {
  subscribe(directory: string, listener: (meta: CallbackMessageMeta) => void): () => void
  since(directory: string, after: number): CallbackMessageMeta[]
  /** The last counter given in this directory (on disk: it survives a restart). */
  seq(directory: string): number
}

export interface BridgeOptions {
  readonly version: string
  /** The daemon's root secret for the bridge (bridge.json). */
  readonly key: string
  readonly callbacks: CallbackSource
  /** Authorization headers for one OpenCode server, read on every call (the password may be rewritten). */
  readonly headersFor: (server: string) => Record<string, string>
  readonly log?: (message: string) => void
  /** Feed grace (ms). */
  readonly graceMs?: number
  /** 0 = no heartbeat (tests). */
  readonly heartbeatMs?: number
  readonly now?: () => number
}

export interface BridgeStats {
  readonly projects: number
  /** Open `events/stream` subscriptions. */
  readonly streams: number
  /** Of those, the ones that wait for callbacks. */
  readonly callbackStreams: number
  /** Open HTTP streams (subscriptions and `subscriptions/listen`): one per connected project at least. */
  readonly connections: number
  /** Open feed connections to OpenCode servers. */
  readonly feeds: number
  readonly servers: readonly string[]
}

export interface Bridge {
  readonly fetch: (request: Request) => Promise<Response>
  readonly streams: () => number
  /** Open HTTP streams: a location of OpenCode that is loaded holds one. */
  readonly connections: () => number
  readonly lastRequestAt: () => number
  readonly stats: () => BridgeStats
  readonly close: () => Promise<void>
}

interface Route {
  readonly requestID: string | number
  readonly notify: (method: string, params: Record<string, unknown>) => void
  fail: ((code: number, message: string) => void) | null
  failure: { code: number; message: string } | null
}

interface Project {
  readonly key: string
  readonly identity: BridgeIdentity
  readonly events: EventsServer
  readonly routes: Map<string, Route>
  connections: number
  streams: number
  live: boolean
  everLive: boolean
  graceTimer: ReturnType<typeof setTimeout> | null
  offCallbacks: (() => void) | null
  lastUse: number
}

export function createBridge(options: BridgeOptions): Bridge {
  const log = options.log ?? (() => undefined)
  const now = options.now ?? (() => Date.now())
  const graceMs = options.graceMs ?? BRIDGE_GRACE_MS
  const projects = new Map<string, Project>()
  const feeds = new Map<string, ServerFeed>()
  let streamCounter = 0
  let instanceCounter = 0
  let connections = 0
  let lastRequestAt = now()
  let sweeper: ReturnType<typeof setInterval> | null = null

  // -- One feed per OpenCode server ----------------------------------------

  class ServerFeed {
    readonly live = new Set<Project>()
    private abort: AbortController | null = null
    /** Events of a session whose location is being asked for, in order. */
    private readonly waiting = new Map<string, { raw: unknown; needs: boolean }[]>()
    readonly sessions: SessionCache

    constructor(readonly server: string) {
      this.sessions = createSessionCache({
        lookup: (sessionID) => lookupSessionVia({ baseUrl: server, sessionID, headers: options.headersFor(server) }),
        now,
      })
    }

    running(): boolean {
      return this.abort !== null
    }

    join(project: Project): void {
      this.live.add(project)
      if (this.abort) return
      this.abort = new AbortController()
      log(`feed ${this.server}: opened (${this.live.size} project)`)
      void runSse({
        connect: () => (this.server ? { url: `${this.server}/api/event`, headers: options.headersFor(this.server) } : null),
        onData: (raw) => this.ingest(raw),
        onGap: () => this.gap(),
        log: (message) => log(`feed ${this.server}: ${message}`),
        signal: this.abort.signal,
      })
    }

    leave(project: Project): void {
      this.live.delete(project)
      if (this.live.size > 0 || !this.abort) return
      this.abort.abort()
      this.abort = null
      this.waiting.clear()
      log(`feed ${this.server}: closed (no subscriptions)`)
    }

    /**
     * A session event the feed sends without `location` (session.execution.*, session.usage.updated) gets its location here,
     * ONCE for every project of the server (a cache per server), and then goes to the projects as a located event: each project
     * only keeps what is its own, or what a stream of another project asks for.
     *
     * In order within a session (the loop guard reads its turns in order). While OpenCode is asked where a session is, only the
     * events of THAT session wait: a session that does not answer holds nobody else.
     */
    private ingest(raw: unknown): void {
      if (typeof raw !== "object" || raw === null) return
      const event = raw as { type?: unknown; data?: { sessionID?: unknown }; location?: { directory?: unknown } }
      const sessionID = typeof event.data?.sessionID === "string" ? event.data.sessionID : null
      const needs = typeof event.type === "string" && event.type.startsWith("session.") && typeof event.location?.directory !== "string"
      if (needs && sessionID === null) return
      const queued = sessionID === null ? undefined : this.waiting.get(sessionID)
      if (queued) {
        if (queued.length < SESSION_QUEUE_CAP) queued.push({ raw, needs })
        else {
          log(`feed ${this.server}: too many events wait for session ${sessionID}, one is dropped`)
          this.gap()
        }
        return
      }
      if (!needs) return this.publish(raw)
      const known = this.sessions.peek(sessionID!)
      if (known) return this.publishAt(raw, known.value)
      const waiting = [{ raw, needs }]
      this.waiting.set(sessionID!, waiting)
      void this.sessions.resolve(sessionID!).then(
        (location) => this.release(sessionID!, waiting, location),
        (error) => {
          const lost = waiting.filter((item) => item.needs).length
          log(`feed ${this.server}: session ${sessionID} could not be located, ${lost} event(s) dropped: ${String((error as Error)?.message ?? error)}`)
          this.release(sessionID!, waiting, null)
        },
      )
    }

    private release(sessionID: string, waiting: readonly { raw: unknown; needs: boolean }[], location: SessionLocation | null): void {
      // The feed was closed meanwhile: its queue is not this one any more.
      if (this.waiting.get(sessionID) !== waiting) return
      this.waiting.delete(sessionID)
      for (const { raw, needs } of waiting) needs ? this.publishAt(raw, location) : this.publish(raw)
    }

    private publishAt(raw: unknown, location: SessionLocation | null): void {
      if (location) this.publish({ ...(raw as object), location })
    }

    private publish(raw: unknown): void {
      for (const project of [...this.live]) project.events.ingestOpenCode(raw)
    }

    private gap(): void {
      for (const project of this.live) project.events.markGap()
    }
  }

  const feedOf = (server: string): ServerFeed => {
    let feed = feeds.get(server)
    if (!feed) feeds.set(server, (feed = new ServerFeed(server)))
    return feed
  }

  // -- Projects ---------------------------------------------------------------

  /** The project joins (or leaves, after the grace) the feed and the callbacks as its subscriptions come and go. */
  const streamsChanged = (project: Project, count: number): void => {
    project.streams = count
    project.lastUse = now()
    if (count > 0) {
      if (project.graceTimer) {
        clearTimeout(project.graceTimer)
        project.graceTimer = null
      }
      if (project.live) return
      project.live = true
      // Events that came while it was not listening were not read: the next cursor says so (callbacks are stored, not lost).
      if (project.everLive) project.events.markGap()
      project.everLive = true
      feedOf(project.identity.server).join(project)
      // Live ones only: what came before is asked for by each callback stream when it opens (openCallbacks).
      project.offCallbacks = options.callbacks.subscribe(project.identity.directory, (meta) => project.events.ingestCallback(announce(meta)))
      return
    }
    if (!project.live || project.graceTimer) return
    project.graceTimer = setTimeout(() => {
      project.graceTimer = null
      project.live = false
      project.offCallbacks?.()
      project.offCallbacks = null
      feedOf(project.identity.server).leave(project)
    }, graceMs)
    project.graceTimer.unref?.()
  }

  const startSweeper = () => {
    if (sweeper) return
    sweeper = setInterval(() => {
      for (const [key, project] of projects) {
        if (project.connections > 0 || project.streams > 0 || project.live || now() - project.lastUse < PROJECT_TTL_MS) continue
        project.events.close()
        projects.delete(key)
      }
      for (const [server, feed] of feeds) if (!feed.running() && feed.live.size === 0 && ![...projects.values()].some((p) => p.identity.server === server)) feeds.delete(server)
      if (projects.size === 0 && sweeper) {
        clearInterval(sweeper)
        sweeper = null
      }
    }, 60_000)
    sweeper.unref?.()
  }

  const projectOf = (identity: BridgeIdentity): Project => {
    const key = `${identity.server}\n${identity.directory}\n${identity.sources}`
    const known = projects.get(key)
    if (known) {
      known.lastUse = now()
      return known
    }
    const routes = new Map<string, Route>()
    const project: Project = {
      key,
      identity,
      routes,
      connections: 0,
      streams: 0,
      live: false,
      everLive: false,
      graceTimer: null,
      offCallbacks: null,
      lastUse: now(),
      events: null as unknown as EventsServer,
    }
    const sources = normalizeSources(identity.sources.split(",").filter(Boolean)) as readonly EventSource[]
    ;(project as { events: EventsServer }).events = createEvents({
      directory: identity.directory,
      epoch: `${now().toString(36)}-${++instanceCounter}`,
      ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
      sources,
      log: (message) => log(`${identity.directory}: ${message}`),
      redact: (events) => redactVia({ baseUrl: identity.server, directory: identity.directory, headers: options.headersFor(identity.server), events }),
      // For the check of a stream that names a session of another project; located events arrive with their location (ServerFeed.ingest).
      lookupSession: (sessionID) => feedOf(identity.server).sessions.resolve(sessionID),
      lookupTurn: (sessionID) => lookupTurnVia({ baseUrl: identity.server, sessionID, headers: options.headersFor(identity.server) }),
      openCallbacks: (after) => {
        // A cursor ahead of the store is from a store that is gone: everything unread, again.
        const from = after > options.callbacks.seq(identity.directory) ? 0 : after
        return { after: from, items: options.callbacks.since(identity.directory, from).map(announce) }
      },
      onStreamsChanged: (count) => streamsChanged(project, count),
      // Every message goes to the HTTP stream that opened the subscription it names.
      send: (message) => {
        const params = message.params as { _meta?: Record<string, unknown> } | undefined
        const named = (params?._meta?.[SUBSCRIPTION_ID] ?? message.id) as string | number | undefined
        const route = named === undefined ? undefined : routes.get(String(named))
        if (!route) return
        if (typeof message.method === "string") {
          const { _meta: _ignored, ...body } = (message.params ?? {}) as Record<string, unknown>
          route.notify(message.method, body)
          return
        }
        const error = message.error as { code: number; message: string } | undefined
        if (error) {
          route.failure = error
          route.fail?.(error.code, error.message)
        }
      },
    })
    projects.set(key, project)
    startSweeper()
    return project
  }

  // -- MCP server (one instance per HTTP request; the state is in the project) -------

  const serverFor = (project: Project): Server => {
    const { identity } = project
    const rpc = () => ({ baseUrl: identity.server, directory: identity.directory, headers: options.headersFor(identity.server) })
    const server = new Server(
      { name: "apex", version: options.version },
      {
        capabilities: { tools: { listChanged: true }, resources: {}, extensions: { [EVENT_EXTENSION]: {} } } as never,
        instructions: "apex: project events for OpenCode automations, and the plan and workbench views.",
      },
    )
    server.setRequestHandler("tools/list", () => ({ tools: [...PLAN_TOOLS, ...WORKBENCH_TOOLS] }) as never)
    server.setRequestHandler("resources/list", () => ({ resources: [PLAN_RESOURCE_INFO, WORKBENCH_RESOURCE_INFO] }) as never)
    server.setRequestHandler("resources/templates/list", () => ({ resourceTemplates: [] }) as never)
    server.setRequestHandler("resources/read", (request) => {
      const uri = (request.params as { uri?: unknown }).uri
      if (uri === WORKBENCH_URI) return workbenchResource() as never
      if (uri === PLAN_URI) return planResource() as never
      throw new ProtocolError(-32002, `Resource not found: ${String(uri)}`)
    })
    server.setRequestHandler("tools/call", async (request) => {
      const params = request.params as unknown as Record<string, unknown>
      if (params.name === WORKBENCH_TOOL || params.name === WORKBENCH_REFRESH_TOOL) return (await workbenchToolCall(rpc())) as never
      if (params.name === PLAN_TOOL || params.name === PLAN_REFRESH_TOOL) return (await planToolCall(params, rpc())) as never
      throw new ProtocolError(-32602, `Unknown tool: ${String(params.name)}`)
    })
    server.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).passthrough() }, async () => ({
      events: EVENT_TYPES,
    }))
    server.setRequestHandler(
      "events/stream",
      {
        params: z
          .object({
            name: z.string(),
            arguments: z.record(z.unknown()).optional(),
            cursor: z.string().nullish(),
            maxAgeMs: z.number().optional(),
          })
          .passthrough(),
      },
      async (params, ctx) => {
        const internal = `b${++streamCounter}`
        // Everything leaves through one queue: replay and live events do not overtake each other.
        let chain = Promise.resolve()
        const route: Route = {
          requestID: ctx.mcpReq.id,
          fail: null,
          failure: null,
          notify: (method, body) => {
            chain = chain
              .then(() => ctx.mcpReq.notify({ method, params: { ...body, _meta: { [SUBSCRIPTION_ID]: ctx.mcpReq.id } } } as never))
              .catch(() => undefined)
          },
        }
        project.routes.set(internal, route)
        let ended: (() => void) | null = null
        const done = new Promise<void>((resolve) => {
          ended = resolve
          route.fail = () => resolve()
        })
        try {
          project.events.handle({ id: internal, method: "events/stream", params })
          if (route.failure) throw new ProtocolError(route.failure.code, route.failure.message)
          if (ctx.mcpReq.signal.aborted) ended!()
          else ctx.mcpReq.signal.addEventListener("abort", () => ended!(), { once: true })
          await done
          const late = route.failure as { code: number; message: string } | null
          if (late) throw new ProtocolError(late.code, late.message)
        } finally {
          project.events.handle({ method: "notifications/cancelled", params: { requestId: internal } })
          project.routes.delete(internal)
        }
        return {}
      },
    )
    return server
  }

  const handler = createMcpHandler(
    ({ requestInfo }) => {
      const parsed = requestInfo ? parseBridgePath(new URL(requestInfo.url).pathname) : null
      if (!parsed) throw new Error("no project in the URL")
      return serverFor(projectOf(parsed.identity))
    },
    { legacy: "reject" },
  )

  /** Counts the HTTP streams that stay open (subscriptions, `subscriptions/listen`): a loaded location holds one. */
  const counted = (project: Project, response: Response): Response => {
    if (!response.body || !(response.headers.get("content-type") ?? "").includes("text/event-stream")) return response
    project.connections++
    connections++
    let open = true
    const end = () => {
      if (!open) return
      open = false
      project.connections--
      connections--
      project.lastUse = now()
    }
    const reader = response.body.getReader()
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const { done, value } = await reader.read()
          if (done) {
            end()
            controller.close()
          } else controller.enqueue(value)
        } catch (error) {
          end()
          controller.error(error)
        }
      },
      cancel: async (reason) => {
        end()
        await reader.cancel(reason).catch(() => undefined)
      },
    })
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }

  return {
    fetch: async (request) => {
      const parsed = parseBridgePath(new URL(request.url).pathname)
      if (!parsed) return Response.json({ error: "not found" }, { status: 404 })
      const auth = request.headers.get("authorization") ?? ""
      if (!auth) return Response.json({ error: "unauthorized" }, { status: 401 })
      // The mac is for this id: another project's secret, or this one's path changed, fails here.
      if (!sameSecret(auth, `Bearer ${bridgeMac(options.key, parsed.id)}`)) return Response.json({ error: "forbidden" }, { status: 403 })
      lastRequestAt = now()
      const project = projectOf(parsed.identity)
      return counted(project, await handler.fetch(request))
    },
    streams: () => [...projects.values()].reduce((total, project) => total + project.streams, 0),
    connections: () => connections,
    lastRequestAt: () => lastRequestAt,
    stats: () => ({
      projects: projects.size,
      streams: [...projects.values()].reduce((total, project) => total + project.streams, 0),
      callbackStreams: [...projects.values()].reduce((total, project) => total + project.events.stats().callbackStreams, 0),
      connections,
      feeds: [...feeds.values()].filter((feed) => feed.running()).length,
      servers: [...feeds.values()].filter((feed) => feed.running()).map((feed) => feed.server),
    }),
    close: async () => {
      if (sweeper) clearInterval(sweeper)
      sweeper = null
      for (const project of projects.values()) {
        if (project.graceTimer) clearTimeout(project.graceTimer)
        project.offCallbacks?.()
        project.events.close()
      }
      for (const feed of feeds.values()) for (const project of [...feed.live]) feed.leave(project)
      projects.clear()
      feeds.clear()
      await handler.close()
    },
  }
}

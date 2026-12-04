/**
 * Servidor MCP del daemon con la extensión Events (SEP-3415, protocolo 2026-07-28): lo que
 * llega a `events.ingest` (webhooks verificados, relays, scripts) se publica como el tipo de
 * evento `apex.event`, y una automation de OpenCode se dispara con él:
 *
 *   { type: "event", server: "apex", event: "apex.event", args: { source: "github" } }
 *
 * Reparto: apex es la puerta de entrada externa; automations programa y ejecuta.
 *
 * - Un único tipo de evento, solo `push`. `arguments` filtra por `source` y `type` (exactos).
 * - Cada proyecto tiene su URL (`/mcp/<directorio en base64url>`): solo ve sus eventos.
 * - Buffer circular en memoria; el cursor es `<epoch>.<seq>` (epoch = arranque del daemon).
 *   Un cursor de otro arranque o ya fuera del buffer reabre con `truncated`.
 *
 * El SDK pone el transporte (createMcpHandler, solo era moderna); `events/list` y
 * `events/stream` van a mano porque el SDK 2.4 aún no trae servidor de Events.
 *
 * Además sirve las tools `cred_*` (daemon/cred-input.ts): piden credenciales al usuario por
 * elicitation y las escriben en el KDBX del proyecto, sin que el modelo vea el secreto.
 */

import { timingSafeEqual } from "node:crypto"
import { createMcpHandler, isInputRequiredResult, ProtocolError, Server } from "@modelcontextprotocol/server"
import { z } from "zod"
import { createCredTools, isCredTool, type CredTarget } from "./cred-input.js"

export const EVENT_NAME = "apex.event"
const EXTENSION = "io.modelcontextprotocol/events"
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId"
const BUFFER_SIZE = Number(process.env.APEX_MCP_BUFFER ?? 500)
const HEARTBEAT_MS = Number(process.env.APEX_MCP_HEARTBEAT_MS ?? 15_000)
// Códigos de la extensión Events.
const NOT_FOUND = -32023
const INVALID_PARAMS = -32602

/** Lo que recibe la automation en `input.event.data` (y el prompt, como datos no fiables). */
export interface ApexEventData {
  readonly id: string
  readonly source: string
  readonly type?: string
  readonly payload: Record<string, unknown>
  readonly receivedAt: string
}

interface Buffered {
  readonly seq: number
  readonly at: number
  readonly directory: string
  readonly data: ApexEventData
}

interface Filter {
  readonly source?: string
  readonly type?: string
}

interface Listener {
  readonly directory: string
  readonly filter: Filter
  readonly push: (event: Buffered) => void
}

export const EVENT_TYPE = {
  name: EVENT_NAME,
  description:
    "An event that reached this project through apex: a verified webhook (apex_webhook) or an events.ingest call " +
    "from a script, relay or service. Filter with arguments { source?, type? } (exact match).",
  delivery: ["push"],
  inputSchema: {
    type: "object",
    properties: {
      source: { type: "string", description: "Only events from this source (github, stripe, the webhook's source...)" },
      type: { type: "string", description: "Only events of this type (e.g. pull_request.opened)" },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Event ID (deduplicated by apex)" },
      source: { type: "string" },
      type: { type: "string" },
      payload: { type: "object", additionalProperties: true, description: "The event body as received (untrusted data)" },
      receivedAt: { type: "string", description: "ISO-8601" },
    },
    required: ["id", "source", "payload", "receivedAt"],
    additionalProperties: false,
  },
}

/** `/mcp/<base64url(directorio)>`: cada proyecto solo ve sus eventos. */
export function mcpPath(directory: string): string {
  return `/mcp/${Buffer.from(directory, "utf8").toString("base64url")}`
}

function directoryOf(pathname: string): string | null {
  const match = /^\/mcp\/([A-Za-z0-9_-]+)\/?$/.exec(pathname)
  if (!match) return null
  const directory = Buffer.from(match[1]!, "base64url").toString("utf8")
  return directory.length > 0 ? directory : null
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export interface EventsServer {
  /** Sirve una petición HTTP (comprueba el token y el directorio de la ruta). */
  readonly fetch: (request: Request) => Promise<Response>
  /** Publica un evento de `directory` a sus streams abiertos (y al buffer, para replay). */
  readonly publish: (directory: string, input: { id: string; source: string; type?: string | null; payload: Record<string, unknown> }) => void
  /** Streams `events/stream` abiertos ahora (el daemon no sale por inactividad con alguno). */
  readonly streams: () => number
  /** Cuándo llegó la última petición MCP (para la inactividad del daemon). */
  readonly lastRequestAt: () => number
  readonly close: () => Promise<void>
}

export function createEventsServer(options: {
  version: string
  token: string
  epoch?: number
  /** El KDBX de cada proyecto, si su plugin lo entregó (POST /v1/cred del daemon). */
  credTarget?: (directory: string) => CredTarget | undefined
}): EventsServer {
  const epoch = String(options.epoch ?? Date.now())
  const cred = createCredTools()
  const buffer: Buffered[] = []
  const listeners = new Set<Listener>()
  let seq = 0
  let lastRequestAt = Date.now()

  const head = () => `${epoch}.${seq}`
  const matches = (listener: Pick<Listener, "directory" | "filter">, event: Buffered) =>
    event.directory === listener.directory &&
    (listener.filter.source === undefined || listener.filter.source === event.data.source) &&
    (listener.filter.type === undefined || listener.filter.type === event.data.type)

  /** Lo que hay que reenviar al reabrir desde `cursor`, y si se ha perdido algo por el camino. */
  const replay = (cursor: string | null | undefined, maxAgeMs: number | undefined) => {
    if (cursor === null || cursor === undefined) return { events: [] as Buffered[], truncated: false }
    const [from, at] = cursor.split(".")
    const after = Number(at)
    const fresh = (event: Buffered) => maxAgeMs === undefined || event.at >= Date.now() - maxAgeMs
    // De otro arranque del daemon (o ilegible): lo que quede en el buffer, avisando del hueco.
    if (from !== epoch || !Number.isInteger(after)) return { events: buffer.filter(fresh), truncated: true }
    const oldest = buffer[0]?.seq ?? seq + 1
    const events = buffer.filter((event) => event.seq > after && fresh(event))
    return { events, truncated: after < oldest - 1 || events.length < buffer.filter((event) => event.seq > after).length }
  }

  const factory = ({ requestInfo }: { requestInfo?: Request }) => {
    const directory = requestInfo ? directoryOf(new URL(requestInfo.url).pathname) : null
    const server = new Server(
      { name: "apex", version: options.version },
      {
        capabilities: { tools: {}, extensions: { [EXTENSION]: {} } } as never,
        instructions:
          `apex publishes the events that reach this project (verified webhooks, events.ingest) as the "${EVENT_NAME}" ` +
          `event type. Use it as an automation trigger: { type: "event", server: "apex", event: "${EVENT_NAME}", ` +
          `args: { source?, type? } }. ` +
          `When a task needs a password, token or API key, call cred_add: it asks the user with a form and stores ` +
          `it without you seeing it. Never ask for a secret in the chat.`,
        requestState: { verify: cred.verify },
      },
    )

    server.setRequestHandler("tools/list", async () => ({ tools: cred.tools as never }))

    server.setRequestHandler("tools/call", async (request, ctx) => {
      const tool = request.params.name
      if (!isCredTool(tool)) throw new ProtocolError(INVALID_PARAMS, `Unknown tool ${tool}`)
      if (!directory) throw new ProtocolError(INVALID_PARAMS, "No project in the URL (/mcp/<directory>)")
      const result = await cred.call({
        tool,
        args: request.params.arguments ?? {},
        directory,
        target: options.credTarget?.(directory),
        state: ctx.mcpReq.requestState(),
        responses: ctx.mcpReq.inputResponses,
      })
      return isInputRequiredResult(result) ? result : server.projectCallToolResult(result, undefined)
    })

    server.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).passthrough() }, async () => ({
      events: [EVENT_TYPE],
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
        if (params.name !== EVENT_NAME) throw new ProtocolError(NOT_FOUND, `Unknown event type ${params.name}`)
        if (!directory) throw new ProtocolError(INVALID_PARAMS, "No project in the URL (/mcp/<directory>)")
        const filter = parseFilter(params.arguments ?? {})
        const meta = { [SUBSCRIPTION_ID]: ctx.mcpReq.id }
        // Todo sale por una cola: el replay y lo que llegue en vivo no se adelantan entre sí.
        let chain = Promise.resolve()
        const notify = (method: string, body: Record<string, unknown>) => {
          chain = chain
            .then(() => ctx.mcpReq.notify({ method, params: { ...body, _meta: meta } } as never))
            .catch(() => undefined)
        }
        const toEvent = (event: Buffered) => ({
          eventId: event.data.id,
          name: EVENT_NAME,
          timestamp: event.data.receivedAt,
          data: event.data,
          cursor: `${epoch}.${event.seq}`,
        })

        const listener: Listener = { directory, filter, push: (event) => notify("notifications/events/event", toEvent(event)) }
        const backlog = replay(params.cursor, params.maxAgeMs)
        listeners.add(listener)
        notify("notifications/events/active", {
          heartbeatMs: HEARTBEAT_MS,
          cursor: params.cursor ?? head(),
          ...(backlog.truncated ? { truncated: true } : {}),
        })
        for (const event of backlog.events) if (matches(listener, event)) listener.push(event)

        const heartbeat = setInterval(() => notify("notifications/events/heartbeat", { cursor: head() }), HEARTBEAT_MS)
        try {
          await new Promise<void>((resolve) => {
            if (ctx.mcpReq.signal.aborted) return resolve()
            ctx.mcpReq.signal.addEventListener("abort", () => resolve(), { once: true })
          })
        } finally {
          clearInterval(heartbeat)
          listeners.delete(listener)
        }
        return {}
      },
    )
    return server
  }

  const handler = createMcpHandler(factory, { legacy: "reject" })

  return {
    fetch: async (request) => {
      const auth = request.headers.get("authorization") ?? ""
      if (!sameToken(auth, `Bearer ${options.token}`)) return Response.json({ error: "unauthorized" }, { status: 401 })
      if (!directoryOf(new URL(request.url).pathname)) return Response.json({ error: "use /mcp/<directory>" }, { status: 404 })
      lastRequestAt = Date.now()
      return handler.fetch(request)
    },
    publish: (directory, input) => {
      seq++
      const event: Buffered = {
        seq,
        at: Date.now(),
        directory,
        data: {
          id: input.id,
          source: input.source,
          ...(typeof input.type === "string" && input.type.length > 0 ? { type: input.type } : {}),
          payload: input.payload,
          receivedAt: new Date().toISOString(),
        },
      }
      buffer.push(event)
      if (buffer.length > BUFFER_SIZE) buffer.shift()
      for (const listener of listeners) if (matches(listener, event)) listener.push(event)
    },
    streams: () => listeners.size,
    lastRequestAt: () => lastRequestAt,
    close: () => handler.close(),
  }
}

function parseFilter(args: Record<string, unknown>): Filter {
  const unknown = Object.keys(args).filter((key) => key !== "source" && key !== "type")
  if (unknown.length > 0) throw new ProtocolError(INVALID_PARAMS, `Unknown arguments: ${unknown.join(", ")} (use source, type)`)
  for (const key of ["source", "type"] as const)
    if (args[key] !== undefined && typeof args[key] !== "string") throw new ProtocolError(INVALID_PARAMS, `${key} must be a string`)
  return {
    ...(typeof args.source === "string" ? { source: args.source } : {}),
    ...(typeof args.type === "string" ? { type: args.type } : {}),
  }
}

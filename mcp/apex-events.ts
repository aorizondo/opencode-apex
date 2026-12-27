/**
 * Servidor MCP `apex` (stdio): OpenCode lo lanza como entrada `local` (endpoints.ts, mcpEntry)
 * y le habla por stdin/stdout. Sin puerto de red propio: se conecta él al servidor de OpenCode
 * (feed de eventos y RPC de redacción) y al daemon (callbacks).
 *
 * Entorno (lo pone mcpEntry; nunca el valor del password):
 *   APEX_DIRECTORY           proyecto cuyos eventos sirve
 *   APEX_HOME                carpeta del daemon (daemon.json con puerto y token)
 *   APEX_EVENT_SOURCES       events.sources (lista separada por comas; sin ella, las de fábrica)
 *   APEX_SERVER_URL          URL base del servidor de OpenCode
 *   APEX_SERVER_PASSWORD_ENV  o bien: variable que lo contiene
 *   APEX_SERVER_PASSWORD_FILE + APEX_SERVER_PASSWORD_FIELD   o bien: fichero JSON 0600
 *
 * Las conexiones (feed y callbacks) solo existen mientras hay suscripciones (mcp/idle-streams.ts).
 * Contesta también server/discover, initialize, tools y resources de la vista del plan (mcp/plan-app.ts) y del
 * workbench (mcp/workbench-app.ts).
 * Solo stdout lleva JSON-RPC; los avisos van a stderr.
 */

import { createInterface } from "node:readline"
import { daemonHome } from "../daemon/shared.js"
import { readServerPassword, rpcUrl, SERVER_USERNAME, type PasswordSource } from "../core/server-endpoint.js"
import { callbackTarget, createCallbackFeed, runSse } from "./feed.js"
import { createIdleStreams } from "./idle-streams.js"
import { createEvents, EVENT_EXTENSION, normalizeSources, PROTOCOL_VERSION, type RedactAnswer, type RedactRequest } from "./events-core.js"
import { lookupTurnVia } from "./opencode-io.js"
import { locationFromSessionBody } from "./session-location.js"
import {
  PLAN_REFRESH_TOOL,
  PLAN_RESOURCE_INFO,
  PLAN_TOOL,
  PLAN_TOOLS,
  PLAN_URI,
  planResource,
  planToolCall,
} from "./plan-app.js"
import {
  WORKBENCH_REFRESH_TOOL,
  WORKBENCH_RESOURCE_INFO,
  WORKBENCH_TOOL,
  WORKBENCH_TOOLS,
  WORKBENCH_URI,
  workbenchResource,
  workbenchToolCall,
} from "./workbench-app.js"

/** Métodos MCP que contesta este módulo (la vista del plan); el resto va a events.handle. */
const MCP_METHODS = new Set([
  "server/discover",
  "initialize",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "tools/call",
])
/** Capacidades anunciadas en los dos saludos: sin `tools`/`resources`, OpenCode no lista nada (tools=0). */
const CAPABILITIES = { tools: {}, resources: {}, extensions: { [EVENT_EXTENSION]: {} } }

const log = (message: string) => process.stderr.write(`[apex.events] ${message}\n`)
const send = (message: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)

/** Dónde está el password (referencia, no valor); se lee en cada conexión por si el servicio lo reescribe. */
function passwordSource(env: NodeJS.ProcessEnv = process.env): PasswordSource | null {
  if (env.APEX_SERVER_PASSWORD_ENV) return { kind: "env", env: env.APEX_SERVER_PASSWORD_ENV, shell: "" }
  if (env.APEX_SERVER_PASSWORD_FILE)
    return { kind: "file", file: env.APEX_SERVER_PASSWORD_FILE, field: env.APEX_SERVER_PASSWORD_FIELD ?? "password", shell: "" }
  return null
}

function authHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const password = readServerPassword(passwordSource(env), env)
  return password ? { authorization: `Basic ${Buffer.from(`${SERVER_USERNAME}:${password}`).toString("base64")}` } : {}
}

function startEventsServer(env: NodeJS.ProcessEnv = process.env) {
  const directory = env.APEX_DIRECTORY ?? ""
  const home = env.APEX_HOME && env.APEX_HOME.length > 0 ? env.APEX_HOME : daemonHome()
  const baseUrl = (env.APEX_SERVER_URL ?? "").trim().replace(/\/+$/, "")

  if (!directory) log("APEX_DIRECTORY is not set: no events will be served")

  const redact = async (events: readonly RedactRequest[]): Promise<RedactAnswer> => {
    if (!baseUrl) return { error: "no OpenCode server URL" }
    const response = await fetch(rpcUrl(baseUrl, "redact", directory), {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders(env) },
      body: JSON.stringify({ input: { events } }),
      signal: AbortSignal.timeout(15_000),
    })
    const text = await response.text()
    if (!response.ok) return { error: `redaction RPC HTTP ${response.status}` }
    try {
      // El RPC envuelve su salida en `output` (`{ output: { events } }`).
      const body = JSON.parse(text) as { output?: RedactAnswer } & RedactAnswer
      return body.output ?? body
    } catch {
      return { error: "redaction RPC answered something that is not JSON" }
    }
  }

  // Protocolo MCP de la vista del plan (initialize con resources, tools/list, resources/read, tools/call).
  const planCall = (params: Record<string, unknown>) => planToolCall(params, { baseUrl, directory, headers: authHeaders(env) })
  const workbenchCall = () => workbenchToolCall({ baseUrl, directory, headers: authHeaders(env) })
  const answerMcp = async (message: Record<string, unknown>) => {
    const id = message.id as string | number
    const params = (message.params && typeof message.params === "object" ? message.params : {}) as Record<string, unknown>
    // 2026-07-28 exige `resultType` en cada resultado (el SDK de OpenCode rechaza la lista sin él), como events-core.
    const ok = (result: object) => send({ id, result: { resultType: "complete", ...result } })
    // Discover, listas y resources/read son "cacheables" en 2026-07-28: ttlMs y cacheScope obligatorios. 0 = no cachear.
    const cacheable = (result: object) => ok({ ttlMs: 0, cacheScope: "private", ...result })
    try {
      switch (message.method) {
        // Era moderna (2026-07-28): OpenCode saluda con server/discover, no con initialize.
        case "server/discover":
          return cacheable({
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "apex", version: "2.1" } },
            supportedVersions: [PROTOCOL_VERSION],
            capabilities: CAPABILITIES,
          })
        case "initialize":
          return ok({ protocolVersion: "2025-11-25", capabilities: CAPABILITIES, serverInfo: { name: "apex", version: "2.1" } })
        case "tools/list":
          return cacheable({ tools: [...PLAN_TOOLS, ...WORKBENCH_TOOLS] })
        case "resources/list":
          return cacheable({ resources: [PLAN_RESOURCE_INFO, WORKBENCH_RESOURCE_INFO] })
        case "resources/templates/list":
          return cacheable({ resourceTemplates: [] })
        case "resources/read":
          if (params.uri === WORKBENCH_URI) return cacheable(workbenchResource())
          if (params.uri !== PLAN_URI) return send({ id, error: { code: -32002, message: `Resource not found: ${String(params.uri)}` } })
          return cacheable(planResource())
        case "tools/call":
          if (params.name === WORKBENCH_TOOL || params.name === WORKBENCH_REFRESH_TOOL) return ok(await workbenchCall())
          if (params.name !== PLAN_TOOL && params.name !== PLAN_REFRESH_TOOL)
            return send({ id, error: { code: -32602, message: `Unknown tool: ${String(params.name)}` } })
          return ok(await planCall(params))
        default:
          return send({ id, error: { code: -32601, message: `Method not found: ${String(message.method)}` } })
      }
    } catch (error) {
      log(`request ${String(message.method)} failed: ${String((error as Error)?.message ?? error)}`)
      send({ id, error: { code: -32603, message: "Internal error" } })
    }
  }

  // Sesión → location, para los eventos de sesión sin location (session.execution.*, session.usage.updated).
  const lookupSession = async (sessionID: string) => {
    if (!baseUrl) throw new Error("no OpenCode server URL")
    const response = await fetch(`${baseUrl}/api/session/${encodeURIComponent(sessionID)}`, {
      headers: authHeaders(env),
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`session lookup HTTP ${response.status}`)
    return locationFromSessionBody(await response.json())
  }

  const events = createEvents({
    directory,
    send,
    redact,
    log,
    epoch: String(Date.now()),
    ...(env.APEX_EVENT_SOURCES !== undefined ? { sources: normalizeSources(env.APEX_EVENT_SOURCES.split(",").filter(Boolean)) } : {}),
    lookupSession,
    lookupTurn: (sessionID) => lookupTurnVia({ baseUrl, sessionID, headers: authHeaders(env) }),
    // The daemon sends them later, through the SSE stream.
    openCallbacks: (after) => {
      return { after: callbacks.rewind(after), items: [] }
    },
    onStreamsChanged: (count) => idle.subscriptionsChanged(count),
  })

  // Sin suscripciones no hay conexiones: el feed y los callbacks se abren con la primera y se
  // cierran tras la gracia (mcp/idle-streams.ts). El punto de los callbacks sobrevive a esas paradas.
  const callbacks = createCallbackFeed({
    target: (after) => (directory ? callbackTarget(home, directory, after) : null),
    onCallback: (data) => events.ingestCallback(data),
    onHead: (seq) => events.callbacksHead(seq),
    log,
  })
  let loops: Promise<unknown> = Promise.resolve()
  const idle = createIdleStreams({
    start: (signal) => {
      const callbacksLoop = callbacks.start(signal)
      const feedLoop = runSse({
        connect: () => (baseUrl && directory ? { url: `${baseUrl}/api/event`, headers: authHeaders(env) } : null),
        onData: (raw) => events.ingestOpenCode(raw),
        onGap: () => events.markGap(),
        log,
        signal,
      })
      loops = Promise.allSettled([callbacksLoop, feedLoop])
    },
    // Lo ocurrido mientras no había conexiones no llega: el siguiente cursor lo ve como truncado.
    resumed: () => events.markGap(),
  })

  const lines = createInterface({ input: process.stdin })
  lines.on("line", (line) => {
    if (!line.trim()) return
    try {
      const message = JSON.parse(line) as Record<string, unknown>
      if (typeof message.method === "string" && message.id !== undefined && MCP_METHODS.has(message.method)) {
        void answerMcp(message)
        return
      }
      events.handle(message)
    } catch (error) {
      log(`message not understood: ${String((error as Error)?.message ?? error)}`)
    }
  })
  lines.on("close", () => {
    idle.close()
    events.close()
    void loops.then(() => process.exit(0))
  })
  return events
}

// Es un proceso: al cargarse arranca el servidor (las pruebas lo lanzan como proceso, no lo importan).
startEventsServer()

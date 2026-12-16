/**
 * Servidor MCP `apex` (stdio): OpenCode lo lanza como entrada `local` (endpoints.ts, mcpEntry)
 * y le habla por stdin/stdout. Sin puerto de red propio: se conecta él al servidor de OpenCode
 * (feed de eventos y RPC de redacción) y al daemon (callbacks).
 *
 * Entorno (lo pone mcpEntry; nunca el valor del password):
 *   APEX_DIRECTORY           proyecto cuyos eventos sirve
 *   APEX_HOME                carpeta del daemon (daemon.json con puerto y token)
 *   APEX_SERVER_URL          URL base del servidor de OpenCode
 *   APEX_SERVER_PASSWORD_ENV  o bien: variable que lo contiene
 *   APEX_SERVER_PASSWORD_FILE + APEX_SERVER_PASSWORD_FIELD   o bien: fichero JSON 0600
 *
 * Las conexiones (feed y callbacks) solo existen mientras hay suscripciones (mcp/idle-streams.ts).
 * Solo stdout lleva JSON-RPC; los avisos van a stderr.
 */

import { createInterface } from "node:readline"
import { daemonHome } from "../daemon/shared.js"
import { readServerPassword, rpcUrl, SERVER_USERNAME, type PasswordSource } from "../core/server-endpoint.js"
import { callbackCursor, callbackTarget, runSse } from "./feed.js"
import { createIdleStreams } from "./idle-streams.js"
import { createEvents, type RedactAnswer, type RedactRequest } from "./events-core.js"
import { locationFromSessionBody } from "./session-location.js"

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
    lookupSession,
    onStreamsChanged: (count) => idle.subscriptionsChanged(count),
  })

  // Sin suscripciones no hay conexiones: el feed y los callbacks se abren con la primera y se
  // cierran tras la gracia (mcp/idle-streams.ts). El cursor de callbacks sobrevive a los reinicios.
  const callbacks = callbackCursor()
  let loops: Promise<unknown> = Promise.resolve()
  const idle = createIdleStreams({
    start: (signal) => {
      const callbacksLoop = runSse({
        connect: () => (directory ? callbackTarget(home, directory, callbacks.after()) : null),
        onData: (data) => {
          if (!data || typeof data !== "object") return
          callbacks.observe(data)
          events.ingestCallback(data as Record<string, unknown>)
        },
        onGap: () => events.markGap(),
        log,
        signal,
      })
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
      events.handle(JSON.parse(line) as Record<string, unknown>)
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

/**
 * apex-daemon — un proceso por usuario que mantiene lo que el plugin no puede mantener
 * (OpenCode descarga los plugins tras 60 min sin actividad):
 *
 * - rutas propias en el túnel OpenTunnel del perfil `default`, el mismo que usa el acceso
 *   remoto de OpenCode (cada uno reclama sus rutas), con caducidad;
 * - el receptor de webhooks: verifica la firma o el token de cada uno y solo entonces
 *   llama en local a `events.ingest` (el password del servidor no sale de la máquina).
 *
 * Multiplataforma a propósito: sin systemd ni launchd. Lo lanza el plugin desacoplado con
 * el propio binario de OpenCode en modo bun (`BUN_BE_BUN=1`); un lockfile evita dos.
 *
 * - el servidor MCP Events (daemon/mcp.ts): lo que entra por `events.ingest` se publica
 *   como evento `apex.event` para los triggers `event` de las automations de OpenCode.
 *
 * Cuatro listeners en 127.0.0.1: control (token del daemon; nunca se publica), webhooks
 * (lo que apunta el túnel para webhooks y paneles), callbacks (solo /cb/<id>; lo único que
 * un túnel publica para callbacks, daemon/callbacks.ts) y MCP (token propio, puerto estable
 * entre arranques porque la config MCP de OpenCode lo apunta). Separarlos es lo que pide
 * OpenTunnel: lo que solo debe ser local, en un listener que nunca se enruta.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { join } from "node:path"
import { rpcUrl, tunnelDirectory } from "../core/server-endpoint.js"
import { MachinesDoor } from "./machines-door.js"
import {
  daemonPaths,
  emptyRegistry,
  randomRoute,
  randomToken,
  readPassword,
  validRouteName,
  type DaemonInfo,
  type McpInfo,
  type PanelEntry,
  type ProxyProtocol,
  type Registry,
  type ServerTarget,
  type TunnelEntry,
  type WebhookEntry,
  type WebhookProvider,
} from "./shared.js"
import { createEventsServer, type EventsServer } from "./mcp.js"
import { createBridge, type Bridge } from "./bridge.js"
import { BRIDGE_PREFIX } from "./bridge-id.js"
import { credRoute, CredProxies } from "./cred-proxy.js"
import { CredPages, credPagesRoute } from "./cred-pages.js"
import { CallbackError, CallbackStore, openStream, receiveCallback, type CallbackRecord } from "./callbacks.js"
import { isProtectedPort, registerProtectedPort } from "./ports.js"
import { panelPage, panelRpc, panelRpcPath, panelToken, PANEL_CSP, verifyPanelToken } from "./panel.js"
import { parseBody, slackChallenge, toIngest, verify, type Headers } from "./webhooks.js"
import { callRoomOpen, keepCallRoom, stopCall } from "./voice.js"
import { embedRequests } from "./embed.js"
import { workbenchRoute } from "./routes.js"

const VERSION = process.env.APEX_DAEMON_VERSION ?? "dev"
const paths = daemonPaths()
const IDLE_EXIT_MS = Number(process.env.APEX_DAEMON_IDLE_MINUTES ?? 10) * 60_000
const MAX_BODY = 1024 * 1024
const SWEEP_MS = Number(process.env.APEX_DAEMON_SWEEP_MS ?? 15_000)
const PROVIDERS: readonly WebhookProvider[] = ["github", "stripe", "slack", "hmac", "token"]

const log = (...parts: unknown[]) => console.log(new Date().toISOString(), ...parts)
/** Proxies de credenciales (en memoria: un reinicio del daemon los borra). */
const credProxies = new CredProxies((message) => log(message))
/** Páginas de un solo uso para credenciales desde el móvil (daemon/cred-pages.ts). Solo en memoria. */
const credPages = new CredPages()
/** Callbacks (daemon/callbacks.ts): en disco, por directorio. Se carga al arrancar. */
const callbacks = new CallbackStore(paths.home, () => Date.now(), (message) => log(message))

// ============================================================================
// Proceso único
// ============================================================================

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function acquireLock(): boolean {
  mkdirSync(paths.home, { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(paths.lock, "wx", 0o600)
      writeSync(fd, String(process.pid))
      closeSync(fd)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const owner = Number(readFileSync(paths.lock, "utf8").trim())
      if (Number.isInteger(owner) && owner > 0 && owner !== process.pid && alive(owner)) return false
      try {
        unlinkSync(paths.lock)
      } catch {
        // otro proceso ya lo limpió
      }
    }
  }
  return false
}

// ============================================================================
// Registro (0600, escritura atómica)
// ============================================================================

function writePrivate(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, data, { mode: 0o600 })
  renameSync(tmp, file)
  try {
    chmodSync(file, 0o600)
  } catch {
    // Windows: los permisos POSIX no aplican
  }
}

function loadRegistry(): Registry {
  try {
    const parsed = JSON.parse(readFileSync(paths.registry, "utf8"))
    return { ...emptyRegistry(), ...parsed }
  } catch {
    return emptyRegistry()
  }
}

const registry = loadRegistry()
const save = () => writePrivate(paths.registry, JSON.stringify(registry, null, 2))

// ============================================================================
// Servidor de OpenCode por proyecto: el daemon llama a events.ingest en local
// ============================================================================

async function ingest(directory: string, input: unknown): Promise<{ ok: boolean; status?: number; error?: string }> {
  const target = registry.servers[directory]
  if (!target) return { ok: false, error: "no OpenCode server known for this project yet (open it in OpenCode once)" }
  const password = readPassword(target)
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (password) headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  try {
    const response = await fetch(rpcUrl(target.baseUrl, "events.ingest", directory), {
      method: "POST",
      headers,
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(15_000),
    })
    if (response.ok) return { ok: true, status: response.status }
    return { ok: false, status: response.status, error: (await response.text()).slice(0, 300) }
  } catch (error) {
    return { ok: false, error: String((error as Error).message ?? error) }
  }
}

// ============================================================================
// Túnel (OpenTunnel SDK, perfil default compartido con OpenCode)
// ============================================================================

type Connection = Awaited<ReturnType<Awaited<ReturnType<typeof loadClient>>["tunnel"]["connect"]>>

async function loadClient() {
  const { create } = await import("@opentunnel/client")
  return create()
}

const tunnel = {
  client: null as Awaited<ReturnType<typeof loadClient>> | null,
  connection: null as Connection | null,
  hostname: null as string | null,
  state: "idle" as "idle" | "provisioning" | "connecting" | "connected" | "reconnecting" | "error",
  lastError: null as string | null,
  connectedAt: null as number | null,
  queue: Promise.resolve() as Promise<void>,
  retry: null as ReturnType<typeof setTimeout> | null,
  failures: 0,
}

let hooksPort = 0
let controlPort = 0
/** The provisioning door (machines/door): a child process, supervised here. Its tunnel route has the id DOOR_ID. */
const door = new MachinesDoor({ file: paths.machinesDoor, log: (message) => log(message) })
const DOOR_ID = "machines-door"
/** Listener de callbacks: solo /cb/<id>. Es el único que un túnel puede publicar para callbacks. */
let callbacksPort = 0
/** Listener de las páginas de credenciales: solo /c/<id>.<secreto>, y solo por la ruta de su página. */
let credPagesPort = 0

function routeTable(): Record<string, string | { target: string; proxyProtocol: ProxyProtocol }> {
  const routes: Record<string, string | { target: string; proxyProtocol: ProxyProtocol }> = {}
  for (const entry of registry.tunnels)
    routes[entry.route] = entry.proxyProtocol ? { target: entry.target, proxyProtocol: entry.proxyProtocol } : entry.target
  // Todos los webhooks comparten el listener de webhooks; el Host elige cuál.
  for (const hook of registry.webhooks) routes[hook.route] = `127.0.0.1:${hooksPort}`
  // Los paneles del plan también: su página y su proxy viven en el listener de webhooks.
  for (const panel of registry.panels) routes[panel.route] = `127.0.0.1:${hooksPort}`
  // Callbacks públicos: su ruta apunta al listener de callbacks, nunca al de control.
  for (const cb of callbacks.all()) if (cb.route) routes[cb.route] = `127.0.0.1:${callbacksPort}`
  // Cada página viva tiene su ruta (un host propio); no existe fuera de su vida.
  for (const route of credPages.routes()) routes[route] = `127.0.0.1:${credPagesPort}`
  return routes
}

/**
 * Hostname del túnel del dispositivo, leído del disco (`tunnel.json`, lo escribe el SDK cuando
 * el certificado está listo). No pasa por el SDK: mientras `connect` aprovisiona, sus
 * llamadas esperan y una petición de control se quedaría colgada.
 */
async function knownHostname(): Promise<string | null> {
  if (tunnel.hostname) return tunnel.hostname
  try {
    const stored = JSON.parse(readFileSync(join(tunnelDirectory(), "default", "tunnel.json"), "utf8")) as { hostname?: unknown }
    if (typeof stored.hostname === "string" && stored.hostname.length > 0) tunnel.hostname = stored.hostname
  } catch {
    // sin túnel todavía
  }
  return tunnel.hostname
}

function urlOf(route: string): string | null {
  return tunnel.hostname ? `https://${route}.${tunnel.hostname}` : null
}

/** Aplica el registro al túnel. Serializado: un connect/setRoutes cada vez. */
function syncRoutes(): Promise<void> {
  tunnel.queue = tunnel.queue.then(applyRoutes, applyRoutes)
  return tunnel.queue
}

async function applyRoutes(): Promise<void> {
  const routes = routeTable()
  const empty = Object.keys(routes).length === 0
  try {
    if (empty) {
      if (tunnel.connection) {
        const connection = tunnel.connection
        tunnel.connection = null
        await connection.close()
      }
      tunnel.state = "idle"
      return
    }
    if (tunnel.connection) {
      await tunnel.connection.setRoutes(routes)
      return
    }
    tunnel.client ??= await loadClient()
    // Sin identidad, connect crea el túnel del dispositivo (certificado: ~1 min).
    tunnel.state = (await knownHostname()) ? "connecting" : "provisioning"
    const connection = await tunnel.client.tunnel.connect({
      routes,
      onEvent: (event) => {
        if (event.type === "connected") {
          tunnel.state = "connected"
          tunnel.connectedAt = Date.now()
          tunnel.failures = 0
        } else if (event.type === "reconnecting" || event.type === "disconnected") {
          tunnel.state = "reconnecting"
          if (event.type === "disconnected") tunnel.lastError = event.reason
        } else if (event.type === "route-conflict") {
          tunnel.lastError = `route conflict: ${event.routes.join(", ")}`
        } else if (event.type === "stopped" && event.error) {
          tunnel.lastError = event.error
        }
      },
    })
    tunnel.connection = connection
    tunnel.hostname = connection.tunnel.hostname
    tunnel.state = "connected"
    tunnel.connectedAt = Date.now()
    tunnel.lastError = null
    void connection.closed.then(
      () => onTunnelStopped(connection, null),
      (error) => onTunnelStopped(connection, error),
    )
    // Rutas cambiadas mientras conectaba.
    const now = routeTable()
    if (JSON.stringify(now) !== JSON.stringify(routes)) await connection.setRoutes(now)
  } catch (error) {
    tunnel.state = "error"
    tunnel.lastError = String((error as Error).message ?? error)
    log("tunnel error:", tunnel.lastError)
    scheduleRetry()
  }
}

function onTunnelStopped(connection: Connection, error: unknown): void {
  if (tunnel.connection !== connection) return
  tunnel.connection = null
  tunnel.state = "error"
  tunnel.lastError = error ? String((error as Error).message ?? error) : "tunnel closed"
  log("tunnel stopped:", tunnel.lastError)
  scheduleRetry()
}

function scheduleRetry(): void {
  if (tunnel.retry || Object.keys(routeTable()).length === 0) return
  const delay = Math.min(1000 * 2 ** tunnel.failures, 60_000)
  tunnel.failures++
  tunnel.retry = setTimeout(() => {
    tunnel.retry = null
    void syncRoutes()
  }, delay)
}

// ============================================================================
// Altas, bajas y caducidad
// ============================================================================

function expiry(ttlMinutes: unknown): number | null {
  const ttl = Number(ttlMinutes)
  return Number.isFinite(ttl) && ttl > 0 ? Date.now() + ttl * 60_000 : null
}

function pickRoute(name: unknown): string {
  if (typeof name === "string" && name.length > 0) {
    const route = name.toLowerCase()
    if (!validRouteName(route)) throw new HttpError(400, `invalid route name "${name}" (lowercase letters, digits, dashes)`)
    if (route in routeTable()) throw new HttpError(409, `route "${route}" already in use`)
    return route
  }
  return randomRoute()
}

/** Nunca publicar el servidor de OpenCode: para eso está su acceso remoto (con password). */
function assertNotServerPort(host: string, port: number): void {
  for (const target of Object.values(registry.servers)) {
    try {
      const url = new URL(target.baseUrl)
      const local = ["127.0.0.1", "localhost", "[::1]", "0.0.0.0"].includes(url.hostname)
      if (local && ["127.0.0.1", "localhost", "::1"].includes(host) && Number(url.port) === port)
        throw new HttpError(400, "that is the OpenCode server port: use OpenCode remote access (opencode service set remote true)")
    } catch (error) {
      if (error instanceof HttpError) throw error
    }
  }
}

function removeTunnel(id: string): boolean {
  const before = registry.tunnels.length
  registry.tunnels = registry.tunnels.filter((entry) => entry.id !== id && entry.route !== id)
  return registry.tunnels.length !== before
}

function removeWebhook(hook: WebhookEntry): void {
  registry.webhooks = registry.webhooks.filter((entry) => entry.id !== hook.id)
  try {
    unlinkSync(hook.secretFile)
  } catch {
    // ya no estaba
  }
}

function removePanel(panel: PanelEntry): void {
  registry.panels = registry.panels.filter((entry) => entry.id !== panel.id)
}

let idleSince: number | null = null
/** Última petición de control: el plugin cargado hace ping para que el servidor MCP siga vivo. */
let lastControlAt = Date.now()

function sweep(): void {
  const now = Date.now()
  let changed = false
  for (const entry of [...registry.tunnels]) {
    if (entry.expiresAt !== null && entry.expiresAt <= now) {
      log(`expired tunnel ${entry.route}`)
      changed = removeTunnel(entry.id) || changed
    }
  }
  for (const hook of [...registry.webhooks]) {
    if (hook.expiresAt !== null && hook.expiresAt <= now) {
      log(`expired webhook ${hook.name}`)
      removeWebhook(hook)
      changed = true
    }
  }
  for (const panel of [...registry.panels]) {
    if (panel.expiresAt !== null && panel.expiresAt <= now) {
      log(`expired panel ${panel.id}`)
      removePanel(panel)
      changed = true
    }
  }
  if (changed) {
    save()
    void syncRoutes()
  }
  // OpenCode Web with the call in a bar (voice.call.web.url and .port): its port stays open, or is tried again.
  void keepCallRoom()
  // Mensajes de callbacks sin leer y caducados (7 días por defecto).
  callbacks.sweep(now)
  // Los proxies de credenciales caducados fuera; los vivos mantienen el daemon despierto.
  credProxies.sweep(now)
  // Páginas caducadas fuera: su ruta del túnel desaparece con ellas.
  if (credPages.sweep() > 0) void syncRoutes()
  // A location of OpenCode that has the apex bridge loaded holds an HTTP stream: while one is open, there is something to keep.
  const bridgeBusy = (bridge?.connections() ?? 0) > 0 || (bridge?.streams() ?? 0) > 0
  const empty =
    !bridgeBusy &&
    registry.tunnels.length === 0 &&
    registry.webhooks.length === 0 &&
    registry.panels.length === 0 &&
    !door.running() &&
    callbacks.count() === 0 &&
    !callRoomOpen() &&
    // A first embeddings run installs and downloads for minutes, also after its client gave up.
    embedRequests() === 0 &&
    callbacks.streams() === 0 &&
    credProxies.count() === 0 &&
    credPages.count() === 0 &&
    (events?.streams() ?? 0) === 0
  idleSince = empty ? (idleSince ?? now) : null
  // Inactivo de verdad: nada que mantener y nadie (plugin ni cliente MCP) ha llamado últimamente.
  const quiet = Math.max(idleSince ?? now, lastControlAt, events?.lastRequestAt() ?? 0, bridge?.lastRequestAt() ?? 0)
  if (idleSince !== null && now - quiet >= IDLE_EXIT_MS) {
    log("idle: nothing to keep, exiting")
    void shutdown(0)
  }
}

// ============================================================================
// HTTP
// ============================================================================

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new HttpError(413, "body too large"))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on("end", () => resolve(Buffer.concat(chunks)))
    request.on("error", reject)
  })
}

function send(response: ServerResponse, status: number, body: unknown, type = "application/json"): void {
  if (response.headersSent) return
  const text = typeof body === "string" ? body : JSON.stringify(body)
  response.writeHead(status, { "content-type": type, "cache-control": "no-store" })
  response.end(text)
}

function lowerHeaders(request: IncomingMessage): Headers {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(request.headers)) {
    if (typeof value === "string") out[key.toLowerCase()] = value
    else if (Array.isArray(value)) out[key.toLowerCase()] = value.join(", ")
  }
  return out
}

/** Lo que ve el plugin de un webhook: nunca el secreto, solo su fichero. */
function publicHook(hook: WebhookEntry) {
  const { secret: _secret, ...rest } = hook
  return { ...rest, url: urlOf(hook.route) }
}

function publicTunnel(entry: TunnelEntry) {
  return { ...entry, url: urlOf(entry.route) }
}

/**
 * URL del panel: pública (su ruta del túnel) si el túnel está arriba, y siempre la local
 * (127.0.0.1, el mismo listener). El token de la URL es lo que autentica, no el Host.
 */
function panelUrls(entry: PanelEntry) {
  const path = `/panel/${panelToken(entry.secret, entry.id, entry.expiresAt)}`
  return {
    url: tunnel.hostname ? `https://${entry.route}.${tunnel.hostname}${path}` : null,
    localUrl: `http://127.0.0.1:${hooksPort}${path}`,
  }
}

/** Lo que ve el plugin de un panel: sin el secreto del token (la URL ya lo lleva). */
function publicPanel(entry: PanelEntry) {
  const { secret: _secret, ...rest } = entry
  return { ...rest, ...panelUrls(entry) }
}

function tunnelStatus() {
  return {
    state: tunnel.state,
    hostname: tunnel.hostname,
    lastError: tunnel.lastError,
    connectedAt: tunnel.connectedAt,
    routes: Object.keys(routeTable()).length,
  }
}

function owned(body: Record<string, unknown>) {
  const directory = typeof body.directory === "string" ? body.directory : ""
  if (!directory) throw new HttpError(400, "directory is required")
  return {
    directory,
    sessionID: typeof body.sessionID === "string" ? body.sessionID : null,
    createdAt: Date.now(),
    expiresAt: expiry(body.ttlMinutes),
  }
}

function newId(prefix: string): string {
  return `${prefix}_${randomToken(6)}`
}

/** URL local de un callback (solo 127.0.0.1: el listener de callbacks). */
function localCallbackUrl(id: string): string {
  return `http://127.0.0.1:${callbacksPort}/cb/${id}`
}

/** URL pública (su ruta del túnel) si el callback es público y el túnel conoce su nombre. */
function publicCallbackUrl(cb: CallbackRecord): string | undefined {
  return cb.route && tunnel.hostname ? `https://${cb.route}.${tunnel.hostname}/cb/${cb.id}` : undefined
}

function callbackInfo(cb: CallbackRecord) {
  return {
    id: cb.id,
    name: cb.name,
    verify: cb.verify,
    url: localCallbackUrl(cb.id),
    publicUrl: publicCallbackUrl(cb),
    pending: callbacks.pendingCount(cb.id),
    dropped: cb.dropped,
    createdAt: cb.createdAt,
  }
}

/**
 * API de callbacks (control, Bearer). Todo va por directorio: en GET y DELETE en la query,
 * en POST en el cuerpo. Devuelve false si la ruta no es de callbacks.
 */
async function callbackApi(
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  url: URL,
  body: Record<string, unknown>,
): Promise<boolean> {
  const path = url.pathname
  const dirOf = (): string => {
    const directory = method === "POST" ? body.directory : url.searchParams.get("directory")
    if (typeof directory !== "string" || directory.length === 0) throw new HttpError(400, "directory is required")
    return directory
  }

  if (path === "/v1/callbacks/stream" && method === "GET") {
    openStream(request, response, callbacks, dirOf(), url.searchParams.get("after"))
    return true
  }
  if (path === "/v1/callbacks/messages" && method === "GET") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 20) || 20, 1), 100)
    const messages = callbacks.messages(dirOf(), {
      callback: url.searchParams.get("callback") || undefined,
      messageID: url.searchParams.get("messageID") || undefined,
      limit,
    })
    send(response, 200, { messages })
    return true
  }
  if (path === "/v1/callbacks/ack" && method === "POST") {
    const ids = body.messageIDs
    if (!Array.isArray(ids) || ids.length > 1000 || ids.some((id) => typeof id !== "string"))
      throw new HttpError(400, "messageIDs: an array of up to 1000 message ids")
    send(response, 200, { acked: callbacks.ack(dirOf(), ids as string[]) })
    return true
  }
  if (path === "/v1/callbacks" && method === "POST") {
    const cb = callbacks.create({ ...body, directory: dirOf() }, () => pickRoute(undefined))
    if (cb.route) void syncRoutes()
    await knownHostname()
    send(response, 201, {
      id: cb.id,
      name: cb.name,
      url: localCallbackUrl(cb.id),
      publicUrl: publicCallbackUrl(cb),
      secretFile: cb.secretFile,
      verify: cb.verify,
      tokenIn: cb.tokenIn,
    })
    return true
  }
  if (path === "/v1/callbacks" && method === "GET") {
    const directory = dirOf()
    await knownHostname()
    send(response, 200, { callbacks: callbacks.list(directory).map(callbackInfo) })
    return true
  }
  if (path.startsWith("/v1/callbacks/") && method === "DELETE") {
    const cb = callbacks.find(dirOf(), decodeURIComponent(path.slice("/v1/callbacks/".length)))
    if (!cb) {
      send(response, 200, { deleted: false })
      return true
    }
    callbacks.remove(cb)
    if (cb.route) void syncRoutes()
    send(response, 200, { deleted: true })
    return true
  }
  return false
}

/** Control de las páginas de credenciales (core/cred-pages-client.ts): la lógica está en daemon/cred-pages.ts. */
async function credPagesControl(response: ServerResponse, method: string, pathname: string, body: Record<string, unknown>): Promise<void> {
  const reply = await credPagesRoute(
    credPages,
    {
      hostname: async () => {
        await knownHostname()
        return tunnel.hostname
      },
      pickRoute: () => pickRoute(undefined),
      sync: syncRoutes,
      connected: () => tunnel.connection !== null,
    },
    method,
    pathname,
    body,
  )
  send(response, reply.status, reply.body)
}

async function control(request: IncomingMessage, response: ServerResponse, token: string): Promise<void> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const method = request.method ?? "GET"
  const auth = request.headers.authorization ?? ""

  if (auth !== `Bearer ${token}`) return send(response, 401, { error: "unauthorized" })
  lastControlAt = Date.now()
  const body = method === "POST" ? (parseBody(await readBody(request), "application/json") as Record<string, unknown>) : {}
  const [, , kind, id] = url.pathname.split("/")

  if (url.pathname === "/v1/health") return send(response, 200, { ok: true, version: VERSION, pid: process.pid, startedAt: info.startedAt })

  if (url.pathname === "/v1/state") {
    await knownHostname()
    return send(response, 200, {
      version: VERSION,
      pid: process.pid,
      startedAt: info.startedAt,
      ports: { control: controlPort, hooks: hooksPort, callbacks: callbacksPort, credPages: credPagesPort, mcp: mcp?.port ?? null },
      mcp: { streams: events?.streams() ?? 0, error: mcpError },
      bridge: bridge ? { ...bridge.stats(), ready: true } : { ready: false },
      callbacks: { count: callbacks.count(), streams: callbacks.streams() },
      proxies: credProxies.count(),
      credPages: credPages.count(),
      tunnel: tunnelStatus(),
      tunnels: registry.tunnels.map(publicTunnel),
      webhooks: registry.webhooks.map(publicHook),
      panels: registry.panels.map(publicPanel),
      servers: Object.keys(registry.servers),
    })
  }

  if (url.pathname === "/v1/server" && method === "POST") {
    const directory = String(body.directory ?? "")
    const target = body.target as ServerTarget | undefined
    if (!directory || !target?.baseUrl) throw new HttpError(400, "directory and target.baseUrl are required")
    const next = { baseUrl: target.baseUrl, password: target.password ?? null }
    const known = registry.servers[directory]
    // Every plugin load and tool call says where its server is: write the registry only when it changed.
    if (!known || known.baseUrl !== next.baseUrl || JSON.stringify(known.password) !== JSON.stringify(next.password)) {
      registry.servers[directory] = { ...next, updatedAt: Date.now() }
      save()
    } else registry.servers[directory] = { ...known, updatedAt: Date.now() }
    return send(response, 200, { ok: true })
  }

  // El plugin registra el servidor MCP en OpenCode con esto (URL por proyecto + token).
  if (url.pathname === "/v1/mcp" && method === "GET") {
    if (!mcp) throw new HttpError(503, mcpError ?? "MCP server not running")
    return send(response, 200, { port: mcp.port, token: mcp.token, bridge: bridge !== null })
  }

  // events.ingest aceptado en un proyecto → a sus streams MCP (triggers de automations).
  if (url.pathname === "/v1/events" && method === "POST") {
    const directory = typeof body.directory === "string" ? body.directory : ""
    const event = (body.event ?? {}) as Record<string, unknown>
    if (!directory || typeof event.id !== "string" || typeof event.source !== "string" || !event.payload || typeof event.payload !== "object")
      throw new HttpError(400, "directory and event {id, source, payload} are required")
    if (!events) throw new HttpError(503, mcpError ?? "MCP server not running")
    events.publish(directory, {
      id: event.id,
      source: event.source,
      type: typeof event.type === "string" ? event.type : null,
      payload: event.payload as Record<string, unknown>,
    })
    return send(response, 202, { ok: true, streams: events.streams() })
  }

  if (url.pathname.startsWith("/v1/machines-door")) return machinesDoorControl(response, method, url.pathname, body)

  if (url.pathname === "/v1/shutdown" && method === "POST") {
    send(response, 200, { ok: true })
    setTimeout(() => void shutdown(0), 50)
    return
  }

  // Páginas de credenciales del móvil: el plugin crea, verifica y cierra; la página se sirve por el listener.
  if (url.pathname === "/v1/credpages" || url.pathname.startsWith("/v1/credpages/")) {
    await credPagesControl(response, method, url.pathname, body)
    return
  }

  // Credenciales: secreto y permiso en una llamada; nada que amplíe un permiso (ver cred-proxy.ts).
  if (url.pathname.startsWith("/v1/cred/")) {
    const reply = await credRoute(credProxies, method, url.pathname, url.searchParams, body)
    return send(response, reply.status, reply.body)
  }

  if (url.pathname.startsWith("/v1/callbacks")) {
    if (await callbackApi(request, response, method, url, body)) return
  }

  if (kind === "tunnels") {
    if (method === "POST" && !id) {
      const port = Number(body.port)
      if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new HttpError(400, "port must be 1-65535")
      if (port === controlPort) throw new HttpError(400, "that port is the apex daemon's control port")
      // Listeners del daemon, páginas y proxies de credenciales: registrados, nunca se publican.
      if (isProtectedPort(port))
        throw new HttpError(400, "that port is an apex daemon listener, page or credential proxy: those are never published")
      const host = typeof body.host === "string" && body.host.length > 0 ? body.host : "127.0.0.1"
      assertNotServerPort(host, port)
      const proxyProtocol = body.proxyProtocol === "v1" || body.proxyProtocol === "v2" ? body.proxyProtocol : undefined
      const entry: TunnelEntry = {
        kind: "tunnel",
        id: newId("tun"),
        ...owned(body),
        route: pickRoute(body.name),
        target: `${host}:${port}`,
        ...(proxyProtocol ? { proxyProtocol } : {}),
      }
      registry.tunnels.push(entry)
      save()
      void syncRoutes()
      await knownHostname()
      return send(response, 201, { ...publicTunnel(entry), tunnel: tunnelStatus() })
    }
    if (method === "DELETE" && id) {
      const removed = removeTunnel(id)
      save()
      void syncRoutes()
      return send(response, removed ? 200 : 404, { removed })
    }
  }

  if (kind === "webhooks") {
    if (method === "POST" && !id) {
      const provider = String(body.provider ?? "") as WebhookProvider
      if (!PROVIDERS.includes(provider)) throw new HttpError(400, `provider must be one of ${PROVIDERS.join(", ")}`)
      const name = String(body.name ?? "")
      if (!/^[\w.-]{1,64}$/.test(name)) throw new HttpError(400, "name: 1-64 letters, digits, dot, dash, underscore")
      if (registry.webhooks.some((hook) => hook.name === name)) throw new HttpError(409, `webhook "${name}" already exists`)
      const given = typeof body.secret === "string" && body.secret.length > 0 ? body.secret : null
      if (!given && (provider === "stripe" || provider === "slack"))
        throw new HttpError(400, `${provider} signs with a secret it gives you: pass it as secret`)
      const secret = given ?? randomToken(32)
      const hookId = newId("hook")
      mkdirSync(join(paths.home, "secrets"), { recursive: true, mode: 0o700 })
      const secretFile = join(paths.home, "secrets", `${hookId}.secret`)
      writePrivate(secretFile, secret)
      const route = pickRoute(undefined)
      const hook: WebhookEntry = {
        kind: "webhook",
        id: hookId,
        ...owned(body),
        name,
        provider,
        secret,
        secretFile,
        ...(typeof body.header === "string" ? { header: body.header.toLowerCase() } : {}),
        ...(body.encoding === "base64" ? { encoding: "base64" as const } : {}),
        source: typeof body.source === "string" && body.source.length > 0 ? body.source : provider,
        route,
        stats: { ok: 0, rejected: 0, failed: 0, lastAt: null, lastError: null },
      }
      registry.webhooks.push(hook)
      save()
      void syncRoutes()
      await knownHostname()
      return send(response, 201, { ...publicHook(hook), tunnel: tunnelStatus() })
    }
    if (method === "DELETE" && id) {
      const hook = registry.webhooks.find((entry) => entry.id === id || entry.name === id)
      if (!hook) return send(response, 404, { removed: false })
      removeWebhook(hook)
      save()
      void syncRoutes()
      return send(response, 200, { removed: true })
    }
  }

  // Un panel por sesión: si ya hay uno vivo para ella, se reutiliza (misma URL).
  if (kind === "panels" && method === "POST" && !id) {
    const sessionID = typeof body.sessionID === "string" && body.sessionID.length > 0 ? body.sessionID : null
    if (!sessionID) throw new HttpError(400, "sessionID is required")
    const base = owned(body)
    const live = registry.panels.find(
      (entry) => entry.directory === base.directory && entry.sessionID === sessionID && (entry.expiresAt === null || entry.expiresAt > Date.now()),
    )
    let entry = live
    if (!entry) {
      entry = { kind: "panel", id: newId("pan"), ...base, sessionID, route: pickRoute(undefined), secret: randomToken(32) }
      registry.panels.push(entry)
      save()
      void syncRoutes()
    }
    await knownHostname()
    return send(response, live ? 200 : 201, { ...publicPanel(entry), tunnel: tunnelStatus() })
  }

  // Workbench lanes (daemon/routes.ts) own their prefixes; phase 0 owns none, so this falls through to the 404.
  const routed = await workbenchRoute(method, url.pathname, body)
  if (routed) return send(response, routed.status, routed.body)

  return send(response, 404, { error: `no route ${method} ${url.pathname}` })
}

/**
 * Panel del plan: GET /panel/<token> (la página) y POST /panel/<token>/rpc/<ns>/<método>
 * (proxy al servidor de OpenCode del proyecto, con su password). El token es lo que
 * autentica; cualquier fallo responde 404 para no dar pistas.
 */
async function panel(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
  const parts = url.pathname.split("/") // ["", "panel", <token>, ...]
  const token = parts[2] ?? ""
  const entry = registry.panels.find((candidate) => candidate.id === token.split(".")[0])
  const live = entry !== undefined && (entry.expiresAt === null || entry.expiresAt > Date.now())
  if (!entry || !live || !verifyPanelToken(entry.secret, token).ok) return send(response, 404, { error: "not found" })

  if (parts.length === 3 || (parts.length === 4 && parts[3] === "")) {
    if (request.method !== "GET") return send(response, 405, { error: "GET only" })
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": PANEL_CSP,
    })
    response.end(panelPage(token))
    return
  }

  // /panel/<token>/rpc/<ns>/<método>: solo la lista blanca; el input lo fija el daemon.
  if (parts.length === 6 && parts[3] === "rpc") {
    if (request.method !== "POST") return send(response, 405, { error: "POST only" })
    const ns = parts[4]!
    const method = parts[5]!
    const input = panelRpc(ns, method)
    if (!input) return send(response, 403, { error: `${ns}/${method} is not available in the panel` })
    await readBody(request) // el cuerpo del navegador no se reenvía
    const server = registry.servers[entry.directory]
    if (!server || !entry.sessionID) return send(response, 503, { error: "no OpenCode server known for this project yet" })
    const password = readPassword(server)
    const headers: Record<string, string> = { "content-type": "application/json" }
    if (password) headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
    try {
      const upstream = await fetch(`${server.baseUrl.replace(/\/+$/, "")}${panelRpcPath(ns, method, entry.directory)}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input: input(entry.sessionID) }),
        signal: AbortSignal.timeout(15_000),
      })
      return send(response, upstream.status, await upstream.text())
    } catch (error) {
      return send(response, 502, { error: String((error as Error).message ?? error) })
    }
  }

  return send(response, 404, { error: "not found" })
}

/** Webhooks: el Host (lo elige el visitante) solo SELECCIONA el webhook; la firma decide. */
async function hooks(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "https://webhook.invalid")
  // Por ruta, antes que el Host: el panel se abre también por la URL local (127.0.0.1).
  if (url.pathname === "/panel" || url.pathname.startsWith("/panel/")) return panel(request, response, url)
  const route = (request.headers.host ?? "").split(":")[0]!.split(".")[0]!.toLowerCase()
  const hook = registry.webhooks.find((entry) => entry.route === route)
  if (!hook) return send(response, 404, { error: "unknown webhook" })
  if (request.method !== "POST") return send(response, 405, { error: "POST only" })
  const body = await readBody(request)
  const headers = lowerHeaders(request)
  const verdict = verify(hook, headers, body, url)
  hook.stats.lastAt = Date.now()
  if (!verdict.ok) {
    hook.stats.rejected++
    hook.stats.lastError = verdict.reason ?? "rejected"
    save()
    return send(response, 401, { error: "invalid signature" })
  }
  const payload = parseBody(body, headers["content-type"])
  const challenge = slackChallenge(hook, payload)
  if (challenge !== null) return send(response, 200, challenge, "text/plain")
  const result = await ingest(hook.directory, toIngest(hook, headers, payload))
  if (result.ok) {
    hook.stats.ok++
    hook.stats.lastError = null
  } else {
    hook.stats.failed++
    hook.stats.lastError = result.error ?? `ingest ${result.status}`
  }
  save()
  // 503: el emisor reintenta (Stripe, Slack); el agente no se entera si OpenCode no está.
  return send(response, result.ok ? 202 : 503, result.ok ? { ok: true } : { ok: false })
}

function wrap(handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>) {
  return (request: IncomingMessage, response: ServerResponse) => {
    handler(request, response).catch((error) => {
      const status = error instanceof HttpError || error instanceof CallbackError ? error.status : 500
      if (status === 500) log("request error:", error)
      send(response, status, { error: String((error as Error).message ?? error) })
    })
  }
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port))
  })
}

// ============================================================================
// Arranque y parada
// ============================================================================

let info: DaemonInfo
let controlServer: Server
let hooksServer: Server
let callbacksServer: Server
let credPagesServer: Server
let sweeper: ReturnType<typeof setInterval>
let closing = false
let mcp: McpInfo | null = null
let mcpServer: ReturnType<typeof Bun.serve> | null = null
let events: EventsServer | null = null
let bridge: Bridge | null = null
let mcpError: string | null = null

/** The bridge's root secret: made once (0600, `wx`, so two starts cannot disagree) and read from then on. */
function bridgeKey(): string {
  const read = (): string | null => {
    try {
      const key = (JSON.parse(readFileSync(paths.bridge, "utf8")) as { key?: unknown }).key
      return typeof key === "string" && key.length >= 32 ? key : null
    } catch {
      return null
    }
  }
  const known = read()
  if (known) return known
  try {
    writeFileSync(paths.bridge, JSON.stringify({ key: randomToken(32) }), { mode: 0o600, flag: "wx" })
  } catch {
    // another start made it first, or the file is damaged: read decides below
  }
  const made = read()
  if (made) return made
  const key = randomToken(32)
  writePrivate(paths.bridge, JSON.stringify({ key }))
  return key
}

/** Basic auth for one OpenCode server: the newest registered target with that address (the password is read on every call). */
function serverHeaders(server: string): Record<string, string> {
  const wanted = server.replace(/\/+$/, "")
  const target = Object.values(registry.servers)
    .filter((entry) => entry.baseUrl.replace(/\/+$/, "") === wanted)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  const password = target ? readPassword(target) : null
  return password ? { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } : {}
}

/**
 * Servidor MCP Events. Puerto y token se reutilizan (mcp.json) para que la entrada MCP que
 * el plugin dio a OpenCode siga valiendo tras reiniciar el daemon; si el puerto está
 * ocupado se toma otro y el plugin lo vuelve a registrar al cargar.
 */
function startMcp(): void {
  let stored: Partial<McpInfo> = {}
  try {
    stored = JSON.parse(readFileSync(paths.mcp, "utf8")) as Partial<McpInfo>
  } catch {
    // primera vez
  }
  const token = typeof stored.token === "string" && stored.token.length >= 32 ? stored.token : randomToken(24)
  events = createEventsServer({ version: VERSION, token })
  try {
    bridge = createBridge({
      version: VERSION,
      key: bridgeKey(),
      callbacks,
      headersFor: serverHeaders,
      log: (message) => log(`bridge: ${message}`),
      ...(process.env.APEX_BRIDGE_GRACE_MS ? { graceMs: Number(process.env.APEX_BRIDGE_GRACE_MS) } : {}),
      ...(process.env.APEX_BRIDGE_HEARTBEAT_MS ? { heartbeatMs: Number(process.env.APEX_BRIDGE_HEARTBEAT_MS) } : {}),
    })
  } catch (error) {
    bridge = null
    log(`bridge: not started: ${String((error as Error).message ?? error)}`)
  }
  const serve = (port: number) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      // Los streams de eventos son largos; los heartbeats los mantienen, no un timeout de inactividad.
      idleTimeout: 0,
      fetch: (request) => {
        // The one `apex` bridge for every project (daemon/bridge.ts) has its own prefix and its own per-project secret.
        if (new URL(request.url).pathname.startsWith(BRIDGE_PREFIX))
          return bridge ? bridge.fetch(request) : Response.json({ error: "bridge not running" }, { status: 503 })
        return events!.fetch(request)
      },
    })
  const preferred = Number.isInteger(stored.port) && stored.port! > 0 ? stored.port! : 0
  try {
    try {
      mcpServer = serve(preferred)
    } catch (error) {
      if (preferred === 0) throw error
      log(`mcp: port ${preferred} busy, taking another`)
      mcpServer = serve(0)
    }
    mcp = { port: mcpServer.port!, token }
    registerProtectedPort(mcp.port, "mcp events")
    writePrivate(paths.mcp, JSON.stringify(mcp))
  } catch (error) {
    mcpError = `MCP server failed: ${String((error as Error).message ?? error)}`
    log(mcpError)
  }
}

/**
 * The tunnel's target for the door: the address the door listens on, with its port. A wildcard listens on every address,
 * so the tunnel dials loopback then; a specific address is dialled as it is (an IPv6 one in brackets).
 */
function doorTarget(port: number): string {
  const host = door.listenHost()
  const reach = host === "0.0.0.0" || host === "::" || host === "" ? "127.0.0.1" : host
  return reach.includes(":") ? `[${reach}]:${port}` : `${reach}:${port}`
}

/** The door's tunnel route (its target is the door's port), kept in the registry while the door is on. */
function publishDoor(route: string | undefined, port: number | null) {
  registry.tunnels = registry.tunnels.filter((entry) => entry.id !== DOOR_ID)
  if (route && port !== null) {
    registry.tunnels.push({
      kind: "tunnel",
      id: DOOR_ID,
      directory: "",
      sessionID: null,
      createdAt: Date.now(),
      expiresAt: null,
      route,
      target: doorTarget(port),
    })
  }
  save()
  void syncRoutes()
}

/** /v1/machines-door: status, start (body: { payload, publish }), stop, rotate (body: { token }). Control token only. */
async function machinesDoorControl(response: ServerResponse, method: string, pathname: string, body: Record<string, unknown>) {
  if (method === "GET" && pathname === "/v1/machines-door") return send(response, 200, { ...door.status(), tunnel: tunnelStatus() })
  if (method === "POST" && pathname === "/v1/machines-door/stop") {
    const status = await door.stop()
    publishDoor(undefined, null)
    return send(response, 200, { ...status, tunnel: tunnelStatus() })
  }
  if (method === "POST" && pathname === "/v1/machines-door/rotate") {
    if (typeof body.token !== "string" || body.token.length < 32) return send(response, 400, { error: "a token of at least 32 characters is required" })
    try {
      return send(response, 200, { ...(await door.rotate(body.token)), tunnel: tunnelStatus() })
    } catch (error) {
      return send(response, 409, { error: (error as Error).message })
    }
  }
  if (method === "POST" && pathname === "/v1/machines-door/start") {
    const payload = body.payload as Record<string, unknown> | undefined
    if (!payload || typeof payload !== "object") return send(response, 400, { error: "payload is required" })
    const policy = payload.policy as { open?: unknown } | undefined
    if (typeof payload.token !== "string" && policy?.open !== true) return send(response, 400, { error: "a token is required, or open" })
    if (typeof payload.token === "string" && payload.token.length < 32) return send(response, 400, { error: "a token of at least 32 characters is required" })
    if (typeof payload.logFile !== "string" || typeof payload.stateDir !== "string") return send(response, 400, { error: "logFile and stateDir are required" })
    const publish = body.publish !== false
    const route = publish ? pickRoute(undefined) : undefined
    let publicUrl = typeof payload.publicUrl === "string" && payload.publicUrl.length > 0 ? payload.publicUrl : undefined
    if (!publicUrl && route) {
      const hostname = await knownHostname()
      if (!hostname) return send(response, 409, { error: "the tunnel has no hostname yet; try again in a moment" })
      publicUrl = `https://${route}.${hostname}`
    }
    if (!publicUrl) return send(response, 400, { error: "publicUrl is required when the door is not published" })
    try {
      await door.start({ payload: { ...payload, publicUrl }, ...(route ? { route } : {}) })
    } catch (error) {
      return send(response, 502, { error: (error as Error).message })
    }
    publishDoor(route, door.currentPort())
    return send(response, 200, { ...door.status(), publicUrl, tunnel: tunnelStatus() })
  }
  return send(response, 404, { error: "not found" })
}

async function shutdown(code: number): Promise<never> {
  if (!closing) {
    closing = true
    log("shutting down")
    clearInterval(sweeper)
    credProxies.closeAll()
    credPages.closeAll()
    door.halt()
    try {
      await tunnel.connection?.close()
      await tunnel.client?.dispose()
    } catch {
      // nada que hacer
    }
    controlServer?.close()
    hooksServer?.close()
    callbacksServer?.close()
    credPagesServer?.close()
    await events?.close().catch(() => undefined)
    await bridge?.close().catch(() => undefined)
    mcpServer?.stop(true)
    stopCall()
    save()
    for (const file of [paths.info, paths.lock]) {
      try {
        if (file === paths.info && existsSync(file) && JSON.parse(readFileSync(file, "utf8")).pid !== process.pid) continue
        unlinkSync(file)
      } catch {
        // ya no estaba
      }
    }
  }
  process.exit(code)
}

async function main(): Promise<void> {
  if (!acquireLock()) {
    log("another apex daemon is running")
    process.exit(0)
  }
  const token = randomToken(24)
  controlServer = createServer(wrap((request, response) => control(request, response, token)))
  hooksServer = createServer(wrap(hooks))
  // Solo /cb/<id>. Sin registrar como protegido: es el puerto que un túnel puede publicar.
  callbacksServer = createServer((request, response) => {
    receiveCallback(callbacks, request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  callbacks.load()
  controlPort = await listen(controlServer)
  hooksPort = await listen(hooksServer)
  callbacksPort = await listen(callbacksServer)
  // Páginas de credenciales: solo /c/<id>.<secreto>, por la ruta de cada página. Protegido: nunca se publica otro puerto.
  credPagesServer = createServer((request, response) => {
    credPages.handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  credPagesPort = await listen(credPagesServer)
  registerProtectedPort(credPagesPort, "credential pages")
  registerProtectedPort(controlPort, "control")
  registerProtectedPort(hooksPort, "webhooks and panels")
  startMcp()
  info = { pid: process.pid, port: controlPort, token, version: VERSION, startedAt: Date.now() }
  writePrivate(paths.info, JSON.stringify(info))
  save()
  // The door comes back on its port when it was on before the daemon restarted.
  await door.restore()
  if (door.status().route && door.currentPort() !== null) publishDoor(door.status().route!, door.currentPort())
  log(
    `apex daemon ${VERSION} pid ${process.pid} · control 127.0.0.1:${controlPort} · hooks 127.0.0.1:${hooksPort} · callbacks 127.0.0.1:${callbacksPort} · mcp ${mcp ? `127.0.0.1:${mcp.port}` : "off"}`,
  )

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void shutdown(0))
  // A hard exit that skips shutdown() still hangs up the call.
  process.on("exit", stopCall)
  process.on("uncaughtException", (error) => log("uncaught:", error))
  process.on("unhandledRejection", (error) => log("unhandled:", error))

  // Carga el SDK ya: si apex se actualiza, su directorio viejo puede desaparecer.
  tunnel.client = await loadClient().catch((error) => {
    tunnel.lastError = `OpenTunnel SDK unavailable: ${String((error as Error).message ?? error)}`
    log(tunnel.lastError)
    return null
  })
  if (Object.keys(routeTable()).length > 0) void syncRoutes()
  sweeper = setInterval(sweep, SWEEP_MS)
  // A daemon that has just been replaced may hold the port for a moment more: the sweep asks again.
  if (!(await keepCallRoom())) setTimeout(() => void keepCallRoom(), 2_000)
  // The usage store starts on its first /workbench/usage request (usageRoute), never at startup: with the workbench off
  // no rollup runs.
}

void main()

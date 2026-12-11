/**
 * Proxies de credenciales del daemon: http://127.0.0.1:<puerto>/<prefijo> reenvía al origen
 * de la credencial y añade su autenticación. El agente llama con curl o fetch y nunca ve el
 * secreto. Port de credential-use src/proxy.ts (mismo endurecimiento) con las reglas de la
 * revisión de seguridad (design-21-cred.md, B3, B4 y M3):
 *
 * - Secreto y permiso (grant) llegan en UNA sola llamada, open(). Ningún endpoint crea, amplía
 *   ni ensancha un permiso: una nueva aprobación es un nuevo open().
 * - Un proxy por (KDBX realpath, uuid de la entrada, origen, directorio). list y close solo
 *   ven su directorio; revoke cierra en todos los directorios.
 * - Cada proxy tiene su listener 127.0.0.1:0 y un prefijo aleatorio de 24 bytes.
 * - Vive solo en memoria del daemon: si el daemon reinicia, los proxies se pierden.
 */

import { randomBytes, timingSafeEqual } from "node:crypto"
import { isAbsolute } from "node:path"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { registerProtectedPort, unregisterProtectedPort } from "./ports.js"

const MAX_REQUEST = 20 * 1024 * 1024
const MAX_RESPONSE = 50 * 1024 * 1024
const UPSTREAM_TIMEOUT_MS = 120_000
const MAX_USES = 1_000_000
const ABSOLUTE_FORM = /^[a-z][a-z0-9+.-]*:\/\//i
const HEADER_NAME = /^[a-z][a-z0-9-]{0,63}$/i

/** Cabeceras que no se reenvían al origen (entrada) ni vuelven al agente (salida). */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "authorization",
  "cookie",
  "content-length",
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
])
const DROP_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection"])
/** Un permiso sin `writes` solo admite estos. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"])
/** Un permiso con `writes` admite estos y ningún otro. */
const WRITE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"])
/** Nunca se reenvían, con permiso o sin él. */
const NEVER_METHODS = new Set(["TRACE", "CONNECT"])

export type AuthScheme = "bearer" | "basic" | "header"

export interface CredAuth {
  readonly scheme: AuthScheme
  /** scheme header: nombre de la cabecera (por defecto x-api-key). */
  readonly header?: string
  /** scheme basic. */
  readonly username?: string
  readonly secret: string
}

export interface CredGrant {
  /** Epoch en ms. */
  readonly expiresAt?: number
  /** Peticiones permitidas. */
  readonly uses?: number
  readonly writes: boolean
}

export interface OpenInput {
  readonly directory: string
  readonly kdbxRealpath: string
  readonly entryUuid: string
  readonly name: string
  /** Solo esquema y host (con puerto): la ruta de la API la pone el agente tras el prefijo. */
  readonly origin: string
  readonly auth: CredAuth
  readonly grant: CredGrant
}

/** Metadatos de un proxy: nunca el secreto, y tampoco la URL (con su prefijo). */
export interface ProxyMeta {
  readonly id: string
  readonly name: string
  readonly origin: string
  readonly writes: boolean
  readonly expiresAt: number | null
  readonly usesLeft: number | null
  readonly requests: number
}

/** Lo que devuelve open(): la única vez que sale la URL. Nunca el secreto. */
export interface ProxyView extends ProxyMeta {
  /** Base para el agente: el prefijo del proxy (sin la ruta de la API). */
  readonly url: string
}

/** 405 para CONNECT: el proxy nunca abre túneles. */
const CONNECT_REFUSED = "HTTP/1.1 405 Method Not Allowed\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"

/** Error con mensaje seguro para el cliente: nunca lleva el cuerpo ni el secreto. */
export class CredError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

interface Grant {
  expiresAt: number | null
  usesLeft: number | null
  readonly writes: boolean
}

interface Entry {
  readonly id: string
  readonly key: string
  readonly directory: string
  readonly kdbxRealpath: string
  readonly entryUuid: string
  readonly name: string
  readonly origin: string
  readonly prefix: string
  readonly port: number
  readonly server: Server
  readonly headers: Readonly<Record<string, string>>
  readonly secrets: readonly string[]
  readonly grant: Grant
  readonly openedAt: number
  requests: number
}

export class CredProxies {
  readonly #entries = new Map<string, Entry>()
  readonly #log: (message: string) => void

  constructor(log: (message: string) => void = () => undefined) {
    this.#log = log
  }

  count(): number {
    return this.#entries.size
  }

  /** Abre un proxy. Si ya hay uno para la misma clave, lo sustituye: nunca amplía el anterior. */
  async open(input: OpenInput, now = Date.now()): Promise<ProxyView> {
    const key = JSON.stringify([input.kdbxRealpath, input.entryUuid, input.origin, input.directory])
    this.#closeWhere((entry) => entry.key === key)
    const { headers, secrets } = authFor(input.auth)
    const holder: { entry?: Entry } = {}
    const server = createServer((request, response) => {
      if (holder.entry) void this.#forward(holder.entry, request, response)
      else response.destroy()
    })
    let port: number
    try {
      port = await new Promise<number>((resolve, reject) => {
        server.once("error", reject)
        server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port))
      })
    } catch {
      throw new CredError(503, "could not open a local listener for the proxy")
    }
    // CONNECT no tiene `request`: sin este listener Node cerraría el socket sin responder.
    server.on("connect", (_request: IncomingMessage, socket: { end(data: string): void }) => socket.end(CONNECT_REFUSED))
    server.on("error", () => this.#log("cred proxy listener error"))
    registerProtectedPort(port, "credential proxy")
    const entry: Entry = {
      id: `px_${randomBytes(4).toString("hex")}`,
      key,
      directory: input.directory,
      kdbxRealpath: input.kdbxRealpath,
      entryUuid: input.entryUuid,
      name: input.name,
      origin: input.origin,
      prefix: randomBytes(24).toString("base64url"),
      port,
      server,
      headers,
      secrets,
      grant: { expiresAt: input.grant.expiresAt ?? null, usesLeft: input.grant.uses ?? null, writes: input.grant.writes },
      openedAt: now,
      requests: 0,
    }
    holder.entry = entry
    this.#entries.set(entry.id, entry)
    this.#log(`cred proxy open ${entry.name} ${entry.origin} writes=${entry.grant.writes}`)
    return view(entry)
  }

  /**
   * Proxies vivos de este directorio, solo metadatos. El directorio lo pone quien llama, así que
   * aquí no hay URL: quien la necesita la tiene desde open().
   */
  list(directory: string, now = Date.now()): ProxyMeta[] {
    return [...this.#entries.values()].filter((entry) => entry.directory === directory && liveGrant(entry, now) !== null).map(meta)
  }

  /** Cierra en este directorio: por id, por nombre o todos. Nunca toca otro directorio. */
  close(selector: { directory: string; id?: string; name?: string }): number {
    return this.#closeWhere(
      (entry) =>
        entry.directory === selector.directory &&
        (selector.id === undefined || entry.id === selector.id) &&
        (selector.name === undefined || entry.name === selector.name),
    )
  }

  /** Cierra la credencial en todos los directorios (cambio de URL, tipo, nombre o secreto; borrado). */
  revoke(selector: { kdbxRealpath: string; entryUuid: string }): number {
    return this.#closeWhere((entry) => entry.kdbxRealpath === selector.kdbxRealpath && entry.entryUuid === selector.entryUuid)
  }

  /** Cierra los proxies cuyo permiso ya caducó o se agotó. */
  sweep(now = Date.now()): number {
    return this.#closeWhere((entry) => liveGrant(entry, now) === null)
  }

  closeAll(): void {
    this.#closeWhere(() => true)
  }

  #closeWhere(predicate: (entry: Entry) => boolean): number {
    let closed = 0
    for (const entry of [...this.#entries.values()]) {
      if (!predicate(entry)) continue
      this.#entries.delete(entry.id)
      unregisterProtectedPort(entry.port)
      entry.server.close()
      closed++
    }
    return closed
  }

  async #forward(entry: Entry, request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      await this.#handle(entry, request, response)
    } catch {
      // Sin detalle: un error podría llevar el cuerpo o el secreto.
      this.#log(`cred proxy ${entry.name}: internal error`)
      if (response.headersSent) response.destroy()
      else json(response, 500, { error: "Credential proxy failed." })
    }
  }

  async #handle(entry: Entry, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const raw = request.url ?? "/"
    const method = (request.method ?? "GET").toUpperCase()
    if (NEVER_METHODS.has(method)) return json(response, 405, { error: `${method} is never proxied.` })
    // Una forma absoluta (`http://…`) o `//host` elegiría el host: se rechazan.
    if (ABSOLUTE_FORM.test(raw) || raw.startsWith("//"))
      return json(response, 400, { error: "Invalid request target: use a path on this proxy's base URL." })
    let target: URL
    try {
      target = new URL(raw, "http://proxy")
    } catch {
      return json(response, 400, { error: "Invalid request target." })
    }
    const base = `/${entry.prefix}`
    if (!hasPrefix(target.pathname, base)) return json(response, 404, { error: "Not found." })
    const host = request.headers.host ?? ""
    if (host !== `127.0.0.1:${entry.port}` && host !== `localhost:${entry.port}`)
      return json(response, 403, { error: "This proxy only answers requests to 127.0.0.1." })
    if (request.headers.origin !== undefined || request.headers["sec-fetch-site"] === "cross-site")
      return json(response, 403, { error: "Browsers cannot use this proxy; call it from a command or script." })
    if (liveGrant(entry) === null) return json(response, 403, { error: noApproval(entry) })
    const allowed = entry.grant.writes ? WRITE_METHODS : READ_METHODS
    if (!allowed.has(method))
      return json(response, 403, {
        error: entry.grant.writes
          ? `The approval for "${entry.name}" covers GET, HEAD, OPTIONS, POST, PUT, PATCH and DELETE: ${method} was not sent.`
          : `The approval for "${entry.name}" is read-only (GET, HEAD, OPTIONS): ${method} was not sent. ` +
            "Call proxy_open again with writes: true so the user can allow writes and deletes.",
      })

    // Primero se construye la petición; solo entonces se gasta un uso. Una mala no cuesta nada.
    const upstream = new URL(entry.origin)
    upstream.pathname = target.pathname.slice(base.length) || "/"
    upstream.search = target.search
    if (upstream.origin !== entry.origin) return json(response, 400, { error: "Invalid request target." })
    const headers = new Headers()
    for (const [key, value] of Object.entries(request.headers)) {
      if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue
      headers.set(key, Array.isArray(value) ? value.join(", ") : value)
    }
    for (const [key, value] of Object.entries(entry.headers)) headers.set(key, value)
    let body: Buffer | undefined
    if (method !== "GET" && method !== "HEAD") {
      try {
        const read = await readBody(request)
        body = read.length > 0 ? read : undefined
      } catch (error) {
        if (error instanceof CredError) return json(response, error.status, { error: error.message })
        throw error
      }
    }
    if (!spend(entry)) return json(response, 403, { error: noApproval(entry) })
    entry.requests++
    let reply: Response
    try {
      reply = await fetch(upstream, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })
    } catch (error) {
      // El origen no respondió: el uso vuelve a la aprobación.
      refund(entry)
      return json(response, 502, { error: `Request to ${entry.origin} failed: ${scrub(messageOf(error), entry.secrets)}` })
    }
    const declared = Number(reply.headers.get("content-length") ?? "")
    if (Number.isFinite(declared) && declared > MAX_RESPONSE) {
      await reply.body?.cancel().catch(() => undefined)
      return tooLarge(response, entry.origin)
    }
    const bytes = await readCapped(reply, MAX_RESPONSE)
    if (!bytes) return tooLarge(response, entry.origin)
    const out: Record<string, string> = { "x-apex-credential": entry.name }
    reply.headers.forEach((value, key) => {
      if (!DROP_RESPONSE.has(key)) out[key] = scrub(value, entry.secrets)
    })
    const payload = shouldScrub(reply.headers.get("content-type"), bytes)
      ? Buffer.from(scrub(bytes.toString("utf8"), entry.secrets), "utf8")
      : bytes
    response.writeHead(reply.status, out)
    response.end(method === "HEAD" ? undefined : payload)
  }
}

/** Cuerpo de una llamada de control. Forma y validación; sin eco de valores. */
export interface CredReply {
  readonly status: number
  readonly body: unknown
}

/** Rutas /v1/cred/* del control del daemon (el token ya se comprobó). */
export async function credRoute(
  proxies: CredProxies,
  method: string,
  pathname: string,
  query: URLSearchParams,
  body: Record<string, unknown>,
): Promise<CredReply> {
  try {
    if (pathname === "/v1/cred/proxies" && method === "POST")
      return { status: 201, body: await proxies.open(parseOpen(body)) }
    if (pathname === "/v1/cred/proxies" && method === "GET")
      return { status: 200, body: { proxies: proxies.list(text(query.get("directory"), "directory", 1024)) } }
    if (pathname === "/v1/cred/close" && method === "POST")
      return {
        status: 200,
        body: {
          closed: proxies.close({
            directory: text(body.directory, "directory", 1024),
            id: optional(body.id),
            name: optional(body.name),
          }),
        },
      }
    if (pathname === "/v1/cred/revoke" && method === "POST")
      return {
        status: 200,
        body: {
          closed: proxies.revoke({
            kdbxRealpath: text(body.kdbxRealpath, "kdbxRealpath", 4096),
            entryUuid: text(body.entryUuid, "entryUuid", 128),
          }),
        },
      }
    return { status: 404, body: { error: `no route ${method} ${pathname}` } }
  } catch (error) {
    if (error instanceof CredError) return { status: error.status, body: { error: error.message } }
    return { status: 500, body: { error: "credential proxy failed" } }
  }
}

// ============================================================================
// Validación de la entrada (sin eco de valores en los errores)
// ============================================================================

export function parseOpen(body: Record<string, unknown>, now = Date.now()): OpenInput {
  const kdbxRealpath = text(body.kdbxRealpath, "kdbxRealpath", 4096)
  if (!isAbsolute(kdbxRealpath)) throw new CredError(400, "kdbxRealpath must be an absolute path")
  return {
    directory: text(body.directory, "directory", 1024),
    kdbxRealpath,
    entryUuid: text(body.entryUuid, "entryUuid", 128),
    name: text(body.name, "name", 256),
    origin: parseOrigin(body.origin),
    auth: parseAuth(body.auth),
    grant: parseGrant(body.grant, now),
  }
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max)
    throw new CredError(400, `${field} is required (1-${max} characters)`)
  return value
}

function optional(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CredError(400, `${field} must be an object`)
  return value as Record<string, unknown>
}

function parseOrigin(value: unknown): string {
  const invalid = new CredError(400, "origin must be an http or https origin with no path, such as https://api.example.com")
  const raw = text(value, "origin", 2048)
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw invalid
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw invalid
  return url.origin
}

function parseAuth(value: unknown): CredAuth {
  const auth = object(value, "auth")
  const scheme = auth.scheme
  if (scheme !== "bearer" && scheme !== "basic" && scheme !== "header")
    throw new CredError(400, "auth.scheme must be bearer, basic or header")
  const secret = text(auth.secret, "auth.secret", 8192)
  if (scheme === "basic") {
    const username = auth.username === undefined || auth.username === null ? "" : auth.username
    if (typeof username !== "string" || username.length > 256 || username.includes(":"))
      throw new CredError(400, "auth.username must be a string without ':'")
    return { scheme, username, secret }
  }
  if (scheme === "header") {
    const header = auth.header === undefined || auth.header === null ? "x-api-key" : auth.header
    if (typeof header !== "string" || !HEADER_NAME.test(header) || HOP_BY_HOP.has(header.toLowerCase()))
      throw new CredError(400, "auth.header must be a plain header name, such as x-api-key")
    return { scheme, header: header.toLowerCase(), secret }
  }
  return { scheme, secret }
}

function parseGrant(value: unknown, now: number): CredGrant {
  const grant = object(value, "grant")
  if (typeof grant.writes !== "boolean") throw new CredError(400, "grant.writes must be true or false")
  const hasExpiry = grant.expiresAt !== undefined && grant.expiresAt !== null
  const hasUses = grant.uses !== undefined && grant.uses !== null
  // Un permiso sin límite no existe: siempre caduca, se agota o ambas.
  if (!hasExpiry && !hasUses) throw new CredError(400, "grant needs expiresAt, uses or both")
  const out: { writes: boolean; expiresAt?: number; uses?: number } = { writes: grant.writes }
  if (hasExpiry) {
    if (typeof grant.expiresAt !== "number" || !Number.isFinite(grant.expiresAt) || grant.expiresAt <= now)
      throw new CredError(400, "grant.expiresAt must be a future epoch in ms")
    out.expiresAt = grant.expiresAt
  }
  if (hasUses) {
    if (typeof grant.uses !== "number" || !Number.isInteger(grant.uses) || grant.uses < 1 || grant.uses > MAX_USES)
      throw new CredError(400, `grant.uses must be an integer from 1 to ${MAX_USES}`)
    out.uses = grant.uses
  }
  return out
}

// ============================================================================
// Permisos, cabeceras y redacción
// ============================================================================

/** El permiso si aún permite una petición; null si caducó o se agotó. */
function liveGrant(entry: Entry, now = Date.now()): Grant | null {
  const grant = entry.grant
  if ((grant.expiresAt !== null && grant.expiresAt <= now) || grant.usesLeft === 0) return null
  return grant
}

/** Gasta un uso (después de construir la petición). */
function spend(entry: Entry): boolean {
  const grant = liveGrant(entry)
  if (!grant) return false
  if (grant.usesLeft !== null) grant.usesLeft--
  return true
}

/** Devuelve un uso gastado cuando el origen no respondió. */
function refund(entry: Entry): void {
  entry.requests--
  if (entry.grant.usesLeft !== null) entry.grant.usesLeft++
}

function noApproval(entry: Entry): string {
  return `No valid approval to use "${entry.name}": call proxy_open again so the user can approve it.`
}

function meta(entry: Entry): ProxyMeta {
  return {
    id: entry.id,
    name: entry.name,
    origin: entry.origin,
    writes: entry.grant.writes,
    expiresAt: entry.grant.expiresAt,
    usesLeft: entry.grant.usesLeft,
    requests: entry.requests,
  }
}

function view(entry: Entry): ProxyView {
  return { ...meta(entry), url: `http://127.0.0.1:${entry.port}/${entry.prefix}` }
}

/** Cabeceras que autentican una petición con esta credencial. */
export function authFor(auth: CredAuth): { headers: Record<string, string>; secrets: string[] } {
  const secret = auth.secret
  if (auth.scheme === "header") return { headers: { [(auth.header ?? "x-api-key").toLowerCase()]: secret }, secrets: [secret] }
  if (auth.scheme === "basic") {
    const basic = Buffer.from(`${auth.username ?? ""}:${secret}`).toString("base64")
    return { headers: { authorization: `Basic ${basic}` }, secrets: [secret, basic] }
  }
  return { headers: { authorization: `Bearer ${secret}` }, secrets: [secret] }
}

/**
 * Sustituye el secreto y sus formas codificadas por [REDACTED]. Una sola pasada, la más
 * larga primero. Cualquier longitud: el suelo de 4 caracteres de la redacción del chat no aplica.
 */
export function scrub(text: string, secrets: readonly string[]): string {
  const variants = new Set<string>()
  for (const secret of secrets) if (secret.length > 0) for (const form of formsOf(secret)) variants.add(form)
  if (variants.size === 0) return text
  const pattern = [...variants]
    .sort((a, b) => b.length - a.length)
    .map((variant) => variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|")
  return text.replace(new RegExp(pattern, "g"), "[REDACTED]")
}

/** Literal, base64 (con y sin relleno), base64url (con y sin relleno), percent, JSON y hex en ambas capitales. */
function formsOf(secret: string): string[] {
  const bytes = Buffer.from(secret, "utf8")
  const forms = new Set<string>([secret])
  const base64 = bytes.toString("base64")
  forms.add(base64)
  forms.add(base64.replace(/=+$/, ""))
  const url = bytes.toString("base64url")
  forms.add(url)
  if (url.length % 4 !== 0) forms.add(url + "=".repeat(4 - (url.length % 4)))
  try {
    forms.add(encodeURIComponent(secret))
  } catch {
    // un surrogate suelto no se puede codificar en percent; el resto de formas sí
  }
  const escaped = JSON.stringify(secret).slice(1, -1)
  if (escaped !== secret) forms.add(escaped)
  forms.add(bytes.toString("hex"))
  forms.add(bytes.toString("hex").toUpperCase())
  return [...forms]
}

// ============================================================================
// HTTP
// ============================================================================

/** Prefijo comparado en tiempo constante; también acepta la ruta exacta del prefijo. */
function hasPrefix(pathname: string, base: string): boolean {
  const given = Buffer.from(pathname.slice(0, base.length), "utf8")
  const wanted = Buffer.from(base, "utf8")
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return false
  return pathname.length === base.length || pathname[base.length] === "/"
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_REQUEST) {
        reject(new CredError(413, "Request body larger than 20 MB."))
        return
      }
      chunks.push(chunk)
    })
    request.on("end", () => resolve(Buffer.concat(chunks)))
    request.on("error", () => reject(new CredError(400, "Reading the request failed.")))
  })
}

async function readCapped(reply: Response, limit: number): Promise<Buffer | null> {
  if (!reply.body) return Buffer.alloc(0)
  const reader = reply.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/** Todo el contenido menos el claramente binario: ahí puede aparecer el secreto. */
function shouldScrub(contentType: string | null, bytes: Buffer): boolean {
  const type = (contentType ?? "").split(";")[0]!.trim().toLowerCase()
  if (/^(image|audio|video|font)\//.test(type)) return false
  if (["application/pdf", "application/zip", "application/gzip"].includes(type)) return false
  if (type === "application/octet-stream") return validUtf8(bytes)
  return true
}

function validUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    return true
  } catch {
    return false
  }
}

function tooLarge(response: ServerResponse, origin: string): void {
  json(response, 502, {
    error: `The response from ${origin} is larger than 50 MB. This proxy buffers whole responses and does not support streaming or server-sent events.`,
  })
}

function json(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  response.end(JSON.stringify(body))
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

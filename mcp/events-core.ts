/**
 * Núcleo del servidor MCP `apex` (mcp/apex-events.ts): habla MCP por stdio con la extensión
 * Events (SEP-3415, protocolo 2026-07-28) y convierte lo que llega en tipos de evento para las
 * automations de OpenCode:
 *
 *   { type: "event", server: "apex", event: "opencode.event", args: { type: "session.idle", sessionID } }
 *
 * Tipos: `opencode.event` (todo el bus de OpenCode, filtrado), `apex.event` (events.ingest),
 * `callback.received` (referencia de un callback, el cuerpo se lee con apex_callback_read) y
 * `credentials.changed` (solo metadatos públicos).
 *
 * Sin I/O propio: el feed de OpenCode, los callbacks del daemon y el RPC de redacción entran
 * por `ingestOpenCode`, `ingestCallback` y `redact` (inyectados), así que se prueba sin red.
 *
 * Reglas de tormenta (automation.ts serializa las ejecuciones, así que un flujo ruidoso se
 * come la cola):
 * - un glob nunca casa `*.delta`, `session.tool.progress` ni `pty.*` (solo por nombre exacto);
 * - no se admite `*` solo; un glob que puede casar `session.*` exige `sessionID`;
 * - cada stream tiene un cubo de 10 fichas que se rellena a 1/s; lo que sobra se cuenta y
 *   viaja como `dropped: n` en el siguiente evento de ese stream. `callback.received` no descarta:
 *   lo que pasa del ritmo espera su turno en la cola del stream;
 * - un callback no se pierde: su stream lleva en el cursor (`<epoch>.<seq>.c<n>`) el último callback
 *   entregado (`n` es el contador del almacén del daemon, que está en disco), y al abrirse pide los no leídos
 *   posteriores (`openCallbacks`). El orden en que se abran los streams y los reinicios no importan;
 * - un evento de sesión sin `location` (session.execution.*, session.usage.updated) se localiza
 *   con `GET /api/session/:id` (mcp/session-location.ts); sin localizar, se descarta;
 * - guarda de auto-disparo: mientras un turno lo ha iniciado una automation (mensaje `msg_aut_*` o
 *   `metadata.automation`), no se entregan los eventos de esa sesión a streams `opencode.event`,
 *   salvo `includeAutomationTurns: true`. El turno acaba con session.execution.succeeded|failed|interrupted.
 *   Si no se vio empezar el turno (el feed se abrió o se cortó a mitad), se pregunta a OpenCode (`lookupTurn`).
 *
 * stdout es solo JSON-RPC: los avisos van por `log` (stderr en el proceso real).
 */

import { dropSecrets, isRecord, RAW_CAP, type RedactedItem } from "../core/event-privacy.js"
import { createSessionCache, type SessionLocation } from "./session-location.js"

export const EVENT_EXTENSION = "io.modelcontextprotocol/events"
export const PROTOCOL_VERSION = "2026-07-28"
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId"
const NOT_FOUND = -32023
const INVALID_PARAMS = -32602
const METHOD_NOT_FOUND = -32601

export const BUFFER_SIZE = 500
export const HEARTBEAT_MS = 15_000
export const RATE_BURST = 10
export const RATE_PER_SECOND = 1
const BATCH_SIZE = 50
const PENDING_CAP = 500
/** Prefijos de eventos sin `location` que sí pasan (el resto, sin directorio, se descarta). */
export const LOCATIONLESS_ALLOWLIST = ["credential.", "integration.updated", "provider.updated"]
/** Evento RPC de apex que trae un events.ingest aceptado (lo emite core/rpc.ts). */
export const INGESTED_TYPE = "rpc.apex.ingested"
/**
 * Eventos que cierran un turno (la guarda de auto-disparo se levanta aquí). session.step.ended NO cierra
 * el turno: llega una vez por paso (en la live check, 51 para 50 turnos), y el fin de ejecución llega después.
 */
export const TURN_END = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"])
/** Prefijo de los mensajes que crea una automation (`msg_aut_<automationID>_<run>`). */
export const AUTOMATION_MESSAGE_PREFIX = "msg_aut_"
const TURN_CAP = 2000
/** Events that exist only inside a turn: the ones whose turn is looked up when its start was not seen. */
const IN_TURN = /^session\.(execution|step|tool|text|reasoning)\./
/** Callbacks waiting in one stream; past it the stream asks for the rest (`openCallbacks`) once it has sent these. */
export const CALLBACK_QUEUE_CAP = 1000

const OBJECT = { type: "object", additionalProperties: true } as const

export const EVENT_TYPES = [
  {
    name: "opencode.event",
    description:
      "Any OpenCode bus event, native or from a plugin (rpc.<plugin>.<name>). Args: type (exact, or glob " +
      "with *; globs never match *.delta, session.tool.progress, pty.*), sessionID (required for session globs), " +
      "project (default: this project only; an absolute folder path: that project; \"*\": every project), " +
      "match (flat object, equality on fields of the event's data: { \"sessionID\": \"...\", \"status\": \"done\" }), " +
      "includeAutomationTurns (boolean, default false: also deliver events of turns an automation started). " +
      "Data: { type, data, project?, dropped?, truncated? }, redacted; secret-bearing fields dropped. " +
      "`project` is the origin folder, present when the stream sets the project argument.",
    delivery: ["push"],
    inputSchema: {
      type: "object",
      properties: { type: { type: "string" }, sessionID: { type: "string" }, project: { type: "string" }, match: { type: "object" }, includeAutomationTurns: { type: "boolean" } },
      required: ["type"],
    },
    payloadSchema: OBJECT,
  },
  {
    name: "callback.received",
    description:
      "A callback message arrived (apex_callback_create). Args: callback (id or name). Data is a reference only: " +
      "{ callback, name?, messageID, method, size, receivedAt }. Read the body with apex_callback_read. Never dropped: " +
      "a burst is paced, and one may arrive twice (same event id).",
    delivery: ["push"],
    inputSchema: { type: "object", properties: { callback: { type: "string" } } },
    payloadSchema: OBJECT,
  },
  {
    name: "apex.event",
    description:
      "Event from events.ingest (verified webhook, relay, script). Args: source, type (exact). " +
      "Data: { id, source, type?, payload (redacted, untrusted), receivedAt }.",
    delivery: ["push"],
    inputSchema: { type: "object", properties: { source: { type: "string" }, type: { type: "string" } } },
    payloadSchema: OBJECT,
  },
  {
    name: "credentials.changed",
    description: "A credential was added, updated or switched. Public metadata only: { action, name }.",
    delivery: ["push"],
    inputSchema: { type: "object", properties: { action: { type: "string" }, name: { type: "string" } } },
    payloadSchema: OBJECT,
  },
] as const

type EventName = (typeof EVENT_TYPES)[number]["name"]
const EVENT_NAMES = new Set<string>(EVENT_TYPES.map((event) => event.name))

// ---------------------------------------------------------------------------
// Sources (`events.sources`): what the bridge lets through
// ---------------------------------------------------------------------------

/** `opencode`: the bus of OpenCode (and apex's own events). `plugins`: `rpc.<plugin>.*` of other plugins. `external`: webhooks, scripts, callbacks. */
export type EventSource = "opencode" | "plugins" | "external"
export const EVENT_SOURCES: readonly EventSource[] = ["opencode", "plugins", "external"]
/** Default of `events.sources`: events of other plugins stay blocked. */
export const DEFAULT_EVENT_SOURCES: readonly EventSource[] = ["opencode", "external"]
export const SOURCES_SETTING = "events.sources"

/** Which source an OpenCode bus event type belongs to. `rpc.apex.ingested` is what a webhook or script delivered. */
export function sourceOfType(type: string): EventSource {
  if (!type.startsWith("rpc.")) return "opencode"
  if (type === INGESTED_TYPE) return "external"
  if (type.startsWith("rpc.apex.")) return "opencode"
  return "plugins"
}

/** The source a trigger's `type` (exact name or glob) asks for; a glob is judged by its literal prefix. */
export function sourceOfPattern(pattern: string): EventSource {
  const star = pattern.indexOf("*")
  if (star < 0) return sourceOfType(pattern)
  const prefix = pattern.slice(0, star)
  if (prefix.startsWith("rpc.apex.")) return "opencode"
  return prefix.startsWith("rpc.") ? "plugins" : "opencode"
}

/** Cleans a configured list: unknown names go, order and duplicates too. Not a list: the default. */
export function normalizeSources(value: unknown): readonly EventSource[] {
  if (!Array.isArray(value)) return DEFAULT_EVENT_SOURCES
  const kept = EVENT_SOURCES.filter((source) => value.includes(source))
  return kept
}

const SOURCE_HINT: Record<EventSource, string> = {
  opencode: "OpenCode's own events",
  plugins: "events of other plugins (rpc.<plugin>.*)",
  external: "webhooks, scripts and callbacks",
}

/** The error a trigger gets when it asks for something its source does not let through. Names the setting. */
export function blockedMessage(source: EventSource): string {
  return `${SOURCE_HINT[source]} are blocked: add "${source}" to the global apex setting ${SOURCES_SETTING} to allow them`
}

// ---------------------------------------------------------------------------
// Reglas puras (exportadas para las pruebas)
// ---------------------------------------------------------------------------

/** Tipos que un glob nunca casa: solo por nombre exacto. */
export function excludedFromGlob(type: string): boolean {
  return type.endsWith(".delta") || type === "session.tool.progress" || type.startsWith("pty.")
}

function globToRegExp(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*")
  return new RegExp(`^${source}$`)
}

/** Exacto si no hay `*`; si lo hay, glob (sin los tipos excluidos). */
export function typeMatches(pattern: string, type: string): boolean {
  if (!pattern.includes("*")) return pattern === type
  if (excludedFromGlob(type)) return false
  return globToRegExp(pattern).test(type)
}

export type Checked = { ok: true; value: Record<string, string | boolean>; match?: Record<string, string | number | boolean> } | { ok: false; error: string }

function plainStrings(args: Record<string, unknown>, keys: readonly string[]): Checked {
  const unknown = Object.keys(args).filter((key) => !keys.includes(key))
  if (unknown.length > 0) return { ok: false, error: `Unknown arguments: ${unknown.join(", ")} (use ${keys.join(", ")})` }
  const value: Record<string, string | boolean> = {}
  for (const key of keys) {
    const item = args[key]
    if (item === undefined) continue
    if (typeof item !== "string" || item.length === 0) return { ok: false, error: `${key} must be a non-empty string` }
    value[key] = item
  }
  return { ok: true, value }
}

/** Valida los argumentos de un stream; devuelve los normalizados o el motivo del rechazo. */
export function checkArgs(name: EventName, args: Record<string, unknown>): Checked {
  switch (name) {
    case "opencode.event": {
      const { includeAutomationTurns, match, ...rest } = args
      if (includeAutomationTurns !== undefined && typeof includeAutomationTurns !== "boolean")
        return { ok: false, error: "includeAutomationTurns must be a boolean" }
      const checked = plainStrings(rest, ["type", "sessionID", "project"])
      if (!checked.ok) return checked
      const project = checked.value.project
      if (typeof project === "string" && project !== "*" && !project.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(project))
        return { ok: false, error: 'project must be "*" or an absolute folder path' }
      let matchValue: Record<string, string | number | boolean> | undefined
      if (match !== undefined) {
        if (!isRecord(match) || Object.keys(match).length === 0) return { ok: false, error: "match must be a non-empty object of field: value" }
        matchValue = {}
        for (const [key, item] of Object.entries(match)) {
          if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") return { ok: false, error: `match.${key} must be a string, number or boolean` }
          matchValue[key] = item
        }
      }
      const type = checked.value.type
      if (typeof type !== "string") return { ok: false, error: "type is required (exact name or glob)" }
      if (/^\*+$/.test(type)) return { ok: false, error: "a bare * is refused: name the event type or a prefix glob" }
      if (type.includes("*")) {
        const first = type.split(".")[0] ?? ""
        const sessionGlob = first === "session" || first.includes("*")
        if (sessionGlob && checked.value.sessionID === undefined && matchValue?.sessionID === undefined)
          return { ok: false, error: `glob "${type}" can match session events: sessionID is required` }
      }
      return { ok: true, value: { ...checked.value, ...(includeAutomationTurns === true ? { includeAutomationTurns: true } : {}) }, ...(matchValue ? { match: matchValue } : {}) }
    }
    case "callback.received":
      return plainStrings(args, ["callback"])
    case "apex.event":
      return plainStrings(args, ["source", "type"])
    case "credentials.changed":
      return plainStrings(args, ["action", "name"])
  }
}

/** Un evento de OpenCode es de este proyecto si su `location.directory` es el suyo y no es de un workspace. */
export function isForProject(event: { type: string; location?: unknown }, directory: string): boolean {
  const location = event.location
  if (isRecord(location) && typeof location.directory === "string")
    return location.directory === directory && (location.workspaceID === undefined || location.workspaceID === "")
  return LOCATIONLESS_ALLOWLIST.some((prefix) => event.type.startsWith(prefix))
}

/** Cubo de fichas: `capacity` de ráfaga, `perSecond` de relleno. */
export class TokenBucket {
  private tokens: number
  private last: number

  constructor(
    private readonly now: () => number,
    private readonly capacity = RATE_BURST,
    private readonly perSecond = RATE_PER_SECOND,
  ) {
    this.tokens = capacity
    this.last = now()
  }

  take(): boolean {
    const at = this.now()
    this.tokens = Math.min(this.capacity, this.tokens + ((at - this.last) / 1000) * this.perSecond)
    this.last = at
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }

  /** Milliseconds until the next token. */
  wait(): number {
    return Math.max(1, Math.ceil(((1 - this.tokens) / this.perSecond) * 1000))
  }
}

/** Un turno que inició una automation (msg_aut_* o metadata.automation) en el mensaje de usuario que lo abre. */
export function isAutomationMessage(data: Record<string, unknown>): boolean {
  const item = isRecord(data.item) ? data.item : {}
  const ids = [data.inboxID, data.messageID, data.id, item.id]
  if (ids.some((id) => typeof id === "string" && id.startsWith(AUTOMATION_MESSAGE_PREFIX))) return true
  return [data.metadata, item.metadata].some((meta) => isRecord(meta) && meta.automation !== undefined && meta.automation !== null)
}

export type TurnMarker = { readonly sessionID: string; readonly start?: "automation" | "user"; readonly end?: true }

/** Qué dice un evento sobre el turno de su sesión: abre (automation o usuario) o cierra. */
export function turnMarker(type: string, data: Record<string, unknown>): TurnMarker | null {
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : null
  if (!sessionID) return null
  if (TURN_END.has(type)) return { sessionID, end: true }
  if (type === "session.inbox.enqueued" && isRecord(data.item) && data.item.type === "user")
    return { sessionID, start: isAutomationMessage(data) ? "automation" : "user" }
  return null
}

function matchesArgs(name: EventName, args: Record<string, string | boolean>, data: Record<string, unknown>): boolean {
  switch (name) {
    case "opencode.event":
      return (
        typeof data.type === "string" &&
        typeMatches(String(args.type), data.type) &&
        (args.sessionID === undefined || (isRecord(data.data) && data.data.sessionID === args.sessionID))
      )
    case "apex.event":
      return (args.source === undefined || data.source === args.source) && (args.type === undefined || data.type === args.type)
    case "callback.received":
      return args.callback === undefined || data.callback === args.callback || data.name === args.callback
    case "credentials.changed":
      return (args.action === undefined || data.action === args.action) && (args.name === undefined || data.name === args.name)
  }
}

// ---------------------------------------------------------------------------
// Servidor
// ---------------------------------------------------------------------------

export interface RedactRequest {
  readonly id: string
  readonly type: string
  readonly data: unknown
}

export interface RedactAnswer {
  readonly events?: readonly RedactedItem[]
  readonly error?: string
}

export interface EventsOptions {
  readonly directory: string
  /** Marca de arranque del proceso: cursores de otro arranque se tratan como truncados. */
  readonly epoch?: string
  /** Escribe un mensaje JSON-RPC en stdout. */
  readonly send: (message: Record<string, unknown>) => void
  /** RPC `apex/redact` del servidor de OpenCode (en su proyecto). Fallar = no se entrega nada. */
  readonly redact: (events: readonly RedactRequest[]) => Promise<RedactAnswer>
  readonly log?: (message: string) => void
  readonly now?: () => number
  readonly bufferSize?: number
  /** 0 = sin latidos (pruebas). */
  readonly heartbeatMs?: number
  /** `GET /api/session/:id` → su location (null si no existe). Sin él, los eventos de sesión sin location se descartan. */
  readonly lookupSession?: (sessionID: string) => Promise<SessionLocation | null>
  /**
   * Who opened the last turn of a session (its last user message); null when unknown. Asked once per session, only for an event
   * of a turn whose start was not seen. Without it, or when it fails, the event is delivered.
   */
  readonly lookupTurn?: (sessionID: string) => Promise<"automation" | "user" | null>
  /**
   * The unread callbacks after `after`, oldest first, for a `callback.received` stream that just opened (or that fell behind).
   * `after` in the answer: where the stream really starts (0 when the store is behind the cursor: it was reset). A source that
   * cannot answer now returns no items and sends them later through `ingestCallback`.
   */
  readonly openCallbacks?: (after: number) => { readonly after: number; readonly items: readonly Record<string, unknown>[] }
  /** Suscripciones vivas tras cada alta o baja (mcp/idle-streams.ts abre y cierra el feed con ello). */
  readonly onStreamsChanged?: (count: number) => void
  /** What the bridge lets through (`events.sources`). Default: opencode and external. */
  readonly sources?: readonly EventSource[]
}

export interface EventsServer {
  /** Un mensaje JSON-RPC del cliente MCP. */
  readonly handle: (message: Record<string, unknown>) => void
  /** Un evento crudo del feed de OpenCode (`GET /api/event`). Síncrono: no bloquea el drenaje. */
  readonly ingestOpenCode: (raw: unknown) => void
  /** Un callback recibido del daemon (referencia). */
  readonly ingestCallback: (data: Record<string, unknown>) => void
  /** The daemon's callback counter: a stream ahead of it (the store was reset) starts again from 0. */
  readonly callbacksHead: (seq: number) => void
  /** El feed se ha cortado: lo siguiente de cada stream se marca como truncado (los callbacks no: se repiten del almacén). */
  readonly markGap: () => void
  /** Espera a que se vacíe la cola de redacción (pruebas y cierre). */
  readonly flush: () => Promise<void>
  readonly close: () => void
  /** Contadores de depuración: `unresolved` = eventos de sesión descartados porque no se pudo localizar su sesión. */
  readonly stats: () => { seq: number; streams: number; callbackStreams: number; pending: number; unresolved: number }
}

interface Entry {
  readonly seq: number
  readonly name: EventName
  readonly data: Record<string, unknown>
  readonly at: number
  /** Evento de un turno que inició una automation: solo para streams con includeAutomationTurns. */
  readonly automation: boolean
  /** Proyecto de origen del evento (solo opencode.event). */
  readonly directory?: string
}

interface Pending {
  /** Carpeta del proyecto de origen (feed con location, o la que se localiza para sesiones sin location). */
  readonly directory?: string
  readonly key: string
  readonly name: "opencode.event" | "apex.event"
  readonly type: string
  readonly value: unknown
  readonly meta: Record<string, unknown>
  readonly at: number
  readonly truncated: boolean
  /** Sesión del evento (`data.sessionID`), para la guarda de turnos. */
  readonly sessionID?: string
  /** Evento de sesión sin `location`: hay que localizar su sesión antes de entregarlo. */
  readonly needsLocation: boolean
  readonly marker: TurnMarker | null
}

interface Stream {
  readonly id: string | number
  readonly name: EventName
  readonly args: Record<string, string | boolean>
  readonly match?: Record<string, string | number | boolean>
  readonly bucket: TokenBucket
  readonly maxAgeMs?: number
  dropped: number
  /** Something may be missing before this stream's next event: it says `truncated: true`. */
  gap: boolean
  /** callback.received: the counter of the last callback sent, of the last one queued, and the ones waiting. */
  after: number
  queued: number
  readonly waiting: { readonly seq: number | null; readonly entry: Entry }[]
  behind: boolean
  pump: ReturnType<typeof setTimeout> | null
}

/** The callback counter a cursor carries (`<epoch>.<seq>.c<n>`); 0 (every unread callback) without one. */
function callbackAfter(cursor: string | null): number {
  const match = /\.c(\d{1,15})$/.exec(cursor ?? "")
  return match ? Number(match[1]) : 0
}

const trimSlash = (path: string) => (path.length > 1 ? path.replace(/[\\/]+$/, "") : path)

/** El alcance de un stream: sin `project`, solo el proyecto propio; una carpeta, ese proyecto; "*", todos. */
function scopeOf(project: string | boolean | undefined, own: string, directory: string | undefined): boolean {
  if (directory === undefined) return false
  if (project === undefined) return trimSlash(directory) === trimSlash(own)
  return project === "*" || (typeof project === "string" && trimSlash(project) === trimSlash(directory))
}

/** Igualdad sobre campos de `data.data` (ruta con puntos); solo primitivos. */
export function matchesFields(match: Record<string, string | number | boolean>, event: Record<string, unknown>): boolean {
  const data = isRecord(event.data) ? event.data : {}
  return Object.entries(match).every(([path, expected]) => {
    let value: unknown = data
    for (const key of path.split(".")) value = isRecord(value) ? value[key] : undefined
    return value === expected
  })
}

export function createEvents(options: EventsOptions): EventsServer {
  const now = options.now ?? (() => Date.now())
  const epoch = options.epoch ?? String(now())
  const bufferSize = options.bufferSize ?? BUFFER_SIZE
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS
  const log = options.log ?? (() => undefined)
  const buffer: Entry[] = []
  const pending: Pending[] = []
  const streams = new Map<string, Stream>()
  const turns = new Map<string, "automation" | "user">()
  const sessions = options.lookupSession ? createSessionCache({ lookup: options.lookupSession, now }) : null
  const allowed = new Set<EventSource>(options.sources ?? DEFAULT_EVENT_SOURCES)
  let unresolved = 0
  let seq = 0
  let keySeq = 0
  /** `seq` when the last gap happened: a cursor at or before it may have missed something. */
  let gapAt = -1
  /** Sessions whose turn state is known since the last gap (a start or an end was seen, or OpenCode was asked). */
  const observed = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let flushing: Promise<void> | null = null

  const head = () => `${epoch}.${seq}`
  const send = options.send
  const error = (id: string | number, code: number, message: string) => send({ id, error: { code, message } })
  const reply = (id: string | number, result: Record<string, unknown>) => send({ id, result: { resultType: "complete", ...result } })

  /** What a stream resumes from. A callback stream's cursor names the last callback it sent, which outlives this process. */
  const cursorOf = (stream: Stream, at = seq) => (stream.name === "callback.received" ? `${epoch}.${at}.c${stream.after}` : `${epoch}.${at}`)

  const deliver = (stream: Stream, entry: Entry) => {
    if (!stream.bucket.take()) {
      stream.dropped++
      return
    }
    let data = entry.data
    if (stream.args.project !== undefined && entry.directory !== undefined) data = { ...data, project: entry.directory }
    if (stream.dropped > 0) {
      data = { ...data, dropped: stream.dropped }
      stream.dropped = 0
    }
    if (stream.gap) {
      data = { ...data, truncated: true }
      stream.gap = false
    }
    emit(stream, entry, data, `${epoch}.${entry.seq}`)
  }

  const emit = (stream: Stream, entry: Entry, data: Record<string, unknown>, eventId: string) =>
    send({
      method: "notifications/events/event",
      params: {
        eventId,
        name: entry.name,
        timestamp: new Date(entry.at).toISOString(),
        data,
        cursor: cursorOf(stream, entry.seq),
        _meta: { [SUBSCRIPTION_ID]: stream.id },
      },
    })

  // -- Callbacks: queued per stream, paced, never dropped -----------------------

  const queueCallback = (stream: Stream, item: { readonly seq: number | null; readonly entry: Entry }) => {
    if (item.seq !== null && item.seq <= stream.queued) return
    if (stream.behind || !matches(stream, item.entry)) return
    if (stream.waiting.length >= CALLBACK_QUEUE_CAP) {
      stream.behind = true
      return
    }
    if (item.seq !== null) stream.queued = item.seq
    stream.waiting.push(item)
  }

  const pumpCallbacks = (stream: Stream) => {
    if (stream.pump) return
    while (streams.get(String(stream.id)) === stream) {
      const item = stream.waiting[0]
      if (!item) {
        if (!stream.behind) return
        stream.behind = false
        askCallbacks(stream)
        if (stream.waiting.length === 0) return
        continue
      }
      if (!stream.bucket.take()) {
        stream.pump = setTimeout(() => {
          stream.pump = null
          pumpCallbacks(stream)
        }, stream.bucket.wait())
        return
      }
      stream.waiting.shift()
      if (item.seq !== null) stream.after = item.seq
      // The event id is the message's own: OpenCode skips one it has already seen when a callback is sent again.
      const messageID = item.entry.data.messageID
      emit(stream, item.entry, item.entry.data, typeof messageID === "string" ? messageID : `${epoch}.${item.entry.seq}`)
    }
  }

  /** The stored callbacks after the last one queued, into the stream's queue (the caller pumps). */
  const askCallbacks = (stream: Stream) => {
    const stored = options.openCallbacks?.(stream.queued)
    if (!stored) return
    if (stored.after < stream.queued) stream.after = stream.queued = stored.after
    for (const data of stored.items) queueCallback(stream, callbackItem(data))
  }

  const callbackItem = (data: Record<string, unknown>): { seq: number | null; entry: Entry } => {
    const { callback, name, messageID, method, size, receivedAt } = data
    return {
      seq: typeof data.seq === "number" ? data.seq : null,
      entry: {
        seq,
        name: "callback.received",
        data: { callback, ...(typeof name === "string" && name.length > 0 ? { name } : {}), messageID, method, size, receivedAt },
        at: now(),
        automation: false,
      },
    }
  }

  const closeStream = (key: string): boolean => {
    const stream = streams.get(key)
    if (!stream) return false
    if (stream.pump) clearTimeout(stream.pump)
    streams.delete(key)
    syncHeartbeat()
    options.onStreamsChanged?.(streams.size)
    return true
  }

  const markGap = () => {
    gapAt = seq
    observed.clear()
    for (const stream of streams.values()) if (stream.name !== "callback.received") stream.gap = true
  }

  const inScope = (project: string | boolean | undefined, directory: string | undefined) => scopeOf(project, options.directory, directory)
  /** ¿Algún stream mira otros proyectos? Si no, un evento de otra carpeta se descarta sin más. */
  const watchesOthers = (): boolean => [...streams.values()].some((stream) => stream.name === "opencode.event" && stream.args.project !== undefined)

  const matches = (stream: Stream, entry: Entry): boolean => {
    if (stream.name !== entry.name) return false
    if (entry.automation && stream.args.includeAutomationTurns !== true) return false
    if (entry.name === "opencode.event") {
      if (!inScope(stream.args.project, entry.directory)) return false
      if (stream.match && !matchesFields(stream.match, entry.data)) return false
    }
    return matchesArgs(entry.name, stream.args, entry.data)
  }

  const publish = (name: EventName, data: Record<string, unknown>, at = now(), automation = false, directory?: string) => {
    seq++
    const entry: Entry = { seq, name, data, at, automation, ...(directory !== undefined ? { directory } : {}) }
    buffer.push(entry)
    if (buffer.length > bufferSize) buffer.shift()
    for (const stream of streams.values()) if (matches(stream, entry)) deliver(stream, entry)
  }

  const observe = (sid: string) => {
    observed.delete(sid)
    if (observed.size >= TURN_CAP) observed.delete(observed.values().next().value as string)
    observed.add(sid)
  }

  /**
   * The start of this event's turn was not seen (the feed opened or was cut in the middle of it): asks OpenCode who started it, once
   * per session, and only when a stream would get the event. A failure leaves things as they were: the event is delivered.
   */
  const learnTurn = async (item: Pending): Promise<void> => {
    const sid = item.sessionID
    if (!sid || !options.lookupTurn || item.marker?.start || observed.has(sid) || !IN_TURN.test(item.type)) return
    const wanted = [...streams.values()].some(
      (stream) => stream.name === "opencode.event" && stream.args.includeAutomationTurns !== true && typeMatches(String(stream.args.type), item.type) && (stream.args.sessionID === undefined || stream.args.sessionID === sid),
    )
    if (!wanted) return
    observe(sid)
    try {
      const who = await options.lookupTurn(sid)
      if (who) turns.set(sid, who)
    } catch (caught) {
      log(`turn of session ${sid} could not be checked: ${String((caught as Error)?.message ?? caught)}`)
    }
  }

  /** Estado del turno de una sesión tras este evento; true si el turno lo inició una automation. */
  const applyTurn = (item: Pending): boolean => {
    const sid = item.sessionID
    if (!sid) return false
    if (item.marker) observe(sid)
    if (item.marker?.end) {
      const wasAutomation = turns.get(sid) === "automation"
      turns.delete(sid)
      return wasAutomation
    }
    if (item.marker?.start) {
      turns.delete(sid)
      if (turns.size >= TURN_CAP) turns.delete(turns.keys().next().value as string)
      turns.set(sid, item.marker.start)
    }
    return turns.get(sid) === "automation"
  }

  /** ¿La sesión está en este proyecto? Fallo de consulta: no (se cuenta y se descarta). */
  const locate = async (sessionID: string): Promise<SessionLocation | null> => {
    if (!sessions) return null
    try {
      return await sessions.resolve(sessionID)
    } catch (caught) {
      unresolved++
      log(`session ${sessionID} could not be located, its events are dropped: ${String((caught as Error)?.message ?? caught)}`)
      return null
    }
  }

  const runFlush = async () => {
    while (pending.length > 0) {
      const batch = pending.splice(0, BATCH_SIZE)
      const unknown = [...new Set(batch.filter((item) => item.needsLocation && item.sessionID).map((item) => item.sessionID as string))]
      const where = new Map<string, SessionLocation | null>()
      await Promise.all(unknown.map(async (sid) => where.set(sid, await locate(sid))))
      // En orden: el estado del turno avanza aunque el evento no se entregue.
      const kept: Array<{ item: Pending; automation: boolean }> = []
      const firsts = new Map<string, Pending>()
      for (const item of batch) if (item.sessionID && (item.marker || IN_TURN.test(item.type)) && !firsts.has(item.sessionID)) firsts.set(item.sessionID, item)
      await Promise.all(
        [...firsts].map(async ([sid, item]) => {
          if (item.needsLocation && (!where.get(sid) || where.get(sid)?.workspaceID)) return
          await learnTurn(item)
        }),
      )
      for (const item of batch) {
        const location = item.needsLocation ? where.get(item.sessionID as string) : undefined
        const automation = applyTurn(item)
        if (item.needsLocation) {
          // Not located, or in a workspace: dropped. Another project: only for streams that ask for it (their scope decides at publish).
          if (!location || location.workspaceID) continue
          if (trimSlash(location.directory) !== trimSlash(options.directory) && !watchesOthers()) continue
          kept.push({ item: { ...item, directory: location.directory }, automation })
          continue
        }
        kept.push({ item, automation })
      }
      if (kept.length === 0) continue
      let answer: RedactAnswer
      try {
        answer = await options.redact(kept.map(({ item }) => ({ id: item.key, type: item.type, data: item.value })))
      } catch (caught) {
        answer = { error: String((caught as Error)?.message ?? caught) }
      }
      if (!Array.isArray(answer.events)) {
        log(`redaction unavailable, ${kept.length} event(s) not delivered: ${answer.error ?? "no answer"}`)
        continue
      }
      const byKey = new Map(answer.events.map((item) => [item.id, item]))
      for (const { item, automation } of kept) {
        const out = byKey.get(item.key)
        if (!out) continue
        const truncated = item.truncated || out.truncated
        const data =
          item.name === "apex.event"
            ? { ...item.meta, payload: out.data, ...(truncated ? { truncated: true } : {}) }
            : { type: item.type, data: out.data, ...(truncated ? { truncated: true } : {}) }
        publish(item.name, data, item.at, automation, item.directory)
      }
    }
  }

  const flush = (): Promise<void> => {
    if (!flushing) flushing = runFlush().finally(() => (flushing = null))
    return flushing
  }

  const schedule = () => {
    if (timer || flushing) return
    timer = setTimeout(() => {
      timer = null
      void flush()
    }, 0)
  }

  /** Antes de la cola: se suelta lo que nunca sale y se corta lo que no cabe en el RPC. */
  const enqueue = (item: Omit<Pending, "key" | "at" | "truncated"> & { readonly value: unknown }) => {
    let value = item.value
    let truncated = false
    if (item.name === "opencode.event" && isRecord(value)) value = dropSecrets(item.type, value)
    if ((JSON.stringify(value) ?? "").length > RAW_CAP) {
      value = { dropped: "event over 256 KB" }
      truncated = true
    }
    if (pending.length >= PENDING_CAP) {
      pending.shift()
      markGap()
    }
    pending.push({ ...item, key: `k${++keySeq}`, value, at: now(), truncated })
    schedule()
  }

  const streamOpen = (id: string | number, params: Record<string, unknown>) => {
    const name = params.name
    if (typeof name !== "string" || !EVENT_NAMES.has(name)) return error(id, NOT_FOUND, `Unknown event type ${String(name)}`)
    const args = isRecord(params.arguments) ? params.arguments : {}
    const checked = checkArgs(name as EventName, args)
    if (!checked.ok) return error(id, INVALID_PARAMS, checked.error)
    // The source the trigger asks for must be allowed (`events.sources`): a blocked one fails now, naming the setting.
    const asked: EventSource =
      name === "opencode.event" ? sourceOfPattern(String(checked.value.type)) : name === "credentials.changed" ? "opencode" : "external"
    if (!allowed.has(asked)) return error(id, INVALID_PARAMS, blockedMessage(asked))

    const stream: Stream = {
      id,
      name: name as EventName,
      args: checked.value,
      ...(checked.match ? { match: checked.match } : {}),
      bucket: new TokenBucket(now),
      dropped: 0,
      gap: false,
      after: 0,
      queued: 0,
      waiting: [],
      behind: false,
      pump: null,
    }
    const cursor = typeof params.cursor === "string" ? params.cursor : null
    streams.set(String(id), stream)
    syncHeartbeat()
    // Antes de mirar el cursor: si el feed estaba parado, este alta lo reabre y marca el hueco.
    options.onStreamsChanged?.(streams.size)

    if (stream.name === "callback.received") {
      // The daemon's store says what is unread after the cursor, from any run: nothing is missing, whatever opened first.
      stream.after = stream.queued = callbackAfter(cursor)
      askCallbacks(stream)
      send({
        method: "notifications/events/active",
        params: { cursor: cursorOf(stream), heartbeatMs, _meta: { [SUBSCRIPTION_ID]: id } },
      })
      pumpCallbacks(stream)
      return
    }

    let truncated = false
    let backlog: Entry[] = []
    if (cursor !== null) {
      // Cursor de otro arranque o ilegible: se sigue desde ahora, avisando del hueco.
      const [from, at] = cursor.split(".")
      const after = Number(at)
      if (from !== epoch || !Number.isInteger(after) || after < 0) truncated = true
      else {
        const oldest = buffer[0]?.seq ?? seq + 1
        truncated = after < oldest - 1 || after <= gapAt
        const maxAge = typeof params.maxAgeMs === "number" ? params.maxAgeMs : undefined
        backlog = buffer.filter((entry) => entry.seq > after && (maxAge === undefined || entry.at >= now() - maxAge))
      }
    }

    // A stream that names a session of a chosen project: if OpenCode says the session does not exist, the stream ends with an
    // error (a failed lookup is not an error: the stream stays).
    if (sessions && typeof stream.args.sessionID === "string" && stream.args.project !== undefined) {
      const wanted = stream.args.sessionID
      void sessions.resolve(wanted).then(
        (location) => {
          if (location !== null || streams.get(String(id)) !== stream) return
          closeStream(String(id))
          error(id, INVALID_PARAMS, `session ${wanted} does not exist`)
        },
        () => undefined,
      )
    }

    // The event that follows says it too: an automation sees the event's data, not this message.
    stream.gap = truncated
    send({
      method: "notifications/events/active",
      params: {
        cursor: cursor ?? head(),
        heartbeatMs,
        ...(truncated ? { truncated: true } : {}),
        _meta: { [SUBSCRIPTION_ID]: id },
      },
    })
    for (const entry of backlog) if (matches(stream, entry)) deliver(stream, entry)
  }

  const handle = (message: Record<string, unknown>) => {
    if (typeof message.method === "string" && message.id === undefined) {
      if (message.method === "notifications/cancelled") {
        const params = isRecord(message.params) ? message.params : {}
        closeStream(String(params.requestId))
      }
      return
    }
    const id = message.id as string | number
    const params = isRecord(message.params) ? message.params : {}
    switch (message.method) {
      case "server/discover":
        return reply(id, {
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "apex", version: "2.1" } },
          supportedVersions: [PROTOCOL_VERSION],
          capabilities: { extensions: { [EVENT_EXTENSION]: {} } },
        })
      case "initialize":
        return reply(id, {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {}, extensions: { [EVENT_EXTENSION]: {} } },
          serverInfo: { name: "apex", version: "2.1" },
        })
      case "ping":
        return reply(id, {})
      case "tools/list":
        return reply(id, { tools: [] })
      case "events/list":
        return reply(id, { events: EVENT_TYPES })
      case "events/stream":
        return streamOpen(id, params)
      default:
        return error(id, METHOD_NOT_FOUND, `Method not found: ${String(message.method)}`)
    }
  }

  // The heartbeat timer exists only while a stream is open: a project with no subscription costs no timer.
  let heartbeat: ReturnType<typeof setInterval> | null = null
  const syncHeartbeat = () => {
    if (heartbeatMs <= 0) return
    if (streams.size > 0 && !heartbeat) {
      heartbeat = setInterval(() => {
        for (const stream of streams.values())
          send({ method: "notifications/events/heartbeat", params: { cursor: cursorOf(stream), _meta: { [SUBSCRIPTION_ID]: stream.id } } })
      }, heartbeatMs)
      heartbeat.unref?.()
    } else if (streams.size === 0 && heartbeat) {
      clearInterval(heartbeat)
      heartbeat = null
    }
  }

  return {
    handle,
    ingestOpenCode: (raw) => {
      if (!isRecord(raw) || typeof raw.type !== "string") return
      const type = raw.type
      // Blocked source (default: other plugins): never read, never redacted, never delivered.
      if (!allowed.has(sourceOfType(type))) return
      const data = isRecord(raw.data) ? raw.data : {}
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      // Un evento de sesión sin location no pasa por la lista de permitidos: se localiza su sesión.
      const hasLocation = isRecord(raw.location) && typeof raw.location.directory === "string"
      const needsLocation = !hasLocation && type.startsWith("session.")
      const origin = hasLocation ? (raw.location as { directory: string }).directory : undefined
      const inWorkspace = hasLocation && typeof (raw.location as { workspaceID?: unknown }).workspaceID === "string" && (raw.location as { workspaceID: string }).workspaceID !== ""
      let directory: string | undefined
      if (needsLocation) {
        if (!sessionID) return
      } else if (isForProject({ type, location: raw.location }, options.directory)) directory = origin ?? options.directory
      // Another project's event: only when a stream asked for other projects (`project`), never from a workspace.
      else if (origin !== undefined && !inWorkspace && watchesOthers()) directory = origin
      else return
      const ownProject = directory !== undefined && trimSlash(directory) === trimSlash(options.directory)
      if (ownProject && type.startsWith("credential.")) {
        const name = typeof data.name === "string" ? data.name : typeof data.id === "string" ? data.id : null
        publish("credentials.changed", { action: type.slice("credential.".length), name })
      }
      if (ownProject && type === INGESTED_TYPE) {
        enqueue({
          name: "apex.event",
          type: INGESTED_TYPE,
          value: data.payload,
          meta: {
            id: data.id,
            source: data.source,
            ...(typeof data.type === "string" ? { type: data.type } : {}),
            receivedAt: data.receivedAt,
          },
          needsLocation: false,
          marker: null,
        })
      }
      enqueue({
        name: "opencode.event",
        type,
        value: data,
        meta: {},
        ...(sessionID ? { sessionID } : {}),
        ...(directory !== undefined ? { directory } : {}),
        needsLocation,
        marker: sessionID ? turnMarker(type, data) : null,
      })
    },
    ingestCallback: (data) => {
      if (!allowed.has("external")) return
      seq++
      const item = callbackItem(data)
      for (const stream of streams.values()) {
        if (stream.name !== "callback.received") continue
        queueCallback(stream, item)
        pumpCallbacks(stream)
      }
    },
    callbacksHead: (at) => {
      for (const stream of streams.values()) if (stream.queued > at) stream.after = stream.queued = 0
    },
    markGap,
    flush,
    close: () => {
      if (heartbeat) clearInterval(heartbeat)
      heartbeat = null
      if (timer) clearTimeout(timer)
      for (const stream of streams.values()) if (stream.pump) clearTimeout(stream.pump)
      streams.clear()
    },
    stats: () => ({ seq, streams: streams.size, callbackStreams: [...streams.values()].filter((stream) => stream.name === "callback.received").length, pending: pending.length, unresolved }),
  }
}

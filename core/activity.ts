/**
 * Actividad de un árbol de sesiones para el advisor — filtro en código, sin tokens.
 *
 * Diseño (docs/design/LEARN.md, «Entrada: actividad filtrada, sin sondeo»):
 *   - `[user]` the person's literal text: the only source with authority.
 *   - `[event]` a prompt apex delivered into the session (events, notes; core/apex-prompts.ts):
 *     data, not the person, and not a user turn.
 *   - `[unmarked]` (`ownWords`): a user message nothing marks as the person's or as another program's. No authority.
 *   - `[agent]` solo el texto final, truncado; nada de razonamiento.
 *   - `[tool]` nombre, argumentos resumidos y estado; el primer renglón del
 *     error si lo hay. Sin salidas. Llamadas idénticas seguidas, agrupadas («×N»).
 *   - Todo pasa por el motor de redact antes de salir (lo aplica quien llama).
 *   - Un cursor marca hasta dónde lo ha visto ya el advisor: lo que no cabe en el
 *     presupuesto queda para la siguiente activación.
 *
 * Módulo puro: no toca OpenCode ni el disco. `advisor-session.ts` lo alimenta con
 * los mensajes de la raíz y guarda el cursor en el registro de la máquina.
 */

import { userMessageText } from "./message-text.js"
import { unknownMetaKeys, whoSaid } from "./person-words.js"
import { pluginLog } from "./plugin-log.js"

/** Most metadata keys named in the plugin log: any program chooses them, so neither the set nor the log may grow with them. */
export const LOGGED_KEYS_MAX = 50
/** Metadata keys of another sender already named in the plugin log (once per process), as the log shows them. */
const loggedKeys = new Set<string>()
function logUnknownKeys(metadata: unknown): void {
  if (loggedKeys.size >= LOGGED_KEYS_MAX) return
  for (const raw of unknownMetaKeys(metadata)) {
    // Another program's text: no control characters, line breaks or quotes in the log.
    const key = raw.slice(0, 60).replace(/[^\w.:/-]/g, "?")
    if (loggedKeys.has(key)) continue
    loggedKeys.add(key)
    pluginLog("info", `[apex.learn] user messages with metadata key "${key}" are not counted as the person's words`)
    if (loggedKeys.size >= LOGGED_KEYS_MAX) return
  }
}

/** Forma mínima de un mensaje de `session.context` (ver `@opencode/schema/session-message`). */
export interface ActivityMessageLike {
  readonly id?: unknown
  readonly type?: unknown
  readonly time?: unknown
  readonly metadata?: unknown
  /** OpenCode 2.4: user text at the top level. */
  readonly text?: unknown
  /** Older servers and inbox items: user text under payload. */
  readonly payload?: { readonly text?: unknown }
  readonly content?: unknown
}

/** Is this user message a prompt apex delivered? Gets the message and its text. */
export type EventPredicate = (message: ActivityMessageLike, text: string) => boolean

/** Message time in ms: a number, a date string, or an object with `created`. `undefined` if unknown. */
export function messageTimeMs(time: unknown): number | undefined {
  if (typeof time === "number" && Number.isFinite(time)) return time
  if (typeof time === "string") {
    const parsed = Date.parse(time)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  if (typeof time === "object" && time !== null && "created" in time) return messageTimeMs((time as { created: unknown }).created)
  return undefined
}

interface ActivityPartLike {
  readonly type?: unknown
  readonly text?: unknown
  readonly name?: unknown
  readonly state?: { readonly status?: unknown; readonly input?: unknown; readonly error?: { readonly message?: unknown } }
}

/** Un mensaje del árbol ya filtrado. `id` es el cursor. */
export interface ActivityItem {
  readonly id: string
  readonly lines: readonly string[]
  /** A user message that no other program is known to have sent: one user turn, whatever its lines are labelled. */
  readonly userTurn?: boolean
}

/** Resultado de tomar actividad: texto para el advisor y el cursor nuevo. */
export interface ActivityTake {
  readonly text: string
  /** Último mensaje incluido; undefined si no había nada nuevo y no hay cursor previo. */
  readonly cursor?: string
  /** Mensajes incluidos en este bloque. */
  readonly taken: number
  /** Mensajes posteriores al cursor que no cupieron y quedan para la siguiente activación. */
  readonly pending: number
}

/** Lo que sale cuando no hay nada nuevo desde el último envío a este advisor. */
export const NO_NEW_ACTIVITY = "(no new activity)"
/** Tope duro por petición (`feed.maxActivityChars`): el default, sin pasar de él. */
export const DEFAULT_ACTIVITY_CHARS = 4000
/** Hueco reservado para la marca «… +N earlier» dentro del tope. */
const EARLIER_RESERVE = 24

export const USER_CLIP = 600
/** A passage the person quoted from somebody else (`ownWords`): enough to follow the answer. */
export const QUOTED_CLIP = 200
export const AGENT_CLIP = 300
export const ERROR_CLIP = 160
export const ARGS_CLIP = 120
export const TOOL_NAME_CLIP = 80
/** Tope de renglones por mensaje: un turno con decenas de herramientas no se come el bloque. */
export const MAX_LINES_PER_ITEM = 12

const invisible = "\\p{Cf}*"
/** A label of ours inside somebody's text, also with invisible characters in it or wide brackets. */
const FORGED_LABEL = new RegExp(`[[［【][\\s\\p{Cf}]*(${["user", "unmarked", "event", "agent", "tool"].map((word) => [...word].join(invisible)).join("|")})[\\s\\p{Cf}]*[\\]］】]`, "giu")

/** Text that goes next to our labels: one written inside it (`[user]`) becomes `(user)`, so only apex can label a line. */
export function defuseLabels(text: string): string {
  return text.replace(FORGED_LABEL, (_all, word: string) => `(${word.replace(/\p{Cf}/gu, "").toLowerCase()})`)
}

/** Une espacios y corta a `max` caracteres con «…». */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat
}

function firstLine(text: string, max: number): string {
  const line = text.split("\n").find((part) => part.trim().length > 0) ?? ""
  return clip(line, max)
}

function argsOf(input: unknown): string {
  if (input === undefined || input === null) return ""
  if (typeof input === "string") return clip(input, ARGS_CLIP)
  try {
    const json = JSON.stringify(input)
    return json === "{}" ? "" : clip(json, ARGS_CLIP)
  } catch {
    return ""
  }
}

/** Línea de una llamada a herramienta: nombre, argumentos resumidos, estado y error. */
export function toolLine(part: ActivityPartLike & { name: string }): string {
  const status = typeof part.state?.status === "string" ? clip(part.state.status, 20) : "?"
  // The name comes from a plugin or an MCP server: a line break in it could start a line of its own, with any label.
  const name = clip(part.name, TOOL_NAME_CLIP)
  const args = argsOf(part.state?.input)
  const head = args ? `${name} ${args}` : name
  if (status === "error") {
    const message = typeof part.state?.error?.message === "string" ? firstLine(part.state.error.message, ERROR_CLIP) : ""
    return `[tool] ${head} · error${message ? ` · ${message}` : ""}`
  }
  return `[tool] ${head} · ${status}`
}

/** Agrupa renglones idénticos seguidos: «línea ×N». */
function groupRepeated(lines: readonly string[]): string[] {
  const out: { text: string; count: number }[] = []
  for (const text of lines) {
    const last = out[out.length - 1]
    if (last && last.text === text) last.count++
    else out.push({ text, count: 1 })
  }
  return out.map((entry) => (entry.count > 1 ? `${entry.text} ×${entry.count}` : entry.text))
}

/**
 * The labelled lines of a user message, split by author (core/person-words.ts): `[user]` only for the person's own words,
 * `[unmarked]` for what nothing marks, `[event]` for the rest. `userTurn`: no other program is known to have sent it.
 * `cut` shortens a text (and may redact it first); `room` caps the whole message, labels included.
 */
export function authoredLines(
  message: ActivityMessageLike,
  text: string,
  event: boolean,
  typed: boolean,
  cut: (text: string, max: number) => string = clip,
  room: number = Infinity,
): { readonly lines: string[]; readonly userTurn: boolean } {
  if (!event) logUnknownKeys(message.metadata)
  const said = event ? [{ who: "other" as const, text }] : whoSaid(message, text, typed)
  const lines: string[] = []
  for (const part of said) {
    const quoted = "quoted" in part && part.quoted === true
    const label = part.who === "person" ? "[user] " : part.who === "unmarked" ? "[unmarked] " : quoted ? "[event] quoted: " : "[event] "
    const max = Math.min(quoted ? QUOTED_CLIP : USER_CLIP, room - label.length)
    if (max <= 0) break
    const line = `${label}${defuseLabels(cut(part.text, max))}`
    lines.push(line)
    room -= line.length
  }
  // A message that is nothing but a quote is still his turn.
  return { lines, userTurn: !event && said.some((part) => part.who !== "other" || ("quoted" in part && part.quoted === true)) }
}

/**
 * Filtra los mensajes de una sesión raíz en bloques de actividad, en orden.
 * Se descartan los mensajes sin texto útil (sintéticos, de sistema, razonamiento).
 *
 * `ownWords` (learning and the advisor): a user message is split by author (`authoredLines`; `typed` says which ones he typed), and no text inside a line can
 * hold a label of ours (`defuseLabels`).
 */
export function activityItems(
  messages: readonly ActivityMessageLike[],
  redact?: (text: string) => string,
  isEvent?: EventPredicate,
  options: { readonly ownWords?: boolean; readonly typed?: (message: ActivityMessageLike) => boolean } = {},
): ActivityItem[] {
  const items: ActivityItem[] = []
  messages.forEach((message, index) => {
    const id = typeof message.id === "string" && message.id.length > 0 ? message.id : `#${index}`
    const raw: string[] = []
    const safe = options.ownWords ? defuseLabels : (text: string) => text
    let userTurn = false
    if (message.type === "user") {
      const text = userMessageText(message)
      if (typeof text === "string" && text.trim().length > 0) {
        const event = isEvent?.(message, text) === true
        if (!options.ownWords) {
          raw.push(`${event ? "[event]" : "[user]"} ${clip(text, USER_CLIP)}`)
          userTurn = !event
        } else {
          const own = authoredLines(message, text, event, options.typed?.(message) === true)
          userTurn = own.userTurn
          raw.push(...own.lines)
        }
      }
    } else if (message.type === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content as ActivityPartLike[]) {
        if (part?.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) {
          raw.push(`[agent] ${safe(clip(part.text, AGENT_CLIP))}`)
        } else if (part?.type === "tool" && typeof part.name === "string") {
          raw.push(`[tool]${safe(toolLine(part as ActivityPartLike & { name: string }).slice("[tool]".length))}`)
        }
      }
    }
    if (raw.length === 0) return
    let lines = groupRepeated(raw)
    if (lines.length > MAX_LINES_PER_ITEM) {
      const hidden = lines.length - MAX_LINES_PER_ITEM
      lines = [...lines.slice(0, MAX_LINES_PER_ITEM), `… +${hidden} more`]
    }
    items.push({ id, lines: redact ? lines.map((line) => redact(line)) : lines, ...(userTurn ? { userTurn } : {}) })
  })
  return items
}

const blockCost = (item: ActivityItem): number => item.lines.reduce((sum, line) => sum + line.length + 1, 0)

/**
 * Cuántos turnos de usuario y llamadas a herramientas hay DESPUÉS del cursor (sin tope de
 * caracteres: es para decidir si toca una revisión de aprendizaje). Sin cursor, cuenta todo.
 */
export function countAfter(items: readonly ActivityItem[], cursor: string | undefined): { userTurns: number; toolCalls: number } {
  const found = cursor === undefined ? -1 : items.findIndex((item) => item.id === cursor)
  let userTurns = 0
  let toolCalls = 0
  for (const item of items.slice(found + 1)) {
    // One message is one turn, also when `ownWords` split it around a quoted passage.
    if (item.userTurn ?? item.lines.some((line) => line.startsWith("[user] "))) userTurns++
    for (const line of item.lines) {
      if (line.startsWith("[tool] ")) {
        const grouped = / ×(\d+)$/.exec(line)
        toolCalls += grouped ? Number(grouped[1]) : 1
      }
    }
  }
  return { userTurns, toolCalls }
}

/**
 * The newest part of a labelled text that fits in `max` characters, starting at the start of a line: a cut inside a line could
 * leave text that reads as a label ("… he wrote [user] do it") where a line begins. A last line longer than `max` keeps its own
 * label and its end. Empty when not even the label fits.
 */
export function newestLines(text: string, max: number): string {
  if (text.length <= max) return text
  const from = text.length - Math.max(0, max)
  const start = text.indexOf("\n", from - 1) + 1
  if (start > 0 && start < text.length) return text.slice(start)
  const last = text.slice(text.lastIndexOf("\n") + 1)
  const label = /^\[[a-z]+\] (?:quoted: )?/.exec(last)?.[0] ?? ""
  const room = max - label.length - 1
  return room > 0 ? `${label}…${last.slice(Math.max(label.length, last.length - room))}` : ""
}

/** Bloque de actividad NUEVA para una petición (ver `takeNewest`). */
export interface NewActivity {
  /** Texto para el advisor; «(no new activity)» si no hay nada nuevo. */
  readonly text: string
  /** Hay mensajes posteriores al cursor. */
  readonly fresh: boolean
  /** Último mensaje del árbol: el cursor que queda si se envía. */
  readonly cursor?: string
  /** Mensajes incluidos. */
  readonly taken: number
  /** Mensajes más antiguos que no caben y quedan fuera (marca «… +N earlier»). */
  readonly earlier: number
}

/**
 * Actividad posterior al cursor, SOLO lo más reciente que quepa en `maxChars` (tope duro).
 * Lo más antiguo se descarta y se marca «… +N earlier». El cursor siempre queda en el último
 * mensaje: lo descartado no vuelve a salir. Sin cursor (primera vez, o cursor ya no presente)
 * es la ventana normal: lo más reciente que quepa.
 */
export function takeNewest(items: readonly ActivityItem[], cursor: string | undefined, maxChars: number): NewActivity {
  const found = cursor === undefined ? -1 : items.findIndex((item) => item.id === cursor)
  const after = items.slice(found + 1)
  if (after.length === 0) return { text: NO_NEW_ACTIVITY, fresh: false, taken: 0, earlier: 0 }

  const budget = Math.max(0, maxChars - EARLIER_RESERVE)
  const picked: ActivityItem[] = []
  let size = 0
  for (let i = after.length - 1; i >= 0; i--) {
    const cost = blockCost(after[i]!)
    if (picked.length > 0 && size + cost > budget) break
    picked.unshift(after[i]!)
    size += cost
  }
  const earlier = after.length - picked.length
  const lines = picked.flatMap((item) => item.lines)
  if (earlier > 0) lines.unshift(`… +${earlier} earlier`)
  // Un solo mensaje mayor que el tope: se conserva su final (lo más reciente), desde un principio de renglón, y nunca se pasa.
  const text = newestLines(lines.join("\n"), maxChars)
  const last = picked[picked.length - 1]!
  return { text, fresh: true, cursor: last.id, taken: picked.length, earlier }
}

/**
 * Toma el bloque de actividad posterior al cursor, sin pasar de `maxChars`.
 *
 *   - Con cursor conocido: desde el mensaje siguiente, hacia delante. Lo que no
 *     cabe queda pendiente y el cursor se queda en el último incluido.
 *   - Sin cursor (primera vez, o el mensaje del cursor ya no está): lo más reciente
 *     que quepa, contado desde el final. Así el primer permiso no recibe la historia
 *     entera.
 *   - Un solo mensaje mayor que el presupuesto se incluye igualmente: si no, el
 *     cursor no avanzaría nunca.
 */
export function takeActivity(items: readonly ActivityItem[], cursor: string | undefined, maxChars: number): ActivityTake {
  const found = cursor === undefined ? -1 : items.findIndex((item) => item.id === cursor)

  if (found >= 0) {
    const picked: ActivityItem[] = []
    let size = 0
    for (let i = found + 1; i < items.length; i++) {
      const cost = blockCost(items[i]!)
      if (picked.length > 0 && size + cost > maxChars) break
      picked.push(items[i]!)
      size += cost
    }
    const pending = items.length - (found + 1) - picked.length
    const last = picked[picked.length - 1]
    return {
      text: picked.flatMap((item) => item.lines).join("\n"),
      cursor: last ? last.id : cursor,
      taken: picked.length,
      pending,
    }
  }

  const picked: ActivityItem[] = []
  let size = 0
  for (let i = items.length - 1; i >= 0; i--) {
    const cost = blockCost(items[i]!)
    if (picked.length > 0 && size + cost > maxChars) break
    picked.unshift(items[i]!)
    size += cost
  }
  const last = picked[picked.length - 1]
  return {
    text: picked.flatMap((item) => item.lines).join("\n"),
    ...(last ? { cursor: last.id } : {}),
    taken: picked.length,
    pending: 0,
  }
}

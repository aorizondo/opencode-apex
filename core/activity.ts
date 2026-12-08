/**
 * Actividad de un árbol de sesiones para el advisor — filtro en código, sin tokens.
 *
 * Diseño (docs/design/LEARN.md, «Entrada: actividad filtrada, sin sondeo»):
 *   - `[usuario]` el texto literal de la persona: la única fuente con autoridad.
 *   - `[agente]` solo el texto final, truncado; nada de razonamiento.
 *   - `[herramienta]` nombre, argumentos resumidos y estado; el primer renglón del
 *     error si lo hay. Sin salidas. Llamadas idénticas seguidas, agrupadas («×N»).
 *   - Todo pasa por el motor de redact antes de salir (lo aplica quien llama).
 *   - Un cursor marca hasta dónde lo ha visto ya el advisor: lo que no cabe en el
 *     presupuesto queda para la siguiente activación.
 *
 * Módulo puro: no toca OpenCode ni el disco. `advisor-session.ts` lo alimenta con
 * los mensajes de la raíz y guarda el cursor en el registro de la máquina.
 */

/** Forma mínima de un mensaje de `session.context` (ver `@opencode/schema/session-message`). */
export interface ActivityMessageLike {
  readonly id?: unknown
  readonly type?: unknown
  readonly payload?: { readonly text?: unknown }
  readonly content?: unknown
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

export const USER_CLIP = 600
export const AGENT_CLIP = 300
export const ERROR_CLIP = 160
export const ARGS_CLIP = 120
/** Tope de renglones por mensaje: un turno con decenas de herramientas no se come el bloque. */
export const MAX_LINES_PER_ITEM = 12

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
  const status = typeof part.state?.status === "string" ? part.state.status : "?"
  const args = argsOf(part.state?.input)
  const head = args ? `${part.name} ${args}` : part.name
  if (status === "error") {
    const message = typeof part.state?.error?.message === "string" ? firstLine(part.state.error.message, ERROR_CLIP) : ""
    return `[herramienta] ${head} · error${message ? ` · ${message}` : ""}`
  }
  return `[herramienta] ${head} · ${status}`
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
 * Filtra los mensajes de una sesión raíz en bloques de actividad, en orden.
 * Se descartan los mensajes sin texto útil (sintéticos, de sistema, razonamiento).
 */
export function activityItems(messages: readonly ActivityMessageLike[], redact?: (text: string) => string): ActivityItem[] {
  const items: ActivityItem[] = []
  messages.forEach((message, index) => {
    const id = typeof message.id === "string" && message.id.length > 0 ? message.id : `#${index}`
    const raw: string[] = []
    if (message.type === "user") {
      const text = message.payload?.text
      if (typeof text === "string" && text.trim().length > 0) raw.push(`[usuario] ${clip(text, USER_CLIP)}`)
    } else if (message.type === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content as ActivityPartLike[]) {
        if (part?.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) {
          raw.push(`[agente] ${clip(part.text, AGENT_CLIP)}`)
        } else if (part?.type === "tool" && typeof part.name === "string") {
          raw.push(toolLine(part as ActivityPartLike & { name: string }))
        }
      }
    }
    if (raw.length === 0) return
    let lines = groupRepeated(raw)
    if (lines.length > MAX_LINES_PER_ITEM) {
      const hidden = lines.length - MAX_LINES_PER_ITEM
      lines = [...lines.slice(0, MAX_LINES_PER_ITEM), `… +${hidden} más`]
    }
    items.push({ id, lines: redact ? lines.map((line) => redact(line)) : lines })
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
    for (const line of item.lines) {
      if (line.startsWith("[usuario] ")) userTurns++
      else if (line.startsWith("[herramienta] ")) {
        const grouped = / ×(\d+)$/.exec(line)
        toolCalls += grouped ? Number(grouped[1]) : 1
      }
    }
  }
  return { userTurns, toolCalls }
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

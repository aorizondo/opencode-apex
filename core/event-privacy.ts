/**
 * Privacidad de los eventos que llegan a las automations (servidor MCP `apex`, mcp/).
 *
 * Dos capas con la misma regla. La child (mcp/events-core.ts) quita antes de enviar lo que
 * nunca debe salir de OpenCode, y el RPC `apex/redact` (en proceso, con el motor de
 * redacción) vuelve a quitarlo, redacta y acota. Orden: soltar → redactar → acotar. Acotar
 * antes podría cortar un secreto a la mitad y dejar su prefijo sin marcar.
 */

/** Tope por string (caracteres). */
export const STRING_CAP = 2 * 1024
/** Tope del evento entero, ya redactado y acotado. */
export const EVENT_CAP = 16 * 1024
/** Tope de lo que la child manda al RPC: por encima ni se envía (sin redactar no se puede acotar). */
export const RAW_CAP = 256 * 1024

const ID_KEY = /(^id$|ID$|Id$)/
const MAX_DEPTH = 32

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Solo identificadores (`id`, `*ID`, `*Id`) y escalares cortos. */
export function idsOnly(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    if (!ID_KEY.test(key)) continue
    if (typeof value === "string" && value.length <= 200) out[key] = value
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value
  }
  return out
}

/**
 * Lo que nunca sale de OpenCode, por tipo de evento: respuestas de formularios, valores de
 * campos, argumentos y salida de herramientas, salida de shell, texto del modelo (deltas) e
 * información de PTY. Sin tipo que coincida, el dato pasa tal cual (luego lo redacta el motor).
 */
export function dropSecrets(type: string, data: Record<string, unknown>): Record<string, unknown> {
  if (type === "form.replied") {
    const rest = { ...data }
    delete rest.answer
    return rest
  }
  if (
    type === "form.created" ||
    type.startsWith("session.tool.input.") ||
    type === "session.tool.progress" ||
    type === "session.tool.success" ||
    type === "session.shell.ended" ||
    type.endsWith(".delta")
  )
    return idsOnly(data)
  if (type.startsWith("pty.")) {
    const rest = { ...data }
    delete rest.info
    return rest
  }
  return data
}

/** Payload de un evento nativo de OpenCode antes de entrar al bus en memoria (index.ts): sin secretos. */
export function opencodeBusPayload(type: string, data: Record<string, unknown>): Record<string, unknown> {
  return dropSecrets(type, data)
}

/** Aplica `fn` a cada string del valor (no a las claves). Profundidad acotada. */
export function mapStrings(value: unknown, fn: (text: string) => string, depth = 0): unknown {
  if (typeof value === "string") return fn(value)
  if (depth > MAX_DEPTH) return null
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn, depth + 1))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, fn, depth + 1)]))
  return value
}

/** Acota cada string a STRING_CAP y, si el valor entero pasa de EVENT_CAP, lo sustituye por un aviso. */
export function capValue(value: unknown): { value: unknown; truncated: boolean } {
  let truncated = false
  const capped = mapStrings(value, (text) => {
    if (text.length <= STRING_CAP) return text
    truncated = true
    return text.slice(0, STRING_CAP)
  })
  if ((JSON.stringify(capped) ?? "").length <= EVENT_CAP) return { value: capped, truncated }
  return { value: { dropped: "event over 16 KB" }, truncated: true }
}

export interface EventItem {
  readonly id: string
  /** Tipo nativo de OpenCode (o `rpc.apex.ingested`): decide qué se suelta. */
  readonly type: string
  readonly data: unknown
}

export interface RedactedItem {
  readonly id: string
  readonly data: unknown
  readonly truncated: boolean
}

/** Lo que hace el RPC `apex/redact`: soltar, redactar y acotar cada evento. `redactText` es el motor. */
export function redactEvents(items: readonly EventItem[], redactText: (text: string) => string): RedactedItem[] {
  return items.map((item) => {
    const dropped = isRecord(item.data) ? dropSecrets(item.type, item.data) : item.data
    const capped = capValue(mapStrings(dropped, redactText))
    return { id: item.id, data: capped.value, truncated: capped.truncated }
  })
}

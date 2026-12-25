/**
 * apex UI — llamadas HTTP a su propio servidor para `session.form.*` (docs/design/UI.md).
 *
 * El contexto del plugin no expone `session.form` (ROADMAP fase 0, #19): apex lo pide por
 * HTTP al servidor de OpenCode, igual que el advisor (`serverCall` en advisor.ts). Basic
 * `opencode:<password>`, y `location[directory]` en la query, como el RPC de apex.
 */

import { readServerPassword, resolveServerEndpoint } from "./server-endpoint.js"
import type { Answer, FormDraft, RemoteState } from "./ui-forms.js"

export interface ServerReply {
  status: number
  body: unknown
}

/** Llamada JSON al servidor; null si no hay servidor alcanzable o password. */
export type ServerJson = (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown) => Promise<ServerReply | null>

/** Cliente para el directorio dado (la dirección y el password se resuelven en cada llamada). `timeoutMs`: espera máxima por llamada. */
export function serverJson(directory: string, timeoutMs = 5000): ServerJson {
  return async (method, path, body) => {
    const endpoint = resolveServerEndpoint({ directory })
    const password = readServerPassword(endpoint.auth.password)
    if (!endpoint.baseUrl || !password) return null
    const separator = path.includes("?") ? "&" : "?"
    const url = `${endpoint.baseUrl.replace(/\/+$/, "")}${path}${separator}location%5Bdirectory%5D=${encodeURIComponent(directory)}`
    try {
      const response = await fetch(url, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${endpoint.auth.username}:${password}`).toString("base64")}`,
          "content-type": "application/json",
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await response.text()
      let parsed: unknown = undefined
      if (text) {
        try {
          parsed = JSON.parse(text)
        } catch {
          parsed = text
        }
      }
      return { status: response.status, body: parsed }
    } catch {
      return null
    }
  }
}

/** Respuesta binaria del servidor (generate.speech devuelve los bytes del audio), o null si no se pudo llamar. */
export type ServerBytes = (path: string, body: unknown, signal?: AbortSignal) => Promise<{ status: number; bytes: Uint8Array } | null>

/** Cliente binario (POST JSON, respuesta en bytes) para el directorio dado. El signal lo para el llamador. */
export function serverBytes(directory: string): ServerBytes {
  return async (path, body, signal) => {
    const response = await postJson(directory, path, body, signal)
    if (!response) return null
    try {
      return await binaryReply(response)
    } catch {
      return null
    }
  }
}

/** The POST of `serverBytes` and `serverStream`: the reply, not yet read. Null when no server or password, or the call failed. */
async function postJson(directory: string, path: string, body: unknown, signal?: AbortSignal): Promise<Response | null> {
  const endpoint = resolveServerEndpoint({ directory })
  const password = readServerPassword(endpoint.auth.password)
  if (!endpoint.baseUrl || !password) return null
  const separator = path.includes("?") ? "&" : "?"
  const url = `${endpoint.baseUrl.replace(/\/+$/, "")}${path}${separator}location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  try {
    return await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${endpoint.auth.username}:${password}`).toString("base64")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    })
  } catch {
    return null
  }
}

/** A binary reply as it arrives: the status, the content type, and the body's chunks (read them all, or abort `signal`). */
export interface ServerStreamReply {
  status: number
  type: string
  chunks: AsyncIterable<Uint8Array>
}

export type ServerStream = (path: string, body: unknown, signal: AbortSignal) => Promise<ServerStreamReply | null>

/** Like `serverBytes`, but hands over the body chunk by chunk (the speech route streams the audio as the provider makes it). */
export function serverStream(directory: string): ServerStream {
  return async (path, body, signal) => {
    const response = await postJson(directory, path, body, signal)
    if (!response) return null
    const reader = response.body?.getReader()
    return {
      status: response.status,
      type: response.headers.get("content-type") ?? "",
      chunks: (async function* () {
        if (!reader) return
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) return
            if (value.byteLength > 0) yield value
          }
        } finally {
          void reader.cancel().catch(() => {})
        }
      })(),
    }
  }
}

/** Largest binary reply read (speech audio). Bigger replies are refused, not buffered. */
export const MAX_BINARY_REPLY_BYTES = 16 * 1024 * 1024

/**
 * A binary reply read up to MAX_BINARY_REPLY_BYTES. A declared `content-length` over the cap is refused before the
 * body is read; without one, reading stops as soon as the cap is passed. A refused reply is a 413 with no bytes, so
 * the caller treats it as a failure. One log line, never the body.
 */
export async function binaryReply(response: Response): Promise<{ status: number; bytes: Uint8Array }> {
  const declared = response.headers.get("content-length")
  const bytes = declared !== null && Number(declared) > MAX_BINARY_REPLY_BYTES ? null : await readCapped(response, MAX_BINARY_REPLY_BYTES)
  if (bytes) return { status: response.status, bytes }
  console.warn(`[apex] binary reply over ${MAX_BINARY_REPLY_BYTES} bytes refused (HTTP ${response.status})`)
  void response.body?.cancel().catch(() => {})
  return { status: 413, bytes: new Uint8Array(0) }
}

/** The body up to `max` bytes, or null as soon as it passes the cap (the rest is not read). */
async function readCapped(response: Response, max: number): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * Metadatos por defecto de todo formulario de apex. Verificado en vivo el 2026-12-09 con la app 2.4.6: sin
 * `kind` la app no pintaba ninguno; con `kind: "question"`, las casillas (multiselect) sí; un campo boolean solo
 * mostraba el botón de enviar. Las apps 0.9.13 (Android, iOS) muestran también los formularios con otro `kind`.
 * Los borradores de credenciales lo sobrescriben (`metadata.kind` nunca es "question"): así OpenCode no manda
 * push ni ofrece `inlineReply` para ellos (push/watcher.ts:175-177).
 */
export const FORM_METADATA = { kind: "question", source: "apex" } as const

/** Crea el formulario en la sesión y devuelve su ID (`frm_…`), o null si no se pudo. */
export async function createForm(call: ServerJson, sessionID: string, draft: FormDraft): Promise<string | null> {
  const reply = await call("POST", `/api/session/${encodeURIComponent(sessionID)}/form`, {
    title: draft.title,
    metadata: { ...FORM_METADATA, ...(draft.metadata ?? {}) },
    fields: draft.fields,
  })
  if (!reply || reply.status >= 300) return null
  const id = (reply.body as { data?: { id?: unknown } } | undefined)?.data?.id
  return typeof id === "string" && id.startsWith("frm_") ? id : null
}

/**
 * Cancela un formulario abierto (session.form.cancel). Se usa cuando otra vía de respuesta gana
 * (cred-ui.ts, carrera de «always»). true si el servidor lo aceptó.
 */
export async function cancelForm(call: ServerJson, sessionID: string, formID: string, message: string): Promise<boolean> {
  const reply = await call("DELETE", `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}?message=${encodeURIComponent(message)}`)
  return reply !== null && reply.status < 300
}

/**
 * Estado remoto de un formulario: `missing` si el servidor responde 404, null si no se pudo
 * consultar (en ese caso no se toca nada).
 */
export async function getForm(call: ServerJson, sessionID: string, formID: string): Promise<RemoteState | "missing" | null> {
  const reply = await call("GET", `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`)
  if (!reply) return null
  if (reply.status === 404) return "missing"
  if (reply.status >= 300) return null
  const state = (reply.body as { data?: { state?: { status?: unknown; answer?: unknown } } } | undefined)?.data?.state
  if (state?.status === "pending") return { status: "pending" }
  if (state?.status === "cancelled") return { status: "cancelled" }
  if (state?.status === "answered" && typeof state.answer === "object" && state.answer !== null) {
    return { status: "answered", answer: state.answer as Answer }
  }
  return null
}

/** URL base del servidor de OpenCode que atiende este directorio (sin credenciales), o undefined. */
export function currentServer(directory: string): string | undefined {
  const base = resolveServerEndpoint({ directory }).baseUrl
  return base ? base.replace(/\/+$/, "") : undefined
}

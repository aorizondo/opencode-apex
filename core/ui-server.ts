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
export type ServerJson = (method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => Promise<ServerReply | null>

/** Cliente para el directorio dado (la dirección y el password se resuelven en cada llamada). */
export function serverJson(directory: string): ServerJson {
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
        signal: AbortSignal.timeout(5000),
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

/**
 * Metadatos que exige la app para pintar un formulario: sin `kind: "question"` (o "websearch.provider")
 * el cliente lo ignora. Verificado en vivo el 2026-12-09 con la app 2.4.6: sin la marca no se veía
 * ninguno; con ella, las casillas (multiselect) sí; un campo boolean solo mostraba el botón de enviar.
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

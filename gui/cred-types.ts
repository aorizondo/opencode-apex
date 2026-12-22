/**
 * Copia de los tipos del RPC `apex-ui` que usa la GUI de Desktop (gui/init.ts). Desktop lee solo la carpeta
 * `gui/`, así que no puede importar ../rpc-ui.ts. Si cambia el contrato en rpc-ui.ts y core/cred-ui.ts, cambiar aquí.
 * Solo tipos: ningún valor sale de este fichero.
 */

export const RPC_ID = "apex-ui"
export const CRED_REQUEST_EVENT = "rpc.apex-ui.cred.request"
export const CRED_SETTLED_EVENT = "rpc.apex-ui.cred.settled"

export interface CredRequestField {
  key: string
  title: string
  secret: boolean
  required?: boolean
  /** Campo de elección: solo estos valores (select). */
  oneOf?: string[]
}

/** Evento `cred.request`: solo metadatos públicos. Nunca valores ni token. */
export interface CredRequestEvent {
  requestID: string
  sessionID: string
  /** Carpeta de la sesión: la clave con la que apex reclama, envía y cancela. */
  directory?: string
  kind: "entry" | "show" | "approve"
  mode?: "add" | "edit"
  name: string
  title?: string
  description?: string
  reason?: string
  fields?: CredRequestField[]
  items?: { name: string; field: string }[]
  options?: { id: string; label: string }[]
  writesCheckbox?: boolean
}

/** Respuesta de `cred.claim` con éxito: solo para la UI que reclamó. */
export interface CredClaimGranted {
  status: "granted"
  token: string
  kind: "entry" | "show" | "approve"
  mode?: "add" | "edit"
  name: string
  title?: string
  description?: string
  reason?: string
  fields?: (CredRequestField & { value?: string })[]
  items?: { name: string; field: string }[]
  options?: { id: string; label: string }[]
  writesCheckbox?: boolean
  /** Optional: a phone page or form is also open for this request. The card then says answering here closes it. */
  phoneOpen?: boolean
}

export type CredClaimOutput = CredClaimGranted | { status: "claimed" | "fallback" | "gone" } | { error: string }

/** Respuesta de `cred.submit` / `cred.cancel`. Un show aprobado trae `items` (con valores) solo a esa llamada. */
export interface CredReply {
  status: "accepted" | "cancelled" | "gone" | "refused" | "invalid" | "error"
  error?: string
  items?: { name: string; field: string; value: string }[]
}

/** Respuesta de `cred.pending`: las peticiones abiertas de la carpeta (y sesión) dadas, en el formato de `cred.request`. */
export interface CredPendingOutput {
  requests: CredRequestEvent[]
}

/** Evento `cred.settled`: solo el ID. */
export interface CredSettledEvent {
  requestID: string
}

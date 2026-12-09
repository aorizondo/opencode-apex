/**
 * Reparto de eventos del bus de OpenCode entre las instancias del plugin del proceso.
 *
 * El bus es global: cada instancia (una por directorio, más la del advisor) recibe TODOS los eventos.
 * Un efecto secundario (un prompt, un volcado, un turno del cortacircuitos) debe ocurrir una sola vez:
 * la primera instancia que reclama el evento lo trata y las demás lo saltan. Sin esto, cada turno del
 * advisor contaba como 1 éxito y N-1 «turno sin respuesta», y el cortacircuitos se abría tras cada decisión.
 *
 * Clave: el `id` del sobre del evento. Es `Event.ID` en el tipo generado
 * (node_modules/@opencode/client/dist/effect/generated/client.d.ts: todas las variantes lo declaran) y
 * es el mismo para todas las instancias, porque es el mismo objeto del bus. Sin id, clave compuesta por
 * tipo, instante de creación, sesión y secuencia durable: también coincide entre instancias para un mismo
 * evento y difiere entre eventos distintos.
 *
 * Ámbito: celda de proceso (`Symbol.for`), con caducidad y tope de tamaño. Solo para estado que también
 * es de proceso; si el estado que toca el efecto vive en la instancia, el evento se filtra por directorio.
 */

const CLAIM_CELL = Symbol.for("apex.events.claimed.v1")

/** Tiempo que un evento queda reclamado: basta para que todas las instancias lo vean. */
export const CLAIM_TTL_MS = 10 * 60_000
/** Tope de claves guardadas; al pasarlo se olvidan las más antiguas. */
export const CLAIM_MAX = 2000

function claims(): Map<string, number> {
  const holder = globalThis as Record<symbol, Map<string, number> | undefined>
  return (holder[CLAIM_CELL] ??= new Map())
}

/** True solo para la primera llamada con esa clave (dentro del plazo). */
export function claimEvent(key: string, now = Date.now()): boolean {
  const claimed = claims()
  // Las claves se insertan en orden de tiempo: las caducadas van al principio.
  for (const [old, at] of claimed) {
    if (now - at < CLAIM_TTL_MS) break
    claimed.delete(old)
  }
  const at = claimed.get(key)
  if (at !== undefined && now - at < CLAIM_TTL_MS) return false
  claimed.delete(key)
  claimed.set(key, now)
  while (claimed.size > CLAIM_MAX) {
    const oldest = claimed.keys().next().value
    if (oldest === undefined) break
    claimed.delete(oldest)
  }
  return true
}

/**
 * Clave de un evento para un ámbito (cada suscripción reclama con el suyo, para que dos suscripciones
 * que miran el mismo evento no se quiten el reclamo).
 */
export function eventKey(event: unknown, scope: string): string {
  const e = (event ?? {}) as {
    id?: unknown
    type?: unknown
    created?: unknown
    data?: { sessionID?: unknown } | null
    durable?: { seq?: unknown } | null
  }
  if (typeof e.id === "string" && e.id) return `${scope}|${e.id}`
  const session = typeof e.data?.sessionID === "string" ? e.data.sessionID : ""
  return `${scope}|${String(e.type ?? "")}|${String(e.created ?? "")}|${session}|${String(e.durable?.seq ?? "")}`
}

/**
 * ¿Trata esta instancia el evento? `skip` marca los eventos de otro directorio (ver `isForeignEvent` en
 * events.ts): se comprueba ANTES de reclamar, porque si la instancia ajena reclamara primero el evento se
 * perdería. Devuelve true solo si esta instancia es la que lo trata.
 */
export function claimForInstance(event: unknown, scope: string, options: { skip?: boolean; now?: number } = {}): boolean {
  if (options.skip) return false
  return claimEvent(eventKey(event, scope), options.now)
}

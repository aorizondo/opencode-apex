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

import { pluginLog } from "./plugin-log.js"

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
 * que miran el mismo evento no se quiten el reclamo). Undefined si el evento no tiene id ni instante de
 * creación y secuencia: sin eso no hay forma de reconocer el mismo evento en otra instancia.
 */
export function eventKey(event: unknown, scope: string): string | undefined {
  const e = (event ?? {}) as {
    id?: unknown
    type?: unknown
    created?: unknown
    data?: { sessionID?: unknown } | null
    durable?: { seq?: unknown } | null
  }
  if (typeof e.id === "string" && e.id) return `${scope}|${e.id}`
  if (typeof e.created !== "number" || typeof e.durable?.seq !== "number") return undefined
  const session = typeof e.data?.sessionID === "string" ? e.data.sessionID : ""
  return `${scope}|${String(e.type ?? "")}|${e.created}|${session}|${e.durable.seq}`
}

const UNKEYED_WARNED_KEY = Symbol.for("apex.events.unkeyed-warned.v1")

/** Aviso único por proceso: un evento sin clave se trata en cada instancia (se deja pasar, no se pierde). */
function warnUnkeyedOnce(scope: string): void {
  const bag = globalThis as Record<symbol, boolean | undefined>
  if (bag[UNKEYED_WARNED_KEY]) return
  bag[UNKEYED_WARNED_KEY] = true
  pluginLog("warn", `[apex.events] event without id, creation or sequence (${scope}): handled in each instance, no sharing`)
}

/**
 * ¿Trata esta instancia el evento? `skip` marca los eventos de otro directorio (ver `isForeignEvent` en
 * events.ts): se comprueba ANTES de reclamar, porque si la instancia ajena reclamara primero el evento se
 * perdería. Sin clave (ni id ni creación y secuencia) se deja pasar: mejor un duplicado que un evento
 * perdido. Devuelve true si esta instancia debe tratarlo.
 */
export function claimForInstance(event: unknown, scope: string, options: { skip?: boolean; now?: number } = {}): boolean {
  if (options.skip) return false
  const key = eventKey(event, scope)
  if (key === undefined) {
    warnUnkeyedOnce(scope)
    return true
  }
  return claimEvent(key, options.now)
}

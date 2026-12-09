/**
 * Marca de los `ask` que NO convierte un grant (core/grants.ts): los que pone una regla
 * explícita del guard (p. ej. git-ops `git push --force*`) o un choque en paralelo del advisor.
 *
 * Dos marcas:
 *   - WeakSet sobre el propio objeto del evento: el host pasa el mismo objeto a todos los hooks
 *     de `permission.evaluate`, así que el hook de grants lo ve.
 *   - Nota de proceso (`Symbol.for`, como core/advisor-session.ts): el evento `permission.asked`
 *     llega después, sin el objeto, así que se reconoce por sesión + acción + recursos. Un
 *     «una vez» sobre una petición forzada no crea grant (core/grants.ts, handlePermissionEvent).
 */

const forced = new WeakSet<object>()
const NOTE_KEY = Symbol.for("apex.grants.forced.v1")
const NOTE_TTL_MS = 2 * 60 * 1000
const NOTE_MAX = 500

function notes(): Map<string, number> {
  const holder = globalThis as Record<symbol, Map<string, number> | undefined>
  return (holder[NOTE_KEY] ??= new Map())
}

function noteKey(sessionID: string, action: string, resources: readonly string[]): string {
  return [sessionID, action, ...resources].join("\n")
}

/** Marca el evento como `ask` forzado: ni grants ni, en general, nada que lo rebaje. */
export function markForcedAsk(event: object): void {
  forced.add(event)
  const e = event as { sessionID?: unknown; action?: unknown; resources?: unknown }
  if (typeof e.sessionID !== "string" || typeof e.action !== "string" || !Array.isArray(e.resources)) return
  const map = notes()
  if (map.size >= NOTE_MAX) {
    const oldest = map.keys().next()
    if (!oldest.done) map.delete(oldest.value)
  }
  map.set(noteKey(e.sessionID, e.action, e.resources.filter((r): r is string => typeof r === "string")), Date.now())
}

export function isForcedAsk(event: object): boolean {
  return forced.has(event)
}

/** ¿Hubo un `ask` forzado para esta petición hace poco? (la nota no se consume: varias instancias la leen). */
export function wasForced(sessionID: string, action: string, resources: readonly string[], now: number = Date.now()): boolean {
  const at = notes().get(noteKey(sessionID, action, resources))
  return at !== undefined && now - at < NOTE_TTL_MS
}

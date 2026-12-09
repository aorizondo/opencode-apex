/**
 * Una sola ejecución en curso por clave, compartida por todas las instancias del plugin del proceso
 * (celda en globalThis). Las llamadas simultáneas reciben la misma promesa. Visto en vivo el
 * 2026-12-09: sin esto, varias peticiones a la vez creaban hasta 8 sesiones advisor para la misma raíz.
 */

const CELL = Symbol.for("apex.single-flight.v1")

function inflight(): Map<string, Promise<unknown>> {
  const bag = globalThis as Record<symbol, Map<string, Promise<unknown>> | undefined>
  const cell = bag[CELL]
  if (cell instanceof Map) return cell
  const fresh = new Map<string, Promise<unknown>>()
  bag[CELL] = fresh
  return fresh
}

export function singleFlight<T>(key: string, run: () => Promise<T>): Promise<T> {
  const map = inflight()
  const pending = map.get(key) as Promise<T> | undefined
  if (pending) return pending
  const promise = Promise.resolve()
    .then(run)
    .finally(() => {
      if (map.get(key) === promise) map.delete(key)
    })
  map.set(key, promise)
  return promise
}

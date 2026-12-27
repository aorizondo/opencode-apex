/**
 * Dónde vive una sesión (`location` de `GET /api/session/:id`), para los eventos de sesión que el
 * feed de OpenCode manda SIN `location` (session.execution.*, session.usage.updated). Sin esto,
 * ningún proyecto puede saber de quién es el evento.
 *
 * Caché LRU por proceso (2000 entradas, 10 min). Un "no existe" se cachea; un fallo de transporte
 * (red, 5xx, JSON raro) NO se cachea y lanza: quien llama lo cuenta y descarta el evento (fallar
 * cerrado).
 */

export interface SessionLocation {
  readonly directory: string
  readonly workspaceID?: string
}

export interface SessionCacheOptions {
  /** Consulta a OpenCode. Devuelve null si la sesión no existe; lanza ante un fallo de transporte. */
  readonly lookup: (sessionID: string) => Promise<SessionLocation | null>
  readonly now?: () => number
  readonly max?: number
  readonly ttlMs?: number
}

export const SESSION_CACHE_MAX = 2000
export const SESSION_CACHE_TTL_MS = 10 * 60 * 1000

export interface SessionCache {
  /** Lugar de la sesión (null si no existe). Lanza si no se pudo consultar. */
  readonly resolve: (sessionID: string) => Promise<SessionLocation | null>
  /** What is already known, without asking: undefined when it is not. */
  readonly peek: (sessionID: string) => { readonly value: SessionLocation | null } | undefined
  readonly size: () => number
}

export function createSessionCache(options: SessionCacheOptions): SessionCache {
  const now = options.now ?? (() => Date.now())
  const max = options.max ?? SESSION_CACHE_MAX
  const ttlMs = options.ttlMs ?? SESSION_CACHE_TTL_MS
  // Map conserva el orden de inserción: re-insertar al usar da el orden LRU.
  const entries = new Map<string, { value: SessionLocation | null; at: number }>()
  const inflight = new Map<string, Promise<SessionLocation | null>>()

  return {
    resolve: async (sessionID) => {
      const hit = entries.get(sessionID)
      if (hit && now() - hit.at < ttlMs) {
        entries.delete(sessionID)
        entries.set(sessionID, hit)
        return hit.value
      }
      if (hit) entries.delete(sessionID)
      // Two askers at once share one query (a stream checking its session and the first events of it).
      const running = inflight.get(sessionID)
      if (running) return running
      const query = (async () => {
        try {
          const value = await options.lookup(sessionID)
          entries.set(sessionID, { value, at: now() })
          while (entries.size > max) entries.delete(entries.keys().next().value as string)
          return value
        } finally {
          inflight.delete(sessionID)
        }
      })()
      inflight.set(sessionID, query)
      return query
    },
    peek: (sessionID) => {
      const hit = entries.get(sessionID)
      return hit && now() - hit.at < ttlMs ? { value: hit.value } : undefined
    },
    size: () => entries.size,
  }
}

/** Forma de `GET /api/session/:id`: `{ data: { location: { directory } } }` (o envuelta en `output`). */
export function locationFromSessionBody(body: unknown): SessionLocation | null {
  if (typeof body !== "object" || body === null) return null
  const record = body as { data?: unknown; output?: { data?: unknown } }
  const data = (record.data ?? record.output?.data ?? body) as { location?: unknown }
  const location = data.location as { directory?: unknown; workspaceID?: unknown } | undefined
  if (!location || typeof location.directory !== "string") return null
  return {
    directory: location.directory,
    ...(typeof location.workspaceID === "string" && location.workspaceID.length > 0 ? { workspaceID: location.workspaceID } : {}),
  }
}

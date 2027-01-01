/**
 * Presencia de las UI de apex (Desktop, Web y TUI): qué sesión muestra cada una y si la persona la está usando.
 * Las UI la reportan con `ui.presence` (rpc-ui.ts); core/cred-ui.ts la lee para decidir si el formulario del móvil
 * sale ya o tras el plazo. Solo metadatos: nunca valores, tokens ni rutas de secretos.
 *
 * Pura y en memoria: no hay disco ni red. Un reporte caduca a los TTL_MS sin renovarse (una UI sigue viva con su
 * reporte periódico). Los reportes de más de KEEP_MS se borran; hasta entonces una UI sin reporte fresco cuenta como
 * «stale», no como «none» (core/cred-ui.ts).
 */

export const PRESENCE_CLIENTS = ["desktop", "web", "tui"] as const
export type PresenceClient = (typeof PRESENCE_CLIENTS)[number]

/** Un reporte se considera vivo este tiempo desde su último envío. */
export const PRESENCE_TTL_MS = 45_000
/** Un reporte sin renovar se olvida tras este tiempo. */
export const PRESENCE_KEEP_MS = 10 * 60_000
/** Tope de instancias guardadas: si se supera, se olvida la más antigua. */
const MAX_INSTANCES = 256
const MAX_INSTANCE_LENGTH = 64
const MAX_ID_LENGTH = 128
const MAX_DIRECTORY_LENGTH = 1024
const ID_PATTERN = /^[\x21-\x7e]+$/
const INSTANCE_PATTERN = /^[A-Za-z0-9._:-]+$/

export interface PresenceReport {
  client: PresenceClient
  /** Identificador de la instancia (una ventana o una TUI), elegido por ella al cargar. */
  instance: string
  /** Sesión que muestra ahora. Ausente en home, borradores o ajustes. */
  sessionID?: string
  directory?: string
  /** La ventana o la TUI está en primer plano (Desktop: visible). */
  focused: boolean
  /** Última vez (ms) que la persona interactuó o la ventana se activó. Nunca futuro. */
  activeAt: number
}

export interface PresenceView {
  client: PresenceClient
  instance: string
  focused: boolean
  activeAt: number
  /** El reporte se envió dentro de PRESENCE_TTL_MS. */
  fresh: boolean
}

export interface UiPresenceOptions {
  /** Llamado la primera vez que se ve una instancia (diagnóstico: una línea en el log del plugin). */
  onAttach?: (client: PresenceClient, instance: string) => void
}

export interface UiPresence {
  /** Guarda el último reporte de la instancia. */
  report(input: PresenceReport, now?: number): void
  /** Instancias que muestran la sesión, con su estado. Vacío si ninguna la ha reportado (o ya se olvidó). */
  viewers(sessionID: string, now?: number): PresenceView[]
  /** Instancias guardadas (diagnóstico y pruebas). */
  size(): number
  /**
   * La instancia reportó dentro de PRESENCE_TTL_MS (la misma regla de frescura que `viewers`). Con `sessionID`, además
   * tiene que mostrar esa sesión. Solo lectura.
   */
  isPresent(instance: string, now?: number, sessionID?: string): boolean
}

interface Entry {
  report: PresenceReport
  seenAt: number
}

/**
 * Valida la entrada de `ui.presence`. Errores fijos, sin repetir el valor recibido. Un `activeAt` futuro se recorta a `now`.
 */
export function parsePresence(input: unknown, now: number = Date.now()): PresenceReport | { error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "presence must be an object" }
  const source = input as Record<string, unknown>
  const client = source.client
  if (typeof client !== "string" || !(PRESENCE_CLIENTS as readonly string[]).includes(client)) return { error: "client must be desktop, web or tui" }
  const instance = source.instance
  if (typeof instance !== "string" || instance.length === 0 || instance.length > MAX_INSTANCE_LENGTH || !INSTANCE_PATTERN.test(instance)) {
    return { error: "invalid instance" }
  }
  const sessionID = source.sessionID
  if (sessionID !== undefined && (typeof sessionID !== "string" || sessionID.length > MAX_ID_LENGTH || !ID_PATTERN.test(sessionID) || sessionID.length === 0)) {
    return { error: "invalid sessionID" }
  }
  const directory = source.directory
  if (directory !== undefined && (typeof directory !== "string" || directory.length > MAX_DIRECTORY_LENGTH)) return { error: "invalid directory" }
  if (typeof source.focused !== "boolean") return { error: "focused must be a boolean" }
  const activeAt = source.activeAt
  if (typeof activeAt !== "number" || !Number.isFinite(activeAt) || activeAt < 0) return { error: "invalid activeAt" }
  return {
    client: client as PresenceClient,
    instance,
    ...(sessionID !== undefined ? { sessionID } : {}),
    ...(directory !== undefined ? { directory } : {}),
    focused: source.focused,
    activeAt: Math.min(Math.floor(activeAt), now),
  }
}

const SHARED = Symbol.for("apex.ui-presence.v1")
/** The presences of every project's instance of the plugin: a window reports to the one of its folder. */
function shared(): Set<UiPresence> {
  const holder = globalThis as Record<symbol, Set<UiPresence> | undefined>
  return (holder[SHARED] ??= new Set())
}

/** Adds a presence to the shared ones. Returns what takes it out. */
export function sharePresence(presence: UiPresence): () => void {
  shared().add(presence)
  return () => void shared().delete(presence)
}

/** Does this window report its presence now, in any project? */
export const windowPresent = (instance: string, now: number = Date.now()): boolean => [...shared()].some((presence) => presence.isPresent(instance, now))

/** Is the session on view now in a window of Desktop or Web? */
export const shownInWindow = (sessionID: string, now: number = Date.now()): boolean =>
  [...shared()].some((presence) => presence.viewers(sessionID, now).some((view) => view.fresh && view.focused && view.client !== "tui"))

export function createUiPresence(options: UiPresenceOptions = {}): UiPresence {
  const entries = new Map<string, Entry>()

  /** Borra los reportes caducados y, si sobran instancias, la más antigua. */
  function prune(now: number): void {
    for (const [instance, entry] of entries) if (now - entry.seenAt > PRESENCE_KEEP_MS) entries.delete(instance)
    while (entries.size > MAX_INSTANCES) {
      let oldest: string | undefined
      for (const [instance, entry] of entries) if (oldest === undefined || entry.seenAt < (entries.get(oldest)?.seenAt ?? 0)) oldest = instance
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }

  return {
    report(input, now = Date.now()) {
      prune(now)
      if (!entries.has(input.instance)) {
        try {
          options.onAttach?.(input.client, input.instance)
        } catch {
          // el log no es imprescindible: el reporte se guarda igual
        }
      }
      entries.set(input.instance, { report: { ...input, activeAt: Math.min(input.activeAt, now) }, seenAt: now })
      prune(now)
    },
    viewers(sessionID, now = Date.now()) {
      prune(now)
      const views: PresenceView[] = []
      for (const { report, seenAt } of entries.values()) {
        if (report.sessionID !== sessionID) continue
        views.push({
          client: report.client,
          instance: report.instance,
          focused: report.focused,
          activeAt: report.activeAt,
          fresh: now - seenAt <= PRESENCE_TTL_MS,
        })
      }
      return views
    },
    size: () => entries.size,
    isPresent(instance, now = Date.now(), sessionID) {
      const entry = entries.get(instance)
      if (entry === undefined || now - entry.seenAt > PRESENCE_TTL_MS) return false
      return sessionID === undefined || entry.report.sessionID === sessionID
    },
  }
}

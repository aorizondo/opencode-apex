/**
 * Conexiones SSE de la child `apex` (mcp/apex-events.ts), solo mientras hay suscripciones
 * (events/stream vivos): el feed de OpenCode y los callbacks del daemon no se abren si ningún
 * automation escucha, y se cierran tras `IDLE_GRACE_MS` sin suscripciones. Un alta dentro de
 * la gracia reutiliza las conexiones.
 *
 * No se comparte un proceso entre carpetas: cada child sirve un proyecto (APEX_DIRECTORY) y el
 * feed de OpenCode no se filtra por proceso, así que un servidor compartido no sabría de qué
 * carpeta es cada suscriptor. Sin I/O propio: arranque y temporizadores se inyectan.
 */

/** Sin suscripciones durante este tiempo, se cierran las conexiones. */
export const IDLE_GRACE_MS = 5 * 60_000

export interface IdleStreamsOptions {
  /** Abre las conexiones. La señal se aborta cuando hay que cerrarlas. */
  readonly start: (signal: AbortSignal) => void
  /** Se llama al volver a arrancar tras una parada: lo ocurrido sin conexiones se marca como hueco. */
  readonly resumed?: () => void
  readonly graceMs?: number
  readonly setTimer?: (run: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

export interface IdleStreams {
  /** Llamar tras cada alta o baja de suscripción, con el número de suscripciones vivas. */
  readonly subscriptionsChanged: (count: number) => void
  /** ¿Están abiertas las conexiones ahora? */
  readonly running: () => boolean
  /** Cierra las conexiones y no vuelve a abrirlas. */
  readonly close: () => void
}

export function createIdleStreams(options: IdleStreamsOptions): IdleStreams {
  const graceMs = options.graceMs ?? IDLE_GRACE_MS
  const setTimer = options.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms))
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  let abort: AbortController | null = null
  let stoppedBefore = false
  let timer: unknown = null
  let closed = false

  const cancelStop = () => {
    if (timer === null) return
    clearTimer(timer)
    timer = null
  }

  const stop = () => {
    cancelStop()
    abort?.abort()
    abort = null
    stoppedBefore = true
  }

  const start = () => {
    if (abort || closed) return
    abort = new AbortController()
    if (stoppedBefore) options.resumed?.()
    options.start(abort.signal)
  }

  return {
    subscriptionsChanged(count) {
      if (closed) return
      if (count > 0) {
        cancelStop()
        start()
        return
      }
      if (!abort || timer !== null) return
      timer = setTimer(() => {
        timer = null
        stop()
      }, graceMs)
    },
    running: () => abort !== null,
    close() {
      closed = true
      stop()
    },
  }
}

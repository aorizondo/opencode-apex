/**
 * Módulo idle-compact: compacta una sesión raíz cuando lleva N minutos inactiva, para
 * aprovechar la caché de prompt de 1 h justo antes de que caduque. Solo compacta; no
 * calienta la caché. Opt-in (`modules.idleCompact`).
 *
 * El temporizador se arma en `experimental.idle` y se cancela con cualquier actividad
 * nueva. Al vencer se vuelve a leer la sesión (`session.get`) antes de compactar.
 * Ejecutar: bun test/idle-compact.test.ts
 */

import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import { idleMillis } from "./core/advisor-session.js"
import { countStat } from "./core/tour-stats.js"

export interface IdleCompactConfig {
  /** Minutos de inactividad antes de compactar (acepta fracciones). Por defecto 50. */
  afterMinutes?: number
  /** Solo compacta si el contexto tiene al menos estos tokens; se ignora si no hay recuento. */
  minContextTokens?: number
}

export const DEFAULT_AFTER_MINUTES = 50

/** Lo que usa de `session.get`. */
export interface SessionInfo {
  parentID?: unknown
  time?: { idle?: unknown; archived?: unknown }
  tokens?: { total?: unknown }
}

export interface IdleCompactorDeps {
  afterMs: number
  minContextTokens?: number
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
  getSession: (sessionID: string) => Promise<SessionInfo | null>
  compact: (sessionID: string) => Promise<void>
  log: (line: string) => void
}

/** Margen para comparar `time.idle` con el plazo (relojes y redondeos). */
const IDLE_TOLERANCE_MS = 1000

export function createIdleCompactor(deps: IdleCompactorDeps) {
  const timers = new Map<string, unknown>()
  // Compactadas desde el último turno real: no se vuelven a compactar hasta que haya uno.
  const compacted = new Set<string>()

  const cancel = (sessionID: string, reason?: string) => {
    const handle = timers.get(sessionID)
    if (handle === undefined) return
    deps.clearTimer(handle)
    timers.delete(sessionID)
    if (reason) deps.log(`${sessionID} temporizador cancelado: ${reason}`)
  }

  const fire = async (sessionID: string) => {
    timers.delete(sessionID)
    try {
      const info = await deps.getSession(sessionID)
      if (!info) return deps.log(`${sessionID} omitida: la sesión ya no existe`)
      if (info.parentID != null) return deps.log(`${sessionID} omitida: subagente`)
      if (info.time?.archived != null) return deps.log(`${sessionID} omitida: archivada`)
      const idleAt = idleMillis(info.time?.idle)
      if (idleAt !== undefined && deps.now() - idleAt < deps.afterMs - IDLE_TOLERANCE_MS)
        return deps.log(`${sessionID} omitida: hubo actividad (inactiva desde hace ${Math.round((deps.now() - idleAt) / 1000)} s)`)
      if (compacted.has(sessionID)) return deps.log(`${sessionID} omitida: ya compactada desde el último turno`)
      const tokens = info.tokens?.total
      if (deps.minContextTokens !== undefined && typeof tokens === "number" && tokens < deps.minContextTokens)
        return deps.log(`${sessionID} omitida: contexto de ${tokens} tokens (< ${deps.minContextTokens})`)
      compacted.add(sessionID)
      await deps.compact(sessionID)
      deps.log(`${sessionID} compactada tras ${Math.round(deps.afterMs / 1000)} s de inactividad`)
    } catch (error) {
      compacted.delete(sessionID)
      deps.log(`${sessionID} error compactando: ${String(error)}`)
    }
  }

  return {
    /** La sesión pasó a inactiva: arma (o rearma) el temporizador, una vez por periodo. */
    arm(sessionID: string) {
      cancel(sessionID)
      if (compacted.has(sessionID)) return deps.log(`${sessionID} omitida: ya compactada desde el último turno`)
      timers.set(sessionID, deps.setTimer(() => void fire(sessionID), deps.afterMs))
      deps.log(`${sessionID} armada: compacta en ${Math.round(deps.afterMs / 1000)} s si sigue inactiva`)
    },
    /** Actividad nueva (prompt, ejecución): cancela y permite una compactación futura. */
    activity(sessionID: string) {
      cancel(sessionID, "actividad")
      compacted.delete(sessionID)
    },
    /** Sesión borrada o archivada. */
    drop(sessionID: string, reason: string) {
      cancel(sessionID, reason)
      compacted.delete(sessionID)
    },
    /** Una compactación terminó (también la manual): no hace falta otra hasta el próximo turno. */
    markCompacted(sessionID: string) {
      cancel(sessionID)
      compacted.add(sessionID)
    },
    pending: () => timers.size,
    dispose() {
      for (const handle of timers.values()) deps.clearTimer(handle)
      timers.clear()
    },
  }
}

export function register(ctx: Plugin.Context, config: IdleCompactConfig = {}): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const afterMinutes = config.afterMinutes ?? DEFAULT_AFTER_MINUTES
    const compactor = createIdleCompactor({
      afterMs: afterMinutes * 60_000,
      minContextTokens: config.minContextTokens,
      now: Date.now,
      setTimer: (fn, ms) => {
        const handle = setTimeout(fn, ms)
        handle.unref?.()
        return handle
      },
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      getSession: (sessionID) =>
        Effect.runPromise(ctx.session.get({ sessionID: sessionID as never })).then((info) => info as unknown as SessionInfo),
      compact: (sessionID) => Effect.runPromise(ctx.session.compact({ sessionID: sessionID as never } as never)).then(() => countStat("idleCompact", "compacted")),
      log: (line) => console.log(`[apex.idle-compact] ${line}`),
    })
    yield* Effect.addFinalizer(() => Effect.sync(() => compactor.dispose()))

    // Envuelto como en guard.ts: un fallo aquí no debe cortar los hooks de detrás.
    yield* ctx.session.hook("experimental.idle", (event) =>
      Effect.sync(() => {
        try {
          compactor.arm(String(event.sessionID))
        } catch (error) {
          console.error(`[apex.idle-compact] fallo armando el temporizador: ${String(error)}`)
        }
      }),
    )

    const sessionOf = (event: unknown) => {
      const id = (event as { data?: { sessionID?: unknown } }).data?.sessionID
      return typeof id === "string" ? id : undefined
    }
    yield* ctx.event
      .subscribe({
        types: [
          "session.execution.started",
          "session.inbox.enqueued",
          "session.deleted",
          "session.archived",
          "session.compaction.ended",
        ],
      } as never)
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            try {
              const sessionID = sessionOf(event)
              if (!sessionID) return
              const type = (event as { type: string }).type
              if (type === "session.deleted") compactor.drop(sessionID, "sesión borrada")
              else if (type === "session.archived") compactor.drop(sessionID, "sesión archivada")
              else if (type === "session.compaction.ended") compactor.markCompacted(sessionID)
              else compactor.activity(sessionID)
            } catch (error) {
              console.error(`[apex.idle-compact] fallo tratando un evento: ${String(error)}`)
            }
          }),
        ),
        Effect.forkScoped,
      )

    yield* Effect.logInfo(`[apex.idle-compact] activo: compacta tras ${afterMinutes} min de inactividad`)
  })
}

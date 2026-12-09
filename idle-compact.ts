/**
 * Módulo idle-compact: compacta una sesión raíz cuando lleva N minutos inactiva, para
 * aprovechar la caché de prompt de 1 h justo antes de que caduque. Solo compacta; no
 * calienta la caché. Opt-in (`modules.idleCompact`).
 *
 * El temporizador se arma en `experimental.idle` y se cancela con cualquier actividad
 * nueva. Al vencer se vuelve a leer la sesión (`session.get`) antes de compactar.
 * Volcado previo (`beforeCompact`, core/memory-track.ts): antes de compactar manda un turno
 * visible para que el agente guarde lo importante en memoria, y espera a que termine o a su
 * plazo. Las ejecuciones de ese volcado no cuentan como actividad: si no, el temporizador se
 * re-armaría en bucle. La marca `predumped` evita que advisor.ts repita el volcado al compactar.
 *
 * Ejecutar: bun test/idle-compact.test.ts
 */

import type { Plugin } from "@opencode/plugin/effect"
import { pluginLog } from "./core/plugin-log.js"
import { sayHidden } from "./core/hidden-messages.js"
import { noteFor } from "./core/silent-sentinel.js"
import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import { idleMillis } from "./core/advisor-session.js"
import { isForeignEvent } from "./events.js"
import { currentMemoryOrders, dumpState, markPredumped, dumpText, isDumping, dumpTextEs } from "./core/memory-track.js"
import { deliverViaFork, liveForkIO, noteRoute, settleForkTurn } from "./core/memory-fork.js"
import { countStat } from "./core/tour-stats.js"

export interface IdleCompactConfig {
  /** Minutos de inactividad antes de compactar (acepta fracciones). Por defecto 50. */
  afterMinutes?: number
  /** Solo compacta si el contexto tiene al menos estos tokens; sin recuento se compacta igual. */
  minContextTokens?: number
  /** Volcado a memoria antes de compactar: espera hasta `timeoutMinutes` y compacta igual si no termina. */
  beforeCompact?: { enabled: boolean; timeoutMinutes: number }
  /** `advisor.learn.deliver`: "fork" manda el volcado a una copia desechable y no despierta la raíz. */
  deliver?: "session" | "fork"
  /** Texto del volcado previo. Por defecto el de core/memory-track.ts con las órdenes del árbol. */
  dumpPrompt?: (sessionID: string) => string
}

export const DEFAULT_AFTER_MINUTES = 50
/** Plazo del volcado previo si no se indica (`beforeCompact.timeoutMinutes` de la config). */
const DEFAULT_BEFORE_COMPACT_MS = 3 * 60_000

/** Lo que usa de `session.get`. Los tokens no están aquí: `session.tokens` es acumulado, no el contexto actual. */
export interface SessionInfo {
  parentID?: unknown
  time?: { idle?: unknown; archived?: unknown }
}

export interface IdleCompactorDeps {
  afterMs: number
  minContextTokens?: number
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
  getSession: (sessionID: string) => Promise<SessionInfo | null>
  /** Tokens del contexto actual (`contextTokensOf`); `undefined` si no se puede saber. */
  contextTokens?: (sessionID: string) => Promise<number | undefined>
  compact: (sessionID: string) => Promise<void>
  log: (line: string) => void
  /** Volcado previo a la compactación: se espera antes de compactar, como mucho `beforeCompactMs`. */
  beforeCompact?: (sessionID: string) => Promise<void>
  /** Plazo del volcado previo (ms). Vencido, se compacta igual. */
  beforeCompactMs?: number
}

/** Margen para comparar `time.idle` con el plazo (relojes y redondeos). */
const IDLE_TOLERANCE_MS = 1000

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)

/**
 * Tamaño del contexto actual: entrada + caché (lectura y escritura) + salida del último mensaje del
 * asistente completado. El mensaje en curso tiene `tokens` a null y se salta. Sin mensaje completado,
 * `undefined`. Los tokens de la sesión (`session.tokens`) son acumulados y no sirven para esto.
 */
export function contextTokensOf(messages: readonly unknown[]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { type?: unknown; tokens?: { input?: unknown; output?: unknown; cache?: { read?: unknown; write?: unknown } } | null }
    if (message?.type !== "assistant" || !message.tokens || typeof message.tokens.input !== "number") continue
    const tokens = message.tokens
    return count(tokens.input) + count(tokens.output) + count(tokens.cache?.read) + count(tokens.cache?.write)
  }
  return undefined
}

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

  /**
   * Volcado previo: espera a `beforeCompact` o al plazo, lo que venga antes. Mientras dura, la
   * sesión figura como «volcando» y sus eventos no cuentan como actividad. Nunca lanza.
   */
  const dumpFirst = async (sessionID: string, dump: (id: string) => Promise<void>) => {
    const ms = deps.beforeCompactMs ?? DEFAULT_BEFORE_COMPACT_MS
    const state = dumpState()
    state.inFlight.set(sessionID, deps.now() + ms)
    let handle: unknown
    try {
      const deadline = new Promise<void>((resolve) => {
        handle = deps.setTimer(() => {
          deps.log(`${sessionID} volcado sin terminar tras ${Math.round(ms / 1000)} s: se compacta igual`)
          resolve()
        }, ms)
      })
      await Promise.race([
        Promise.resolve()
          .then(() => dump(sessionID))
          .catch((error) => deps.log(`${sessionID} volcado fallido: ${String(error)}`)),
        deadline,
      ])
    } finally {
      if (handle !== undefined) deps.clearTimer(handle)
      state.inFlight.delete(sessionID)
    }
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
      if (deps.minContextTokens !== undefined) {
        // Sin recuento (no hay mensaje completado o no se pudo leer) se compacta igual, como sin mínimo.
        const tokens = deps.contextTokens ? await deps.contextTokens(sessionID) : undefined
        if (tokens === undefined) deps.log(`${sessionID} contexto sin recuento: se compacta igual`)
        else if (tokens < deps.minContextTokens)
          return deps.log(`${sessionID} omitida: contexto de ${tokens} tokens (< ${deps.minContextTokens})`)
      }
      compacted.add(sessionID)
      if (deps.beforeCompact) await dumpFirst(sessionID, deps.beforeCompact)
      // Marca antes de compactar: el evento de fin de compactación puede llegar antes que la promesa.
      if (deps.beforeCompact) markPredumped(sessionID, deps.now())
      try {
        await deps.compact(sessionID)
      } catch (error) {
        // Sin compactación no llegará el evento que consume la marca.
        dumpState().predumped.delete(sessionID)
        throw error
      }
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
      // Los eventos de un volcado de apex no son actividad de la persona (evita el bucle).
      if (isDumping(sessionID, deps.now())) return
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

const DUMP_WAIT_CELL = Symbol.for("apex.idle-compact.dump-wait.v1")

/**
 * Volcados en espera por sesión, en globalThis (como las esperas de memory-fork): el fin de ejecución lo
 * recibe la instancia del directorio, que puede no ser la que empezó el volcado (dos instancias del mismo
 * directorio tras una recarga en caliente).
 */
function dumpWaiters(): Map<string, () => void> {
  const bag = globalThis as Record<symbol, Map<string, () => void> | undefined>
  bag[DUMP_WAIT_CELL] ??= new Map()
  return bag[DUMP_WAIT_CELL]!
}

/** Espera el fin de ejecución que cierra el volcado de una sesión (lo resuelve `settleDumpWait`). */
export function awaitDumpEnd(sessionID: string): Promise<void> {
  return new Promise<void>((resolve) => dumpWaiters().set(sessionID, resolve))
}

/** Quita la espera de una sesión (al acabar el volcado, con éxito o no). */
export function clearDumpWait(sessionID: string): void {
  dumpWaiters().delete(sessionID)
}

/** Fin de ejecución de una sesión: resuelve su volcado en espera, si lo hay. Idempotente. */
export function settleDumpWait(sessionID: string): void {
  const resolve = dumpWaiters().get(sessionID)
  if (!resolve) return
  dumpWaiters().delete(sessionID)
  resolve()
}

export function register(ctx: Plugin.Context, config: IdleCompactConfig = {}): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const afterMinutes = config.afterMinutes ?? DEFAULT_AFTER_MINUTES
    const dump = config.beforeCompact?.enabled ? config.beforeCompact : undefined
    const forkMode = noteRoute(config.deliver) === "fork"
    const dumpAndWait = async (sessionID: string) => {
      if (forkMode) {
        // Copia desechable: espera a que vuelque antes de compactar (el plazo lo pone dumpFirst); la raíz no despierta.
        // Sin copia en español en la sesión del usuario: el modo fork existe para no tocarla.
        const text = config.dumpPrompt ? config.dumpPrompt(sessionID) : dumpText("before-compact", currentMemoryOrders(sessionID))
        await deliverViaFork(liveForkIO(ctx), sessionID, text)
        return
      }
      // Volcados en espera: la resuelve el fin de ejecución (succeeded/failed) de esa sesión, en cualquier instancia.
      const done = awaitDumpEnd(sessionID)
      try {
        const text = config.dumpPrompt ? config.dumpPrompt(sessionID) : dumpText("before-compact", currentMemoryOrders(sessionID))
        // Separado: copia en español para la persona y nota en la sombra para el modelo; `resume`
        // despierta al agente para que vuelque antes de compactar (única ocasión con la memoria intacta).
        await sayHidden(ctx, sessionID, dumpTextEs("before-compact"))
        await Effect.runPromise(
          ctx.session.synthetic({ sessionID: sessionID as never, text: await noteFor(ctx, sessionID, text), description: "apex · memoria", resume: true } as never),
        )
        await done
      } finally {
        clearDumpWait(sessionID)
      }
    }
    const compactor = createIdleCompactor({
      afterMs: afterMinutes * 60_000,
      minContextTokens: config.minContextTokens,
      ...(dump ? { beforeCompact: dumpAndWait, beforeCompactMs: dump.timeoutMinutes * 60_000 } : {}),
      now: Date.now,
      setTimer: (fn, ms) => {
        const handle = setTimeout(fn, ms)
        handle.unref?.()
        return handle
      },
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      getSession: (sessionID) =>
        Effect.runPromise(ctx.session.get({ sessionID: sessionID as never })).then((info) => info as unknown as SessionInfo),
      contextTokens: (sessionID) =>
        Effect.runPromise(ctx.session.context({ sessionID: sessionID as never })).then(
          (messages) => contextTokensOf(messages as readonly unknown[]),
          () => undefined,
        ),
      compact: (sessionID) => Effect.runPromise(ctx.session.compact({ sessionID: sessionID as never } as never)).then(() => countStat("idleCompact", "compacted")),
      log: (line) => pluginLog("info", `[apex.idle-compact] ${line}`),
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
          "session.execution.succeeded",
          "session.execution.failed",
        ],
      } as never)
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            try {
              const sessionID = sessionOf(event)
              if (!sessionID) return
              // Los temporizadores son de la instancia del directorio: los eventos ajenos no se tratan aquí.
              // Sin reclamo: cada instancia del directorio cancela o arma su propio temporizador.
              if (isForeignEvent(event as { location?: { directory?: string } | null }, ctx.location.directory)) return
              const type = (event as { type: string }).type
              if (type === "session.deleted") compactor.drop(sessionID, "sesión borrada")
              else if (type === "session.archived") compactor.drop(sessionID, "sesión archivada")
              else if (type === "session.compaction.ended") compactor.markCompacted(sessionID)
              else if (type === "session.execution.succeeded" || type === "session.execution.failed") {
                settleDumpWait(sessionID)
                settleForkTurn(sessionID, type)
              }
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

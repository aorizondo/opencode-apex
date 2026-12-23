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
 * `mode: "hold"` (default "eager": todo lo anterior): en vez de compactar siempre, prepara el resumen en una copia de la
 * sesión poco antes de que caduque la caché, lo retiene y lo aplica solo si la persona vuelve con la caché fría
 * (core/hold-compactor.ts; docs/CONFIG.md, «Idle compact»).
 *
 * Ejecutar: bun test/idle-compact.test.ts (eager), bun test/idle-compact-hold.test.ts (hold)
 */

import type { Plugin } from "@opencode/plugin/effect"
import { pluginLog } from "./core/plugin-log.js"
import { sendNote } from "./core/notes.js"
import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import { idleMillis } from "./core/advisor-session.js"
import { isForeignEvent } from "./events.js"
import { currentMemoryOrders, dumpState, markPredumped, dumpText, isDumping } from "./core/memory-track.js"
import { isUnwatchedSession } from "./core/advisor-session.js"
import { deliverViaFork, effectiveRoute, liveForkIO, serverRequest, settleForkTurn } from "./core/memory-fork.js"
import { countStat } from "./core/tour-stats.js"
import { featureOff, hostHas } from "./core/compat.js"
import { createHoldCompactor, type HoldDeps } from "./core/hold-compactor.js"
import { idleCompactionFlag, type FlagState, type Msg } from "./core/hold-summary.js"
import { liveSummaryIO, summarizeInFork } from "./core/summary-fork.js"
import { isHelperSession } from "./core/quiet-sessions.js"
import { outboundRedact } from "./redact.js"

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
  /** "eager" (por defecto): compacta siempre tras `afterMinutes`. "hold": prepara, retiene y aplica solo si merece la pena. */
  mode?: "eager" | "hold"
  /** Solo "hold": contexto mínimo (tokens) para preparar un resumen. */
  minTokens?: number
  /** Solo "hold": minutos de vida de la caché del proveedor (sin dato: la del modelo, o 60). */
  cacheMinutes?: number
  /** Solo "hold": "resume" aplica el resumen al volver la persona con la caché fría; "expiry" al caducar la caché. */
  applyOn?: "resume" | "expiry"
  /** Solo "hold": resúmenes preparados por día UTC y proceso. */
  maxSummariesPerDay?: number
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
          deps.log(`${sessionID} dump not finished after ${Math.round(ms / 1000)} s: compacting anyway`)
          resolve()
        }, ms)
      })
      await Promise.race([
        Promise.resolve()
          .then(() => dump(sessionID))
          .catch((error) => deps.log(`${sessionID} dump failed: ${String(error)}`)),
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
      if (!info) return deps.log(`${sessionID} skipped: session no longer exists`)
      if (info.parentID != null) return deps.log(`${sessionID} skipped: subagent`)
      if (info.time?.archived != null) return deps.log(`${sessionID} skipped: archived`)
      const idleAt = idleMillis(info.time?.idle)
      if (idleAt !== undefined && deps.now() - idleAt < deps.afterMs - IDLE_TOLERANCE_MS)
        return deps.log(`${sessionID} skipped: there was activity (idle for ${Math.round((deps.now() - idleAt) / 1000)} s)`)
      if (compacted.has(sessionID)) return deps.log(`${sessionID} skipped: already compacted since last turn`)
      if (deps.minContextTokens !== undefined) {
        // Sin recuento (no hay mensaje completado o no se pudo leer) se compacta igual, como sin mínimo.
        const tokens = deps.contextTokens ? await deps.contextTokens(sessionID) : undefined
        if (tokens === undefined) deps.log(`${sessionID} context not counted: compacting anyway`)
        else if (tokens < deps.minContextTokens)
          return deps.log(`${sessionID} skipped: context of ${tokens} tokens (< ${deps.minContextTokens})`)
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
      deps.log(`${sessionID} compacted after ${Math.round(deps.afterMs / 1000)} s idle`)
    } catch (error) {
      compacted.delete(sessionID)
      deps.log(`${sessionID} compaction error: ${String(error)}`)
    }
  }

  return {
    /** La sesión pasó a inactiva: arma (o rearma) el temporizador, una vez por periodo. */
    arm(sessionID: string) {
      cancel(sessionID)
      if (compacted.has(sessionID)) return deps.log(`${sessionID} skipped: already compacted since last turn`)
      timers.set(sessionID, deps.setTimer(() => void fire(sessionID), deps.afterMs))
      deps.log(`${sessionID} armed: compacts in ${Math.round(deps.afterMs / 1000)} s if still idle`)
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

/** The learning dump that runs before a compaction (eager) or before a summary is prepared (hold). Resolves when it ends. */
function memoryDumpFor(ctx: Plugin.Context, config: IdleCompactConfig): (sessionID: string) => Promise<void> {
  const deliverMode = config.deliver
  return async (sessionID: string) => {
    if ((await effectiveRoute(ctx, deliverMode, sessionID)) === "fork") {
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
      // Only the model gets the dump (no person bubble: automatic status). `now` mode: wakes the agent
      // to dump before compacting (the only moment memory is still intact).
      await sendNote(ctx, sessionID, { kind: "memory", text, mode: "now" })
      await done
    } finally {
      clearDumpWait(sessionID)
    }
  }
}

export function register(ctx: Plugin.Context, config: IdleCompactConfig = {}): Effect.Effect<void, never, Scope.Scope> {
  if (config.mode === "hold") return registerHold(ctx, config)
  return Effect.gen(function* () {
    const afterMinutes = config.afterMinutes ?? DEFAULT_AFTER_MINUTES
    const dump = config.beforeCompact?.enabled ? config.beforeCompact : undefined
    const dumpAndWait = memoryDumpFor(ctx, config)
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
          console.error(`[apex.idle-compact] timer arming failed: ${String(error)}`)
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
          "session.execution.interrupted",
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
              if (type === "session.deleted") compactor.drop(sessionID, "session deleted")
              else if (type === "session.archived") compactor.drop(sessionID, "session archived")
              else if (type === "session.compaction.ended") compactor.markCompacted(sessionID)
              else if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") {
                // An interrupted turn ends the wait too: the dump is not coming, so compaction must not wait for it.
                settleDumpWait(sessionID)
                settleForkTurn(sessionID, type)
              }
              else compactor.activity(sessionID)
            } catch (error) {
              console.error(`[apex.idle-compact] event handling failed: ${String(error)}`)
            }
          }),
        ),
        Effect.forkScoped,
      )

    yield* Effect.logInfo(`[apex.idle-compact] on: compacts after ${afterMinutes} min idle`)
  })
}

// ---------------------------------------------------------------------------
// mode "hold": prepared while the cache is warm, applied only if the cache is cold (core/hold-compactor.ts)
// ---------------------------------------------------------------------------

const listOf = (body: unknown): unknown[] =>
  Array.isArray(body) ? body : Array.isArray((body as { data?: unknown } | null)?.data) ? (body as { data: unknown[] }).data : []

/** The live world for the hold compactor: ctx.session, the model catalog and the server's HTTP API. */
function holdDepsFor(ctx: Plugin.Context, config: IdleCompactConfig): HoldDeps {
  const log = (line: string) => pluginLog("info", `[apex.idle-compact] ${line}`)
  const dumpOn = config.beforeCompact?.enabled === true
  const dumpAndWait = memoryDumpFor(ctx, config)

  // The catalog changes rarely: one read per 5 min.
  let catalog: { at: number; list: unknown[] } | undefined
  const models = async (): Promise<unknown[]> => {
    if (catalog && Date.now() - catalog.at < 5 * 60_000) return catalog.list
    const out = await Effect.runPromise(ctx.model.list().pipe(Effect.catch(() => Effect.succeed(null))))
    const list = (out as { data?: unknown[] } | null)?.data ?? []
    if (list.length > 0) catalog = { at: Date.now(), list }
    return list
  }

  let flag: { at: number; state: FlagState } | undefined
  const hostFlag = async (): Promise<FlagState> => {
    const env = process.env.OPENCODE_FLAGS
    const decided = idleCompactionFlag(env, undefined)
    if (decided !== "unknown") return decided
    if (flag && Date.now() - flag.at < 60_000) return flag.state
    const reply = await serverRequest(ctx, "GET", "/api/config")
    const state = reply.ok ? idleCompactionFlag(env, reply.json) : "unknown"
    flag = { at: Date.now(), state }
    return state
  }

  return {
    config: {
      minTokens: config.minTokens ?? 100_000,
      ...(config.cacheMinutes !== undefined ? { cacheMinutes: config.cacheMinutes } : {}),
      applyOn: config.applyOn ?? "resume",
      maxPerDay: config.maxSummariesPerDay ?? 6,
    },
    now: Date.now,
    setTimer: (fn, ms) => {
      const handle = setTimeout(fn, ms)
      handle.unref?.()
      return handle
    },
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    log,
    getSession: (sessionID) => Effect.runPromise(ctx.session.get({ sessionID: sessionID as never })).then((info) => info as never),
    messages: (sessionID) => Effect.runPromise(ctx.session.context({ sessionID: sessionID as never })).then((messages) => messages as readonly Msg[]),
    tokensOf: (messages) => contextTokensOf(messages),
    modelInfo: async (ref) => {
      const wanted = ref as { providerID?: unknown; id?: unknown } | null | undefined
      if (!wanted?.providerID || !wanted.id) return undefined
      const found = (await models()).find((model) => {
        const m = model as { providerID?: unknown; id?: unknown; modelID?: unknown }
        return m.providerID === wanted.providerID && (m.id === wanted.id || m.modelID === wanted.id)
      }) as { settings?: { cache?: { ttl?: string }; compaction?: { type?: string } }; cache?: { ttl?: string }; compaction?: { type?: string } } | undefined
      if (!found) return undefined
      return {
        ...(found.settings?.cache?.ttl ?? found.cache?.ttl ? { cacheTtl: found.settings?.cache?.ttl ?? found.cache?.ttl } : {}),
        native: (found.settings?.compaction?.type ?? found.compaction?.type) === "native",
      }
    },
    hostFlag,
    pending: async (sessionID) => {
      const jobs = await serverRequest(ctx, "GET", `/api/experimental/job?sessionID=${encodeURIComponent(sessionID)}&status=running&descendants=true`)
      if (!jobs.ok) throw new Error("running jobs could not be read")
      const running = listOf(jobs.json)
      if (running.length > 0) return `${running.length} running subagent(s) or background job(s)`
      const permissions = listOf(await Effect.runPromise(ctx.permission.list({ sessionID } as never) as never))
      if (permissions.length > 0) return `${permissions.length} permission request(s) waiting`
      const forms = listOf(await Effect.runPromise(ctx.session.form.list({ sessionID } as never) as never))
      if (forms.length > 0) return `${forms.length} form(s) waiting`
      return undefined
    },
    isHelper: async (sessionID) => (await isUnwatchedSession(ctx, sessionID)) || (await isHelperSession(ctx, sessionID)),
    ...(dumpOn
      ? {
          dumpMs: (config.beforeCompact?.timeoutMinutes ?? 3) * 60_000,
          dump: async (sessionID: string, ms: number) => {
            // Same protection as eager's dumpFirst: the dump's own events are not the person's activity.
            const state = dumpState()
            state.inFlight.set(sessionID, Date.now() + ms)
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
              await Promise.race([
                dumpAndWait(sessionID).catch((error) => log(`${sessionID} dump failed: ${String(error)}`)),
                new Promise<void>((resolve) => {
                  timer = setTimeout(() => {
                    log(`${sessionID} dump not finished after ${Math.round(ms / 1000)} s: the summary goes on`)
                    resolve()
                  }, ms)
                }),
              ])
            } finally {
              if (timer !== undefined) clearTimeout(timer)
              state.inFlight.delete(sessionID)
            }
          },
          markPredumped: (sessionID: string) => markPredumped(sessionID, Date.now()),
        }
      : {}),
    summarize: (sessionID, prompt, timeoutMs) => summarizeInFork(liveSummaryIO(ctx), sessionID, prompt, timeoutMs),
    redact: (text) => outboundRedact?.(text),
    compact: (sessionID) => Effect.runPromise(ctx.session.compact({ sessionID: sessionID as never, delivery: "steer" } as never)).then(() => undefined),
    isDumping: (sessionID) => isDumping(sessionID, Date.now()),
    stat: (key, n) => countStat("idleCompact", key, n),
  }
}

function registerHold(ctx: Plugin.Context, config: IdleCompactConfig): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    // By capability, not by version: without these hooks nothing can be held or delivered.
    for (const path of ["session.hook", "session.compact", "session.context", "session.get"])
      if (!hostHas(ctx, path)) return featureOff("idleCompact.mode hold", `this OpenCode has no ctx.${path}`)
    const hold = createHoldCompactor(holdDepsFor(ctx, config))
    yield* Effect.addFinalizer(() => Effect.sync(() => hold.dispose()))

    yield* ctx.session.hook("experimental.idle", (event) =>
      Effect.sync(() => {
        try {
          hold.arm(String(event.sessionID))
        } catch (error) {
          console.error(`[apex.idle-compact] arming failed: ${String(error)}`)
        }
      }),
    )
    // Runs before the person's message is admitted: a cold cache and a held summary → the compaction goes in first.
    yield* ctx.session.hook("prompt", (event) => Effect.promise(() => hold.onPrompt(String(event.sessionID))))
    // The summary OpenCode would pay a model call for: handed over, with the boundary (core/hold-summary.ts).
    yield* ctx.session.hook("compaction", (event) =>
      Effect.promise(async () => {
        const target = event as unknown as { sessionID: unknown; result?: unknown }
        if (target.result !== undefined) return
        const provided = await hold.provide(String(target.sessionID))
        if (provided) target.result = { summary: provided.summary, ...(provided.keepID ? { metadata: { keepID: provided.keepID } } : {}) }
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
          "session.compaction.failed",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
        ],
      } as never)
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            try {
              const sessionID = sessionOf(event)
              if (!sessionID) return
              if (isForeignEvent(event as { location?: { directory?: string } | null }, ctx.location.directory)) return
              const type = (event as { type: string }).type
              if (type === "session.deleted") hold.drop(sessionID, "session deleted")
              else if (type === "session.archived") hold.drop(sessionID, "session archived")
              else if (type === "session.compaction.ended") hold.compactionEnded(sessionID)
              else if (type === "session.compaction.failed") hold.compactionFailed(sessionID)
              else if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") {
                // The waits of the memory dump and of the summary copy end with their turn (any instance may hear it).
                settleDumpWait(sessionID)
                settleForkTurn(sessionID, type)
              } else hold.activity(sessionID)
            } catch (error) {
              console.error(`[apex.idle-compact] event handling failed: ${String(error)}`)
            }
          }),
        ),
        Effect.forkScoped,
      )

    yield* Effect.logInfo(
      `[apex.idle-compact] hold mode on: prepares a summary at 90 % of the cache life for contexts of ${config.minTokens ?? 100_000}+ tokens, applies it on ${config.applyOn ?? "resume"}`,
    )
  })
}

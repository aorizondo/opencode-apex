/**
 * Recitation: the plan block added to the end of each request of the root (plan.recite), and its cache measurement.
 * Split out of plan.ts register() in 2.4.12 with no change in behaviour.
 */
import { Effect } from "effect"
import { APEX_RECITE_META } from "./apex-prompts.js"
import { pluginLog } from "./plugin-log.js"
import { sumTokens } from "./metrics-ledger.js"
import { outboundRedact } from "../redact.js"
import { countStat, gaugeStat, statsRecording } from "./tour-stats.js"
import { collectOpenWork, openWorkFor, setOpenWork, takeFlag } from "./open-work.js"
import { serverRequest } from "./memory-fork.js"
import { RECITE_DEFAULT, ReciteMode } from "./plan-tree.js"
import { readPlan } from "./plan-store.js"
import { reciteBlock } from "./plan-text.js"
import type { PlanEnv } from "./plan-env.js"

export const registerPlanRecite = (env: PlanEnv) => {
  const { ctx, config, deps, state } = env
  return Effect.gen(function* () {
    // --- Recitado: bloque del plan al final de cada petición de la raíz (plan.recite) ----
    // Hook `context` registrado después de redact (index.ts): el bloque pasa también por la
    // redacción (títulos y notas pueden traer secretos). Se añade a `event.messages` sin tocar la
    // conversación: lo anterior no cambia y la caché de prompt sigue valiendo.
    const reciteMode: ReciteMode = config.recite ?? RECITE_DEFAULT
    const compacted = (state.compacted ??= new Set<string>())
    const reciteTrack = new Map<string, { sent: boolean; read: number; write: number }>()
    const reciteBusy = new Set<string>()
    let reciteNoRedact = false

    /** Tokens de caché acumulados de la sesión, según el servidor (undefined si no se pueden leer). */
    const cacheTotals = (sid: string): Promise<{ read: number; write: number } | undefined> =>
      Effect.runPromise(ctx.session.context({ sessionID: sid as never })).then(
        (messages) => {
          const tokens = sumTokens(messages as readonly unknown[]).tokens
          return tokens ? { read: tokens.cacheRead, write: tokens.cacheWrite } : undefined
        },
        () => undefined,
      )

    /**
     * Medida (PLAN.md fase 2): la caché gastada desde la petición anterior se atribuye a si esa petición
     * llevó el bloque. Una lectura en vuelo por sesión; si se solapa, esa muestra se pierde.
     */
    const measureCache = (sid: string, sent: boolean): void => {
      // Only feeds the tour counters: no conversation fetch unless they are recording.
      if (!statsRecording() || reciteBusy.has(sid)) return
      reciteBusy.add(sid)
      void cacheTotals(sid)
        .then((totals) => {
          if (!totals) return
          const prev = reciteTrack.get(sid)
          if (prev && totals.read >= prev.read && totals.write >= prev.write) {
            const where = prev.sent ? "With" : "Without"
            countStat("plan", `cacheRead${where}`, totals.read - prev.read)
            countStat("plan", `cacheWrite${where}`, totals.write - prev.write)
          }
          reciteTrack.set(sid, { sent, read: totals.read, write: totals.write })
        })
        .finally(() => reciteBusy.delete(sid))
    }

    /** Añade el bloque a la petición de la raíz con plan activo. Nunca lanza: un fallo se registra. */
    const reciteInto = (event: { sessionID: unknown; messages?: unknown }): void => {
      try {
        const sid = String(event.sessionID)
        const plan = readPlan(sid)
        // The note of the open subagents and jobs (core/open-work.ts) rides in the same block, never in a second one.
        const work = openWorkFor(sid)
        if (!plan?.active && work === undefined) {
          compacted.delete(sid)
          reciteTrack.delete(sid)
          return
        }
        let block: string | undefined
        const planText = plan?.active && (reciteMode === "always" || compacted.has(sid)) ? reciteBlock(plan) : undefined
        const text = [planText, work].filter((part): part is string => part !== undefined).join("\n\n")
        if (text !== "") {
          // Not tied to modules.redact: outboundRedact is the module's engine, or the lazy one when it is off.
          const redact = deps.redact ?? ((text: string) => outboundRedact?.(text))
          block = redact(text)
          // Sin motor de redacción el bloque no sale: mejor no recitar que mandar títulos en claro.
          if (block === undefined && !reciteNoRedact) {
            reciteNoRedact = true
            pluginLog("warn", "[apex.plan] recite skipped: no redaction engine")
          }
        }
        const sent = block !== undefined
        if (block !== undefined) {
          const messages = (event.messages ?? []) as unknown[]
          // Marked, so the ephemeral filter (core/ephemeral-notes.ts) does not read it as a turn boundary.
          event.messages = [...messages, { role: "user", content: [{ type: "text", text: block }], metadata: { [APEX_RECITE_META]: true } }]
          countStat("plan", "reciteRequests")
          gaugeStat("plan", "reciteChars", block.length)
          gaugeStat("plan", "reciteTokens", Math.ceil(block.length / 4))
        } else {
          countStat("plan", "plainRequests")
        }
        measureCache(sid, sent)
      } catch (error) {
        console.error(`[apex.plan] recite failed, ignored: ${String(error)}`)
      }
    }
    if (reciteMode !== "off") {
      // One hook, so the registration count of 2.4.8 holds. The first request after a compaction reads the session's open
      // subagents and jobs (fresh at that moment: no race with the compaction event) and leaves the note for `reciteInto`.
      yield* ctx.session.hook("context", (event) =>
        Effect.promise(async () => {
          const sid = String((event as { sessionID?: unknown }).sessionID)
          if (takeFlag(sid)) {
            try {
              const info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never }))) as { parentID?: unknown } | undefined
              if (info?.parentID == null) setOpenWork(sid, await (deps.openWork ?? ((id) => collectOpenWork((path) => serverRequest(ctx, "GET", path), id)))(sid))
            } catch (error) {
              console.error(`[apex.plan] open work not collected, ignored: ${String(error)}`)
            }
          }
          reciteInto(event as never)
        }),
      )
    }

    return { reciteMode, compacted, reciteTrack, reciteBusy, cacheTotals, measureCache, reciteInto }
  })
}

/** What the later parts of the registration need from the recitation hook. */
export type ReciteHooks = Effect.Success<ReturnType<typeof registerPlanRecite>>

/**
 * Tracking without the model: `[step N]` delegations, bus events, `/apex-plan`, child states, drift and the close note.
 * Split out of plan.ts register() in 2.4.12 with no change in behaviour.
 */
import { noteFor } from "./silent-sentinel.js"
import { Effect, Stream } from "effect"
import { Tool } from "@opencode/plugin/effect"
import { commitRecord, notePlace } from "./registry.js"
import { APEX_DELIVERED_META } from "./apex-prompts.js"
import { HIDDEN_FLAG, sayHidden } from "./hidden-messages.js"
import { sendNote, userTurn } from "./notes.js"
import { linkSession, processTable, taskProcesses } from "./plan-processes.js"
import { findStepLine, firstUserText, formatRef, parseStepLine, parseVerdict, reporterOf } from "./metrics-ledger.js"
import { sharedTracker } from "./metrics-attempts.js"
import { runLinkHook } from "./explore.js"
import { isFanoutChild } from "./fanout-registry.js"
import { countStat } from "./tour-stats.js"
import { DependencyMode, countDelegation, countTurn, delegationVerdict, isFinished, mapUnmarked, parseNeeds, patchStep, questionSummary, staleSteps, stepWaitingOn, stepsNamedIn } from "./plan-tree.js"
import { childMap, commitPlan, freshOpenIDs, listPlans, openStepIDs, planCommandArgument, planCommandText, readPlan } from "./plan-store.js"
import { appendPanelLine, panelRootFor, planPanelLink } from "./plan-panel.js"
import { summarizeUnfinished } from "./plan-text.js"
import { createCheckFlow, sessionRunning } from "./plan-check-flow.js"
import type { PlanEnv } from "./plan-env.js"
import type { Scope } from "effect"
import type { ReciteHooks } from "./plan-recite.js"
import { commandText, speaking } from "./language.js"

/** A step whose child ended waits this long for the child's report, then closes anyway (a report that never comes must not hold it open forever). */
export const REPORT_GRACE_MS = 10 * 60_000
let reportGraceMs = REPORT_GRACE_MS
/** Tests only: a shorter wait. */
export const setReportGraceMs = (ms: number): void => void (reportGraceMs = ms)

export function registerPlanTracking(env: PlanEnv, recite: ReciteHooks): Effect.Effect<void, never, Scope.Scope> {
  const { ctx, config, panel, owned, root, childInfo, childMessages, recordClose, driftOf, reminderEvery, queueDrift, shellBefore, nudgeText } = env
  const { reciteMode, compacted } = recite
  return Effect.gen(function* () {
    // --- Delegaciones: `[step N]` en execute.before de `subagent` ------------
    // (Los hooks de herramienta corren en la instancia de la location de la
    // sesión — fase 0 —, así que aquí no hace falta el dueño del bus.)
    const dependencyMode: DependencyMode = config.dependencies ?? "warn"

    /**
     * Texto del bloqueo si el freno (plan.dependencies) impide esta delegación; undefined si pasa.
     * Nunca lanza: un fallo propio se registra y la llamada sigue su curso.
     */
    const beforeDelegation = async (event: { tool: string; sessionID: unknown; input: unknown; id?: unknown }): Promise<string | undefined> => {
      try {
        if (event.tool === "shell") {
          // Procesos de fondo: la foto antes de la orden; la diferencia sale en execute.after (afterShell).
          const caller = String(event.sessionID)
          const rootID = await root(caller)
          linkSession(caller, rootID)
          shellBefore.set(caller, { table: processTable(), command: String((event.input as { command?: unknown } | undefined)?.command ?? "") })
          return undefined
        }
        if (event.tool === "question") {
          // Build pregunta a la persona: el paso que la pregunta nombra (o el único que Build tiene en curso)
          // espera a la persona hasta que contesta (afterQuestion). Solo la raíz pregunta.
          const caller = String(event.sessionID)
          const rootID = await root(caller)
          const plan = readPlan(rootID)
          if (caller !== rootID || !plan?.active) return undefined
          const summary = questionSummary(event.input) || "question"
          const named = stepsNamedIn(summary, plan).filter((id) => !isFinished(plan.steps.find((s) => s.id === id)!.status))
          const ownOpen = plan.steps.filter((step) => step.status === "in-progress" && step.childSessionID === undefined).map((step) => step.id)
          const target = named.length ? named : ownOpen.length === 1 ? ownOpen : []
          for (const id of target) commitPlan(rootID, (p) => (p ? patchStep(p, id, { status: "blocked", question: summary }) : p))
          return undefined
        }
        // `apex_agent` (swarm.fanout, 2.4.13) is a delegation like `subagent`: its `role` is the agent, and it never continues a session.
        if (event.tool !== "subagent" && event.tool !== "apex_agent") return undefined
        const fanned = event.tool === "apex_agent"
        const raw = event.input as { prompt?: string; sessionID?: string; agent?: string; role?: string; model?: unknown } | undefined
        const input = fanned ? { prompt: raw?.prompt, agent: raw?.role } : raw
        const caller = String(event.sessionID)
        const rootID = await root(caller)
        const plan = readPlan(rootID)
        if (!plan?.active) return undefined

        // Child continuation (answer to its NEEDS): back to 'in progress'. Same attempt (METRICS.md §3).
        const continued = typeof input?.sessionID === "string" ? input.sessionID : undefined
        if (continued) {
          const ref = sharedTracker().find(continued)
          if (ref) {
            const before = readPlan(ref.rootID)?.steps.find((s) => s.id === ref.stepID)?.status
            if (before === "delivered" || before === "in-progress") sharedTracker().correction(continued, before === "delivered" ? "delivered" : "running")
            commitPlan(ref.rootID, (p) => (p ? patchStep(p, ref.stepID, { status: "in-progress", note: undefined }) : p))
          }
          return undefined
        }

        const drift = driftOf(rootID)
        const prompt = input?.prompt ?? ""
        let line = parseStepLine(prompt)
        if (!line) {
          // Sin `[step N]` (drift A): se liga a un paso solo si es inequívoco; si no, se avisa y el plan no se toca.
          const mapped = mapUnmarked(plan, input?.agent, prompt)
          if (mapped === undefined) {
            queueDrift(caller, "plan-drift", `[apex · plan] subagent ${input?.agent ?? "?"} called with no "[step N]" first line and no single pending step matches. Mark the brief "[step N]" or update the plan (apex_plan_update).`)
            if (countDelegation(drift)) queueDrift(caller, "plan-nudge", nudgeText(plan, drift))
            return undefined
          }
          line = { step: mapped }
          // The child is paired with its delegation only by the `[step N]` mark of its brief (never by order), so the mark is
          // written in, for a native `subagent` call as for a fan-out one: OpenCode runs the tool with the input this hook
          // leaves on the event (opencode core/src/tool.ts `run`, core/src/plugin/hooks.ts `trigger`).
          if (raw) (event as { input: unknown }).input = { ...raw, prompt: `[step ${mapped}]\n${raw.prompt ?? ""}` }
          queueDrift(caller, "plan-link", `[apex · plan] delegation linked to step ${mapped} automatically (no "[step N]" mark). Start briefs with "[step N]".`)
        }
        const step = line.step
        if (!plan.steps.some((s) => s.id === step)) return undefined

        const verdict = delegationVerdict(dependencyMode, step, stepWaitingOn(plan, step))
        if (verdict.action === "block") return verdict.text
        if (verdict.action === "warn") {
          // Aviso visible al agente que delega; si el aviso falla, la delegación sigue.
          try {
            await Effect.runPromise(
              ctx.session.synthetic({
                sessionID: caller as never,
                text: await noteFor(ctx, caller, verdict.text),
                resume: false,
              } as never),
            )
          } catch (error) {
            console.error(`[apex.plan] could not warn about pending dependencies: ${String(error)}`)
          }
        }

        // The attempt opens before assigning: the `[step N]` line with what Build declared (METRICS.md §3).
        const role = String(input?.agent ?? "unknown")
        const requestedModel = typeof raw?.model === "string" && raw.model ? raw.model : undefined
        const ref = sharedTracker().open({
          rootID,
          stepID: step,
          parentSessionID: caller,
          goalVersion: plan.version,
          // Plan generation: a new plan of this root restarts its step ids (METRICS.md §3).
          planGen: plan.createdAt,
          role,
          ...(requestedModel ? { requestedModel } : {}),
          ...(typeof event.id === "string" && event.id ? { callID: event.id } : {}),
          briefLen: (input?.prompt ?? "").length,
          line,
          brief: input?.prompt ?? "",
        })
        // Tour («Swarm»): tareas delegadas en total y por rol.
        countStat("swarm", "attempts")
        countStat("swarm", `role.${role}`)
        commitPlan(rootID, (p) => (p ? patchStep(p, step, { status: "in-progress", note: undefined, attemptID: ref.attemptID }) : p))
        if (countDelegation(drift)) queueDrift(caller, "plan-nudge", nudgeText(readPlan(rootID) ?? plan, drift))
        return undefined
      } catch (error) {
        console.error(`[apex.plan] failed reading a delegation, ignored: ${String(error)}`)
        return undefined
      }
    }

    // Un bloqueo se traslada como fallo de la llamada (Tool.Error): la herramienta no se ejecuta.
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.promise(() => beforeDelegation(event)).pipe(
        Effect.flatMap((blocked) => (blocked ? Effect.fail(new Tool.Error({ message: blocked })) : Effect.void)),
      ),
    )

    // plan.checks (opt-in): the end-of-turn runner. Only the bus owner calls it (events below), once per process.
    const checkFlow = config.checks ? createCheckFlow(env) : undefined

    // --- Delivered means reported (2.4.13, always on since OpenCode 2.7.0) ---------------------------------------------
    // OpenCode holds a child's report while its background jobs run, and the child's `session.execution.succeeded` comes BEFORE
    // that report (seen live: succeeded at 10 s, the report at 64 s). So a step is delivered when its report reaches the parent's
    // inbox (`item.payload.metadata.source === "subagent"`), and a child that never reports still closes its step after this long.
    const awaitingReport = new Map<string, ReturnType<typeof setTimeout>>()
    yield* Effect.addFinalizer(() => Effect.sync(() => [...awaitingReport.values()].forEach((timer) => clearTimeout(timer))))
    const clearAwaiting = (childID: string) => {
      const timer = awaitingReport.get(childID)
      if (timer) clearTimeout(timer)
      awaitingReport.delete(childID)
    }


    /** The step of a child is delivered. Idempotent: a second call finds the step closed already. */
    const deliver = async (sid: string): Promise<void> => {
      clearAwaiting(sid)
      const ref = sharedTracker().find(sid)
      if (!ref) return
      const saved = commitPlan(ref.rootID, (p) =>
        p && p.steps.find((s) => s.id === ref.stepID)?.status === "in-progress"
          ? patchStep(p, ref.stepID, { status: "delivered" })
          : p,
      )
      childMap().delete(sid)
      await recordClose(ref, sid, saved)
      // Procesos que la hija dejó vivos: el paso se cierra igual, pero la persona y el modelo lo saben.
      const alive = taskProcesses(ref.rootID).filter((proc) => proc.sessionID === sid)
      if (alive.length > 0) {
        const list = alive.map((proc) => `pid ${proc.pid} (${proc.head})`).join("; ")
        // Model only: automatic status, no person bubble. It enters with the root's next turn.
        queueDrift(ref.rootID, "plan-proc", `[apex · plan] step ${ref.stepID} closed with ${alive.length} background process(es) still running: ${list}. Stop them from the panel, or keep them on purpose.`)
      }
    }

    // --- Eventos del bus (un único dueño por proceso) ------------------------
    yield* ctx.event.subscribe().pipe(
      Stream.tap((event) =>
        Effect.promise(async () => {
          if (!owned()) return
          try {
            const e = event as { type: string; data?: Record<string, unknown> }
            switch (e.type) {
              case "session.execution.started": {
                const sid = String(e.data?.sessionID ?? "")
                // plan.checks: a check in flight for this root stops; the session is working again.
                if (checkFlow && sid) sessionRunning(sid)
                // Hija ya enlazada que vuelve a correr (reanudada tras una interrupción): vuelve a «generando».
                if (sid && sharedTracker().find(sid)) {
                  // It runs again (a background job of its own finished): its report is not due yet; the next end re-arms the wait.
                  clearAwaiting(sid)
                  return void childMap().set(sid, "generating")
                }
                if (!sid) return
                // ¿Es la hija de una delegación marcada? (enlace por parentID; el
                // bus no emite session.created — fase 0)
                const info = await childInfo(sid)
                const parentID = info?.parentID
                if (!parentID || !sharedTracker().pending(parentID)) return
                // Pairing by the `[step N]` in the first lines of the child's first text (OpenCode puts its own line before the
                // brief); without a mark, only a lone fresh entry (metrics-attempts.ts `link`).
                const firstText = firstUserText(await childMessages(sid))
                // A fan-out child with no `[step N]` was not opened by a delegation of the plan: it must not take the turn of a
                // native one that is waiting for its child.
                if (isFanoutChild(sid) && !findStepLine(firstText ?? "")) return
                const ref = sharedTracker().link(sid, {
                  parentSessionID: parentID,
                  ...(firstText !== undefined ? { firstText } : {}),
                  role: String(info?.agent ?? "unknown"),
                  requestedModel: formatRef(info?.model),
                })
                if (!ref) return
                commitPlan(ref.rootID, (p) => (p ? patchStep(p, ref.stepID, { childSessionID: sid }) : p))
                childMap().set(sid, "generating")
                // Exploration (F4, off by default): swarm.ts sets the hook when swarm.explore is on.
                await runLinkHook({ ref, childSessionID: sid, requested: formatRef(info?.model) })
                return
              }
              case "session.execution.succeeded": {
                const sid = String(e.data?.sessionID ?? "")
                // plan.checks: a root's run ended (a child is ignored inside): run the checks that are due.
                if (checkFlow && sid) checkFlow.turnEnded(sid)
                const ref = sharedTracker().find(sid)
                if (!ref) return
                // The member's minutes end at its first report; the run's end stands in when no report comes.
                sharedTracker().ended(sid)
                // A fan-out child reports to its script, not to the parent's inbox: its run ending is its delivery.
                if (!isFanoutChild(sid)) {
                  clearAwaiting(sid)
                  const timer = setTimeout(() => {
                    awaitingReport.delete(sid)
                    void deliver(sid).catch((error) => console.error(`[apex.plan] closing a step with no report failed: ${String(error)}`))
                  }, reportGraceMs)
                  timer.unref?.()
                  awaitingReport.set(sid, timer)
                  return
                }
                await deliver(sid)
                return
              }
              case "session.execution.failed": {
                const sid = String(e.data?.sessionID ?? "")
                const ref = sharedTracker().find(sid)
                if (!ref) return
                clearAwaiting(sid)
                const error = e.data?.error as { type?: string } | undefined
                const saved = commitPlan(ref.rootID, (p) =>
                  p ? patchStep(p, ref.stepID, { status: "failed", note: error?.type ?? "error" }) : p,
                )
                childMap().delete(sid)
                await recordClose(ref, sid, saved, error?.type ?? "error")
                return
              }
              case "session.execution.interrupted": {
                // Interrumpida (la persona la paró o apex la reinició): el paso NO se cierra, porque la persona
                // puede reanudarla. Solo se quita la marca de «generando»: el dueño pasa a ocioso.
                const sid = String(e.data?.sessionID ?? "")
                if (sid && sharedTracker().find(sid)) childMap().set(sid, "idle")
                return
              }
              case "session.compaction.ended": {
                // after-compaction: desde aquí el bloque va en cada petición de la raíz hasta cerrar el plan.
                const sid = String(e.data?.sessionID ?? "")
                if (sid && reciteMode === "after-compaction") compacted.add(sid)
                return
              }
              case "session.inbox.enqueued": {
                // El informe de la hija llega a la madre como aviso en el inbox:
                // ahí viaja el bloque NEEDS (fase 0: item.payload.text).
                const item = e.data?.item as { payload?: { text?: string; metadata?: { source?: unknown; childID?: unknown } } } | undefined
                const text = item?.payload?.text ?? ""
                const kind = text.includes("NEEDS") ? parseNeeds(text) : null
                const verdict = text.includes("VERDICT") ? parseVerdict(text) : undefined
                // Only the reporting child's own session is resolved, never an id quoted in the report's body.
                const reporter = reporterOf(item?.payload)
                // Its first report ends the member's minutes (before `deliver` writes the close).
                if (reporter) sharedTracker().reported(reporter)
                // The report of a child whose end was waiting for it: the step is delivered now, unless the report asks for
                // something (NEEDS blocks it below).
                const reported = item?.payload?.metadata?.source === "subagent" && typeof item.payload.metadata.childID === "string" ? item.payload.metadata.childID : undefined
                if (reported && !kind) {
                  // Not waited for here: apex was reloaded after the child ended, so its wait is gone and the step still open.
                  const orphan = async () => {
                    const ref = sharedTracker().find(reported)
                    return (
                      ref !== undefined &&
                      (item?.payload?.metadata as { state?: unknown } | undefined)?.state === "completed" &&
                      readPlan(ref.rootID)?.steps.find((s) => s.id === ref.stepID)?.status === "in-progress"
                    )
                  }
                  if (awaitingReport.has(reported) || (await orphan())) await deliver(reported)
                }
                if (reported && kind) clearAwaiting(reported)
                if (!kind && !verdict) return
                const ref = reporter ? sharedTracker().find(reporter) : undefined
                if (!reporter || !ref) return
                // `oracle` verdict (METRICS.md §5): kept on the reviewer's attempt and, with `reviews=N`, on the reviewed one.
                if (verdict && ref.role === "oracle") {
                  sharedTracker().verdict(reporter, verdict)
                  sharedTracker().card(ref.attemptID)
                }
                if (!kind) return
                sharedTracker().needs(reporter, kind)
                commitPlan(ref.rootID, (p) => (p ? patchStep(p, ref.stepID, { status: "blocked", note: kind }) : p))
                return
              }
              case "session.moved": {
                const sid = String(e.data?.sessionID ?? "")
                if (!sid) return
                try {
                  const info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never }))) as { parentID?: string }
                  if (info?.parentID) return
                } catch {
                  return
                }
                const location = e.data?.location as { directory?: string } | undefined
                const directory = location?.directory
                if (!directory) return
                const projectID = typeof e.data?.projectID === "string" ? e.data.projectID : undefined
                commitRecord(sid, (record) => notePlace(record, { directory, ...(projectID ? { projectID } : {}) }))
                return
              }
            }
          } catch (error) {
            console.error(`[apex.plan] failed processing an event, ignored: ${String(error)}`)
          }
        }),
      ),
      Stream.runDrain,
      Effect.forkScoped,
    )

    // --- Comando /apex-plan ---------------------------------------------------
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-plan",
        description: commandText(ctx, "apex-plan"),
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            const rootID = yield* Effect.promise(() => root(sessionID))
            const argument = planCommandArgument(input.prompt)
            const plans = listPlans()
            // Enlace al panel del plan que se muestra (ui.panel.backend); sin enlace, el texto tal cual.
            const target = panel ? panelRootFor(argument, rootID, plans) : undefined
            // Respuesta de comando solo para la persona (core/hidden-messages.ts): sin turno del modelo.
            yield* Effect.promise(() =>
              speaking(ctx, sessionID, async () => {
                const url = panel && target ? await planPanelLink(panel, target, readPlan(target)) : null
                await sayHidden(ctx, sessionID, appendPanelLine(planCommandText({ rootID, argument, plans, load: (id) => readPlan(id) }), url))
              }),
            )
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => console.error(`[apex.plan] /apex-plan failed: ${String(cause)}`)),
            ),
          ),
      })
    })

    // --- Estado de las hijas y deriva C (cambio 5 de 2.1) ---------------------
    // Una hija que queda ociosa: su turno terminó (estado real del paso en el panel). La raíz con pasos
    // abiertos y ninguna delegación cuenta sus turnos: cada `reminderEvery`, un recordatorio con su siguiente turno.
    yield* ctx.session.hook("experimental.idle", (idle) =>
      Effect.promise(async () => {
        try {
          const sid = String(idle.sessionID)
          let info: { parentID?: string } | undefined
          try {
            info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never }))) as { parentID?: string }
          } catch {
            return
          }
          if (info?.parentID) {
            if (sharedTracker().find(sid)) childMap().set(sid, "idle")
            return
          }
          if ((idle.background?.length ?? 0) > 0) return
          const plan = readPlan(sid)
          if (!plan?.active || openStepIDs(plan).length === 0) return
          if (countTurn(driftOf(sid), reminderEvery)) {
            queueDrift(sid, "plan-reminder", `[apex · plan] ${openStepIDs(plan).length} step(s) open and no subagent delegated yet. Update the plan (apex_plan_update) or delegate the next open step.`)
          }
        } catch (error) {
          console.error(`[apex.plan] idle bookkeeping failed, ignored: ${String(error)}`)
        }
      }),
    )

    // --- Mensaje de la persona con pasos viejos: el aviso viaja con este turno ---
    yield* ctx.session.hook("prompt", (event) =>
      Effect.sync(() => {
        // Mensajes de apex (sayHidden, entregas de eventos) no son la persona: no cuentan.
        const meta = event.metadata
        if (meta?.[HIDDEN_FLAG] === true || meta?.[APEX_DELIVERED_META] !== undefined) return
        const sid = String(event.sessionID)
        const plan = readPlan(sid)
        if (!plan?.active) return
        const stale = staleSteps(plan, Date.now())
        if (stale.length === 0) return
        queueDrift(sid, "plan-stale", `[apex · plan] steps ${stale.join(", ")} in progress for 30+ min with no update. Check them, or update the plan (apex_plan_update).`)
        // Se entrega ya, con este mensaje (sin `resume`): la cola de core/notes.ts la vacía userTurn.
        void userTurn(ctx, sid).catch((error) => console.error(`[apex.plan] stale note not admitted: ${String(error)}`))
      }),
    )

    // --- Nota al cerrar: raíz ociosa con pasos sin terminar -------------------
    if (config.closeCheck ?? true) {
      yield* ctx.session.hook("experimental.idle", (idle) =>
        Effect.promise(async () => {
          try {
            const sid = String(idle.sessionID)
            // Solo la raíz del árbol, y solo sin hijas trabajando.
            if ((idle.background?.length ?? 0) > 0) return
            let info: { parentID?: string } | undefined
            try {
              info = (await Effect.runPromise(ctx.session.get({ sessionID: sid as never }))) as { parentID?: string }
            } catch {
              return
            }
            if (info?.parentID) return
            const plan = readPlan(sid)
            if (!plan?.active) return

            const unfinished = summarizeUnfinished(plan)
            if (!unfinished) {
              // Todo entregado o saltado: la lista se cierra sola, sin avisos.
              commitPlan(sid, (p) => (p ? { ...p, active: false, closedAt: Date.now() } : p))
              return
            }
            // Se avisa solo si hay un paso abierto que aún no se avisó (nuevo, añadido o reabierto).
            if (freshOpenIDs(plan).length === 0) return
            commitPlan(sid, (p) => (p ? { ...p, noticedOpen: openStepIDs(p) } : p))
            // Model only (no person bubble: automatic reminder). Idle mode (core/notes.ts): merged with the other idle
            // notes of the session into one wake.
            await sendNote(ctx, sid, {
              kind: "plan",
              text: `[apex · plan] ${unfinished}. Continue, or mark them (apex_plan_update). Stopping on purpose: if already said why, end with no text; else say why in one line.`,
              mode: "idle",
            })
          } catch (error) {
            console.error(`[apex.plan] close note failed, ignored: ${String(error)}`)
          }
        }),
      )
    }
  })
}

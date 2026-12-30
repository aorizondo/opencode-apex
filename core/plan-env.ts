/**
 * Shared environment of the plan's registration (plan.ts register()): the bus-owner claim, attempt ledger helpers,
 * after-tool bookkeeping, drift and process helpers. Split out of plan.ts in 2.4.12 with no change in behaviour.
 */
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { resolveRootSessionID } from "./advisor-session.js"
import { sendNote } from "./notes.js"
import { commandHead, newProcesses, portsIn, processIdentity, processTable, recordProcess } from "./plan-processes.js"
import { planFileFromWrite } from "./plan-path.js"
import { pluginLog } from "./plugin-log.js"
import { formatRef, sumTokens } from "./metrics-ledger.js"
import { sharedTracker, type AttemptRef } from "./metrics-attempts.js"
import { outboundRedact, redactHandler } from "../redact.js"
import { commitPlan, processState, readPlan } from "./plan-store.js"
import { markDirty } from "./plan-check-flow.js"
import { relativeTo, stepsTouching, touchedPaths } from "./plan-files.js"
import { DriftState, PlanState, REMINDER_DEFAULT, freshDrift, patchStep, wallMinutes } from "./plan-tree.js"
import type { PlanConfig } from "./plan-tree.js"
import type { Plugin } from "@opencode/plugin/effect"
import type { PanelOptions } from "./plan-panel.js"
import type { Outcome } from "./metrics-ledger.js"

/** Inyectables para los tests: la redacción del bloque (por defecto, el motor de redact.ts). */
export interface ReciteDeps {
  redact?: (text: string) => string | undefined
}



/** Attempt result from the step's state at close. */
const stepOutcome = (status: string | undefined): Outcome =>
  status === "delivered" || status === "failed" || status === "blocked" || status === "skipped" ? status : "interrupted"

/** What every part of the plan's registration shares: the helpers and per-session maps that used to be locals of register(). */
export const createPlanEnv = (
  ctx: Plugin.Context,
  config: PlanConfig,
  panel: PanelOptions | undefined,
  deps: ReciteDeps,
) =>
  Effect.gen(function* () {
    const state = processState()
    const token = randomUUID()
    if (!state.owner) state.owner = token
    // Si esta instancia era la dueña y se descarga, libera el turno.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (state.owner === token) state.owner = undefined
      }),
    )
    // Reclamo perezoso: en una recarga en caliente la instancia nueva arranca antes de que la
    // vieja suelte el puesto; sin esto, al descargarse la vieja nadie procesaba los eventos.
    const owned = () => {
      if (!state.owner) state.owner = token
      return state.owner === token
    }

    const root = (sessionID: string) => resolveRootSessionID(ctx, sessionID)

    // Attempt ledger (METRICS.md §3): on startup, orphans from the previous process are closed.
    sharedTracker().sweepOnce()

    /** Child session data (agent, model, parent); undefined if they cannot be read. */
    const childInfo = (sessionID: string) =>
      Effect.runPromise(ctx.session.get({ sessionID: sessionID as never })).then(
        (info) => info as { parentID?: string; agent?: unknown; model?: { providerID?: unknown; id?: unknown; variant?: unknown } },
        () => undefined,
      )

    /** Child messages to count tokens and read its brief; empty if they cannot be read. */
    const childMessages = (sessionID: string): Promise<readonly unknown[]> =>
      Effect.runPromise(ctx.session.context({ sessionID: sessionID as never })).then(
        (messages) => messages as readonly unknown[],
        () => [] as readonly unknown[],
      )

    /**
     * Closes the attempt of a child that finished (or failed). The result comes from the step already saved:
     * delivered, failed or blocked. What cannot be read is left out; never throws.
     */
    const recordClose = async (ref: AttemptRef, sessionID: string, plan: PlanState | undefined, error?: string) => {
      try {
        const step = plan?.steps.find((s) => s.id === ref.stepID)
        const info = await childInfo(sessionID)
        const sums = sumTokens(await childMessages(sessionID))
        const actualModel = formatRef(info?.model)
        sharedTracker().close(ref.attemptID, {
          outcome: stepOutcome(step?.status),
          ...(actualModel ? { actualModel } : {}),
          wallMin: wallMinutes(step),
          blockedMin: (step?.blockedMs ?? 0) / 60_000,
          turns: sums.turns,
          ...(sums.tokens ? { tokens: sums.tokens } : {}),
          ...(sums.costUSD !== undefined ? { costUSD: sums.costUSD } : {}),
          ...(error ? { error } : {}),
        })
        // Case card (METRICS §8): written now, and again when Build's note brings the approach.
        sharedTracker().card(ref.attemptID)
      } catch (error) {
        console.error(`[apex.plan] could not close attempt ${ref.attemptID}, ignored: ${String(error)}`)
      }
    }

    // Tablero: el `.md` que escribe Plan en su carpeta de planes (plan-path.ts) es el detalle del plan de la
    // raíz. Sin plan todavía, queda pendiente y apex_plan_set lo usa si no trae `detail` ni `source`.
    const pendingPlanFile = new Map<string, string>()
    const afterPlanWrite = async (event: { tool: string; agent: unknown; sessionID: unknown; status: string; input: unknown }): Promise<void> => {
      try {
        if (String(event.agent) !== "plan" || event.status !== "completed") return
        if (!["write", "edit", "patch"].includes(event.tool)) return
        const input = (event.input ?? {}) as { path?: unknown; filePath?: unknown }
        const file = planFileFromWrite(input.path ?? input.filePath, homedir(), ctx.location?.directory ?? process.cwd())
        if (!file) return
        const rootID = await root(String(event.sessionID))
        if (readPlan(rootID)) commitPlan(rootID, (p) => (p ? { ...p, detailPath: file } : p))
        else pendingPlanFile.set(rootID, file)
        pluginLog("info", `[apex.plan] ${rootID}: detail follows the plan file Plan wrote (${file})`)
      } catch (error) {
        console.error(`[apex.plan] could not follow Plan's file, ignored: ${String(error)}`)
      }
    }
    /** Al terminar una herramienta: el fichero de Plan, los procesos de un `shell` y la respuesta a una pregunta. */
    const afterTool = async (event: { tool: string; agent: unknown; sessionID: unknown; status: string; input: unknown; id?: unknown }): Promise<void> => {
      try {
        // A delegation whose call failed has no child: its waiting entry leaves the queue (METRICS.md §3).
        if ((event.tool === "subagent" || event.tool === "apex_agent") && event.status === "error" && typeof event.id === "string") {
          sharedTracker().drop(event.id)
          return
        }
        if (event.tool === "shell") return await afterShell(event)
        if (event.tool === "question") return await afterQuestion(event)
        if ((config.checks || config.progress) && event.status === "completed") await afterEdit(event)
      } catch (error) {
        console.error(`[apex.plan] after-tool bookkeeping failed, ignored: ${String(error)}`)
      }
      if (config.projectDir !== false) await afterPlanWrite(event)
    }
    yield* ctx.tool.hook("execute.after", (event) => Effect.promise(() => afterTool(event)))

    /**
     * An edit tool finished: the steps whose `files` it touched have their checks due (plan.checks) and, with
     * plan.progress, a pending one moves to in progress. No model involved; steps without `files` are never matched.
     */
    const afterEdit = async (event: { tool: string; sessionID: unknown; input: unknown }): Promise<void> => {
      const paths = touchedPaths(event.tool, event.input)
      if (paths.length === 0) return
      const directory = ctx.location?.directory ?? process.cwd()
      const rel = paths.map((file) => relativeTo(directory, file)).filter((file): file is string => file !== undefined)
      if (rel.length === 0) return
      const rootID = await root(String(event.sessionID))
      const plan = readPlan(rootID)
      if (!plan) return
      const ids = stepsTouching(plan, rel)
      if (ids.length === 0) return
      if (config.checks) markDirty(rootID, ids.filter((id) => plan.steps.find((s) => s.id === id)?.check))
      if (config.progress) {
        // A step with children follows them, and a delegated one follows its child (`[step N]`): only a plain pending leaf moves.
        const move = ids.filter((id) => {
          const step = plan.steps.find((s) => s.id === id)
          return step?.status === "pending" && !plan.steps.some((s) => s.parent === id)
        })
        if (move.length > 0) {
          commitPlan(rootID, (p) =>
            p ? move.reduce((acc, id) => (acc.steps.find((s) => s.id === id)?.status === "pending" ? patchStep(acc, id, { status: "in-progress" }) : acc), p) : p,
          )
          pluginLog("info", `[apex.plan] ${rootID}: edit moved step(s) ${move.join(", ")} to in progress`)
        }
      }
    }

    /** Procesos que la llamada de shell dejó vivos (nuevos y con la cabeza de su comando). */
    const afterShell = async (event: { sessionID: unknown }): Promise<void> => {
      const caller = String(event.sessionID)
      const before = shellBefore.get(caller)
      shellBefore.delete(caller)
      if (!before) return
      const found = newProcesses(before.table, processTable(), before.command)
      if (found.length === 0) return
      const rootID = await root(caller)
      const head = redactText(commandHead(before.command))
      const ports = portsIn(before.command)
      const startedAt = Date.now()
      // La huella se toma ya: sin ella (proceso ido o ilegible) el guard nunca deja matar ese PID.
      for (const proc of found) recordProcess(rootID, { pid: proc.pid, head, sessionID: caller, startedAt, ports, identity: processIdentity(proc.pid) })
      pluginLog("info", `[apex.plan] ${rootID}: ${found.length} background process(es) recorded (${found.map((proc) => proc.pid).join(", ")})`)
    }

    /**
     * La pregunta de Build ya tiene respuesta (o la persona la cerró): los pasos que esperaban a la persona
     * vuelven a en curso y pierden la pregunta. El tiempo parado cuenta como `blockedMs` (timed).
     */
    const afterQuestion = async (event: { sessionID: unknown }): Promise<void> => {
      const caller = String(event.sessionID)
      const rootID = await root(caller)
      if (caller !== rootID) return
      const asked = readPlan(rootID)?.steps.filter((step) => step.question !== undefined).map((step) => step.id) ?? []
      if (asked.length === 0) return
      commitPlan(rootID, (p) => {
        let out = p
        for (const id of asked) out = out ? patchStep(out, id, { status: "in-progress", question: undefined }) : out
        return out
      })
    }

    // --- Deriva y procesos (cambio 5 de 2.1) ----------------------------------
    // Avisos a la raíz que viajan con su siguiente turno (next-turn): nunca despiertan al modelo.
    const drifts = new Map<string, DriftState>()
    const driftOf = (rootID: string): DriftState => {
      let drift = drifts.get(rootID)
      if (!drift) drifts.set(rootID, (drift = freshDrift()))
      return drift
    }
    const reminderEvery = config.reminderEvery ?? REMINDER_DEFAULT
    const queueDrift = (sid: string, kind: string, text: string): void => {
      void sendNote(ctx, sid, { kind, text, mode: "next-turn" }).catch((error) =>
        console.error(`[apex.plan] drift note failed, ignored: ${String(error)}`),
      )
    }
    /** Texto sin secretos (títulos de procesos, comandos): el mismo motor que el recitado. */
    const redactText = (text: string): string => {
      const redact = deps.redact ?? ((value: string) => outboundRedact?.(value) ?? redactHandler?.({ text: value })?.redacted)
      return redact(text) ?? "[redacted]"
    }
    /** Foto de la tabla de procesos antes de cada `shell` de la sesión; la diferencia sale al terminar. */
    const shellBefore = new Map<string, { table: Map<number, string>; command: string }>()

    /** Aviso B: subagentes llamados sin actualizar el plan. Lo pide la cuenta de delegaciones (backoff). */
    const nudgeText = (plan: PlanState, drift: DriftState): string => {
      const unverified = plan.steps.filter((step) => step.status === "delivered" && step.childSessionID === undefined && !step.verifiedNote && step.checked?.state !== "pass").length
      return `[apex · plan] ${drift.delegations} subagent calls since the last plan update; ${unverified} delivered step(s) unverified. Update the plan (apex_plan_update) to match what is done.`
    }

    return { state, token, owned, root, childInfo, childMessages, recordClose, pendingPlanFile, afterPlanWrite, afterTool, afterShell, afterQuestion, drifts, driftOf, reminderEvery, queueDrift, redactText, shellBefore, nudgeText, ctx, config, panel, deps }
  })

export type PlanEnv = Effect.Success<ReturnType<typeof createPlanEnv>>

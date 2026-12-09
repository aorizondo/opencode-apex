/**
 * apex UI — texto, RPC y formularios de decisión (docs/design/UI.md, fases 1–2).
 * Opt-in: `"modules": { "ui": true }`.
 *
 * Qué hace:
 *   - `/apex-plan-approve`: abre un formulario de OpenCode (multiselect) con los pasos
 *     pendientes del plan de la raíz. Lo contestado se aplica al registro: los pasos
 *     desmarcados pasan a `skipped`. El resultado lo ve la persona como mensaje solo-para-la-persona
 *     (core/hidden-messages.ts) y el agente recibe un sintético que lo despierta.
 *   - `form.replied` / `form.cancelled`: aplican la respuesta una sola vez (el estado vive
 *     en la ficha de la raíz, core/ui-forms.ts), aunque el evento llegue a varias instancias.
 *   - Al arrancar, concilia los formularios pendientes con el servidor (los eventos `form.*`
 *     son efímeros: una respuesta dada mientras apex no escuchaba se aplica aquí).
 *   - RPC de solo lectura `apex-ui` (`plan.get`, `forms.pending`) para scripts y partes gráficas.
 *
 * Límites: un formulario pendiente no bloquea al agente (ROADMAP #20). Cancelarlo o no
 * contestarlo deja el plan como estaba; el texto (`/apex-plan`) sigue disponible.
 */

import { shadow } from "./core/shadow.js"
import { noteFor } from "./core/silent-sentinel.js"
import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { commitRecord, listRecords, readRecord } from "./core/registry.js"
import { resolveRootSessionID } from "./core/advisor-session.js"
import { createForm, currentServer, getForm, serverJson } from "./core/ui-server.js"
import {
  formOnServer,
  PLAN_APPROVAL_KIND,
  addForm,
  applyApproval,
  interpret,
  pendingForms,
  pendingPlanForms,
  planApprovalDraft,
  reconcileForm,
  settleForm,
  settlementText,
  settlementModelText,
  type Answer,
  type Outcome,
  type PendingForm,
  type UiParcel,
} from "./core/ui-forms.js"
import {
  appendPanelLine,
  onPlanCommitted,
  planDetailInfo,
  planFromRecord,
  planPanelLink,
  planView,
  readPlanDetail,
  type PanelOptions,
  type PlanState,
} from "./plan.js"
import { UI_RPC_DEFINITION } from "./rpc-ui.js"
import type { PlanUpdatedEvent } from "./rpc-ui.js"
import { redactHandler } from "./redact.js"
import { sayHidden } from "./core/hidden-messages.js"

export interface UiConfig {
  /** Formularios de OpenCode para aprobar pasos. Con false, el comando responde en texto. */
  forms?: boolean
}

/**
 * Namespace RPC de la interfaz (definición en rpc-ui.ts, sin código de servidor: la TUI y la GUI la importan
 * de ahí). Es aparte de "apex" porque core/rpc.ts no forma parte de este cambio: si se quiere
 * `POST /api/rpc/apex/<método>`, hay que mover estos métodos ahí.
 */
export { UI_RPC_DEFINITION }

/** Redacción del motor de redact (si el módulo está activo): títulos y descripciones sin secretos. */
const redact = (text: string): string => redactHandler?.({ text, mode: "strict" }).redacted ?? text

const parcelOf = (value: unknown): UiParcel | undefined => (value && typeof value === "object" ? (value as UiParcel) : undefined)

/** Pide el formulario de aprobación de la raíz de `sessionID` y deja la ficha pendiente. */
async function requestApproval(ctx: Plugin.Context, sessionID: string, formsOn: boolean): Promise<string> {
  if (!formsOn) return "[apex · plan] Los formularios están desactivados (ui.forms: false). Usa /apex-plan y responde en texto."
  const directory = ctx.location?.directory ?? process.cwd()
  const rootID = await resolveRootSessionID(ctx, sessionID)
  const record = readRecord(rootID)
  const plan = record.plan as PlanState | undefined
  if (!plan?.active) return "[apex · plan] No hay ninguna lista activa en esta tarea."

  const open = pendingPlanForms(parcelOf(record.ui))
  if (open.length > 0) {
    return `[apex · plan] Ya hay un formulario de aprobación sin contestar (${open[0]?.formID}). Contéstalo o cancélalo en la interfaz.`
  }

  const built = planApprovalDraft(plan, redact)
  if (!built) return "[apex · plan] No quedan pasos pendientes que aprobar."

  const formID = await createForm(serverJson(directory), rootID, built.draft)
  if (!formID) {
    return "[apex · plan] No pude abrir el formulario (¿servidor de OpenCode no alcanzable?). Usa /apex-plan y sigue en texto."
  }

  const form: PendingForm = {
    formID,
    kind: PLAN_APPROVAL_KIND,
    rootID,
    directory,
    server: currentServer(directory),
    createdAt: Date.now(),
    state: "pending",
    offered: built.offered,
  }
  commitRecord(rootID, (current) => ({ ...current, ui: addForm(parcelOf(current.ui), form) }))
  return `[apex · plan] Te pedí aprobar ${built.offered.length} pasos pendientes en un formulario. Si lo cancelas o no lo contestas, el plan queda como está.`
}

/** Dos textos del mismo resultado: `person` (sayHidden, español) y `model` (sintético, inglés). */
interface Settled {
  person: string
  model: string
}

/**
 * Aplica el resultado de un formulario a la ficha de la raíz, una sola vez. Devuelve los textos
 * para la persona y para el modelo, o null si ESTA llamada no cambió nada (ya estaba resuelto o no es de apex).
 */
function settle(rootID: string, formID: string, outcome: Outcome, now: number = Date.now()): Settled | null {
  const out: { text: Settled | null } = { text: null }
  commitRecord(rootID, (record) => {
    out.text = null
    const { parcel, settled } = settleForm(parcelOf(record.ui), formID, outcome.kind === "answered" ? "answered" : "cancelled", now)
    if (!settled) return record
    const plan = record.plan as PlanState | undefined
    const settlement = interpret(outcome, settled.offered as number[], plan)
    out.text = { person: settlementText(settlement), model: settlementModelText(settlement) }
    if (settlement.kind !== "applied" || !plan) return { ...record, ui: parcel }
    return { ...record, ui: parcel, plan: applyApproval(plan, settlement.skip, now) }
  })
  return out.text
}

/**
 * Resultado de un formulario: la persona lo ve como mensaje solo-para-la-persona (español) y el agente se
 * despierta con el sintético (`resume: true`, inglés) para relatarlo. Las dos cosas hacen falta: la UI no
 * pinta el texto de un sintético. Best-effort.
 */
async function say(ctx: Plugin.Context, sessionID: string, text: Settled, description: string): Promise<void> {
  await sayHidden(ctx, sessionID, text.person)
  try {
    await Effect.runPromise(
      ctx.session.synthetic({ sessionID: sessionID as never, text: await noteFor(ctx, sessionID, shadow(text.model)), description, resume: true } as never),
    )
  } catch (error) {
    console.error(`[apex.ui] no se pudo dejar el aviso en la sesión: ${String(error)}`)
  }
}

/** `form.replied` / `form.cancelled` de un formulario de apex. Los de otros plugins se ignoran. */
async function onFormEvent(ctx: Plugin.Context, event: unknown): Promise<void> {
  try {
    const e = event as { type?: unknown; data?: { id?: unknown; sessionID?: unknown; answer?: unknown } }
    const formID = typeof e.data?.id === "string" ? e.data.id : ""
    const sessionID = typeof e.data?.sessionID === "string" ? e.data.sessionID : ""
    if (!formID || !sessionID) return
    // Los formularios de apex están en la sesión raíz y en la ficha; lo demás no es nuestro.
    const known = pendingPlanForms(parcelOf(readRecord(sessionID).ui)).some((form) => form.formID === formID)
    if (!known) return
    const outcome: Outcome =
      e.type === "form.replied" ? { kind: "answered", answer: e.data?.answer } : { kind: "cancelled" }
    const text = settle(sessionID, formID, outcome)
    if (text) await say(ctx, sessionID, text, "apex · plan: aprobación")
  } catch (error) {
    console.error(`[apex.ui] fallo procesando un formulario, se ignora: ${String(error)}`)
  }
}

/** Al arrancar: cierra lo que se contestó o se canceló mientras apex no escuchaba. */
async function reconcilePending(ctx: Plugin.Context): Promise<void> {
  for (const record of listRecords()) {
    for (const form of pendingPlanForms(parcelOf(record.ui))) {
      // Solo los formularios de este servidor (oracle, 5): otro servidor no conoce estos IDs.
      if (!formOnServer(form, currentServer(ctx.location?.directory ?? process.cwd()))) continue
      try {
        const remote = await getForm(serverJson(form.directory), form.rootID, form.formID)
        const action = reconcileForm(form, remote)
        if (action.action === "none") continue
        const outcome: Outcome =
          action.action === "answered" ? { kind: "answered", answer: action.answer as Answer } : { kind: "cancelled" }
        const text = settle(form.rootID, form.formID, outcome)
        if (text) await say(ctx, form.rootID, text, "apex · plan: aprobación")
      } catch (error) {
        console.error(`[apex.ui] no se pudo conciliar el formulario ${form.formID}: ${String(error)}`)
      }
    }
  }
}

export function register(
  ctx: Plugin.Context,
  config: UiConfig,
  panel?: PanelOptions,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const formsOn = config.forms ?? true

    // --- Comando /apex-plan-approve -----------------------------------------------
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-plan-approve",
        description: "Pide aprobar los pasos pendientes del plan con un formulario (desmarca los que no quieras)",
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            const text = yield* Effect.promise(() => requestApproval(ctx, sessionID, formsOn))
            // Enlace al panel del plan de la raíz (ui.panel.backend); sin plan activo, sin enlace.
            const rootID = yield* Effect.promise(() => resolveRootSessionID(ctx, sessionID))
            const plan = readRecord(rootID).plan as PlanState | undefined
            const url = panel && plan?.active ? yield* Effect.promise(() => planPanelLink(panel, rootID, plan)) : null
            // Respuesta de comando solo para la persona (core/hidden-messages.ts): sin turno del modelo.
            yield* Effect.promise(() => sayHidden(ctx, sessionID, appendPanelLine(text, url)))
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => console.error(`[apex.ui] /apex-plan-approve falló: ${String(cause)}`)),
            ),
          ),
      })
    })

    // --- Respuestas de los formularios (un solo dueño no hace falta: settle es idempotente)
    yield* ctx.event.subscribe({ types: ["form.replied", "form.cancelled"] } as never).pipe(
      Stream.runForEach((event) => Effect.promise(() => onFormEvent(ctx, event))),
      Effect.forkScoped,
    )

    // --- Conciliación al arrancar -------------------------------------------------
    // En segundo plano (oracle, 6): reconciliar no debe retrasar el arranque ni depender de la red.
    yield* Effect.forkScoped(Effect.promise(() => reconcilePending(ctx).catch((error: unknown) => console.error(`[apex.ui] ${String(error)}`))))

    // --- RPC de solo lectura y evento plan.updated ----------------------------------
    const apexUi = yield* ctx.rpc.register(UI_RPC_DEFINITION as never, {
      "plan.get": (input: { sessionID?: string }) =>
        Effect.promise(async () => {
          const sid = String(input?.sessionID ?? "")
          if (!sid) return { error: "falta sessionID" }
          const rootID = await resolveRootSessionID(ctx, sid)
          return { rootID, plan: readRecord(rootID).plan ?? null }
        }),
      "plan.view": (input: { sessionID?: string }) =>
        Effect.promise(async () => {
          const sid = String(input?.sessionID ?? "")
          if (!sid) return { error: "falta sessionID" }
          const rootID = await resolveRootSessionID(ctx, sid)
          const plan = planFromRecord(readRecord(rootID))
          return { rootID, plan: planView(plan, Date.now(), planDetailInfo(plan)) }
        }),
      "plan.detail": (input: { sessionID?: string }) =>
        Effect.promise(async () => {
          const sid = String(input?.sessionID ?? "")
          if (!sid) return { error: "falta sessionID" }
          const rootID = await resolveRootSessionID(ctx, sid)
          return readPlanDetail(planFromRecord(readRecord(rootID)))
        }),
      "forms.pending": (input: { sessionID?: string }) =>
        Effect.promise(async () => {
          const sid = String(input?.sessionID ?? "")
          if (!sid) return { error: "falta sessionID" }
          const rootID = await resolveRootSessionID(ctx, sid)
          return { rootID, forms: pendingForms(parcelOf(readRecord(rootID).ui)) }
        }),
    } as never)

    // Cada commit correcto del plan (plan.ts, commitPlan) sale como `plan.updated`. Solo en vivo: un cliente
    // que llega tarde pide `plan.view`. Un fallo al emitir no toca el commit.
    const emit = apexUi.events.emit as unknown as (name: "plan.updated", data: PlanUpdatedEvent) => Effect.Effect<void, unknown>
    const offPlan = onPlanCommitted((rootID, plan) => {
      const data: PlanUpdatedEvent = { rootID, version: plan.version }
      Effect.runFork(emit("plan.updated", data).pipe(Effect.catchCause(() => Effect.void)))
    })
    yield* Effect.addFinalizer(() => Effect.sync(offPlan))

    yield* Effect.logInfo(`[apex.ui] activo (forms=${formsOn})`)
  }) as Effect.Effect<void, never, Scope.Scope>
}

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
import { cancelForm, createForm, currentServer, getForm, serverJson } from "./core/ui-server.js"
import { pluginLog } from "./core/plugin-log.js"
import { createUiPresence, parsePresence } from "./core/ui-presence.js"
import { advanceAdvisorCandidate, muteAdvisorFor, resetAdvisorBreaker } from "./core/advisor-failover.js"
import { breakerNotice, clashNotice, parseChoice, type BreakerChoice, type ClashChoice } from "./core/advisor-forms.js"
import { renderSessionCard } from "./core/advisor-ask.js"
import { sendNote } from "./core/notes.js"
import { listCards } from "./core/related.js"
import { parseTourConfig, tourConfigDraft, tourConfigNotice } from "./core/tour-config-form.js"
import {
  CLASH_KIND,
  formOnServer,
  PLAN_APPROVAL_KIND,
  TOUR_CONFIG_KIND,
  addForm,
  applyApproval,
  interpret,
  pendingForms,
  pendingPlanForms,
  pendingUiForms,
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
  liveView,
  onPlanCommitted,
  planDetailInfo,
  planFromRecord,
  planPanelLink,
  readPlanDetail,
  type PanelOptions,
  type PlanState,
} from "./plan.js"
import { markStopped, ownedPIDs } from "./core/plan-processes.js"
import { UI_RPC_DEFINITION } from "./rpc-ui.js"
import type { CredRequestEvent, PlanUpdatedEvent } from "./rpc-ui.js"
import { createCredUi, type CredUi } from "./core/cred-ui.js"
import { redactHandler } from "./redact.js"
import { sayHidden } from "./core/hidden-messages.js"
import { createSettingsRpc } from "./core/settings-rpc.js"
import { workbenchHandlers } from "./core/workbench-rpc.js"
import { APEX_VERSION } from "./core/version.js"
import { homedir } from "node:os"

/**
 * OpenCode runs each RPC handler's return value as an Effect. The settings handlers (core/settings-rpc.ts) are
 * `async` functions that return a Promise, so each one is wrapped here. A rejection becomes a fixed reply, not a
 * defect (HTTP 500): only the method name and the error's `name` are logged, never its message or the input, which can
 * carry config values.
 */
export function effectHandlers(
  handlers: Record<string, (input: any) => Promise<Record<string, unknown>>>,
  log: (line: string) => void = (line) => console.warn(line),
): Record<string, (input: any) => Effect.Effect<Record<string, unknown>>> {
  return Object.fromEntries(
    Object.entries(handlers).map(([method, handler]) => [
      method,
      (input: any) =>
        Effect.promise(() =>
          Promise.resolve()
            .then(() => handler(input))
            .catch((error: unknown) => {
              log(`[apex.ui] ${method} failed (${error instanceof Error ? error.name : typeof error})`)
              return { error: "settings call failed", message: "settings call failed", code: "internal" } as Record<string, unknown>
            }),
        ),
    ]),
  )
}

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

/** Respuesta de una llamada de credenciales. Un fallo sale como error fijo: sin mensaje interno ni valor. */
function credReply<T>(call: () => T): T | { status: "error"; error: string } {
  try {
    return call()
  } catch {
    return { status: "error", error: "credential request failed" }
  }
}

/** Pide el formulario de aprobación de la raíz de `sessionID` y deja la ficha pendiente. */
async function requestApproval(ctx: Plugin.Context, sessionID: string, formsOn: boolean): Promise<string> {
  if (!formsOn) return "[apex · plan] Forms are off (ui.forms: false). Use /apex-plan and answer in text."
  const directory = ctx.location?.directory ?? process.cwd()
  const rootID = await resolveRootSessionID(ctx, sessionID)
  const record = readRecord(rootID)
  const plan = record.plan as PlanState | undefined
  if (!plan?.active) return "[apex · plan] No active plan in this task."

  const open = pendingPlanForms(parcelOf(record.ui))
  if (open.length > 0) {
    return `[apex · plan] Approval form ${open[0]?.formID} is still unanswered. Answer or cancel it in the UI.`
  }

  const built = planApprovalDraft(plan, redact)
  if (!built) return "[apex · plan] No pending steps to approve."

  const formID = await createForm(serverJson(directory), rootID, built.draft)
  if (!formID) {
    return "[apex · plan] Could not open the form (OpenCode server unreachable?). Use /apex-plan and continue in text."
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
  return `[apex · plan] Asked you to approve ${built.offered.length} pending steps in a form. If you cancel or ignore it, the plan stays as is.`
}

/**
 * Paso 8 del tour: abre el formulario de módulos y `decisive` en la raíz de `sessionID`. No aplica
 * nada: la respuesta se lleva como texto y el cambio de configuración pide aprobación.
 */
export async function requestTourConfig(
  ctx: Plugin.Context,
  sessionID: string,
  input: { formsOn: boolean; modules: Record<string, boolean>; decisive: boolean },
): Promise<string> {
  if (!input.formsOn) return "[apex · tour] Forms are off (ui.forms: false). Explain the setup in text; show the config diff and wait for approval."
  const directory = ctx.location?.directory ?? process.cwd()
  const rootID = await resolveRootSessionID(ctx, sessionID)
  const open = pendingForms(parcelOf(readRecord(rootID).ui)).filter((form) => form.kind === TOUR_CONFIG_KIND)
  if (open.length > 0) return `[apex · tour] Setup form ${open[0]?.formID} is still unanswered. Answer or cancel it in the UI.`

  const formID = await createForm(serverJson(directory), rootID, tourConfigDraft(input.modules, input.decisive))
  if (!formID) return "[apex · tour] Could not open the form (OpenCode server unreachable?). Continue in text."

  const form: PendingForm = {
    formID,
    kind: TOUR_CONFIG_KIND,
    rootID,
    directory,
    server: currentServer(directory),
    createdAt: Date.now(),
    state: "pending",
    offered: Object.keys(input.modules),
  }
  commitRecord(rootID, (current) => ({ ...current, ui: addForm(parcelOf(current.ui), form) }))
  return "[apex · tour] Opened the setup form (modules on, advisor mode). Nothing is applied until they answer; then show the diff and wait for approval."
}

/** Two texts for one result: `person` (sayHidden) and `model` (synthetic). */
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
 * Form result: the person sees it as a hidden message (their own answer's reply); the agent wakes on the synthetic
 * (`resume: true`) to report it. Both are needed: the UI does not paint a synthetic's text. Best-effort.
 */
async function say(ctx: Plugin.Context, sessionID: string, text: Settled): Promise<void> {
  await sayHidden(ctx, sessionID, text.person)
  try {
    await Effect.runPromise(
      ctx.session.synthetic({ sessionID: sessionID as never, text: await noteFor(ctx, sessionID, shadow(text.model)), resume: true } as never),
    )
  } catch (error) {
    console.error(`[apex.ui] could not leave the notice in the session: ${String(error)}`)
  }
}

/** Tarjeta de otra sesión, escrita para la raíz que la pide (choque: «ver su ficha»). Vacía si ya no existe. */
function cardOf(otherRootID: string, viewerRootID: string): string {
  const card = listCards().find((item) => item.rootID === otherRootID)
  return card ? renderSessionCard(card, { rootID: viewerRootID }, [], Date.now()) : ""
}

/**
 * Formularios del advisor (choque en paralelo, cortacircuitos): la elección se aplica una vez, a la raíz
 * que preguntó. Sin elección (cancelado o sin forma válida) no cambia nada.
 */
async function settleAdvisor(ctx: Plugin.Context, rootID: string, form: PendingForm, outcome: Outcome): Promise<void> {
  const out: { settled?: PendingForm } = {}
  commitRecord(rootID, (record) => {
    out.settled = undefined
    const { parcel, settled } = settleForm(parcelOf(record.ui), form.formID, outcome.kind === "answered" ? "answered" : "cancelled")
    if (!settled) return record
    out.settled = settled
    return { ...record, ui: parcel }
  })
  const settled = out.settled
  if (!settled || outcome.kind !== "answered") return
  try {
    if (settled.kind === CLASH_KIND) {
      const choice = parseChoice<ClashChoice>(outcome.answer, ["continue", "wait", "card"])
      if (!choice) return
      const card = choice === "card" ? cardOf(String(settled.offered[0] ?? ""), rootID) : ""
      const notice = clashNotice(choice, settled.detail ?? "the same resources", card)
      await sayHidden(ctx, rootID, notice.person)
      if (choice !== "card") await sendNote(ctx, rootID, { kind: "parallel", text: notice.model, mode: "next-turn" })
      return
    }
    const choice = parseChoice<BreakerChoice>(outcome.answer, ["wait", "next", "off"])
    if (!choice) return
    // «Siguiente modelo» cierra el cortacircuitos para todos (es de proceso); «seguir preguntándome» solo apaga esta raíz.
    if (choice === "next") {
      advanceAdvisorCandidate()
      resetAdvisorBreaker()
    }
    if (choice === "off") muteAdvisorFor(rootID)
    const notice = breakerNotice(choice, settled.detail ?? "later")
    await sayHidden(ctx, rootID, notice.person)
    await sendNote(ctx, rootID, { kind: "advisor", text: notice.model, mode: "next-turn" })
  } catch (error) {
    console.error(`[apex.ui] failed applying an advisor form, ignored: ${String(error)}`)
  }
}

/**
 * Formulario del paso 8 del tour: la elección se aplica una vez y se lleva a la persona y al modelo.
 * No escribe la configuración (eso pide aprobación, en la conversación).
 */
async function settleTourConfig(ctx: Plugin.Context, rootID: string, form: PendingForm, outcome: Outcome): Promise<void> {
  const out: { settled?: PendingForm } = {}
  commitRecord(rootID, (record) => {
    out.settled = undefined
    const { parcel, settled } = settleForm(parcelOf(record.ui), form.formID, outcome.kind === "answered" ? "answered" : "cancelled")
    if (!settled) return record
    out.settled = settled
    return { ...record, ui: parcel }
  })
  const settled = out.settled
  if (!settled || outcome.kind !== "answered") return
  try {
    const known = settled.offered.map(String)
    const choice = parseTourConfig(outcome.answer, known)
    if (!choice) return
    const notice = tourConfigNotice(choice, known)
    await sayHidden(ctx, rootID, notice.person)
    await sendNote(ctx, rootID, { kind: "tour", text: notice.model, mode: "next-turn" })
  } catch (error) {
    console.error(`[apex.ui] failed applying the tour form, ignored: ${String(error)}`)
  }
}

/** Aplica el resultado de un formulario de apex a su raíz, según su tipo (plan, advisor o tour). */
async function applyOutcome(ctx: Plugin.Context, rootID: string, form: PendingForm, outcome: Outcome): Promise<void> {
  if (form.kind === TOUR_CONFIG_KIND) return settleTourConfig(ctx, rootID, form, outcome)
  if (form.kind !== PLAN_APPROVAL_KIND) return settleAdvisor(ctx, rootID, form, outcome)
  const text = settle(rootID, form.formID, outcome)
  if (text) await say(ctx, rootID, text)
}

/** `form.replied` / `form.cancelled` de un formulario de apex. Los de otros plugins se ignoran. */
async function onFormEvent(ctx: Plugin.Context, event: unknown, cred: CredUi): Promise<void> {
  try {
    const e = event as { type?: unknown; data?: { id?: unknown; sessionID?: unknown; answer?: unknown } }
    const formID = typeof e.data?.id === "string" ? e.data.id : ""
    const sessionID = typeof e.data?.sessionID === "string" ? e.data.sessionID : ""
    if (!formID || !sessionID) return
    // Formularios de credenciales (fallback nativo): los resuelve la puerta, nunca apex-ui.
    if (e.type === "form.replied" ? cred.formReplied(formID, e.data?.answer) : cred.formCancelled(formID)) return
    // Los formularios de apex están en la sesión raíz y en la ficha; lo demás no es nuestro.
    const known = pendingUiForms(parcelOf(readRecord(sessionID).ui)).find((form) => form.formID === formID)
    if (!known) return
    const outcome: Outcome =
      e.type === "form.replied" ? { kind: "answered", answer: e.data?.answer } : { kind: "cancelled" }
    await applyOutcome(ctx, sessionID, known, outcome)
  } catch (error) {
    console.error(`[apex.ui] failed processing a form, ignored: ${String(error)}`)
  }
}

/** Al arrancar: cierra lo que se contestó o se canceló mientras apex no escuchaba. */
async function reconcilePending(ctx: Plugin.Context): Promise<void> {
  for (const record of listRecords()) {
    for (const form of pendingUiForms(parcelOf(record.ui))) {
      // Solo los formularios de este servidor (oracle, 5): otro servidor no conoce estos IDs.
      if (!formOnServer(form, currentServer(ctx.location?.directory ?? process.cwd()))) continue
      try {
        const remote = await getForm(serverJson(form.directory), form.rootID, form.formID)
        const action = reconcileForm(form, remote)
        if (action.action === "none") continue
        const outcome: Outcome =
          action.action === "answered" ? { kind: "answered", answer: action.answer as Answer } : { kind: "cancelled" }
        await applyOutcome(ctx, form.rootID, form, outcome)
      } catch (error) {
        console.error(`[apex.ui] could not reconcile form ${form.formID}: ${String(error)}`)
      }
    }
  }
}

/** Id del push de una petición de credencial: el mismo para enviarlo y para quitarlo. */
function credNoticeID(requestID: string): string {
  return `apex-cred:${requestID}`
}

let pushNoted = false

/** La API de push (experimental) falta o falla: un único aviso en consola; la petición sigue igual. */
function pushOff(reason: string): void {
  if (pushNoted) return
  pushNoted = true
  console.info(`[apex.ui] phone push off (${reason}); credential requests continue without it`)
}

/** Push genérico al móvil cuando se abre un formulario de credencial: nada de nombres ni valores (pantalla de bloqueo). */
async function notifyPhone(ctx: Plugin.Context, input: { requestID: string; sessionID: string }): Promise<void> {
  const push = ctx.experimental?.push
  if (!push) return pushOff("no experimental.push")
  try {
    await Effect.runPromise(push.send({ id: credNoticeID(input.requestID), sessionID: input.sessionID as never, title: "apex", body: "A credential request is waiting in OpenCode" }))
  } catch {
    pushOff("send failed")
  }
}

async function clearPhone(ctx: Plugin.Context, requestID: string): Promise<void> {
  const push = ctx.experimental?.push
  if (!push) return
  try {
    await Effect.runPromise(push.clear([credNoticeID(requestID)]))
  } catch {
    pushOff("clear failed")
  }
}

/**
 * `cred`: la puerta de credenciales de este plugin (core/cred-ui.ts). Se crea fuera y se pasa aquí: el
 * índice la entrega al almacén. Sin él, las peticiones de credenciales se cancelan (cierre por defecto).
 */
export function register(
  ctx: Plugin.Context,
  config: UiConfig,
  panel?: PanelOptions,
  cred: CredUi = createCredUi(),
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const formsOn = config.forms ?? true
    const directory = ctx.location?.directory ?? process.cwd()
    // Presencia de las UI (core/ui-presence.ts): decide si el formulario del móvil sale ya o tras el plazo.
    const presence = createUiPresence({
      onAttach: (client, instance) => pluginLog("info", `apex ui attached: ${client} (${instance})`),
    })

    // --- Comando /apex-plan-approve -----------------------------------------------
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-plan-approve",
        description: "Ask to approve the plan's pending steps in a form (uncheck any you don't want)",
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
              Effect.sync(() => console.error(`[apex.ui] /apex-plan-approve failed: ${String(cause)}`)),
            ),
          ),
      })
    })

    // --- Respuestas de los formularios (un solo dueño no hace falta: settle es idempotente)
    yield* ctx.event.subscribe({ types: ["form.replied", "form.cancelled"] } as never).pipe(
      Stream.runForEach((event) => Effect.promise(() => onFormEvent(ctx, event, cred))),
      Effect.forkScoped,
    )

    // --- Conciliación al arrancar -------------------------------------------------
    // En segundo plano (oracle, 6): reconciliar no debe retrasar el arranque ni depender de la red.
    yield* Effect.forkScoped(Effect.promise(() => reconcilePending(ctx).catch((error: unknown) => console.error(`[apex.ui] ${String(error)}`))))

    // --- RPC de solo lectura y evento plan.updated ----------------------------------
    // Ajustes (core/settings-rpc.ts): el almacén es ctx.storage; los eventos salen por el RPC una vez registrado.
    let emitSettings: (name: string, data: Record<string, unknown>) => void = () => undefined
    const settingsRpc = createSettingsRpc({
      directory,
      version: APEX_VERSION,
      projectDir: directory,
      home: homedir(),
      storage: {
        get: (key) => Effect.runPromise(ctx.storage.get(key as never)) as Promise<unknown>,
        set: (key, value) => Effect.runPromise(ctx.storage.set(key as never, value as never)).then(() => undefined),
      },
      emit: (name, data) => emitSettings(name, data),
    })
    const apexUi = yield* ctx.rpc.register(UI_RPC_DEFINITION as never, {
      ...effectHandlers(settingsRpc.handlers),
      // Workbench methods (core/workbench-rpc.ts): stubs answer not-implemented until their lanes land; plan.gantt is real.
      ...effectHandlers(
        workbenchHandlers({
          plan: {
            view: async (sessionID: string) => {
              const rootID = await resolveRootSessionID(ctx, sessionID)
              const plan = planFromRecord(readRecord(rootID))
              return { rootID, view: liveView(plan, rootID, planDetailInfo(plan)) }
            },
          },
        }),
      ),
      "plan.get": (input: { sessionID?: string }) =>
        Effect.promise(async () => {
          const sid = String(input?.sessionID ?? "")
          if (!sid) return { error: "missing sessionID" }
          const rootID = await resolveRootSessionID(ctx, sid)
          return { rootID, plan: readRecord(rootID).plan ?? null }
        }),
      "plan.view": (input: { sessionID?: string }) =>
        Effect.promise(async () => {
          const sid = String(input?.sessionID ?? "")
          if (!sid) return { error: "missing sessionID" }
          const rootID = await resolveRootSessionID(ctx, sid)
          const plan = planFromRecord(readRecord(rootID))
          return { rootID, plan: liveView(plan, rootID, planDetailInfo(plan)) }
        }),
      // Parar un proceso de fondo de la tarea: acción de la persona, sin modelo. Solo PIDs del árbol (plan-processes.ts).
      "plan.stopProcess": (input: { sessionID?: string; pid?: number }) =>
        Effect.promise(async () => {
          const sid = String(input?.sessionID ?? "")
          if (!sid) return { error: "missing sessionID" }
          const rootID = await resolveRootSessionID(ctx, sid)
          const pid = Number(input?.pid)
          if (!Number.isInteger(pid) || !ownedPIDs(rootID).has(pid)) return { error: "not a process of this task" }
          try {
            process.kill(pid, "SIGTERM")
          } catch (error) {
            return { error: `could not stop pid ${pid}: ${String((error as Error)?.message ?? error)}` }
          }
          markStopped(rootID, pid)
          return { status: "stopped" }
        }),
      "plan.detail": (input: { sessionID?: string }) =>
        Effect.promise(async () => {
          const sid = String(input?.sessionID ?? "")
          if (!sid) return { error: "missing sessionID" }
          const rootID = await resolveRootSessionID(ctx, sid)
          return readPlanDetail(planFromRecord(readRecord(rootID)))
        }),
      "forms.pending": (input: { sessionID?: string }) =>
        Effect.promise(async () => {
          const sid = String(input?.sessionID ?? "")
          if (!sid) return { error: "missing sessionID" }
          const rootID = await resolveRootSessionID(ctx, sid)
          return { rootID, forms: pendingForms(parcelOf(readRecord(rootID).ui)) }
        }),
      // Credenciales: el token y los valores van solo en la respuesta a `cred.claim` (ver core/cred-ui.ts).
      // Las respuestas son fijas: ningún mensaje de error repite una entrada.
      "cred.claim": (input: { requestID?: unknown }) => Effect.sync(() => credReply(() => cred.claim(input ?? {}, directory))),
      "cred.submit": (input: { requestID?: unknown; token?: unknown; fields?: unknown }) =>
        Effect.sync(() => credReply(() => cred.submit(input ?? {}, directory))),
      "cred.cancel": (input: { requestID?: unknown; token?: unknown }) =>
        Effect.sync(() => credReply(() => cred.cancel(input ?? {}, directory))),
      "cred.release": (input: { requestID?: unknown; token?: unknown }) =>
        Effect.sync(() => credReply(() => cred.release(input ?? {}, directory))),
      // Presencia de una UI (Desktop, Web, TUI): solo metadatos, sin valores (core/ui-presence.ts).
      "ui.presence": (input: unknown) =>
        Effect.sync(() => {
          const parsed = parsePresence(input)
          if ("error" in parsed) return { error: parsed.error }
          presence.report(parsed)
          return { status: "ok" }
        }),
    } as never)

    emitSettings = (name, data) => {
      const emitter = apexUi.events.emit as unknown as (name: string, data: Record<string, unknown>) => Effect.Effect<void, unknown>
      Effect.runFork(emitter(name, data).pipe(Effect.catchCause(() => Effect.void)))
    }

    // Cada commit correcto del plan (plan.ts, commitPlan) sale como `plan.updated`. Solo en vivo: un cliente
    // que llega tarde pide `plan.view`. Un fallo al emitir no toca el commit.
    const emit = apexUi.events.emit as unknown as (name: "plan.updated", data: PlanUpdatedEvent) => Effect.Effect<void, unknown>
    const offPlan = onPlanCommitted((rootID, plan) => {
      const data: PlanUpdatedEvent = { rootID, version: plan.version }
      Effect.runFork(
        emit("plan.updated", data).pipe(Effect.catchCause(() => Effect.void)),
      )
    })
    yield* Effect.addFinalizer(() => Effect.sync(offPlan))

    // `cred.request`: solo metadatos (CredRequestEvent). El formulario nativo se crea en la sesión de la petición.
    const emitCred = apexUi.events.emit as unknown as (name: "cred.request", data: CredRequestEvent) => Effect.Effect<void, unknown>
    const emitCredSettled = apexUi.events.emit as unknown as (name: "cred.settled", data: { requestID: string }) => Effect.Effect<void, unknown>
    cred.attach({
      emit: (event) => {
        Effect.runFork(emitCred("cred.request", event).pipe(Effect.catchCause(() => Effect.void)))
      },
      // Una petición resuelta (también por el formulario del móvil): las cajas abiertas se cierran.
      emitSettled: (requestID) => {
        Effect.runFork(emitCredSettled("cred.settled", { requestID }).pipe(Effect.catchCause(() => Effect.void)))
      },
      openForm: (input) => createForm(serverJson(input.directory), input.sessionID, input.draft),
      cancelForm: (input) => cancelForm(serverJson(input.directory), input.sessionID, input.formID, input.message),
      notify: (input) => notifyPhone(ctx, input),
      clearNotice: (requestID) => clearPhone(ctx, requestID),
      viewers: (sessionID, now) => presence.viewers(sessionID, now),
    })
    // Descarga o recarga del plugin: nada queda abierto (formularios, páginas, llamadas de herramienta en espera).
    yield* Effect.addFinalizer(() => Effect.sync(() => cred.closeAll()))

    yield* Effect.logInfo(`[apex.ui] active (forms=${formsOn})`)
  }) as Effect.Effect<void, never, Scope.Scope>
}

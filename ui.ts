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
import { featureOff, hostHas } from "./core/compat.js"
import { pluginLog } from "./core/plugin-log.js"
import { createUiPresence, parsePresence, sharePresence, windowPresent } from "./core/ui-presence.js"
import { attestTyped } from "./core/typed-ledger.js"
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
import { registerHeardTool } from "./core/voice-call-heard-tool.js"
import { livePersonaPort } from "./core/voice-call-persona.js"
import { liveVocabulary } from "./core/voice-call-vocab.js"
import { callDaemonPort } from "./core/voice-call-client.js"
import { askForRoom } from "./core/voice-call-room.js"
import { daemonHeldByCall } from "./core/daemon-client.js"
import { learnFix, runningCall } from "./core/wb-voice-call-rpc.js"
import { outboundRedact, redactHandler } from "./redact.js"
import { sayHidden } from "./core/hidden-messages.js"
import { createSettingsRpc } from "./core/settings-rpc.js"
import { createMachinesRpc, machinesDesk } from "./core/machines-rpc.js"
import { createMachinesConfigRpc } from "./core/machines-config-rpc.js"
import { memoryOpsOf, memoryScope, publishWorkbench, quietNote, routeObserver, setWorkbenchSinks, startProposalsTimer, withSwarmReload, workbenchHandlers, type RouteProducerDep, type WatchObserverDep } from "./core/workbench-rpc.js"
import { proposalItems, sharedLedgerCache } from "./core/metrics-stats.js"
import { APEX_VERSION } from "./core/version.js"
import { defaultWorkbenchInstance, registerWorkbench, type WorkbenchInstance } from "./core/workbench-gate.js"
import { defaultAdminDeps, setProjectFilter } from "./core/memory-admin.js"
import { memoryDirectory } from "./core/recall-ledger.js"
import { stateDirectory } from "./core/server-endpoint.js"
import { DEFAULT_USAGE_SETTINGS, usageClient } from "./core/usage-client.js"
import { memoryAdapter, routeAdapter } from "./core/proposal-apply.js"
import { workbenchDirectory } from "./core/proposals.js"
import type { ProposalsDeps } from "./core/wb-proposals-rpc.js"
import { defaultStateFile, readState } from "./core/model-tiers.js"
import { reloadSwarmModels, swarmUsedTiers, tierCandidates } from "./swarm.js"
import { homedir } from "node:os"
import { createShellLive } from "./core/shell-live-ctx.js"
import { personSay, sayN } from "./core/speaking.js"
import { EN, ES } from "./core/text/plan-text.js"
import { commandText, speaking } from "./core/language.js"

const say = personSay(EN, ES)

/**
 * OpenCode runs each RPC handler's return value as an Effect. The settings handlers (core/settings-rpc.ts) are
 * `async` functions that return a Promise, so each one is wrapped here. A rejection becomes a fixed reply, not a
 * defect (HTTP 500): only the method name and the error's `name` are logged, never its message or the input, which can
 * carry config values.
 */
export function effectHandlers(
  handlers: Record<string, (input: any) => Promise<Record<string, unknown>>>,
  log: (line: string) => void = (line) => console.warn(line),
  // Only windows and terminals call these: what they answer is for a person (core/language.ts).
  speak: <T>(body: () => T) => T = (body) => body(),
): Record<string, (input: any) => Effect.Effect<Record<string, unknown>>> {
  return Object.fromEntries(
    Object.entries(handlers).map(([method, handler]) => [
      method,
      (input: any) =>
        Effect.promise(() =>
          Promise.resolve()
            .then(() => speak(() => handler(input)))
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

/** `cred.claim` / `cred.release` with one info line: the outcome and the request ID only (never a token or value). */
function credLogged(method: "claim" | "release", input: { requestID?: unknown } | undefined, call: () => unknown): unknown {
  const reply = credReply(call)
  const status = reply !== null && typeof reply === "object" && typeof (reply as { status?: unknown }).status === "string" ? (reply as { status: string }).status : "unknown"
  const requestID = typeof input?.requestID === "string" ? input.requestID : "none"
  pluginLog("info", `apex cred ${method}: ${status} request=${requestID}`)
  return reply
}

/** Pide el formulario de aprobación de la raíz de `sessionID` y deja la ficha pendiente. */
async function requestApproval(ctx: Plugin.Context, sessionID: string, formsOn: boolean): Promise<string> {
  if (!formsOn) return say("formsOff")
  const directory = ctx.location?.directory ?? process.cwd()
  const rootID = await resolveRootSessionID(ctx, sessionID)
  const record = readRecord(rootID)
  const plan = record.plan as PlanState | undefined
  if (!plan?.active) return say("noActive")

  const open = pendingPlanForms(parcelOf(record.ui))
  if (open.length > 0) {
    return say("formOpen", { id: open[0]?.formID ?? "" })
  }

  const built = planApprovalDraft(plan, redact)
  if (!built) return say("noPending")

  const formID = await createForm(serverJson(directory), rootID, built.draft)
  if (!formID) {
    return say("formFailed")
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
  return sayN(say, "asked", built.offered.length)
}

/**
 * Paso 8 del tour: abre el formulario de módulos y `decisive` en la raíz de `sessionID`. No aplica
 * nada: la respuesta se lleva como texto y el cambio de configuración pide aprobación.
 */
export async function requestTourConfig(
  ctx: Plugin.Context,
  sessionID: string,
  input: { formsOn: boolean; modules: Record<string, boolean>; decisive: boolean; autonomy?: string },
): Promise<string> {
  if (!input.formsOn) return "[apex · tour] Forms are off (ui.forms: false). Explain the setup in text; show the config diff and wait for approval."
  const directory = ctx.location?.directory ?? process.cwd()
  const rootID = await resolveRootSessionID(ctx, sessionID)
  const open = pendingForms(parcelOf(readRecord(rootID).ui)).filter((form) => form.kind === TOUR_CONFIG_KIND)
  if (open.length > 0) return `[apex · tour] Setup form ${open[0]?.formID} is still unanswered. Answer or cancel it in the UI.`

  const formID = await createForm(serverJson(directory), rootID, speaking(ctx, rootID, () => tourConfigDraft(input.modules, input.decisive, input.autonomy)))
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
  return "[apex · tour] Opened the setup form (modules on, advisor mode, autonomy). Nothing is applied until they answer; then show the diff and wait for approval."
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
async function deliver(ctx: Plugin.Context, sessionID: string, text: Settled): Promise<void> {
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
      const notice = clashNotice(choice, settled.detail, card)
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
    const notice = breakerNotice(choice, settled.detail)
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
  return speaking(ctx, rootID, () => settleOutcome(ctx, rootID, form, outcome))
}

async function settleOutcome(ctx: Plugin.Context, rootID: string, form: PendingForm, outcome: Outcome): Promise<void> {
  if (form.kind === TOUR_CONFIG_KIND) return settleTourConfig(ctx, rootID, form, outcome)
  if (form.kind !== PLAN_APPROVAL_KIND) return settleAdvisor(ctx, rootID, form, outcome)
  const text = settle(rootID, form.formID, outcome)
  if (text) await deliver(ctx, rootID, text)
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

/** Prefijo de los ids de push de credenciales: el mismo para enviarlos, sondearlos y quitarlos. */
const CRED_NOTICE_PREFIX = "apex-cred:"

/**
 * Id del push del aviso inicial de una petición de credencial: el mismo para enviarlo y para quitarlo. Empieza por el
 * prefijo (core/quiet-sessions.ts lo deja pasar siempre).
 */
function credNoticeID(requestID: string): string {
  return `${CRED_NOTICE_PREFIX}${requestID}`
}

/**
 * Id de cada push del código: uno nuevo por envío, también por reenvío. El Android descarta un push cuyo id ya llegó
 * con una hora posterior (PushLedger), así que nunca se reutiliza. Sigue empezando por el prefijo.
 */
function credCodeID(requestID: string, n: number): string {
  return `${CRED_NOTICE_PREFIX}${requestID}:code:${n}`
}

/** Título neutro de la sesión hija que lleva el push del código. Nunca lleva el código. */
const CODE_CHILD_TITLE = "apex · secure code"
/** Younger code children may belong to another live apex process on this directory: the sweep leaves them. Longer than any code page's lifetime. */
const CODE_CHILD_MIN_AGE_MS = 15 * 60_000

/** Lo que ui.ts tiene de una petición: los push enviados, las sesiones hijas de los códigos y los envíos en vuelo. */
interface CredChannel {
  codes: number
  pushes: string[]
  children: string[]
  inflight: Set<Promise<boolean>>
}

const credChannels = new Map<string, CredChannel>()

function channelOf(requestID: string): CredChannel {
  const found = credChannels.get(requestID)
  if (found) return found
  const channel: CredChannel = { codes: 0, pushes: [], children: [], inflight: new Set() }
  credChannels.set(requestID, channel)
  return channel
}

/**
 * Sonda de dispositivo. `seen` guarda solo los ids que ESTA instancia espera: `notifyPhone` los añade antes de enviar
 * y los quita al acabar (lo esperado y lo recibido, en un único mapa acotado). El hook `send` (que OpenCode ejecuta
 * solo cuando hay un dispositivo registrado, packages/core/src/plugin/host.ts) marca como recibido únicamente los ids
 * esperados: los de otras instancias de apex no entran. Mira solo el id: nunca el texto, nunca registra nada, nunca
 * pone `skip`.
 */
export type CredProbe = Map<string, boolean>

export function registerCredProbe(ctx: Plugin.Context, seen: CredProbe): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    if (!hostHas(ctx, "experimental.push.hook")) return featureOff("credential push probe", "this OpenCode has no ctx.experimental.push")
    yield* ctx.experimental.push.hook("send", (event) =>
      Effect.sync(() => {
        if (seen.has(event.id)) seen.set(event.id, true)
      }),
    )
  })
}

let pushNoted = false

/** La API de push (experimental) falta o falla: un único aviso en consola; la petición sigue igual. */
function pushOff(reason: string): void {
  if (pushNoted) return
  pushNoted = true
  console.info(`[apex.ui] phone push off (${reason}); credential requests continue without it`)
}

/**
 * Push al móvil de una petición de credencial. El texto lo pone core/cred-ui.ts (el código, o un aviso genérico):
 * nunca nombres, enlaces ni valores. Devuelve true solo si un dispositivo lo recibió: la sonda es el hook `send`
 * que registra el bloque de abajo (OpenCode solo ejecuta los hooks de `send` cuando hay un dispositivo registrado,
 * packages/core/src/plugin/host.ts). Sin API de push, o si `send` falla, no hay dispositivo.
 */
/** Envía un push con ese id y dice si un dispositivo lo recibió (la sonda). Nunca lanza. */
async function sendProbed(
  push: NonNullable<Plugin.Context["experimental"]>["push"],
  seen: CredProbe,
  id: string,
  sessionID: string,
  input: { body: string; attention: boolean },
): Promise<boolean> {
  // Expected before the send: the hook can only mark ids this instance waits for. Removed in every outcome below.
  seen.set(id, false)
  try {
    await Effect.runPromise(push.send({ id, sessionID: sessionID as never, title: "apex", body: input.body, attention: input.attention }))
    return seen.get(id) === true
  } catch {
    pushOff("send failed")
    return false
  } finally {
    seen.delete(id)
  }
}

/** Borra una sesión (la hija de un código). Nunca lanza: el fallo se registra sin valores. */
async function removeSession(ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  try {
    await Effect.runPromise(ctx.session.remove({ sessionID } as never))
    return true
  } catch (error) {
    console.error(`[apex.ui] could not delete a code session: ${String(error)}`)
    return false
  }
}

/**
 * Sesión hija archivada donde sale el push del código: una nueva por envío (la app Android no muestra un push cuya
 * sesión está en pantalla). Si no se puede crear o archivar, undefined: el push sale por la sesión de la petición.
 */
async function archivedCodeChild(ctx: Plugin.Context, channel: CredChannel, parentID: string): Promise<string | undefined> {
  let child: string | undefined
  try {
    const made = (await Effect.runPromise(ctx.session.create({ parentID, title: CODE_CHILD_TITLE } as never))) as { id?: unknown }
    if (typeof made?.id !== "string") throw new Error("the new session has no id")
    child = made.id
    channel.children.push(child)
    await Effect.runPromise(ctx.session.update({ sessionID: child, archived: true } as never))
    return child
  } catch (error) {
    console.error(`[apex.ui] code push: no archived session, using the request session: ${String(error)}`)
    // Una hija creada y no archivada no debe quedar a la vista: se borra ya (si no se puede, la quita el cierre).
    if (child !== undefined && (await removeSession(ctx, child))) channel.children.splice(channel.children.indexOf(child), 1)
    return undefined
  }
}

/**
 * Push al móvil de una petición de credencial. El texto lo pone core/cred-ui.ts (el código, o un aviso genérico):
 * nunca nombres, enlaces ni valores. Devuelve true solo si un dispositivo lo recibió: la sonda es el hook `send`
 * que registra el bloque de abajo (OpenCode solo ejecuta los hooks de `send` cuando hay un dispositivo registrado,
 * packages/core/src/plugin/host.ts). Sin API de push, o si `send` falla, no hay dispositivo.
 *
 * El aviso inicial sale por la sesión de la petición. Cada código sale con un id nuevo y bajo una sesión hija
 * archivada (`archivedCodeChild`); si la sesión de la petición ya no existe, sale en silencio.
 */
export async function notifyPhone(
  ctx: Plugin.Context,
  seen: CredProbe,
  input: { requestID: string; sessionID: string; body: string; attention: boolean; part?: "code" },
): Promise<boolean> {
  const push = ctx.experimental?.push
  if (!push) {
    pushOff("no experimental.push")
    return false
  }
  const channel = channelOf(input.requestID)
  const id = input.part === "code" ? credCodeID(input.requestID, ++channel.codes) : credNoticeID(input.requestID)
  const work = (async (): Promise<boolean> => {
    if (input.part !== "code") return sendProbed(push, seen, id, input.sessionID, input)
    const alive = await Effect.runPromise(ctx.session.get({ sessionID: input.sessionID } as never)).then(() => true, () => false)
    if (!alive) return false
    const child = await archivedCodeChild(ctx, channel, input.sessionID)
    return sendProbed(push, seen, id, child ?? input.sessionID, input)
  })()
  channel.inflight.add(work)
  try {
    const reached = await work
    if (reached) channel.pushes.push(id)
    return reached
  } finally {
    channel.inflight.delete(work)
  }
}

/**
 * Quita todos los push de la petición (el aviso y cada código) y borra sus sesiones hijas, tras esperar los envíos en
 * vuelo. Nunca lanza.
 */
export async function clearPhone(ctx: Plugin.Context, requestID: string): Promise<void> {
  const channel = credChannels.get(requestID)
  if (!channel) return
  credChannels.delete(requestID)
  await Promise.allSettled([...channel.inflight])
  const push = ctx.experimental?.push
  if (push && channel.pushes.length > 0) {
    try {
      await Effect.runPromise(push.clear(channel.pushes))
    } catch {
      pushOff("clear failed")
    }
  }
  for (const child of channel.children) await removeSession(ctx, child)
}

/**
 * Arranque: borra las sesiones hijas de códigos que quedaron archivadas (un cierre que no llegó a limpiarlas, o un
 * proceso que murió). Solo las de este directorio, con el título neutro, con padre y archivadas. Registra cuántas, nunca
 * valores. Nunca lanza.
 */
export async function sweepCodeChildren(ctx: Plugin.Context, directory: string): Promise<{ found: number; removed: number }> {
  try {
    const out = await Effect.runPromise(ctx.session.list({ limit: 200, order: "desc", directory, archived: true } as never) as never)
    const rows = (Array.isArray(out) ? out : Array.isArray((out as { data?: unknown } | undefined)?.data) ? (out as { data: unknown[] }).data : []) as Array<{
      id?: unknown
      parentID?: unknown
      title?: unknown
      time?: { archived?: unknown; created?: unknown }
    }>
    const stale = rows.filter(
      (row) =>
        typeof row?.id === "string" &&
        typeof row.parentID === "string" &&
        row.parentID !== "" &&
        row.title === CODE_CHILD_TITLE &&
        row.time?.archived != null &&
        typeof row.time?.created === "number" &&
        Date.now() - row.time.created > CODE_CHILD_MIN_AGE_MS,
    )
    let removed = 0
    for (const row of stale) if (await removeSession(ctx, row.id as string)) removed++
    pluginLog("info", `[apex.ui] secure code sessions swept at start: found=${stale.length} removed=${removed}`)
    return { found: stale.length, removed }
  } catch (error) {
    pluginLog("warn", `[apex.ui] secure code sessions not swept at start: ${String(error)}`)
    return { found: 0, removed: 0 }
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
  // This plugin instance's workbench view (its loaded config and switch). Unset: the schema defaults, switch off.
  workbench: WorkbenchInstance = defaultWorkbenchInstance(),
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const formsOn = config.forms ?? true
    const directory = ctx.location?.directory ?? process.cwd()
    // Presencia de las UI (core/ui-presence.ts): decide si el formulario del móvil sale ya o tras el plazo.
    const presence = createUiPresence({
      onAttach: (client, instance) => pluginLog("info", `apex ui attached: ${client} (${instance})`),
    })
    const unshare = sharePresence(presence)
    yield* Effect.addFinalizer(() => Effect.sync(unshare))

    // --- Comando /apex-plan-approve -----------------------------------------------
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-plan-approve",
        description: commandText(ctx, "apex-plan-approve"),
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            const text = yield* Effect.promise(() => speaking(ctx, sessionID, () => requestApproval(ctx, sessionID, formsOn)))
            // Enlace al panel del plan de la raíz (ui.panel.backend); sin plan activo, sin enlace.
            const rootID = yield* Effect.promise(() => resolveRootSessionID(ctx, sessionID))
            const plan = readRecord(rootID).plan as PlanState | undefined
            const url = panel && plan?.active ? yield* Effect.promise(() => speaking(ctx, sessionID, () => planPanelLink(panel, rootID, plan))) : null
            // Respuesta de comando solo para la persona (core/hidden-messages.ts): sin turno del modelo.
            yield* Effect.promise(() => sayHidden(ctx, sessionID, speaking(ctx, sessionID, () => appendPanelLine(text, url))))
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
      projectId: (ctx.location as { project?: { id?: string } }).project?.id,
      home: homedir(),
      storage: {
        get: (key) => Effect.runPromise(ctx.storage.get(key as never)) as Promise<unknown>,
        set: (key, value) => Effect.runPromise(ctx.storage.set(key as never, value as never)).then(() => undefined),
      },
      emit: (name, data) => emitSettings(name, data),
    })
    // Workbench events (memory.updated, proposals.updated) go out live through emitWb, set once apexUi exists.
    let emitWb: (name: string, data: Record<string, unknown>) => void = () => undefined
    // Workbench memory and proposals (WORKBENCH D10, W10, W12): the usage store feeds the project scope and the stats.
    const memory = memoryScope({
      client: usageClient({ version: APEX_VERSION, settings: () => workbench.config().usage ?? DEFAULT_USAGE_SETTINGS }),
      directory,
      memoryDir: memoryDirectory(stateDirectory()),
    })
    setProjectFilter(memory.projectFilter)
    const proposals: ProposalsDeps & WatchObserverDep & RouteProducerDep = {
      observe: routeObserver(sharedLedgerCache()),
      // Route proposals only for the tiers the running swarm uses; nothing while the swarm is off (swarm.ts swarmUsedTiers).
      routeInput: () => {
        const used = swarmUsedTiers()
        if (!used) return undefined
        const swarm = workbench.config().swarm
        const learned = readState(defaultStateFile())
        return {
          tiers: used.map((tier) => ({ tier, candidates: [...tierCandidates(tier, swarm, learned)] })),
          // The whole first-try rule (history) and flagged attempts out, as the swarm's own proposals (METRICS §5, §7).
          items: proposalItems(sharedLedgerCache().get(), Date.now()),
        }
      },
      dir: () => workbenchDirectory(stateDirectory()),
      autonomy: () => workbench.config().workbench.autonomy ?? "manual",
      cap: () => workbench.config().workbench.unattendedDailyCap ?? 3,
      watchDays: () => workbench.config().workbench.watchDays ?? 7,
      adapters: {
        memory: memoryAdapter(memoryOpsOf(defaultAdminDeps(stateDirectory()))),
        route: withSwarmReload(routeAdapter(defaultStateFile()), reloadSwarmModels),
      },
      // Every registered GUI emitter gets it (core/workbench-rpc.ts publishWorkbench).
      emit: (name, payload) => publishWorkbench(name, payload as Record<string, unknown>),
      // Quiet note: the newest root session of this directory gets it (core/workbench-rpc.ts quietNote); pluginLog always.
      note: quietNote(
        {
          list: (filter) => Effect.runPromise(ctx.session.list(filter as never) as never),
          synthetic: (input) => Effect.runPromise(ctx.session.synthetic(input as never) as never),
        },
        directory,
      ),
      now: Date.now,
    }
    // Live output of shell commands (core/shell-live.ts): the commands of a session tree and their output, on request.
    // Events feed the list (a push: nothing runs while nobody looks). Not tied to the workbench switch.
    const shellLive = createShellLive(ctx, {
      directory,
      autoOpen: () => workbench.config().shell?.liveOutput?.autoOpen === true,
      follow: () => workbench.config().shell?.liveOutput?.follow !== false,
    })
    let emitShellLive: (data: Record<string, unknown>) => void = () => undefined
    yield* ctx.event.subscribe({ types: ["shell.created", "shell.exited", "shell.deleted"] } as never).pipe(
      Stream.runForEach((event) => Effect.promise(() => shellLive.onEvent(event as never, (data) => emitShellLive(data as never)))),
      Effect.forkScoped,
    )
    // The tool of the voice call without a butler (core/voice-call-heard-tool.ts): there only while a call runs.
    const heardReload = yield* registerHeardTool(ctx, { active: () => runningCall()?.mode === "direct" && runningCall()?.stopped === false, learn: learnFix })
    const toPerson = <T>(body: () => T): T => speaking(ctx, undefined, body)
    // Machines panel (core/machines-rpc.ts): the desk of this directory; machines.ts attaches the module's port.
    const machinesRpc = createMachinesRpc(machinesDesk(directory))
    // Setup view and credential entry (core/machines-config-rpc.ts): registered after the machines RPC, so these replace its stubs.
    const machinesConfigRpc = createMachinesConfigRpc({
      desk: machinesDesk(directory),
      settings: settingsRpc.settings,
      cred,
      directory,
      projectId: (ctx.location as { project?: { id?: string } }).project?.id,
    })
    const apexUi = yield* ctx.rpc.register(UI_RPC_DEFINITION as never, {
      ...effectHandlers(settingsRpc.handlers, undefined, toPerson),
      ...effectHandlers(machinesRpc.handlers, undefined, toPerson),
      ...effectHandlers(machinesConfigRpc.handlers, undefined, toPerson),
      ...effectHandlers(shellLive.handlers, undefined, toPerson),
      // Workbench methods (core/workbench-rpc.ts): stubs answer not-implemented until their lanes land; plan.gantt is real.
      ...effectHandlers(
        workbenchHandlers(
          {
            directory,
            plan: {
              view: async (sessionID: string) => {
                const rootID = await resolveRootSessionID(ctx, sessionID)
                const plan = planFromRecord(readRecord(rootID))
                return { rootID, view: liveView(plan, rootID, planDetailInfo(plan)) }
              },
            },
            memory,
            proposals,
            usage: () => workbench.config().usage,
            voice: () => workbench.config().voice,
            voiceCall: {
              persona: livePersonaPort(ctx),
              vocab: liveVocabulary((text) => outboundRedact?.(text)),
              redact: (text) => outboundRedact?.(text),
              callTool: () => heardReload(),
              serverUrl: () => workbench.config().events.server.url,
            },
            maintStandalone: () => workbench.config().maintenance.stuck.standalone === true,
          },
          workbench.enabled,
        ),
        undefined,
        toPerson,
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
          return { rootID, plan: liveView(plan, rootID, planDetailInfo(plan)), bar: workbench.config().plan?.bar === true }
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
      "cred.claim": (input: { requestID?: unknown; instance?: unknown }) => Effect.sync(() => credLogged("claim", input, () => cred.claim(input ?? {}, directory))),
      "cred.submit": (input: { requestID?: unknown; token?: unknown; fields?: unknown }) =>
        Effect.sync(() => credReply(() => cred.submit(input ?? {}, directory))),
      "cred.cancel": (input: { requestID?: unknown; token?: unknown }) =>
        Effect.sync(() => credReply(() => cred.cancel(input ?? {}, directory))),
      "cred.release": (input: { requestID?: unknown; token?: unknown; instance?: unknown }) =>
        Effect.sync(() => credLogged("release", input, () => cred.release(input ?? {}, directory))),
      // Peticiones abiertas para una ventana que se abre o recarga: las mismas que el evento, sin valores (core/cred-ui.ts list).
      // The plugin instance's directory (as cred.claim), so a path the window writes differently cannot hide a request.
      "cred.pending": (input: { directory?: unknown; sessionID?: unknown }) =>
        Effect.sync(() => credReply(() => ({ requests: cred.list({ directory, ...(input?.sessionID !== undefined ? { sessionID: input.sessionID } : {}) }) }))),
      // Presencia de una UI (Desktop, Web, TUI): solo metadatos, sin valores (core/ui-presence.ts).
      "ui.presence": (input: unknown) =>
        Effect.sync(() => {
          const parsed = parsePresence(input)
          if ("error" in parsed) return { error: parsed.error }
          presence.report(parsed)
          return { status: "ok" }
        }),
      // Lo que la persona mandó desde la caja de una ventana (core/typed-ledger.ts).
      "typed.attest": (input: unknown) => Effect.sync(() => attestTyped(input, { isPresent: windowPresent })),
    } as never)

    emitSettings = (name, data) => {
      const emitter = apexUi.events.emit as unknown as (name: string, data: Record<string, unknown>) => Effect.Effect<void, unknown>
      Effect.runFork(emitter(name, data).pipe(Effect.catchCause(() => Effect.void)))
    }

    machinesRpc.desk.setEmitter((name, data) => {
      const emitter = apexUi.events.emit as unknown as (name: string, data: Record<string, unknown>) => Effect.Effect<void, unknown>
      Effect.runFork(emitter(name, data).pipe(Effect.catchCause(() => Effect.void)))
    })

    emitShellLive = (data) => {
      const emitter = apexUi.events.emit as unknown as (name: string, data: Record<string, unknown>) => Effect.Effect<void, unknown>
      Effect.runFork(emitter("shell.live", data).pipe(Effect.catchCause(() => Effect.void)))
    }

    // memory.updated (every write, core/memory-admin.ts) and proposals.updated (core/proposal-apply.ts): live only.
    emitWb = (name, data) => {
      const emitter = apexUi.events.emit as unknown as (name: string, data: Record<string, unknown>) => Effect.Effect<void, unknown>
      Effect.runFork(emitter(name, data).pipe(Effect.catchCause(() => Effect.void)))
    }
    // This instance's GUI emitter: memory.updated (every registered emitter) and maint.alert (this directory's
    // watcher). Removed when the plugin closes (core/workbench-rpc.ts setWorkbenchSinks).
    const clearWbSinks = setWorkbenchSinks(emitWb, directory)
    yield* Effect.addFinalizer(() => Effect.sync(clearWbSinks))
    // The proposals timer: one owner per server, chosen by the registry in core/workbench-gate.ts (the most recent live
    // instance whose switch is on). This instance registers its start (startProposalsTimer) and its release; the
    // release hands the timer to the next enabled instance. Passes read the owner's switch.
    const releaseProposals = registerWorkbench({
      enabled: workbench.enabled,
      start: () => startProposalsTimer(proposals, undefined, workbench.enabled),
    })
    yield* Effect.addFinalizer(() => Effect.sync(releaseProposals))

    // OpenCode Web with the call in a bar (voice.call.web.url and .port): its page must be there before the first call. In the background, as it may start the daemon.
    if (workbench.enabled()) {
      let closed = false
      yield* Effect.addFinalizer(() => Effect.sync(() => void (closed = true)))
      yield* Effect.promise(() => askForRoom(workbench.config().voice, callDaemonPort({ version: APEX_VERSION }), (line) => pluginLog("warn", `voice: ${line}`), { held: () => daemonHeldByCall(APEX_VERSION), stopped: () => closed }).catch(() => undefined)).pipe(Effect.forkScoped)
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
    // Sonda de dispositivo del push de credenciales (core/cred-ui.ts `notify`): sin dispositivo no hay canal móvil.
    const seenPush: CredProbe = new Map()
    yield* registerCredProbe(ctx, seenPush)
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
      notify: (input) => notifyPhone(ctx, seenPush, input),
      clearNotice: (requestID) => clearPhone(ctx, requestID),
      viewers: (sessionID, now) => presence.viewers(sessionID, now),
      isPresent: (instance, now, sessionID) => presence.isPresent(instance, now, sessionID),
    })
    // Arranque: las hijas de códigos que un cierre anterior no llegó a borrar. En segundo plano, como la conciliación.
    yield* Effect.forkScoped(Effect.promise(() => sweepCodeChildren(ctx, directory)))
    // Descarga o recarga del plugin: nada queda abierto (formularios, páginas, llamadas de herramienta en espera). Se espera
    // la limpieza (push, hijas) hasta CLOSE_WAIT_MS (core/cred-ui.ts closeAll).
    yield* Effect.addFinalizer(() => Effect.promise(() => cred.closeAll()))

    yield* Effect.logInfo(`[apex.ui] active (forms=${formsOn})`)
  }) as Effect.Effect<void, never, Scope.Scope>
}

/**
 * apex UI — formularios de decisión (docs/design/UI.md, fase 2). Funciones puras: sin red
 * ni registro. ui.ts las llama con la ficha del árbol y el servidor de OpenCode.
 *
 * Decisiones:
 *   - Un formulario solo para decidir algo. Hoy: aprobar los pasos pendientes del plan.
 *     Los pasos desmarcados pasan a `skipped`; los demás no se tocan.
 *   - Una respuesta se aplica UNA vez: el estado del formulario vive en la ficha de la raíz
 *     (`ui.forms`) y `settleForm` solo cambia un formulario que sigue `pending`. Así el
 *     `form.replied` que llega a varias instancias del bus no duplica nada.
 *   - Los formularios se guardan en el registro de la máquina: sobreviven a reinicios, y al
 *     arrancar se concilian con el servidor (los eventos `form.*` son efímeros, ROADMAP #19).
 *   - Textos cortos: el título dice qué se decide; la descripción del campo, lo necesario.
 */

import type { PlanState } from "../plan.js"
import { personSay, phrase, sayN, speakIn } from "./speaking.js"
import { EN, ES } from "./text/plan-text.js"
import { EN as LEARN_EN, ES as LEARN_ES, FLAGS_ES } from "./text/learn-text.js"

const say = personSay(EN, ES)
const learn = personSay(LEARN_EN, LEARN_ES)

export const PLAN_APPROVAL_KIND = "plan-approval" as const
/** Formulario de /learn-pending: qué propuestas de aprendizaje se aprueban (learn.ts). */
export const LEARN_APPROVAL_KIND = "learn-approval" as const
/** Formulario de choque en paralelo (advisor.ts, considerRelated): qué hace la persona con el choque. */
export const CLASH_KIND = "parallel-clash" as const
/** Formulario del cortacircuitos del advisor (advisor.ts): esperar, otro modelo o advisor apagado. */
export const BREAKER_KIND = "advisor-breaker" as const
/** Formulario del paso 8 del tour (core/tour-config-form.ts): módulos y `decisive`. No aplica nada. */
export const TOUR_CONFIG_KIND = "tour-config" as const
export const LEARN_APPROVE_KEY = "approve"
export const PLAN_STEPS_KEY = "steps"
/** Campo de elección única de los formularios de decisión (clash, cortacircuitos). */
export const CHOICE_KEY = "choice"
/** Formularios resueltos que se conservan por ficha (los pendientes siempre se conservan). */
const MAX_SETTLED_KEPT = 20

export interface FormOption {
  value: string
  label: string
  description?: string
}

export interface MultiselectField {
  key: string
  type: "multiselect"
  title?: string
  description?: string
  required?: boolean
  options: FormOption[]
  minItems?: number
  default?: string[]
}

/** Elección única entre opciones (campo `string` con `options`, sin texto libre). */
export interface ChoiceField {
  key: string
  type: "string"
  title?: string
  description?: string
  required?: boolean
  options: FormOption[]
  default?: string
  /** `false`: solo las opciones; la app no deja escribir otro valor. */
  custom?: boolean
}

/** Enlace que la app abre en el navegador del teléfono; la app responde `true` al tocarlo. */
export interface ExternalField {
  key: string
  type: "external"
  url: string
  title?: string
  description?: string
}

/** Texto libre sin opciones (campo `string`). Sin `default`: nada prellenado en formularios con secretos. */
export interface TextField {
  key: string
  type: "string"
  title?: string
  description?: string
  required?: boolean
  placeholder?: string
  /** Regex que la respuesta debe cumplir; el servidor de OpenCode lo valida al responder. */
  pattern?: string
  maxLength?: number
  /** Se envía tal cual a la app; sin `options` no cambia nada. */
  custom?: boolean
}

/**
 * Campo de texto con valor prellenado: solo para datos que NO son secretos (el valor actual de una edición).
 * Los campos secretos usan SecretTextField, que nunca lleva `default`.
 */
export interface PrefilledTextField {
  key: string
  type: "string"
  title?: string
  description?: string
  required?: boolean
  default?: string
  minLength?: number
  maxLength?: number
  pattern?: string
  custom?: boolean
}

/**
 * Campo secreto de texto: sin `default` ni `placeholder` (ni el secreto ni una propuesta salen en el formulario).
 * Sin `minLength` cuando es opcional: el servidor de OpenCode rechaza "" contra `minLength` (form.ts:324).
 */
export interface SecretTextField {
  key: string
  type: "string"
  title?: string
  description?: string
  required?: boolean
  minLength?: number
  maxLength?: number
  pattern?: string
  custom?: boolean
}

/** Casilla sí/no (campo `boolean`). */
export interface BooleanField {
  key: string
  type: "boolean"
  title?: string
  description?: string
  default?: boolean
}

export interface FormDraft {
  title: string
  fields: (MultiselectField | ChoiceField | TextField | PrefilledTextField | SecretTextField | BooleanField | ExternalField)[]
  /** Metadatos extra del formulario (se suman a los de apex; ver ui-server.ts). */
  metadata?: Record<string, unknown>
}

export type FormState = "pending" | "answered" | "cancelled"

export interface PendingForm {
  formID: string
  kind: typeof PLAN_APPROVAL_KIND | typeof LEARN_APPROVAL_KIND | typeof CLASH_KIND | typeof BREAKER_KIND | typeof TOUR_CONFIG_KIND
  /** ID de la sesión raíz donde está el formulario (y la ficha). */
  rootID: string
  /** Directorio de la instancia que lo creó: desde ahí se consulta al reconciliar. */
  directory: string
  /**
   * URL base del servidor de OpenCode que creó el formulario (sin credenciales). Al conciliar
   * solo se tocan los formularios de este servidor (oracle, 5): otro servidor no sabe de ellos.
   */
  server?: string
  createdAt: number
  state: FormState
  /** IDs de paso que el formulario ofrecía (los pendientes en el momento de crearlo). */
  offered: (number | string)[]
  /** Texto corto para los avisos al contestar (recursos del choque, hora del corte). Sin secretos. */
  detail?: string
  resolvedAt?: number
}

/** Parcela `ui` de la ficha del registro (core/registry.ts). */
export interface UiParcel {
  forms?: PendingForm[]
}

/** Respuesta del formulario tal como la da OpenCode: campo → valor. */
export type Answer = Record<string, unknown>

/** Estado remoto de un formulario (`session.form.get`). `missing` = 404 del servidor. */
export type RemoteState = { status: "pending" } | { status: "answered"; answer: Answer } | { status: "cancelled" }

export type Outcome = { kind: "answered"; answer: unknown } | { kind: "cancelled" }

export type Settlement =
  | { kind: "applied"; keep: number[]; skip: number[] }
  | { kind: "invalid" }
  | { kind: "inactive" }
  | { kind: "cancelled" }

const identity = (text: string): string => text

/** Recorta a `max` caracteres en una sola línea. */
export function truncate(text: string, max: number): string {
  const clean = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1))}…`
}

/**
 * Borrador del formulario de aprobación: un multiselect con los pasos `pending`, todos
 * marcados por defecto. `redact` pasa por el motor de redacción (los títulos no llevan secretos).
 * Devuelve null si no queda ningún paso pendiente.
 */
export function planApprovalDraft(
  plan: PlanState,
  redact: (text: string) => string = identity,
): { draft: FormDraft; offered: number[] } | null {
  const pending = plan.steps.filter((step) => step.status === "pending")
  if (pending.length === 0) return null

  const options: FormOption[] = pending.map((step) => {
    const details = [step.specialist, ...(step.files ?? [])].filter(Boolean).join(", ")
    return {
      value: String(step.id),
      label: truncate(`${step.id}. ${redact(step.title)}`, 120),
      ...(details ? { description: truncate(redact(details), 200) } : {}),
    }
  })

  return {
    draft: {
      title: truncate(say("formTitle", { goal: redact(plan.goal) }), 120),
      fields: [
        {
          key: PLAN_STEPS_KEY,
          type: "multiselect",
          title: say("steps"),
          description: say("stepsHelp"),
          required: true,
          minItems: 1,
          options: [...options, { value: NONE_OPTION_VALUE, label: say("skipAll") }],
          default: options.map((option) => option.value),
        },
      ],
    },
    offered: pending.map((step) => step.id),
  }
}

/**
 * Lee la respuesta: `keep` (pasos marcados) y `skip` (los ofrecidos y desmarcados). Con «Ninguno»
 * marcado se saltan todos. Null si la respuesta no tiene la forma esperada o no marca nada.
 */
export function parseApproval(answer: unknown, offered: number[]): { keep: number[]; skip: number[] } | null {
  if (typeof answer !== "object" || answer === null) return null
  const value = (answer as Record<string, unknown>)[PLAN_STEPS_KEY]
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return null
  const chosen = new Set(value as string[])
  if (chosen.has(NONE_OPTION_VALUE)) return { keep: [], skip: [...offered] }
  const keep = offered.filter((id) => chosen.has(String(id)))
  if (keep.length === 0) return null
  const skip = offered.filter((id) => !chosen.has(String(id)))
  return { keep, skip }
}

/**
 * Salta los pasos de `skip` que siguen `pending`. Los que ya están en marcha o cerrados no
 * se tocan, ni los añadidos después de crear el formulario (no están en `skip`).
 * Devuelve un plan nuevo; sube la versión solo si cambió algo.
 */
export function applyApproval(plan: PlanState, skip: number[], now: number = Date.now()): PlanState {
  const drop = new Set(skip)
  let changed = false
  const steps = plan.steps.map((step) => {
    if (step.status !== "pending" || !drop.has(step.id)) return step
    changed = true
    return { ...step, status: "skipped" as const, updatedAt: now }
  })
  return changed ? { ...plan, steps, version: plan.version + 1, updatedAt: now } : plan
}

/** Text for a resolved form: the person sees it (sayHidden), the model gets it (synthetic, resume). */
export function settlementText(settlement: Settlement): string {
  switch (settlement.kind) {
    case "applied": {
      const kept = settlement.keep.length
      const total = kept + settlement.skip.length
      if (kept === 0) return say("skippedAll", { total, ids: settlement.skip.join(", ") })
      const skipped = settlement.skip.length > 0 ? say("skipped", { ids: settlement.skip.join(", ") }) : ""
      return say("approved", { kept, total, skipped })
    }
    case "invalid":
      return say("invalid")
    case "inactive":
      return say("inactive")
    case "cancelled":
      return say("cancelled")
  }
}

/** Same text for the model: always English. */
export const settlementModelText = (settlement: Settlement): string => speakIn("en", () => settlementText(settlement))

/** Los formularios de la ficha que siguen sin contestar. */
export function pendingForms(parcel: UiParcel | undefined): PendingForm[] {
  return (parcel?.forms ?? []).filter((form) => form.state === "pending")
}

/** Añade un formulario y recorta los resueltos antiguos (los pendientes no se recortan). */
export function addForm(parcel: UiParcel | undefined, form: PendingForm): UiParcel {
  const forms = [...(parcel?.forms ?? []), form]
  const settled = forms.filter((item) => item.state !== "pending")
  const keep = new Set(settled.slice(Math.max(0, settled.length - MAX_SETTLED_KEPT)))
  return { forms: forms.filter((item) => item.state === "pending" || keep.has(item)) }
}

/**
 * Pasa un formulario `pending` a su estado final. Devuelve `settled` solo si ESTA llamada
 * lo cambió: si ya estaba resuelto (otra instancia, o un reinicio), devuelve undefined.
 */
export function settleForm(
  parcel: UiParcel | undefined,
  formID: string,
  state: "answered" | "cancelled",
  now: number = Date.now(),
): { parcel: UiParcel; settled?: PendingForm } {
  let settled: PendingForm | undefined
  const forms: PendingForm[] = []
  for (const form of parcel?.forms ?? []) {
    if (form.formID === formID && form.state === "pending") {
      settled = { ...form, state, resolvedAt: now }
      forms.push(settled)
    } else {
      forms.push(form)
    }
  }
  return { parcel: { ...parcel, forms }, ...(settled ? { settled } : {}) }
}

/**
 * Decide qué hacer con un formulario pendiente a la vista del servidor:
 *   - sigue pendiente, o no se pudo consultar (null) → nada;
 *   - contestado → aplicar la respuesta;
 *   - cancelado, o `missing` (404: el servidor no lo tiene) → cerrar sin aplicar.
 */
export function reconcileForm(
  form: PendingForm,
  remote: RemoteState | "missing" | null,
): { action: "none" } | { action: "answered"; answer: Answer } | { action: "cancelled" } {
  if (form.state !== "pending" || remote === null) return { action: "none" }
  if (remote === "missing") return { action: "cancelled" }
  if (remote.status === "answered") return { action: "answered", answer: remote.answer }
  if (remote.status === "cancelled") return { action: "cancelled" }
  return { action: "none" }
}

/**
 * Traduce el resultado de un formulario en lo que se aplica al plan.
 * `plan` es el plan actual de la raíz (puede ser undefined).
 */
export function interpret(outcome: Outcome, offered: number[], plan: PlanState | undefined): Settlement {
  if (outcome.kind === "cancelled") return { kind: "cancelled" }
  const parsed = parseApproval(outcome.answer, offered)
  if (!parsed) return { kind: "invalid" }
  if (!plan?.active) return { kind: "inactive" }
  return { kind: "applied", keep: parsed.keep, skip: parsed.skip }
}

/** Formularios de aprobación del plan pendientes (los de aprendizaje son de otro dueño). */
export function pendingPlanForms(parcel: UiParcel | undefined): PendingForm[] {
  return pendingForms(parcel).filter((form) => form.kind === PLAN_APPROVAL_KIND)
}

/** Formularios que contesta ui.ts (plan y advisor); los de aprendizaje los contesta learn.ts. */
export function pendingUiForms(parcel: UiParcel | undefined): PendingForm[] {
  return pendingForms(parcel).filter((form) => form.kind !== LEARN_APPROVAL_KIND)
}

/** Formularios de aprendizaje pendientes. */
export function pendingLearnForms(parcel: UiParcel | undefined): PendingForm[] {
  return pendingForms(parcel).filter((form) => form.kind === LEARN_APPROVAL_KIND)
}

/** Propuesta que se puede ofrecer en el formulario de aprobación. */
export interface LearnOffer {
  readonly id: string
  /** Cuerpo de la propuesta: el formulario lo muestra (oracle, 3). */
  readonly body?: string
  readonly type: string
  readonly title: string
  readonly evidence: string
  readonly flags: readonly string[]
  readonly action?: string
  readonly target?: string
  /** Why it waits (unattended learning): the judge's decision, or the rule that kept it. */
  readonly why?: string
}

/**
 * Opción «ninguno» de los formularios de casillas. La app no deja enviar un campo obligatorio sin
 * marcar nada (visto en vivo el 2026-12-09), así que rechazar o saltar todo necesita una opción
 * explícita; si se marca, gana sobre las demás.
 */
export const NONE_OPTION_VALUE = "none"

/** Un multiselect con las propuestas en espera: marcar = aprobar; no marcar = rechazar. */
export function learnApprovalDraft(
  offers: readonly LearnOffer[],
  redact: (text: string) => string = identity,
): { draft: FormDraft; offered: string[] } | null {
  if (offers.length === 0) return null
  const options: FormOption[] = offers.map((offer) => {
    const action = offer.action ? `${offer.action}${offer.target ? ` → ${offer.target}` : ""}` : learn("noDecision")
    const warnings = offer.flags.length > 0 ? ` · ⚠ ${offer.flags.map((flag) => phrase(FLAGS_ES, flag)).join(", ")}` : ""
    return {
      value: offer.id,
      label: truncate(`[${offer.type}] ${redact(offer.title)}`, 120),
      // El cuerpo va en la descripción: la persona aprueba lo que lee, no solo el título (oracle, 3).
      description: truncate(
        `${action} · ${offer.body ? `${truncate(redact(offer.body), 240)} · ` : ""}${learn("offerEvidence", { evidence: truncate(redact(offer.evidence), 120) })}${warnings}${offer.why ? ` · ${truncate(redact(offer.why), 160)}` : ""}`,
        offer.why ? 560 : 400,
      ),
    }
  })
  return {
    draft: {
      title: truncate(sayN(learn, "formTitle", offers.length), 120),
      fields: [
        {
          key: LEARN_APPROVE_KEY,
          type: "multiselect",
          title: learn("formField"),
          description: learn("formHelp"),
          required: false,
          options: [...options, { value: NONE_OPTION_VALUE, label: learn("rejectAll") }],
        },
      ],
    },
    offered: offers.map((offer) => offer.id),
  }
}

/** Respuesta del formulario de aprendizaje: aprobadas y rechazadas, de las ofrecidas. Null si no tiene la forma. */
export function parseLearnApproval(answer: unknown, offered: readonly string[]): { approve: string[]; reject: string[] } | null {
  if (typeof answer !== "object" || answer === null) return null
  const value = (answer as Record<string, unknown>)[LEARN_APPROVE_KEY]
  if (value !== undefined && (!Array.isArray(value) || !value.every((item) => typeof item === "string"))) return null
  const chosen = new Set((value as string[] | undefined) ?? [])
  if (chosen.has(NONE_OPTION_VALUE)) return { approve: [], reject: [...offered] }
  return {
    approve: offered.filter((id) => chosen.has(id)),
    reject: offered.filter((id) => !chosen.has(id)),
  }
}

/**
 * ¿Es de este servidor? Los formularios sin servidor anotado (anteriores) se consideran de
 * cualquiera, como antes. Con servidor conocido en ambos lados, deben coincidir.
 */
export function formOnServer(form: { readonly server?: string }, server: string | undefined): boolean {
  if (form.server === undefined || server === undefined) return true
  return form.server === server
}

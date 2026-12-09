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

export const PLAN_APPROVAL_KIND = "plan-approval" as const
/** Formulario de /learn-pending: qué propuestas de aprendizaje se aprueban (learn.ts). */
export const LEARN_APPROVAL_KIND = "learn-approval" as const
export const LEARN_APPROVE_KEY = "approve"
export const PLAN_STEPS_KEY = "steps"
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

export interface FormDraft {
  title: string
  fields: MultiselectField[]
}

export type FormState = "pending" | "answered" | "cancelled"

export interface PendingForm {
  formID: string
  kind: typeof PLAN_APPROVAL_KIND | typeof LEARN_APPROVAL_KIND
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
      title: truncate(`Aprobar el plan: ${redact(plan.goal)}`, 120),
      fields: [
        {
          key: PLAN_STEPS_KEY,
          type: "multiselect",
          title: "Pasos a ejecutar",
          description:
            "Desmarca los pasos que no quieras: quedan saltados; los demás siguen igual. Para saltar todos, marca solo «Ninguno».",
          required: true,
          minItems: 1,
          options: [...options, { value: NONE_OPTION_VALUE, label: "Ninguno (saltar todos)" }],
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

/** Texto que queda en la sesión al resolver un formulario (sintético sin reanudar). */
export function settlementText(settlement: Settlement): string {
  switch (settlement.kind) {
    case "applied": {
      const kept = settlement.keep.length
      const total = kept + settlement.skip.length
      if (kept === 0) return `[apex · plan] Saltados los ${total} pasos pendientes (${settlement.skip.join(", ")}). No se ejecuta ninguno.`
      const skipped = settlement.skip.length > 0 ? ` Saltados: ${settlement.skip.join(", ")}.` : ""
      return `[apex · plan] Aprobados ${kept} de ${total} pasos pendientes.${skipped} Sigue con los aprobados.`
    }
    case "invalid":
      return "[apex · plan] La respuesta del formulario no es válida; el plan sigue como estaba (/apex-plan)."
    case "inactive":
      return "[apex · plan] El plan ya no está activo; la respuesta no cambia nada."
    case "cancelled":
      return "[apex · plan] No contestaste al formulario de aprobación; el plan sigue como estaba (/apex-plan)."
  }
}

/** Lo que lee el modelo al resolver un formulario (sintético con resume): inglés escueto. La persona ve settlementText. */
export function settlementModelText(settlement: Settlement): string {
  switch (settlement.kind) {
    case "applied": {
      const kept = settlement.keep.length
      const total = kept + settlement.skip.length
      if (kept === 0) return `[apex · plan] All ${total} pending steps skipped (${settlement.skip.join(", ")}). Run none.`
      const skipped = settlement.skip.length > 0 ? ` Skipped: ${settlement.skip.join(", ")}.` : ""
      return `[apex · plan] Approved ${kept} of ${total} pending steps.${skipped} Continue with the approved ones.`
    }
    case "invalid":
      return "[apex · plan] Form answer invalid; plan unchanged (/apex-plan)."
    case "inactive":
      return "[apex · plan] Plan no longer active; answer changed nothing."
    case "cancelled":
      return "[apex · plan] Approval form not answered; plan unchanged."
  }
}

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
    const action = offer.action ? `${offer.action}${offer.target ? ` → ${offer.target}` : ""}` : "sin decidir"
    const warnings = offer.flags.length > 0 ? ` · ⚠ ${offer.flags.join(", ")}` : ""
    return {
      value: offer.id,
      label: truncate(`[${offer.type}] ${redact(offer.title)}`, 120),
      // El cuerpo va en la descripción: la persona aprueba lo que lee, no solo el título (oracle, 3).
      description: truncate(
        `${action} · ${offer.body ? `${truncate(redact(offer.body), 240)} · ` : ""}evidencia: ${truncate(redact(offer.evidence), 120)}${warnings}`,
        400,
      ),
    }
  })
  return {
    draft: {
      title: truncate(`Aprendizaje: ${offers.length} propuesta(s) para aprobar`, 120),
      fields: [
        {
          key: LEARN_APPROVE_KEY,
          type: "multiselect",
          title: "Aprobar",
          description:
            "Marca las que quieras guardar; las que no marques se rechazan. Para rechazar todas, marca solo «Ninguna». Nada se escribe sin aprobarlo aquí.",
          required: false,
          options: [...options, { value: NONE_OPTION_VALUE, label: "Ninguna (rechazar todas)" }],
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

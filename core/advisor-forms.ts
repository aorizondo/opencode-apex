/**
 * apex advisor — formularios de decisión: choque en paralelo y cortacircuitos (docs/design/UI.md,
 * fase 2). Funciones puras: sin red ni registro. advisor.ts crea los formularios; ui.ts aplica la
 * respuesta (core/ui-forms.ts guarda el estado en la ficha de la raíz).
 *
 * Decisiones:
 *   - Elección única (campo `string` con `options`): cada opción es una decisión distinta.
 *   - Sin plazo: un formulario sin contestar o cancelado no cambia nada; el permiso sigue en `ask`
 *     y la persona lo decide en el aviso de OpenCode (UI.md: no bloquea al agente).
 *   - Un formulario pendiente por raíz y tipo (UI.md: uno a la vez por sesión).
 *   - Las respuestas llegan a la raíz que preguntó: sesión y aviso de texto (next-turn, no despierta).
 */

import { BREAKER_KIND, CHOICE_KEY, CLASH_KIND, pendingForms, truncate, type ChoiceField, type FormDraft, type FormOption, type PendingForm, type UiParcel } from "./ui-forms.js"
import { personSay } from "./speaking.js"
import { EN, ES } from "./text/advisor-text.js"

const say = personSay(EN, ES)

export type ClashChoice = "continue" | "wait" | "card"
export type BreakerChoice = "wait" | "next" | "off"

/** Un choque: otra sesión tocó el mismo recurso hace poco. */
export interface ClashFact {
  readonly rootID: string
  readonly title?: string
  readonly resource: string
  readonly minutesAgo: number
}

/** Texto para la persona (sayHidden) y para el modelo (nota next-turn). */
export interface Notice {
  readonly person: string
  readonly model: string
}

const identity = (text: string): string => text

const choiceField = (options: FormOption[], description: string): ChoiceField => ({
  key: CHOICE_KEY,
  type: "string",
  title: say("whatNow"),
  description,
  required: true,
  options,
})

/** Formulario del choque: los hechos (sesión, recurso, hace cuánto) y lo que quiere escribir. */
export function clashDraft(facts: readonly ClashFact[], writes: readonly string[], redact: (text: string) => string = identity): FormDraft {
  const who = facts.map((fact) => `'${truncate(redact(fact.title ?? fact.rootID), 60)}'`).join(", ")
  const detail = facts
    .map((fact) => say("clashFact", { resource: truncate(redact(fact.resource), 120), minutes: Math.max(1, fact.minutesAgo) }))
    .join("; ")
  const wanted = writes.map((write) => truncate(redact(write), 120)).join(", ")
  return {
    title: truncate(say("clashTitle", { who }), 120),
    fields: [
      choiceField(
        [
          { value: "continue", label: say("continue"), description: say("continueHelp") },
          { value: "wait", label: say("wait"), description: say("waitHelp") },
          { value: "card", label: say("card"), description: say("cardHelp") },
        ],
        truncate(say("clashDetail", { facts: detail, wanted }), 400),
      ),
    ],
  }
}

/** Formulario del cortacircuitos: el motivo del último fallo y hasta cuándo está abierto. */
export function breakerDraft(reason: string, untilUtc: string, redact: (text: string) => string = identity): FormDraft {
  return {
    title: say("breakerTitle"),
    fields: [
      choiceField(
        [
          { value: "wait", label: say("wait"), description: say("breakerWaitHelp", { until: untilUtc }) },
          { value: "next", label: say("next"), description: say("nextHelp") },
          { value: "off", label: say("off"), description: say("offHelp") },
        ],
        truncate(say("breakerDetail", { reason: redact(reason) }), 400),
      ),
    ],
  }
}

/** Elección del formulario. Null si la respuesta no tiene la forma o no es una de las opciones. */
export function parseChoice<T extends string>(answer: unknown, allowed: readonly T[]): T | null {
  if (typeof answer !== "object" || answer === null) return null
  const value = (answer as Record<string, unknown>)[CHOICE_KEY]
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null
}

/** Texto de la elección del choque. `card` trae la ficha ya escrita (`card`). */
export function clashNotice(choice: ClashChoice, known: string | undefined, card = ""): Notice {
  const resources = known ?? "the same resources"
  const theirs = known ?? say("sameResources")
  switch (choice) {
    case "continue":
      return {
        person: say("clashContinue", { resources: theirs }),
        model: `[apex · parallel] Person chose to continue despite the collision on ${resources}; the permission prompt is theirs.`,
      }
    case "wait":
      return {
        person: say("clashWait", { resources: theirs }),
        model: `[apex · parallel] Person chose wait: hold writes to ${resources}; do the rest and re-check before writing.`,
      }
    case "card":
      return {
        person: card || say("clashNoCard"),
        model: `[apex · parallel] Person read the other session's card; no change.`,
      }
  }
}

/** Texto de la elección del cortacircuitos. */
export function breakerNotice(choice: BreakerChoice, untilUtc: string | undefined): Notice {
  switch (choice) {
    case "wait":
      return {
        person: say("breakerWait", { until: untilUtc ?? say("later") }),
        model: `[apex · advisor] Person chose to wait; advisor paused; permissions go to the person.`,
      }
    case "next":
      return {
        person: say("breakerNext"),
        model: `[apex · advisor] Person chose the next model; breaker closed; advisor retries on the next candidate.`,
      }
    case "off":
      return {
        person: say("breakerOff"),
        model: `[apex · advisor] Person turned the advisor off for this session; permissions are theirs.`,
      }
  }
}

/** ¿Hay ya un formulario de este tipo pendiente en la raíz? */
export function hasPendingKind(parcel: UiParcel | undefined, kind: typeof CLASH_KIND | typeof BREAKER_KIND): boolean {
  return pendingForms(parcel).some((form: PendingForm) => form.kind === kind)
}

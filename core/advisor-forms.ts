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
  title: "What now?",
  description,
  required: true,
  options,
})

/** Formulario del choque: los hechos (sesión, recurso, hace cuánto) y lo que quiere escribir. */
export function clashDraft(facts: readonly ClashFact[], writes: readonly string[], redact: (text: string) => string = identity): FormDraft {
  const who = facts.map((fact) => `'${truncate(redact(fact.title ?? fact.rootID), 60)}'`).join(", ")
  const detail = facts
    .map((fact) => `${truncate(redact(fact.resource), 120)} changed ${Math.max(1, fact.minutesAgo)} min ago`)
    .join("; ")
  const wanted = writes.map((write) => truncate(redact(write), 120)).join(", ")
  return {
    title: truncate(`Parallel write: ${who}`, 120),
    fields: [
      choiceField(
        [
          { value: "continue", label: "Continue", description: "I answer the permission prompt myself" },
          { value: "wait", label: "Wait", description: "Hold writes to these resources; do the rest" },
          { value: "card", label: "Show their card", description: "Read the other session's card here" },
        ],
        truncate(`${detail}. Wanted: ${wanted}.`, 400),
      ),
    ],
  }
}

/** Formulario del cortacircuitos: el motivo del último fallo y hasta cuándo está abierto. */
export function breakerDraft(reason: string, untilUtc: string, redact: (text: string) => string = identity): FormDraft {
  return {
    title: "Advisor paused: repeated failures",
    fields: [
      choiceField(
        [
          { value: "wait", label: "Wait", description: `Permissions come to you until ${untilUtc} UTC` },
          { value: "next", label: "Next model", description: "Close the breaker; the advisor tries the next model" },
          { value: "off", label: "Keep asking me", description: "Advisor off for this session" },
        ],
        truncate(`Last failure: ${redact(reason)}.`, 400),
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
export function clashNotice(choice: ClashChoice, resources: string, card = ""): Notice {
  switch (choice) {
    case "continue":
      return {
        person: `[apex · parallel] Continuing despite the collision on ${resources}. You answer the permission prompt.`,
        model: `[apex · parallel] Person chose to continue despite the collision on ${resources}; the permission prompt is theirs.`,
      }
    case "wait":
      return {
        person: `[apex · parallel] Holding writes to ${resources}; the rest carries on.`,
        model: `[apex · parallel] Person chose wait: hold writes to ${resources}; do the rest and re-check before writing.`,
      }
    case "card":
      return {
        person: card || `[apex · parallel] No card for the other session.`,
        model: `[apex · parallel] Person read the other session's card; no change.`,
      }
  }
}

/** Texto de la elección del cortacircuitos. */
export function breakerNotice(choice: BreakerChoice, untilUtc: string): Notice {
  switch (choice) {
    case "wait":
      return {
        person: `[apex · advisor] Advisor stays paused until ${untilUtc} UTC; permissions come to you.`,
        model: `[apex · advisor] Person chose to wait; advisor paused; permissions go to the person.`,
      }
    case "next":
      return {
        person: `[apex · advisor] Breaker closed; the advisor tries the next model on the next permission.`,
        model: `[apex · advisor] Person chose the next model; breaker closed; advisor retries on the next candidate.`,
      }
    case "off":
      return {
        person: `[apex · advisor] Advisor off for this session; you decide its permissions.`,
        model: `[apex · advisor] Person turned the advisor off for this session; permissions are theirs.`,
      }
  }
}

/** ¿Hay ya un formulario de este tipo pendiente en la raíz? */
export function hasPendingKind(parcel: UiParcel | undefined, kind: typeof CLASH_KIND | typeof BREAKER_KIND): boolean {
  return pendingForms(parcel).some((form: PendingForm) => form.kind === kind)
}

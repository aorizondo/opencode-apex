/**
 * Formulario del paso 8 del tour («Tu configuración», docs/design/TOUR.md): un sí/no por módulo y
 * la elección de `decisive`. Funciones puras: sin red ni registro. ui.ts crea el formulario y
 * aplica la respuesta.
 *
 * Decisiones:
 *   - La respuesta NO escribe la configuración: se lleva al modelo y a la persona como texto, y el
 *     modelo enseña el diff y espera aprobación (aplicarlo pide recargar el plugin o reiniciar).
 *   - Sin campos obligatorios: desmarcar todos los módulos es una respuesta válida.
 */

import type { FormDraft, FormOption } from "./ui-forms.js"
import type { Notice } from "./advisor-forms.js"
import { AUTONOMY_LEVELS, type AutonomyLevel } from "./autonomy-table.js"
import { personSay } from "./speaking.js"
import { EN, ES } from "./text/config-text.js"

const say = personSay(EN, ES)

export const TOUR_MODULES_KEY = "modules"
export const TOUR_DECISIVE_KEY = "decisive"
export const TOUR_AUTONOMY_KEY = "autonomy"
/** The form's option for no general level: each function keeps its own setting. */
export const TOUR_AUTONOMY_UNSET = "unset"

export interface TourConfigChoice {
  /** Módulos que quedan encendidos (de los conocidos). */
  readonly modules: string[]
  /** true: el advisor decide; false: solo anota. */
  readonly decisive: boolean
  /** The general autonomy level, `unset` for none; absent when the form did not ask. */
  readonly autonomy?: AutonomyLevel | typeof TOUR_AUTONOMY_UNSET
}

/** Borrador: una casilla por módulo (marcada si está encendido) y la elección de `decisive`. With `autonomy` (the level now, or `unset`), also the general level. */
export function tourConfigDraft(modules: Record<string, boolean>, decisive: boolean, autonomy?: string): FormDraft {
  const names = Object.keys(modules)
  const options: FormOption[] = names.map((name) => ({
    value: name,
    label: name,
    description: say(modules[name] ? "onNow" : "offNow"),
  }))
  const modes: FormOption[] = [
    { value: "decisive", label: say("decisive"), description: say("decisiveHelp") },
    { value: "annotate", label: say("annotate"), description: say("annotateHelp") },
  ]
  const levels: FormOption[] = [
    { value: TOUR_AUTONOMY_UNSET, label: say("unset"), description: say("unsetHelp") },
    { value: "manual", label: say("manual"), description: say("manualHelp") },
    { value: "supervised", label: say("supervised"), description: say("supervisedHelp") },
    { value: "unattended", label: say("unattended"), description: say("unattendedHelp") },
  ]
  return {
    title: say(autonomy === undefined ? "tourTitle" : "tourTitleAutonomy"),
    fields: [
      {
        key: TOUR_MODULES_KEY,
        type: "multiselect",
        title: say("modules"),
        description: say("modulesHelp"),
        required: false,
        options,
        default: names.filter((name) => modules[name]),
      },
      {
        key: TOUR_DECISIVE_KEY,
        type: "string",
        title: say("mode"),
        description: say("modeHelp"),
        required: true,
        options: modes,
        default: decisive ? "decisive" : "annotate",
      },
      ...(autonomy === undefined
        ? []
        : [
            {
              key: TOUR_AUTONOMY_KEY,
              type: "string" as const,
              title: say("autonomy"),
              description: say("autonomyHelp"),
              required: true,
              options: levels,
              default: levels.some((level) => level.value === autonomy) ? autonomy : TOUR_AUTONOMY_UNSET,
            },
          ]),
    ],
  }
}

/**
 * Lee la respuesta. `known` son los módulos ofrecidos: un nombre fuera de ellos no vale.
 * Un campo de módulos ausente cuenta como ninguno marcado. Null si la forma no es la esperada.
 */
export function parseTourConfig(answer: unknown, known: readonly string[]): TourConfigChoice | null {
  if (typeof answer !== "object" || answer === null) return null
  const record = answer as Record<string, unknown>
  const modules = record[TOUR_MODULES_KEY] ?? []
  if (!Array.isArray(modules) || !modules.every((item) => typeof item === "string" && known.includes(item))) return null
  const mode = record[TOUR_DECISIVE_KEY]
  if (mode !== "decisive" && mode !== "annotate") return null
  const autonomy = record[TOUR_AUTONOMY_KEY]
  if (autonomy !== undefined && autonomy !== TOUR_AUTONOMY_UNSET && !(AUTONOMY_LEVELS as readonly unknown[]).includes(autonomy)) return null
  return {
    modules: [...new Set(modules as string[])],
    decisive: mode === "decisive",
    ...(autonomy !== undefined ? { autonomy: autonomy as NonNullable<TourConfigChoice["autonomy"]> } : {}),
  }
}

/** Texto para la persona (sayHidden) y para el modelo (nota next-turn). Sin aplicar nada. */
export function tourConfigNotice(choice: TourConfigChoice, known: readonly string[]): Notice {
  const on = choice.modules.length > 0 ? choice.modules.join(", ") : "none"
  const off = known.filter((name) => !choice.modules.includes(name))
  const offText = off.length > 0 ? off.join(", ") : "none"
  const level = choice.autonomy === undefined ? "" : choice.autonomy === TOUR_AUTONOMY_UNSET ? say("levelUnset") : say("level", { level: choice.autonomy })
  const levelKey = choice.autonomy === undefined ? "" : `, autonomy=${choice.autonomy === TOUR_AUTONOMY_UNSET ? "(remove the key)" : JSON.stringify(choice.autonomy)}`
  const levelDiff = choice.autonomy === undefined ? "" : ", autonomy in the global config"
  return {
    person: say("tourNoted", { on: choice.modules.join(", ") || say("noModules"), mode: say(choice.decisive ? "decides" : "annotates"), level }),
    model: `[apex · tour] Person chose modules on: ${on}; off: ${offText}; advisor decisive=${choice.decisive}${levelKey}. Show the config diff (modules, advisor.decisive${levelDiff}) and apply only after their approval; applying needs a plugin reload or server restart.`,
  }
}

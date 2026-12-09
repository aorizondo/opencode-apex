/**
 * Log del plugin desde callbacks (temporizadores, promesas). En modo servicio, `console.*` de un
 * plugin no llega a opencode.log; `Effect.log*` sí, pero solo dentro del contexto del plugin. Aquí
 * se captura ese contexto al cargar (index.ts) y se usa después con `Effect.runForkWith`.
 */

import { Effect } from "effect"
import type { Context } from "effect"

const CELL = Symbol.for("apex.plugin-log.v1")

function cell(): { context?: Context.Context<never> } {
  const bag = globalThis as Record<symbol, { context?: Context.Context<never> } | undefined>
  bag[CELL] ??= {}
  return bag[CELL]!
}

/** Captura el contexto (logger incluido) del plugin. Llamar dentro de su Effect.gen. */
export const captureLogContext: Effect.Effect<void> = Effect.gen(function* () {
  cell().context = yield* Effect.context<never>()
})

/** Escribe en el log del servidor. Nunca lanza; sin contexto capturado cae a la consola. */
export function pluginLog(level: "info" | "warn" | "error", text: string): void {
  try {
    const effect = level === "info" ? Effect.logInfo(text) : level === "warn" ? Effect.logWarning(text) : Effect.logError(text)
    const context = cell().context
    if (context) Effect.runForkWith(context)(effect)
    else (level === "info" ? console.log : level === "warn" ? console.warn : console.error)(text)
  } catch {
    // El log nunca debe romper a quien lo llama.
  }
}

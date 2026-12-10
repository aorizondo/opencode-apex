/**
 * Mensajes visibles solo para la persona (el "synthetic + noReply" de OpenCode V1).
 *
 * En V2 no hay canal para pintar texto a la persona desde un plugin de servidor:
 * el `text` de un sintético va solo al modelo y la UI apenas pinta la `description`.
 * El camino inverso sí existe: un prompt (`POST /session/:id/prompt`) crea un mensaje
 * de tipo `user`, que TODAS las interfaces pintan entero, y su `metadata` se persiste
 * y llega al hook `session.context` pero nunca al proveedor (session.d.ts:22).
 *
 * Patrón (verificado en vivo 2026-12-08):
 *   1. Inyectar el aviso como prompt con `resume: false` y `metadata: { [HIDDEN_FLAG]: true }`.
 *      La persona lo ve en el chat; queda en la cola hasta la siguiente ejecución.
 *   2. Este hook quita esos mensajes del contexto en CADA petición al modelo:
 *      el agente no los recibe nunca.
 */

import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { APEX_DELIVERED_META, recordApexPrompt } from "./apex-prompts.js"
import { registryDirectory } from "./registry.js"
import type { Scope } from "effect"

/** Marca en `metadata` del mensaje: visible para la persona, invisible para el modelo. */
export const HIDDEN_FLAG = "apexHidden"

/** Deja fuera del contexto los mensajes marcados. Devuelve cuántos quitó (para el log). */
export function dropHidden(messages: Array<{ metadata?: Record<string, unknown> }>): number {
  let removed = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.metadata?.[HIDDEN_FLAG] === true) {
      messages.splice(i, 1)
      removed++
    }
  }
  return removed
}

/** Registra el filtro del contexto. Inofensivo si nadie marca mensajes. */
export function registerHiddenMessages(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    // `compaction`, `generate` y `title` también llevan `messages` (extienden
    // SessionContext/SessionRequest): sin filtrarlos, el texto oculto se colaría
    // en un resumen de compactación o en el título de la sesión.
    for (const hook of ["context", "compaction", "generate", "title"] as const) {
      yield* ctx.session.hook(hook, (event: { messages: Array<{ metadata?: Record<string, unknown> }> }) =>
        // console.* no llega a opencode.log en modo servicio: usar Effect.log*.
        Effect.sync(() => dropHidden(event.messages)).pipe(
          Effect.flatMap((removed) =>
            removed > 0
              ? Effect.logInfo(`[apex.hidden] ${removed} person-only message(s) filtered from ${hook}`)
              : Effect.void,
          ),
        ),
      )
    }
    yield* Effect.logInfo("[apex.hidden] person-only message filter active")
  })
}

/**
 * Deja una respuesta de comando para la persona, sin despertar al agente: un prompt con
 * `resume: false` y la marca `HIDDEN_FLAG`. La UI lo pinta como burbuja de usuario, así que
 * el texto debe empezar por "[apex · …]" para distinguirlo de lo que escribe la persona.
 * Best-effort, como `say()` de ui.ts: un fallo se registra y no para el comando.
 */
export async function sayHidden(ctx: Plugin.Context, sessionID: string, text: string): Promise<void> {
  try {
    // Recorded before the call: the activity filter labels it [event], not [user] (core/apex-prompts.ts).
    recordApexPrompt(registryDirectory(), sessionID, text)
    await Effect.runPromise(
      ctx.session.prompt({
        sessionID: sessionID as never,
        text,
        metadata: { [HIDDEN_FLAG]: true, [APEX_DELIVERED_META]: "note" },
        resume: false,
      } as never),
    )
  } catch (error) {
    console.error(`[apex.hidden] could not leave the message in the session: ${String(error)}`)
  }
}

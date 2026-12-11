/**
 * Texto que apex AÑADE al prompt de sistema de un agente: `agents.<id>.promptAppend` y, para `build` y
 * `plan`, `swarm.house`. Reemplazar el prompt es cosa de OpenCode (`agents.<id>.system` nativo, o el
 * `prompt` de V1 que OpenCode migra a `system`); apex no tiene un segundo reemplazo.
 *
 * El texto va en un SystemPart propio, al FINAL de las partes de sistema, desde el hook `context`
 * (y `compaction`, `generate`). Así sobrevive a un `system` nativo que reemplaza el de apex. El texto
 * es fijo durante el proceso (sale de la config), así que el prefijo de caché del prompt no cambia.
 * Se registra antes que redact, para que un secreto del texto se redacte como el resto del system.
 */

import { SystemPart } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import type { Scope } from "effect"

/** Roles del enjambre que reciben `swarm.house` como texto de cola. */
export const HOUSE_ROLES: readonly string[] = ["build", "plan"]

/** One fixed line for build and plan (apex 2.2, B7): present only with wiki recall on, fixed per process. */
export const WIKI_POINTER = "apex wiki: relevant entries arrive as [apex · recall]; search more with apex_memory_search (Code Mode catalog)"

/**
 * The pointer line, or undefined: only when recall can deliver (advisor and learn on, recall enabled, maxItems > 0)
 * AND the redact module is on (deliverRecall sends nothing without a redaction engine).
 */
export function wikiPointerFor(input: {
  readonly advisorOn: boolean
  readonly learnOn: boolean
  readonly redactOn: boolean
  readonly recall: { readonly enabled: boolean; readonly maxItems: number }
}): string | undefined {
  const { advisorOn, learnOn, redactOn, recall } = input
  return advisorOn && learnOn && redactOn && recall.enabled && recall.maxItems > 0 ? WIKI_POINTER : undefined
}

/**
 * Texto de cola por agente: `swarm.house` (solo build y plan), el puntero a la wiki (build y plan, con recall)
 * y luego `agents.<id>.promptAppend`, con una línea en blanco entre ellos. Sin texto, el agente no aparece.
 */
export function agentAppends(
  agents: Record<string, { promptAppend?: string | undefined }>,
  house?: string,
  pointer?: string,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const id of new Set([...Object.keys(agents), ...HOUSE_ROLES])) {
    const isHouse = HOUSE_ROLES.includes(id)
    const parts = [isHouse ? house?.trim() : undefined, isHouse ? pointer?.trim() : undefined, agents[id]?.promptAppend?.trim()].filter(
      (part): part is string => Boolean(part),
    )
    if (parts.length > 0) out[id] = parts.join("\n\n")
  }
  return out
}

const APPENDS_KEY = Symbol.for("apex.agent.appends.v1")

function registry(): Record<string, string> {
  const holder = globalThis as unknown as Record<symbol, Record<string, string> | undefined>
  return (holder[APPENDS_KEY] ??= {})
}

/** Fija los textos de cola del proceso (desde la config, antes de registrar nada que los use). */
export function setAgentAppends(texts: Record<string, string>): void {
  const current = registry()
  for (const key of Object.keys(current)) delete current[key]
  Object.assign(current, texts)
}

/** Texto de cola del agente, o cadena vacía. */
export function agentAppendOf(agentID: string): string {
  return registry()[agentID] ?? ""
}

/**
 * Prompt efectivo de un agente oculto para su huella: el `system` (nativo o de apex) y, al final, el
 * texto de cola. Cambiar cualquiera de los dos cambia la huella y rota la sesión.
 */
export function effectivePrompt(agentID: string, system: string): string {
  const append = agentAppendOf(agentID)
  return append ? `${system}\n\n${append}` : system
}

/** Hook `context` (y `compaction`, `generate`): añade el texto de cola de `event.agent` al final del system. */
export function registerAgentAppend(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const hook = (event: SessionHooks["context"]) =>
      Effect.sync(() => {
        const text = agentAppendOf(String(event.agent))
        if (text) event.system.push(SystemPart.make(text))
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  })
}

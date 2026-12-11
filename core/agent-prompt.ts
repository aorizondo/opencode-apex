/**
 * Prompt de un agente de apex (`agents.<id>` en opencode-apex.jsonc): `prompt` reemplaza el
 * prompt por defecto de apex y `promptAppend` se añade al final, con una línea en blanco.
 *
 * Precedencia completa, de mayor a menor:
 *   1. `system` nativo del agente en la config de OpenCode (`agents.<id>.system`): OpenCode lo
 *      aplica DESPUÉS del hook `ctx.agent.transform` (probado 2.4.5: el hook no lo ve, y el
 *      valor final es el nativo), así que apex no tiene que hacer nada para cederle.
 *   2. `agents.<id>.prompt` de apex, si no está vacío.
 *   3. El prompt por defecto de apex.
 *   4. `agents.<id>.promptAppend`, siempre al final.
 */

export interface AgentPromptOptions {
  /** Reemplaza el prompt por defecto de apex. Vacío o solo espacios: no cuenta. */
  readonly prompt?: string
  /** Texto que se añade al final del prompt efectivo. Vacío o solo espacios: no cuenta. */
  readonly promptAppend?: string
}

/** Prompt efectivo de apex para un agente: `prompt` (o `base`) y, después, `promptAppend`. */
export function composeAgentPrompt(base: string, options: AgentPromptOptions = {}): string {
  const head = options.prompt?.trim() ? options.prompt : base
  const tail = options.promptAppend?.trim() ?? ""
  return tail ? `${head}\n\n${tail}` : head
}

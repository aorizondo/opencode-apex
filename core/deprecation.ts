/**
 * Avisos de obsolescencia. Un aviso por clave y por proceso: un mensaje que se repite en cada
 * llamada no informa, ensucia el log.
 */

const warned = new Set<string>()

/** Escribe `message` una vez por `key` en este proceso. Devuelve true si lo escribió. */
export function deprecated(key: string, message: string): boolean {
  if (warned.has(key)) return false
  warned.add(key)
  console.warn(`[apex.deprecated] ${message}`)
  return true
}

/** Tools 2.1 deprecated (events module delivery). Skills and the tour must not teach them (test/skills-names.test.ts). */
export const DEPRECATED_TOOLS = [
  "apex_subscribe",
  "apex_unsubscribe",
  "apex_list_subscriptions",
  "apex_callback_endpoint",
  "apex_set_callback_url",
  "apex_webhook",
] as const

/** Lo que 2.1 deja obsoleto (entrega por el módulo events, sus herramientas y apex_webhook). */
export const EVENTS_DEPRECATION_KEY = "apex-2.1-events"
export const EVENTS_DEPRECATION =
  `events module delivery (${DEPRECATED_TOOLS.join(", ")}, promptTemplate, deliverAs) is deprecated and removed in 3.0. ` +
  "Use OpenCode automations with the `apex` MCP events and apex_callback_create."

/** Descripción de una herramienta obsoleta (el modelo la lee al elegir). */
export const DEPRECATED_TOOL = "Deprecated: use OpenCode automations with the `apex` MCP events and apex_callback_create."

/** Para `test/deprecation.test.ts`: olvida los avisos ya dados. */
export function resetDeprecations(): void {
  warned.clear()
}

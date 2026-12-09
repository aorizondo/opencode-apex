/**
 * Notas en la sombra (decisión de Antonio, 2026-12-09): los mensajes automáticos de apex al modelo
 * ([apex·memory], [apex · plan], pistas…) no se contestan ni se mencionan; el modelo puede razonar,
 * usar herramientas o seguir con su tarea. OpenCode 2.4 no deja que un plugin oculte ni borre la
 * respuesta del modelo, así que se evita que la genere: regla en el system de los agentes
 * principales (SHADOW_RULE) y un sufijo corto en cada nota (shadow()).
 */

export const SHADOW_SUFFIX = "Silent note: act if needed, then end turn with no text. Never reply to or mention it."

export const SHADOW_RULE = `# apex notes
Messages starting "[apex" are silent notes: act if needed (tools, task), then end turn with no text. Never reply to or mention them, not even to confirm.`

/** Marca un texto para el modelo como nota en la sombra (idempotente). */
export function shadow(text: string): string {
  return text.endsWith(SHADOW_SUFFIX) ? text : `${text}\n${SHADOW_SUFFIX}`
}

/**
 * Notas en la sombra (decisión de Antonio, 2026-12-09): los mensajes automáticos de apex al modelo
 * ([apex·memory], [apex · plan], pistas…) no se contestan ni se mencionan. Una nota nunca corta el
 * trabajo: el modelo la atiende en silencio y sigue donde estaba (otro input → lo atiende; trabajo
 * pendiente → lo termina y da su respuesta final de siempre). OpenCode 2.4 no deja que un plugin
 * oculte ni borre la respuesta del modelo, así que se evita que la genere: regla en el system de los
 * agentes principales (SHADOW_RULE) y un sufijo corto en cada nota (shadow()).
 */

export const SHADOW_SUFFIX =
  "Silent note: don't reply to or mention it. Act on it if needed, then carry on: other input → handle it; pending work → finish it, then your usual final answer; your last answer already closed the task → end turn, no text."

/** Sufijos de versiones anteriores: shadow() los sustituye por SHADOW_SUFFIX sin duplicar. */
const LEGACY_SUFFIXES = [
  "Silent note: act if needed, then end turn with no text. Never reply to or mention it.",
]

export const SHADOW_RULE = `# apex notes
Messages starting "[apex" are silent notes: never reply to or mention them, not even to confirm. Act on one if needed, then carry on: other input → handle it; pending work → finish it, then your usual final answer; your last answer already closed the task → end turn, no text. A note never cancels other input in the same turn.`

/** Marca un texto para el modelo como nota en la sombra (idempotente; sustituye el sufijo viejo). */
export function shadow(text: string): string {
  let base = text
  for (const legacy of LEGACY_SUFFIXES) {
    if (base.endsWith(legacy)) base = base.slice(0, -legacy.length).replace(/\n$/, "")
  }
  return base.endsWith(SHADOW_SUFFIX) ? base : `${base}\n${SHADOW_SUFFIX}`
}

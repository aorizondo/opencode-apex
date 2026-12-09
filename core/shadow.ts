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

/**
 * Sufijo de un aviso que despierta al agente cuando ya cerró su turno (ocioso). El general dice
 * «pending work → finish it, then your usual final answer», y el agente lo leyó como «repite tu
 * respuesta final» (en vivo, 2026-12-09). Este termina el turno sin texto y prohíbe repetir.
 */
export const WAKE_SUFFIX =
  "Silent note: it woke you after your answer. Don't reply to or mention it; never repeat or restate your last answer. Do what it asks with tools if needed, then end turn with zero text."

/** Todos los sufijos conocidos (vigente, de despertar y legados): se quitan antes de poner uno. */
const KNOWN_SUFFIXES: readonly string[] = [SHADOW_SUFFIX, WAKE_SUFFIX, ...LEGACY_SUFFIXES]

/** Quita, una o varias veces, cualquier sufijo conocido del final del texto. */
function stripKnownSuffixes(text: string): string {
  let base = text
  let changed = true
  while (changed) {
    changed = false
    for (const suffix of KNOWN_SUFFIXES) {
      if (base.endsWith(suffix)) {
        base = base.slice(0, -suffix.length).replace(/\n$/, "")
        changed = true
      }
    }
  }
  return base
}

/**
 * Marca un texto como nota que despierta al agente (idempotente): quita cualquier sufijo conocido
 * (general, de despertar o legado) y pone WAKE_SUFFIX una sola vez.
 */
export function toWake(text: string): string {
  const base = stripKnownSuffixes(text)
  return base.length > 0 ? `${base}\n${WAKE_SUFFIX}` : WAKE_SUFFIX
}

/** Reloj de una sesión en ms: `busy` = inicio de la última ejecución, `idle` = fin de la última completada. */
export interface SessionClock {
  readonly busy?: number
  readonly idle?: number
}

/**
 * Forma de la nota que despierta al agente. Ociosa (tiene fin de ejecución y no está en marcha, busy
 * no posterior a idle) → WAKE_SUFFIX, que termina el turno sin texto. En marcha (p. ej. una compactación
 * a mitad de tarea) o sin datos → el sufijo general: no corta el trabajo. Pura.
 */
export function noteForWake(text: string, clock: SessionClock | undefined): string {
  if (clock === undefined || clock.idle === undefined) return shadow(text)
  const running = clock.busy !== undefined && clock.busy > clock.idle
  return running ? shadow(text) : toWake(text)
}

/** Marca un texto para el modelo como nota en la sombra (idempotente; sustituye el sufijo viejo). */
export function shadow(text: string): string {
  let base = text
  for (const legacy of LEGACY_SUFFIXES) {
    if (base.endsWith(legacy)) base = base.slice(0, -legacy.length).replace(/\n$/, "")
  }
  return base.endsWith(SHADOW_SUFFIX) ? base : `${base}\n${SHADOW_SUFFIX}`
}

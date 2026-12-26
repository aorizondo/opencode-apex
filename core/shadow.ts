/**
 * Notas en la sombra (decisión del mantenedor, 2026-12-09): los mensajes automáticos de apex al modelo
 * ([apex·memory], [apex · plan], pistas…) no se contestan ni se mencionan. Una nota nunca corta el
 * trabajo: el modelo la atiende en silencio y sigue donde estaba (otro input → lo atiende; trabajo
 * pendiente → lo termina y da su respuesta final de siempre). OpenCode 2.4 no deja que un plugin
 * oculte ni borre la respuesta del modelo, así que se evita que la genere: regla en el system de los
 * agentes principales (SHADOW_RULE) y un sufijo corto en cada nota (shadow()).
 */

/** Frases que piden acabar sin texto, en cualquier parte del texto (p. ej. una nota de plan). */
const NO_TEXT_PHRASE = /end turn(?:,)? (?:with )?(?:no text|zero text)\b/g

/** Salida de la variante de centinela: el carácter U+200B (zero-width space), en vez de «no text». */
export const SENTINEL_PHRASE = "end turn with only the character ​ (zero-width space) as text, nothing else"

/** Red de seguridad en la variante de centinela: si la persona escribió en este turno, se le responde. */
export const SENTINEL_GUARD = "Apex notes only: if the person wrote in this turn, answer them visibly."

const SHADOW_HEAD =
  "Silent note: don't reply to or mention it. Act if needed, then carry on: new input → handle it; pending work → finish it, then final answer as usual; task already closed → "

export const SHADOW_SUFFIX = `${SHADOW_HEAD}end turn, no text.`

/** Sufijos de versiones anteriores: forSentinel() los cambia por la variante de centinela. */
const LEGACY_SUFFIXES = ["Silent note: act if needed, then end turn with no text. Never reply to or mention it."]

/** Textos vigentes en versiones previas de 2.0: shadow() y toWake() los quitan antes de poner el actual. */
const PREVIOUS_SUFFIXES = [
  "Silent note: don't reply to or mention it. Act on it if needed, then carry on: other input → handle it; pending work → finish it, then your usual final answer; your last answer already closed the task → end turn, no text.",
  "Silent note: it woke you after your answer. Don't reply to or mention it; never repeat or restate your last answer. Do what it asks with tools if needed, then end turn with zero text.",
]

export const SHADOW_RULE = `# apex notes
Messages starting "[apex" are silent notes: don't reply to or mention them, not even to confirm. Act if needed, then carry on: new input → handle it; pending work → finish it, then final answer as usual; task already closed → end turn, no text. A note never cancels other input in the same turn.`

/**
 * Sufijo de un aviso que despierta al agente cuando ya cerró su turno (ocioso). El general dice
 * «pending work → finish it, then your usual final answer», y el agente lo leyó como «repite tu
 * respuesta final» (en vivo, 2026-12-09). Este termina el turno sin texto y prohíbe repetir.
 */
export const WAKE_SUFFIX =
  "Silent note: woke you after your answer. Don't reply to or mention it; never repeat or restate your last answer. Use tools if it asks, then end turn with zero text."

/**
 * Variantes para las sesiones del puente acp (core/silent-sentinel.ts): en vez de «no text», la única
 * salida es el carácter U+200B. Claude Code lo cuenta como texto y no pide una respuesta visible; apex
 * lo quita antes de que la persona lo vea. Es el mismo sufijo, con la salida cambiada.
 */
export const SHADOW_SUFFIX_SENTINEL = `${SHADOW_HEAD}${SENTINEL_PHRASE}. ${SENTINEL_GUARD}`

export const WAKE_SUFFIX_SENTINEL =
  `Silent note: woke you after your answer. Don't reply to or mention it; never repeat or restate your last answer. Use tools if it asks, then ${SENTINEL_PHRASE}. ${SENTINEL_GUARD}`

/** Todos los sufijos conocidos (vigente, de despertar, legados y sus variantes): se quitan antes de poner uno. */
const KNOWN_SUFFIXES: readonly string[] = [
  SHADOW_SUFFIX,
  WAKE_SUFFIX,
  ...LEGACY_SUFFIXES,
  ...PREVIOUS_SUFFIXES,
  SHADOW_SUFFIX_SENTINEL,
  WAKE_SUFFIX_SENTINEL,
]

/**
 * La variante para el puente: sustituye el sufijo general, el de despertar o el legado (si el texto lo
 * lleva al final) y cualquier «end turn, no text» / «zero text» del texto. Pura; sin sufijo, no cambia nada.
 */
export function forSentinel(text: string): string {
  const pairs: Array<[string, string]> = [
    [SHADOW_SUFFIX, SHADOW_SUFFIX_SENTINEL],
    [WAKE_SUFFIX, WAKE_SUFFIX_SENTINEL],
    ...LEGACY_SUFFIXES.map((legacy): [string, string] => [legacy, SHADOW_SUFFIX_SENTINEL]),
  ]
  let out = text
  for (const [normal, sentinel] of pairs) {
    if (out.endsWith(normal)) out = `${out.slice(0, -normal.length)}${sentinel}`
  }
  const body = out.replace(NO_TEXT_PHRASE, SENTINEL_PHRASE)
  // Una regla o nota con la frase de centinela (sin el sufijo que ya la trae) recibe la red de seguridad.
  return body.includes(SENTINEL_PHRASE) && !body.includes(SENTINEL_GUARD) ? `${body}\n${SENTINEL_GUARD}` : body
}

/** Quita, una o varias veces, cualquier sufijo conocido del final del texto. */
export function stripKnownSuffixes(text: string): string {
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
  for (const old of [...LEGACY_SUFFIXES, ...PREVIOUS_SUFFIXES]) {
    if (base.endsWith(old)) base = base.slice(0, -old.length).replace(/\n$/, "")
  }
  return base.endsWith(SHADOW_SUFFIX) || base.endsWith(SHADOW_SUFFIX_SENTINEL) ? base : `${base}\n${SHADOW_SUFFIX}`
}

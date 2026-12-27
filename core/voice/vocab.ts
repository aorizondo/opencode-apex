/**
 * `core/voice/vocab.ts` — the vocabulary of a call (2.4.42), by code, with no model: which terms the voice and the transcription should
 * hear right, and how a transcript is compared with them by sound. Pure.
 *
 * Why the caps are small. The list goes to the transcription model as hints and to the voice model's instructions on every turn: a long list
 * dilutes the bias and costs tokens each time. VOCAB_MAX = 24 terms (about 150 tokens, one screen of names a person says in a day) and
 * VOCAB_CHARS = 600 characters; the hot list may grow to HOT_MAX = 32 with what the call itself brings.
 */

import { isOrdinary, keyOf, words } from "./words.js"

export const VOCAB_MAX = 24
export const HOT_MAX = 32
export const VOCAB_CHARS = 600
export const TERM_MIN = 3
export const TERM_MAX = 40
/** At least this long between two `session.update` that change the vocabulary. */
export const HOT_EVERY_MS = 20_000

/** Everyday words the list of core/voice/words.ts does not have. A heard word of this list is never corrected without a hint from a person or a session. */
const COMMON = new Set(
  (
    "llama llamas llamada llamar nivel niveles nuevo nueva archivo archivos carpeta proyecto sesion sesiones codigo prueba pruebas ahora luego " +
    "hacer haz crea abre cierra mira busca lista listar borra cambia cambio cambios sube baja manda envia lee escribe guarda ejecuta corre " +
    "voz texto nombre numero version rama ramas commit remoto servidor cliente modelo modelos agente agentes herramienta datos error errores " +
    "call open close level new file files folder project session test tests build push pull branch main node nodes list read write save run " +
    "name number server client model agent tool data error errors line lines word words time date back end start stop show tell make take " +
    // what people say to a coding agent: verbs and nouns that are never a project's name
    "revisa revisar reinicia reiniciar instala instalar ejecuta ejecutar conecta conectar configura configurar actualiza actualizar " +
    "arregla arreglar prueba probar comprueba comprobar muestra muestrame dime dame pon poner quita quitar activa activar apaga apagar enciende " +
    "falla fallo fallo fallado cuando donde porque entonces tambien todavia siempre nunca algo nada todo todos bien mal mejor peor otro otra " +
    "casa caso cosa cosas perro gato mesa libro mundo parte lado vez veces dia dias hoy ayer manana semana mes ano hora minuto momento " +
    "gente persona cliente trabajo equipo cuenta correo mensaje mensajes pregunta respuesta problema solucion idea forma manera lugar " +
    "check fix install restart update create delete remove add change set get put find look give let keep need want use using used " +
    "thing things way people work team account email message question answer problem solution place right wrong good bad best worst another " +
    "queen quien delegado delegar delicado claro clave"
  )
    .split(/\s+/)
    .map((w) => w.normalize("NFD").replace(/\p{M}/gu, "")),
)

const bare = (word: string): string => word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
/** A word people use every day: never a name of the project. */
export const isCommon = (word: string): boolean => isOrdinary(word) || COMMON.has(bare(word))

// ---------------------------------------------------------------------------
// What may be a term
// ---------------------------------------------------------------------------

const EMAIL = /\S+@\S+\.\S+/
const URL = /:\/\/|\bwww\./i
const PATH = /[\\/]/
const KEYLIKE = /^(sk|pk|ghp|gho|ghs|xox[baprs]|eyJ|AKIA|AIza)[-_A-Za-z0-9]{8,}|^[A-Za-z0-9+/_-]{24,}$/
const BAD_CHARS = /[<>\r\n\t`"'{}[\]()=;|]/

/**
 * A term that may reach a model: one line, short, no path, address, email, phone or secret-looking string. `redact` is the redaction engine
 * of apex (undefined result: no engine, nothing leaves): a term it would change is dropped, not edited.
 */
export function safeTerm(raw: string, redact?: (text: string) => string | undefined): string | undefined {
  const term = raw.replace(/\s+/g, " ").trim()
  if (term.length < TERM_MIN || term.length > TERM_MAX) return undefined
  if (BAD_CHARS.test(term) || EMAIL.test(term) || URL.test(term) || PATH.test(term) || KEYLIKE.test(term)) return undefined
  if ((term.match(/\d/g)?.length ?? 0) >= 6) return undefined
  if (!/\p{L}/u.test(term)) return undefined
  if (redact) {
    const clean = redact(term)
    if (clean === undefined || clean !== term) return undefined
  }
  return term
}

/** How unusual a term is: higher is rarer. Plain words score 0 (they are never terms). */
export function rarity(term: string): number {
  const parts = words(term.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[-_.]/g, " "))
  if (parts.length === 0 || parts.every(isCommon)) return 0
  let score = 1
  if (/[a-z][A-Z]/.test(term) || /\d/.test(term) || /[-_]/.test(term)) score += 1
  if (parts.some((p) => !isCommon(p) && p.length >= 6)) score += 1
  if (parts.every((p) => !isCommon(p))) score += 1
  return score
}

export interface Candidate {
  readonly term: string
  /** 3: the session on screen or the conversation, 2: its project, 1: other recent projects and sessions. */
  readonly near: number
}

/** Terms by closeness and then rarity, without repeats, at most `max` and VOCAB_CHARS characters. */
export function rankTerms(candidates: readonly Candidate[], max = VOCAB_MAX, chars = VOCAB_CHARS): string[] {
  const best = new Map<string, { term: string; near: number; rare: number }>()
  for (const c of candidates) {
    const key = keyOf(c.term)
    const rare = rarity(c.term)
    if (key === "" || rare === 0) continue
    const had = best.get(key)
    if (!had || c.near > had.near) best.set(key, { term: c.term, near: c.near, rare })
  }
  const out: string[] = []
  let used = 0
  for (const c of [...best.values()].sort((a, b) => b.near - a.near || b.rare - a.rare || a.term.localeCompare(b.term))) {
    if (out.length >= max || used + c.term.length + 2 > chars) continue
    out.push(c.term)
    used += c.term.length + 2
  }
  return out
}

/** The identifiers a text mentions: camelCase, snake_case, kebab-case, with digits, or capitalised words that are no sentence start. */
export function termsInText(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Z][a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Za-z]+\d+[A-Za-z0-9]*\b/g)) out.add(m[0]!.replace(/[.]+$/, ""))
  for (const m of text.matchAll(/(?<=[a-záéíóúñ,;:] )[A-Z][a-zA-Záéíóúñ]{3,}/g)) out.add(m[0]!)
  return [...out]
}

// ---------------------------------------------------------------------------
// By sound
// ---------------------------------------------------------------------------

const VOWELS = "aeiou"
const isVowel = (c: string | undefined): boolean => c !== undefined && VOWELS.includes(c)

/**
 * A rough Spanish and English sound of the TEXT of a word (not of the audio): letters that sound alike become one, a silent `h` and an
 * English final `e` go, `ee` is `i`, `oo` is `u`, `w` is `u`, `v` is `b`, `c`/`k`/`q`/`qu` are `k`, `g`/`j` before `e`/`i` are `j`, `z` is `s`...
 */
const KEYS = new Map<string, string>()
export function soundKey(word: string): string {
  const known = KEYS.get(word)
  if (known !== undefined) return known
  const key = computeKey(word)
  if (KEYS.size > 5000) KEYS.clear()
  KEYS.set(word, key)
  return key
}

function computeKey(word: string): string {
  let s = bare(word).replace(/[^a-z0-9]/g, "")
  s = s
    .replace(/ph/g, "f")
    .replace(/ck/g, "k")
    .replace(/qu/g, "k")
    .replace(/q/g, "k")
    .replace(/ch|sh/g, "x")
    .replace(/gu(?=[ei])/g, "g")
    .replace(/g(?=[eiy])/g, "j")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/c/g, "k")
    .replace(/z/g, "s")
    .replace(/x(?!$)/g, "ks")
    .replace(/ll/g, "y")
    .replace(/w/g, "u")
    .replace(/v/g, "b")
    .replace(/h/g, "")
    .replace(/ee|ea|ie/g, "i")
    .replace(/oo|ou/g, "u")
    .replace(/ay|ai|ey|ei/g, "e")
    .replace(/(.)\1+/g, "$1")
  // An English final `e` after a consonant is silent ("delegate", "babe").
  if (s.length > 4 && s.endsWith("e") && !isVowel(s[s.length - 2])) s = s.slice(0, -1)
  // Vowel runs keep their first vowel: "boulr" and "bolr" are the same noise.
  return s.replace(/([aeiou])[aeiou]+/g, "$1")
}

const SIMILAR = ["bp", "dt", "gk", "sx", "mn", "lr", "fb", "jx", "ys"].map((pair) => new Set(pair))
function substitution(a: string, b: string): number {
  if (a === b) return 0
  if (isVowel(a) && isVowel(b)) return 0.4
  if (SIMILAR.some((set) => set.has(a) && set.has(b))) return 0.5
  return 1
}
const gap = (c: string): number => (isVowel(c) ? 0.6 : "lrsn".includes(c) ? 0.8 : 1)

/** Edit distance where sounds that resemble each other cost less. */
export function weightedDistance(a: string, b: string): number {
  const row: number[] = [0]
  for (let j = 1; j <= b.length; j++) row[j] = row[j - 1]! + gap(b[j - 1]!)
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]!
    row[0] = row[0]! + gap(a[i - 1]!)
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!
      row[j] = Math.min(row[j]! + gap(a[i - 1]!), row[j - 1]! + gap(b[j - 1]!), diagonal + substitution(a[i - 1]!, b[j - 1]!))
      diagonal = above
    }
  }
  return row[b.length]!
}

function letterDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1))
      diagonal = above
    }
  }
  return row[b.length]!
}

const lettersOf = (text: string): string => bare(text).replace(/[^a-z0-9]/g, "")

/**
 * How alike two words SOUND, 0 to 1, from their text: the weighted distance of their sound keys (70 %) and the plain letters (30 %).
 */
export function soundScore(heard: string, term: string): number {
  const a = lettersOf(heard)
  const b = lettersOf(term)
  if (a === "" || b === "") return 0
  const ka = soundKey(a)
  const kb = soundKey(b)
  const sound = 1 - weightedDistance(ka, kb) / Math.max(ka.length, kb.length, 1)
  const letters = 1 - letterDistance(a, b) / Math.max(a.length, b.length)
  return Math.max(0, 0.7 * sound + 0.3 * letters)
}

/** Defaults of `voice.call.vocabulary.sure` and `.maybe`, from the measurement in test/wb-voice-call-vocab.test.ts. */
export const DEFAULT_SURE = 0.87
export const DEFAULT_MAYBE = 0.6
/** Terms of up to this many letters must score this much more. */
export const SHORT_TERM = 4
export const SHORT_EXTRA = 0.1
/** A term the person or a session mentioned lately is likelier to be what they said. */
export const RECENT_BONUS = 0.05
/** Two different candidates this close are a doubt, not a correction. */
export const TIE = 0.05
/** A run of heard words with more or fewer words than the term is a weaker match. */
export const LENGTH_PENALTY = 0.08

export interface Hint {
  readonly heard: string
  readonly term: string
  /** The match is safe enough to hand over as a correction; else it is a doubt. */
  readonly sure: boolean
  readonly score: number
}

export interface Fix {
  readonly said: string
  readonly meant: string
}

export interface HintOptions {
  readonly sure?: number
  readonly maybe?: number
  /** Terms (as typed) the person or the sessions mentioned lately. */
  readonly recent?: readonly string[]
  /** For the evaluation only (scripts/voice-vocab-eval.ts): another way to score a pair. */
  readonly scorer?: (heard: string, term: string) => number
}

/**
 * Terms the transcript seems to have mangled, by sound. For each run of one to four heard words and each term: the score
 * (`soundScore`, plus RECENT_BONUS for a recent term, minus nothing for long ones, plus SHORT_EXTRA demanded of terms up to SHORT_TERM
 * letters). At or above `sure` it is a correction; at or above `maybe`, a doubt; below, nothing. An everyday word ("llama", "nivel",
 * "level") is never corrected on sound, whatever the score; two different terms that score almost the same make a doubt of both.
 * `fixes` are pairs a session or the butler said, from their context: remembered for the call and applied as sure the next time.
 * The original words are never touched: the caller shows "heard X, probably Y".
 */
export function hintsFor(transcript: string, terms: readonly string[], fixes: readonly Fix[] = [], options: HintOptions = {}): Hint[] {
  const sure = options.sure ?? DEFAULT_SURE
  const maybe = Math.min(options.maybe ?? DEFAULT_MAYBE, sure)
  const recent = new Set((options.recent ?? []).map(keyOf))
  const heard = words(transcript)
  const out = new Map<string, Hint>()
  for (const fix of fixes) {
    const said = words(fix.said)
    if (said.length === 0 || keyOf(fix.said) === keyOf(fix.meant)) continue
    for (let i = 0; i + said.length <= heard.length; i++) {
      if (said.every((w, k) => bare(w) === bare(heard[i + k]!))) out.set(keyOf(fix.meant), { heard: heard.slice(i, i + said.length).join(" "), term: fix.meant, sure: true, score: 1 })
    }
  }
  // All the matches, then the best one of each stretch of heard words.
  const found: { at: number; n: number; hint: Hint }[] = []
  const spoken = ` ${heard.map(bare).join(" ")} `
  const known = new Set(terms.map(keyOf))
  for (const term of terms) {
    if (out.has(keyOf(term)) || rarity(term) === 0) continue
    // A term already said right needs no help.
    if (spoken.includes(` ${keyOf(term)} `)) continue
    const termWords = words(term.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[-_.]/g, " "))
    if (termWords.length === 0 || termWords.length > 4) continue
    const letters = lettersOf(termWords.join(""))
    const short = letters.length <= SHORT_TERM
    const bonus = recent.has(keyOf(term)) ? RECENT_BONUS : 0
    for (let n = Math.max(1, termWords.length - 1); n <= Math.min(4, termWords.length + 1); n++) {
      for (let i = 0; i + n <= heard.length; i++) {
        const slice = heard.slice(i, i + n)
        if (slice.some(isCommon) || slice.some((w) => w.length < 2)) continue
        if (lettersOf(slice.join("")) === letters || known.has(keyOf(slice.join(" ")))) continue
        const score = (options.scorer ?? soundScore)(slice.join(""), termWords.join("")) + bonus - (n === termWords.length ? 0 : LENGTH_PENALTY)
        const need = short ? SHORT_EXTRA : 0
        if (score >= maybe + need) found.push({ at: i, n, hint: { heard: slice.join(" "), term, sure: score >= sure + need, score } })
      }
    }
  }
  for (const f of found.sort((x, y) => y.hint.score - x.hint.score)) {
    if (out.has(keyOf(f.hint.term))) continue
    const rivals = found.filter((g) => g !== f && g.hint.term !== f.hint.term && g.at < f.at + f.n && f.at < g.at + g.n && Math.abs(g.hint.score - f.hint.score) < TIE)
    out.set(keyOf(f.hint.term), rivals.length > 0 ? { ...f.hint, sure: false } : f.hint)
  }
  return [...out.values()].sort((a, b) => b.score - a.score)
}

/** `heard "X", probably "Y"` (a correction) or `heard "X", maybe "Y"?` (a doubt) for the one who decides. */
export const hintLines = (hints: readonly Hint[]): string[] => hints.slice(0, 4).map((h) => (h.sure ? `heard "${h.heard}", probably "${h.term}"` : `heard "${h.heard}", maybe "${h.term}"?`))

// ---------------------------------------------------------------------------
// The live list
// ---------------------------------------------------------------------------

/**
 * The list after the call brought something: the terms the person just said (or that matched) move to the front, new ones from a session
 * are added, and the tail is cut. The same list back when nothing changed.
 */
export function refreshTerms(current: readonly string[], seen: readonly string[], added: readonly string[], max = HOT_MAX, chars = VOCAB_CHARS): string[] {
  const front = new Set(seen.map(keyOf))
  const all = [...current, ...added.filter((t) => !current.some((c) => keyOf(c) === keyOf(t)))]
  const ordered = [...all.filter((t) => front.has(keyOf(t))), ...all.filter((t) => !front.has(keyOf(t)))]
  const out: string[] = []
  let used = 0
  for (const t of ordered) {
    if (out.length >= max || used + t.length + 2 > chars) continue
    out.push(t)
    used += t.length + 2
  }
  return out
}

export const sameTerms = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((t, i) => t === b[i])

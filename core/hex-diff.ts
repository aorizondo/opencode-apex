/**
 * Pure part of the Hex tuner (docs/HEX.md): compares what Hex wrote with a second transcription, drops second transcriptions that
 * are broken, counts the repeated mistakes of known terms and decides which corrections may be tried. No files, no clock, no OpenCode.
 *
 * The second transcription is NOT a judge (the owner's own experiments): Whisper cuts words at an accented letter, loops, invents
 * sentences and fails on the same names Hex does. So a reference only counts when it is not broken, and a correction needs a KNOWN
 * term that failed in several different recordings; two systems agreeing proves nothing.
 */

/** Words as compared: lower case, no punctuation. Accents are kept here and ignored by `bare`. */
export function words(text: string): string[] {
  return text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

export const bare = (word: string): string => word.normalize("NFD").replace(/\p{M}/gu, "")

/** The words of a text as one comparable key: no case, accents or punctuation. */
export const keyOf = (text: string): string => words(text).map(bare).join(" ")

/** Same words, whatever the punctuation, case and accents: nothing to learn. */
export function same(a: string, b: string): boolean {
  return keyOf(a) === keyOf(b)
}

export interface Edit {
  readonly op: "equal" | "change"
  readonly a: readonly string[]
  readonly b: readonly string[]
}

/** Word alignment (longest common subsequence, accents ignored); consecutive differences are one `change`. */
export function align(a: readonly string[], b: readonly string[]): Edit[] {
  const n = a.length
  const m = b.length
  const eq = (i: number, j: number): boolean => bare(a[i]!) === bare(b[j]!)
  const table: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) table[i]![j] = eq(i, j) ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
  const out: { op: Edit["op"]; a: string[]; b: string[] }[] = []
  const push = (op: Edit["op"], x?: string, y?: string): void => {
    const last = out[out.length - 1]
    const target = last?.op === op ? last : (out.push({ op, a: [], b: [] }), out[out.length - 1]!)
    if (x !== undefined) target.a.push(x)
    if (y !== undefined) target.b.push(y)
  }
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && eq(i, j)) push("equal", a[i++], b[j++])
    else if (j >= m || (i < n && table[i + 1]![j]! >= table[i]![j + 1]!)) push("change", a[i++])
    else push("change", undefined, b[j++])
  }
  return out
}

/** Wrong words of `heard` against `said`. */
export function errors(said: string, heard: string): number {
  return align(words(said), words(heard)).reduce((sum, e) => sum + (e.op === "change" ? Math.max(e.a.length, e.b.length) : 0), 0)
}

/** `needle` as whole words inside `text`. */
export function contains(text: string, needle: string): boolean {
  const n = keyOf(needle)
  return n.length > 0 && ` ${keyOf(text)} `.includes(` ${n} `)
}

/** `text` with each whole-word spelling replaced by its term, as Hex's "sounds like" does after a run (longest first). Offline trials use it. */
export function replaceSpellings(text: string, rules: readonly { from: string; to: string }[]): string {
  let out = ` ${words(text).join(" ")} `
  for (const rule of [...rules].sort((x, y) => words(y.from).length - words(x.from).length)) {
    const from = words(rule.from).join(" ")
    if (from === "") continue
    out = out.split(` ${from} `).join(` ${rule.to} `)
    out = out.split(` ${from} `).join(` ${rule.to} `)
  }
  return out.trim()
}

// ---------- ordinary words, negations ----------

const STOP_WORDS = `a al algo ante antes aqui asi aunque bien cada como con contra cual cuando de del desde donde dos el ella ellas ello ellos en entre
era eran es esa esas ese eso esos esta estan estar estas este esto estos fue ha han hay la las le les lo los mas me mi mis mucho muy nada ni no nos
nosotros o os otra otro para pero poco por porque que quien se ser si sin sobre su sus tambien tan te tengo tiene todo tu tus un una uno unos unas y ya yo
ahora algun alguna casi cosa cosas dia dias dice digo dime entonces estoy fin hace hacer hasta hoy ir mal mejor mismo nuevo nunca parte pues quiero sea
siempre sigue solo son tengo tener tiempo todos veces ver vez voy
a about after all also am an and any are as at back be because been but by can could did do does done for from get got had has have he her here him his how
i if in into is it its just like make me more my new no not now of on one only or our out over she so some than that the their them then there these
they this to up us use was way we well were what when where which who will with would you your`.split(/\s+/)

/** Words nobody teaches Hex (Spanish and English): a correction never turns one of them into a term. */
export const ORDINARY: ReadonlySet<string> = new Set(STOP_WORDS.map(bare))

const NEGATIONS: ReadonlySet<string> = new Set(
  `no nunca jamas ni sin nadie ninguno ninguna ningun nada tampoco not never none nobody nothing without neither nor cannot dont doesnt didnt isnt arent wasnt werent wont cant couldnt wouldnt shouldnt havent hasnt hadnt`.split(/\s+/),
)
const NEGATION_PREFIXES = ["in", "im", "ir", "il", "des", "non", "un", "dis", "anti", "a"]

export const isOrdinary = (word: string): boolean => ORDINARY.has(bare(word))
export const isNegation = (word: string): boolean => NEGATIONS.has(bare(word).replace(/'/g, ""))

/** A pair like "posible"/"imposible": one is the other with a negating prefix. Never learned. */
export function negatesPair(x: string, y: string): boolean {
  const a = bare(x.toLowerCase())
  const b = bare(y.toLowerCase())
  if (a === b) return false
  const [lo, hi] = a.length <= b.length ? [a, b] : [b, a]
  return lo.length >= 4 && NEGATION_PREFIXES.some((p) => hi === p + lo)
}

// ---------- broken references ----------

/** Characters of the same word over the number of bigrams they share (Dice), 0 to 1. */
export function similarity(a: string, b: string): number {
  const x = bare(a.toLowerCase()).replace(/[^\p{L}\p{N}]/gu, "")
  const y = bare(b.toLowerCase()).replace(/[^\p{L}\p{N}]/gu, "")
  if (x === y) return 1
  if (x.length < 2 || y.length < 2) return 0
  const grams = (s: string): Map<string, number> => {
    const map = new Map<string, number>()
    for (let i = 0; i < s.length - 1; i++) map.set(s.slice(i, i + 2), (map.get(s.slice(i, i + 2)) ?? 0) + 1)
    return map
  }
  const gx = grams(x)
  const gy = grams(y)
  let shared = 0
  for (const [g, n] of gx) shared += Math.min(n, gy.get(g) ?? 0)
  return (2 * shared) / (x.length - 1 + (y.length - 1))
}

/** The same word or phrase, up to four words, repeated three or more times in a row (a loop), or a text that compresses far too well. */
export function hasLoop(list: readonly string[]): boolean {
  const w = list.map(bare)
  for (const n of [1, 2, 3, 4]) {
    let run = 1
    for (let i = n; i + n <= w.length; i += n) {
      run = w.slice(i, i + n).join(" ") === w.slice(i - n, i).join(" ") ? run + 1 : 1
      if (run >= (n === 1 ? 4 : 3) && (n > 1 || w.length >= 4)) return true
    }
  }
  if (w.length >= 20) return new Set(w).size / w.length < 0.3
  return false
}

/** Words of the reference that are a strict prefix of a word Hex wrote, cut right before an accented letter ("expres" for "expresó"). */
function prefixCut(list: readonly string[], other: ReadonlySet<string>): string[] {
  return list.filter((w) => w.length >= 2 && !other.has(w) && [...other].some((o) => o.startsWith(w) && o.length > w.length && /[^\x00-\x7f]/.test(o[w.length]!)))
}

/**
 * Why a second transcription cannot be a reference, or undefined when it may be used. The cases are the ones found by hand:
 * words cut at an accented letter (against Hex's own words and a lexicon of words seen in the dictations), a long run without
 * punctuation or accents, loops, and sentences far longer than what Hex heard.
 * `lexicon`: words of the person's own dictations with how many times each was seen.
 */
export function brokenReference(reference: string, hex: string, lexicon: ReadonlyMap<string, number> = new Map()): string | undefined {
  const list = words(reference)
  if (list.length === 0) return "empty"
  const hexWords = new Set(words(hex))
  const refSet = new Set(list)
  const accents = [...hexWords].some((w) => /[^\x00-\x7f]/.test(w)) || [...lexicon.keys()].some((w) => /[^\x00-\x7f]/.test(w))
  const known = new Set([...lexicon].filter(([, n]) => n >= 2).map(([w]) => w))
  const unknownCut = [...new Set(list)].filter((w) => w.length >= 2 && /^\p{L}+$/u.test(w) && !known.has(w) && [...known].some((k) => k.startsWith(w) && k.length > w.length && /[^\x00-\x7f]/.test(k[w.length]!)))
  const cut = new Set([...prefixCut([...refSet], hexWords), ...unknownCut])
  const noPunctuation = !/[.,;:!?¿¡…]/.test(reference)
  if (accents && (cut.size >= 2 || (cut.size === 1 && list.length >= 8 && noPunctuation))) return "cut at an accent"
  if (accents && list.length >= 12 && noPunctuation && !/[^\x00-\x7f]/.test(reference)) return "run-on"
  if (hasLoop(list)) return "loop"
  const other = words(hex).length
  if (other > 0 && list.length > 1.8 * other && list.length - other > 6) return "invented"
  return undefined
}

// ---------- candidates ----------

export interface ClipText {
  readonly id: string
  /** What Hex wrote (its raw text). */
  readonly hex: string
  /** The second transcription, already checked with `brokenReference`. */
  readonly reference: string
}

export interface Pair {
  readonly term: string
  readonly heard: string
  /** Different recordings where the pair showed. */
  readonly clips: readonly string[]
}

/** Longest words a heard phrase may have, and longest phrase in characters. */
export const MAX_HEARD_WORDS = 4
export const MAX_TERM = 64
/** Hex applies the first 128 terms to the transcription and keeps 16 spellings for each (src/dictation/vocabulary.rs). */
export const MAX_BIASED_TERMS = 128
export const MAX_SPELLINGS = 16

/** `known`: key (`keyOf`) → the term as it is spelled. */
export function pairsOf(clips: readonly ClipText[], known: ReadonlyMap<string, string>): Pair[] {
  const found = new Map<string, { term: string; heard: string; clips: Set<string> }>()
  const wanted = [...known].map(([key, term]) => ({ key, term, n: key.split(" ").length })).filter((k) => k.key !== "")
  for (const clip of clips) {
    for (const edit of align(words(clip.hex), words(clip.reference))) {
      if (edit.op !== "change" || edit.a.length === 0 || edit.a.length > MAX_HEARD_WORDS || edit.b.length === 0) continue
      const ref = edit.b.map(bare)
      for (const k of wanted) {
        // The whole changed stretch of the reference is the term: otherwise it is unclear which of Hex's words belong to it.
        if (k.n !== ref.length || ref.join(" ") !== k.key) continue
        const heard = edit.a.join(" ")
        if (heard.length > MAX_TERM || similarity(heard.replace(/ /g, ""), k.key.replace(/ /g, "")) < 0.3) continue
        const id = `${k.key}\u0000${heard}`
        const entry = found.get(id) ?? { term: k.term, heard, clips: new Set<string>() }
        entry.clips.add(clip.id)
        found.set(id, entry)
      }
    }
  }
  return [...found.values()].map((e) => ({ term: e.term, heard: e.heard, clips: [...e.clips] })).sort((a, b) => b.clips.length - a.clips.length)
}

/**
 * Why a correction is refused, or undefined when it may be tried. The agent's word is not enough: the term must be known, the
 * mistake must have shown in `minFailures` different recordings, and nothing ordinary, negated or really said is ever replaced.
 */
export function refusal(pair: Pair, input: { known: ReadonlyMap<string, string>; minFailures: number; references: readonly string[] }): string | undefined {
  const term = pair.term.trim()
  const heard = words(pair.heard)
  const bad = /[\p{Cc},"\\]/u
  if (term.length < 2 || term.length > MAX_TERM || bad.test(term) || bad.test(pair.heard) || pair.heard.length > MAX_TERM) return "bad term"
  if (heard.length === 0 || heard.length > MAX_HEARD_WORDS || heard.join("").length < 3) return "too short"
  const termWords = words(term)
  if (heard.join(" ") === termWords.join(" ")) return "same words"
  if (!input.known.has(keyOf(term))) return "unknown term"
  if (new Set(pair.clips).size < input.minFailures) return "too few recordings"
  if ([...termWords, ...heard].some(isNegation) || termWords.some((w) => heard.some((h) => negatesPair(w, h)))) return "negation"
  const joined = heard.join("") === termWords.join("")
  if (termWords.every(isOrdinary)) return "ordinary term"
  if (!joined && heard.every(isOrdinary) && heard.length <= Math.max(1, termWords.length)) return "ordinary words"
  if (!joined && heard.length === 1 && isOrdinary(heard[0]!)) return "ordinary word"
  // Said for real somewhere else: Hex would break those sentences.
  if (input.references.some((text) => contains(text, pair.heard))) return "really said elsewhere"
  return undefined
}

// ---------- vocabulary planning ----------

export interface Entry {
  readonly term: string
  readonly soundsLike: readonly string[]
}

export type Plan =
  | { readonly kind: "spelling" | "add"; readonly after: Entry[] }
  | { readonly kind: "replace"; readonly after: Entry[]; readonly victim: string; /** The victim is a term the person added: it needs their yes. */ readonly theirs: boolean }
  | { readonly kind: "refused"; readonly why: string }

/**
 * What changes in Hex's list for one correction. A known term only gets a spelling. A new one is added when the first 128 terms
 * have room; otherwise it takes the place of the least useful term of those 128 (`usage`: how much each term is used). A term
 * the person added (not in `owned`) is a victim only with their yes: the plan says so, and the caller must ask.
 */
export function planChange(list: readonly Entry[], pair: { term: string; heard: string }, input: { owned: ReadonlySet<string>; usage: (term: string) => number; /** The victim a person already saw in a proposal: no other one is taken. */ victim?: string }): Plan {
  const heard = words(pair.heard).join(" ")
  const at = list.findIndex((e) => keyOf(e.term) === keyOf(pair.term))
  if (at >= 0) {
    const entry = list[at]!
    if (entry.soundsLike.some((s) => words(s).join(" ") === heard)) return { kind: "refused", why: "already a spelling" }
    if (entry.soundsLike.length >= MAX_SPELLINGS) return { kind: "refused", why: "16 spellings already" }
    const after = list.map((e, i) => (i === at ? { term: e.term, soundsLike: [...e.soundsLike, heard] } : e))
    return { kind: "spelling", after }
  }
  const fresh: Entry = { term: pair.term.trim(), soundsLike: [heard] }
  if (list.length < MAX_BIASED_TERMS) return { kind: "add", after: [...list, fresh] }
  const window = list.slice(0, MAX_BIASED_TERMS)
  let victim = 0
  if (input.victim !== undefined) {
    victim = window.findIndex((e) => keyOf(e.term) === keyOf(input.victim!))
    if (victim < 0) return { kind: "refused", why: "the term to replace is no longer in the first 128" }
  }
  for (let i = 1; input.victim === undefined && i < window.length; i++) {
    const a = input.usage(window[i]!.term)
    const b = input.usage(window[victim]!.term)
    if (a < b || (a === b && i > victim)) victim = i
  }
  const gone = window[victim]!
  // The new term goes to the last place of the window: the fewer entries move, the fewer commands (Hex only appends).
  const after = [...window.slice(0, victim), ...window.slice(victim + 1), fresh, ...list.slice(MAX_BIASED_TERMS)]
  return { kind: "replace", after, victim: gone.term, theirs: !input.owned.has(keyOf(gone.term)) }
}

/** Entries of the first list that are not in the second one in the same place and spelling (what a restore has to redo from). */
export function commonPrefix(a: readonly Entry[], b: readonly Entry[]): number {
  let i = 0
  while (i < a.length && i < b.length && a[i]!.term === b[i]!.term && a[i]!.soundsLike.join("\u0000") === b[i]!.soundsLike.join("\u0000")) i++
  return i
}

// ---------- the agent's answer ----------

export interface Proposed {
  readonly term: string
  readonly heard: string
  readonly why: string
}

/** JSON object inside a model reply (fences and reasoning around it are ignored). */
export function jsonIn(text: string): unknown {
  const clean = text.replace(/<think>[\s\S]*?<\/think>/g, "")
  const from = clean.indexOf("{")
  const to = clean.lastIndexOf("}")
  if (from < 0 || to <= from) return undefined
  try {
    return JSON.parse(clean.slice(from, to + 1))
  } catch {
    return undefined
  }
}

export function parseProposals(text: string): Proposed[] | undefined {
  const raw = jsonIn(text) as { proposals?: unknown } | undefined
  if (!raw || !Array.isArray(raw.proposals)) return undefined
  const out: Proposed[] = []
  for (const p of raw.proposals as { term?: unknown; heard?: unknown; why?: unknown }[]) {
    if (!p || typeof p.term !== "string") continue
    for (const heard of Array.isArray(p.heard) ? p.heard : [p.heard]) {
      if (typeof heard === "string") out.push({ term: p.term.trim(), heard: heard.trim(), why: typeof p.why === "string" ? p.why.slice(0, 200) : "" })
    }
  }
  return out
}

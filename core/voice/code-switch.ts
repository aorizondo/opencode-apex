/**
 * `core/voice/code-switch.ts` — the mixed-language read (voice.tts.openai.mixed): a Spanish part is split into runs
 * of Spanish and English words, so the English runs can get English phonemes from the speech server. Pure and
 * deterministic: no network, no logs. The word lists are in code-switch-data.ts.
 *
 * Detection, in order: (a) the built-in English terms and the user's terms, (b) the words of inline code spans,
 * (c) CamelCase or PascalCase words, (d) conservative spelling of non-Spanish words (k, w, sh, th, ck, ee, oo, -ing).
 * A Spanish word (in SPANISH_WORDS, or with an accent or ñ) is never flagged by (a) to (d). User terms are never
 * checked against that list: the person named them.
 */
import { ENGLISH_TERMS, SPANISH_WORDS } from "./code-switch-data.js"
import ENGLISH_IPA from "./english-ipa.json"

/** One run of the text: its exact characters (whitespace included) and the language it is read in. */
export interface SpeechRun {
  readonly text: string
  readonly lang: "es" | "en"
}

/** A word of the text, with its place. */
interface Token {
  readonly start: number
  readonly end: number
  readonly word: string
}

/** A lookup of English words: single words, and phrases as word lists (longest first). */
interface Table {
  readonly single: ReadonlySet<string>
  readonly phrases: ReadonlyMap<string, readonly (readonly string[])[]>
}

const SPANISH: ReadonlySet<string> = new Set(SPANISH_WORDS.map((word) => word.toLowerCase()))
const ACCENTED = /[\p{M}áéíóúüñÁÉÍÓÚÜÑ]/u
const WORD = /[\p{L}\p{M}]+/gu
const CAMEL = /\p{Ll}\p{Lu}|^\p{Lu}{2,}\p{Ll}/u
const CODE_SPAN = /`([^`\n]*)`/g

/** Builds the lookup of a term list: a term with a space is a phrase. */
export function tableOf(terms: readonly string[]): Table {
  const single = new Set<string>()
  const phrases = new Map<string, (readonly string[])[]>()
  for (const term of terms) {
    const words = term.toLowerCase().split(/\s+/).filter((word) => word !== "")
    if (words.length === 0) continue
    if (words.length === 1) {
      single.add(words[0]!)
      continue
    }
    const list = phrases.get(words[0]!) ?? []
    list.push(words)
    phrases.set(words[0]!, list)
  }
  for (const list of phrases.values()) list.sort((a, b) => b.length - a.length)
  return { single, phrases }
}

const BUILT_IN: Table = tableOf(ENGLISH_TERMS)
const ENGLISH: ReadonlyMap<string, string> = new Map(Object.entries(ENGLISH_IPA as Record<string, string>))

/** A word that is Spanish for certain: an accent, a ñ, or a listed common word. Pure. */
export function isSpanishWord(word: string): boolean {
  return ACCENTED.test(word) || SPANISH.has(word.toLowerCase())
}

/**
 * Words whose spelling is foreign to Spanish: k or w, sh, th, ck, or an -ing ending. The sh of a des- or indes-
 * prefix (deshacer) is Spanish. ee and oo are not used: Spanish has them in common words (creer, coordinar). Pure.
 */
function foreignSpelling(word: string): boolean {
  const lower = word.toLowerCase()
  if (/[kw]/.test(lower)) return true
  if (/sh|th|ck/.test(lower.replace(/^(in)?des(?=h)/, ""))) return true
  return lower.length > 4 && lower.endsWith("ing")
}

/** How many tokens from `at` are an English term in `table` (0: none). The gaps between phrase words are spaces only. */
function termAt(text: string, tokens: readonly Token[], at: number, table: Table): number {
  const lower = tokens[at]!.word.toLowerCase()
  for (const words of table.phrases.get(lower) ?? []) {
    if (at + words.length > tokens.length) continue
    let matches = true
    for (let k = 0; k < words.length && matches; k++) {
      const token = tokens[at + k]!
      matches = token.word.toLowerCase() === words[k]
      if (matches && k > 0) matches = /^[ \t]+$/.test(text.slice(tokens[at + k - 1]!.end, token.start))
    }
    if (matches) return words.length
  }
  if (table.single.has(lower)) return 1
  // A plural of a listed word (commits, bugs).
  if (lower.length > 2 && lower.endsWith("s") && table.single.has(lower.slice(0, -1))) return 1
  return 0
}

/**
 * The text as runs: English runs (the English words, the spaces between them) and Spanish runs (the rest). The runs
 * rejoin to `text` exactly. Adjacent English words merge into one run; punctuation and digits stay in Spanish runs.
 * Without any English word the whole text is one Spanish run. Pure.
 */
export function englishRuns(text: string, extraTerms: readonly string[] = []): SpeechRun[] {
  if (text === "") return []
  const tokens: Token[] = [...text.matchAll(WORD)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    word: match[0],
  }))
  const flagged = new Array<boolean>(tokens.length).fill(false)
  const userTable = tableOf(extraTerms)

  for (let at = 0; at < tokens.length; ) {
    const user = termAt(text, tokens, at, userTable)
    if (user > 0) {
      for (let k = 0; k < user; k++) flagged[at + k] = true
      at += user
      continue
    }
    const token = tokens[at]!
    const builtIn = isSpanishWord(token.word) ? 0 : termAt(text, tokens, at, BUILT_IN)
    if (builtIn > 0) {
      for (let k = 0; k < builtIn; k++) flagged[at + k] = true
      at += builtIn
      continue
    }
    at++
  }

  // (b) words inside inline code spans, (c) camel and Pascal words, (d) foreign spelling.
  const inCode: Array<[number, number]> = [...text.matchAll(CODE_SPAN)].map((match) => [match.index + 1, match.index + match[0].length - 1])
  tokens.forEach((token, index) => {
    if (flagged[index] || isSpanishWord(token.word)) return
    if (inCode.some(([from, to]) => token.start >= from && token.end <= to)) flagged[index] = true
    else if (CAMEL.test(token.word) || foreignSpelling(token.word)) flagged[index] = true
  })

  // Adjacent flagged words with only spaces between them form one English run.
  const runs: SpeechRun[] = []
  let pos = 0
  for (let index = 0; index < tokens.length; ) {
    if (!flagged[index]) {
      index++
      continue
    }
    const first = index
    while (index + 1 < tokens.length && flagged[index + 1] && /^[ \t]+$/.test(text.slice(tokens[index]!.end, tokens[index + 1]!.start))) index++
    const start = tokens[first]!.start
    const end = tokens[index]!.end
    if (start > pos) runs.push({ text: text.slice(pos, start), lang: "es" })
    runs.push({ text: text.slice(start, end), lang: "en" })
    pos = end
    index++
  }
  if (pos < text.length) runs.push({ text: text.slice(pos), lang: "es" })
  return runs
}

/** The Spanish IPA with the Latin American seseo: θ becomes s and ʎ becomes ʝ. English IPA is never changed. Pure. */
export function seseoIpa(ipa: string): string {
  return ipa.replace(/θ/g, "s").replace(/ʎ/g, "ʝ")
}

/**
 * The phonemizer's reply for a batch of texts joined with " — ": split on the dash, trimmed. Undefined when the count
 * differs from `count`, so the caller can fall back. Pure.
 */
export function splitPhonemeReply(ipa: string, count: number): string[] | undefined {
  const parts = ipa.split("—").map((part) => part.trim())
  return parts.length === count ? parts : undefined
}

/** A scheme:// URL, or a run of slashes: the two kinds of match of speakableSlashes. */
const URL_OR_SLASH = /(\p{L}[\p{L}\p{N}+.-]*:\/\/\S*)|(\/+)/gu
const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u
/** The word right before / after a slash, at most this many characters. */
const WORD_RUN_MAX = 40
const WORD_RUN_BEFORE = /[\p{L}\p{M}\p{N}]+$/u
const WORD_RUN_AFTER = /^[\p{L}\p{M}\p{N}]+/u
const DIGIT = /\p{N}/u

/**
 * A "/" read as the word "slash": a command (`/plan`: a slash at the start of a word, followed by a letter) and a
 * separator between words (`providerID/modelID`, `a/b`) become " slash ". Left alone: digits on both sides (dates,
 * fractions), "//", a single letter on each side ("y/o", "a/b"), "and/or", and anything inside a scheme:// URL. Pure.
 */
export function speakableSlashes(text: string): string {
  return text.replace(URL_OR_SLASH, (match: string, url: string | undefined, slashes: string | undefined, offset: number) => {
    if (url !== undefined || slashes === undefined || slashes.length > 1) return match
    const before = offset > 0 ? text[offset - 1]! : ""
    const after = text[offset + 1] ?? ""
    if (before === "" || /\s/.test(before)) return /\p{L}/u.test(after) ? "slash " : match
    if (!WORD_CHAR.test(before) || !WORD_CHAR.test(after)) return match
    if (DIGIT.test(before) && DIGIT.test(after)) return match
    if (isLetterPair(text, offset)) return match
    return " slash "
  })
}

/** "y/o", "a/b", "I/O" and "and/or": a single character on each side, or the pair and/or, stay as they are. */
function isLetterPair(text: string, offset: number): boolean {
  const left = WORD_RUN_BEFORE.exec(text.slice(Math.max(0, offset - WORD_RUN_MAX), offset))?.[0] ?? ""
  const right = WORD_RUN_AFTER.exec(text.slice(offset + 1, offset + 1 + WORD_RUN_MAX))?.[0] ?? ""
  if (left.toLowerCase() === "and" && right.toLowerCase() === "or") return true
  return [...left].length === 1 && [...right].length === 1
}

/** A Spanish run with a letter or a digit: the words the phonemizer reads. Punctuation-only runs are kept as they are. Pure. */
export function spokenRun(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}

/**
 * Whether a Spanish part goes through the phoneme route: it has an English run, or (es-419 only) a sound the Latin
 * American seseo changes (z, c before e or i, ll). `text` is the part as the phonemizer sees it (see mixedIpa). Pure.
 */
export function needsPhonemes(text: string, accent: "es-419" | "es-ES", terms: readonly string[] = []): boolean {
  if (englishRuns(text, terms).some((run) => run.lang === "en")) return true
  return accent === "es-419" && /z|c(?=[eiéí])|ll/i.test(text)
}

/**
 * The IPA of a run sequence for Kokoro's phonemes parameter: `/`, `[`, `]`, `(` and `)` become spaces (they are
 * markup characters there), whitespace collapses, and the sentence punctuation stays: Kokoro pauses on it. Pure.
 */
export function kokoroIpa(ipa: string): string {
  return ipa.replace(/[\[\]()\/]/g, " ").replace(/\s+/g, " ").trim()
}

const SENTENCE_END = [".", "!", "?", ";"]

/**
 * The IPA cut into pieces of at most `max` characters (Kokoro's phoneme limit): after the last sentence end in reach,
 * else after the last space, else at `max`. Each piece is trimmed; no piece is empty. Pure.
 */
export function chunkIpa(ipa: string, max: number): string[] {
  const out: string[] = []
  let rest = ipa.trim()
  while (rest.length > max) {
    const window = rest.slice(0, max)
    const sentence = Math.max(...SENTENCE_END.map((mark) => window.lastIndexOf(mark)))
    const space = window.lastIndexOf(" ")
    const at = sentence > 0 ? sentence + 1 : space > 0 ? space : max
    out.push(rest.slice(0, at).trim())
    rest = rest.slice(at).trim()
  }
  if (rest !== "") out.push(rest)
  return out
}

/** An English word's IPA, cleaned: no `/`, `[`, `]`, `(` or `)`, and no trailing punctuation or spaces. Pure. */
export function ipaClean(ipa: string): string {
  return ipa.replace(/[\[\]()\/]/g, "").replace(/[\p{P}\s]+$/u, "").trim()
}

/** The built-in American English IPA of a word (core/voice/english-ipa.json), cleaned. Undefined when not listed. Pure. */
export function englishIpaOf(word: string): string | undefined {
  const ipa = ENGLISH.get(word.toLowerCase())
  return ipa === undefined ? undefined : ipaClean(ipa)
}

/** A bounded cache of IPA by key: the least recently used entry goes first. */
export class IpaCache {
  private readonly items = new Map<string, string>()

  constructor(private readonly max: number) {}

  get(key: string): string | undefined {
    const ipa = this.items.get(key)
    if (ipa !== undefined) {
      this.items.delete(key)
      this.items.set(key, ipa)
    }
    return ipa
  }

  set(key: string, ipa: string): void {
    this.items.delete(key)
    this.items.set(key, ipa)
    if (this.items.size > this.max) this.items.delete(this.items.keys().next().value!)
  }
}
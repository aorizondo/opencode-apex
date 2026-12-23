/**
 * `core/voice/respell.ts` — English terms spelled the way a Spanish speaker says them (voice.tts.spanglish "respell"):
 * "haz el commit" → "haz el comít". The text then goes through any Spanish voice as plain text.
 *
 * Why spelling and not phonemes: a voice trained only on Spanish does not know ʊ ɪ ɹ ɜ ɔ ə æ ʌ, and Piper reads a text with
 * `[[phonemes]]` in separate pieces, losing the punctuation after each one. Measured with Piper es_MX-claude-high (21
 * terms in 3 sentences, 3 takes, two speech recognisers): 80 % of the terms understood respelled, 66 % as plain
 * text, 56 % as English phonemes.
 *
 * The spelling is worked out from the built-in American IPA (english-ipa.json, through englishIpaOf): each English sound
 * becomes the nearest Spanish one, an unstressed schwa becomes the vowel that is written, and the stress is an accent mark.
 * Pure and deterministic: no network, no logs.
 */
import { englishIpaOf, englishRuns } from "./code-switch.js"

/** Words the rules get wrong (a silent or doubled vowel, letters read one by one). */
const FIXED: Readonly<Record<string, string>> = {
  framework: "fréimuorc",
  linkedin: "línquedin",
  mysql: "máiescuél",
  openapi: "ópen eipiái",
  redis: "rédis",
  schedule: "esquédiul",
  tar: "tar",
  workspace: "uórcspeis",
}

/** English sounds (Kokoro's IPA: capitals are diphthongs) → Spanish sounds, in order. */
const SOUNDS: readonly (readonly [RegExp, string])[] = [
  [/ɜɹ|əɹ/g, "eɹ"], [/A/g, "ei"], [/I/g, "ai"], [/O/g, "o"], [/W/g, "au"], [/Y/g, "oi"], [/T/g, "t"], [/ʤ|ʒ/g, "ʝ"], [/ʧ/g, "ч"],
  [/æ|ʌ/g, "a"], [/ɑ|ɔ/g, "o"], [/ɛ|ɜ/g, "e"], [/ɪ|ᵻ/g, "i"], [/ʊ/g, "u"], [/z/g, "s"], [/v/g, "b"], [/ð/g, "d"], [/θ/g, "t"], [/h/g, "x"],
]
const ENGLISH_VOWEL = /[AIOWYæɑɔɛɜɪᵻʊʌəᵊiu]/
const WRITTEN: Readonly<Record<string, string>> = { a: "a", o: "o", u: "u", i: "i", y: "i" }
const ACCENTED: Readonly<Record<string, string>> = { a: "á", e: "é", i: "í", o: "ó", u: "ú" }

/** One word's IPA in Spanish sounds. `word` gives the vowel a schwa is written with. */
function spanishSounds(word: string, ipa: string): string {
  const written = word.match(/[aeiouy]+/g) ?? []
  let at = 0
  let out = ""
  for (const sound of ipa) {
    if (!ENGLISH_VOWEL.test(sound)) {
      out += sound
      continue
    }
    const vowel = written[at++] ?? "e"
    out += sound === "ə" || sound === "ᵊ" ? (WRITTEN[vowel[0]!] ?? "e") : sound
  }
  for (const [from, to] of SOUNDS) out = out.replace(from, to)
  out = out.replace(/^([ˈˌ]?)ɹ/, "$1r").replace(/ɹ/g, "ɾ")
  // Spanish has no word that starts with s + consonant: "script" is said "escript".
  return out.replace(/^(ˈ?)s(?=[ptk])/, "es$1")
}

/** Spanish sounds → Spanish spelling, the stressed vowel with its accent mark. */
function spanishSpelling(sounds: string): string {
  const letters = [...sounds.replace(/ˌ/g, "")]
  let out = ""
  let stressed = false
  letters.forEach((sound, index) => {
    if (sound === "ˈ") {
      stressed = true
      return
    }
    const next = letters.slice(index + 1).find((letter) => letter !== "ˈ") ?? ""
    const front = next === "e" || next === "i"
    if (sound in ACCENTED) {
      out += stressed ? ACCENTED[sound] : sound
      stressed = false
      return
    }
    switch (sound) {
      case "k": out += front ? "qu" : "c"; break
      case "ɡ": out += front ? "gu" : "g"; break
      case "x": out += "j"; break
      case "ʝ": out += next !== "" && next in ACCENTED ? "y" : "ch"; break
      case "ч": out += "ch"; break
      case "ʃ": out += "sh"; break
      case "ɾ": out += "r"; break
      case "r": out += /[aeiouáéíóú]$/.test(out) ? "rr" : "r"; break
      case "ŋ": out += next === "" ? "ng" : "n"; break
      case "w": out += "u"; break
      case "j": out += "i"; break
      default: out += sound
    }
  })
  return out
}

/** The Spanish spelling of a listed English term ("pull request" → "púl recuést"), or undefined when it is not listed. */
export function respellingOf(term: string): string | undefined {
  const key = term.trim().replace(/\s+/g, " ").toLowerCase()
  const fixed = Object.hasOwn(FIXED, key) ? FIXED[key] : undefined
  if (fixed !== undefined) return fixed
  const ipa = englishIpaOf(key)
  if (ipa === undefined) return undefined
  const words = key.split(" ")
  return ipa.split(" ").map((part, index) => spanishSpelling(spanishSounds(words[index] ?? key, part))).join(" ")
}

/** Most words a term has ("content delivery network"): how far a phrase is looked up. */
const PHRASE_MAX = 4

/**
 * The text of a Spanish part with its English terms respelled. `custom` (voice.tts.respell) wins over the rules, and its
 * keys count as English terms wherever they appear. A term nobody knows is left as it is. Words that are also Spanish
 * ("error", "plan") are not terms (englishRuns).
 */
export function respellSpanish(text: string, custom: Readonly<Record<string, string>> = {}): string {
  const own = new Map(Object.entries(custom).map(([term, said]) => [term.trim().replace(/\s+/g, " ").toLowerCase(), said]))
  const said = (term: string): string | undefined => own.get(term.toLowerCase()) ?? respellingOf(term)
  return englishRuns(text, [...own.keys()])
    .map((run) => {
      if (run.lang === "es") return run.text
      // A run may hold several terms in a row ("push commit"): the longest known phrase first, then word by word.
      const pieces = run.text.split(/(\s+)/)
      let out = ""
      for (let at = 0; at < pieces.length; ) {
        let taken = 0
        for (let words = Math.min(PHRASE_MAX, Math.ceil((pieces.length - at) / 2)); words > 0 && taken === 0; words--) {
          const spelling = said(pieces.slice(at, at + words * 2 - 1).join("").replace(/\s+/g, " "))
          if (spelling === undefined) continue
          out += spelling
          taken = words * 2 - 1
        }
        if (taken === 0) {
          out += pieces[at]
          taken = 1
        }
        at += taken
        if (at < pieces.length) out += pieces[at++]
      }
      return out
    })
    .join("")
}

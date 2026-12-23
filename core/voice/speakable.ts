/**
 * `core/voice/speakable.ts` — the text a read-aloud speaks: a reply's markdown with its code blocks left out.
 *
 * Fenced code (``` or ~~~) is skipped whole, including an unclosed fence at the end. Inline code keeps its words
 * without the backticks. Links keep their label, and heading, quote and list marks and bold markers are dropped.
 * Pure: no I/O, nothing logged.
 */

import { baseLang } from "./engine.js"

const FENCE = /^\s*(```|~~~)/
const RULE = /^\s*([-*_]\s*){3,}$/

// Stop words of each language. The two lists share no word, so a word counts for one language only.
const ES_WORDS = new Set("el la los las de que y en un una es por para con lo se del al como pero muy hola gracias son esta este".split(" "))
const EN_WORDS = new Set("the and of to is are with for that this it in on you not be have from or an hello thanks was were they we can will your".split(" "))
const ES_MARK = /[áéíóúñü¿¡]/gi

/**
 * Spanish or English for read-aloud when the caller said `auto`: stop words, accented letters and ¿ ¡ decide.
 * Ties and text with no signal (code, names) fall back to English, the default before this heuristic existed.
 */
export function guessSpeechLang(text: string, tie: "es" | "en" = "en"): "es" | "en" {
  let es = (text.match(ES_MARK)?.length ?? 0) * 2 + (text.match(/[¿¡]/g)?.length ?? 0)
  let en = 0
  for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
    if (ES_WORDS.has(word)) es++
    else if (EN_WORDS.has(word)) en++
  }
  // A tie (a short sentence with no stop word, such as "Listo.") keeps the caller's language: a sentence inside a
  // Spanish reply stays Spanish unless its own words say otherwise.
  return es > en ? "es" : en > es ? "en" : tie
}

/** The language a read-aloud uses: an explicit `es`/`en` (or `es-ES`) wins; `auto` or unset asks the text. */
export function speechLangOf(requested: string | undefined, text: string): "es" | "en" {
  const explicit = requested === undefined ? undefined : baseLang(requested)
  if (explicit === "es" || explicit === "en") return explicit
  return guessSpeechLang(text)
}

export function speakableText(markdown: string): string {
  const kept: string[] = []
  let inFence = false
  for (const line of markdown.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence || RULE.test(line)) continue
    kept.push(
      line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s*>\s?/, "")
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/\*\*|__|~~/g, ""),
    )
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim()
}

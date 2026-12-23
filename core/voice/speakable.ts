/**
 * `core/voice/speakable.ts` — the text a read-aloud speaks: a reply's markdown with its code blocks left out.
 *
 * Fenced code (``` or ~~~) is skipped whole, including an unclosed fence at the end. Inline code keeps its words
 * without the backticks. Links keep their label, and heading, quote and list marks and bold markers are dropped. A table
 * row is its cells with commas. tidyForSpeech then says URLs, paths, rates and redaction markers in few words.
 * Pure: no I/O, nothing logged.
 */

import { baseLang } from "./engine.js"

const FENCE = /^\s*(```|~~~)/
const RULE = /^\s*([-*_]\s*){3,}$/
/** The line under a table's header: only bars, dashes and colons. */
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/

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

/** A table row as a sentence: its cells with a comma between them. Any other line is returned as it is. */
function tableRow(line: string): string {
  const row = /^\s*\|(.*)\|\s*$/.exec(line)
  if (!row) return line
  const text = row[1]!.split("|").map((cell) => cell.trim()).filter((cell) => cell !== "").join(", ")
  return text === "" || /[.!?…]$/.test(text) ? text : `${text}.`
}

/** What a listener hears instead of text nobody wants spelled out. */
const SAID = {
  es: { secret: "secreto oculto", link: "enlace a", per: "por", h: "hora", s: "segundo" },
  en: { secret: "hidden secret", link: "link to", per: "per", h: "hour", s: "second" },
} as const
const UNITS: Readonly<Record<string, { es: string; en: string }>> = {
  km: { es: "kilómetros", en: "kilometers" },
  m: { es: "metros", en: "meters" },
  kb: { es: "kilobytes", en: "kilobytes" },
  mb: { es: "megabytes", en: "megabytes" },
  gb: { es: "gigabytes", en: "gigabytes" },
}
/** apex's redaction marker (the default prefix): its ciphertext would be spelled out letter by letter. */
const MARKER = /\[SECRET:[^\]\s]*\]/g
const LINK = /\bhttps?:\/\/(?:[^\s/@]*@)?([^\s/:?#)\]"'<>]+)[^\s)\]"'<>]*/gi
/** An absolute, home or dot path with two or more segments, or a relative one with two or more slashes and an extension. */
const PATH = /(^|[\s("'«\[])((?:~|\.{1,2})?(?:\/[\p{L}\p{N}_.@+-]+){2,}\/?|[\p{L}\p{N}_.@+-]+(?:\/[\p{L}\p{N}_.@+-]+){2,}\.\p{L}[\p{L}\p{N}]*)/gu
const RATE = /(\d\s*)(km|m|kb|mb|gb)\/(h|s)\b/gi

/**
 * The last pass before speech, on text already redacted: a redaction marker is named, a URL is its host, a long path
 * is its last segment, and a rate ("80 km/h") is words. A command (`/plan`) and `a/b` stay for speakableSlashes. Pure.
 */
export function tidyForSpeech(text: string, lang: "es" | "en"): string {
  const said = SAID[lang]
  return text
    .replace(MARKER, said.secret)
    .replace(LINK, (match: string, host: string) => {
      // The sentence's own punctuation is not part of the address.
      const end = /[.,;:!?…]+$/.exec(match)?.[0] ?? ""
      return `${said.link} ${host.replace(/[.,;:!?…]+$/, "").replace(/^www\./i, "")}${end}`
    })
    .replace(PATH, (_match: string, before: string, path: string) => {
      const end = /[.]+$/.exec(path)?.[0] ?? ""
      return `${before}${path.replace(/[./]+$/, "").split("/").pop() ?? ""}${end}`
    })
    .replace(RATE, (_match: string, amount: string, unit: string, time: string) =>
      `${amount.trim()} ${UNITS[unit.toLowerCase()]![lang]} ${said.per} ${said[time.toLowerCase() as "h" | "s"]}`)
}

export function speakableText(markdown: string): string {
  const kept: string[] = []
  let inFence = false
  for (const line of markdown.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence || RULE.test(line) || TABLE_RULE.test(line)) continue
    kept.push(
      tableRow(line)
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

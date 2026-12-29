/**
 * The scope of a call in words (2.4.42): did the person ask to change it, and what apex says about it. Pure.
 *
 * The scope changes only when the person says so. Code understands the plain ways of saying it in Spanish and English; for any other
 * wording, or another language, apex asks and the person's yes decides (core/voice-call-butler.ts).
 */

import type { Scope } from "./call-scopes.js"

const spanish = (lang: string): boolean => /^es\b/i.test(lang)

/** What may come before the request without being part of it. */
const LEAD = /^[\s¿¡]*(?:(?:oye|vale|ok|okay|bueno|bien|a ver|por favor|please|hey|now|ahora|venga|mira|si|yes|no|mayordomo|butler|puedes|podrias|can you|could you)[\s,.!]+)*$/
/** What may come after it. */
const TAIL = /^[\s.!?,]*(?:(?:por favor|please|gracias|thanks|thank you|ahora|now|ya|mejor|instead)[\s.!?,]*)*$/
const MORE = /^\s*(?:[,.;!]|(?:y|e|and|luego|then)\s)/

const TO_GLOBAL = /\b(?:(?:pasa(?:te|me|r|rte|mos)?|cambia(?:te|r|mos)?|pon(?:te|me)?|vete|ve|vuelve|volver|volvamos)\s+(?:a|al|en)\s+(?:el\s+)?(?:modo\s+|alcance\s+)?global|(?:activa|usa)\s+(?:el\s+)?modo\s+global|modo\s+global|(?:go|switch|change|move)\s+(?:back\s+)?(?:to\s+)?(?:the\s+)?global(?:\s+(?:mode|scope))?|global\s+mode)\b/
const TO_SESSION = /\b(?:(?:queda(?:te|r|rte|monos)?|centrate|vuelve|volver|volvamos|pasa(?:te|r|mos)?|cambia(?:te|r)?|ponte)\s+(?:solo\s+)?(?:a|en|con)\s+(?:solo\s+)?(?:esta|la)\s+sesion|(?:pasa(?:te|r)?|cambia(?:te|r)?|ponte|vuelve)\s+(?:a|al|en)\s+modo\s+sesion|modo\s+sesion|solo\s+esta\s+sesion|(?:stay|remain)\s+(?:only\s+)?(?:in|on|with)\s+(?:this|the)\s+session|(?:go|switch|change|come)\s+(?:back\s+)?to\s+(?:this|the)\s+session|back\s+to\s+(?:this|the)\s+session|(?:just|only)\s+this\s+session|session\s+mode)\b/

export interface AskedScope {
  readonly to: Scope
  /** `only`: they said nothing else. `more`: it comes first and something follows ("…, and tell…"). `mentioned`: somewhere in the sentence; the butler judges it. */
  readonly how: "only" | "more" | "mentioned"
}

/** The person's own words ask for a scope. Null: they do not (or say not to). */
export function askedScope(words: string): AskedScope | null {
  const text = words.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim()
  const found = ([["global", TO_GLOBAL], ["session", TO_SESSION]] as const).flatMap(([to, re]) => {
    const m = re.exec(text)
    return m ? [{ to, at: m.index, end: m.index + m[0].length }] : []
  })
  // Both, or neither: nothing the code can settle.
  if (found.length !== 1) return null
  const { to, at, end } = found[0]!
  const before = text.slice(0, at)
  const after = text.slice(end)
  if (/\b(?:no|not|don'?t|do not|nunca|never|tampoco|sin)\b[^,.;!?]*$/.test(before)) return null
  const first = LEAD.test(before)
  return { to, how: first && TAIL.test(after) ? "only" : first && MORE.test(after) ? "more" : "mentioned" }
}

/**
 * A title that can be said inside a sentence of apex's own, or "" when it is long, technical or could pass for something else (a path, an id, a
 * date, a question). The same rules as `shortTitle` of gui/call-target-model.ts (test/call-scopes.test.ts compares them).
 */
export function shortTitle(title: string): string {
  const flat = title.replace(/\s+/g, " ").trim().replace(/[.…]+$/, "")
  if (flat === "" || flat.length > 40 || !/\p{L}{2}/u.test(flat)) return ""
  if (/[\u0000-\u001f\u007f<>{}[\]()`"«»“”|\\/_#*=$~^@;?!¿¡]|\. |\w\.\w|: /.test(flat)) return ""
  if (/^(?:new|child|untitled|nueva) (?:session|sesi[oó]n)\b/i.test(flat) || /\d{4}-\d{2}/.test(flat) || /(?=[a-f]*\d)[0-9a-f]{8,}/i.test(flat)) return ""
  return flat
}

/** Said when the scope has changed: one sentence. */
export function movedLine(lang: string, to: Scope, title: string): string {
  const name = shortTitle(title)
  if (to === "global") return spanish(lang) ? "Vale, paso a global: me ocupo de todas las sesiones." : "Okay, going global: I look after all the sessions."
  return spanish(lang) ? (name ? `Vale, me quedo en la sesión ${name}.` : "Vale, me quedo solo en esta sesión.") : name ? `Okay, staying in the session ${name}.` : "Okay, staying in this session only."
}

/** They asked for the scope the call already has. */
export const alreadyLine = (lang: string, to: Scope): string =>
  to === "global" ? (spanish(lang) ? "Ya estoy en global." : "I am already in global mode.") : spanish(lang) ? "Ya estoy solo en esta sesión." : "I am already in this session only."

/** The change could not be made: there is no session to stay in, or it is gone. */
export const notMovedLine = (lang: string): string => (spanish(lang) ? "No encuentro esa sesión, así que sigo como estaba." : "I cannot find that session, so I stay as I was.")

/** A no and nothing else. */
export const justNo = (words: string): boolean => /^\W*(?:(?:no|nope|nah|nao|non|nein|mejor no|ahora no|not now|gracias|thanks|thank you|dejalo|leave it|da igual)\b\W*)+$/i.test(words.normalize("NFD").replace(/\p{M}/gu, ""))

/** They said no to a change. */
export const stayLine = (lang: string): string => (spanish(lang) ? "Vale, sigo como estaba." : "Okay, I stay as I was.")

/** Said when the butler gave no words of its own for something out of the scope. */
export const outsideLine = (lang: string): string => (spanish(lang) ? "Eso queda fuera de esta sesión." : "That is outside this session.")

/** The question a yes answers. `follow`: the person now looks at another session. */
export function scopeQuestion(lang: string, to: Scope | "follow", title: string): string {
  const name = shortTitle(title)
  if (to === "global") return spanish(lang) ? "¿Paso a global?" : "Shall I go global?"
  if (to === "follow") return spanish(lang) ? `¿Seguimos con ${name || "la sesión que tienes en pantalla"}?` : `Shall we go on with ${name || "the session on your screen"}?`
  return spanish(lang) ? `¿Me quedo solo en ${name ? `la sesión ${name}` : "esa sesión"}?` : `Shall I stay only in ${name ? `the session ${name}` : "that session"}?`
}

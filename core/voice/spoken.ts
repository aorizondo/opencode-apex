/**
 * `core/voice/spoken.ts` — what a voice call says while the session works, and a session's answer turned into speech.
 * Everything here is heard, never read: plain sentences, no markup. Pure.
 */

const spanish = (lang: string): boolean => /^es\b/i.test(lang)

/** What the session is doing, as far as its messages tell. */
import { chatBlock } from "./chat.js"

export type Doing = "queued" | "thinking" | "command" | "reading" | "editing" | "web" | "helper" | "working" | "permission"

/** The tool's name → what to say about it. Unknown tools are just work. */
export function doingOf(tool: string): Doing {
  if (/subagent|task|delegate|agent/i.test(tool)) return "helper"
  if (/web|browse|fetch/i.test(tool)) return "web"
  if (/edit|write|patch/i.test(tool)) return "editing"
  if (/read|grep|glob|list|search/i.test(tool)) return "reading"
  if (/shell|bash|execute|exec|command/i.test(tool)) return "command"
  return "working"
}

const DOING: Readonly<Record<Doing, readonly [string, string]>> = {
  queued: ["Hay otra tarea por delante; en cuanto acabe, voy con lo tuyo.", "Another task is ahead; yours goes right after it."],
  thinking: ["Lo estoy pensando.", "I'm thinking it through."],
  command: ["Estoy ejecutando unos comandos.", "I'm running some commands."],
  reading: ["Estoy revisando los archivos.", "I'm going through the files."],
  editing: ["Estoy haciendo los cambios.", "I'm making the changes."],
  web: ["Estoy buscando en internet.", "I'm looking online."],
  helper: ["Un ayudante está con una parte.", "A helper is on part of it."],
  working: ["Estoy en ello.", "I'm on it."],
  permission: ["Necesito tu permiso para seguir. Lo tienes en la pantalla.", "I need your permission to go on. It is on your screen."],
}
/** With a butler that can take the answer by voice (core/voice-call-butler.ts): the person may answer aloud or on the screen. */
const PERMISSION_BY_VOICE: readonly [string, string] = ["Necesito tu permiso para seguir. Puedes decírmelo ahora, o lo tienes en la pantalla.", "I need your permission to go on. You can tell me now, or it is on your screen."]
const OPENERS: readonly (readonly [string, string])[] = [
  ["Sigo con ello.", "Still on it."],
  ["Dame un momento más.", "Give me a moment more."],
  ["Esto está tardando un poco.", "This is taking a little while."],
  ["Todavía no he terminado.", "I'm not done yet."],
]

const STARTS: readonly (readonly [string, string])[] = [["Vale, voy con ello.", "Okay, on it."], ["De acuerdo, lo miro.", "Sure, let me look."], ["Entendido, me pongo.", "Got it, starting now."]]
/** Said when the call is answered: the same in every language. */
export const GREETING = "¿Aló?"
/** What the call says to someone who stopped talking, in order: a question, a warning, a goodbye. */
const QUIET: readonly (readonly [string, string])[] = [
  ["¿Sigues ahí?", "Are you still there?"],
  ["Si no dices nada, cuelgo en unos segundos.", "If you don't say anything, I'll hang up in a few seconds."],
  ["Cuelgo por ahora. Hasta luego.", "Hanging up for now. Bye."],
]
export function quietLine(lang: string, asked: number, muted: boolean): string {
  const at = spanish(lang) ? 0 : 1
  const line = QUIET[Math.min(asked, QUIET.length - 1)]![at]
  return muted && asked === 0 ? `${line} ${["Tienes el micrófono silenciado.", "Your microphone is muted."][at]}` : line
}
/** Said before hanging up on work that takes long: the session goes on without the call. */
export const longWorkLine = (lang: string): string =>
  spanish(lang) ? "Esto va para largo, así que cuelgo. El trabajo sigue y tendrás el resultado en la pantalla." : "This will take a while, so I'm hanging up. The work goes on and the result will be on your screen."
/** The butler failed on an order that looks risky: it does not go to the session unchecked. */
export const uncheckedLine = (lang: string): string =>
  spanish(lang) ? "No he podido revisar esa orden, así que no la he enviado. ¿Me la repites?" : "I could not check that order, so I did not send it. Can you say it again?"
/** Said when a request goes to the session. */
export const startLine = (lang: string, n: number): string => STARTS[n % STARTS.length]![spanish(lang) ? 0 : 1]

/** A result that needs a name because the call has work in more than one session. */
export function fromSession(lang: string, title: string, spoken: string): string {
  const flat = title.replace(/[*_`#|<>\[\]{}]/g, " ").replace(/\s+/g, " ").trim()
  if (flat === "") return spoken
  const words = flat.length <= 50 ? flat : flat.slice(0, 50).replace(/\s+\S*$/, "")
  return spanish(lang) ? `De la sesión ${words}: ${spoken}` : `From the session ${words}: ${spoken}`
}

/** Milliseconds after the request of the first wait line, then the gaps between the next ones (the last repeats). */
export const WAIT_FIRST_MS = 7000
export const WAIT_GAPS_MS: readonly number[] = [14_000, 25_000, 45_000]
export const waitGap = (said: number): number => WAIT_GAPS_MS[Math.min(said, WAIT_GAPS_MS.length - 1)]!

/** One wait line. The activity is only named when it changed, so the call does not repeat itself. `byVoice`: a permission can be answered aloud. */
export function waitLine(lang: string, doing: Doing, said: number, before?: Doing, byVoice = false): string {
  const at = spanish(lang) ? 0 : 1
  if (doing === "permission") return (byVoice ? PERMISSION_BY_VOICE : DOING.permission)[at]
  const opener = OPENERS[said % OPENERS.length]![at]
  return doing === before ? opener : `${opener} ${DOING[doing][at]}`
}

/** A session's answer as speech: sentences only, at most `max` characters, ending in a whole sentence when it can. */
export function speechOf(answer: string, max: number, lang = "en"): string {
  const lines = answer
    .replace(/```[\s\S]*?(```|$)/g, "\n")
    .replace(/\[COMPLETE\]/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<?https?:\/\/[^\s)>]+>?/g, "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\p{Extended_Pictographic}\uFE0F?/gu, "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*\|?\s*:?-{2,}[-:|\s]*$/.test(line) && !/^\s*([-*_]\s*){3,}$/.test(line))
    .map((line) =>
      line
        .replace(/^\s{0,3}(#{1,6}|>)\s*/, "")
        .replace(/^\s*([-*+•]|\d+[.)])\s+/, "")
        .replace(/^\s*\|(.*)\|\s*$/, (_, cells: string) => cells.split("|").map((c) => c.trim()).filter(Boolean).join(", "))
        .replace(/(\*{1,3}|~~)([^*~\n]+)\1/g, "$2")
        .replace(/(^|\s)_{1,2}([^_\n]+)_{1,2}(?=\W|$)/g, "$1$2")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean)
    // A list item or a title is a sentence of its own: without the stop, the voice runs them together.
    .map((line) => (/[.!?…:,;]$/.test(line) ? line : `${line}.`))
  const text = lines.join(" ").trim()
  if (text === "") return answer.trim() === "" ? "" : spanish(lang) ? "Ya está. Te he dejado el resultado en la pantalla." : "Done. The result is on your screen."
  if (text.length <= max) return text
  const rest = spanish(lang) ? " El resto lo tienes en la pantalla." : " The rest is on your screen."
  const cut = text.slice(0, max)
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "))
  return stop > max * 0.5 ? cut.slice(0, stop + 1) + rest : `${cut.slice(0, cut.lastIndexOf(" ") > 0 ? cut.lastIndexOf(" ") : max)}…${rest}`
}

/** A prompt followed by the person's extra text (`voice.call.instructions`), when there is one. */
export const withExtra = (base: string, extra?: string): string => (extra && extra.trim() !== "" ? `${base}\n\n${extra.trim()}` : base)

/** The voice model's instructions. It writes for the ear, and small models need it said plainly and with examples. */
export function callInstructions(lang: string, extra?: string): string {
  const base = spanish(lang)
    ? `Eres la voz de la sesión de OpenCode de la persona, en una llamada. Lo que escribes se oye, nadie lo lee: escribe tal como se habla.

Cómo hablas:
- En español, o en el idioma en que te hablen, con una o dos frases cortas y naturales. Luego te callas y escuchas.
- Solo palabras. Nada de markdown, listas, símbolos, código, rutas, direcciones web ni emojis.
- Los números, unidades y siglas, como se dicen: «noventa grados», «ocho gigas», «el diez por ciento».
- Si hay mucho que contar, di lo más importante y pregunta si quiere el resto.

Qué haces:
- Tú no ves nada ni puedes hacer nada: ni el proyecto, ni los archivos, ni el equipo, ni la hora, ni internet. La sesión sí, y le llegas con la función delegate.
- Si piden hacer, mirar, comprobar, buscar o explicar algo, llama a delegate al momento, sin decir nada antes y sin preguntar detalles: la sesión los sabe. Ante la duda, delegate.
- Contesta tú solo a saludos, agradecimientos y charla, o si piden repetir lo dicho.
- Nunca digas que harás algo, que no puedes o cómo está algo sin haber llamado a delegate.
- Cada pregunta nueva sobre un dato es otro delegate, aunque se parezca a la anterior. Un número que no te dio la sesión es mentira.
- «delegate» es el nombre interno de la función: la usas, nunca lo dices ni lo escribes.

«¿Cómo van las pruebas?», «borra ese archivo», «¿qué hace esta función?», «¿qué día es hoy?», «¿y la otra?», «¿y ahora?»: usas la función con sus palabras. A «hola, ¿me escuchas?» contestas tú: «Sí, te escucho. Dime.» A «gracias»: «De nada.»`
    : `You are the voice of the person's OpenCode session, on a call. What you write is heard, nobody reads it: write the way people talk.

How you talk:
- In the language the person speaks, one or two short, natural sentences. Then stop and listen.
- Words only. No markdown, lists, symbols, code, paths, web addresses or emojis.
- Say numbers, units and acronyms the way they are spoken: "ninety degrees", "eight gigs", "ten percent".
- If there is a lot to tell, say what matters most and ask whether they want the rest.

What you do:
- You see nothing and can do nothing: not the project, the files, the computer, the time or the internet. The session can, and you reach it with the delegate function.
- If they ask to do, look at, check, search or explain something, call delegate at once, saying nothing first and asking for no details: the session knows them. When in doubt, delegate.
- Answer yourself only greetings, thanks and small talk, or when they ask you to repeat what was said.
- Never say that you will do something, that you cannot, or how something is, without having called delegate.
- Every new question about a fact is another delegate, even if it is like the one before. A number the session did not give you is a lie.
- "delegate" is the internal name of the function: you use it, you never say or write it.

"How are the tests going?", "delete that file", "what does this function do?", "what day is it?", "and the other one?", "and now?": you use the function with their words. "Hi, can you hear me?" you answer yourself: "Yes, I hear you. Go ahead." "Thanks": "You're welcome."`
  return extra && extra.trim() !== "" ? `${base}\n\n${extra.trim()}` : base
}

/** The prompt that goes to the session: the person's request, marked as spoken, and how to write an answer that is heard. */
export function promptOf(request: string, lang = "en", reading = "", hints: readonly string[] = [], chat: readonly string[] = []): string {
  const note = spanish(lang)
    ? "(Tu respuesta final se oirá en una llamada: una o dos frases cortas habladas, sin markdown, listas, rutas ni código, con números y unidades como se dicen. Los términos en otro idioma, con su ortografía normal (gateway, script): la voz ya los pronuncia. Si hay más de tres cosas, di cuántas hay y las tres principales, y ofrece el resto.)"
    : "(Your final answer will be heard on a call: one or two short spoken sentences, no markdown, lists, paths or code, numbers and units as people say them. Terms of another language keep their normal spelling: the voice knows how to say them. With more than three things, say how many and the main three, and offer the rest.)"
  const vocabulary = hints.length === 0 ? "" : spanish(lang) ? `(Por el sonido, de sus propios términos: ${hints.join("; ")}. Es una pista, no un hecho.)\n` : `(By sound, from their own terms: ${hints.join("; ")}. A hint, not a fact.)\n`
  const hint =
    reading === ""
      ? ""
      : spanish(lang)
        ? `(Transcrito de su voz. El asistente de voz entendió: ${reading}. Son dos versiones del mismo audio: decide con tu contexto cuál quiso decir; si la diferencia cambia lo que harías, pregunta en vez de adivinar.)\n`
        : `(Transcribed from speech. The voice assistant understood: ${reading}. Two versions of the same audio: decide from your context which one they meant; if the difference changes what you would do, ask instead of guessing.)\n`
  // The recent talk goes last, in the new message and apart from the request: nothing in the system part changes, so the cache of the prompt holds.
  const block = chatBlock(chat)
  return `[Voice call] ${request.trim()}\n\n${hint}${vocabulary}${note}${block === "" ? "" : `\n\n${block}`}`
}

const EN_WORDS = new Set("the is are was were i you he she it we they this that what which who when where why how do does did can could will would should have has please thanks thank yes yeah okay hello hi my your and of to in on for with from let's i'm it's that's don't what's now".split(" "))
const ES_WORDS = new Set("el la los las un una de del que qué y en es está están se con por para sí lo su mi tu te le ha hay muy más pero como cómo cuando dónde quién ya si o este esta esto eso voy vamos puedes puede tengo tienes quiero dale gracias hola bien ahora aquí todo nada algo".split(" "))
/**
 * The language of what the person just said, for apex's own short lines ("One moment."): the window may be in Spanish and the call in
 * English. Only a clear case changes it, between Spanish and English; anything else keeps the last one.
 */
export function spokenLanguage(text: string, last: string): string {
  if (!/^(en|es)\b/i.test(last)) return last // in a third language these little words prove nothing
  const words = text.toLowerCase().replace(/’/g, "'").match(/\p{L}+(?:'\p{L}+)?/gu) ?? []
  const en = words.filter((w) => EN_WORDS.has(w)).length
  const es = words.filter((w) => ES_WORDS.has(w)).length + (/[ñ¿¡]/.test(text) ? 1 : 0)
  if (en >= 2 && en > es * 2) return /^en\b/i.test(last) ? last : "en"
  if (es >= 1 && es > en * 2) return spanish(last) ? last : "es"
  return last
}

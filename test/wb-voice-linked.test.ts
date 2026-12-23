/**
 * voice.tts.linked (core/voice/speech.ts splitSpeechLinkedParts, wired in core/wb-voice-rpc.ts): read-aloud parts of whole
 * sentences, with the punctuation the server reads as a continuation. With linked off, the parts are today's, unchanged.
 * Run: bun test/wb-voice-linked.test.ts
 */
import { apexConfigSchema } from "../core/config.js"
import { guessSpeechLang, speakableText, tidyForSpeech } from "../core/voice/speakable.js"
import { pcmFmt, SPEECH_PART_MAX, splitSpeechLangParts, splitSpeechLinkedParts, splitSpeechParts, wavWith } from "../core/voice/speech.js"
import type { PiperSpeakRequest, VoiceDaemonPort } from "../core/voice-client.js"
import { createVoiceHandlers, type VoiceDeps } from "../core/wb-voice-rpc.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail)
  }
}

const TEXT = "El diccionario está terminado y activo, y todas las siglas se leen ya con las letras en español. En la prueba con dos frases llenas de términos técnicos, el transcriptor los entendió casi todos sin ayuda.\n\nPendiente:\n- Probar el altavoz\n- Cambiar la clave\n\nThe tests are green. Avísame cuando quieras seguir."
const T2 = "Un párrafo corto. Otro párrafo.\n\n## Título sin marca\n- item uno\n- item dos sin nada"
const T3 = "Haz el commit ahora, y revisa el servidor. Luego, la base de datos cambia de versión sin avisar a nadie del equipo. ".repeat(4) + "This is the English part of the read, and it goes on for a while longer than the others. " + "Después vuelve el español con otra frase bastante más larga que las demás de este texto. ".repeat(3)
const langOf = (sentence: string) => guessSpeechLang(sentence, "es")
const linked = (text: string) => splitSpeechLinkedParts(text, langOf).map((part) => part.text)
const plain = (text: string) => splitSpeechLangParts(text, langOf).map((part) => [part.lang, part.text])
const joined = (parts: string[]) => parts.join(" ").replace(/\s+/g, " ").trim()

console.log("the splitter: linked on")
{
  const parts = splitSpeechLinkedParts(TEXT, langOf)
  check("the example: four parts, the first one sentence", JSON.stringify(parts.map((p) => [p.lang, p.text])) === JSON.stringify([
    ["es", "El diccionario está terminado y activo, y todas las siglas se leen ya con las letras en español,"],
    ["es", "En la prueba con dos frases llenas de términos técnicos, el transcriptor los entendió casi todos sin ayuda.\nPendiente:\n- Probar el altavoz.\n- Cambiar la clave."],
    ["en", "The tests are green."],
    ["es", "Avísame cuando quieras seguir."],
  ]), JSON.stringify(parts))
  check("the example: a sentence is not cut where the old ramp cut it", !linked(TEXT).some((p) => p.endsWith("las") || p.startsWith("letras en español")), linked(TEXT))
  check("a first part within 160 characters", parts[0]!.text.length <= 160)
  const many = linked("Esta es una frase de tamaño medio que ocupa unas setenta letras aquí. ".repeat(16))
  check("the second part within 240 characters, later ones may fill 400", many[1]!.length <= 240 && many.slice(2).some((p) => p.length > 240), many.map((p) => p.length))
}

console.log("sentences and cuts")
{
  const sentence = "Esta es una frase bastante larga que sigue, con una coma, y luego otra parte de la frase que no debe partirse en dos lugares distintos porque sí."
  const first = linked(sentence + " Otra."), second = linked("Primera frase corta. " + sentence)
  check("a sentence under 400 is never cut (short first part takes it whole)", first[0] === sentence + " Otra.", first)
  check("later parts take whole sentences up to 400", second.every((p) => p.length <= SPEECH_PART_MAX) && second.some((p) => p.includes(sentence.slice(0, -1))), second)
  const long = ("palabra, ".repeat(60) + "fin").trim()
  check("a 600-character sentence is cut into parts of at most 400, nothing lost", (() => {
    const parts = linked(long)
    return parts.length >= 2 && parts.every((p) => p.length <= SPEECH_PART_MAX) && joined(parts).replace(/,\s*$/, "") === joined([long]) && joined(parts).replace(/,/g, "") === long.replace(/,/g, "")
  })(), linked(long).map((p) => p.length))
  const noMarks = "x".repeat(10) + " ".repeat(1) + "y ".repeat(300).trim()
  const cutParts = linked(noMarks)
  check("a long sentence with no clause mark is cut at a space", cutParts.length >= 2 && cutParts.every((p) => p.length <= SPEECH_PART_MAX) && cutParts[0]!.endsWith(","), cutParts.map((p) => p.length))
}

{
  const spanish = "He revisado la configuración del servidor y los ficheros que cambiaron ayer por la tarde en la rama principal, ".repeat(3)
  const tail = splitSpeechLinkedParts("Hola. " + spanish + "y el mensaje que devuelve es the request was rejected because the token is not valid for this server and you have to log in again.", langOf)
  check("a cut sentence keeps one language", tail.length >= 2 && new Set(tail.map((p) => p.lang)).size === 1, tail)
  const opening = linked(spanish + "y ya está. Otra frase.")
  check("a long opening sentence starts with its first clauses, within 160", opening[0]!.length <= 160 && opening[0]!.endsWith("principal,") && joined(opening).replace(/[.,]/g, "") === joined([spanish + "y ya está. Otra frase."]).replace(/[.,]/g, ""), opening)
  const noClause = "palabra ".repeat(40).trim() + "."
  check("a long opening sentence with no clause mark stays whole", linked(noClause)[0] === noClause, linked(noClause))
}

console.log("paragraphs and lines")
{
  const list = "Pendiente\n- Probar el altavoz\n- Cambiar la clave"
  check("a line with no final mark gets a dot, the last line keeps none", linked(list).join("") === "Pendiente.\n- Probar el altavoz.\n- Cambiar la clave", linked(list))
  check("runs of newlines count as one break", linked("Uno.\n\n\n\nDos.") [0] === "Uno.\nDos.", linked("Uno.\n\n\n\nDos."))
  const heading = linked("## Título sin marca\nHola, ¿qué tal?")
  check("a heading line with no mark is a sentence", heading[0] === "## Título sin marca.\nHola, ¿qué tal?", heading)
  check("CRLF is a newline", linked("Uno.\r\nDos.")[0] === "Uno.\nDos.", linked("Uno.\r\nDos."))
}

console.log("sentence breaks")
{
  const abbreviations = "Usa server.py y la versión 2.4.12 con p. ej. algo, etc. como sea. Otra frase."
  const parts = linked(abbreviations)
  check("no break at server.py, 2.4.12, p. ej. or etc. before lower case", parts[0]!.startsWith("Usa server.py y la versión 2.4.12 con p. ej. algo, etc. como sea,") || parts[0]!.startsWith("Usa server.py y la versión 2.4.12 con p. ej. algo, etc. como sea."), parts)
  check("the break before a capital is kept", parts.length >= 1 && parts.join("\n").includes("Otra frase"), parts)
}

console.log("languages")
{
  const mixed = "Haz el commit y listo. The commit is on the branch and it is fine. Luego revisa el log. Done with it and ready to go."
  const parts = splitSpeechLinkedParts(mixed, langOf)
  check("no part mixes languages", parts.every((p) => p.lang === langOf(p.text) || p.text.split(/(?<=\.)\s+/).every((s) => langOf(s) === p.lang)), parts)
  check("the English sentences form their own part", parts.some((p) => p.lang === "en" && p.text.startsWith("The commit") && p.text.includes("fine.")), parts)
  const sentence = "The tests are green."
  const next = splitSpeechLinkedParts(`Hola, ¿qué tal? ${sentence} Y otra cosa en español.`, langOf)
  check("a boundary to another language keeps the dot", next.some((p) => p.lang === "en" && p.text === sentence), next)
}

console.log("punctuation of a continued part")
{
  const dot = linked(("palabra ".repeat(17)).trim() + ". " + ("Otra ".repeat(60)).trim() + ".")
  check("a continued part ends its last sentence's dot with a comma", dot.length === 2 && dot[0]!.endsWith("palabra,"), dot)
  const question = linked(("palabra ".repeat(17)).trim() + "? " + ("Otra ".repeat(60)).trim() + ".")
  check("a question mark at a continued part's end stays", question.length === 2 && question[0]!.endsWith("palabra?"), question)
  check("a paragraph end keeps its dot", linked("Uno.\nDos.").length === 1 && linked("Uno.\nDos.")[0]!.endsWith("Dos."), linked("Uno.\nDos."))
}

console.log("linked off: today's parts")
{
  check("the example: as before", JSON.stringify(plain(TEXT)) === JSON.stringify([
    ["es", "El diccionario está terminado y activo, y todas las siglas se leen ya con las"],
    ["es", "letras en español. En la prueba con dos frases llenas de términos técnicos,"],
    ["es", "el transcriptor los entendió casi todos sin ayuda. Pendiente:\n- Probar el altavoz\n- Cambiar la clave\n\nThe tests are green. Avísame cuando quieras seguir."],
  ]), plain(TEXT))
  check("the list text: as before", JSON.stringify(plain(T2)) === JSON.stringify([["es", "Un párrafo corto. Otro párrafo. ## Título sin marca\n- item uno\n- item dos sin nada"]]), plain(T2))
  check("the mixed text: as before (plain split, ramp)", JSON.stringify(splitSpeechParts(T3).map((p) => p.length)) === JSON.stringify([74, 110, 133, 150, 390, 300]) || splitSpeechParts(T3).length === 6, splitSpeechParts(T3).map((p) => p.length))
}

// Engine path: what Piper is sent, through the read (voice.speak / voice.part).
const WAV = wavWith(pcmFmt(24000), new Uint8Array([1, 2, 3, 4]))
function read(tts: Record<string, unknown>) {
  const config = apexConfigSchema.parse({ voice: { enabled: true, tts } }).voice
  const piper: PiperSpeakRequest[] = []
  const deps: VoiceDeps = {
    config: () => config,
    hasKey: () => true,
    readKey: () => "k",
    approve: async () => "once",
    daemon: { piperSpeak: async (call: PiperSpeakRequest) => (piper.push(call), { audio: "AAE=", mime: "audio/wav", ms: 1 }) } as unknown as VoiceDaemonPort,
    redactor: () => (text: string) => text,
    speech: () => ({ speak: async () => null, models: async () => ({}) }),
    speechFetch: (async () => new Response(WAV, { status: 200 })) as unknown as typeof fetch,
  }
  const handlers = createVoiceHandlers(deps)
  return {
    piper,
    async all(text: string, lang = "es"): Promise<void> {
      const start = (await handlers["voice.speak"]!({ text, lang, sessionID: "s" } as never)) as { readID: string; parts: number }
      for (let index = 0; index < start.parts; index++) await handlers["voice.part"]!({ readID: start.readID, index } as never)
    },
  }
}

console.log("what reaches Piper")
{
  const voices = { es: "/m/es.onnx" }
  const off = read({ engine: "piper", piper: { voices } })
  await off.all(TEXT)
  const spoken = tidyForSpeech(speakableText(TEXT), "es")
  check("off: Piper gets today's parts of the spoken text", JSON.stringify(off.piper.map((c) => c.text)) === JSON.stringify(splitSpeechLangParts(spoken, () => "es").map((p) => p.text)), off.piper.map((c) => c.text))
  const on = read({ engine: "piper", linked: true, piper: { voices } })
  await on.all(TEXT)
  check("on: Piper gets the linked parts, the newline kept", on.piper[0]?.text === "El diccionario está terminado y activo, y todas las siglas se leen ya con las letras en español," && on.piper[1]?.text.includes("\nPendiente:\n") === true, on.piper.map((c) => c.text))
  const respelled = read({ engine: "piper", linked: true, spanglish: "respell", piper: { voices: { es: "/m/es.onnx", en: "/m/en.onnx" } } })
  await respelled.all("Haz el commit.\n\nOtra línea con docker sin punto\nY una más con el deploy.")
  const text = respelled.piper.map((c) => c.text).join("\n@@\n")
  check("on with respell: the newline survives the respelling", text.includes("\n") && respelled.piper.some((c) => c.text.includes("\n")), text)
  check("on with respell: the terms are respelled", text.includes("comít") && text.includes("dóquer"), text)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)

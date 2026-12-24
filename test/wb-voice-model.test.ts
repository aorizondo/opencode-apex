/**
 * Read-aloud pick (gui/voice-model.ts): the newest assistant turn that has text, so a turn with only tool calls does not
 * stop the strip from reading. Pure: no host, no audio.
 * Run: bun test/wb-voice-model.test.ts
 */
import { BASE64_ALPHABET, base64Decoder, lastSpokenText, modelReadOf, partOf, pickSystemVoice, playableMime, readingTitle, readProgress, resumeAt, selectionIn, selectionToRead, speakOptions, speechChunks, statusRetrySeconds, ttsOn, voiceAccepted, wavFrom, wavInfo } from "../gui/voice-model.js"
import { voiceWord } from "../gui/voice-text"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

console.log("read aloud pick")
{
  check("empty transcript reads nothing", lastSpokenText([]) === "")
  check("newest assistant text is read", lastSpokenText([
    { role: "user", text: "hola" },
    { role: "assistant", text: "primera" },
    { role: "user", text: "otra" },
    { role: "assistant", text: "segunda" },
  ]) === "segunda")
  check(
    "a newest assistant turn with only tool calls (no text) is skipped",
    lastSpokenText([
      { role: "user", text: "pregunta" },
      { role: "assistant", text: "respuesta previa" },
      { role: "user", text: "sigue" },
      { role: "assistant", text: "" },
    ]) === "respuesta previa",
  )
  check(
    "whitespace-only assistant text counts as no text",
    lastSpokenText([
      { role: "assistant", text: "útil" },
      { role: "assistant", text: "   \n " },
    ]) === "útil",
  )
  check("user turns are never read", lastSpokenText([{ role: "user", text: "solo usuario" }]) === "")
  check("no assistant text at all reads nothing", lastSpokenText([
    { role: "assistant", text: "" },
    { role: "user", text: "x" },
  ]) === "")
  check("the text is returned as it is (not trimmed)", lastSpokenText([{ role: "assistant", text: " hola " }]) === " hola ")
}

console.log("system voice pick (Desktop's SpeakAsync refuses ids with '/', as espeak-ng lists them on Linux)")
{
  // `espeak-ng --voices` on Linux without speech-dispatcher: Desktop lists the file ("roa/es") as the id.
  const espeak = [
    { id: "gmw/af", locale: "af" },
    { id: "gmw/en", locale: "en" },
    { id: "roa/es", locale: "es" },
  ]
  check("an espeak id with '/' is refused by the host rule", voiceAccepted("roa/es") === false)
  check("Spanish on espeak passes the language instead of the file id", pickSystemVoice(espeak, "es") === "es", pickSystemVoice(espeak, "es"))
  check("English on espeak passes 'en'", pickSystemVoice(espeak, "en") === "en", pickSystemVoice(espeak, "en"))
  // speech-dispatcher, macOS and Windows ids have no '/': kept as they are.
  check("a plain id is kept", pickSystemVoice([{ id: "Monica", locale: "es-ES" }], "es") === "Monica")
  check("an id with spaces is kept", pickSystemVoice([{ id: "Microsoft Helena Desktop", locale: "es-ES" }], "es") === "Microsoft Helena Desktop")
  check("no voice in the language: the platform default", pickSystemVoice(espeak, "fr" as never) === undefined)
  check("no voice for es: the platform default", pickSystemVoice([{ id: "gmw/en", locale: "en" }], "es") === undefined)
  check("auto (no language) picks no voice", pickSystemVoice(espeak, undefined) === undefined)
  check("refused: leading dash, '..', '\\\\', '?', control, empty, too long", [
    "-v", "a..b", "a\\b", "a?b", "a\nb", "", "x".repeat(129),
  ].every((id) => !voiceAccepted(id)))
  check("accepted: plain names", ["es", "en-us", "Spanish_(Spain)", "Microsoft Helena Desktop"].every(voiceAccepted))
}

console.log("speak options (Audio.SpeakAsync)")
{
  check("voice and rate both set", JSON.stringify(speakOptions("es", 0.85)) === JSON.stringify({ voice: "es", rate: 0.85 }))
  check("rate only: no voice key", JSON.stringify(speakOptions(undefined, 0.85)) === JSON.stringify({ rate: 0.85 }))
  check("voice only: no rate key (reply without rate)", JSON.stringify(speakOptions("es", undefined)) === JSON.stringify({ voice: "es" }))
  check("neither: no options", speakOptions(undefined, undefined) === undefined)
}

console.log("model reply MIME (Audio.PlayBytesAsync)")
{
  check("wav, mpeg and ogg play with their own MIME", playableMime("audio/wav") === "audio/wav" && playableMime("audio/mpeg") === "audio/mpeg" && playableMime("audio/ogg") === "audio/ogg")
  check("anything else, or none, plays as wav", playableMime("audio/flac") === "audio/wav" && playableMime(undefined) === "audio/wav" && playableMime(3) === "audio/wav")
}

console.log("model read reply and part reply")
{
  check("read start: engine model with readID and parts", JSON.stringify(modelReadOf({ engine: "model", readID: "r1", parts: 3, lang: "es" })) === JSON.stringify({ readID: "r1", parts: 3 }))
  check("read start: a system reply is not a model read", modelReadOf({ engine: "system", text: "hola" }) === undefined)
  check("read start: zero parts or no readID is not a model read", modelReadOf({ engine: "model", readID: "r1", parts: 0 }) === undefined && modelReadOf({ engine: "model", parts: 2 }) === undefined)
  check("read start: an error reply is not a model read", modelReadOf({ error: "x", code: "denied" }) === undefined && modelReadOf(undefined) === undefined)
  check("part: audio and its playable MIME", JSON.stringify(partOf({ audio: "AAE=", mime: "audio/mpeg" })) === JSON.stringify({ audio: "AAE=", mime: "audio/mpeg" }))
  check("part: an unknown MIME plays as WAV", JSON.stringify(partOf({ audio: "AAE=", mime: "audio/flac" })) === JSON.stringify({ audio: "AAE=", mime: "audio/wav" }))
  check("part: an error reply carries its reason", JSON.stringify(partOf({ error: "OpenCode's speech route is not reachable.", code: "provider" })) === JSON.stringify({ error: "OpenCode's speech route is not reachable.", code: "provider" }))
  check("part: no reply at all is an error, not silence", "error" in partOf(undefined) && "error" in partOf({ audio: "" }))
}

console.log("base64 decoder in steps (Desktop's VM decodes a part's audio a frame at a time)")
{
  // The byte i<<2 starts with the 6 bits of i, so its base64 starts with the alphabet's character i.
  check("the alphabet is the standard one", BASE64_ALPHABET.length === 64 && [...BASE64_ALPHABET].every((ch, i) => Buffer.from([i << 2]).toString("base64")[0] === ch))
  const decodeAll = (text: string, step: number): Uint8Array => {
    const decoder = base64Decoder(text)
    let guard = 0
    while (!decoder.step(step) && guard++ < 1_000_000) {}
    return decoder.bytes()
  }
  const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i])
  // About one part of Gemini audio: ~840 KB of PCM.
  const big = new Uint8Array(840_001)
  let seed = 7
  for (let i = 0; i < big.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    big[i] = seed & 255
  }
  const text = Buffer.from(big).toString("base64")
  check("a part decoded in 64K-char steps equals the original", same(decodeAll(text, 65536), big))
  check("odd step sizes give the same bytes", same(decodeAll(text, 7), big))
  for (const n of [0, 1, 2, 3, 4, 5]) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 255)
    check(`length ${n} with padding round-trips`, same(decodeAll(Buffer.from(bytes).toString("base64"), 3), bytes))
  }
  check("line ends and other non-base64 characters are skipped", same(decodeAll("aGVs\nbG8=\r\n", 4), new TextEncoder().encode("hello")))
  check("step answers true once the text is done", (() => {
    const d = base64Decoder("aGVsbG8=")
    return d.step(4) === false && d.step(100) === true
  })())
}

console.log("read-aloud on, and the remote read's start reply")
{
  check("read start: engine piper is a server read", JSON.stringify(modelReadOf({ engine: "piper", readID: "r2", parts: 2, lang: "es" })) === JSON.stringify({ readID: "r2", parts: 2 }))
  check("read start: a notice (another engine reads from the start) comes through", modelReadOf({ engine: "piper", readID: "r2", parts: 2, notice: "Reading with Piper: x" })?.notice === "Reading with Piper: x")
  check("part: a system part (fallback) carries its text, lang and rate", JSON.stringify(partOf({ audio: null, engine: "system", text: "hola", lang: "es", rate: 0.85, notice: "n" })) === JSON.stringify({ system: { text: "hola", lang: "es", rate: 0.85 }, notice: "n" }))
  check("part: a system part without text is an error", "error" in partOf({ audio: null, engine: "system", text: "" }))
  check("part: the notice rides on an audio part", JSON.stringify(partOf({ audio: "AAE=", mime: "audio/wav", notice: "n" })) === JSON.stringify({ audio: "AAE=", mime: "audio/wav", notice: "n" }))
  check("part: an older server's part (no notice, no system) reads as before", JSON.stringify(partOf({ audio: "AAE=", mime: "audio/wav" })) === JSON.stringify({ audio: "AAE=", mime: "audio/wav" }))
  check("ttsOn: piper is on", ttsOn({ tts: "piper" }))
  check("ttsOn: none is off; system, model and openai are on", ttsOn({ tts: "none" }) === false && ttsOn({ tts: "system" }) && ttsOn({ tts: "model" }) && ttsOn({ tts: "openai" }))
  check("modelReadOf: an openai read start is taken like a model one", JSON.stringify(modelReadOf({ engine: "openai", readID: "r1", parts: 2, lang: "es" })) === JSON.stringify({ readID: "r1", parts: 2 }))
  check("modelReadOf: a system reply or a zero-part read is not a read", modelReadOf({ engine: "system", text: "x" }) === undefined && modelReadOf({ engine: "openai", readID: "r1", parts: 0 }) === undefined)
}

console.log("pause and resume, selected text")
{
  // One second of 8 kHz mono 16-bit sound, with a LIST chunk before the data.
  const wav = (declared: number, samples = 8000): Uint8Array => {
    const b = Buffer.alloc(56 + samples * 2)
    b.write("RIFF", 0); b.writeUInt32LE(b.length - 8, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16)
    b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34)
    b.write("LIST", 36); b.writeUInt32LE(4, 40); b.write("INFO", 44); b.write("data", 48); b.writeUInt32LE(declared, 52)
    for (let i = 0; i < samples; i++) b.writeInt16LE(i, 56 + i * 2)
    return new Uint8Array(b)
  }
  const clip = wav(16000)
  const info = wavInfo(clip)!
  check("wav: finds the sound after another chunk", info.dataStart === 56 && info.dataLength === 16000 && info.byteRate === 16000, info)
  check("wav: a streamed clip's declared length is cut to what it has", wavInfo(wav(0xffffffff))?.dataLength === 16000)
  check("wav: other sounds are not a WAV", wavInfo(new Uint8Array(100)) === undefined)
  const rest = Buffer.from(wavFrom(clip, info, 0.25))
  check("wav: resuming at 0.25 s starts at sample 2000", rest.readInt16LE(56) === 2000 && rest.length === 56 + 12000)
  check("wav: the cut clip's sizes are right", rest.readUInt32LE(4) === rest.length - 8 && rest.readUInt32LE(52) === 12000 && wavInfo(rest)?.dataLength === 12000)
  check("wav: a cut never splits a sample", (wavFrom(clip, info, 0.10003).length - 56) % 2 === 0)
  check("wav: past the end leaves no sound", wavInfo(wavFrom(clip, info, 9))?.dataLength === 0)
  check("resume goes half a second back, never below zero", resumeAt(2, 3) === 4.5 && resumeAt(0, 0.2) === 0)
  const chunks = speechChunks("Uno dos. Tres cuatro! Cinco\nseis siete.", 16)
  check("system voice: whole sentences per piece, nothing lost", chunks.join(" ").replace(/\s+/g, " ") === "Uno dos. Tres cuatro! Cinco seis siete." && chunks.length === 4, chunks)
  check("system voice: no text, no pieces", speechChunks(" \n ").length === 0)
  const message = "Haz un **deploy** del [backend](https://x.dev/a) y mira `voz-local`.\n\n- Listo, ¿sí?"
  check("selection: matches across markdown and lines", selectionIn("deploy del backend y mira voz-local.\nListo", message))
  check("selection: text from another place is refused", !selectionIn("contraseña", message) && !selectionIn("", message) && !selectionIn(" ** ", message))
  const turns = [{ role: "user", text: "Hola, mira esto" }, { role: "assistant", text: message }, { role: "assistant", text: "Otra **respuesta**" }]
  const now = 1_000_000_000
  check("icon: selected text of any turn is read, not the last reply", selectionToRead("deploy del backend", turns, undefined, now) === "deploy del backend" && selectionToRead("mira esto", turns, undefined, now) === "mira esto")
  check("icon: a selection from elsewhere, or none, leaves the last reply", selectionToRead("contraseña", turns, undefined, now) === "" && selectionToRead("", turns, undefined, now) === "")
  check("icon: the same selection can be read again at once, not much later", selectionToRead("mira esto", turns, { text: "mira esto", at: now - 5000 }, now) === "mira esto" && selectionToRead("mira esto", turns, { text: "mira esto", at: now - 600_000 }, now) === "")
  check("icon: a new selection counts whatever was read before", selectionToRead("Otra respuesta", turns, { text: "mira esto", at: 0 }, now) === "Otra respuesta")
  check("words: Spanish interface, English for the rest", voiceWord("es", "stop") === "Detener" && voiceWord("es-MX", "stop") === "Detener" && voiceWord("en", "stop") === "Stop" && voiceWord("de", "stop") === "Stop")
  check("title: markdown out, cut at a word", readingTitle("## Hola **mundo**\n```js\nx\n```\nque tal", 12) === "Hola mundo…", readingTitle("## Hola **mundo**\n```js\nx\n```\nque tal", 12))
  check("progress: parts and the fraction of the current one", readProgress(1, 4, 0.5) === 0.375 && readProgress(0, 0, 1) === 0 && readProgress(9, 4, 1) === 1)
  check("part: an error keeps its code", JSON.stringify(partOf({ error: "x", code: "gone" })) === JSON.stringify({ error: "x", code: "gone" }))
}

console.log("status read retries")
{
  const pauses = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(statusRetrySeconds)
  check("first six failures: 1, 2, 4, 8, 15, 15 s", JSON.stringify(pauses.slice(0, 6)) === JSON.stringify([1, 2, 4, 8, 15, 15]), pauses)
  check("from the seventh failure on: every 30 s, never a tight loop", pauses.slice(6).every((s) => s === 30), pauses)
  check("no retry is ever sooner than a second", [0, 1, 2, 50].every((n) => statusRetrySeconds(n) >= 1))
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

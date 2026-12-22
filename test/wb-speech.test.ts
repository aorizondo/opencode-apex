/**
 * Read-aloud through OpenCode's speech models (core/voice/speech.ts): request bodies per provider, the audio kind by
 * magic bytes, joining the chunks, the chunker, the model list, and the `voice.models` RPC mapping. Pure, plus a
 * fake speech port. No network and no real keys.
 *
 * Run: bun test/wb-speech.test.ts
 */

import {
  GOOGLE_PCM_RATE,
  SPEECH_MAX_CHARS,
  SPEECH_PART_MAX,
  SPEECH_PART_MIN,
  audioKindOf,
  joinSpeech,
  parseModelRef,
  pcmFmt,
  readWav,
  speechBody,
  speechModelsOf,
  splitForSpeech,
  splitSpeechParts,
  wavWith,
} from "../core/voice/speech.js"
import { MAX_BINARY_REPLY_BYTES, binaryReply } from "../core/ui-server.js"
import { createVoiceHandlers, type VoiceDeps } from "../core/wb-voice-rpc.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const bytes = (...values: number[]) => new Uint8Array(values)
const ID3 = bytes(0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0)
const MPEG = bytes(0xff, 0xfb, 0x90, 0x64, 0, 0)
const OGG = bytes(0x4f, 0x67, 0x67, 0x53, 0, 0)

console.log("\n## Model reference")
{
  check("ref: providerID/modelID splits at the first slash", JSON.stringify(parseModelRef("google/gemini-3.8-flash-lite-tts")) === JSON.stringify({ providerID: "google", id: "gemini-3.8-flash-lite-tts" }))
  check("ref: a model ID with slashes keeps them", parseModelRef("openrouter/a/b")?.id === "a/b")
  check("ref: no slash, empty parts, or unset → undefined", parseModelRef("google") === undefined && parseModelRef("/x") === undefined && parseModelRef("google/") === undefined && parseModelRef(undefined) === undefined)
}

console.log("\n## Request body per provider")
{
  const model = { providerID: "google", id: "gemini-3.8-flash-lite-tts" }
  check("google: no format, no language, even when asked", JSON.stringify(speechBody({ model, text: "hola", language: "es" })) === JSON.stringify({ model, text: "hola" }))
  check("google: voice, speed and instructions when set", JSON.stringify(speechBody({ model, text: "hola", voice: "Kore", speed: 0.9, instructions: "calm" })) === JSON.stringify({ model, text: "hola", voice: "Kore", speed: 0.9, instructions: "calm" }))
}
{
  const model = { providerID: "opencode", id: "kokoro-82m" }
  check("other provider: format wav", JSON.stringify(speechBody({ model, text: "hola" })) === JSON.stringify({ model, text: "hola", format: "wav" }))
  check("other provider: language when the person asked for one", JSON.stringify(speechBody({ model, text: "hola", language: "es" })) === JSON.stringify({ model, text: "hola", format: "wav", language: "es" }))
  check("other provider: speed only when set", speechBody({ model, text: "x", speed: 1 }).speed === 1 && !("speed" in speechBody({ model, text: "x" })))
}

console.log("\n## Audio kind by magic bytes")
{
  check("RIFF → wav", audioKindOf(bytes(0x52, 0x49, 0x46, 0x46, 0)) === "wav")
  check("ID3 → mp3", audioKindOf(ID3) === "mp3")
  check("MPEG frame sync → mp3", audioKindOf(MPEG) === "mp3")
  check("OggS → ogg", audioKindOf(OGG) === "ogg")
  check("anything else → pcm", audioKindOf(bytes(1, 0, 2, 0)) === "pcm")
  check("google: raw PCM is pcm even when its first bytes look like an MPEG sync", audioKindOf(bytes(0xff, 0xfb, 0, 0), "google") === "pcm")
  check("google: a RIFF or OggS reply is still recognised", audioKindOf(bytes(0x52, 0x49, 0x46, 0x46), "google") === "wav" && audioKindOf(OGG, "google") === "ogg")
  check("empty or one-byte reply is pcm, no crash", audioKindOf(bytes(), "opencode") === "pcm" && audioKindOf(bytes(0xff), "opencode") === "pcm")
}

console.log("\n## Joining chunks")
{
  const pcm = bytes(1, 0, 2, 0)
  const one = joinSpeech([{ bytes: pcm, kind: "pcm" }])
  const oneWav = one ? readWav(one.bytes) : undefined
  check("one PCM chunk → WAV, 24 kHz mono 16-bit, data as given", one?.mime === "audio/wav" && oneWav !== undefined && oneWav.data.byteLength === 4 && new DataView(one!.bytes.buffer).getUint32(24, true) === GOOGLE_PCM_RATE)
  const wav = wavWith(pcmFmt(16000), bytes(9, 0, 8, 0))
  const passed1 = joinSpeech([{ bytes: wav, kind: "wav" }])
  check("one WAV chunk passes through unchanged", passed1?.mime === "audio/wav" && passed1.bytes === wav)
  const joined = joinSpeech([{ bytes: pcm, kind: "pcm" }, { bytes: pcm, kind: "pcm" }, { bytes: pcm, kind: "pcm" }])
  const j = joined ? readWav(joined.bytes) : undefined
  check("three PCM chunks → one WAV with 12 bytes of data", j?.data.byteLength === 12 && joined!.bytes.byteLength === 56)
  const sameWav = joinSpeech([{ bytes: wav, kind: "wav" }, { bytes: wav, kind: "wav" }])
  const sw = sameWav ? readWav(sameWav.bytes) : undefined
  check("two WAV chunks, same format → one WAV, data joined", sw?.data.byteLength === 8 && sameWav!.mime === "audio/wav")
  const differentRate = joinSpeech([{ bytes: wav, kind: "wav" }, { bytes: wavWith(pcmFmt(24000), bytes(1, 0)), kind: "wav" }])
  check("two WAV chunks with different formats cannot be joined", differentRate === undefined)
  const mp3s = joinSpeech([{ bytes: ID3, kind: "mp3" }, { bytes: MPEG, kind: "mp3" }])
  check("MP3 chunks are concatenated as audio/mpeg", mp3s?.mime === "audio/mpeg" && mp3s.bytes.byteLength === ID3.byteLength + MPEG.byteLength)
  check("mixed kinds cannot be joined", joinSpeech([{ bytes: ID3, kind: "mp3" }, { bytes: pcm, kind: "pcm" }]) === undefined)
  check("two Ogg chunks cannot be joined; one passes", joinSpeech([{ bytes: OGG, kind: "ogg" }, { bytes: OGG, kind: "ogg" }]) === undefined && joinSpeech([{ bytes: OGG, kind: "ogg" }])?.mime === "audio/ogg")
  check("no chunks → undefined", joinSpeech([]) === undefined)
  check("readWav: not a RIFF file → undefined", readWav(pcm) === undefined)
}

console.log("\n## Chunking")
{
  const long = Array.from({ length: 60 }, (_, i) => `Frase número ${i} con algo de texto.`).join(" ")
  const pieces = splitForSpeech(long)
  check("split: every piece within the 2000-character limit", pieces.every((p) => p.length <= SPEECH_MAX_CHARS) && pieces.length > 1)
  check("split: no words lost or reordered", pieces.join(" ").replace(/\s+/g, " ") === long.replace(/\s+/g, " "))
  const unbroken = "a".repeat(4500)
  const cut = splitForSpeech(unbroken)
  check("split: an unbroken run is hard-cut, nothing dropped", cut.every((p) => p.length <= SPEECH_MAX_CHARS) && cut.join("") === unbroken)
  check("split: short text is one piece", splitForSpeech("Hola. ¿Qué tal?").length === 1)
}

console.log("\n## Read-aloud parts (sentence-aware, 250-400 characters)")
{
  const LONG_TEXT = Array.from({ length: 60 }, (_, i) => `Frase número ${i} con algo de texto.`).join(" ")
  const parts = splitSpeechParts(LONG_TEXT)
  check("parts: every part within 400 characters", parts.every((p) => p.length <= SPEECH_PART_MAX) && parts.length > 1)
  check("parts: all but the last at least 250 characters", parts.slice(0, -1).every((p) => p.length >= SPEECH_PART_MIN))
  check("parts: whole sentences, no words lost or reordered", parts.join(" ").replace(/\s+/g, " ") === LONG_TEXT.replace(/\s+/g, " "))
  check("parts: each part ends at a sentence end (except a hard cut)", parts.slice(0, -1).every((p) => /[.!?…]$/.test(p)))
  const cut = splitSpeechParts("a".repeat(1000))
  check("parts: an unbroken run is cut at the hard limit, nothing dropped", cut.every((p) => p.length <= SPEECH_PART_MAX) && cut.join("") === "a".repeat(1000))
  check("parts: short text is one part", JSON.stringify(splitSpeechParts("Hola. ¿Qué tal?")) === JSON.stringify(["Hola. ¿Qué tal?"]))
  check("parts: empty text is no parts", splitSpeechParts("   ").length === 0)
}

console.log("\n## Model list")
{
  const listed = speechModelsOf({
    location: {},
    data: [
      { id: "gemini-3.8-flash-lite-tts", providerID: "google", name: "Gemini 3.8 Flash Lite TTS", type: "speech" },
      { id: "kokoro-82m", providerID: "opencode" },
      { id: "chat-model", providerID: "opencode", type: "chat" },
      { providerID: "x" },
      { id: "", providerID: "x" },
    ],
  })
  check("models: data array mapped to ref and name", JSON.stringify(listed) === JSON.stringify([
    { ref: "google/gemini-3.8-flash-lite-tts", name: "Gemini 3.8 Flash Lite TTS" },
    { ref: "opencode/kokoro-82m", name: "kokoro-82m" },
  ]), JSON.stringify(listed))
  check("models: a bare array works too", speechModelsOf([{ id: "a", providerID: "p", name: "A" }])[0]?.ref === "p/a")
  check("models: anything else is an empty list", speechModelsOf(null).length === 0 && speechModelsOf("x").length === 0)
}

console.log("\n## voice.models RPC")
{
  const deps = (listed: unknown): VoiceDeps => ({
    config: () => undefined,
    hasKey: () => false,
    readKey: () => undefined,
    approve: async () => "denied",
    daemon: {
      transcribe: async () => ({ error: "unused", code: "unsupported" }),
      localStatus: async () => ({ state: "unknown", bytes: 0, totalBytes: 0, message: "" }),
    },
    redactor: () => null,
    speech: () => ({
      async speak() {
        return null
      },
      async models() {
        return listed
      },
    }),
  })
  const ok = await createVoiceHandlers(deps({ data: [{ id: "gemini-3.8-flash-tts", providerID: "google", name: "Gemini Flash TTS", type: "speech" }] }))["voice.models"]!({})
  check("voice.models: answers the mapped list", JSON.stringify(ok) === JSON.stringify({ models: [{ ref: "google/gemini-3.8-flash-tts", name: "Gemini Flash TTS" }] }), JSON.stringify(ok))
  const down = (await createVoiceHandlers(deps(null))["voice.models"]!({})) as Record<string, unknown>
  check("voice.models: server not reachable → a provider error, no list", down.code === "provider" && typeof down.error === "string" && !Array.isArray(down))
}

console.log("\n## Binary reply cap (core/ui-server.ts)")
{
  const small = await binaryReply(new Response(new Uint8Array([1, 2, 3, 4])))
  check("binary reply: under the cap, the bytes come back", small.status === 200 && small.bytes.byteLength === 4 && small.bytes[3] === 4)
  const chunk = new Uint8Array(1024 * 1024)
  let pulled = 0
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++
      if (pulled > 100) controller.close()
      else controller.enqueue(chunk)
    },
  })
  const big = await binaryReply(new Response(endless))
  check("binary reply: over 16 MB without a content-length → 413, no bytes", big.status === 413 && big.bytes.byteLength === 0, `status ${big.status}`)
  check("binary reply: reading stops once the cap is passed", pulled <= MAX_BINARY_REPLY_BYTES / chunk.byteLength + 2, `pulled ${pulled} chunks`)
  const declared = await binaryReply(new Response(new Uint8Array([1]), { headers: { "content-length": String(MAX_BINARY_REPLY_BYTES + 1) } }))
  check("binary reply: a declared length over the cap is refused → 413", declared.status === 413 && declared.bytes.byteLength === 0, `status ${declared.status}`)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

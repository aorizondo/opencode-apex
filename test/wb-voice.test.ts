/**
 * `core/voice/*` — engine contract, audio helpers, batch STT engines (Deepgram, OpenAI) against a
 * fake fetch, and the local-whisper stub. No network and no real keys.
 *
 * Run: bun test/wb-voice.test.ts
 */

import {
  VoiceError,
  assertPcm16,
  base64ToBytes,
  baseLang,
  bytesToBase64,
  createVoiceRegistry,
  pcm16ToWav,
  resampleLinear,
} from "../core/voice/engine.js"
import { DEEPGRAM_ENDPOINT, createDeepgramStt } from "../core/voice/deepgram.js"
import { OPENAI_TRANSCRIBE_ENDPOINT, createOpenAiStt } from "../core/voice/openai.js"
import { createLocalWhisperStt } from "../core/voice/local-whisper.js"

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

const ascii = (bytes: Uint8Array, offset: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(offset, offset + length))

const int16s = (bytes: Uint8Array): number[] => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return Array.from({ length: bytes.byteLength >> 1 }, (_, i) => view.getInt16(i * 2, true))
}

const pcmOf = (samples: number[]): Uint8Array => {
  const out = new Uint8Array(samples.length * 2)
  const view = new DataView(out.buffer)
  samples.forEach((s, i) => view.setInt16(i * 2, s, true))
  return out
}

// Test-only fakes. They are not real credentials.
const DG_KEY = "dg-test-key-123"
const OA_KEY = "sk-test-key-456"
const TRANSCRIPT_MARK = "TRANSCRIPT-SECRET"
const SECRETS = [DG_KEY, OA_KEY, TRANSCRIPT_MARK]
const keys: Record<string, string> = { "dg-cred": DG_KEY, "oa-cred": OA_KEY }
const getKey = async (name: string): Promise<string | undefined> => keys[name]

const ONE_SECOND = new Uint8Array(32000).fill(7)

type Seen = { url: string; init: RequestInit }

function fakeFetch(respond: (seen: Seen) => Response | Promise<Response>): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = []
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const entry = { url: String(input), init: init ?? {} }
    seen.push(entry)
    return respond(entry)
  }
  return { fetch: impl as unknown as typeof fetch, seen }
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const hangUntilAbort = (seen: Seen): Promise<Response> =>
  new Promise((_, reject) => {
    seen.init.signal?.addEventListener("abort", () => reject(new Error("aborted")))
  })

async function errorOf(run: () => Promise<unknown>): Promise<VoiceError | undefined> {
  try {
    await run()
    return undefined
  } catch (err) {
    return err instanceof VoiceError ? err : undefined
  }
}

const leaksNothing = (err: VoiceError | undefined): boolean =>
  err !== undefined && !SECRETS.some((secret) => err.message.includes(secret))

// ===========================================================================
console.log("\n## WAV")

const wav = pcm16ToWav(pcmOf([1, -2]), 16000)
const wavView = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
check("WAV: 44-byte header + data", wav.byteLength === 48)
check("WAV: RIFF/WAVE/fmt /data tags", ascii(wav, 0, 4) === "RIFF" && ascii(wav, 8, 4) === "WAVE" && ascii(wav, 12, 4) === "fmt " && ascii(wav, 36, 4) === "data")
check("WAV: RIFF size = 36 + data", wavView.getUint32(4, true) === 40)
check("WAV: PCM, mono, 16 bit", wavView.getUint16(20, true) === 1 && wavView.getUint16(22, true) === 1 && wavView.getUint16(34, true) === 16)
check("WAV: sample rate and byte rate", wavView.getUint32(24, true) === 16000 && wavView.getUint32(28, true) === 32000)
check("WAV: block align 2, data size 4", wavView.getUint16(32, true) === 2 && wavView.getUint32(40, true) === 4)
check("WAV: data bytes follow the header", wav.subarray(44).every((b, i) => b === pcmOf([1, -2])[i]))

// ===========================================================================
console.log("\n## Resample")

const from16 = resampleLinear(new Uint8Array(32000), 16000, 24000)
check("resample 16k→24k: 16000 samples → 24000", from16.byteLength === 48000)
check("resample: same rate copies", int16s(resampleLinear(pcmOf([5, 6, 7]), 16000, 16000)).join() === "5,6,7")
check("resample: constant signal stays constant", int16s(resampleLinear(pcmOf([1000, 1000, 1000, 1000]), 16000, 24000)).every((s) => s === 1000))
check("resample: ramp interpolates linearly", int16s(resampleLinear(pcmOf([0, 1000, 2000, 3000]), 16000, 24000)).join() === "0,667,1333,2000,2667,3000")
check("resample: empty in, empty out", resampleLinear(new Uint8Array(0), 16000, 24000).byteLength === 0)

// ===========================================================================
console.log("\n## Cap")

check("cap: exactly 60 s is accepted", (await errorOf(async () => assertPcm16(new Uint8Array(60 * 16000 * 2), 16000))) === undefined)
const tooLong = await errorOf(async () => assertPcm16(new Uint8Array(61 * 16000 * 2), 16000))
check("cap: 61 s rejected as too-long", tooLong?.code === "too-long")
const overridden = await errorOf(async () => assertPcm16(new Uint8Array(11 * 16000 * 2), 16000, 10))
check("cap: maxSeconds override", overridden?.code === "too-long")
check("cap: odd byte count unsupported", (await errorOf(async () => assertPcm16(new Uint8Array(3), 16000)))?.code === "unsupported")
check("cap: empty clip unsupported", (await errorOf(async () => assertPcm16(new Uint8Array(0), 16000)))?.code === "unsupported")
check("cap: bad rate unsupported", (await errorOf(async () => assertPcm16(new Uint8Array(4), 0)))?.code === "unsupported")

// ===========================================================================
console.log("\n## Base64")

const every = new Uint8Array(256).map((_, i) => i)
check("base64: round trip of all byte values", base64ToBytes(bytesToBase64(every)).join() === every.join())
check("base64: known value", bytesToBase64(new Uint8Array([72, 105])) === "SGk=")
check("base64: empty round trip", base64ToBytes("").byteLength === 0)
let badB64 = false
try {
  base64ToBytes("not base64!")
} catch (err) {
  badB64 = err instanceof TypeError
}
check("base64: malformed input is a TypeError", badB64)

// ===========================================================================
console.log("\n## Language hint")

check("lang: auto → undefined", baseLang("auto") === undefined && baseLang("") === undefined)
check("lang: es-ES → es", baseLang("es-ES") === "es")
check("lang: en → en", baseLang("en") === "en")

// ===========================================================================
console.log("\n## Registry")

const registry = createVoiceRegistry()
const dg = createDeepgramStt({ getKey, credential: "dg-cred" })
registry.registerStt(dg)
check("registry: stt lookup by id", registry.stt("deepgram") === dg && registry.sttIds().join() === "deepgram")
check("registry: unknown stt is unsupported", (await errorOf(async () => registry.stt("nope")))?.code === "unsupported")
check("registry: duplicate id is unsupported", (await errorOf(async () => registry.registerStt(dg)))?.code === "unsupported")
check("registry: unknown tts is unsupported", (await errorOf(async () => registry.tts("system")))?.code === "unsupported")

// ===========================================================================
console.log("\n## Deepgram")

{
  const f = fakeFetch(() =>
    json(200, { results: { channels: [{ alternatives: [{ transcript: "  hola mundo  ", languages: ["es"] }] }] } }),
  )
  const engine = createDeepgramStt({ getKey, credential: "dg-cred", fetch: f.fetch })
  const r = await engine.transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {})
  const seen = f.seen[0]!
  const url = new URL(seen.url)
  const headers = new Headers(seen.init.headers)
  check("dg: success parses text, trimmed", r.text === "hola mundo")
  check("dg: success reports detected lang", r.lang === "es")
  check("dg: ms is a non-negative number", typeof r.ms === "number" && r.ms >= 0)
  check("dg: endpoint is the pre-recorded listen URL", `${url.origin}${url.pathname}` === DEEPGRAM_ENDPOINT && DEEPGRAM_ENDPOINT === "https://api.deepgram.com/v1/listen")
  check("dg: auto → model=nova-3 language=multi", url.searchParams.get("model") === "nova-3" && url.searchParams.get("language") === "multi")
  check("dg: smart_format=true", url.searchParams.get("smart_format") === "true")
  check("dg: auth header is Token <key>", headers.get("Authorization") === `Token ${DG_KEY}`)
  check("dg: content type audio/wav", headers.get("Content-Type") === "audio/wav")
  check("dg: POST with WAV bytes body", seen.init.method === "POST" && seen.init.body instanceof Uint8Array && ascii(seen.init.body, 0, 4) === "RIFF")
  check("dg: body is header + clip", (seen.init.body as Uint8Array).byteLength === 44 + ONE_SECOND.byteLength)
  check("dg: no key in the URL", !seen.url.includes(DG_KEY))
}

{
  const f = fakeFetch(() => json(200, { results: { channels: [{ alternatives: [{ transcript: "hi" }] }] } }))
  const engine = createDeepgramStt({ getKey, credential: "dg-cred", fetch: f.fetch })
  const r = await engine.transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "es-ES" }, {})
  const url = new URL(f.seen[0]!.url)
  check("dg: explicit es-ES → language=es", url.searchParams.get("language") === "es" && url.searchParams.get("model") === "nova-3")
  check("dg: no language in response → lang undefined", r.lang === undefined)
}

{
  const f = fakeFetch(() => json(200, { results: { channels: [{ alternatives: [{ transcript: "x" }], detected_language: "en" }] } }))
  const r = await createDeepgramStt({ getKey, credential: "dg-cred", fetch: f.fetch }).transcribe(
    { pcm16: ONE_SECOND, rate: 16000, lang: "auto" },
    {},
  )
  check("dg: falls back to channel detected_language", r.lang === "en")
}

for (const [status, code] of [
  [401, "no-key"],
  [429, "provider"],
  [500, "provider"],
] as const) {
  const f = fakeFetch(() => new Response(`${TRANSCRIPT_MARK} ${DG_KEY}`, { status }))
  const err = await errorOf(() =>
    createDeepgramStt({ getKey, credential: "dg-cred", fetch: f.fetch }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}),
  )
  check(`dg: HTTP ${status} → ${code} with status`, err?.code === code && err?.status === status)
  check(`dg: HTTP ${status} message has no key or transcript`, leaksNothing(err))
}

{
  const f = fakeFetch(() => json(200, { results: {} }))
  const err = await errorOf(() =>
    createDeepgramStt({ getKey, credential: "dg-cred", fetch: f.fetch }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}),
  )
  check("dg: 200 without transcript → provider", err?.code === "provider")
}

{
  const f = fakeFetch(() => new Response(`${TRANSCRIPT_MARK} not json`, { status: 200 }))
  const err = await errorOf(() =>
    createDeepgramStt({ getKey, credential: "dg-cred", fetch: f.fetch }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}),
  )
  check("dg: unreadable 200 → provider, body not echoed", err?.code === "provider" && leaksNothing(err))
}

{
  const f = fakeFetch(() => json(200, { results: {} }))
  const err = await errorOf(() =>
    createDeepgramStt({ getKey, credential: "missing", fetch: f.fetch }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}),
  )
  check("dg: missing credential → no-key, no request", err?.code === "no-key" && f.seen.length === 0)
}

{
  const f = fakeFetch(() => json(200, {}))
  const err = await errorOf(() =>
    createDeepgramStt({ getKey, credential: "dg-cred", fetch: f.fetch }).transcribe({ pcm16: new Uint8Array(61 * 32000), rate: 16000, lang: "auto" }, {}),
  )
  check("dg: 61 s clip → too-long, no request", err?.code === "too-long" && f.seen.length === 0)
}

{
  const f = fakeFetch(() => {
    throw new TypeError(`getaddrinfo failed for ${DEEPGRAM_ENDPOINT}`)
  })
  const err = await errorOf(() =>
    createDeepgramStt({ getKey, credential: "dg-cred", fetch: f.fetch }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}),
  )
  check("dg: transport failure → network, URL not echoed", err?.code === "network" && !err.message.includes("api.deepgram"))
}

{
  const f = fakeFetch(hangUntilAbort)
  const err = await errorOf(() =>
    createDeepgramStt({ getKey, credential: "dg-cred", fetch: f.fetch, timeoutMs: 20 }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}),
  )
  check("dg: timeout → network (timed out)", err?.code === "network" && err.message === "request timed out")
}

{
  const f = fakeFetch(hangUntilAbort)
  const ac = new AbortController()
  ac.abort()
  const err = await errorOf(() =>
    createDeepgramStt({ getKey, credential: "dg-cred", fetch: f.fetch }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, { signal: ac.signal }),
  )
  check("dg: caller cancel → network (cancelled)", err?.code === "network" && err.message === "request cancelled")
}

// ===========================================================================
console.log("\n## OpenAI")

{
  const f = fakeFetch(() => json(200, { text: " hola mundo ", languages: [{ code: "es" }] }))
  const engine = createOpenAiStt({ getKey, credential: "oa-cred", fetch: f.fetch })
  const r = await engine.transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {})
  const seen = f.seen[0]!
  const headers = new Headers(seen.init.headers)
  const form = seen.init.body
  check("oa: success parses text, trimmed", r.text === "hola mundo")
  check("oa: success reports detected lang", r.lang === "es")
  check("oa: endpoint is the audio transcriptions URL", seen.url === OPENAI_TRANSCRIBE_ENDPOINT && seen.url === "https://api.openai.com/v1/audio/transcriptions")
  check("oa: POST", seen.init.method === "POST")
  check("oa: auth header is Bearer <key>", headers.get("Authorization") === `Bearer ${OA_KEY}`)
  check("oa: no content-type set (fetch sets the boundary)", headers.get("Content-Type") === null)
  check("oa: body is multipart FormData", form instanceof FormData)
  const fd = form as FormData
  const file = fd.get("file")
  check("oa: model=gpt-transcribe, response_format=json", fd.get("model") === "gpt-transcribe" && fd.get("response_format") === "json")
  check("oa: auto → no language field", !fd.has("languages[]") && !fd.has("language"))
  check("oa: file part is WAV", file instanceof Blob && file.type === "audio/wav")
  check("oa: file bytes are WAV of the clip", file instanceof Blob && ascii(new Uint8Array(await file.arrayBuffer()), 0, 4) === "RIFF")
}

{
  const f = fakeFetch(() => json(200, { text: "hola" }))
  await createOpenAiStt({ getKey, credential: "oa-cred", fetch: f.fetch }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "es-ES" }, {})
  const fd = f.seen[0]!.init.body as FormData
  check("oa: explicit es-ES → languages[]=es", fd.get("languages[]") === "es")
}

for (const [status, code] of [
  [401, "no-key"],
  [429, "provider"],
  [500, "provider"],
] as const) {
  const f = fakeFetch(() => new Response(`${TRANSCRIPT_MARK} ${OA_KEY}`, { status }))
  const err = await errorOf(() =>
    createOpenAiStt({ getKey, credential: "oa-cred", fetch: f.fetch }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}),
  )
  check(`oa: HTTP ${status} → ${code} with status`, err?.code === code && err?.status === status)
  check(`oa: HTTP ${status} message has no key or transcript`, leaksNothing(err))
}

{
  const f = fakeFetch(() => json(200, { languages: [] }))
  const err = await errorOf(() =>
    createOpenAiStt({ getKey, credential: "oa-cred", fetch: f.fetch }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}),
  )
  check("oa: 200 without text → provider", err?.code === "provider")
}

{
  const f = fakeFetch(() => {
    throw new TypeError("socket hang up")
  })
  const err = await errorOf(() =>
    createOpenAiStt({ getKey, credential: "oa-cred", fetch: f.fetch }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}),
  )
  check("oa: transport failure → network", err?.code === "network")
}

{
  const f = fakeFetch(hangUntilAbort)
  const err = await errorOf(() =>
    createOpenAiStt({ getKey, credential: "oa-cred", fetch: f.fetch, timeoutMs: 20 }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}),
  )
  check("oa: timeout → network", err?.code === "network" && err.message === "request timed out")
}

{
  const f = fakeFetch(() => json(200, { text: "x" }))
  const err = await errorOf(() =>
    createOpenAiStt({ getKey, credential: "nope", fetch: f.fetch }).transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}),
  )
  check("oa: missing credential → no-key, no request", err?.code === "no-key" && f.seen.length === 0)
}

// ===========================================================================
console.log("\n## Local whisper stub")

{
  const engine = createLocalWhisperStt({ model: "stub" })
  const err = await errorOf(() => engine.transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}))
  check("whisper: no loader → unsupported", err?.code === "unsupported")
}

{
  let loads = 0
  let loadedModel = ""
  const audioLengths: number[] = []
  const langs: Array<string | undefined> = []
  const engine = createLocalWhisperStt({
    model: "tiny-test",
    load: async (model) => {
      loads++
      loadedModel = model
      return async (audio, opts) => {
        audioLengths.push(audio.length)
        langs.push(opts.language)
        return { text: "  hola  " }
      }
    },
  })
  const first = await engine.transcribe({ pcm16: new Uint8Array(48000), rate: 24000, lang: "es-ES" }, {})
  const second = await engine.transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {})
  check("whisper: text trimmed, lang from hint", first.text === "hola" && first.lang === "es")
  check("whisper: 24 kHz input resampled to 16 kHz", audioLengths[0] === 16000)
  check("whisper: loader called once and gets the model id", loads === 1 && loadedModel === "tiny-test")
  check("whisper: auto passes no language", langs[1] === undefined && second.lang === undefined)
}

{
  let attempts = 0
  const engine = createLocalWhisperStt({
    model: "flaky",
    load: async () => {
      attempts++
      if (attempts === 1) throw new Error("disk full")
      return async () => ({ text: "ok" })
    },
  })
  const err = await errorOf(() => engine.transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {}))
  const retry = await engine.transcribe({ pcm16: ONE_SECOND, rate: 16000, lang: "auto" }, {})
  check("whisper: failed load → provider, message without loader text", err?.code === "provider" && leaksNothing(err) && !err.message.includes("disk"))
  check("whisper: failed load is retried on the next call", attempts === 2 && retry.text === "ok")
}

// ===========================================================================
console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

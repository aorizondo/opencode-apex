/**
 * Voice wiring: the `voice.*` handlers (core/wb-voice-rpc.ts) over fakes for OpenCode's routes and the approval, and the
 * daemon's voice lane (daemon/voice.ts, daemon/routes.ts: call routes only). Dictation and read-aloud ask a model OpenCode
 * lists (voice.stt.model, voice.tts.model); no key is held by apex. No network, no microphone.
 *
 * Run: bun test/wb-voice-wiring.test.ts
 */

import { createVoiceHandlers, type VoiceApprovalAnswer, type VoiceDeps, type VoiceTranscribeInput } from "../core/wb-voice-rpc.js"
import { bytesToBase64 } from "../core/voice/engine.js"
import { pcmFmt, wavWith, type SpeechBody, type SpeechPort, type TranscriptionBody } from "../core/voice/speech.js"
import { voiceRoute } from "../daemon/voice.js"
import { workbenchRoute } from "../daemon/routes.js"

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

const TRANSCRIPT = "TRANSCRIPT-SECRET"
const STT = "selfhost/stt-local"

const ONE_SECOND_B64 = bytesToBase64(new Uint8Array(32000).fill(7))
const clipB64 = (seconds: number, rate = 16000): string => bytesToBase64(new Uint8Array(seconds * rate * 2).fill(3))

/** Captures every console line while `run` executes. */
async function captureLogs<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = []
  const methods = ["log", "info", "warn", "error", "debug"] as const
  const saved = methods.map((m) => console[m])
  for (const m of methods) console[m] = (...args: unknown[]) => void lines.push(args.map(String).join(" "))
  try {
    return { result: await run(), lines }
  } finally {
    methods.forEach((m, i) => (console[m] = saved[i]!))
  }
}

type TranscribeReply = { status: number; body: unknown } | null

interface Fakes {
  deps: VoiceDeps
  /** Every transcription request OpenCode's route got. */
  transcriptions: TranscriptionBody[]
  approvals: number
}

/** A speech port that answers 200 with a few PCM bytes and lists no models. */
const okSpeech = (sent: SpeechBody[] = []): SpeechPort => ({
  async speak(body) {
    sent.push(body)
    return { status: 200, bytes: new Uint8Array([1, 0, 2, 0]) }
  },
  async transcribe() {
    return null
  },
  async models() {
    return null
  },
})

function fakes(opts: {
  config?: Record<string, unknown> | null
  approval?: VoiceApprovalAnswer
  speech?: SpeechPort
  transcribe?: (body: TranscriptionBody) => TranscribeReply | Promise<TranscribeReply>
}): Fakes {
  const transcriptions: TranscriptionBody[] = []
  const state = { approvals: 0 }
  const config = opts.config === undefined ? voiceConfig() : opts.config
  const base = opts.speech ?? okSpeech()
  const speech: SpeechPort = {
    ...base,
    async transcribe(body) {
      transcriptions.push(body)
      return opts.transcribe ? opts.transcribe(body) : { status: 200, body: { data: { text: TRANSCRIPT, language: "es" } } }
    },
  }
  const deps: VoiceDeps = {
    config: () => config as ReturnType<VoiceDeps["config"]>,
    approve: async () => {
      state.approvals++
      return opts.approval ?? "once"
    },
    redactor: () => (text: string) => text,
    speech: () => speech,
  }
  return {
    deps,
    transcriptions,
    get approvals() {
      return state.approvals
    },
  }
}

function voiceConfig(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    stt: { model: STT, lang: "auto" },
    tts: { format: "wav", linked: false },
    maxSeconds: 60,
    ...over,
  }
}

const transcribeOf = (f: Fakes, input: Partial<VoiceTranscribeInput> = {}) =>
  createVoiceHandlers(f.deps)["voice.transcribe"]!({ audio: ONE_SECOND_B64, rate: 16000, lang: "auto", sessionID: "ses_1", directory: "/p", ...input }) as Promise<Record<string, unknown>>

// ===========================================================================
console.log("\n## voice.status shape")

{
  const f = fakes({ config: { enabled: false, stt: { model: STT, lang: "auto" }, tts: { model: "a/b" }, maxSeconds: 60 } })
  const s = await createVoiceHandlers(f.deps)["voice.status"]!({})
  check("status disabled: exact shape", JSON.stringify(s) === JSON.stringify({ enabled: false, stt: "none", tts: "none", ready: false, maxSeconds: 0, lang: "auto" }), JSON.stringify(s))
}
{
  const f = fakes({ config: voiceConfig({ tts: { model: "openai/gpt-4o-mini-tts" }, maxSeconds: 60 }) })
  const s = await createVoiceHandlers(f.deps)["voice.status"]!({})
  check("status enabled: the model refs", s.enabled === true && s.stt === STT && s.tts === "openai/gpt-4o-mini-tts" && s.lang === "auto", JSON.stringify(s))
  check("status enabled: ready with a dictation model", s.ready === true)
  check("status enabled: maxSeconds clamped to the plugin RPC (24)", s.maxSeconds === 24)
  check("status enabled: maxSeconds below the clamp kept", (await createVoiceHandlers(fakes({ config: voiceConfig({ maxSeconds: 10 }) }).deps)["voice.status"]!({})).maxSeconds === 10)
}
{
  const none = await createVoiceHandlers(fakes({ config: voiceConfig({ stt: { lang: "auto" }, tts: {} }) }).deps)["voice.status"]!({})
  check("status: no models set → stt and tts none, not ready (no dictation button, no read-aloud)", none.stt === "none" && none.tts === "none" && none.ready === false, JSON.stringify(none))
  const bad = await createVoiceHandlers(fakes({ config: voiceConfig({ stt: { model: "whisper", lang: "auto" } }) }).deps)["voice.status"]!({})
  check("status: a malformed dictation model is not ready", bad.ready === false)
}

// ===========================================================================
console.log("\n## voice.transcribe gates")

{
  const f = fakes({ config: voiceConfig({ enabled: false }) })
  const r = await transcribeOf(f)
  check("transcribe disabled → code disabled, no request", r.code === "disabled" && f.transcriptions.length === 0)
}
{
  const f = fakes({ config: voiceConfig({ stt: { lang: "auto" } }) })
  const r = await transcribeOf(f)
  check("no dictation model = off: unsupported, nothing asked, nothing sent", r.code === "unsupported" && /voice\.stt\.model/.test(String(r.error)) && f.approvals === 0 && f.transcriptions.length === 0, JSON.stringify(r))
}
{
  const f = fakes({ config: voiceConfig({ stt: { model: "whisper", lang: "auto" } }) })
  const r = await transcribeOf(f)
  check("malformed dictation model → bad-model, nothing sent", r.code === "bad-model" && f.approvals === 0 && f.transcriptions.length === 0)
}
{
  const f = fakes({})
  const r = await transcribeOf(f, { audio: "A".repeat(1_100_000) })
  check("size cap: 1.1 M base64 chars → too-long, no approval, no request", r.code === "too-long" && f.approvals === 0 && f.transcriptions.length === 0)
}
{
  const f = fakes({})
  const r = await transcribeOf(f, { audio: clipB64(25, 8000), rate: 8000 })
  check("cap: 25 s clip → too-long (the plugin RPC carries 24 s)", r.code === "too-long" && f.transcriptions.length === 0)
}
{
  const f = fakes({})
  const r = await transcribeOf(f, { audio: "not base64!" })
  check("bad base64 → unsupported", r.code === "unsupported" && f.transcriptions.length === 0)
}
{
  const f = fakes({ approval: "denied" })
  const r = await transcribeOf(f)
  check("approval denied → denied, nothing sent", r.code === "denied" && f.transcriptions.length === 0)
}
{
  const f = fakes({ approval: "no-ui" })
  const r = await transcribeOf(f)
  check("no approval UI → no-ui, nothing sent", r.code === "no-ui" && f.transcriptions.length === 0)
}

// ===========================================================================
console.log("\n## voice.transcribe: the request to OpenCode's route and its reply")

{
  const f = fakes({})
  const { result: r, lines } = await captureLogs(() => transcribeOf(f))
  check("reply: text, language, ms and engine", r.text === TRANSCRIPT && r.lang === "es" && typeof r.ms === "number" && r.engine === "model", JSON.stringify(r))
  const sent = f.transcriptions[0]!
  check("request: the model as providerID and id", JSON.stringify(sent.model) === JSON.stringify({ providerID: "selfhost", id: "stt-local" }))
  const wav = Buffer.from(sent.audio.data, "base64")
  check("request: the clip travels as a WAV file named for it", sent.audio.mime === "audio/wav" && sent.audio.name === "dictation.wav" && wav.subarray(0, 4).toString() === "RIFF" && wav.subarray(8, 12).toString() === "WAVE" && wav.readUInt32LE(24) === 16000 && wav.length === 44 + 32000, `${sent.audio.mime} ${wav.length}`)
  check("request: auto language sends none, no prompt unless set", !("language" in sent) && !("prompt" in sent), JSON.stringify(Object.keys(sent)))
  check("log: nothing of the transcript", lines.every((l) => !l.includes(TRANSCRIPT)), lines.join(" | "))
}
{
  const f = fakes({ config: voiceConfig({ stt: { model: STT, lang: "es-ES", prompt: "apex, OpenCode" } }) })
  await transcribeOf(f, { lang: "en" })
  check("request: an explicit language of the call wins; the prompt goes along", f.transcriptions[0]?.language === "en" && f.transcriptions[0]?.prompt === "apex, OpenCode", JSON.stringify(f.transcriptions[0]?.language))
  const g = fakes({ config: voiceConfig({ stt: { model: STT, lang: "es-ES" } }) })
  await transcribeOf(g, { lang: undefined })
  check("request: the configured language (base code) when the call names none", g.transcriptions[0]?.language === "es", JSON.stringify(g.transcriptions[0]?.language))
}
{
  const f = fakes({})
  const handlers = createVoiceHandlers(f.deps)
  const call = { audio: ONE_SECOND_B64, rate: 16000, sessionID: "ses_c", directory: "/p" }
  await handlers["voice.transcribe"]!(call)
  await handlers["voice.transcribe"]!(call)
  check("consent: dictation is asked once per session and model, not on every clip", f.approvals === 1 && f.transcriptions.length === 2, `asked ${f.approvals}`)
  await handlers["voice.transcribe"]!({ ...call, sessionID: "ses_d" })
  check("consent: another session is asked", f.approvals === 2)
}
{
  let model = STT
  const f = fakes({})
  const handlers = createVoiceHandlers({ ...f.deps, config: () => voiceConfig({ stt: { model, lang: "auto" } }) as never })
  const call = { audio: ONE_SECOND_B64, rate: 16000, sessionID: "ses_m", directory: "/p" }
  await handlers["voice.transcribe"]!(call)
  model = "groq/whisper-large-v3-turbo"
  await handlers["voice.transcribe"]!(call)
  check("consent: a new dictation model in the same session asks again", f.approvals === 2)
}
{
  const asked: Array<{ purpose: string; model: string }> = []
  const f = fakes({})
  const handlers = createVoiceHandlers({ ...f.deps, approve: async (request) => (asked.push({ purpose: request.purpose, model: request.model }), "once") })
  await handlers["voice.transcribe"]!({ audio: ONE_SECOND_B64, rate: 16000, sessionID: "ses_p" })
  check("consent: asked as dictation, naming the model", asked[0]?.purpose === "dictation" && asked[0]?.model === STT, JSON.stringify(asked))
}
{
  const down = fakes({ transcribe: () => null })
  const r = await transcribeOf(down)
  check("OpenCode's route not reachable → network", r.code === "network", JSON.stringify(r))
  const missing = await transcribeOf(fakes({ transcribe: () => ({ status: 404, body: { _tag: "ModelNotFoundError", message: `Model not found: ${TRANSCRIPT}` } }) }))
  check("404 → no-model, the provider's message is not echoed", missing.code === "no-model" && !JSON.stringify(missing).includes(TRANSCRIPT), JSON.stringify(missing))
  const refused = await transcribeOf(fakes({ transcribe: () => ({ status: 502, body: { reason: "authentication", message: `Missing auth credential ${TRANSCRIPT}` } }) }))
  check("a provider failure → provider, fixed text only", refused.code === "provider" && !JSON.stringify(refused).includes(TRANSCRIPT), JSON.stringify(refused))
  const auth = await transcribeOf(fakes({ transcribe: () => ({ status: 401, body: {} }) }))
  check("401 → denied", auth.code === "denied", JSON.stringify(auth))
  const limited = await transcribeOf(fakes({ transcribe: () => ({ status: 429, body: { reason: "rate_limit", message: `Please retry in 20s. ${TRANSCRIPT}` } }) }))
  check("429 → rate-limit, the provider's message is not echoed", limited.code === "rate-limit" && !JSON.stringify(limited).includes(TRANSCRIPT), JSON.stringify(limited))
  const odd = await transcribeOf(fakes({ transcribe: () => ({ status: 200, body: { data: {} } }) }))
  check("a 200 without text → provider error", odd.code === "provider", JSON.stringify(odd))
  const throws = await transcribeOf(fakes({ transcribe: () => { throw new Error(`boom ${TRANSCRIPT}`) } }))
  check("a thrown call → fixed text, no transcript", typeof throws.error === "string" && !JSON.stringify(throws).includes(TRANSCRIPT), JSON.stringify(throws))
}

// ===========================================================================
console.log("\n## voice.speak")

{
  const f = fakes({ config: voiceConfig({ tts: {} }) })
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "hola" })
  check("speak without voice.tts.model: {audio:null, engine:none}, nothing asked", JSON.stringify(r) === JSON.stringify({ audio: null, engine: "none" }) && f.approvals === 0, JSON.stringify(r))
}
{
  const f = fakes({ config: voiceConfig({ tts: { model: "selfhost/tts-local" } }) })
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "   " })
  check("speak empty text → unsupported", r.code === "unsupported", JSON.stringify(r))
}
{
  const f = fakes({ config: voiceConfig({ enabled: false, tts: { model: "selfhost/tts-local" } }) })
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "hola" })
  check("speak disabled → disabled", r.code === "disabled")
}

// ===========================================================================
console.log("\n## voice.speak with a speech model (voice.tts.model): reads, parts, errors")

const SPOKEN = "SPOKEN-SECRET"
const MODEL = "opencode/kokoro-82m"
/** apex's redactor stand-in marks SPOKEN; the speech port is injected. */
function speakDeps(f: Fakes, over: { redactor?: () => ((text: string) => string) | null; speech?: (directory: string) => SpeechPort; readTtlMs?: number } = {}): VoiceDeps {
  return {
    ...f.deps,
    redactor: over.redactor ?? (() => (text: string) => text.split(SPOKEN).join("[SECRET:spoken]")),
    speech: over.speech ?? f.deps.speech,
    speechTimeoutMs: 20,
    readTtlMs: over.readTtlMs,
  }
}
/** A speech port that answers each request with the next reply (the last one repeats); "never" never answers. */
function replying(replies: Array<{ status: number; bytes: Uint8Array } | null | "never">, sent: SpeechBody[] = []): SpeechPort {
  let n = 0
  return {
    async speak(body) {
      sent.push(body)
      const next = replies[Math.min(n++, replies.length - 1)]
      if (next === "never") return new Promise(() => {})
      return next ?? null
    },
    async transcribe() {
      return null
    },
    async models() {
      return null
    },
  }
}
/** The header fields a WAV reply is checked by. */
function wavFields(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    riff: String.fromCharCode(...bytes.subarray(0, 4)),
    channels: view.getUint16(22, true),
    rate: view.getUint32(24, true),
    bits: view.getUint16(34, true),
    dataSize: view.getUint32(40, true),
    length: bytes.byteLength,
  }
}
const decoded = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, "base64"))
const LONG = Array.from({ length: 60 }, (_, i) => `Frase número ${i} con algo de texto.`).join(" ")
const modelConfig = (tts: Record<string, unknown>) => voiceConfig({ tts: { format: "wav", ...tts } })
type Reply = Record<string, unknown>
/** The speak reply, then every part in order: what the GUI does for a model read. */
async function readAll(handlers: ReturnType<typeof createVoiceHandlers>, input: Record<string, unknown>): Promise<{ speak: Reply; parts: Reply[] }> {
  const speak = (await handlers["voice.speak"]!(input)) as Reply
  const parts: Reply[] = []
  for (let index = 0; index < Number(speak.parts ?? 0); index++) parts.push((await handlers["voice.part"]!({ readID: speak.readID, index })) as Reply)
  return { speak, parts }
}

{
  const sent: SpeechBody[] = []
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const { speak, parts } = await readAll(createVoiceHandlers(speakDeps(f, { speech: () => okSpeech(sent) })), { text: `Hola ${SPOKEN}\n\`\`\`\nconst x = 1\n\`\`\`` })
  check("model speak: reply is {engine, readID, parts, lang}, no text, no audio", speak.engine === "model" && typeof speak.readID === "string" && speak.parts === 1 && speak.lang === "es" && !("text" in speak) && !("audio" in speak), JSON.stringify(speak))
  check("model speak: provider gets the redacted text (the marker said in words), no code block", sent.length === 1 && sent[0]!.text === "Hola secreto oculto" && !JSON.stringify(sent).includes(SPOKEN) && !JSON.stringify(sent).includes("const x"), JSON.stringify(sent))
  check("model part: reply has audio and mime", typeof parts[0]?.audio === "string" && parts[0]?.mime === "audio/wav", JSON.stringify(parts[0]))
  check("model speak: nothing of the redacted text in the speak reply", !JSON.stringify(speak).includes("Hola"))
}
{
  const sent: SpeechBody[] = []
  const f = fakes({ config: modelConfig({ model: MODEL }), approval: "denied" })
  const r = await createVoiceHandlers(speakDeps(f, { speech: () => okSpeech(sent) }))["voice.speak"]!({ text: "hola" })
  check("model speak: refused approval → denied, no read, nothing sent", r.code === "denied" && r.readID === undefined && sent.length === 0, JSON.stringify(r))
}
{
  const sent: SpeechBody[] = []
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const r = await createVoiceHandlers(speakDeps(f, { redactor: () => null, speech: () => okSpeech(sent) }))["voice.speak"]!({ text: "hola" })
  check("model speak: without apex redaction → error, no system voice, nothing sent", typeof r.error === "string" && /redaction is off/.test(String(r.error)) && r.engine === undefined && sent.length === 0, JSON.stringify(r))
}
{
  const sent: SpeechBody[] = []
  const none = await createVoiceHandlers(speakDeps(fakes({ config: modelConfig({}) }), { speech: () => okSpeech(sent) }))["voice.speak"]!({ text: "hola" })
  const bad = await createVoiceHandlers(speakDeps(fakes({ config: modelConfig({ model: "google" }) }), { speech: () => okSpeech(sent) }))["voice.speak"]!({ text: "hola" })
  check("model speak: no model set → off ({audio:null, engine:none}), nothing sent, not an error", JSON.stringify(none) === JSON.stringify({ audio: null, engine: "none" }) && sent.length === 0, JSON.stringify(none))
  check("model speak: malformed model → error, nothing sent", bad.code === "bad-model" && /providerID\/modelID/.test(String(bad.error)) && bad.engine === undefined && sent.length === 0, JSON.stringify(bad))
}
{
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const handlers = createVoiceHandlers(speakDeps(f, { speech: () => replying([{ status: 500, bytes: new TextEncoder().encode(`echo ${SPOKEN}`) }]) }))
  const { result: parts, lines } = await captureLogs(async () => readAll(handlers, { text: `Dice ${SPOKEN}` }))
  const part = parts.parts[0]!
  check("model HTTP error: the part is an error, no system voice", typeof part.error === "string" && /did not read the text/.test(String(part.error)) && part.audio === undefined && part.engine === undefined, JSON.stringify(part))
  check("model HTTP error: log has the status and the model ref, never the text", lines.some((l) => l.includes("HTTP 500") && l.includes(MODEL)) && lines.every((l) => !l.includes(SPOKEN)), lines.join(" | "))
}
// The speech route's quota and rate-limit replies: the notice names the retry time, never the provider's message, and
// the read ends on the server (the next part answers "gone" and no request is sent for it).
const QUOTA_BODY = JSON.stringify({
  _tag: "ProviderRequestError",
  providerID: "google",
  reason: "rate_limit",
  message: "You exceeded your current quota. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 10, model: gemini-3.8-flash-lite-tts, description: Generate content requests per day limit exceeded on Free Tier. Project projects/demo-project-0000 at https://aistudio.google.com/usage.\nPlease retry in 1h13m23.44860684s.",
  status: 429,
})
const RATE_BODY = JSON.stringify({ _tag: "ProviderRequestError", providerID: "google", reason: "rate_limit", message: "Too many requests. Please retry in 45s.", status: 429 })
const LEAKS = ["googleapis", "aistudio", "projects/demo-project-0000", "Quota exceeded"]
const jsonBytes = (text: string): Uint8Array => new TextEncoder().encode(text)
{
  const sent: SpeechBody[] = []
  const f = fakes({ config: modelConfig({ model: "google/gemini-3.8-flash-lite-tts" }) })
  const handlers = createVoiceHandlers(speakDeps(f, { speech: () => replying([{ status: 502, bytes: jsonBytes(QUOTA_BODY) }], sent) }))
  const speak = (await handlers["voice.speak"]!({ text: LONG })) as Reply
  const part = (await handlers["voice.part"]!({ readID: speak.readID, index: 0 })) as Reply
  const after = (await handlers["voice.part"]!({ readID: speak.readID, index: 1 })) as Reply
  check("quota: a multi-part read (precondition)", Number(speak.parts) >= 2, JSON.stringify(speak))
  check("quota (daily): the notice names the retry time and the code", part.code === "quota" && part.error === "The speech model's quota is used up (free tier daily limit). Try again in 1 h 13 min.", JSON.stringify(part))
  check("quota (daily): the notice never carries the provider's message", LEAKS.every((leak) => !String(part.error).includes(leak)), String(part.error))
  check("quota: no prefetch: the quota notice of part 0 ends the read, and nothing else was sent", after.code === "gone" && sent.length === 1, JSON.stringify({ after, sent: sent.length }))
}
{
  const sent: SpeechBody[] = []
  const f = fakes({ config: modelConfig({ model: "google/gemini-3.8-flash-lite-tts" }) })
  const handlers = createVoiceHandlers(speakDeps(f, { speech: () => replying([{ status: 429, bytes: jsonBytes(RATE_BODY) }], sent) }))
  const speak = (await handlers["voice.speak"]!({ text: LONG })) as Reply
  const part = (await handlers["voice.part"]!({ readID: speak.readID, index: 0 })) as Reply
  const after = (await handlers["voice.part"]!({ readID: speak.readID, index: 1 })) as Reply
  check("rate limit (no daily limit): the notice names the retry time, code rate-limit", part.code === "rate-limit" && part.error === "The speech model is rate-limited. Try again in 45 s.", JSON.stringify(part))
  check("rate limit: no prefetch: the notice of part 0 ends the read, and nothing else was sent", after.code === "gone" && sent.length === 1, JSON.stringify({ after, sent: sent.length }))
}
{
  const f = fakes({ config: modelConfig({ model: "google/gemini-3.8-flash-lite-tts" }) })
  const { parts } = await readAll(createVoiceHandlers(speakDeps(f, { speech: () => replying([{ status: 502, bytes: jsonBytes("<html>quota page</html>") }]) })), { text: "hola" })
  check("unparseable 502: the generic notice, code provider", parts[0]?.code === "provider" && /did not read the text/.test(String(parts[0]?.error)), JSON.stringify(parts[0]))
}
// The first part of one read, given one speech reply: its reply and how many requests were sent.
async function firstPart(reply: { status: number; bytes: Uint8Array }): Promise<{ part: Reply; sent: number }> {
  const sent: SpeechBody[] = []
  const f = fakes({ config: modelConfig({ model: "google/gemini-3.8-flash-lite-tts" }) })
  const handlers = createVoiceHandlers(speakDeps(f, { speech: () => replying([reply], sent) }))
  const speak = (await handlers["voice.speak"]!({ text: LONG })) as Reply
  const part = (await handlers["voice.part"]!({ readID: speak.readID, index: 0 })) as Reply
  return { part, sent: sent.length }
}
const RATE_LIMITED = "The speech model is rate-limited."
{
  const noTime = await firstPart({ status: 429, bytes: jsonBytes(JSON.stringify({ reason: "rate_limit", message: "Too many requests.", status: 429 })) })
  check("rate limit, missing retry time: no 'Try again' part", noTime.part.code === "rate-limit" && noTime.part.error === RATE_LIMITED, JSON.stringify(noTime.part))
  const zero = await firstPart({ status: 429, bytes: jsonBytes(JSON.stringify({ reason: "rate_limit", message: "Please retry in 0s.", status: 429 })) })
  check("rate limit, retry of 0 s: no 'Try again' part, not '0 s'", zero.part.error === RATE_LIMITED, JSON.stringify(zero.part))
}
{
  const padded = JSON.stringify({ reason: "rate_limit", status: 429, message: "x".repeat(5000) + " Please retry in 45s." })
  const over429 = await firstPart({ status: 429, bytes: jsonBytes(padded) })
  check("body over 4 KB, 429: rate-limit notice, no retry time (the retry sits past the cap)", over429.part.code === "rate-limit" && over429.part.error === RATE_LIMITED, JSON.stringify(over429.part))
  const over502 = await firstPart({ status: 502, bytes: jsonBytes(padded) })
  check("body over 4 KB, 502: generic notice (the body is not parsed past the cap)", over502.part.code === "provider" && /did not read the text/.test(String(over502.part.error)), JSON.stringify(over502.part))
}
{
  const html = await firstPart({ status: 429, bytes: jsonBytes("<html><body>429 Too Many Requests</body></html>") })
  check("HTML 429: rate-limit notice, no retry time", html.part.code === "rate-limit" && html.part.error === RATE_LIMITED, JSON.stringify(html.part))
}
{
  const openai = JSON.stringify({ error: { message: "Rate limit reached for requests. Please try again in 20s.", type: "requests", code: "rate_limit_exceeded" } })
  const r = await firstPart({ status: 429, bytes: jsonBytes(openai) })
  check("OpenAI-style 429: 'try again in 20s' becomes the retry time", r.part.code === "rate-limit" && r.part.error === "The speech model is rate-limited. Try again in 20 s.", JSON.stringify(r.part))
}
{
  const daily = JSON.stringify({ reason: "rate_limit", status: 429, message: "Quota exceeded for metric: demo-service/requests, limit: 10. Requests per day limit exceeded. Please retry in 10s." })
  const r = await firstPart({ status: 502, bytes: jsonBytes(daily) })
  check("daily limit without 'free tier': says (daily limit)", r.part.code === "quota" && r.part.error === "The speech model's quota is used up (daily limit). Try again in 10 s.", JSON.stringify(r.part))
}
{
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const { parts } = await readAll(createVoiceHandlers(speakDeps(f, { speech: () => replying([null]) })), { text: "hola" })
  check("model: OpenCode not reachable → part error, no system voice", /not reachable/.test(String(parts[0]?.error)) && parts[0]?.audio === undefined, JSON.stringify(parts[0]))
}
{
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const { result: parts, lines } = await captureLogs(() => readAll(createVoiceHandlers(speakDeps(f, { speech: () => replying(["never"]) })), { text: "hola" }))
  check("model timeout: the part errors at the timeout, no system voice", /did not answer in time/.test(String(parts.parts[0]?.error)), JSON.stringify(parts.parts[0]))
  check("model timeout: logged with the model ref", lines.some((l) => l.includes("timed out") && l.includes(MODEL)))
}
{
  const sent: SpeechBody[] = []
  const f = fakes({ config: modelConfig({ model: "google/gemini-3.8-flash-lite-tts", voice: "Kore", speed: 1.1, instructions: "calm" }) })
  await readAll(createVoiceHandlers(speakDeps(f, { speech: () => okSpeech(sent) })), { text: "Hola mundo", lang: "es" })
  check(
    "google body: model, voice, speed, instructions; no format, no language even when es is asked",
    JSON.stringify(sent[0]) === JSON.stringify({ model: { providerID: "google", id: "gemini-3.8-flash-lite-tts" }, text: "Hola mundo", voice: "Kore", speed: 1.1, instructions: "calm" }),
    JSON.stringify(sent[0]),
  )
}
{
  const wav: SpeechBody[] = []
  const mp3: SpeechBody[] = []
  await readAll(createVoiceHandlers(speakDeps(fakes({ config: modelConfig({ model: MODEL }) }), { speech: () => okSpeech(wav) })), { text: "Hola mundo", lang: "es-ES" })
  await readAll(createVoiceHandlers(speakDeps(fakes({ config: modelConfig({ model: MODEL, format: "mp3" }) }), { speech: () => okSpeech(mp3) })), { text: "Hola mundo", lang: "auto" })
  check("other provider body: the configured format (wav by default), never a language (the route refuses it)", JSON.stringify(wav[0]) === JSON.stringify({ model: { providerID: "opencode", id: "kokoro-82m" }, text: "Hola mundo", format: "wav" }) && mp3[0]?.format === "mp3" && !("language" in (mp3[0] ?? {})), JSON.stringify([wav[0], mp3[0]]))
}
{
  const f = fakes({ config: modelConfig({ model: "google/gemini-3.8-flash-lite-tts" }) })
  const { parts } = await readAll(createVoiceHandlers(speakDeps(f, { speech: () => replying([{ status: 200, bytes: new Uint8Array([1, 0, 2, 0]) }]) })), { text: "hola" })
  const fields = wavFields(decoded(String(parts[0]?.audio)))
  check("PCM → WAV: Google's raw PCM is wrapped as 24 kHz mono 16-bit", parts[0]?.mime === "audio/wav" && fields.riff === "RIFF" && fields.rate === 24000 && fields.channels === 1 && fields.bits === 16 && fields.dataSize === 4 && fields.length === 48, JSON.stringify(fields))
}
{
  const wav = wavWith(pcmFmt(16000), new Uint8Array([9, 0, 8, 0, 7, 0, 6, 0]))
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const { parts } = await readAll(createVoiceHandlers(speakDeps(f, { speech: () => replying([{ status: 200, bytes: wav }]) })), { text: "hola" })
  check("WAV passthrough: the provider's WAV is returned as it came", parts[0]?.mime === "audio/wav" && Buffer.from(String(parts[0]?.audio), "base64").equals(Buffer.from(wav)))
}
{
  const f = fakes({ config: modelConfig({ model: "google/gemini-3.8-flash-lite-tts" }) })
  const sent: SpeechBody[] = []
  const { speak, parts } = await readAll(createVoiceHandlers(speakDeps(f, { speech: () => replying([{ status: 200, bytes: new Uint8Array(4).fill(1) }], sent) })), { text: LONG })
  const joinedText = sent.map((body) => body.text).join(" ").replace(/\s+/g, " ")
  check("parts: long text is several requests, one per part, the whole text in order", sent.length > 1 && speak.parts === sent.length && joinedText === LONG.replace(/\s+/g, " "), `${sent.length} requests`)
  check("parts: every part is its own playable WAV", parts.length === sent.length && parts.every((p) => wavFields(decoded(String(p.audio))).dataSize === 4 && p.mime === "audio/wav"))
}
{
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 0, 0, 0, 0, 0, 0, 0])
  const wav = wavWith(pcmFmt(24000), new Uint8Array(4))
  let n = 0
  const mixed: SpeechPort = {
    async speak() {
      return { status: 200, bytes: n++ % 2 === 0 ? mp3 : wav }
    },
    async transcribe() {
      return null
    },
    async models() {
      return null
    },
  }
  const { parts } = await readAll(createVoiceHandlers(speakDeps(f, { speech: () => mixed })), { text: LONG })
  check("mixed formats: each part plays with its own MIME (no joining needed)", parts.length > 1 && parts[0]?.mime === "audio/mpeg" && parts[1]?.mime === "audio/wav", JSON.stringify(parts.slice(0, 2).map((p) => p.mime)))
}
{
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1])
  const { parts } = await readAll(createVoiceHandlers(speakDeps(f, { speech: () => replying([{ status: 200, bytes: mp3 }]) })), { text: "hola" })
  check("MP3 reply: kept as audio/mpeg", parts[0]?.mime === "audio/mpeg")
}
{
  // Consent: asked on the first read of a session; later reads of that session do not ask; another session does.
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const handlers = createVoiceHandlers(speakDeps(f, { speech: () => okSpeech() }))
  await handlers["voice.speak"]!({ text: "uno", sessionID: "ses_a", directory: "/p" })
  await handlers["voice.speak"]!({ text: "dos", sessionID: "ses_a", directory: "/p" })
  check("consent: a second read in the same session is not asked again", f.approvals === 1, `asked ${f.approvals} times`)
  await handlers["voice.speak"]!({ text: "tres", sessionID: "ses_b", directory: "/p" })
  check("consent: another session is asked", f.approvals === 2, `asked ${f.approvals} times`)
}
{
  // Consent is per session and speech model: the same session with another model asks again.
  let model = MODEL
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const handlers = createVoiceHandlers({ ...speakDeps(f, { speech: () => okSpeech() }), config: () => modelConfig({ model }) as never })
  await handlers["voice.speak"]!({ text: "uno", sessionID: "ses_m", directory: "/p" })
  await handlers["voice.speak"]!({ text: "dos", sessionID: "ses_m", directory: "/p" })
  check("consent model: same session and model is asked once", f.approvals === 1, `asked ${f.approvals} times`)
  model = "other/speech-model"
  await handlers["voice.speak"]!({ text: "tres", sessionID: "ses_m", directory: "/p" })
  check("consent model: a new speech model in the same session asks again", f.approvals === 2, `asked ${f.approvals} times`)
}
{
  // Consent asked per session is also what the approval text names: the model, and redacted text.
  const asked: Array<{ sessionID: string; purpose?: string; model?: string }> = []
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const deps = speakDeps(f, { speech: () => okSpeech() })
  const handlers = createVoiceHandlers({ ...deps, approve: async (request) => (asked.push({ sessionID: request.sessionID, purpose: request.purpose, model: request.model }), "once") })
  await handlers["voice.speak"]!({ text: "hola", sessionID: "ses_x", directory: "/p" })
  check("consent: asked as read-aloud, naming the model", asked[0]?.purpose === "read-aloud" && asked[0]?.model === MODEL && asked[0]?.sessionID === "ses_x", JSON.stringify(asked))
}
{
  // Prefetch: two asks for the same part share one generation.
  const sent: SpeechBody[] = []
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const handlers = createVoiceHandlers(speakDeps(f, { speech: () => okSpeech(sent) }))
  const speak = (await handlers["voice.speak"]!({ text: LONG })) as Reply
  const [first, second] = await Promise.all([handlers["voice.part"]!({ readID: speak.readID, index: 0 }), handlers["voice.part"]!({ readID: speak.readID, index: 0 })])
  check("store: a part asked twice while in flight is generated once (the server asks for nothing ahead)", sent.length === 1 && JSON.stringify(first) === JSON.stringify(second), `${sent.length} requests`)
  await handlers["voice.part"]!({ readID: speak.readID, index: 0 })
  check("store: a part is not kept once served (its audio is large): asked again, generated again", sent.length === 2, `${sent.length} requests`)
}
{
  // Store: TTL expiry frees the read.
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const handlers = createVoiceHandlers(speakDeps(f, { speech: () => okSpeech(), readTtlMs: 30 }))
  const speak = (await handlers["voice.speak"]!({ text: "Hola mundo." })) as Reply
  await new Promise((resolve) => setTimeout(resolve, 60))
  const late = (await handlers["voice.part"]!({ readID: speak.readID, index: 0 })) as Reply
  check("store: a read past its TTL is gone", late.code === "gone" && late.error === "the read has ended", JSON.stringify(late))
}
{
  // Store: the cap keeps the newest reads; the oldest is gone.
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const handlers = createVoiceHandlers(speakDeps(f, { speech: () => okSpeech() }))
  const ids: string[] = []
  for (let i = 0; i < 9; i++) ids.push(String(((await handlers["voice.speak"]!({ text: `Hola ${i}.`, sessionID: `ses_${i}` })) as Reply).readID))
  const oldest = (await handlers["voice.part"]!({ readID: ids[0], index: 0 })) as Reply
  const newest = (await handlers["voice.part"]!({ readID: ids[8], index: 0 })) as Reply
  check("store: the ninth read ends the oldest; the newest still plays", oldest.code === "gone" && newest.audio !== undefined, JSON.stringify(oldest))
}
{
  // Store: the last part frees the read.
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const handlers = createVoiceHandlers(speakDeps(f, { speech: () => okSpeech() }))
  const { speak, parts } = await readAll(handlers, { text: "Hola mundo." })
  const again = (await handlers["voice.part"]!({ readID: speak.readID, index: 0 })) as Reply
  check("store: the last part ends the read", parts.length === 1 && parts[0]?.audio !== undefined && again.code === "gone")
}
{
  // Store: voice.stop ends the read and aborts its request in flight.
  const signals: AbortSignal[] = []
  const hanging: SpeechPort = {
    async speak(_body, signal) {
      signals.push(signal)
      return new Promise(() => {})
    },
    async transcribe() {
      return null
    },
    async models() {
      return null
    },
  }
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const handlers = createVoiceHandlers(speakDeps(f, { speech: () => hanging }))
  const speak = (await handlers["voice.speak"]!({ text: "Hola mundo." })) as Reply
  const pending = handlers["voice.part"]!({ readID: speak.readID, index: 0 })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const stopped = (await handlers["voice.stop"]!({ readID: speak.readID })) as Reply
  check("stop: answers stopped true and the request in flight is aborted", stopped.stopped === true && signals[0]?.aborted === true)
  const part = (await pending) as Reply
  check("stop: the part asked before the stop answers an error, not audio", typeof part.error === "string" && part.audio === undefined)
  const late = (await handlers["voice.part"]!({ readID: speak.readID, index: 1 })) as Reply
  check("stop: a part asked after the stop is gone", late.code === "gone")
  check("stop: a second stop of the same read answers stopped false", ((await handlers["voice.stop"]!({ readID: speak.readID })) as Reply).stopped === false)
}
{
  // Cooldown: a limit with a known retry time keeps the model out of the next reads, with no request, until the time has passed.
  let now = 1_000_000
  const sent: SpeechBody[] = []
  const f = fakes({ config: modelConfig({ model: "google/gemini-3.8-flash-lite-tts" }) })
  const handlers = createVoiceHandlers({ ...speakDeps(f, { speech: () => replying([{ status: 429, bytes: jsonBytes(RATE_BODY) }], sent) }), now: () => now })
  const first = (await handlers["voice.speak"]!({ text: LONG })) as Reply
  const limited = (await handlers["voice.part"]!({ readID: first.readID, index: 0 })) as Reply
  check("cooldown: the part reply carries no retryMs (it is for the cooldown only)", limited.code === "rate-limit" && !("retryMs" in limited), JSON.stringify(limited))
  const again = (await handlers["voice.speak"]!({ text: LONG })) as Reply
  check("cooldown: the next read answers with the notice and sends nothing", again.code === "rate-limit" && String(again.error).startsWith("The speech model is rate-limited.") && sent.length === 1, JSON.stringify({ again, sent: sent.length }))
  now += 46_000
  const later = (await handlers["voice.speak"]!({ text: LONG })) as Reply
  check("cooldown: after the retry time the model is asked again", later.engine === "model" && typeof later.readID === "string", JSON.stringify(later))
}
{
  // A limit without a retry time sets no cooldown.
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  const handlers = createVoiceHandlers(speakDeps(f, { speech: () => replying([{ status: 429, bytes: jsonBytes(JSON.stringify({ reason: "rate_limit", message: "Too many requests." })) }]) }))
  const first = (await handlers["voice.speak"]!({ text: LONG })) as Reply
  await handlers["voice.part"]!({ readID: first.readID, index: 0 })
  const again = (await handlers["voice.speak"]!({ text: LONG })) as Reply
  check("no cooldown without a retry time: the next read asks the model", again.engine === "model", JSON.stringify(again))
}
{
  // No system voice: a config that still names one reads nothing here (the key is retired and dropped by the schema).
  const f = fakes({ config: voiceConfig({ tts: {} }) })
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "hola" })
  check("no model: never a text to speak aloud", !("text" in r))
}

// ===========================================================================
console.log("\n## Daemon voice lane: call routes only")

{
  check("route: unknown voice path → null", (await voiceRoute("POST", "/workbench/voice/nope", {})) === null)
  for (const retired of ["/workbench/voice/transcribe", "/workbench/voice/piper", "/workbench/voice/local-status"]) {
    check(`route: ${retired} no longer exists`, (await voiceRoute("POST", retired, {})) === null)
  }
  const offWb = await workbenchRoute("POST", "/workbench/voice/call/status", {})
  check("route: without workbench:true the voice lane answers 404", offWb?.status === 404)
  check("route: other workbench lanes keep their own paths", (await workbenchRoute("POST", "/workbench/embed/x", {})) === null)
}

// ===========================================================================
console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

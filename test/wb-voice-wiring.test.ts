/**
 * Voice wiring: the `voice.*` handlers (core/wb-voice-rpc.ts), the daemon route (daemon/voice.ts, daemon/routes.ts)
 * and the engine selection, with fakes for the daemon, the key store, the approval and fetch. No network, no
 * real keys, no real microphone.
 *
 * Run: bun test/wb-voice-wiring.test.ts
 */

import { createVoiceHandlers, type VoiceApprovalAnswer, type VoiceDeps, type VoiceTranscribeInput } from "../core/wb-voice-rpc.js"
import type { VoiceDaemonPort, VoiceDaemonReply, VoiceTranscribeRequest } from "../core/voice-client.js"
import { bytesToBase64 } from "../core/voice/engine.js"
import { pcmFmt, wavWith, type SpeechBody, type SpeechPort } from "../core/voice/speech.js"
import { isRemoteStt, sttEngineIdOf } from "../core/voice/select.js"
import { createVoiceRoute, voiceRoute } from "../daemon/voice.js"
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

// Test-only fakes. They are not real credentials.
const DG_KEY = "dg-test-key-123"
const OA_KEY = "sk-test-key-456"
const TRANSCRIPT = "TRANSCRIPT-SECRET"
const SECRETS = [DG_KEY, OA_KEY, TRANSCRIPT]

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

const sawSecret = (text: string): boolean => SECRETS.some((s) => text.includes(s))

interface Fakes {
  deps: VoiceDeps
  daemonCalls: VoiceTranscribeRequest[]
  approvals: number
  keyReads: number
}

/** A speech port that answers 200 with a few PCM bytes and lists no models. */
const okSpeech = (sent: SpeechBody[] = []): SpeechPort => ({
  async speak(body) {
    sent.push(body)
    return { status: 200, bytes: new Uint8Array([1, 0, 2, 0]) }
  },
  async models() {
    return null
  },
})

function fakes(opts: {
  config?: Record<string, unknown> | null
  keys?: Record<string, string>
  approval?: VoiceApprovalAnswer
  daemonReply?: VoiceDaemonReply
  speech?: SpeechPort
}): Fakes {
  const keys = opts.keys ?? { "dg-cred": DG_KEY, "oa-cred": OA_KEY }
  const daemonCalls: VoiceTranscribeRequest[] = []
  const state = { approvals: 0, keyReads: 0 }
  const daemon: VoiceDaemonPort = {
    async piperSpeak() {
      return { error: "unused", code: "unsupported" }
    },
    async transcribe(request) {
      daemonCalls.push(request)
      return opts.daemonReply ?? { text: TRANSCRIPT, lang: "es", ms: 5, engine: request.engine }
    },
    async localStatus() {
      return { state: "ready", bytes: 0, totalBytes: 0, message: "Local speech is ready." }
    },
  }
  const config = opts.config === undefined ? voiceConfig() : opts.config
  const deps: VoiceDeps = {
    config: () => config as ReturnType<VoiceDeps["config"]>,
    hasKey: (name) => name in keys,
    readKey: (name) => {
      state.keyReads++
      return keys[name]
    },
    approve: async () => {
      state.approvals++
      return opts.approval ?? "once"
    },
    daemon,
    redactor: () => (text: string) => text,
    speech: () => opts.speech ?? okSpeech(),
  }
  return {
    deps,
    daemonCalls,
    get approvals() {
      return state.approvals
    },
    get keyReads() {
      return state.keyReads
    },
  }
}

function voiceConfig(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    stt: { engine: "deepgram", lang: "auto", credential: "dg-cred" },
    tts: { engine: "system", rate: 0.85 },
    maxSeconds: 60,
    ...over,
  }
}

const transcribeOf = (f: Fakes, input: Partial<VoiceTranscribeInput> = {}) =>
  createVoiceHandlers(f.deps)["voice.transcribe"]!({ audio: ONE_SECOND_B64, rate: 16000, lang: "auto", sessionID: "ses_1", directory: "/p", ...input }) as Promise<Record<string, unknown>>

// ===========================================================================
console.log("\n## Engine selection from config")

check("select: deepgram → deepgram", sttEngineIdOf("deepgram") === "deepgram")
check("select: openai-realtime → openai (batch engine)", sttEngineIdOf("openai-realtime") === "openai")
check("select: none → no engine", sttEngineIdOf("none") === undefined)
check("select: local-whisper → local-whisper, not a remote engine", sttEngineIdOf("local-whisper") === "local-whisper" && isRemoteStt("local-whisper") === false)

{
  const f = fakes({ config: voiceConfig({ stt: { engine: "openai-realtime", lang: "auto", credential: "oa-cred" } }) })
  await transcribeOf(f)
  check("selection: openai-realtime sends engine openai to the daemon", f.daemonCalls[0]?.engine === "openai")
}
{
  const f = fakes({ config: voiceConfig({ stt: { engine: "none", lang: "auto" } }) })
  const r = await transcribeOf(f)
  check("selection: none → unsupported, no daemon call", r.code === "unsupported" && f.daemonCalls.length === 0)
}
{
  const f = fakes({ config: voiceConfig({ stt: { engine: "local-whisper", lang: "auto" } }), keys: {} })
  const r = await transcribeOf(f)
  check("local-whisper: goes to the daemon with no key, no approval, no key read", f.daemonCalls[0]?.engine === "local-whisper" && f.daemonCalls[0]?.key === undefined && f.approvals === 0 && f.keyReads === 0 && r.text === TRANSCRIPT)
}

// ===========================================================================
console.log("\n## voice.status shape")

{
  const f = fakes({ config: { enabled: false, stt: { engine: "deepgram", lang: "auto", credential: "dg-cred" }, tts: { engine: "system" }, maxSeconds: 60 } })
  const s = await createVoiceHandlers(f.deps)["voice.status"]!({})
  check(
    "status disabled: exact shape",
    JSON.stringify(s) === JSON.stringify({ enabled: false, stt: "none", tts: "none", ready: false, maxSeconds: 0, lang: "auto" }),
    JSON.stringify(s),
  )
}
{
  const f = fakes({ config: voiceConfig({ maxSeconds: 60 }) })
  const s = await createVoiceHandlers(f.deps)["voice.status"]!({})
  check("status enabled: keys and values", s.enabled === true && s.stt === "deepgram" && s.tts === "system" && s.lang === "auto", JSON.stringify(s))
  check("status enabled: ready when the key is stored", s.ready === true)
  check("status enabled: maxSeconds clamped to the daemon path (24)", s.maxSeconds === 24)
  check("status enabled: maxSeconds below the clamp kept", (await createVoiceHandlers(fakes({ config: voiceConfig({ maxSeconds: 10 }) }).deps)["voice.status"]!({})).maxSeconds === 10)
  check("status enabled: never returns a key", !sawSecret(JSON.stringify(s)))
}
{
  const f = fakes({ keys: {} })
  const s = await createVoiceHandlers(f.deps)["voice.status"]!({})
  check("status enabled, no key stored: ready false", s.ready === false && s.enabled === true)
}

// ===========================================================================
console.log("\n## voice.transcribe gates")

{
  const f = fakes({ config: voiceConfig({ enabled: false }) })
  const r = await transcribeOf(f)
  check("transcribe disabled → code disabled, no daemon call", r.code === "disabled" && f.daemonCalls.length === 0)
}
{
  const f = fakes({})
  const big = "A".repeat(1_100_000)
  const r = await transcribeOf(f, { audio: big })
  check("size cap: 1.1 M base64 chars → too-long, no approval, no daemon", r.code === "too-long" && f.approvals === 0 && f.daemonCalls.length === 0)
}
{
  const f = fakes({})
  const r = await transcribeOf(f, { audio: clipB64(25, 8000), rate: 8000 })
  check("cap: 25 s clip → too-long (daemon path carries 24 s)", r.code === "too-long" && f.daemonCalls.length === 0)
}
{
  const f = fakes({})
  const r = await transcribeOf(f, { audio: "not base64!" })
  check("bad base64 → unsupported", r.code === "unsupported" && f.daemonCalls.length === 0)
}
{
  const f = fakes({ keys: {} })
  const r = await transcribeOf(f)
  check("no key stored → no-key, no approval, no daemon", r.code === "no-key" && f.approvals === 0 && f.daemonCalls.length === 0)
}
{
  const f = fakes({ config: voiceConfig({ stt: { engine: "deepgram", lang: "auto" } }) })
  const r = await transcribeOf(f)
  check("no credential name in config → no-key", r.code === "no-key" && f.daemonCalls.length === 0)
}
{
  const f = fakes({ approval: "denied" })
  const r = await transcribeOf(f)
  check("approval denied → denied, key not read, no daemon", r.code === "denied" && f.keyReads === 0 && f.daemonCalls.length === 0)
}
{
  const f = fakes({ approval: "no-ui" })
  const r = await transcribeOf(f)
  check("no approval UI → no-ui, no daemon", r.code === "no-ui" && f.daemonCalls.length === 0)
}

// ===========================================================================
console.log("\n## voice.transcribe happy path, secrets and logs")

{
  const f = fakes({})
  const { result: r, lines } = await captureLogs(() => transcribeOf(f))
  check("happy: text returned from the daemon", r.text === TRANSCRIPT && r.engine === "deepgram" && r.lang === "es")
  check("happy: exactly one approval and one key read", f.approvals === 1 && f.keyReads === 1)
  check("happy: daemon gets the engine, clip and key", f.daemonCalls[0]?.engine === "deepgram" && f.daemonCalls[0]?.key === DG_KEY && f.daemonCalls[0]?.audio === ONE_SECOND_B64)
  check("happy: reply has no key", !sawSecret(JSON.stringify(r).replace(TRANSCRIPT, "")))
  check("happy: nothing logged with key or transcript", lines.every((line) => !sawSecret(line)), lines.join(" | "))
}
{
  const f = fakes({ daemonReply: { error: "Deepgram rejected the API key", code: "no-key" } })
  const { result: r, lines } = await captureLogs(() => transcribeOf(f))
  check("daemon error passes through as error + code", r.code === "no-key" && r.error === "Deepgram rejected the API key")
  check("daemon error path: nothing logged with key", lines.every((line) => !sawSecret(line)))
}
{
  const f = fakes({})
  const broken: VoiceDeps = {
    ...f.deps,
    daemon: {
      piperSpeak: async () => ({ error: "unused", code: "unsupported" }),
      transcribe: async () => {
        throw new Error(`boom ${DG_KEY} ${TRANSCRIPT}`)
      },
      localStatus: async () => ({ state: "unknown", bytes: 0, totalBytes: 0, message: "" }),
    },
  }
  const { result: r, lines } = await captureLogs(() => createVoiceHandlers(broken)["voice.transcribe"]!({ audio: ONE_SECOND_B64, rate: 16000 }) as Promise<Record<string, unknown>>)
  check("thrown daemon call → fixed provider text, no key or transcript", r.code === "provider" && !sawSecret(JSON.stringify(r)) && lines.every((l) => !sawSecret(l)))
}

// ===========================================================================
console.log("\n## voice.speak")

{
  const f = fakes({})
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "hola" })
  check("speak system voice: {audio:null, engine:system, text, lang, rate}", JSON.stringify(r) === JSON.stringify({ audio: null, engine: "system", text: "hola", lang: "es", rate: 0.85 }), JSON.stringify(r))
}
{
  const f = fakes({ config: voiceConfig({ tts: { engine: "system", rate: 1.2 } }) })
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "hola" })
  check("speak system voice: the reply carries the configured rate", r.rate === 1.2, JSON.stringify(r))
}
{
  const f = fakes({})
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "Antes\n```ts\nconst SECRET = 1\n```\nDespués" })
  check("speak system voice: code blocks skipped", r.engine === "system" && r.audio === null && !String(r.text).includes("SECRET") && String(r.text).includes("Antes"), JSON.stringify(r))
}
{
  const f = fakes({ config: voiceConfig({ tts: { engine: "none" } }) })
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "hola" })
  check("speak tts none: {audio:null, engine:none}", JSON.stringify(r) === JSON.stringify({ audio: null, engine: "none" }))
}
{
  const f = fakes({})
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "   " })
  check("speak empty text → unsupported", r.code === "unsupported")
}
{
  const f = fakes({ config: voiceConfig({ enabled: false }) })
  const r = await createVoiceHandlers(f.deps)["voice.speak"]!({ text: "hola" })
  check("speak disabled → disabled", r.code === "disabled")
}

// ===========================================================================
console.log("\n## voice.speak with a speech model (voice.tts.engine model): reads, parts, errors")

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
const modelConfig = (tts: Record<string, unknown>) => voiceConfig({ tts: { engine: "model", rate: 0.85, ...tts } })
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
  check("model speak: no model set → error, nothing sent", none.code === "no-model" && /No speech model is set/.test(String(none.error)) && none.engine === undefined && sent.length === 0, JSON.stringify(none))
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
  const explicit: SpeechBody[] = []
  const auto: SpeechBody[] = []
  const f = fakes({ config: modelConfig({ model: MODEL }) })
  await readAll(createVoiceHandlers(speakDeps(f, { speech: () => okSpeech(explicit) })), { text: "Hola mundo", lang: "es-ES" })
  await readAll(createVoiceHandlers(speakDeps(f, { speech: () => okSpeech(auto) })), { text: "Hola mundo", lang: "auto" })
  check("other provider body: format wav and the explicit language", JSON.stringify(explicit[0]) === JSON.stringify({ model: { providerID: "opencode", id: "kokoro-82m" }, text: "Hola mundo", format: "wav", language: "es" }), JSON.stringify(explicit[0]))
  check("other provider body: auto sends no language", auto[0]?.format === "wav" && auto[0]?.language === undefined && !("language" in (auto[0] ?? {})), JSON.stringify(auto[0]))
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
  check("store: a part asked twice while in flight is generated once (the model engine does not prefetch)", sent.length === 1 && JSON.stringify(first) === JSON.stringify(second), `${sent.length} requests`)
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

// ===========================================================================
console.log("\n## Daemon route")

{
  const r = await voiceRoute("POST", "/workbench/voice/nope", {})
  check("route: unknown voice path → null", r === null)
  check("route: GET on transcribe → null", (await voiceRoute("GET", "/workbench/voice/transcribe", {})) === null)
  const offWb = await workbenchRoute("POST", "/workbench/voice/transcribe", {})
  check("route: without workbench:true the voice lane answers 404", offWb?.status === 404)
  const viaWb = await workbenchRoute("POST", "/workbench/voice/transcribe", { workbench: true })
  check("route: workbenchRoute sends /workbench/voice/ to the voice lane", viaWb !== null && viaWb.status === 200)
  check("route: other workbench lanes keep their own paths", (await workbenchRoute("POST", "/workbench/embed/x", {})) === null)
}
{
  const r = await voiceRoute("POST", "/workbench/voice/transcribe", { engine: "deepgram", audio: ONE_SECOND_B64, rate: 16000 })
  check("route: missing key → no-key reply, status 200", r?.status === 200 && (r.body as Record<string, unknown>).code === "no-key")
}
{
  const r = await voiceRoute("POST", "/workbench/voice/transcribe", { engine: "whisper-xyz", key: DG_KEY, audio: ONE_SECOND_B64, rate: 16000 })
  check("route: unknown engine → unsupported", (r?.body as Record<string, unknown>)?.code === "unsupported")
  const local = await voiceRoute("POST", "/workbench/voice/transcribe", { engine: "local-whisper", audio: ONE_SECOND_B64, rate: 16000 })
  check("route: local-whisper without consent and no runtime → runtime-missing, no install", (local?.body as Record<string, unknown>)?.code === "runtime-missing")
}
{
  const r = await voiceRoute("POST", "/workbench/voice/transcribe", { engine: "deepgram", key: DG_KEY, audio: "A".repeat(1_100_000), rate: 16000 })
  check("route: oversize body → too-long", (r?.body as Record<string, unknown>)?.code === "too-long")
}
{
  const seen: Array<{ url: string; headers: Headers }> = []
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) })
    return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: TRANSCRIPT, languages: ["es"] }] }] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as unknown as typeof fetch
  const route = createVoiceRoute({ fetch: fetchFake })
  const { result: r, lines } = await captureLogs(() =>
    route("POST", "/workbench/voice/transcribe", { engine: "deepgram", key: DG_KEY, audio: ONE_SECOND_B64, rate: 16000, lang: "es" }),
  )
  const body = r?.body as Record<string, unknown>
  check("route deepgram: transcript returned", body.text === TRANSCRIPT && body.engine === "deepgram" && body.lang === "es")
  check("route deepgram: key sent as Token header to the provider", seen[0]?.headers.get("Authorization") === `Token ${DG_KEY}`)
  check("route deepgram: language hint sent", seen[0]?.url.includes("language=es") === true)
  check("route deepgram: reply and logs carry no key", !sawSecret(JSON.stringify(body).replace(TRANSCRIPT, "")) && lines.every((l) => !sawSecret(l)))
}
{
  const seen: Array<{ url: string; headers: Headers }> = []
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) })
    return new Response(JSON.stringify({ text: TRANSCRIPT }), { status: 200, headers: { "content-type": "application/json" } })
  }) as unknown as typeof fetch
  const r = await createVoiceRoute({ fetch: fetchFake })("POST", "/workbench/voice/transcribe", {
    engine: "openai",
    key: OA_KEY,
    audio: ONE_SECOND_B64,
    rate: 16000,
    lang: "auto",
  })
  check("route openai: Bearer key to the transcriptions endpoint", seen[0]?.url === "https://api.openai.com/v1/audio/transcriptions" && seen[0]?.headers.get("Authorization") === `Bearer ${OA_KEY}`)
  check("route openai: text returned", (r?.body as Record<string, unknown>).text === TRANSCRIPT)
}
{
  const fetchFake = (async () => {
    throw new TypeError(`connect failed with ${DG_KEY}`)
  }) as unknown as typeof fetch
  const { result: r, lines } = await captureLogs(() =>
    createVoiceRoute({ fetch: fetchFake })("POST", "/workbench/voice/transcribe", { engine: "deepgram", key: DG_KEY, audio: ONE_SECOND_B64, rate: 16000 }),
  )
  const body = r?.body as Record<string, unknown>
  check("route: transport failure → network, key not echoed", body.code === "network" && !sawSecret(JSON.stringify(body)) && lines.every((l) => !sawSecret(l)))
}

// ===========================================================================
console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

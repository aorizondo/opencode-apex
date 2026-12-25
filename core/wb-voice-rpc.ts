/**
 * `voice.*` methods of `apex-ui` (WORKBENCH.md §2, D11; V1 push-to-talk and read-aloud).
 *
 * apex ships no speech engine and holds no speech key. Dictation and read-aloud ask OpenCode's own server routes
 * (`generate/transcription`, `generate/speech`), which resolve the provider's base URL and key; the person picks the models
 * in the config (`voice.stt.model`, `voice.tts.model`, as `providerID/modelID`). A local server is an OpenCode provider.
 *
 *   - voice.status: config only: `{ enabled, stt, tts, ready, maxSeconds, lang }`, `stt` and `tts` the model refs or "none".
 *   - voice.transcribe: checks the clip, asks the person once per session and model (the audio leaves the machine), wraps
 *     the clip as WAV and posts it to the transcription route. Reply `{ text, lang?, ms, engine }`, or `{ error, code }` with
 *     fixed text (never what the provider said).
 *   - voice.speak: the text is cleaned of code blocks (core/voice/speakable.ts), redacted, and split into short parts
 *     (core/voice/speech.ts); the person allows read-aloud once per session and model (kept until the plugin reloads), and
 *     the reply is at once `{ engine: "model", readID, parts, lang }`. No text and no audio come back. Without
 *     `voice.tts.model` it is `{ audio: null, engine: "none" }`.
 *   - voice.part: `{ readID, index }` → `{ audio: b64, mime }`, one part through the speech route. A part asked again while it
 *     is generated shares that request. The last part frees the read.
 *   - voice.stream: `{ readID, container? }` → `{ url }`: the read as one live WAV at a one-time loopback URL for the window's player (core/voice/stream.ts),
 *     the parts joined and asked for ahead. Asked again after a pause it goes on where the playhead stopped. `voice.speak` offers it
 *     with `stream: "auto" | "on"` (voice.tts.stream) when the speech port can stream and the format can be joined.
 *   - voice.streamState: `{ readID, played?, end? }` → `{ state, part, frac, started, contacted, resume: { part, offset }, error?, code? }`: where
 *     the sound is, and where the part-by-part path (voice.part) goes on if the stream stopped (`played`: the player heard all it got; `end`: the stream ends, the read stays).
 *   - voice.stop: `{ readID }` frees a read and aborts its requests. A read also expires after READ_TTL_MS.
 *   - voice.models: the speech and transcription models OpenCode lists, `{ models: [{ ref: "providerID/modelID", name, kind }] }`.
 */

import { randomUUID } from "node:crypto"
import type { ApexConfig } from "./config.js"
import { getCredRedactor } from "./cred.js"
import type { CredUiPort } from "./cred-ui.js"
import { serverBytes, serverJson, serverStream } from "./ui-server.js"
import { VoiceError, assertPcm16, base64ToBytes, baseLang, bytesToBase64, pcm16ToWav } from "./voice/engine.js"
import { speakableText, tidyForSpeech, speechLangOf } from "./voice/speakable.js"
import {
  SPEECH_PATH,
  SPEECH_TIMEOUT_MS,
  TRANSCRIPTION_PATH,
  TRANSCRIPTION_TIMEOUT_MS,
  audioKindOf,
  joinSpeech,
  parseModelRef,
  speechBody,
  speechModelsOf,
  splitSpeechLinkedParts,
  SPEECH_MODEL_PART_OPTIONS,
  SPEECH_PART_MAX,
  splitSpeechParts,
  transcriptionBody,
  type AudioKind,
  type SpeechBody,
  type SpeechModelRef,
  type SpeechPort,
} from "./voice/speech.js"
import { Relay, StreamSession, type Broke } from "./voice/stream.js"
import type { EmptyInput, WbHandlers } from "./workbench-rpc.js"

/**
 * Longest clip the plugin RPC carries. The control server caps a request body at 1 MiB; base64 of 24 s of pcm16 at 16 kHz is
 * 1,024,000 characters. `voice.maxSeconds` above this is clamped (WORKBENCH.md §4 risk 3).
 */
export const RPC_MAX_SECONDS = 24
/** Largest base64 audio string the plugin accepts (about 24.4 s of 16 kHz pcm16). */
export const RPC_MAX_AUDIO_BASE64 = 1_040_000

export interface VoiceTranscribeInput {
  /** Base64 of PCM16 mono audio. */
  audio: string
  rate: number
  lang?: string
  /** The session the strip sits in: the approval form is shown there. */
  sessionID?: string
  /** Its workspace folder. */
  directory?: string
}

export interface VoiceSpeakInput {
  /** The text to read: the GUI takes it from the assistant reply. Code blocks are skipped here. */
  text?: string
  lang?: string
  voice?: string
  /** The session the reply is in: read-aloud is allowed once per session and model. */
  sessionID?: string
  directory?: string
}

export interface VoicePartInput {
  readID?: string
  index?: number
}

export interface VoiceStopInput {
  readID?: string
}

export interface VoiceStreamInput {
  readID?: string
  /** `voice.streamState`: the player heard everything it was given (it ended by itself). */
  played?: boolean
  /** `voice.stream`: the container the player takes: `caf` (ffplay: starts to sound sooner) or `wav` (default). */
  container?: string
  /** `voice.streamState`: the window goes on without the stream (part by part): the stream ends, the read stays. */
  end?: boolean
}

type VoiceConfig = ApexConfig["voice"]
type Reply = Record<string, unknown>

export interface VoiceApprovalRequest {
  readonly sessionID: string
  readonly directory: string
  /** The model (`providerID/modelID`) that receives the audio or the text (OpenCode holds its key). */
  readonly model: string
  readonly purpose: "dictation" | "read-aloud"
}

/** "once": the person allowed this session and model. "no-ui": nobody could be asked. Anything else is a refusal. */
export type VoiceApprovalAnswer = "once" | "denied" | "no-ui"

/** Everything the handlers touch outside their own module. Tests inject fakes; the default reads the live state. */
export interface VoiceDeps {
  readonly config: () => VoiceConfig | null | undefined
  readonly approve: (request: VoiceApprovalRequest) => Promise<VoiceApprovalAnswer>
  /** apex's redactor (core/cred.ts). Null when redaction is off: read-aloud is then refused. */
  readonly redactor: () => ((text: string) => string) | null
  /** The speech and transcription routes of the OpenCode server that serves a directory. */
  readonly speech: (directory: string) => SpeechPort
  /** Per-request timeout of the speech model. Default SPEECH_TIMEOUT_MS; tests shorten it. */
  readonly speechTimeoutMs?: number
  /** How long a read keeps its parts. Default READ_TTL_MS; tests shorten it. */
  readonly readTtlMs?: number
  /** The clock of the cooldown after a quota limit (ms). Default Date.now; tests move it. */
  readonly now?: () => number
  /** Seconds of audio left ahead of the playhead when the next part is asked for (streaming). Default 8; tests shorten it. */
  readonly streamLeadSeconds?: number
}

/** Longest text `voice.speak` accepts. */
const MAX_SPEAK_CHARS = 20_000
/** How long the person has to answer the approval form. */
const APPROVAL_MS = 60_000
/** How long a read keeps its parts for the GUI to fetch them. */
const READ_TTL_MS = 10 * 60_000
/** Most reads kept at once: the oldest one ends when a new one starts. */
const MAX_READS = 8

const fail = (code: string, error: string): Reply => ({ error, code })

/** A provider limit as a failure. `retryMs` (when the provider said when to retry) is for the cooldown and is dropped before the reply leaves. */
const limitFail = (limit: { code: string; notice: string; retryMs?: number }): Reply => ({ error: limit.notice, code: limit.code, ...(limit.retryMs === undefined ? {} : { retryMs: limit.retryMs }) })

/** The clip cap: the config value, clamped to what the plugin RPC carries. */
export function effectiveMaxSeconds(cfg: VoiceConfig): number {
  return Math.min(cfg.maxSeconds, RPC_MAX_SECONDS)
}

const DISABLED: Reply = { enabled: false, stt: "none", tts: "none", ready: false, maxSeconds: 0, lang: "auto" }

function enabledConfig(deps: VoiceDeps): VoiceConfig | undefined {
  const cfg = deps.config()
  return cfg?.enabled ? cfg : undefined
}

/** Why a voice model cannot be used. One line each; they never carry the text, the audio or a key. */
const NOTICE = {
  noSttModel: "Dictation is off: no dictation model is set (voice.stt.model).",
  badSttModel: "voice.stt.model must be providerID/modelID.",
  noModel: "No speech model is set (voice.tts.model).",
  badModel: "voice.tts.model must be providerID/modelID.",
  noRedaction: "apex redaction is off, so the speech model is not used.",
  unreachable: "OpenCode's speech route is not reachable.",
  timeout: "The speech model did not answer in time.",
  failed: "The speech model did not read the text.",
  noAudio: "The speech model returned no audio.",
  mixed: "The speech model returned audio that cannot be played.",
  sttUnreachable: "OpenCode's transcription route did not answer.",
  sttMissing: "OpenCode does not list the dictation model (voice.stt.model); check the provider and the model in OpenCode.",
  sttRefused: "The dictation model refused the request: its provider key is missing or wrong in OpenCode.",
  sttFailed: "The dictation model did not transcribe the clip.",
} as const

/** The state of one plugin instance: its reads, the consent given, and the models resting from a limit. */
interface ReadState {
  readonly reads: Map<string, Read>
  readonly consented: Set<string>
  /** Model ref → its limit with a known retry time. */
  readonly cooldown: Map<string, Cooldown>
  /** The loopback server of the streams. */
  readonly relay: Relay
  /** Models whose streaming attempt failed for good (answered 4xx or a format that cannot be joined): not streamed again until the plugin reloads. */
  readonly noStream: Set<string>
}

/** A model's limit with a known retry time: it is not asked again before `until` (in memory, per plugin instance). */
interface Cooldown {
  readonly until: number
  readonly code: string
  readonly notice: string
}

const clockOf = (deps: VoiceDeps): number => (deps.now ?? Date.now)()

/**
 * Consent: asked once per session and `consentKey` (a new model asks again). Undefined when allowed; otherwise the
 * refusal. Without a session ID there is nothing to remember, so it is asked each time.
 */
async function consentOf(deps: VoiceDeps, state: ReadState, sessionID: string, consentKey: string, request: VoiceApprovalRequest): Promise<Reply | undefined> {
  if (sessionID !== "" && state.consented.has(consentKey)) return undefined
  const answer = await deps.approve(request)
  const what = request.purpose === "dictation" ? "dictation" : "read-aloud"
  if (answer === "no-ui") return fail("no-ui", `nobody can approve the ${what} request right now`)
  if (answer !== "once") return fail("denied", `the person did not allow ${what}`)
  if (sessionID !== "") state.consented.add(consentKey)
  return undefined
}

// ============================================================================
// Dictation
// ============================================================================

/**
 * The status code and body of a failed OpenCode route as a fixed notice. A 429 (or a body that says rate limit) is a
 * limit; a quota or rate-limit message is never echoed.
 */
function sttFailure(status: number, body: unknown): Reply {
  if (status === 401 || status === 403) return fail("denied", NOTICE.sttRefused)
  if (status === 404) return fail("no-model", NOTICE.sttMissing)
  const reply = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}
  const limit = limitOf(status, reply)
  return limit ? fail(limit.code, limit.notice.replace("speech model", "dictation model")) : fail("provider", NOTICE.sttFailed)
}

async function transcribe(deps: VoiceDeps, state: ReadState, input: VoiceTranscribeInput | undefined): Promise<Reply> {
  const cfg = enabledConfig(deps)
  if (!cfg) return fail("disabled", "voice is off (voice.enabled)")
  if (!cfg.stt.model) return fail("unsupported", NOTICE.noSttModel)
  const model = parseModelRef(cfg.stt.model)
  if (!model) return fail("bad-model", NOTICE.badSttModel)

  const audio = input?.audio
  if (typeof audio !== "string") return fail("unsupported", "audio must be a base64 string")
  if (audio.length > RPC_MAX_AUDIO_BASE64) return fail("too-long", `audio clip is longer than ${effectiveMaxSeconds(cfg)} s`)
  let pcm16: Uint8Array
  try {
    pcm16 = base64ToBytes(audio)
  } catch {
    return fail("unsupported", "audio must be base64 pcm16")
  }
  try {
    assertPcm16(pcm16, input?.rate as number, effectiveMaxSeconds(cfg))
  } catch (err) {
    if (err instanceof VoiceError) return fail(err.code, err.message)
    throw err
  }

  // The audio leaves the machine for the model's provider: asked once per session and model, like read-aloud.
  const sessionID = input?.sessionID ?? ""
  const refused = await consentOf(deps, state, sessionID, `${sessionID}\u0000stt:${cfg.stt.model}`, { sessionID, directory: input?.directory ?? "", model: cfg.stt.model, purpose: "dictation" })
  if (refused) return refused

  // Only an explicit language is sent; `auto` (or unset) lets the model detect it.
  const language = baseLang(input?.lang ?? cfg.stt.lang)
  const body = transcriptionBody({ model, wavBase64: bytesToBase64(pcm16ToWav(pcm16, input?.rate as number)), ...(language ? { language } : {}), ...(cfg.stt.prompt ? { prompt: cfg.stt.prompt } : {}) })
  const started = clockOf(deps)
  let port: SpeechPort
  try {
    port = deps.speech(input?.directory ?? "")
  } catch {
    return fail("network", NOTICE.sttUnreachable)
  }
  const reply = await port.transcribe(body)
  if (reply === null) {
    console.warn(`[apex] dictation: OpenCode's transcription route did not answer (model ${cfg.stt.model})`)
    return fail("network", NOTICE.sttUnreachable)
  }
  if (reply.status < 200 || reply.status >= 300) {
    console.warn(`[apex] dictation: model ${cfg.stt.model} answered HTTP ${reply.status}`)
    return sttFailure(reply.status, reply.body)
  }
  const data = typeof reply.body === "object" && reply.body !== null ? (reply.body as { data?: unknown }).data : undefined
  const result = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {}
  if (typeof result.text !== "string") return fail("provider", NOTICE.sttFailed)
  const ms = Math.max(0, clockOf(deps) - started)
  return typeof result.language === "string" && result.language !== ""
    ? { text: result.text, lang: result.language, ms, engine: "model" }
    : { text: result.text, ms, engine: "model" }
}

// ============================================================================
// Read-aloud
// ============================================================================

type Piece = { bytes: Uint8Array; kind: AudioKind } | { notice: string; code?: string; retryMs?: number }

/**
 * One request through the speech route, with the per-request timeout and the read's stop signal. Logs the status
 * and the model ref only. A non-2xx body is parsed only for a quota or rate limit (its first 4 KB, see providerLimitOf),
 * and is never logged or echoed.
 */
async function speakPiece(port: SpeechPort, model: SpeechModelRef, ref: string, body: SpeechBody, timeoutMs: number, stop: AbortSignal): Promise<Piece> {
  const ctl = new AbortController()
  const onStop = (): void => ctl.abort()
  stop.addEventListener("abort", onStop)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      ctl.abort()
      resolve("timeout")
    }, timeoutMs)
  })
  try {
    const reply = await Promise.race([port.speak(body, ctl.signal), timeout])
    if (reply === "timeout") {
      console.warn(`[apex] read-aloud: speech model ${ref} timed out`)
      return { notice: NOTICE.timeout }
    }
    if (reply === null) {
      console.warn(`[apex] read-aloud: OpenCode's speech route is not reachable (model ${ref})`)
      return { notice: NOTICE.unreachable }
    }
    if (reply.status < 200 || reply.status >= 300) {
      console.warn(`[apex] read-aloud: speech model ${ref} answered HTTP ${reply.status}`)
      return providerLimitOf(reply.status, reply.bytes) ?? { notice: NOTICE.failed }
    }
    if (reply.bytes.byteLength === 0) return { notice: NOTICE.noAudio }
    return { bytes: reply.bytes, kind: audioKindOf(reply.bytes, model.providerID) }
  } catch {
    console.warn(`[apex] read-aloud: speech model ${ref} failed`)
    return { notice: NOTICE.failed }
  } finally {
    clearTimeout(timer)
    stop.removeEventListener("abort", onStop)
  }
}

/** Read cap of a provider's error body: enough for its JSON, never the whole reply. */
const PROVIDER_BODY_MAX = 4096
/** Codes of a provider's quota or rate-limit reply: the read ends on them. */
const LIMIT_CODES: ReadonlySet<string> = new Set(["quota", "rate-limit"])

/** The retry time in a provider message ("Please retry in 1h13m23.4s", "try again in 20s"), in seconds. Undefined when none or 0 s. */
function retrySeconds(message: string): number | undefined {
  const m = /(?:retry|try again) in (?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i.exec(message)
  if (!m) return undefined
  const total = Math.ceil(Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3]))
  return total === 0 ? undefined : total
}

/** A retry time in words. */
function retryIn(total: number | undefined): string | undefined {
  if (total === undefined) return undefined
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (hours > 0) return `${hours} h ${minutes} min`
  if (minutes > 0) return `${minutes} min`
  return `${total % 60} s`
}

/**
 * A provider's quota or rate limit in the error reply of an OpenCode route (the provider's JSON, or any body of a 429).
 * The notice is built from the retry time and the daily flag only: the provider's message can carry project IDs and
 * URLs, so it is never echoed. A 502 that is not a limit: undefined, and the caller keeps the generic notice.
 */
function limitOf(status: number, reply: Record<string, unknown>): { code: "quota" | "rate-limit"; notice: string; retryMs?: number } | undefined {
  const error = typeof reply.error === "object" && reply.error !== null ? (reply.error as Record<string, unknown>) : {}
  const limited = reply.reason === "rate_limit" || reply.status === 429 || error.code === "rate_limit_exceeded" || status === 429
  if (!limited) return undefined
  const message = typeof reply.message === "string" ? reply.message : typeof error.message === "string" ? error.message : ""
  const seconds = retrySeconds(message)
  const retry = retryIn(seconds)
  const when = retry ? ` Try again in ${retry}.` : ""
  const known = seconds === undefined ? {} : { retryMs: seconds * 1000 }
  if (/per day/i.test(message)) {
    const plan = /free tier/i.test(message) ? "free tier daily limit" : "daily limit"
    return { code: "quota", notice: `The speech model's quota is used up (${plan}).${when}`, ...known }
  }
  return { code: "rate-limit", notice: `The speech model is rate-limited.${when}`, ...known }
}

/** `limitOf` for the bytes of a speech reply: its first 4 KB, parsed only when it is JSON. */
function providerLimitOf(status: number, bytes: Uint8Array): { code: "quota" | "rate-limit"; notice: string; retryMs?: number } | undefined {
  let reply: Record<string, unknown> = {}
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, PROVIDER_BODY_MAX)))
    if (typeof body === "object" && body !== null) reply = body as Record<string, unknown>
  } catch {
    // Not JSON (HTML, text, or cut at the cap): only the 429 status makes it a limit.
  }
  return limitOf(status, reply)
}

/** What a read needs to ask the model for its parts. */
interface Run {
  readonly ref: string
  readonly model: SpeechModelRef
  readonly voice: string | undefined
  readonly instructions: string | undefined
  readonly format: string
  /** What the stream asks for: voice.tts.format, or `pcm` when it is unset (the audio that can be played while it is made). */
  readonly streamFormat: string
}

/** One read: the parts (fixed when it starts), and the requests in flight. */
interface Read {
  readonly directory: string
  readonly run: Run
  readonly lang: "es" | "en"
  readonly speed: number | undefined
  /** Speed per language (voice.tts.speeds): the read's language wins over `speed`. */
  readonly speeds: Readonly<Record<string, number>> | undefined
  readonly parts: readonly string[]
  /** Part index → its generation. Started once: a second ask for the same part shares it. */
  readonly made: Map<number, Promise<Reply>>
  readonly abort: AbortController
  timer?: ReturnType<typeof setTimeout>
  /** The live stream of this read, once the window asked for it. */
  stream?: StreamSession
  /** The quota or rate limit that ended the stream, for the window's notice. */
  limit?: Reply
}

function endRead(state: ReadState, readID: string): void {
  const read = state.reads.get(readID)
  if (!read) return
  clearTimeout(read.timer)
  read.abort.abort()
  if (read.stream) state.relay.drop(read.stream)
  state.reads.delete(readID)
}

type ReadFields = Omit<Read, "made" | "abort" | "timer">

function addRead(deps: VoiceDeps, state: ReadState, fields: ReadFields): string {
  while (state.reads.size >= MAX_READS) {
    const oldest = state.reads.keys().next().value
    if (oldest === undefined) break
    endRead(state, oldest)
  }
  const readID = randomUUID()
  const read: Read = { ...fields, made: new Map(), abort: new AbortController() }
  state.reads.set(readID, read)
  keepRead(deps, state, readID, read)
  return readID
}

/** The read expires READ_TTL_MS after its last use (each part asked for), so a long reply is not cut half way. */
function keepRead(deps: VoiceDeps, state: ReadState, readID: string, read: Read): void {
  clearTimeout(read.timer)
  read.timer = setTimeout(() => endRead(state, readID), deps.readTtlMs ?? READ_TTL_MS)
  read.timer.unref()
}

/** The voice of a read: the one the call names, then voice.tts.voices for its language, then voice.tts.voice. */
function voiceOf(cfg: VoiceConfig, input: VoiceSpeakInput | undefined, lang: "es" | "en"): string | undefined {
  return input?.voice || cfg.tts.voices?.[lang] || cfg.tts.voice
}

/** The limit the model is resting from, or undefined once its retry time has passed. */
function coolingOf(deps: VoiceDeps, state: ReadState, model: string): Cooldown | undefined {
  const entry = state.cooldown.get(model)
  if (entry && entry.until <= clockOf(deps)) {
    state.cooldown.delete(model)
    return undefined
  }
  return entry
}

async function speak(deps: VoiceDeps, state: ReadState, input: VoiceSpeakInput | undefined): Promise<Reply> {
  const cfg = enabledConfig(deps)
  if (!cfg) return fail("disabled", "voice is off (voice.enabled)")
  const ref = cfg.tts.model
  if (!ref) return { audio: null, engine: "none" }
  const raw = typeof input?.text === "string" ? input.text.trim() : ""
  if (!raw) return fail("unsupported", "text is required")
  if (raw.length > MAX_SPEAK_CHARS) return fail("too-long", `text is longer than ${MAX_SPEAK_CHARS} characters`)
  const spoken = speakableText(raw)
  if (!spoken) return fail("unsupported", "nothing to read outside code blocks")
  // `lang` picks the voice: an explicit es/en wins, `auto` asks the text (core/voice/speakable.ts).
  const lang = speechLangOf(input?.lang, spoken)

  const model = parseModelRef(ref)
  if (!model) return fail("bad-model", NOTICE.badModel)
  // A limit with a known retry time keeps the model out of the next reads until then: no request is made.
  const resting = coolingOf(deps, state, ref)
  if (resting) return fail(resting.code, resting.notice)
  // Redaction runs before the text leaves the machine. Without apex's redactor, the speech model is not used.
  const redact = deps.redactor()
  if (!redact) return fail("no-redaction", NOTICE.noRedaction)
  // Asked once per session and speech model: a new model asks again. Without a session ID it is asked each time.
  const sessionID = input?.sessionID ?? ""
  const directory = input?.directory ?? ""
  const refused = await consentOf(deps, state, sessionID, `${sessionID}\u0000${ref}`, { sessionID, directory, model: ref, purpose: "read-aloud" })
  if (refused) return refused

  const text = tidyForSpeech(redact(spoken), lang)
  const parts = cfg.tts.linked ? splitSpeechLinkedParts(text, () => lang).map((part) => part.text) : splitSpeechParts(text, SPEECH_PART_MAX, SPEECH_MODEL_PART_OPTIONS)
  if (parts.length === 0) return fail("unsupported", "nothing to read after redaction")
  const readID = addRead(deps, state, {
    directory,
    run: { ref, model, voice: voiceOf(cfg, input, lang), instructions: cfg.tts.instructions, format: cfg.tts.format ?? "wav", streamFormat: cfg.tts.format ?? "pcm" },
    lang,
    speed: cfg.tts.speed,
    speeds: cfg.tts.speeds,
    parts,
  })
  return { engine: "model", readID, parts: parts.length, lang, ...(streamOffer(deps, state, cfg, ref, directory) ? { stream: cfg.tts.stream ?? "auto" } : {}) }
}

/** Streaming is offered when it is not turned off, the speech port can stream, the format can be joined (PCM or WAV) and the model did not refuse it before. */
function streamOffer(deps: VoiceDeps, state: ReadState, cfg: VoiceConfig, ref: string, directory: string): boolean {
  if (cfg.tts.stream === "off" || state.noStream.has(ref) || !["pcm", "wav", undefined].includes(cfg.tts.format)) return false
  try {
    return typeof deps.speech(directory).stream === "function"
  } catch {
    return false
  }
}

/** The speed of a read: voice.tts.speeds for its language, then voice.tts.speed. Undefined: no speed is sent. */
function speedOf(read: Read): number | undefined {
  return read.speeds?.[read.lang] ?? read.speed
}

/** One part through the speech route: `{ audio, mime }`, or `{ error, code }` with the reason. */
async function generatePart(deps: VoiceDeps, read: Read, index: number): Promise<Reply> {
  const { run } = read
  let port: SpeechPort
  try {
    port = deps.speech(read.directory)
  } catch {
    return fail("provider", NOTICE.unreachable)
  }
  const body = speechBody({ model: run.model, text: read.parts[index] ?? "", voice: run.voice, speed: speedOf(read), instructions: run.instructions, format: run.format })
  const out = await speakPiece(port, run.model, run.ref, body, deps.speechTimeoutMs ?? SPEECH_TIMEOUT_MS, read.abort.signal)
  if ("notice" in out) return limitFail({ code: out.code ?? "provider", notice: out.notice, ...(out.retryMs === undefined ? {} : { retryMs: out.retryMs }) })
  // One part is one file: WAV, MP3 and Ogg pass through, raw PCM is wrapped (core/voice/speech.ts).
  const joined = joinSpeech([out])
  if (!joined) return fail("provider", NOTICE.mixed)
  return { audio: bytesToBase64(joined.bytes), mime: joined.mime }
}

async function part(deps: VoiceDeps, state: ReadState, input: VoicePartInput | undefined): Promise<Reply> {
  const readID = input?.readID ?? ""
  const read = state.reads.get(readID)
  if (!read) return fail("gone", "the read has ended")
  keepRead(deps, state, readID, read)
  const index = input?.index ?? -1
  if (!Number.isInteger(index) || index < 0 || index >= read.parts.length) return fail("unsupported", "no such part of this read")
  // The GUI asks for part i+1 while part i plays (gui/voice.ts), so the next part is generated meanwhile; the server asks for
  // nothing ahead on its own (a free quota is small). Parts before the previous one are dropped: they are not asked for again.
  let made = read.made.get(index)
  if (!made) {
    made = generatePart(deps, read, index)
    read.made.set(index, made)
  }
  for (const done of read.made.keys()) if (done < index - 1) read.made.delete(done)
  const reply = await made
  // A part is not kept once it is answered (its audio is large) or failed: asking again generates it again.
  // Requests that asked while it was generated already share this reply.
  if (read.made.get(index) === made) read.made.delete(index)
  // The last part is the end of the read: nothing else is asked for it.
  if (index === read.parts.length - 1) endRead(state, readID)
  // A provider's quota or rate limit ends the read too: the GUI shows its notice and asks for no more parts.
  if (LIMIT_CODES.has(String(reply.code))) {
    endRead(state, readID)
    // With a known retry time the model rests: the next read says so at once, without a request.
    if (typeof reply.retryMs === "number") state.cooldown.set(read.run.ref, { until: clockOf(deps) + reply.retryMs, code: String(reply.code), notice: String(reply.error) })
  }
  // `retryMs` is for the cooldown: it does not leave.
  const { retryMs: _retry, ...plain } = reply
  return plain
}

/** A stream that stopped before its last part: what the old path needs, and what is remembered about the model. */
function streamBroke(deps: VoiceDeps, state: ReadState, read: Read, broke: Broke): void {
  const { run } = read
  if (broke.reason === "http") {
    console.warn(`[apex] read-aloud: speech model ${run.ref} answered HTTP ${broke.status} (stream)`)
    const limit = providerLimitOf(broke.status ?? 0, broke.body ?? new Uint8Array(0))
    if (limit) {
      read.limit = limitFail(limit)
      if (limit.retryMs !== undefined) state.cooldown.set(run.ref, { until: clockOf(deps) + limit.retryMs, code: limit.code, notice: limit.notice })
    } else if ([400, 404, 415, 422].includes(broke.status ?? 0)) state.noStream.add(run.ref)
  } else if (broke.reason === "format" && broke.clip) {
    // The reply is a whole clip of a kind that cannot be joined: it is the part, kept for voice.part (no second request).
    state.noStream.add(run.ref)
    const joined = joinSpeech([{ bytes: broke.clip, kind: audioKindOf(broke.clip, run.model.providerID) }])
    read.made.set(broke.part, Promise.resolve(joined ? { audio: bytesToBase64(joined.bytes), mime: joined.mime } : fail("provider", NOTICE.mixed)))
  } else console.warn(`[apex] read-aloud: speech model ${run.ref} stream stopped (${broke.reason})`)
}

/** The read as one live stream: the URL for the window's player. Asked again after a pause, it goes on where the playhead stopped. */
async function openStream(deps: VoiceDeps, state: ReadState, input: VoiceStreamInput | undefined): Promise<Reply> {
  const readID = input?.readID ?? ""
  const read = state.reads.get(readID)
  if (!read) return fail("gone", "the read has ended")
  keepRead(deps, state, readID, read)
  let from = 0
  if (!read.stream) {
    let port: SpeechPort
    try {
      port = deps.speech(read.directory)
    } catch {
      return fail("provider", NOTICE.unreachable)
    }
    if (!port.stream) return fail("unsupported", "streaming is not available")
    const { run } = read
    const open = port.stream.bind(port)
    read.stream = new StreamSession({
      parts: read.parts.length,
      providerID: run.model.providerID,
      signal: read.abort.signal,
      idleMs: deps.speechTimeoutMs ?? SPEECH_TIMEOUT_MS,
      ...(deps.streamLeadSeconds === undefined ? {} : { leadSeconds: deps.streamLeadSeconds }),
      open: (index, signal) => open(speechBody({ model: run.model, text: read.parts[index] ?? "", voice: run.voice, speed: speedOf(read), instructions: run.instructions, format: run.streamFormat }), signal),
      onBroke: (broke) => streamBroke(deps, state, read, broke),
    })
  } else {
    const back = read.stream.resumeByte()
    if (back === undefined) return fail("unsupported", "the stream cannot go back that far")
    from = back
  }
  return { url: await state.relay.issue(read.stream, from, input?.container === "caf" ? "caf" : "wav") }
}

async function streamState(deps: VoiceDeps, state: ReadState, input: VoiceStreamInput | undefined): Promise<Reply> {
  const readID = input?.readID ?? ""
  const read = state.reads.get(readID)
  const session = read?.stream
  if (!read || !session) return fail("gone", "the read has no stream")
  keepRead(deps, state, readID, read)
  const reply: Reply = { state: session.state, part: session.where().part, frac: session.fraction(), started: session.started, contacted: session.contacted, resume: session.resume(input?.played === true) }
  if (session.broke && read.limit) Object.assign(reply, read.limit)
  if (input?.end) {
    state.relay.drop(session)
    read.stream = undefined
  }
  return reply
}

function stop(state: ReadState, input: VoiceStopInput | undefined): Reply {
  const readID = input?.readID ?? ""
  const stopped = state.reads.has(readID)
  endRead(state, readID)
  return { stopped }
}

/** Handler map over the given deps. `voiceHandlers()` is this with the live deps. */
export function createVoiceHandlers(deps: VoiceDeps): WbHandlers {
  const state: ReadState = { reads: new Map(), consented: new Set(), cooldown: new Map(), relay: new Relay(), noStream: new Set() }
  return {
    "voice.status": async (_input: EmptyInput) => {
      const cfg = enabledConfig(deps)
      if (!cfg) return { ...DISABLED }
      const stt = cfg.stt.model ?? "none"
      return { enabled: true, stt, tts: cfg.tts.model ?? "none", ready: cfg.stt.model !== undefined && parseModelRef(cfg.stt.model) !== undefined, maxSeconds: effectiveMaxSeconds(cfg), lang: cfg.stt.lang }
    },
    "voice.transcribe": async (input: VoiceTranscribeInput) => {
      try {
        return await transcribe(deps, state, input)
      } catch {
        // Fixed text: the cause may carry a transcript.
        return fail("provider", "dictation failed")
      }
    },
    "voice.speak": async (input: VoiceSpeakInput) => {
      try {
        return await speak(deps, state, input)
      } catch {
        // Fixed text: the cause may carry the text.
        return fail("provider", "read-aloud failed")
      }
    },
    "voice.part": async (input: VoicePartInput) => {
      try {
        return await part(deps, state, input)
      } catch {
        return fail("provider", "read-aloud part failed")
      }
    },
    "voice.stream": async (input: VoiceStreamInput) => {
      try {
        return await openStream(deps, state, input)
      } catch {
        return fail("provider", "read-aloud stream failed")
      }
    },
    "voice.streamState": async (input: VoiceStreamInput) => {
      try {
        return await streamState(deps, state, input)
      } catch {
        return fail("provider", "read-aloud stream failed")
      }
    },
    "voice.stop": async (input: VoiceStopInput) => stop(state, input),
    // The voice models OpenCode lists, for choosing voice.stt.model and voice.tts.model. Not gated by voice.enabled: the list is
    // what the person sets up before turning voice on. `{ models: [{ ref, name, kind }] }`, or `{ error, code }`.
    "voice.models": async (input: { directory?: string } | undefined) => {
      const listed = await deps.speech(typeof input?.directory === "string" ? input.directory : "").models().catch(() => null)
      if (listed === null) return fail("provider", "OpenCode did not list the voice models")
      return { models: speechModelsOf(listed) }
    },
  }
}

// ============================================================================
// Live deps
// ============================================================================

let approvalPort: CredUiPort | undefined

/** Wires the credential UI port that asks the person to allow dictation and read-aloud. Without it, both refuse (`no-ui`). */
export function setVoiceApproval(ui: CredUiPort | undefined): void {
  approvalPort = ui
}

async function askApproval(request: VoiceApprovalRequest): Promise<VoiceApprovalAnswer> {
  if (!approvalPort) return "no-ui"
  const dictation = request.purpose === "dictation"
  try {
    const answer = await approvalPort.askApproval({
      sessionID: request.sessionID,
      directory: request.directory,
      title: dictation ? "Allow dictation in this session" : "Allow read-aloud in this session",
      description: dictation
        ? `Send the voice clips you dictate in this session to the dictation model ${request.model} (OpenCode holds its key). Asked once per session.`
        : `Send the text of this session's replies, redacted, to the speech model ${request.model} (OpenCode holds its key). Asked once per session.`,
      options: [
        { id: "deny", label: "Deny" },
        { id: "once", label: "Allow this session" },
      ],
      timeoutMs: APPROVAL_MS,
    })
    if (answer.status !== "answered") return answer.reason === "no-ui" ? "no-ui" : "denied"
    return answer.option === "once" ? "once" : "denied"
  } catch {
    return "no-ui"
  }
}

/** The voice handlers of one plugin instance: `config` is that instance's `voice` block (unset: defaults). */
export function defaultVoiceDeps(config: () => VoiceConfig | null | undefined = () => undefined): VoiceDeps {
  return {
    config,
    approve: askApproval,
    redactor: () => getCredRedactor(),
    speech: livePort,
  }
}

/**
 * The voice routes of the OpenCode server that serves `directory`: the speech POST (binary reply, the audio's bytes), the
 * transcription POST (JSON reply) and the model list. All use apex's own server address and password (core/ui-server.ts); the
 * provider key stays in OpenCode. Unreachable server: null.
 */
function livePort(directory: string): SpeechPort {
  const bytes = serverBytes(directory)
  const json = serverJson(directory)
  const slowJson = serverJson(directory, TRANSCRIPTION_TIMEOUT_MS)
  const streamed = serverStream(directory)
  return {
    async speak(body, signal) {
      return bytes(SPEECH_PATH, body, signal)
    },
    async stream(body, signal) {
      return streamed(SPEECH_PATH, body, signal)
    },
    async transcribe(body) {
      return slowJson("POST", TRANSCRIPTION_PATH, body)
    },
    async models() {
      const reply = await json("GET", "/api/model?types=speech&types=transcription")
      return reply && reply.status < 300 ? reply.body : null
    },
  }
}

export function voiceHandlers(config?: () => VoiceConfig | null | undefined): WbHandlers {
  return createVoiceHandlers(defaultVoiceDeps(config))
}

/**
 * `voice.*` methods of `apex-ui` (WORKBENCH.md §2, D11; V1 push-to-talk and read-aloud).
 *
 *   - voice.status: config only, plus the local speech install state from the daemon when local-whisper is chosen
 *     (no install, no download). The strip reads it to decide what to draw.
 *   - voice.transcribe: checks the clip, then asks the person once per clip (the provider key is used in an
 *     outbound POST, so it is a proxy-write class approval: asked on every use, standing rule), reads the key from
 *     the apex credential store, and hands clip + key + engine name to the daemon (daemon/voice.ts). The key never
 *     goes back in a reply and is never logged. Errors are `{ error, code }` with fixed text.
 *   - voice.speak: the text is cleaned of code blocks (core/voice/speakable.ts). System voice (default): the GUI
 *     speaks the cleaned text it gets back, `{ audio: null, engine: "system", text, lang, rate }`. Model (opt-in,
 *     voice.tts.engine "model"): the text is redacted and split into short parts (core/voice/speech.ts); the person
 *     allows read-aloud once per session (kept until the plugin reloads), and the reply is at once
 *     `{ engine: "model", readID, parts, lang }`. No text and no audio come back. A model failure is `{ error, code }`:
 *     nothing falls back to the system voice. apex never holds the speech key: OpenCode resolves it.
 *     Openai (voice.tts.engine "openai"): the same consent, redaction and parts; apex posts each part to the server of
 *     voice.tts.openai.url itself (core/voice/openai-speech.ts), with the key of its credential. Reply: `{ engine: "openai", readID, parts, lang }`.
 *     Piper (voice.tts.engine "piper"): local; the daemon owns its process (daemon/piper.ts). No consent, no redaction.
 *     Reply: `{ engine: "piper", readID, parts, lang }`. Fallback (voice.tts.fallback): see generatePart/advance; a
 *     reply may carry `notice` (said once per read).
 *   - voice.part: `{ readID, index }` → `{ audio: b64, mime }`, one part through the speech route, or, after a fallback to
 *     the system voice, `{ audio: null, engine: "system", text, lang, rate }` for the window to speak. A part asked again
 *     while it is generated shares that request. The last part frees the read.
 *   - voice.stop: `{ readID }` frees a read and aborts its requests. A read also expires after READ_TTL_MS.
 *   - voice.models: the speech models OpenCode lists, `{ models: [{ ref: "providerID/modelID", name }] }`.
 */

import { randomUUID } from "node:crypto"
import type { ApexConfig } from "./config.js"
import { getActiveCredStore, getCredRedactor } from "./cred.js"
import type { CredUiPort } from "./cred-ui.js"
import { serverBytes, serverJson } from "./ui-server.js"
import { voiceDaemonPort, type VoiceDaemonPort, type VoiceDaemonReply, type VoiceLocalStatus } from "./voice-client.js"
import { respellSpanish } from "./voice/respell.js"
import { PIPER_NOTICE, piperVoiceInvalid, piperVoicePaths } from "./voice/piper.js"
import { VoiceError, assertPcm16, base64ToBytes, baseLang, bytesToBase64 } from "./voice/engine.js"
import { guessSpeechLang, speakableText, tidyForSpeech, speechLangOf } from "./voice/speakable.js"
import {
  SPEECH_PATH,
  SPEECH_TIMEOUT_MS,
  audioKindOf,
  joinSpeech,
  parseModelRef,
  speechBody,
  speechModelsOf,
  splitSpeechLangParts,
  splitSpeechLinkedParts,
  SPEECH_MODEL_PART_OPTIONS,
  SPEECH_PART_MAX,
  splitSpeechParts,
  type AudioKind,
  type SpeechBody,
  type SpeechModelRef,
  type SpeechPort,
} from "./voice/speech.js"
import { devEndpointOf, openAiSpeak, phonemesOf, repairWavSizes, speechTargetOf, type OpenAiPhonemesBody, type OpenAiSpeechBody, type OpenAiSpeechReply } from "./voice/openai-speech.js"
import { chunkIpa, englishIpaOf, englishRuns, IpaCache, ipaClean, kokoroIpa, needsPhonemes, seseoIpa, spokenRun, speakableSlashes, splitPhonemeReply } from "./voice/code-switch.js"
import { RPC_MAX_AUDIO_BASE64, RPC_MAX_SECONDS, isRemoteStt, sttEngineIdOf, type RemoteSttId } from "./voice/select.js"
import { APEX_VERSION } from "./version.js"
import type { EmptyInput, WbHandlers } from "./workbench-rpc.js"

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
  /** The session the reply is in: read-aloud is allowed once per session (remote engines only). */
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

type VoiceConfig = ApexConfig["voice"]
type Reply = Record<string, unknown>

export interface VoiceApprovalRequest {
  readonly sessionID: string
  readonly directory: string
  /** The apex credential of a remote dictation engine. Absent for the speech model (OpenCode holds its key). */
  readonly credential?: string
  readonly engine: RemoteSttId | "model" | "speech-openai"
  /** The speech model (`providerID/modelID`) of a read-aloud. */
  readonly model?: string
  /** The origin of the speech server of an openai read-aloud (never its path or credentials). */
  readonly server?: string
  /** What the call is for. Missing means dictation. */
  readonly purpose?: "dictation" | "read-aloud"
}

/** "once": the person allowed this clip (or, for read-aloud, this session). "no-ui": nobody could be asked. Anything else is a refusal. */
export type VoiceApprovalAnswer = "once" | "denied" | "no-ui"

/** Everything the handlers touch outside their own module. Tests inject fakes; the default reads the live state. */
export interface VoiceDeps {
  readonly config: () => VoiceConfig | null | undefined
  readonly hasKey: (credential: string) => boolean
  /** Called only after the person allowed the clip. Never logged, never returned. */
  readonly readKey: (credential: string) => string | undefined
  readonly approve: (request: VoiceApprovalRequest) => Promise<VoiceApprovalAnswer>
  readonly daemon: VoiceDaemonPort
  /** apex's redactor (core/cred.ts). Null when redaction is off: remote read-aloud is then refused. */
  readonly redactor: () => ((text: string) => string) | null
  /** The speech routes of the OpenCode server that serves a directory (read-aloud with a speech model). */
  readonly speech: (directory: string) => SpeechPort
  /** Per-request timeout of the speech model. Default SPEECH_TIMEOUT_MS; tests shorten it. */
  readonly speechTimeoutMs?: number
  /** How long a read keeps its parts. Default READ_TTL_MS; tests shorten it. */
  readonly readTtlMs?: number
  /** The fetch of the openai engine (voice.tts.engine "openai"). Default: the global fetch; tests fake it. */
  readonly speechFetch?: typeof fetch
  /** The clock of the engines' cooldown after a quota limit (ms). Default Date.now; tests move it. */
  readonly now?: () => number
}

/** Longest text `voice.speak` accepts. */
const MAX_SPEAK_CHARS = 20_000
/** How long the person has to answer the approval form. */
const APPROVAL_MS = 60_000
/** How long a model read keeps its parts for the GUI to fetch them. */
const READ_TTL_MS = 10 * 60_000
/** Most reads kept at once: the oldest one ends when a new one starts. */
const MAX_READS = 8

const fail = (code: string, error: string): Reply => ({ error, code })

/** A provider limit as a failure. `retryMs` (when the provider said when to retry) is for the engine's cooldown and is dropped before the reply leaves. */
const limitFail = (limit: { code: string; notice: string; retryMs?: number }): Reply => ({ error: limit.notice, code: limit.code, ...(limit.retryMs === undefined ? {} : { retryMs: limit.retryMs }) })

/** The clip cap: the config value, clamped to what the daemon path carries (core/voice/select.ts). */
export function effectiveMaxSeconds(cfg: VoiceConfig): number {
  return Math.min(cfg.maxSeconds, RPC_MAX_SECONDS)
}

const DISABLED: Reply = { enabled: false, stt: "none", tts: "none", ready: false, maxSeconds: 0, lang: "auto" }
const UNKNOWN_LOCAL: VoiceLocalStatus = { state: "unknown", bytes: 0, totalBytes: 0, message: "Local speech status is not available." }

function enabledConfig(deps: VoiceDeps): VoiceConfig | undefined {
  const cfg = deps.config()
  return cfg?.enabled ? cfg : undefined
}

async function transcribe(deps: VoiceDeps, input: VoiceTranscribeInput | undefined): Promise<Reply> {
  const cfg = enabledConfig(deps)
  if (!cfg) return fail("disabled", "voice is off (voice.enabled)")
  if (cfg.stt.engine === "none") return fail("unsupported", "dictation is off (voice.stt.engine)")
  const engine = sttEngineIdOf(cfg.stt.engine)
  if (!engine) return fail("unsupported", "this speech engine is not available in this build")
  // Local speech sends nothing out: no credential, no approval. Its consent is the install, sent by core/voice-client.ts.
  const credential = engine === "local-whisper" ? undefined : cfg.stt.credential
  if (engine !== "local-whisper" && !credential) return fail("no-key", "no credential is set for dictation (voice.stt.credential)")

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

  const lang = input?.lang ?? cfg.stt.lang
  const rate = input?.rate as number
  if (engine === "local-whisper") return replyOf(await deps.daemon.transcribe({ engine, lang, rate, audio }))

  if (!deps.hasKey(credential as string)) return fail("no-key", "the dictation credential is not stored in apex")
  const answer = await deps.approve({ sessionID: input?.sessionID ?? "", directory: input?.directory ?? "", credential: credential as string, engine })
  if (answer === "no-ui") return fail("no-ui", "nobody can approve the dictation request right now")
  if (answer !== "once") return fail("denied", "the person did not allow this clip")

  const key = deps.readKey(credential as string)
  if (!key) return fail("no-key", "the dictation credential has no value in apex")
  return replyOf(await deps.daemon.transcribe({ engine, lang, rate, audio, key }))
}

function replyOf(reply: VoiceDaemonReply): Reply {
  if ("error" in reply) return fail(reply.code, reply.error)
  return reply.lang === undefined
    ? { text: reply.text, ms: reply.ms, engine: reply.engine }
    : { text: reply.text, lang: reply.lang, ms: reply.ms, engine: reply.engine }
}

async function speak(deps: VoiceDeps, state: ReadState, input: VoiceSpeakInput | undefined): Promise<Reply> {
  const cfg = enabledConfig(deps)
  if (!cfg) return fail("disabled", "voice is off (voice.enabled)")
  if (cfg.tts.engine === "none") return { audio: null, engine: "none" }
  const raw = typeof input?.text === "string" ? input.text.trim() : ""
  if (!raw) return fail("unsupported", "text is required")
  if (raw.length > MAX_SPEAK_CHARS) return fail("too-long", `text is longer than ${MAX_SPEAK_CHARS} characters`)
  const spoken = speakableText(raw)
  if (!spoken) return fail("unsupported", "nothing to read outside code blocks")
  // `lang` picks the voice: an explicit es/en wins, `auto` asks the text (core/voice/speakable.ts).
  const lang = speechLangOf(input?.lang, spoken)
  // System voice: the GUI speaks the cleaned text. Nothing leaves the machine, so nothing is redacted.
  // The rate comes from the config (voice.tts.rate): the GUI passes it to Audio.SpeakAsync.
  if (cfg.tts.engine === "system") return { audio: null, engine: "system", text: tidyForSpeech(spoken, lang), lang, rate: cfg.tts.rate }
  return speakChain(deps, state, cfg, spoken, input, lang)
}

/** Why read-aloud with the speech model cannot start. One line each; the text never carries the text or a key. */
const NOTICE = {
  noModel: "No speech model is set (voice.tts.model).",
  badModel: "voice.tts.model must be providerID/modelID.",
  noRedaction: "apex redaction is off, so the speech model is not used.",
  unreachable: "OpenCode's speech route is not reachable.",
  timeout: "The speech model did not answer in time.",
  failed: "The speech model did not read the text.",
  noAudio: "The speech model returned no audio.",
  mixed: "The speech model returned audio that cannot be played.",
  noUrl: "voice.tts.openai.url is not set.",
  urlCredentials: "voice.tts.openai.url must not carry credentials; use voice.tts.openai.credential.",
  notAudio: "The speech server did not return audio.",
  invalidUrl: "voice.tts.openai.url is not a valid URL.",
  insecureUrl: "voice.tts.openai.url must be https (http only for localhost, 127.0.0.1 or [::1]).",
  noKey: "The speech server key is not in apex (voice.tts.openai.credential).",
  refused: "The speech server refused the key (voice.tts.openai.credential).",
  openAiUnreachable: "The speech server is not reachable.",
  openAiTimeout: "The speech server did not answer in time.",
  openAiFailed: "The speech server did not read the text.",
} as const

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
 * A provider's quota or rate limit in the speech route's error reply: the provider's JSON body (first 4 KB), or any
 * body of a 429. The notice is built from the retry time and the daily flag only: the provider's message can carry
 * project IDs and URLs, so it is never echoed. A 502 with an unparseable body is not a limit: undefined, and the
 * caller keeps the generic notice.
 */
function providerLimitOf(status: number, bytes: Uint8Array): { code: "quota" | "rate-limit"; notice: string; retryMs?: number } | undefined {
  let reply: Record<string, unknown> = {}
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, PROVIDER_BODY_MAX)))
    if (typeof body === "object" && body !== null) reply = body as Record<string, unknown>
  } catch {
    // Not JSON (HTML, text, or cut at the cap): only the 429 status below makes it a limit.
  }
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

/** The openai engine's part target: the speech endpoint, its origin (for logs), and the credential of its key. */
interface OpenAiRead {
  readonly endpoint: string
  readonly origin: string
  readonly credential: string | undefined
  /** The audio format asked from the server (voice.tts.openai.format). */
  readonly format: "mp3" | "opus" | "wav"
  /** The voice of each language (voice.tts.voices or voice.tts.voice, or the one the call names). */
  readonly voices: { readonly es: string | undefined; readonly en: string | undefined }
  /** Set with voice.tts.openai.mixed on: a Spanish part with English terms goes through the phoneme route (mixedIpa). */
  readonly mixed?: OpenAiMixed
}

/** The mixed-language settings of a read (voice.tts.openai.mixed). */
interface OpenAiMixed {
  readonly accent: "es-419" | "es-ES"
  readonly english: "a" | "b"
  readonly terms: readonly string[]
}

/** The phoneme route's own timeout for phonemize: short, so a slow phonemizer falls back to the speech route early. */
const PHONEMIZE_TIMEOUT_MS = 10_000
/** Kokoro's limit of phonemes in one generate_from_phonemes request: longer IPA is cut into chunks (chunkIpa). */
const PHONEME_MAX_CHARS = 500
/** How many English words' IPA are kept per process (the phonemizer is asked only for the others). */
const IPA_CACHE_MAX = 2000

/** voice.tts.spanglish "respell": the Spanish parts of an openai or piper read have their English terms respelled. */
function respells(cfg: VoiceConfig): boolean {
  return cfg.tts.spanglish === "respell"
}

/** The text part `index` is synthesized from: respelled when the read asks for it and the part is Spanish. */
function voicedText(read: Read, index: number): string {
  const text = read.parts[index] ?? ""
  if (!respells(read.ctx.cfg) || (read.langs[index] ?? "es") !== "es") return text
  return respellSpanish(preparedText(text), read.ctx.cfg.tts.respell)
}

/** The mixed settings of a read (voice.tts.openai.mixed), when it is on. */
function mixedOf(cfg: VoiceConfig): OpenAiMixed | undefined {
  const mixed = cfg.tts.openai.mixed
  // Respelled text has no English left to phonemize, and goes through the plain speech route.
  if (!mixed.enabled || respells(cfg)) return undefined
  return { accent: mixed.accent, english: mixed.english, terms: mixed.terms }
}

/** The read-aloud engines a read can pass through (voice.tts.engine, then voice.tts.fallback). */
type EngineName = "system" | "model" | "openai" | "piper"

/** What an engine needs to read parts: set when it is prepared, replaced when a read falls back to the next one. */
type Run =
  | { readonly engine: "model"; readonly ref: string; readonly model: SpeechModelRef; readonly voice: string | undefined; readonly instructions: string | undefined; readonly language: string | undefined }
  | { readonly engine: "openai"; readonly ref: string; readonly model: SpeechModelRef; readonly openai: OpenAiRead }
  | { readonly engine: "piper"; readonly piper: PiperRead }
  | { readonly engine: "system"; readonly rate: number }

/** Piper's settings for a read: the global config's command and voices (absolute paths), checked by the daemon. */
interface PiperRead {
  readonly command: readonly string[]
  readonly voices: { readonly es?: string; readonly en?: string }
  readonly idleMinutes: number
}

/** The call a read was started with: what a later engine of the chain needs to prepare itself. */
interface ReadCtx {
  readonly cfg: VoiceConfig
  readonly input: VoiceSpeakInput | undefined
  readonly lang: "es" | "en"
  readonly sessionID: string
  readonly directory: string
}

/** One read: the parts (fixed when it starts), the engine that reads them now, and the requests in flight. */
interface Read {
  readonly directory: string
  readonly ctx: ReadCtx
  /** The engine that reads the parts now: the main one, or the one the read fell back to (stays for the rest of the read). */
  run: Run
  /** The engines of the read in order (voice.tts.engine, then voice.tts.fallback) and the index of `run` in it. */
  readonly chain: readonly EngineName[]
  active: number
  /** True when the parts may be sent to a remote engine: they are redacted, or redaction changes nothing in them. */
  readonly remoteOk: boolean
  /** The first engine's failure of this read: when every engine fails, its notice is the one shown. */
  firstFailure?: Reply
  /** Said once per read, with the part that follows the switch (or with the start reply). */
  notice?: string
  told: boolean
  /** A switch in progress (consent may be asked): parts that fail meanwhile wait for it and use its result. */
  switching?: Promise<boolean>
  readonly speed: number | undefined
  /** Speed per language (voice.tts.speeds): a part's language wins over `speed`. */
  readonly speeds: Readonly<Record<string, number>> | undefined
  readonly parts: readonly string[]
  /** The language of each part (the same length as parts). Only an openai or piper read may differ between parts. */
  readonly langs: readonly ("es" | "en")[]
  /** Part index → its generation. Started once: a second ask for the same part shares it. */
  readonly made: Map<number, Promise<Reply>>
  readonly abort: AbortController
  timer?: ReturnType<typeof setTimeout>
  /** The process's IPA cache (mixed reads). */
  readonly ipaCache: IpaCache
  /** The speech endpoints whose /dev/* route is unavailable (ReadState.devUnavailable, shared by all reads of the server). */
  readonly devUnavailable: Set<string>
  /** Set when a prefetch got a quota or rate limit: the read asks for no more prefetches, and the next part asked ends it with the notice. */
  limited?: boolean
}

/** A remote engine's limit with a known retry time: it is not asked again before `until` (in memory, per plugin instance). */
interface Cooldown {
  readonly until: number
  readonly code: string
  readonly notice: string
}

/** The state of one plugin instance: its reads, and the sessions read-aloud was allowed in. */
interface ReadState {
  readonly reads: Map<string, Read>
  readonly consented: Set<string>
  /** English IPA the phonemizer gave for words outside the built-in table (mixed reads). */
  readonly ipaCache: IpaCache
  /** Speech endpoints whose /dev/* route answered 404, 405, 401 or 403: kept per server, so each read does not probe again. */
  readonly devUnavailable: Set<string>
  /** Engine key (cooldownKeyOf) → its limit with a known retry time. */
  readonly cooldown: Map<string, Cooldown>
}

function endRead(state: ReadState, readID: string): void {
  const read = state.reads.get(readID)
  if (!read) return
  clearTimeout(read.timer)
  read.abort.abort()
  state.reads.delete(readID)
}

type ReadFields = Omit<Read, "made" | "abort" | "timer" | "ipaCache" | "devUnavailable" | "limited" | "told" | "switching">

function addRead(deps: VoiceDeps, state: ReadState, fields: ReadFields): string {
  while (state.reads.size >= MAX_READS) {
    const oldest = state.reads.keys().next().value
    if (oldest === undefined) break
    endRead(state, oldest)
  }
  const readID = randomUUID()
  const read: Read = { ...fields, told: false, ipaCache: state.ipaCache, devUnavailable: state.devUnavailable, made: new Map(), abort: new AbortController() }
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

/**
 * Read-aloud consent: asked once per session and `consentKey` (a new speech model or server asks again). Undefined
 * when allowed; otherwise the refusal. Without a session ID there is nothing to remember, so it is asked each time.
 */
async function consentOf(deps: VoiceDeps, state: ReadState, sessionID: string, consentKey: string, request: VoiceApprovalRequest): Promise<Reply | undefined> {
  if (sessionID !== "" && state.consented.has(consentKey)) return undefined
  const answer = await deps.approve(request)
  if (answer === "no-ui") return fail("no-ui", "nobody can approve the read-aloud request right now")
  if (answer !== "once") return fail("denied", "the person did not allow read-aloud")
  if (sessionID !== "") state.consented.add(consentKey)
  return undefined
}

const REMOTE_ENGINES: ReadonlySet<EngineName> = new Set(["model", "openai"])

/** The engine in use, then the fallback list: no duplicates, no `none` (the schema has none in the list). */
function chainOf(cfg: VoiceConfig): EngineName[] {
  const first = cfg.tts.engine as EngineName
  // `?? []`: a hand-built config without the 2.4.4 keys (tests, older callers) has no fallback.
  return [first, ...(cfg.tts.fallback ?? []).filter((engine, index, all) => engine !== first && all.indexOf(engine) === index)]
}

/** What the strip says an engine is, in "Reading with …". */
const ENGINE_LABEL_SPEECH: Record<EngineName, string> = { system: "the system voice", model: "the speech model", openai: "the speech server", piper: "Piper" }

/** The engine's key for the cooldown: a remote engine and its target. Piper and the system voice have none. */
function cooldownKeyOf(cfg: VoiceConfig, engine: EngineName): string | undefined {
  if (engine === "model") return `model:${cfg.tts.model ?? ""}`
  if (engine === "openai") {
    const target = speechTargetOf(cfg.tts.openai.url)
    return typeof target === "string" ? undefined : `openai:${target.endpoint}`
  }
  return undefined
}

const clockOf = (deps: VoiceDeps): number => (deps.now ?? Date.now)()

/** The limit an engine is resting from, or undefined once its retry time has passed. */
function coolingOf(deps: VoiceDeps, state: ReadState, cfg: VoiceConfig, engine: EngineName): Cooldown | undefined {
  const key = cooldownKeyOf(cfg, engine)
  const entry = key === undefined ? undefined : state.cooldown.get(key)
  if (key !== undefined && entry && entry.until <= clockOf(deps)) {
    state.cooldown.delete(key)
    return undefined
  }
  return entry
}

/** The notice when every engine failed: the first one's, and that the fallback failed too (no fallback: exactly the failure). */
function failedAll(first: Reply, chainLength: number): Reply {
  if (chainLength <= 1) return first
  const { retryMs: _retry, ...plain } = first
  return { ...plain, error: `${String(first.error)} The fallback failed too.` }
}

type Prepared = { readonly run: Run; readonly redact: ((text: string) => string) | null } | { readonly failure: Reply }

/**
 * Checks one engine and does what it needs before it reads: the remote ones their settings, redaction and consent
 * (once per session), Piper its config. No engine starts a request here. A failure is `{ error, code }` as for a read.
 */
async function prepareEngine(deps: VoiceDeps, state: ReadState, ctx: ReadCtx, engine: EngineName): Promise<Prepared> {
  const { cfg, input, lang, sessionID, directory } = ctx
  if (engine === "system") return { run: { engine, rate: cfg.tts.rate }, redact: null }
  if (engine === "piper") {
    const piper = cfg.tts.piper
    if (piper.command.length === 0 || piper.command[0]!.trim() === "") return { failure: fail("bad-command", PIPER_NOTICE.badCommand) }
    if (piperVoiceInvalid(piper.voices)) return { failure: fail("bad-voice", PIPER_NOTICE.badVoice) }
    const voices = piperVoicePaths(piper.voices)
    if (voices.es === undefined && voices.en === undefined) return { failure: fail("no-voice", PIPER_NOTICE.noVoice) }
    // Local: nothing leaves the machine, so no consent and no redaction (like the system voice).
    return { run: { engine, piper: { command: piper.command, voices, idleMinutes: piper.idleMinutes } }, redact: null }
  }
  if (engine === "model") {
    if (!cfg.tts.model) return { failure: fail("no-model", NOTICE.noModel) }
    const ref = parseModelRef(cfg.tts.model)
    if (!ref) return { failure: fail("bad-model", NOTICE.badModel) }
    // Redaction runs before the text leaves the machine. Without apex's redactor, the speech model is not used.
    const redact = deps.redactor()
    if (!redact) return { failure: fail("no-redaction", NOTICE.noRedaction) }
    // Asked once per session and speech model: a new model asks again. Without a session ID there is no session to
    // remember, so it is asked each time.
    const consentKey = `${sessionID}\u0000${cfg.tts.model}`
    const refused = await consentOf(deps, state, sessionID, consentKey, { sessionID, directory, engine: "model", model: cfg.tts.model, purpose: "read-aloud" })
    if (refused) return { failure: refused }
    // Only an explicit language is sent; `auto` (or unset) lets the model detect it. Google takes none (see speech.ts).
    return { run: { engine, ref: cfg.tts.model, model: ref, voice: voiceOf(cfg, input, lang), instructions: cfg.tts.instructions, language: baseLang(input?.lang ?? "") }, redact }
  }
  // openai: the URL and its scheme are checked first; a key that is not stored refuses before any consent is asked.
  const target = speechTargetOf(cfg.tts.openai.url)
  if (typeof target === "string") {
    const notice = target === "unset" ? NOTICE.noUrl : target === "insecure" ? NOTICE.insecureUrl : target === "credentials" ? NOTICE.urlCredentials : NOTICE.invalidUrl
    return { failure: fail("bad-url", notice) }
  }
  const credential = cfg.tts.openai.credential
  if (credential !== undefined && !deps.hasKey(credential)) return { failure: fail("no-key", NOTICE.noKey) }
  const redact = deps.redactor()
  if (!redact) return { failure: fail("no-redaction", NOTICE.noRedaction) }
  // Asked once per session and server: the server is named by its full speech URL, so a new URL asks again.
  const consentKey = `${sessionID}\u0000openai:${target.endpoint}`
  const refused = await consentOf(deps, state, sessionID, consentKey, {
    sessionID,
    directory,
    engine: "speech-openai",
    server: target.origin,
    model: cfg.tts.openai.model,
    credential,
    purpose: "read-aloud",
  })
  if (refused) return { failure: refused }
  return {
    run: {
      engine,
      ref: `openai:${target.origin}`,
      model: { providerID: "openai", id: cfg.tts.openai.model },
      openai: {
        endpoint: target.endpoint,
        origin: target.origin,
        credential,
        format: cfg.tts.openai.format,
        voices: { es: voiceOf(cfg, input, "es"), en: voiceOf(cfg, input, "en") },
        mixed: mixedOf(cfg),
      },
    },
    redact,
  }
}

/** The system voice's reply: the GUI speaks `text` (Audio.SpeakAsync). The text stays on the machine. */
function systemReply(text: string, lang: "es" | "en", rate: number): Reply {
  return { audio: null, engine: "system", text, lang, rate }
}

/**
 * Starts a read: the engines of the chain are tried in order, each with its own checks (settings, redaction, consent).
 * The first that is ready decides how the text is split (and redacted, for a remote one) into the parts, which are fixed
 * from then on; one that cannot start is skipped and the person is told why. With no fallback this is exactly the one
 * engine's start. Failures are `{ error, code }`.
 */
async function speakChain(deps: VoiceDeps, state: ReadState, cfg: VoiceConfig, spoken: string, input: VoiceSpeakInput | undefined, lang: "es" | "en"): Promise<Reply> {
  const chain = chainOf(cfg)
  const ctx: ReadCtx = { cfg, input, lang, sessionID: input?.sessionID ?? "", directory: input?.directory ?? "" }
  // An engine resting from a limit is skipped, unless every engine is (then the main one is asked and says why).
  const resting = chain.map((engine) => coolingOf(deps, state, cfg, engine))
  const skipResting = chain.length > 1 && resting.some((entry) => entry === undefined)
  let firstFailure: Reply | undefined
  for (let index = 0; index < chain.length; index++) {
    const engine = chain[index]!
    const cooling = resting[index]
    if (skipResting && cooling) {
      firstFailure ??= fail(cooling.code, cooling.notice)
      continue
    }
    const prepared = await prepareEngine(deps, state, ctx, engine)
    if ("failure" in prepared) {
      firstFailure ??= prepared.failure
      continue
    }
    const notice = firstFailure ? `Reading with ${ENGINE_LABEL_SPEECH[engine]}: ${String(firstFailure.error)}` : undefined
    const { run, redact } = prepared
    if (run.engine === "system") return { ...systemReply(tidyForSpeech(spoken, lang), lang, run.rate), ...(notice ? { notice } : {}) }
    // Remote parts are redacted. Parts a local engine reads are not, so a later remote engine may take them only when
    // redaction changes nothing in the text (otherwise it is skipped for this read: a secret never goes out by fallback).
    const guard = redact ?? deps.redactor()
    const remoteOk = redact !== null || (guard !== null && guard(spoken) === spoken)
    const text = tidyForSpeech(redact ? redact(spoken) : spoken, lang)
    let parts: string[]
    let langs: ("es" | "en")[]
    if (run.engine === "model") {
      parts = splitSpeechParts(text, SPEECH_PART_MAX, SPEECH_MODEL_PART_OPTIONS)
      langs = parts.map(() => lang)
    } else {
      // With mixed or respelled reads on, a Spanish read's sentences are each read in their own language (guessSpeechLang); with two
      // Piper voices set, any read's sentences are; any other read is one language.
      const mixed = run.engine === "openai" ? run.openai.mixed : undefined
      const both = run.engine === "piper" && run.piper.voices.es !== undefined && run.piper.voices.en !== undefined
      const spanglish = lang === "es" && (mixed !== undefined || (respells(cfg) && run.engine === "openai" && run.openai.voices.en !== run.openai.voices.es))
      const sentenceLang = (sentence: string): "es" | "en" => (spanglish || both ? guessSpeechLang(sentence, lang) : lang)
      const segments = cfg.tts.linked ? splitSpeechLinkedParts(text, sentenceLang) : splitSpeechLangParts(text, sentenceLang)
      parts = segments.map((segment) => segment.text)
      langs = segments.map((segment) => segment.lang)
    }
    if (parts.length === 0) return fail("unsupported", run.engine === "piper" ? "nothing to read" : "nothing to read after redaction")
    const readID = addRead(deps, state, {
      directory: ctx.directory,
      ctx,
      run,
      chain,
      active: index,
      remoteOk,
      ...(firstFailure ? { firstFailure } : {}),
      ...(notice ? { notice } : {}),
      speed: cfg.tts.speed,
      speeds: cfg.tts.speeds,
      parts,
      langs,
    })
    // A notice known at the start travels with the start reply: it is said, so it is not said again with a part.
    const read = state.reads.get(readID)
    if (read && notice) read.told = true
    return { engine: run.engine, readID, parts: parts.length, lang, ...(notice ? { notice } : {}) }
  }
  return failedAll(firstFailure ?? fail("provider", "read-aloud failed"), chain.length)
}

/**
 * The outcome of one phoneme-route request: its bytes; `stop`, a refusal or a limit to return as it is; or
 * `fallback`, the speech route reads the part instead. Logs the origin and the status only. A 404 or 405 also marks
 * the server (devUnavailable): its later parts skip the phoneme route. A 401 or 403 there is the same fallback; the plain route still stops on a refused key.
 */
type DevOutcome = { readonly bytes: Uint8Array } | { readonly stop: Reply } | { readonly fallback: true }

function devOutcome(reply: OpenAiSpeechReply, read: Read, target: OpenAiRead): DevOutcome {
  if (read.abort.signal.aborted) return { stop: fail("stopped", "the read was stopped") }
  if (reply.kind !== "reply") {
    console.warn(`[apex] read-aloud: speech server ${target.origin} did not answer the phoneme route; using the speech route`)
    return { fallback: true }
  }
  if (reply.status === 401 || reply.status === 403 || reply.status === 404 || reply.status === 405) {
    read.devUnavailable.add(target.endpoint)
    console.warn(`[apex] read-aloud: speech server ${target.origin} has no usable phoneme route (HTTP ${reply.status}); using the speech route`)
    return { fallback: true }
  }
  if (reply.status < 200 || reply.status >= 300) {
    const limit = providerLimitOf(reply.status, reply.bytes)
    if (limit) return { stop: limitFail(limit) }
    console.warn(`[apex] read-aloud: speech server ${target.origin} answered HTTP ${reply.status} to the phoneme route; using the speech route`)
    return { fallback: true }
  }
  return { bytes: reply.bytes }
}

/** The IPA of one Spanish part (phoneme route), or undefined for the plain speech route. A stop is returned as it is. */
type IpaOutcome = { readonly ipa: string } | { readonly stop: Reply } | undefined

/** The text as the phonemizer and the detector see it: an em dash is a pause, a "/" is read as "slash". */
function preparedText(text: string): string {
  return speakableSlashes(text.replace(/—/g, ","))
}

/** A run's lookup key: its words, trimmed, single-spaced, lower case. */
function wordKeyOf(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase()
}

/**
 * The interleaved Kokoro IPA of one Spanish part (voice.tts.openai.mixed). Spanish runs with a letter go to one
 * phonemize call (`e`, joined with the em dash, seseo for es-419); English runs take the built-in table, else the cache,
 * else one more phonemize call (`mixed.english`). The two calls run in parallel. The runs rejoin in order with the
 * whitespace each had, and the punctuation between them stays as plain characters (Kokoro pauses on it). Undefined
 * when a phoneme reply is missing or does not match its words: the part then goes to the plain speech route.
 */
async function mixedIpa(deps: VoiceDeps, read: Read, target: OpenAiRead, mixed: OpenAiMixed, key: string | undefined, text: string, cache: IpaCache): Promise<IpaOutcome> {
  if (read.devUnavailable.has(target.endpoint)) return undefined
  const runs = englishRuns(preparedText(text), mixed.terms)
  const spanish = runs.filter((run) => run.lang === "es" && spokenRun(run.text))
  const spanishWords = spanish.map((run) => run.text.trim())
  const cacheKey = (word: string): string => `${mixed.english}:${word}`
  const englishOf = (word: string): string | undefined => {
    if (mixed.english === "a") {
      const listed = englishIpaOf(word)
      if (listed !== undefined) return listed
    }
    return cache.get(cacheKey(word))
  }
  const missing = [...new Set(runs.filter((run) => run.lang === "en").map((run) => wordKeyOf(run.text)))].filter((word) => englishOf(word) === undefined)
  const fetchFn = deps.speechFetch ?? fetch
  const timeoutMs = Math.min(deps.speechTimeoutMs ?? SPEECH_TIMEOUT_MS, PHONEMIZE_TIMEOUT_MS)
  const phonemize = (batch: readonly string[], language: string): Promise<OpenAiSpeechReply> =>
    openAiSpeak({ fetch: fetchFn, endpoint: devEndpointOf(target.endpoint, "phonemize"), body: { text: batch.join(" — "), language }, key, timeoutMs, signal: read.abort.signal })
  const [esReply, enReply] = await Promise.all([
    spanishWords.length > 0 ? phonemize(spanishWords, "e") : undefined,
    missing.length > 0 ? phonemize(missing, mixed.english) : undefined,
  ])
  const esOut = esReply === undefined ? undefined : devOutcome(esReply, read, target)
  const enOut = enReply === undefined ? undefined : devOutcome(enReply, read, target)
  for (const out of [esOut, enOut]) {
    if (out && "stop" in out) return { stop: out.stop }
    if (out && "fallback" in out) return undefined
  }
  const esIpa = esOut && "bytes" in esOut ? phonemesOf(esOut.bytes) : undefined
  const enIpa = enOut && "bytes" in enOut ? phonemesOf(enOut.bytes) : undefined
  const esParts = spanishWords.length === 0 ? [] : esIpa === undefined ? undefined : splitPhonemeReply(esIpa, spanishWords.length)
  const enParts = missing.length === 0 ? [] : enIpa === undefined ? undefined : splitPhonemeReply(enIpa, missing.length)
  if (!esParts || !enParts || [...esParts, ...enParts].some((ipa) => ipa === "")) {
    console.warn(`[apex] read-aloud: the phoneme reply of speech server ${target.origin} does not match the words; using the speech route`)
    return undefined
  }
  const learned = new Map<string, string>()
  missing.forEach((word, index) => {
    const ipa = ipaClean(enParts[index]!)
    learned.set(word, ipa)
    cache.set(cacheKey(word), ipa)
  })
  const spanishIpa = esParts.map((ipa) => (mixed.accent === "es-419" ? seseoIpa(ipa) : ipa))
  let next = 0
  const pieces = runs.map((run) => {
    if (run.lang === "es" && !spokenRun(run.text)) return run.text
    const lead = /^\s*/.exec(run.text)![0]
    const tail = /\s*$/.exec(run.text)![0]
    if (run.lang === "es") return lead + spanishIpa[next++]! + tail
    const word = wordKeyOf(run.text)
    return lead + (englishOf(word) ?? learned.get(word) ?? "") + tail
  })
  const ipa = kokoroIpa(pieces.join(""))
  return ipa === "" ? undefined : { ipa }
}

/**
 * One Spanish part through generate_from_phonemes (voice.tts.openai.mixed). The IPA is cut into chunks of at most
 * PHONEME_MAX_CHARS, sent in parallel with the same voice. One reply passes through as its format is (WAV repaired);
 * several WAV replies are joined in order. A compressed reply among several cannot be joined, and a join that
 * fails is refused: both fall back to the plain speech route (undefined). Stops, limits and timeouts are notices.
 */
async function phonemeAudio(deps: VoiceDeps, read: Read, target: OpenAiRead, mixed: OpenAiMixed, key: string | undefined, text: string): Promise<Reply | undefined> {
  const outcome = await mixedIpa(deps, read, target, mixed, key, text, read.ipaCache)
  if (outcome === undefined) return undefined
  if ("stop" in outcome) return outcome.stop
  const endpoint = devEndpointOf(target.endpoint, "generate_from_phonemes")
  const voice = target.voices.es
  const timeoutMs = deps.speechTimeoutMs ?? SPEECH_TIMEOUT_MS
  // Only WAV can be joined here. A compressed format means a server that encodes (the kokoro-gateway), which also
  // cuts long phoneme strings itself: the whole IPA goes in one call.
  const pieces = target.format === "wav" ? chunkIpa(outcome.ipa, PHONEME_MAX_CHARS) : [outcome.ipa]
  const replies = await Promise.all(
    pieces.map((phonemes) => {
      const body: OpenAiPhonemesBody = voice ? { phonemes, voice, response_format: target.format } : { phonemes, response_format: target.format }
      return openAiSpeak({ fetch: deps.speechFetch ?? fetch, endpoint, body, key, timeoutMs, signal: read.abort.signal })
    }),
  )
  if (read.abort.signal.aborted) return fail("stopped", "the read was stopped")
  const audio: Uint8Array[] = []
  for (const reply of replies) {
    if (reply.kind === "timeout") {
      console.warn(`[apex] read-aloud: speech server ${target.origin} timed out`)
      return fail("provider", NOTICE.openAiTimeout)
    }
    const out = devOutcome(reply, read, target)
    if ("stop" in out) return out.stop
    if ("fallback" in out) return undefined
    audio.push(out.bytes)
  }
  if (audio.some((bytes) => bytes.byteLength === 0)) return fail("provider", NOTICE.noAudio)
  const kinds = audio.map((bytes) => audioKindOf(bytes))
  if (kinds.includes("pcm")) return fail("provider", NOTICE.notAudio)
  if (audio.length === 1) {
    const [only] = audio as [Uint8Array]
    const kind = kinds[0]!
    const joined = joinSpeech([{ bytes: kind === "wav" ? repairWavSizes(only) : only, kind }])
    return joined ? { audio: bytesToBase64(joined.bytes), mime: joined.mime } : fail("provider", NOTICE.mixed)
  }
  if (kinds.some((kind) => kind !== "wav")) return undefined
  const joined = joinSpeech(audio.map((bytes) => ({ bytes: repairWavSizes(bytes), kind: "wav" as const })))
  return joined ? { audio: bytesToBase64(joined.bytes), mime: joined.mime } : undefined
}

/**
 * One part through the OpenAI-compatible server: `{ audio, mime }`, or `{ error, code }`. A Spanish part of a mixed
 * read that has an English term (or a seseo sound, es-419) goes through the phoneme route first; when that route
 * gives no audio, the part is read by the plain speech route with its plain text. The key is read per request and sent
 * only to the configured endpoint (redirects fail). A non-2xx body is parsed only for a limit (providerLimitOf).
 */
async function generateOpenAiPart(deps: VoiceDeps, read: Read, modelId: string, target: OpenAiRead, index: number): Promise<Reply> {
  const key = target.credential === undefined ? undefined : deps.readKey(target.credential)
  if (target.credential !== undefined && !key) return fail("no-key", NOTICE.noKey)
  const lang = read.langs[index] ?? "es"
  const text = read.parts[index] ?? ""
  if (target.mixed && lang === "es" && needsPhonemes(preparedText(text), target.mixed.accent, target.mixed.terms)) {
    const phonemes = await phonemeAudio(deps, read, target, target.mixed, key, text)
    if (phonemes) return phonemes
  }
  // A mixed read's plain text is prepared as the phoneme route's is (speakableSlashes, em dashes as pauses).
  const input = target.mixed ? preparedText(text) : voicedText(read, index)
  const body: OpenAiSpeechBody = { model: modelId, input, response_format: target.format, stream: false }
  const voice = target.voices[lang]
  if (voice) body.voice = voice
  const speed = speedOf(read, index)
  if (speed !== undefined) body.speed = speed
  const ask = (): Promise<OpenAiSpeechReply> =>
    openAiSpeak({
      fetch: deps.speechFetch ?? fetch,
      endpoint: target.endpoint,
      body,
      key,
      timeoutMs: deps.speechTimeoutMs ?? SPEECH_TIMEOUT_MS,
      signal: read.abort.signal,
    })
  let reply = await ask()
  // A part that fails ends the whole read, so one dropped connection or gateway error is tried once more. A timeout is
  // not: the person already waited, and the GUI's own wait for a part would run out.
  if (isTransient(reply) && !read.abort.signal.aborted) {
    console.warn(`[apex] read-aloud: speech server ${target.origin} failed once; trying the part again`)
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    if (!read.abort.signal.aborted) reply = await ask()
  }
  // A stopped read answers nothing: no notice to log, no retry.
  if (read.abort.signal.aborted) return fail("stopped", "the read was stopped")
  if (reply.kind === "timeout") {
    console.warn(`[apex] read-aloud: speech server ${target.origin} timed out`)
    return fail("provider", NOTICE.openAiTimeout)
  }
  if (reply.kind === "unreachable") {
    console.warn(`[apex] read-aloud: speech server ${target.origin} is not reachable`)
    return fail("provider", NOTICE.openAiUnreachable)
  }
  if (reply.kind === "too-large") {
    console.warn(`[apex] read-aloud: speech server ${target.origin} sent a reply that is too large`)
    return fail("provider", NOTICE.openAiFailed)
  }
  const { status, bytes } = reply
  if (status === 401 || status === 403) {
    console.warn(`[apex] read-aloud: speech server ${target.origin} refused the key (HTTP ${status})`)
    return fail("denied", NOTICE.refused)
  }
  if (status < 200 || status >= 300) {
    console.warn(`[apex] read-aloud: speech server ${target.origin} answered HTTP ${status}`)
    const limit = providerLimitOf(status, bytes)
    return limit ? limitFail(limit) : fail("provider", NOTICE.openAiFailed)
  }
  if (bytes.byteLength === 0) return fail("provider", NOTICE.noAudio)
  // Only audio is played: a 200 with an HTML login page or JSON from a proxy is refused, not wrapped as PCM.
  const kind = audioKindOf(bytes)
  if (kind === "pcm") return fail("provider", NOTICE.notAudio)
  // Only a WAV that was asked for is repaired: a streamed WAV can carry placeholder sizes (repairWavSizes).
  const repair = target.format === "wav" && kind === "wav"
  const joined = joinSpeech([{ bytes: repair ? repairWavSizes(bytes) : bytes, kind }])
  if (!joined) return fail("provider", NOTICE.mixed)
  return { audio: bytesToBase64(joined.bytes), mime: joined.mime }
}

/** Wait before the one retry of a part. */
const RETRY_DELAY_MS = 300

/** A failure that a second try can fix: no connection, or a gateway error (502, 503, 504) that is not a quota or rate limit. */
function isTransient(reply: OpenAiSpeechReply): boolean {
  if (reply.kind === "unreachable") return true
  return reply.kind === "reply" && reply.status >= 502 && reply.status <= 504 && providerLimitOf(reply.status, reply.bytes) === undefined
}

/** The speed of part `index`: voice.tts.speeds for its language, then voice.tts.speed. Undefined: no speed is sent. */
function speedOf(read: Read, index: number): number | undefined {
  return read.speeds?.[read.langs[index] ?? "es"] ?? read.speed
}

/** One part through the speech route: `{ audio, mime }`, or `{ error, code }` with the reason. */
async function generateModelPart(deps: VoiceDeps, read: Read, run: Extract<Run, { engine: "model" }>, index: number): Promise<Reply> {
  let port: SpeechPort
  try {
    port = deps.speech(read.directory)
  } catch {
    return fail("provider", NOTICE.unreachable)
  }
  const body = speechBody({ model: run.model, text: read.parts[index] ?? "", voice: run.voice, speed: speedOf(read, index), instructions: run.instructions, language: run.language })
  const out = await speakPiece(port, run.model, run.ref, body, deps.speechTimeoutMs ?? SPEECH_TIMEOUT_MS, read.abort.signal)
  if ("notice" in out) return limitFail({ code: out.code ?? "provider", notice: out.notice, ...(out.retryMs === undefined ? {} : { retryMs: out.retryMs }) })
  // One part is one file: WAV and MP3 pass through, raw PCM is wrapped (core/voice/speech.ts).
  const joined = joinSpeech([out])
  if (!joined) return fail("provider", NOTICE.mixed)
  return { audio: bytesToBase64(joined.bytes), mime: joined.mime }
}

/**
 * One part through Piper, by the daemon that owns its process. Local: nothing is sent out. The daemon's reply is
 * fixed text (never the text or a path); a failure here is logged by its code only.
 */
async function generatePiperPart(deps: VoiceDeps, read: Read, run: Extract<Run, { engine: "piper" }>, index: number): Promise<Reply> {
  const speed = speedOf(read, index)
  const reply = await deps.daemon.piperSpeak({
    command: run.piper.command,
    voices: run.piper.voices,
    lang: read.langs[index] ?? "es",
    text: voicedText(read, index),
    ...(speed === undefined ? {} : { speed }),
    idleMinutes: run.piper.idleMinutes,
  })
  // A stopped read answers nothing.
  if (read.abort.signal.aborted) return fail("stopped", "the read was stopped")
  if ("error" in reply) {
    console.warn(`[apex] read-aloud: Piper failed (${reply.code})`)
    return fail(reply.code, reply.error)
  }
  return { audio: reply.audio, mime: reply.mime }
}

/** One part with the engine the read is on now. A reply with `error` did not read it. */
async function generateWith(deps: VoiceDeps, read: Read, index: number): Promise<Reply> {
  const run = read.run
  if (run.engine === "openai") return generateOpenAiPart(deps, read, run.model.id, run.openai, index)
  if (run.engine === "piper") return generatePiperPart(deps, read, run, index)
  if (run.engine === "system") return systemReply(read.parts[index] ?? "", read.langs[index] ?? "es", run.rate)
  return generateModelPart(deps, read, run, index)
}

/**
 * One part, with the fallback: when the engine in use cannot read it, the read moves to the next engine of the chain
 * and asks it for this same part, so nothing already heard is read twice and no text is skipped; the read stays on
 * that engine to its end. A stopped read never moves. With every engine failed the notice is the first one's, and that
 * the fallback failed too. Without a fallback this is the engine's own reply, as before.
 */
async function generatePart(deps: VoiceDeps, state: ReadState, read: Read, index: number): Promise<Reply> {
  for (;;) {
    const at = read.active
    const reply = await generateWith(deps, read, index)
    if (!("error" in reply)) return reply
    const { retryMs, ...plain } = reply
    if (read.abort.signal.aborted || reply.code === "stopped" || read.chain.length <= 1) return plain
    if (!(await advance(deps, state, read, at, reply))) return failedAll(read.firstFailure ?? plain, read.chain.length)
  }
}

/**
 * Moves the read from engine `from` to the next one that is ready: not resting from a limit, allowed to take the text
 * (a remote one needs redaction and the person's consent, asked once per session; a refusal skips it) and set up. True
 * when `read.run` is a new engine (or another part already moved it); false when none is left. A switch in progress is
 * shared, so two parts failing together ask the person once.
 */
function advance(deps: VoiceDeps, state: ReadState, read: Read, from: number, failure: Reply): Promise<boolean> {
  if (read.active !== from) return Promise.resolve(true)
  if (read.switching) return read.switching
  const done = (async (): Promise<boolean> => {
    read.firstFailure ??= failure
    // A limit with a known retry time keeps the engine out of the next reads until then.
    const key = cooldownKeyOf(read.ctx.cfg, read.chain[from]!)
    if (key !== undefined && typeof failure.retryMs === "number" && LIMIT_CODES.has(String(failure.code))) {
      state.cooldown.set(key, { until: clockOf(deps) + failure.retryMs, code: String(failure.code), notice: String(failure.error) })
    }
    for (let next = from + 1; next < read.chain.length; next++) {
      if (read.abort.signal.aborted) return false
      const engine = read.chain[next]!
      if (coolingOf(deps, state, read.ctx.cfg, engine)) continue
      if (REMOTE_ENGINES.has(engine) && !read.remoteOk) continue
      const prepared = await prepareEngine(deps, state, read.ctx, engine)
      if ("failure" in prepared) continue
      read.run = prepared.run
      read.active = next
      // One notice per read: the person is told with the next part, and what it says is where the read ended up.
      if (!read.told) read.notice = `Reading with ${ENGINE_LABEL_SPEECH[engine]}: ${String(read.firstFailure.error)}`
      console.warn(`[apex] read-aloud: continuing with the ${engine} engine`)
      return true
    }
    return false
  })().finally(() => {
    read.switching = undefined
  })
  read.switching = done
  return done
}

/**
 * Starts part `index` in the background, so its audio is ready when the GUI asks for it. Its reply is kept on the read
 * until it is asked for. A prefetch never ends the read: a quota or rate limit from it only marks the read (`limited`),
 * and the part asked for next ends the read with the notice.
 */
function prefetch(deps: VoiceDeps, state: ReadState, read: Read, index: number): void {
  if (read.limited || index >= read.parts.length || read.made.has(index)) return
  const made = generatePart(deps, state, read, index)
  read.made.set(index, made)
  void made.then((reply) => {
    if (LIMIT_CODES.has(String(reply.code))) read.limited = true
  }, () => undefined)
}

async function part(deps: VoiceDeps, state: ReadState, input: VoicePartInput | undefined): Promise<Reply> {
  const readID = input?.readID ?? ""
  const read = state.reads.get(readID)
  if (!read) return fail("gone", "the read has ended")
  keepRead(deps, state, readID, read)
  const index = input?.index ?? -1
  if (!Number.isInteger(index) || index < 0 || index >= read.parts.length) return fail("unsupported", "no such part of this read")
  // The next part is generated while this one is answered (about two parts ahead with the GUI's own prefetch).
  // Parts before the previous one are dropped: they are not asked for again.
  let made = read.made.get(index)
  if (!made) {
    made = generatePart(deps, state, read, index)
    read.made.set(index, made)
  }
  // Only a ramped read prefetches (openai, Piper): the speech model's parts are not ramped, and its free quota is small.
  if (read.run.engine === "openai" || read.run.engine === "piper") prefetch(deps, state, read, index + 1)
  for (const done of read.made.keys()) if (done < index - 1) read.made.delete(done)
  let reply = await made
  // A part is not kept once it is answered (its audio is large) or failed: asking again generates it again.
  // Requests that asked while it was generated already share this reply.
  if (read.made.get(index) === made) read.made.delete(index)
  // The last part is the end of the read: nothing else is asked for it.
  if (index === read.parts.length - 1) endRead(state, readID)
  // A provider's quota or rate limit ends the read too: the GUI shows its notice and asks for no more parts.
  if (LIMIT_CODES.has(String(reply.code))) endRead(state, readID)
  // The person is told once per read that another voice reads, with the first part that comes after the switch.
  if (!("error" in reply) && read.notice !== undefined && !read.told) {
    read.told = true
    reply = { ...reply, notice: read.notice }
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
  const state: ReadState = { reads: new Map(), consented: new Set(), ipaCache: new IpaCache(IPA_CACHE_MAX), devUnavailable: new Set(), cooldown: new Map() }
  return {
    "voice.status": async (_input: EmptyInput) => {
      const cfg = enabledConfig(deps)
      if (!cfg) return { ...DISABLED }
      const base = { enabled: true, stt: cfg.stt.engine, tts: cfg.tts.engine, maxSeconds: effectiveMaxSeconds(cfg), lang: cfg.stt.lang }
      if (cfg.stt.engine === "local-whisper") {
        const localSpeech = await deps.daemon.localStatus().catch(() => UNKNOWN_LOCAL)
        return { ...base, ready: localSpeech.state === "ready", localSpeech }
      }
      const ready = isRemoteStt(cfg.stt.engine) && !!cfg.stt.credential && deps.hasKey(cfg.stt.credential)
      return { ...base, ready }
    },
    "voice.transcribe": async (input: VoiceTranscribeInput) => {
      try {
        return await transcribe(deps, input)
      } catch {
        // Fixed text: the cause may carry a key or a transcript.
        return fail("provider", "dictation failed")
      }
    },
    "voice.speak": async (input: VoiceSpeakInput) => {
      try {
        return await speak(deps, state, input)
      } catch {
        // Fixed text: the cause may carry a key or the text.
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
    "voice.stop": async (input: VoiceStopInput) => stop(state, input),
    // The speech models OpenCode connects, for choosing voice.tts.model. Not gated by voice.enabled: the list is
    // what the person sets up before turning read-aloud on. `{ models: [{ ref, name }] }`, or `{ error, code }`.
    "voice.models": async (input: { directory?: string } | undefined) => {
      const listed = await deps.speech(typeof input?.directory === "string" ? input.directory : "").models().catch(() => null)
      if (listed === null) return fail("provider", "OpenCode did not list the speech models")
      return { models: speechModelsOf(listed) }
    },
  }
}

// ============================================================================
// Live deps
// ============================================================================

let approvalPort: CredUiPort | undefined

/** Wires the credential UI port that asks the person to allow each clip. Without it, dictation refuses (`no-ui`). */
export function setVoiceApproval(ui: CredUiPort | undefined): void {
  approvalPort = ui
}

const ENGINE_LABEL: Record<RemoteSttId, string> = { deepgram: "Deepgram", openai: "OpenAI" }

/** Who receives the request, in the approval text. */
function receiverOf(request: VoiceApprovalRequest): string {
  if (request.engine === "speech-openai") {
    const who = request.credential ? `apex credential "${request.credential}"` : "no key"
    return `the speech server ${request.server ?? ""} (model ${request.model ?? ""}; ${who})`
  }
  if (request.engine === "model") return `the speech model ${request.model ?? ""} (OpenCode holds its key)`
  return `${ENGINE_LABEL[request.engine]} with the apex credential "${request.credential ?? ""}"`
}

async function askClipApproval(request: VoiceApprovalRequest): Promise<VoiceApprovalAnswer> {
  if (!approvalPort) return "no-ui"
  const readAloud = request.purpose === "read-aloud"
  try {
    const answer = await approvalPort.askApproval({
      sessionID: request.sessionID,
      directory: request.directory,
      title: readAloud ? "Allow read-aloud in this session" : "Allow one dictation clip",
      description: readAloud
        ? `Send the text of this session's replies, redacted, to ${receiverOf(request)}. Asked once per session.`
        : `Send one voice clip to ${receiverOf(request)}. Asked on every clip.`,
      options: [
        { id: "deny", label: "Deny" },
        { id: "once", label: readAloud ? "Allow this session" : "Allow this clip" },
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
    hasKey: (credential) => getActiveCredStore()?.has(credential) ?? false,
    readKey: (credential) => {
      const entry = getActiveCredStore()?.get(credential)
      return entry?.password || entry?.value || undefined
    },
    approve: askClipApproval,
    daemon: voiceDaemonPort({ version: APEX_VERSION }),
    redactor: () => getCredRedactor(),
    speech: livePort,
  }
}

/**
 * The speech routes of the OpenCode server that serves `directory`: the speech POST (binary reply, the audio's
 * bytes) and the model list. Both use apex's own server address and password (core/ui-server.ts); the provider key
 * stays in OpenCode. Unreachable server: null.
 */
function livePort(directory: string): SpeechPort {
  const bytes = serverBytes(directory)
  const json = serverJson(directory)
  return {
    async speak(body, signal) {
      return bytes(SPEECH_PATH, body, signal)
    },
    async models() {
      const reply = await json("GET", "/api/model?types=speech")
      return reply && reply.status < 300 ? reply.body : null
    },
  }
}

export function voiceHandlers(config?: () => VoiceConfig | null | undefined): WbHandlers {
  return createVoiceHandlers(defaultVoiceDeps(config))
}

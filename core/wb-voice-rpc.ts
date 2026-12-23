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
 *   - voice.part: `{ readID, index }` → `{ audio: b64, mime }`, one part through the speech route. A part asked again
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
import { VoiceError, assertPcm16, base64ToBytes, baseLang, bytesToBase64 } from "./voice/engine.js"
import { speakableText, speechLangOf } from "./voice/speakable.js"
import {
  SPEECH_PATH,
  SPEECH_TIMEOUT_MS,
  audioKindOf,
  joinSpeech,
  parseModelRef,
  speechBody,
  speechModelsOf,
  splitSpeechParts,
  type AudioKind,
  type SpeechBody,
  type SpeechModelRef,
  type SpeechPort,
} from "./voice/speech.js"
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
  readonly engine: RemoteSttId | "model"
  /** The speech model (`providerID/modelID`) of a read-aloud. */
  readonly model?: string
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
  if (cfg.tts.engine !== "model") return { audio: null, engine: "system", text: spoken, lang, rate: cfg.tts.rate }
  return speakModel(deps, state, cfg, spoken, input, lang)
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
} as const

type Piece = { bytes: Uint8Array; kind: AudioKind } | { notice: string; code?: string }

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

/** The retry time in a provider message ("Please retry in 1h13m23.4s", "try again in 20s"), in words. Undefined when none or 0 s. */
function retryIn(message: string): string | undefined {
  const m = /(?:retry|try again) in (?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i.exec(message)
  if (!m) return undefined
  const total = Math.ceil(Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3]))
  if (total === 0) return undefined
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
function providerLimitOf(status: number, bytes: Uint8Array): { code: "quota" | "rate-limit"; notice: string } | undefined {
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
  const retry = retryIn(message)
  const when = retry ? ` Try again in ${retry}.` : ""
  if (/per day/i.test(message)) {
    const plan = /free tier/i.test(message) ? "free tier daily limit" : "daily limit"
    return { code: "quota", notice: `The speech model's quota is used up (${plan}).${when}` }
  }
  return { code: "rate-limit", notice: `The speech model is rate-limited.${when}` }
}

/** One model read: the parts and the speech settings they are generated with, and the requests in flight. */
interface Read {
  readonly directory: string
  /** `providerID/modelID` as configured: for logs only. */
  readonly ref: string
  readonly model: SpeechModelRef
  readonly voice: string | undefined
  readonly speed: number | undefined
  readonly instructions: string | undefined
  readonly language: string | undefined
  readonly parts: readonly string[]
  /** Part index → its generation. Started once: a second ask for the same part shares it. */
  readonly made: Map<number, Promise<Reply>>
  readonly abort: AbortController
  timer?: ReturnType<typeof setTimeout>
}

/** The state of one plugin instance: its reads, and the sessions read-aloud was allowed in. */
interface ReadState {
  readonly reads: Map<string, Read>
  readonly consented: Set<string>
}

function endRead(state: ReadState, readID: string): void {
  const read = state.reads.get(readID)
  if (!read) return
  clearTimeout(read.timer)
  read.abort.abort()
  state.reads.delete(readID)
}

function addRead(deps: VoiceDeps, state: ReadState, fields: Omit<Read, "made" | "abort" | "timer">): string {
  while (state.reads.size >= MAX_READS) {
    const oldest = state.reads.keys().next().value
    if (oldest === undefined) break
    endRead(state, oldest)
  }
  const readID = randomUUID()
  const read: Read = { ...fields, made: new Map(), abort: new AbortController() }
  read.timer = setTimeout(() => endRead(state, readID), deps.readTtlMs ?? READ_TTL_MS)
  read.timer.unref()
  state.reads.set(readID, read)
  return readID
}

/** Read-aloud through the speech model: consent per session, redaction, parts. Failures are `{ error, code }`. */
async function speakModel(deps: VoiceDeps, state: ReadState, cfg: VoiceConfig, spoken: string, input: VoiceSpeakInput | undefined, lang: "es" | "en"): Promise<Reply> {
  if (!cfg.tts.model) return fail("no-model", NOTICE.noModel)
  const ref = parseModelRef(cfg.tts.model)
  if (!ref) return fail("bad-model", NOTICE.badModel)
  // Redaction runs before the text leaves the machine. Without apex's redactor, the speech model is not used.
  const redact = deps.redactor()
  if (!redact) return fail("no-redaction", NOTICE.noRedaction)
  const sessionID = input?.sessionID ?? ""
  const directory = input?.directory ?? ""
  // Asked once per session and speech model: a new model asks again. Without a session ID there is no session to
  // remember, so it is asked each time.
  const consentKey = `${sessionID}\u0000${cfg.tts.model}`
  if (sessionID === "" || !state.consented.has(consentKey)) {
    const answer = await deps.approve({ sessionID, directory, engine: "model", model: cfg.tts.model, purpose: "read-aloud" })
    if (answer === "no-ui") return fail("no-ui", "nobody can approve the read-aloud request right now")
    if (answer !== "once") return fail("denied", "the person did not allow read-aloud")
    if (sessionID !== "") state.consented.add(consentKey)
  }
  const parts = splitSpeechParts(redact(spoken))
  if (parts.length === 0) return fail("unsupported", "nothing to read after redaction")
  // Only an explicit language is sent; `auto` (or unset) lets the model detect it. Google takes none (see speech.ts).
  const readID = addRead(deps, state, {
    directory,
    ref: cfg.tts.model,
    model: ref,
    voice: input?.voice ?? cfg.tts.voice,
    speed: cfg.tts.speed,
    instructions: cfg.tts.instructions,
    language: baseLang(input?.lang ?? ""),
    parts,
  })
  return { engine: "model", readID, parts: parts.length, lang }
}

/** One part through the speech route: `{ audio, mime }`, or `{ error, code }` with the reason. */
async function generatePart(deps: VoiceDeps, read: Read, index: number): Promise<Reply> {
  let port: SpeechPort
  try {
    port = deps.speech(read.directory)
  } catch {
    return fail("provider", NOTICE.unreachable)
  }
  const body = speechBody({ model: read.model, text: read.parts[index] ?? "", voice: read.voice, speed: read.speed, instructions: read.instructions, language: read.language })
  const out = await speakPiece(port, read.model, read.ref, body, deps.speechTimeoutMs ?? SPEECH_TIMEOUT_MS, read.abort.signal)
  if ("notice" in out) return fail(out.code ?? "provider", out.notice)
  // One part is one file: WAV and MP3 pass through, raw PCM is wrapped (core/voice/speech.ts).
  const joined = joinSpeech([out])
  if (!joined) return fail("provider", NOTICE.mixed)
  return { audio: bytesToBase64(joined.bytes), mime: joined.mime }
}

async function part(deps: VoiceDeps, state: ReadState, input: VoicePartInput | undefined): Promise<Reply> {
  const readID = input?.readID ?? ""
  const read = state.reads.get(readID)
  if (!read) return fail("gone", "the read has ended")
  const index = input?.index ?? -1
  if (!Number.isInteger(index) || index < 0 || index >= read.parts.length) return fail("unsupported", "no such part of this read")
  let made = read.made.get(index)
  if (!made) {
    made = generatePart(deps, read, index)
    read.made.set(index, made)
  }
  const reply = await made
  // A part is not kept once it is answered (its audio is large) or failed: asking again generates it again.
  // Requests that asked while it was generated already share this reply.
  if (read.made.get(index) === made) read.made.delete(index)
  // The last part is the end of the read: nothing else is asked for it.
  if (index === read.parts.length - 1) endRead(state, readID)
  // A provider's quota or rate limit ends the read too: the GUI shows its notice and asks for no more parts.
  if (LIMIT_CODES.has(String(reply.code))) endRead(state, readID)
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
  const state: ReadState = { reads: new Map(), consented: new Set() }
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

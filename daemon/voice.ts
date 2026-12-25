/**
 * Voice engines of the daemon (WORKBENCH.md D11): the speech-to-text provider call. The plugin sends the clip, the
 * engine id and the key for this call (core/voice-client.ts); the key is used for one request and dropped.
 *
 * Local speech (`local-whisper`) runs the on-demand model runtime (daemon/model-runtime.ts). A request never waits
 * for an install or a download: when the runtime or the model is missing it answers `preparing` (an install is
 * running now) or `runtime-missing` (nothing installed, and no consent to install). An install starts in the
 * background, once at a time, and only with consent (`consent: true`, sent by the plugin for local-whisper only).
 *
 * Replies are `{ text, lang?, ms, engine }` or `{ error, code }` with fixed text (HTTP 200, like the other wb lanes).
 * Nothing here logs the body, the audio, the transcript or the key; errors never echo provider text.
 * Read-aloud with the system voice needs no daemon call (it runs in the GUI). The `piper` engine does: the daemon
 * owns the Piper process (daemon/piper.ts) and answers `/workbench/voice/piper` with one part's WAV, base64.
 */

import { homedir } from "node:os"
import { isAbsolute } from "node:path"
import { loadApexConfig } from "../core/config.js"
import { VoiceError, base64ToBytes, type KeyResolver, type SttEngine } from "../core/voice/engine.js"
import { createLocalWhisperStt, runtimeWhisperLoader } from "../core/voice/local-whisper.js"
import { LOCAL_STT_MODEL, RPC_MAX_AUDIO_BASE64, RPC_MAX_SECONDS, createSttEngine, type RemoteSttId } from "../core/voice/select.js"
import { PIPER_NOTICE, PIPER_TEXT_MAX, piperVoicePaths } from "../core/voice/piper.js"
import { resolveCallTarget } from "../core/voice/call-config.js"
import { createCallManager, liveSocket, pulseAudio, type CallConfig, type CallManager } from "./call.js"
import { daemonHome } from "./shared.js"
import { createPiperManager, liveDeps, type PiperManager } from "./piper.js"
import { createWhisperRuntime, ensureModel, installRuntime, runtimeStatus, singleFlight, type RuntimeIO } from "./model-runtime.js"
import type { RouteReply } from "./routes.js"

const TRANSCRIBE_PATH = "/workbench/voice/transcribe"
const LOCAL_STATUS_PATH = "/workbench/voice/local-status"
const PIPER_PATH = "/workbench/voice/piper"
const CALL_PREFIX = "/workbench/voice/call/"
/** Rough size of the runtime plus the model, for the progress text only (about 138 MB + 139 MB). */
const LOCAL_SPEECH_TOTAL_BYTES = 280 * 1024 * 1024

export interface VoiceRouteOptions {
  /** Injected for tests. Defaults to the global fetch. */
  readonly fetch?: typeof fetch
  /** Injected for tests. Defaults to the on-disk runtime and the local Whisper engine. */
  readonly local?: LocalSpeech
  /** Injected for tests. Defaults to the daemon's one Piper process. */
  readonly piper?: PiperManager
  /** Injected for tests. What Piper runs and reads; defaults to the global config (`serverPiper`). */
  readonly piperConfig?: () => Promise<PiperSource>
  /** Injected for tests. Defaults to the daemon's one call (daemon/call.ts). */
  readonly call?: CallManager
}

export type LocalSpeechState = "not-installed" | "installing" | "ready" | "failed"

export interface LocalSpeechStatus {
  readonly state: LocalSpeechState
  readonly bytes: number
  readonly totalBytes: number
  readonly message: string
}

/** What the local speech engine needs from the disk and the install. Injected, so tests use fakes. */
export interface LocalSpeechDeps {
  /** Runtime and model are complete on disk. */
  readonly ready: () => boolean
  /** Bytes on disk so far (runtime plus model). */
  readonly bytes: () => number
  /** Installs the runtime and the model. Called only with consent, at most once at a time. */
  readonly install: () => Promise<void>
  /** Transcribes one clip. Called only when `ready()`. */
  readonly transcribe: (pcm16: Uint8Array, rate: number, lang: string) => Promise<{ text: string; lang?: string; ms: number }>
}

export interface LocalSpeech {
  status(): LocalSpeechStatus
  /** Transcribes, or answers `{ error, code }` at once when not ready. Never waits for an install. */
  transcribe(pcm16: Uint8Array, rate: number, lang: string, consent: boolean): Promise<Reply>
}

type Reply = Record<string, unknown>

const mb = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(0)

/** The local speech state machine: not-installed → installing → ready, or failed (retried on the next consented request). */
export function createLocalSpeech(deps: LocalSpeechDeps): LocalSpeech {
  let installing: Promise<void> | undefined
  let failed = false

  const status = (): LocalSpeechStatus => {
    const bytes = deps.bytes()
    const base = { bytes, totalBytes: LOCAL_SPEECH_TOTAL_BYTES }
    if (installing) return { ...base, state: "installing", message: `Local speech is installing: ${mb(bytes)} of about ${mb(LOCAL_SPEECH_TOTAL_BYTES)} MB.` }
    if (deps.ready()) return { ...base, state: "ready", message: "Local speech is ready." }
    if (failed) return { ...base, state: "failed", message: "Local speech install failed; dictate again to retry." }
    return { ...base, state: "not-installed", message: "Local speech is not installed." }
  }

  // Single-flight: one install at a time. Its outcome is kept as a state, never thrown into a request.
  const start = (): void => {
    if (installing) return
    failed = false
    installing = deps
      .install()
      .then(
        () => {
          failed = false
        },
        () => {
          failed = true
        },
      )
      .finally(() => {
        installing = undefined
      })
  }

  return {
    status,

    async transcribe(pcm16, rate, lang, consent) {
      if (!deps.ready()) {
        if (!installing && !consent) return { error: "local speech is not installed: turn local speech on to install it", code: "runtime-missing" }
        start()
        return { error: `${status().message} Try again when it is ready.`, code: "preparing" }
      }
      try {
        const result = await deps.transcribe(pcm16, rate, lang)
        return result.lang === undefined ? { text: result.text, ms: result.ms, engine: "local-whisper" } : { text: result.text, lang: result.lang, ms: result.ms, engine: "local-whisper" }
      } catch (err) {
        if (err instanceof VoiceError) return { error: err.message, code: err.code }
        return { error: "transcription failed", code: "provider" }
      }
    },
  }
}

/** The on-disk side: the runtime plus the local Whisper model, installed by the daemon on consent. */
let whisper: SttEngine | undefined
const modelOf = (base?: string): { complete: boolean; bytes: number } => {
  const status = runtimeStatus(base)
  const model = status.models.find((m) => m.id === LOCAL_STT_MODEL)
  return { complete: status.installed && model?.complete === true, bytes: status.runtimeBytes + (model?.bytes ?? 0) }
}

/**
 * The on-disk deps of local speech. `base` and `io` are injected by tests; the install runs in one process-wide
 * flight, so it shares one npm run and one model download with the embeddings install (model-runtime.ts).
 */
export function defaultLocalDeps(base?: string, io: RuntimeIO = {}): LocalSpeechDeps {
  return {
    ready: () => modelOf(base).complete,
    bytes: () => modelOf(base).bytes,
    install: () =>
      singleFlight("local-speech", async () => {
        await installRuntime(true, base, io)
        await ensureModel(LOCAL_STT_MODEL, true, base, io)
      }),
    transcribe: async (pcm16, rate, lang) => {
      whisper ??= createLocalWhisperStt({
        model: LOCAL_STT_MODEL,
        load: runtimeWhisperLoader(createWhisperRuntime(true, base, io)),
        maxSeconds: RPC_MAX_SECONDS,
      })
      return whisper.transcribe({ pcm16, rate, lang }, {})
    },
  }
}

let liveLocal: LocalSpeech | undefined
const localSpeech = (): LocalSpeech => (liveLocal ??= createLocalSpeech(defaultLocalDeps()))

const fail = (code: string, error: string): RouteReply => ({ status: 200, body: { error, code } })

function engineIdOf(value: unknown): RemoteSttId | "local-whisper" | undefined {
  return value === "deepgram" || value === "openai" || value === "local-whisper" ? value : undefined
}

async function transcribe(body: Record<string, unknown>, options: VoiceRouteOptions): Promise<RouteReply> {
  const engine = engineIdOf(body.engine)
  if (!engine) return fail("unsupported", "unknown speech engine")
  const audio = body.audio
  if (typeof audio !== "string") return fail("unsupported", "audio must be a base64 string")
  if (audio.length > RPC_MAX_AUDIO_BASE64) return fail("too-long", "audio clip is too long for the daemon path")
  let pcm16: Uint8Array
  try {
    pcm16 = base64ToBytes(audio)
  } catch {
    return fail("unsupported", "audio must be base64 pcm16")
  }
  const lang = typeof body.lang === "string" ? body.lang : "auto"
  const rate = body.rate as number

  if (engine === "local-whisper") {
    const local = options.local ?? localSpeech()
    return { status: 200, body: await local.transcribe(pcm16, rate, lang, body.consent === true) }
  }

  const key = body.key
  if (typeof key !== "string" || key.trim() === "") return fail("no-key", "the provider key is missing")
  const getKey: KeyResolver = async () => key
  const stt = createSttEngine(engine, getKey, "dictation", options.fetch)
  try {
    const result = await stt.transcribe({ pcm16, rate, lang }, {})
    const reply: Reply = result.lang === undefined
      ? { text: result.text, ms: result.ms, engine }
      : { text: result.text, lang: result.lang, ms: result.ms, engine }
    return { status: 200, body: reply }
  } catch (err) {
    if (err instanceof VoiceError) return fail(err.code, err.message)
    return fail("provider", "transcription failed")
  }
}

let livePiper: PiperManager | undefined
const piperManager = (): PiperManager =>
  (livePiper ??= createPiperManager(liveDeps(daemonHome(), (message) => console.log(new Date().toISOString(), message))))

/** Stops the daemon's Piper process, if one runs (the daemon's shutdown calls it). */
export async function stopPiper(): Promise<void> {
  await livePiper?.stop()
}

/** Kills it without waiting, for a process 'exit' handler. */
export function stopPiperNow(): void {
  livePiper?.stopNow()
}

let liveCall: CallManager | undefined
const CALL_CONFIG_TTL_MS = 3_000
let callSource: { value: CallConfig; until: number } | undefined

/** The call's settings come from the global config here, never from the request (the model decides where the audio goes). */
async function serverCallConfig(): Promise<CallConfig> {
  if (callSource && callSource.until > Date.now()) return callSource.value
  const { config } = await loadApexConfig({ projectDir: homedir(), home: homedir(), env: process.env })
  const call = config.voice.call
  const value: CallConfig = { enabled: config.voice.enabled && call.enabled, model: call.model, brain: call.brain.enabled, silenceMs: call.silenceSeconds * 1000, workMs: call.workMinutes * 60_000, ...(call.voice ? { voice: call.voice } : {}), ...(call.instructions ? { instructions: call.instructions } : {}), ...(call.source ? { source: call.source } : {}) }
  callSource = { value, until: Date.now() + CALL_CONFIG_TTL_MS }
  return value
}

const callManager = (): CallManager =>
  (liveCall ??= createCallManager({ config: serverCallConfig, resolve: (ref) => resolveCallTarget(ref), audio: pulseAudio, socket: liveSocket, now: Date.now }))

/** Hangs up the call, if one runs (the daemon's shutdown and 'exit' handler call it). */
export function stopCall(): void {
  liveCall?.stop()
}

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string")

/** The program and the voice files of Piper. */
export interface PiperSource {
  readonly command: unknown
  readonly voices: unknown
}

const PIPER_CONFIG_TTL_MS = 3_000
let piperSource: { value: PiperSource; until: number } | undefined

/**
 * What Piper runs is decided HERE, from the global config (voice.tts.piper.command and .voices are global-only keys),
 * never by the request: a body that named the program would let any holder of the control token run one. The plugin
 * still sends its values; they are ignored, as `usage.dbPath` is (daemon/usage.ts serverDbPath).
 */
async function serverPiper(): Promise<PiperSource> {
  if (piperSource && piperSource.until > Date.now()) return piperSource.value
  // projectDir = home: no project layer, so only the global and trusted sources can answer.
  const { config } = await loadApexConfig({ projectDir: homedir(), home: homedir(), env: process.env })
  const { command, voices } = config.voice.tts.piper
  const value = { command, voices: piperVoicePaths(voices) }
  piperSource = { value, until: Date.now() + PIPER_CONFIG_TTL_MS }
  return value
}

/**
 * `{ lang, text, speed?, idleMinutes? }` → one part's audio, with the program and voices of `serverPiper`. Checked field
 * by field: the command is a short list of plain strings (no NUL), the voices absolute `.onnx` paths, the text at most
 * PIPER_TEXT_MAX.
 */
async function piperSpeak(body: Record<string, unknown>, options: VoiceRouteOptions): Promise<RouteReply> {
  const source = await (options.piperConfig ?? serverPiper)()
  const command = source.command
  if (!isStringArray(command) || command.length === 0 || command.length > 16 || command.some((part) => part.length > 1024 || part.includes("\0")) || command[0]!.trim() === "") {
    return fail("unsupported", PIPER_NOTICE.badCommand)
  }
  const voicesIn = (typeof source.voices === "object" && source.voices !== null ? source.voices : {}) as Record<string, unknown>
  const voices: { es?: string; en?: string } = {}
  for (const lang of ["es", "en"] as const) {
    const path = voicesIn[lang]
    if (path === undefined) continue
    if (typeof path !== "string" || !isAbsolute(path) || !path.toLowerCase().endsWith(".onnx") || path.includes("\0")) return fail("piper-voice", PIPER_NOTICE.badVoice)
    voices[lang] = path
  }
  const lang = body.lang === "en" ? "en" : body.lang === "es" ? "es" : undefined
  if (!lang) return fail("unsupported", "lang must be es or en")
  const text = body.text
  if (typeof text !== "string" || text.trim() === "" || text.length > PIPER_TEXT_MAX) return fail("unsupported", "text is missing or too long")
  const speed = typeof body.speed === "number" && body.speed > 0 ? body.speed : undefined
  const minutes = typeof body.idleMinutes === "number" && body.idleMinutes > 0 ? Math.min(body.idleMinutes, 24 * 60) : 10
  const reply = await (options.piper ?? piperManager()).synthesize({ command, voices, lang, text, ...(speed === undefined ? {} : { speed }), idleMs: minutes * 60_000 })
  return { status: 200, body: reply }
}

/** `/workbench/voice/call/<action>`. Replies carry fixed text only: never the key, the URL or what was said. */
async function callRoute(call: CallManager, action: string, body: Record<string, unknown>): Promise<RouteReply> {
  try {
    switch (action) {
      case "status":
        return { status: 200, body: await call.status() }
      case "start":
        return { status: 200, body: await call.start({ lang: typeof body.lang === "string" ? body.lang : "en" }) }
      case "stop":
        call.stop()
        return { status: 200, body: { ok: true } }
      case "mute":
        return { status: 200, body: { ok: call.mute(body.muted === true) } }
      case "state":
        return { status: 200, body: call.state() }
      case "result": {
        const id = typeof body.id === "string" ? body.id : ""
        const text = typeof body.text === "string" ? body.text.slice(0, 4000) : ""
        return { status: 200, body: { ok: id !== "" && call.result(id, text) } }
      }
      case "progress": {
        const id = typeof body.id === "string" ? body.id : ""
        const text = typeof body.text === "string" ? body.text.slice(0, 300) : ""
        return { status: 200, body: { ok: id !== "" && text !== "" && call.progress(id, text) } }
      }
      case "say":
      case "bye": {
        const text = typeof body.text === "string" ? body.text.slice(0, 4000) : ""
        return { status: 200, body: { ok: action === "bye" ? call.bye(text) : text !== "" && call.say(text) } }
      }
      default:
        return fail("unsupported", "unknown call action")
    }
  } catch {
    return fail("call-failed", "the call failed")
  }
}

/** Route handler for `/workbench/voice/…` (daemon/routes.ts). Null for any path it does not own. */
export function createVoiceRoute(options: VoiceRouteOptions = {}) {
  return async (method: string, pathname: string, body: Record<string, unknown>): Promise<RouteReply | null> => {
    if (method === "POST" && pathname === LOCAL_STATUS_PATH) {
      return { status: 200, body: (options.local ?? localSpeech()).status() }
    }
    if (method === "POST" && pathname.startsWith(CALL_PREFIX)) return callRoute(options.call ?? callManager(), pathname.slice(CALL_PREFIX.length), body)
    if (method === "POST" && pathname === PIPER_PATH) {
      try {
        return await piperSpeak(body, options)
      } catch {
        return fail("piper-failed", PIPER_NOTICE.failed)
      }
    }
    if (method !== "POST" || pathname !== TRANSCRIBE_PATH) return null
    try {
      return await transcribe(body, options)
    } catch {
      return fail("provider", "transcription failed")
    }
  }
}

export const voiceRoute = createVoiceRoute()

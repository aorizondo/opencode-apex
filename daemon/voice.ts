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
 * Read-aloud needs no daemon call in V1 (the system voice runs in the GUI).
 */

import { VoiceError, base64ToBytes, type KeyResolver, type SttEngine } from "../core/voice/engine.js"
import { createLocalWhisperStt, runtimeWhisperLoader } from "../core/voice/local-whisper.js"
import { LOCAL_STT_MODEL, RPC_MAX_AUDIO_BASE64, RPC_MAX_SECONDS, createSttEngine, type RemoteSttId } from "../core/voice/select.js"
import { createWhisperRuntime, ensureModel, installRuntime, runtimeStatus, singleFlight, type RuntimeIO } from "./model-runtime.js"
import type { RouteReply } from "./routes.js"

const TRANSCRIBE_PATH = "/workbench/voice/transcribe"
const LOCAL_STATUS_PATH = "/workbench/voice/local-status"
/** Rough size of the runtime plus the model, for the progress text only (about 138 MB + 139 MB). */
const LOCAL_SPEECH_TOTAL_BYTES = 280 * 1024 * 1024

export interface VoiceRouteOptions {
  /** Injected for tests. Defaults to the global fetch. */
  readonly fetch?: typeof fetch
  /** Injected for tests. Defaults to the on-disk runtime and the local Whisper engine. */
  readonly local?: LocalSpeech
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

/** Route handler for `/workbench/voice/…` (daemon/routes.ts). Null for any path it does not own. */
export function createVoiceRoute(options: VoiceRouteOptions = {}) {
  return async (method: string, pathname: string, body: Record<string, unknown>): Promise<RouteReply | null> => {
    if (method === "POST" && pathname === LOCAL_STATUS_PATH) {
      return { status: 200, body: (options.local ?? localSpeech()).status() }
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

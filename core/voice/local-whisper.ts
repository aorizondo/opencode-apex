/**
 * `core/voice/local-whisper.ts` — local STT (the default engine), interface only.
 *
 * The real transformers.js Whisper wiring comes after the probe lane. Until a loader is injected,
 * `transcribe` throws `unsupported`. The loader is the only place that imports a model runtime, so
 * this module stays dependency-free and testable.
 *
 * Audio is resampled to 16 kHz mono Float32 before the pipeline sees it (Whisper's input rate).
 * Model download and consent are the caller's job, not this module's.
 */

import {
  DEFAULT_MAX_SECONDS,
  VoiceError,
  assertPcm16,
  baseLang,
  pcm16ToFloat32,
  resampleLinear,
  type SttClip,
  type SttEngine,
  type SttResult,
} from "./engine.js"

const WHISPER_RATE = 16000

export interface WhisperOutput {
  text: string
}

/** A loaded ASR pipeline: 16 kHz mono Float32 in, text out. */
export type WhisperPipeline = (
  audio: Float32Array,
  opts: { language?: string; task: "transcribe" },
) => Promise<WhisperOutput>

/** Loads the pipeline for `model`. Injected by the caller; this module never imports a runtime. */
export type WhisperLoader = (model: string) => Promise<WhisperPipeline>

/** What the loader needs from the model runtime (daemon/model-runtime.ts, WORKBENCH D9/D11). Injected, never imported here. */
export interface WhisperRuntime {
  asr(model: string): Promise<WhisperPipeline>
}

/** The loader for a runtime: the only path from this engine to a model runtime. Installation is the runtime's job. */
export function runtimeWhisperLoader(runtime: WhisperRuntime): WhisperLoader {
  return (model) => runtime.asr(model)
}

export interface LocalWhisperOptions {
  /** Model id passed to the loader. */
  model: string
  /** Absent = not wired yet: every call throws `unsupported`. */
  load?: WhisperLoader
  /** Clip cap. Default 60 s. */
  maxSeconds?: number
}

export function createLocalWhisperStt(opts: LocalWhisperOptions): SttEngine {
  const maxSeconds = opts.maxSeconds ?? DEFAULT_MAX_SECONDS
  // Loaded once and shared. A failed load is forgotten so the next call retries.
  let ready: Promise<WhisperPipeline> | undefined

  const pipeline = (load: WhisperLoader): Promise<WhisperPipeline> => {
    ready ??= Promise.resolve()
      .then(() => load(opts.model))
      .catch(() => {
        ready = undefined
        throw new VoiceError("provider", "local whisper model failed to load")
      })
    return ready
  }

  return {
    id: "local-whisper",

    async transcribe(clip: SttClip, _call: { signal?: AbortSignal } = {}): Promise<SttResult> {
      const load = opts.load
      if (!load) throw new VoiceError("unsupported", "local whisper has no model loader wired")
      assertPcm16(clip.pcm16, clip.rate, maxSeconds)

      const started = performance.now()
      const run = await pipeline(load)
      const pcm = clip.rate === WHISPER_RATE ? clip.pcm16 : resampleLinear(clip.pcm16, clip.rate, WHISPER_RATE)
      const lang = baseLang(clip.lang)
      let out: WhisperOutput
      try {
        out = await run(pcm16ToFloat32(pcm), { task: "transcribe", ...(lang ? { language: lang } : {}) })
      } catch {
        throw new VoiceError("provider", "local whisper transcription failed")
      }
      const result: SttResult = { text: out.text.trim(), ms: Math.round(performance.now() - started) }
      return lang === undefined ? result : { ...result, lang }
    },
  }
}

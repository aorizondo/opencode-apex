/**
 * `core/voice/select.ts` — which speech engine a config value means, and how the daemon builds it.
 *
 * Config (`voice.stt.engine`) → engine id sent to the daemon → engine instance. The batch remote engines are
 * built here; `local-whisper` runs on the daemon through the on-demand WASM runtime (daemon/voice.ts,
 * whisper-base q4; the 2026-12-20 probe measured a Spanish WER of 0.34 on a synthetic clip, so accuracy is
 * limited). `openai-realtime` (the config name) maps to the OpenAI batch engine, `gpt-transcribe`, not a
 * realtime session.
 */

import { createDeepgramStt } from "./deepgram.js"
import { createOpenAiStt } from "./openai.js"
import type { KeyResolver, SttEngine } from "./engine.js"

/**
 * Longest clip the plugin → daemon path carries. The daemon's control server caps a request body at 1 MiB
 * (daemon/main.ts MAX_BODY). Base64 of 24 s of pcm16 at 16 kHz is 1,024,000 characters, which leaves room for
 * the JSON around it. `voice.maxSeconds` above this is clamped; 60 s does not fit (WORKBENCH.md §4 risk 3).
 */
export const RPC_MAX_SECONDS = 24
/** Largest base64 audio string the plugin accepts (about 24.4 s of 16 kHz pcm16). */
export const RPC_MAX_AUDIO_BASE64 = 1_040_000

export type SttEngineId = "deepgram" | "openai" | "local-whisper"
export type RemoteSttId = Exclude<SttEngineId, "local-whisper">

/** The local Whisper model (daemon/model-runtime.ts MODELS). q4 base: tiny produced repetition on Spanish. */
export const LOCAL_STT_MODEL = "whisper-base"

/** Engine id for a `voice.stt.engine` value, or undefined when no engine is meant (none). */
export function sttEngineIdOf(configEngine: string): SttEngineId | undefined {
  if (configEngine === "deepgram") return "deepgram"
  if (configEngine === "openai-realtime") return "openai"
  if (configEngine === "local-whisper") return "local-whisper"
  return undefined
}

/** Whether the config value names a remote engine that needs a provider key. */
export function isRemoteStt(configEngine: string): boolean {
  const id = sttEngineIdOf(configEngine)
  return id === "deepgram" || id === "openai"
}

/** Builds the remote engine for `id`. `getKey(credential)` must return the key for this call only. */
export function createSttEngine(id: RemoteSttId, getKey: KeyResolver, credential: string, doFetch?: typeof fetch): SttEngine {
  const opts = { getKey, credential, fetch: doFetch, maxSeconds: RPC_MAX_SECONDS }
  return id === "deepgram" ? createDeepgramStt(opts) : createOpenAiStt(opts)
}

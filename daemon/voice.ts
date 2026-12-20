/**
 * Voice engines of the daemon (WORKBENCH.md D11): the speech-to-text provider call. The plugin sends the clip, the
 * engine id and the key for this call (core/voice-client.ts); the key is used for one request and dropped.
 *
 * Replies are `{ text, lang?, ms, engine }` or `{ error, code }` with fixed text (HTTP 200, like the other wb lanes).
 * Nothing here logs the body, the audio, the transcript or the key; errors never echo provider text.
 * Read-aloud needs no daemon call in V1 (the system voice runs in the GUI).
 */

import { VoiceError, base64ToBytes, type KeyResolver } from "../core/voice/engine.js"
import { RPC_MAX_AUDIO_BASE64, createSttEngine, type SttEngineId } from "../core/voice/select.js"
import type { RouteReply } from "./routes.js"

const TRANSCRIBE_PATH = "/workbench/voice/transcribe"

export interface VoiceRouteOptions {
  /** Injected for tests. Defaults to the global fetch. */
  readonly fetch?: typeof fetch
}

type Reply = Record<string, unknown>

const fail = (code: string, error: string): RouteReply => ({ status: 200, body: { error, code } })

function engineIdOf(value: unknown): SttEngineId | undefined {
  return value === "deepgram" || value === "openai" ? value : undefined
}

async function transcribe(body: Record<string, unknown>, options: VoiceRouteOptions): Promise<RouteReply> {
  const engine = engineIdOf(body.engine)
  if (!engine) return fail("unsupported", "unknown speech engine")
  const key = body.key
  if (typeof key !== "string" || key.trim() === "") return fail("no-key", "the provider key is missing")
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
    if (method !== "POST" || pathname !== TRANSCRIBE_PATH) return null
    try {
      return await transcribe(body, options)
    } catch {
      return fail("provider", "transcription failed")
    }
  }
}

export const voiceRoute = createVoiceRoute()

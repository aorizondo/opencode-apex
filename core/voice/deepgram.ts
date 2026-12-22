/**
 * `core/voice/deepgram.ts` — batch STT with Deepgram's pre-recorded API (opt-in premium engine).
 *
 * One clip per call. Request:
 *   POST https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&language=<code|multi>
 *   Authorization: Token <key>
 *   Content-Type: audio/wav
 *   body: the clip as a WAV file (raw bytes, not multipart)
 *
 * `auto` sends `language=multi` (Nova-3 multilingual, provider-side detection). An explicit hint
 * sends the base code (`es-ES` → `language=es`).
 *
 * Sources (checked 2026-12-20):
 * - https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded
 *   (auth header `Token`, `model`, `language`, `smart_format`, raw-body upload, response shape)
 *
 * Not confirmed: that every BCP-47 code is accepted by `model=nova-3` without `language=multi`;
 * the docs say only some languages are available per model and endpoint. An unsupported code is
 * reported as `provider` (HTTP 400), with no body echoed.
 */

import {
  DEFAULT_MAX_SECONDS,
  VoiceError,
  assertPcm16,
  asList,
  asObject,
  asString,
  baseLang,
  fetchWithTimeout,
  parseJson,
  pcm16ToWav,
  providerError,
  requireKey,
  type KeyResolver,
  type SttClip,
  type SttEngine,
  type SttResult,
} from "./engine.js"

export const DEEPGRAM_ENDPOINT = "https://api.deepgram.com/v1/listen"

export interface DeepgramOptions {
  getKey: KeyResolver
  /** Apex credential name that holds the Deepgram key. Read on every call. */
  credential: string
  /** Injected for tests. Defaults to the global fetch. */
  fetch?: typeof fetch
  /** Default "nova-3". */
  model?: string
  /** Per-request timeout. Default 30 s. */
  timeoutMs?: number
  /** Clip cap. Default 60 s. */
  maxSeconds?: number
}

/** Pulls the transcript and language out of a pre-recorded response. Anything missing is a provider error. */
export function parseDeepgramResponse(body: unknown): { text: string; lang?: string } {
  const channel = asObject(asList(asObject(asObject(body)?.results)?.channels)[0])
  const alternative = asObject(asList(channel?.alternatives)[0])
  const text = asString(alternative?.transcript)
  if (text === undefined) throw new VoiceError("provider", "Deepgram returned no transcript field")
  const lang = asString(asList(alternative?.languages)[0]) ?? asString(channel?.detected_language)
  return lang === undefined ? { text: text.trim() } : { text: text.trim(), lang }
}

export function createDeepgramStt(opts: DeepgramOptions): SttEngine {
  const doFetch = opts.fetch ?? fetch
  const model = opts.model ?? "nova-3"
  const timeoutMs = opts.timeoutMs ?? 30_000
  const maxSeconds = opts.maxSeconds ?? DEFAULT_MAX_SECONDS

  return {
    id: "deepgram",

    async transcribe(clip: SttClip, call: { signal?: AbortSignal } = {}): Promise<SttResult> {
      assertPcm16(clip.pcm16, clip.rate, maxSeconds)
      const key = await requireKey(opts.getKey, opts.credential, "Deepgram")
      const lang = baseLang(clip.lang)
      const query = new URLSearchParams({ model, smart_format: "true", language: lang ?? "multi" })

      const started = performance.now()
      const res = await fetchWithTimeout(
        doFetch,
        `${DEEPGRAM_ENDPOINT}?${query.toString()}`,
        {
          method: "POST",
          headers: { Authorization: `Token ${key}`, "Content-Type": "audio/wav" },
          body: pcm16ToWav(clip.pcm16, clip.rate),
        },
        { timeoutMs, signal: call.signal },
      )
      if (!res.ok) throw providerError("Deepgram", res.status)

      const parsed = parseDeepgramResponse(await parseJson(res, "Deepgram"))
      return { ...parsed, ms: Math.round(performance.now() - started) }
    },
  }
}

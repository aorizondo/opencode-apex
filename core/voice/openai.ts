/**
 * `core/voice/openai.ts` — batch STT with OpenAI's file transcription API (opt-in second engine).
 *
 * One clip per call. Request:
 *   POST https://api.openai.com/v1/audio/transcriptions
 *   Authorization: Bearer <key>
 *   Content-Type: multipart/form-data (set by fetch with its boundary)
 *   fields: file (the clip as clip.wav, audio/wav), model=gpt-transcribe, response_format=json,
 *           languages[]=<code> (omitted for `auto`, so the provider detects)
 *
 * Sources (checked 2026-12-20):
 * - https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create.md
 *   (`gpt-transcribe` for files; `languages` is the array hint for gpt-transcribe; response `text`
 *   and `languages[].code`; `response_format` json)
 * - https://developers.openai.com/api/docs/models/gpt-transcribe.md (file and realtime-transcription
 *   endpoints; `v1/audio/transcriptions` supported)
 * - https://developers.openai.com/api/docs/guides/speech-to-text (25 MB file limit, wav accepted)
 *
 * Not confirmed: that the multipart field name `languages[]` (the docs show `[]` for array fields
 * in their curl examples but do not show a curl for `languages`) is accepted as-is. Not checked:
 * `gpt-live-transcribe`; it is realtime-only per the research digest, so it is not used here.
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

export const OPENAI_TRANSCRIBE_ENDPOINT = "https://api.openai.com/v1/audio/transcriptions"

export interface OpenAiOptions {
  getKey: KeyResolver
  /** Apex credential name that holds the OpenAI key. Read on every call. */
  credential: string
  /** Injected for tests. Defaults to the global fetch. */
  fetch?: typeof fetch
  /** Default "gpt-transcribe". */
  model?: string
  /** Per-request timeout. Default 30 s. */
  timeoutMs?: number
  /** Clip cap. Default 60 s. */
  maxSeconds?: number
}

/** Pulls the transcript and language out of a json response. Anything missing is a provider error. */
export function parseOpenAiResponse(body: unknown): { text: string; lang?: string } {
  const text = asString(asObject(body)?.text)
  if (text === undefined) throw new VoiceError("provider", "OpenAI returned no text field")
  const lang = asString(asObject(asList(asObject(body)?.languages)[0])?.code)
  return lang === undefined ? { text: text.trim() } : { text: text.trim(), lang }
}

export function createOpenAiStt(opts: OpenAiOptions): SttEngine {
  const doFetch = opts.fetch ?? fetch
  const model = opts.model ?? "gpt-transcribe"
  const timeoutMs = opts.timeoutMs ?? 30_000
  const maxSeconds = opts.maxSeconds ?? DEFAULT_MAX_SECONDS

  return {
    id: "openai",

    async transcribe(clip: SttClip, call: { signal?: AbortSignal } = {}): Promise<SttResult> {
      assertPcm16(clip.pcm16, clip.rate, maxSeconds)
      const key = await requireKey(opts.getKey, opts.credential, "OpenAI")

      const form = new FormData()
      form.append("file", new Blob([pcm16ToWav(clip.pcm16, clip.rate)], { type: "audio/wav" }), "clip.wav")
      form.append("model", model)
      form.append("response_format", "json")
      const lang = baseLang(clip.lang)
      if (lang !== undefined) form.append("languages[]", lang)

      const started = performance.now()
      const res = await fetchWithTimeout(
        doFetch,
        OPENAI_TRANSCRIBE_ENDPOINT,
        { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form },
        { timeoutMs, signal: call.signal },
      )
      if (!res.ok) throw providerError("OpenAI", res.status)

      const parsed = parseOpenAiResponse(await parseJson(res, "OpenAI"))
      return { ...parsed, ms: Math.round(performance.now() - started) }
    },
  }
}

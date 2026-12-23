/**
 * `core/voice/openai-speech.ts` — read-aloud through any server that speaks OpenAI's speech route
 * (`voice.tts.engine` = openai): Kokoro-FastAPI, Speaches, a Piper OpenAI server, or OpenAI itself.
 *
 * apex sends the request itself (unlike the `model` engine, which goes through OpenCode's speech route), so the
 * server's Bearer key is read from the apex credential store and sent only here. Request, per part:
 *   POST <base>/v1/audio/speech
 *   content-type: application/json
 *   Authorization: Bearer <key>          (only when voice.tts.openai.credential is set)
 *   body: { model, input, voice?, response_format: <voice.tts.openai.format>, speed?, stream: false }
 *
 * Mixed Spanish and English (voice.tts.openai.mixed) sends its Spanish parts with English terms to the phoneme
 * route of the same server instead (Kokoro-FastAPI): POST <base>/dev/phonemize, then POST <base>/dev/generate_from_phonemes
 * with { phonemes, voice, response_format } (core/wb-voice-rpc.ts). Its reply is WAV from Kokoro, or the format the
 * server returns; audio is recognised by its bytes (audioKindOf in core/voice/speech.ts), never by the content-type.
 *
 * `redirect: "error"`: a redirect would send the key to another host, so it fails instead. The reply is capped at
 * OPENAI_SPEECH_MAX_BYTES. Nothing here logs text, audio, the key or the URL's credentials. Pure apart from `fetch`,
 * which is injected, so tests fake it.
 */

/** The speech route, appended to the configured base URL. */
export const OPENAI_SPEECH_PATH = "/v1/audio/speech"
/** Most audio (or error body) read from one reply. */
export const OPENAI_SPEECH_MAX_BYTES = 20 * 1024 * 1024

/** Hosts where plain http is allowed: the server runs on this machine. */
const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"])

export interface SpeechTarget {
  /** The origin only (scheme, host, port): the one thing a notice or a consent prompt may show. */
  readonly origin: string
  /** The full speech URL the requests are sent to. */
  readonly endpoint: string
}

/** The Kokoro-FastAPI phoneme routes, under the same base as the speech route (mixed-language reads only). */
export type DevRoute = "phonemize" | "generate_from_phonemes"

/**
 * voice.tts.openai.url → the speech endpoint. A trailing `/` or `/v1` is dropped, so both forms work. Only https
 * is accepted, and http only for loopback. Returns the reason as a code when the URL cannot be used. Pure.
 */
export function speechTargetOf(raw: string | undefined): SpeechTarget | "unset" | "invalid" | "insecure" | "credentials" {
  const text = (raw ?? "").trim()
  if (text === "") return "unset"
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return "invalid"
  }
  if (url.username !== "" || url.password !== "") return "credentials"
  if (url.protocol === "http:") {
    if (!LOOPBACK.has(url.hostname)) return "insecure"
  } else if (url.protocol !== "https:") {
    return "invalid"
  }
  let route = url.pathname.replace(/\/+$/, "")
  if (route.endsWith("/v1")) route = route.slice(0, -3)
  route = route.replace(/\/+$/, "")
  const base = `${url.origin}${route}`
  return { origin: url.origin, endpoint: `${base}${OPENAI_SPEECH_PATH}` }
}

/** The URL of a phoneme route, from the speech URL of the same server. Pure. */
export function devEndpointOf(endpoint: string, route: DevRoute): string {
  return `${endpoint.slice(0, endpoint.length - OPENAI_SPEECH_PATH.length)}/dev/${route}`
}

/** The IPA of a `/dev/phonemize` reply, or undefined when the reply has none. Pure. */
export function phonemesOf(bytes: Uint8Array): string | undefined {
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (typeof body !== "object" || body === null) return undefined
    const phonemes = (body as Record<string, unknown>).phonemes
    return typeof phonemes === "string" ? phonemes : undefined
  } catch {
    return undefined
  }
}

/** The JSON body of one request. `speed` and `voice` are present only when set. */
export interface OpenAiSpeechBody {
  model: string
  input: string
  voice?: string
  response_format: "mp3" | "opus" | "wav"
  speed?: number
  /** Always false: streamed WAVs can carry placeholder sizes (repairWavSizes). Servers that do not know it ignore it. */
  stream: false
}

/** The JSON body of a phoneme route's generate request: Kokoro's IPA, interleaved (core/voice/code-switch.ts). */
export interface OpenAiPhonemesBody {
  phonemes: string
  voice?: string
  response_format: "mp3" | "opus" | "wav"
}

/**
 * A WAV whose RIFF or data size is a placeholder (0, 0xFFFFFFFF, or larger than the bytes received) gets both sizes
 * rewritten from the real length, so players accept it. Any other input is returned as it is. Pure.
 */
export function repairWavSizes(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 12) return bytes
  const tag = (offset: number): string => String.fromCharCode(...bytes.subarray(offset, offset + 4))
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return bytes
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const placeholder = (size: number, room: number): boolean => size === 0 || size === 0xffffffff || size > room
  let offset = 12
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(offset)
    const size = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (id === "data") {
      const room = bytes.byteLength - start
      if (!placeholder(size, room) && !placeholder(view.getUint32(4, true), bytes.byteLength - 8)) return bytes
      const out = bytes.slice()
      const fixed = new DataView(out.buffer)
      fixed.setUint32(4, out.byteLength - 8, true)
      fixed.setUint32(offset + 4, room, true)
      return out
    }
    if (size > bytes.byteLength - start) return bytes
    offset = start + size + (size % 2)
  }
  return bytes
}

export interface OpenAiSpeechRequest {
  readonly fetch: typeof fetch
  readonly endpoint: string
  /** The JSON body: an OpenAiSpeechBody, or a phoneme route's body. */
  readonly body: object
  /** The Bearer key. Undefined: no Authorization header. */
  readonly key?: string
  readonly timeoutMs: number
  /** The read's stop signal. */
  readonly signal: AbortSignal
}

/** `reply`: the server answered (any status, body capped). The rest are transport outcomes. */
export type OpenAiSpeechReply =
  | { readonly kind: "reply"; readonly status: number; readonly bytes: Uint8Array }
  | { readonly kind: "timeout" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "too-large" }

/**
 * One request to the speech server. The timeout covers the reply and its body; the stop signal aborts both. A
 * redirect, a refused connection or any other transport failure is `unreachable`. Never throws.
 */
export async function openAiSpeak(req: OpenAiSpeechRequest): Promise<OpenAiSpeechReply> {
  const ctl = new AbortController()
  let timedOut = false
  const onStop = (): void => ctl.abort()
  if (req.signal.aborted) ctl.abort()
  req.signal.addEventListener("abort", onStop)
  const timer = setTimeout(() => {
    timedOut = true
    ctl.abort()
  }, req.timeoutMs)
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (req.key !== undefined) headers.authorization = `Bearer ${req.key}`
  try {
    const res = await req.fetch(req.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(req.body),
      redirect: "error",
      signal: ctl.signal,
    })
    const bytes = await readCapped(res, OPENAI_SPEECH_MAX_BYTES)
    if (bytes === undefined) return { kind: "too-large" }
    return { kind: "reply", status: res.status, bytes }
  } catch {
    return { kind: timedOut ? "timeout" : "unreachable" }
  } finally {
    clearTimeout(timer)
    req.signal.removeEventListener("abort", onStop)
  }
}

/** The whole body, or undefined when it is larger than `max` (the read is then cancelled). */
async function readCapped(res: Response, max: number): Promise<Uint8Array | undefined> {
  const reader = res.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => undefined)
      return undefined
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

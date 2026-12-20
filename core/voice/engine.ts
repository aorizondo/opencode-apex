/**
 * `core/voice/engine.ts` — contract for the voice engines (STT and TTS), their registry, and the
 * pure audio helpers they share. No provider code here.
 *
 * Audio is pcm16 mono, little-endian. Nothing in this module or in the engines logs text, audio
 * or keys. Engines get their API keys through a caller-supplied `getKey(credentialName)`; a key is
 * never kept on an engine and never reaches an error message.
 *
 * Run: bun test/wb-voice.test.ts
 */

/** Default cap for one push-to-talk clip (`voice.maxSeconds`). */
export const DEFAULT_MAX_SECONDS = 60

const BYTES_PER_SAMPLE = 2

export type VoiceErrorCode = "no-key" | "too-long" | "provider" | "network" | "unsupported"

/**
 * Every error an engine throws. The message is fixed text written by this code: it never carries
 * a key, audio or a transcript, and never echoes a provider response body.
 */
export class VoiceError extends Error {
  readonly code: VoiceErrorCode
  readonly status: number | undefined

  constructor(code: VoiceErrorCode, message: string, status?: number) {
    super(message)
    this.name = "VoiceError"
    this.code = code
    this.status = status
  }
}

/** Resolves an apex credential by name. Returns undefined when the credential is not stored. */
export type KeyResolver = (credentialName: string) => Promise<string | undefined>

export interface SttClip {
  pcm16: Uint8Array
  rate: number
  /** BCP-47 hint such as "es" or "es-ES", or "auto" for provider detection. */
  lang: string
}

export interface SttResult {
  text: string
  /** Language the provider reports, when it reports one. */
  lang?: string
  /** Wall time of the call in milliseconds. */
  ms: number
}

export interface SttEngine {
  readonly id: string
  transcribe(clip: SttClip, opts: { signal?: AbortSignal }): Promise<SttResult>
}

export interface TtsRequest {
  text: string
  lang: string
  voice?: string
}

export interface TtsAudio {
  pcm16: Uint8Array
  rate: number
}

export interface TtsEngine {
  readonly id: string
  /** null = the caller uses the system voice. */
  speak(req: TtsRequest): Promise<TtsAudio | null>
}

export interface VoiceRegistry {
  registerStt(engine: SttEngine): void
  registerTts(engine: TtsEngine): void
  stt(id: string): SttEngine
  tts(id: string): TtsEngine
  sttIds(): string[]
  ttsIds(): string[]
}

/** Engines by id. Registering an id twice is an error; looking up an unknown id is `unsupported`. */
export function createVoiceRegistry(): VoiceRegistry {
  const stt = new Map<string, SttEngine>()
  const tts = new Map<string, TtsEngine>()

  const lookup = <T>(map: Map<string, T>, kind: string, id: string): T => {
    const engine = map.get(id)
    if (!engine) throw new VoiceError("unsupported", `unknown ${kind} engine`)
    return engine
  }

  const add = <T extends { id: string }>(map: Map<string, T>, kind: string, engine: T): void => {
    if (map.has(engine.id)) throw new VoiceError("unsupported", `${kind} engine already registered`)
    map.set(engine.id, engine)
  }

  return {
    registerStt: (engine) => add(stt, "stt", engine),
    registerTts: (engine) => add(tts, "tts", engine),
    stt: (id) => lookup(stt, "stt", id),
    tts: (id) => lookup(tts, "tts", id),
    sttIds: () => [...stt.keys()],
    ttsIds: () => [...tts.keys()],
  }
}

/** Language hint → provider code: "es-ES" → "es". "auto" or empty → undefined (provider detects). */
export function baseLang(lang: string): string | undefined {
  const tag = lang.trim().toLowerCase()
  if (!tag || tag === "auto") return undefined
  return tag.split(/[-_]/)[0]
}

/** Seconds in a pcm16 mono buffer of `byteLength` bytes at `rate` Hz. */
export function pcm16Seconds(byteLength: number, rate: number): number {
  return byteLength / BYTES_PER_SAMPLE / rate
}

/**
 * Rejects a clip before any network call: empty, odd byte count, bad rate, or longer than
 * `maxSeconds` (`too-long`).
 */
export function assertPcm16(pcm16: Uint8Array, rate: number, maxSeconds: number = DEFAULT_MAX_SECONDS): void {
  if (!Number.isInteger(rate) || rate <= 0) throw new VoiceError("unsupported", "sample rate must be a positive integer")
  if (pcm16.byteLength === 0) throw new VoiceError("unsupported", "empty audio clip")
  if (pcm16.byteLength % BYTES_PER_SAMPLE !== 0) throw new VoiceError("unsupported", "pcm16 byte count must be even")
  if (pcm16Seconds(pcm16.byteLength, rate) > maxSeconds) {
    throw new VoiceError("too-long", `audio clip is longer than ${maxSeconds} s`)
  }
}

/** Bytes → standard base64 (RPC payloads, `voice.transcribe` / `voice.speak`). */
export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Standard base64 → bytes. Malformed input throws TypeError (a caller bug, not a provider error). */
export function base64ToBytes(b64: string): Uint8Array {
  if (!BASE64.test(b64)) throw new TypeError("invalid base64 payload")
  return new Uint8Array(Buffer.from(b64, "base64"))
}

/** pcm16 mono → WAV container (44-byte RIFF header + data). */
export function pcm16ToWav(pcm16: Uint8Array, rate: number): Uint8Array {
  const out = new Uint8Array(44 + pcm16.byteLength)
  const view = new DataView(out.buffer)
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i)
  }
  ascii(0, "RIFF")
  view.setUint32(4, 36 + pcm16.byteLength, true)
  ascii(8, "WAVE")
  ascii(12, "fmt ")
  view.setUint32(16, 16, true) // fmt chunk size
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * BYTES_PER_SAMPLE, true) // byte rate
  view.setUint16(32, BYTES_PER_SAMPLE, true) // block align
  view.setUint16(34, 16, true) // bits per sample
  ascii(36, "data")
  view.setUint32(40, pcm16.byteLength, true)
  out.set(pcm16, 44)
  return out
}

/** pcm16 mono → Float32 samples in [-1, 1) (local models). */
export function pcm16ToFloat32(pcm16: Uint8Array): Float32Array {
  const count = pcm16.byteLength >> 1
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)
  const out = new Float32Array(count)
  for (let i = 0; i < count; i++) out[i] = view.getInt16(i * BYTES_PER_SAMPLE, true) / 32768
  return out
}

/**
 * Linear-interpolation resampler for pcm16 mono. 16 kHz → 24 kHz gives 1.5× the samples.
 * Good enough for speech; not a band-limited resampler.
 */
export function resampleLinear(pcm16: Uint8Array, fromRate: number, toRate: number): Uint8Array {
  if (fromRate === toRate) return pcm16.slice()
  const inCount = pcm16.byteLength >> 1
  const outCount = Math.round((inCount * toRate) / fromRate)
  const inView = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)
  const out = new Uint8Array(outCount * BYTES_PER_SAMPLE)
  const outView = new DataView(out.buffer)
  const step = fromRate / toRate
  for (let i = 0; i < outCount; i++) {
    const pos = i * step
    const i0 = Math.min(Math.floor(pos), inCount - 1)
    const i1 = Math.min(i0 + 1, inCount - 1)
    const frac = pos - i0
    const s0 = inView.getInt16(i0 * BYTES_PER_SAMPLE, true)
    const s1 = inView.getInt16(i1 * BYTES_PER_SAMPLE, true)
    const value = Math.round(s0 + (s1 - s0) * frac)
    outView.setInt16(i * BYTES_PER_SAMPLE, Math.max(-32768, Math.min(32767, value)), true)
  }
  return out
}

/** Maps a non-2xx provider status to a VoiceError with a fixed message. The body is never read. */
export function providerError(provider: string, status: number): VoiceError {
  if (status === 401 || status === 403) return new VoiceError("no-key", `${provider} rejected the API key`, status)
  if (status === 429) return new VoiceError("provider", `${provider} rate limit reached`, status)
  return new VoiceError("provider", `${provider} returned HTTP ${status}`, status)
}

/** Reads the API key for `credentialName`, or throws `no-key`. The key is trimmed and never logged. */
export async function requireKey(getKey: KeyResolver, credentialName: string, provider: string): Promise<string> {
  const key = (await getKey(credentialName))?.trim()
  if (!key) throw new VoiceError("no-key", `${provider} API key is not configured`)
  return key
}

/**
 * fetch with a timeout and the caller's AbortSignal. Any transport failure, timeout or
 * cancellation becomes `network`. The underlying error is dropped on purpose (it can carry URLs).
 */
export async function fetchWithTimeout(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<Response> {
  if (opts.signal?.aborted) throw new VoiceError("network", "request cancelled")
  const ctl = new AbortController()
  let timedOut = false
  const onCaller = (): void => ctl.abort()
  opts.signal?.addEventListener("abort", onCaller, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    ctl.abort()
  }, opts.timeoutMs)
  try {
    return await doFetch(url, { ...init, signal: ctl.signal })
  } catch {
    const reason = opts.signal?.aborted ? "request cancelled" : timedOut ? "request timed out" : "network request failed"
    throw new VoiceError("network", reason)
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener("abort", onCaller)
  }
}

/** Parses a 2xx JSON body. A body that is not JSON is a provider error, and its text is not echoed. */
export async function parseJson(res: Response, provider: string): Promise<unknown> {
  try {
    return await res.json()
  } catch {
    throw new VoiceError("provider", `${provider} returned an unreadable response`, res.status)
  }
}

/** Narrowing helpers for untrusted provider JSON. */
export const asObject = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
export const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
export const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)

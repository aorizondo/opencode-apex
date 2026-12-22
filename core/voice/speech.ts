/**
 * `core/voice/speech.ts` — read-aloud through the speech models OpenCode connects (`voice.tts.engine` = model).
 *
 * apex holds no speech key: OpenCode resolves the provider's key for `POST /api/experimental/generate/speech`
 * (SpeechRequest in @opencode/schema generate.ts). The reply is the audio bytes, one request per chunk of at most
 * SPEECH_MAX_CHARS characters. This module is pure: the request body, the audio kind by magic bytes, the joining
 * of the chunks and the list of models. The HTTP calls live behind `SpeechPort` (core/wb-voice-rpc.ts), so tests
 * fake them. Nothing here logs text or audio.
 *
 * Provider traps (checked live 2026-12-22 against OpenCode 2.6.6):
 *   - google: the body is raw 16-bit little-endian mono PCM at 24 kHz under `content-type: audio/mpeg`. Google
 *     rejects an explicit `format` ("only accepts raw PCM as an explicit format; omit it"), so google gets no
 *     `format` and no `language`.
 *   - other providers: `format: "wav"`, and `language` only when the person asked for one.
 */

/** How long one chunk may take before the reply falls back to the system voice. */
export const SPEECH_TIMEOUT_MS = 60_000
/** Longest text sent in one request. Above this, text is split at sentence ends. */
export const SPEECH_MAX_CHARS = 2000
/** Read-aloud parts (splitSpeechParts): each part is one request and plays while the next one is generated. */
export const SPEECH_PART_MIN = 250
export const SPEECH_PART_MAX = 400
/** Sample rate of Google's raw PCM. */
export const GOOGLE_PCM_RATE = 24000
/** The speech route, relative to the OpenCode server. */
export const SPEECH_PATH = "/api/experimental/generate/speech"

export interface SpeechModelRef {
  providerID: string
  id: string
}

/** `providerID/modelID` → its parts. The model ID may hold slashes; the provider ID may not. Undefined when malformed. */
export function parseModelRef(ref: string | undefined): SpeechModelRef | undefined {
  if (typeof ref !== "string") return undefined
  const trimmed = ref.trim()
  const slash = trimmed.indexOf("/")
  if (slash <= 0 || slash === trimmed.length - 1) return undefined
  return { providerID: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) }
}

export interface SpeechBody {
  model: SpeechModelRef
  text: string
  voice?: string
  speed?: number
  instructions?: string
  format?: string
  language?: string
}

export interface SpeechBodyOptions {
  model: SpeechModelRef
  text: string
  voice?: string
  speed?: number
  instructions?: string
  /** The language the person asked for (es, en…). Undefined for auto: the model detects it. */
  language?: string
}

/** The JSON body of one speech request. Pure. */
export function speechBody(opts: SpeechBodyOptions): SpeechBody {
  const body: SpeechBody = { model: { providerID: opts.model.providerID, id: opts.model.id }, text: opts.text }
  if (opts.voice) body.voice = opts.voice
  if (opts.speed !== undefined) body.speed = opts.speed
  if (opts.instructions) body.instructions = opts.instructions
  if (opts.model.providerID !== "google") {
    body.format = "wav"
    if (opts.language) body.language = opts.language
  }
  return body
}

export type AudioKind = "wav" | "mp3" | "ogg" | "pcm"

/**
 * The kind of one reply by its first bytes, not by its content-type (Google's raw PCM comes as audio/mpeg).
 * RIFF → wav, OggS → ogg, ID3 or an MPEG frame sync → mp3; anything else is raw PCM. For google, anything that
 * is not RIFF or OggS is PCM, so its PCM never looks like an MPEG frame.
 */
export function audioKindOf(bytes: Uint8Array, providerID?: string): AudioKind {
  const at = (i: number): number => (i < bytes.length ? bytes[i]! : -1)
  if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46) return "wav"
  if (at(0) === 0x4f && at(1) === 0x67 && at(2) === 0x67 && at(3) === 0x53) return "ogg"
  if (providerID === "google") return "pcm"
  if (at(0) === 0x49 && at(1) === 0x44 && at(2) === 0x33) return "mp3"
  if (at(0) === 0xff && bytes.length > 1 && (at(1) & 0xe0) === 0xe0) return "mp3"
  return "pcm"
}

/** The 16-byte body of a PCM `fmt ` chunk. */
export function pcmFmt(rate: number, channels = 1, bits = 16): Uint8Array {
  const out = new Uint8Array(16)
  const view = new DataView(out.buffer)
  view.setUint16(0, 1, true) // PCM
  view.setUint16(2, channels, true)
  view.setUint32(4, rate, true)
  view.setUint32(8, (rate * channels * bits) / 8, true)
  view.setUint16(12, (channels * bits) / 8, true)
  view.setUint16(14, bits, true)
  return out
}

/** A WAV file: 44-byte RIFF header with a 16-byte `fmt ` body, then the data. */
export function wavWith(fmt: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(44 + data.byteLength)
  const view = new DataView(out.buffer)
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i)
  }
  ascii(0, "RIFF")
  view.setUint32(4, 36 + data.byteLength, true)
  ascii(8, "WAVE")
  ascii(12, "fmt ")
  view.setUint32(16, 16, true)
  out.set(fmt.subarray(0, 16), 20)
  ascii(36, "data")
  view.setUint32(40, data.byteLength, true)
  out.set(data, 44)
  return out
}

/** The `fmt ` body and `data` of a WAV file, or undefined when it is not one this module can join. */
export function readWav(bytes: Uint8Array): { fmt: Uint8Array; data: Uint8Array } | undefined {
  if (bytes.byteLength < 12) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (offset: number): string => String.fromCharCode(...bytes.subarray(offset, offset + 4))
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return undefined
  let fmt: Uint8Array | undefined
  let data: Uint8Array | undefined
  let offset = 12
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(offset)
    const size = view.getUint32(offset + 4, true)
    const start = offset + 8
    const end = Math.min(start + size, bytes.byteLength)
    if (id === "fmt ") fmt = bytes.slice(start, end)
    if (id === "data") data = bytes.slice(start, end)
    offset = start + size + (size % 2)
  }
  return fmt && data && fmt.byteLength === 16 ? { fmt, data } : undefined
}

export interface SpeechPart {
  bytes: Uint8Array
  kind: AudioKind
}

const MIME: Record<AudioKind, string> = { wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", pcm: "audio/wav" }

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((value, index) => value === b[index])
}

/**
 * Joins the chunks of one reply into one playable file. One chunk passes through (WAV and MP3 as they are; raw
 * PCM is wrapped in a 24 kHz mono 16-bit WAV). Several WAV or PCM chunks with the same format become one WAV; several
 * MP3 chunks are concatenated. Anything else (mixed kinds, differing formats, several Ogg files) cannot be joined:
 * undefined, and the caller falls back to the system voice with a notice.
 */
export function joinSpeech(parts: readonly SpeechPart[]): { bytes: Uint8Array; mime: string } | undefined {
  if (parts.length === 0) return undefined
  if (parts.length === 1) {
    const [only] = parts as [SpeechPart]
    if (only.kind === "wav") return { bytes: only.bytes, mime: MIME.wav }
    if (only.kind === "mp3") return { bytes: only.bytes, mime: MIME.mp3 }
    if (only.kind === "ogg") return { bytes: only.bytes, mime: MIME.ogg }
  }
  if (parts.every((part) => part.kind === "mp3")) {
    return { bytes: concat(parts.map((part) => part.bytes)), mime: MIME.mp3 }
  }
  if (!parts.every((part) => part.kind === "wav" || part.kind === "pcm")) return undefined
  const wavs: Array<{ fmt: Uint8Array; data: Uint8Array }> = []
  for (const part of parts) {
    if (part.kind === "pcm") {
      wavs.push({ fmt: pcmFmt(GOOGLE_PCM_RATE), data: part.bytes })
      continue
    }
    const wav = readWav(part.bytes)
    if (!wav) return undefined
    wavs.push(wav)
  }
  const fmt = wavs[0]!.fmt
  if (!wavs.every((wav) => sameBytes(wav.fmt, fmt))) return undefined
  return { bytes: wavWith(fmt, concat(wavs.map((wav) => wav.data))), mime: MIME.wav }
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

/**
 * Splits text into pieces of at most `max` characters, at sentence ends where possible. A sentence longer than
 * `max` is cut at the last space before the limit (or hard-cut when there is none). Pure; nothing is dropped.
 */
export function splitForSpeech(text: string, max: number = SPEECH_MAX_CHARS): string[] {
  const sentences = text.split(/(?<=[.!?…])\s+/).filter((s) => s.trim() !== "")
  const pieces: string[] = []
  let current = ""
  const flush = (): void => {
    if (current !== "") pieces.push(current)
    current = ""
  }
  for (const raw of sentences) {
    let sentence = raw.trim()
    while (sentence.length > max) {
      const cut = sentence.lastIndexOf(" ", max)
      const at = cut > 0 ? cut : max
      flush()
      pieces.push(sentence.slice(0, at).trim())
      sentence = sentence.slice(at).trim()
    }
    if (current !== "" && current.length + 1 + sentence.length > max) flush()
    current = current === "" ? sentence : `${current} ${sentence}`
  }
  flush()
  return pieces
}

/**
 * Read-aloud parts: whole sentences packed to 250-400 characters, so the first part is short enough to start soon
 * and each part is one speech request. A sentence longer than `max` is cut by splitForSpeech (the hard limit).
 * Parts are at least `min` long except the last one. Pure; nothing is dropped.
 */
export function splitSpeechParts(text: string, min: number = SPEECH_PART_MIN, max: number = SPEECH_PART_MAX): string[] {
  const pieces: string[] = []
  let current = ""
  for (const sentence of text.split(/(?<=[.!?…])\s+/)) {
    for (const piece of splitForSpeech(sentence, max)) {
      if (current !== "" && current.length + 1 + piece.length > max) {
        pieces.push(current)
        current = ""
      }
      current = current === "" ? piece : `${current} ${piece}`
      if (current.length >= min) {
        pieces.push(current)
        current = ""
      }
    }
  }
  if (current !== "") pieces.push(current)
  return pieces
}

/** One speech model of the list (`voice.models`). */
export interface SpeechModelOption {
  ref: string
  name: string
}

/**
 * The speech models of a `GET /api/model?types=speech` reply (`{ location, data: [...] }`, or a bare array).
 * Pure: entries without a provider or an ID are dropped; the ref is `providerID/id`, the form `voice.tts.model` takes.
 */
export function speechModelsOf(body: unknown): SpeechModelOption[] {
  const list: unknown[] = Array.isArray(body)
    ? body
    : typeof body === "object" && body !== null && Array.isArray((body as { data?: unknown }).data)
      ? ((body as { data: unknown[] }).data)
      : []
  const out: SpeechModelOption[] = []
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue
    const entry = item as Record<string, unknown>
    if (typeof entry.type === "string" && entry.type !== "speech") continue
    if (typeof entry.providerID !== "string" || typeof entry.id !== "string") continue
    if (entry.providerID === "" || entry.id === "") continue
    const name = typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name : entry.id
    out.push({ ref: `${entry.providerID}/${entry.id}`, name })
  }
  return out
}

/** The HTTP side of read-aloud: fake in tests, OpenCode's server in production (core/wb-voice-rpc.ts). */
export interface SpeechPort {
  /** POST the speech route for one chunk. `null`: the OpenCode server is not reachable. Stops at `signal`. */
  speak(body: SpeechBody, signal: AbortSignal): Promise<{ status: number; bytes: Uint8Array } | null>
  /** GET the speech models. `null`: not reachable, or the server answered with an error. */
  models(): Promise<unknown>
}

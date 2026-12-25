/**
 * `core/voice/speech.ts` — read-aloud and dictation through the models OpenCode lists (`voice.tts.model`, `voice.stt.model`).
 *
 * apex holds no speech key: OpenCode resolves the provider's key for `POST /api/experimental/generate/speech`
 * (SpeechRequest in @opencode/schema generate.ts) and `.../generate/transcription`. The speech reply is the audio
 * bytes, one request per part. This module is pure: the request bodies, the audio kind by magic bytes, the joining
 * of the chunks and the list of models. The HTTP calls live behind `SpeechPort` (core/wb-voice-rpc.ts), so tests
 * fake them. Nothing here logs text or audio.
 *
 * Provider traps (checked against OpenCode 2.6.6 to 2.6.7, 2026-12-24):
 *   - google: the body is raw 16-bit little-endian mono PCM at 24 kHz under `content-type: audio/mpeg`. Google
 *     rejects an explicit `format` ("only accepts raw PCM as an explicit format; omit it"), so google gets no `format`.
 *   - `language` is not sent: the OpenAI-compatible speech protocol answers 400 "does not support language".
 */

import type { Upstream } from "./stream.js"

/** How long one part may take before the read ends with a notice. */
export const SPEECH_TIMEOUT_MS = 60_000
/** Longest text sent in one request. Above this, text is split at sentence ends. */
export const SPEECH_MAX_CHARS = 2000
/** Read-aloud parts (splitSpeechParts): each part is one request and plays while the next one is generated. */
/** Shortest part a cut may leave (the last part may be shorter). */
export const SPEECH_PART_MIN = 25
/** Longest part, reached by the ramp. */
export const SPEECH_PART_MAX = 400
/** How read-aloud parts are packed (splitSpeechLangParts). Default: the ramp, with SPEECH_PART_MIN. */
export interface SpeechPartOptions {
  /** false: every part targets `max` (no ramp), and a part fills to `min` before it closes. */
  readonly ramp?: boolean
  readonly min?: number
}
/** The speech model's packing (the 2.4.x rule): parts of 250 to 400 characters, no ramp, no server prefetch. */
export const SPEECH_MODEL_PART_OPTIONS: SpeechPartOptions = { ramp: false, min: 250 }
/** Longest first part: short, so the first sound comes early. */
export const SPEECH_FIRST_MAX = 110
/** Target size of the first part (the ramp starts here). */
export const SPEECH_FIRST_TARGET = 80
/** A part under this share of its target takes the head of the next sentence rather than close short. */
export const SPEECH_FILL = 0.6
/** How much each part's target grows over the one before it (the ramp). */
export const SPEECH_GROWTH = 1.4
/** Sample rate of Google's raw PCM. */
export const GOOGLE_PCM_RATE = 24000
/** The speech route, relative to the OpenCode server. */
export const SPEECH_PATH = "/api/experimental/generate/speech"
/** The transcription route. */
export const TRANSCRIPTION_PATH = "/api/experimental/generate/transcription"
/** One dictated clip: the model reads up to 24 s of audio (a self-hosted one may be slow). */
export const TRANSCRIPTION_TIMEOUT_MS = 60_000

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
}

export interface SpeechBodyOptions {
  model: SpeechModelRef
  text: string
  voice?: string
  speed?: number
  instructions?: string
  /** The audio asked from the model (voice.tts.format). */
  format: string
}

/** The JSON body of one speech request. Pure. */
export function speechBody(opts: SpeechBodyOptions): SpeechBody {
  const body: SpeechBody = { model: { providerID: opts.model.providerID, id: opts.model.id }, text: opts.text }
  if (opts.voice) body.voice = opts.voice
  if (opts.speed !== undefined) body.speed = opts.speed
  if (opts.instructions) body.instructions = opts.instructions
  if (opts.model.providerID !== "google") body.format = opts.format
  return body
}

/** The JSON body of one transcription request (TranscriptionRequest in @opencode/schema generate.ts). */
export interface TranscriptionBody {
  model: SpeechModelRef
  audio: { data: string; mime: string; name: string }
  language?: string
  prompt?: string
}

/** `wavBase64`: the clip as a WAV file, base64. `language`: an explicit code (es, en…), undefined for auto. Pure. */
export function transcriptionBody(opts: { model: SpeechModelRef; wavBase64: string; language?: string; prompt?: string }): TranscriptionBody {
  const body: TranscriptionBody = { model: { providerID: opts.model.providerID, id: opts.model.id }, audio: { data: opts.wavBase64, mime: "audio/wav", name: "dictation.wav" } }
  if (opts.language) body.language = opts.language
  if (opts.prompt) body.prompt = opts.prompt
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
 * undefined, and the caller ends the read with a notice.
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

/** The target size of part `index` (0-based) of the ramp: SPEECH_FIRST_TARGET, growing by SPEECH_GROWTH, up to `max`. */
export function speechPartTarget(index: number, max: number = SPEECH_PART_MAX): number {
  const ramp = Math.min(max, Math.round(SPEECH_FIRST_TARGET * SPEECH_GROWTH ** index))
  return index === 0 ? Math.min(ramp, SPEECH_FIRST_MAX) : ramp
}

/** A read-aloud part with the language its sentences are read in. */
export interface SpeechLangPart<L extends string = string> {
  readonly text: string
  readonly lang: L
}

/**
 * Read-aloud parts, ramped, each with one language: sentences of different languages never share a part (`langOf`
 * says each sentence's language). Part i has a target size (speechPartTarget): whole sentences are merged into it while
 * the total stays within the target, and it closes when the next sentence would exceed it or has another language. A
 * sentence longer than the target is cut at a clause mark, else at a space (a word is never cut unless it has no space
 * at all). A short leftover at the end joins the previous part when that stays within `max` and the language is the same.
 * Joined with spaces, the parts give the text, whitespace-normalised. Pure.
 */
export function splitSpeechLangParts<L extends string>(text: string, langOf: (sentence: string) => L, max: number = SPEECH_PART_MAX, opts: SpeechPartOptions = {}): SpeechLangPart<L>[] {
  const ramp = opts.ramp !== false
  const floor = ramp ? SPEECH_PART_MIN : (opts.min ?? SPEECH_PART_MIN)
  const queue: SpeechLangPart<L>[] = text
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .map((s) => ({ text: s, lang: langOf(s) }))
  const parts: SpeechLangPart<L>[] = []
  let cur = ""
  let lang: L | undefined
  const flush = (): void => {
    if (cur !== "" && lang !== undefined) parts.push({ text: cur, lang })
    cur = ""
    lang = undefined
  }
  while (queue.length > 0) {
    const target = ramp ? speechPartTarget(parts.length, max) : max
    const fill = ramp ? SPEECH_FILL * target : floor
    const next = queue[0]!
    if (cur === "") {
      if (next.text.length <= target) {
        cur = next.text
        lang = next.lang
        queue.shift()
      } else {
        const [head, tail] = cutHead(next.text, target)
        cur = head
        lang = next.lang
        queue[0] = { text: tail, lang: next.lang }
      }
      continue
    }
    if (next.lang !== lang) {
      flush()
      continue
    }
    if (cur.length + 1 + next.text.length <= target) {
      cur = `${cur} ${next.text}`
      queue.shift()
      continue
    }
    if (cur.length < fill) {
      // A part under SPEECH_FILL of its target takes the head of the next sentence (cut at a clause or space).
      const [head, tail] = cutHead(next.text, target - cur.length - 1)
      if (head !== "" && cur.length + 1 + head.length >= fill) {
        cur = `${cur} ${head}`
        queue[0] = { text: tail, lang: next.lang }
        flush()
        continue
      }
    }
    flush()
  }
  flush()
  const last = parts[parts.length - 1]
  const before = parts[parts.length - 2]
  if (last !== undefined && before !== undefined && last.text.length < floor && before.lang === last.lang && before.text.length + 1 + last.text.length <= max) {
    parts.splice(-2, 2, { text: `${before.text} ${last.text}`, lang: before.lang })
  }
  return parts
}

/** Read-aloud parts of one language (no language split): the texts of splitSpeechLangParts. Pure. */
export function splitSpeechParts(text: string, max: number = SPEECH_PART_MAX, opts?: SpeechPartOptions): string[] {
  return splitSpeechLangParts(text, () => "", max, opts).map((part) => part.text)
}
/** Linked read-aloud (voice.tts.linked): part 0 holds its first sentence and the next ones while the total stays within this. */
export const SPEECH_LINKED_FIRST = 160
/** Part 1 stays within this: it is made while the short part 0 plays, so a slow network must not leave a gap. */
export const SPEECH_LINKED_SECOND = 240

/** Where a sentence ends inside a line: after `!?…`, or after `.` when the next word does not start in lower case ("p. ej.", "etc."). */
const LINKED_SENTENCE_BREAK = /(?<=[!?…])\s+|(?<=\.)\s+(?=[^\p{Ll}\s])/u

/** A sentence, or a piece of a cut one. `end`: a newline follows ("line"), a space in the same line ("sentence"), or the rest of a cut sentence ("cut"). */
interface LinkedUnit<L extends string> {
  readonly text: string
  readonly lang: L
  readonly end: "line" | "sentence" | "cut"
}

/**
 * Linked read-aloud parts (voice.tts.linked): whole sentences, cut only when one alone is longer than `max` (at a clause
 * mark, else at a space, as splitSpeechLangParts does), or when it opens the read and is longer than SPEECH_LINKED_SECOND (at
 * a clause mark, so the sound starts soon; with no mark it stays whole). Part 0 is its first sentence plus the following ones while the total
 * stays within SPEECH_LINKED_FIRST, part 1 the same within SPEECH_LINKED_SECOND; later parts hold whole sentences up to `max`. A newline (a run counts as one) ends a
 * sentence and stays in the part as one "\n"; a line with no final mark gets a "." when another line follows. Sentences of
 * different languages never share a part. A part whose paragraph goes on in the next part ends with "," instead of "."
 * (or gets one when it has no mark); "?", "!", ":", ";", a paragraph end and a language change keep their mark. Pure.
 */
export function splitSpeechLinkedParts<L extends string>(text: string, langOf: (sentence: string) => L, max: number = SPEECH_PART_MAX): SpeechLangPart<L>[] {
  const units: LinkedUnit<L>[] = []
  // One character is kept free for the "," that may end a part, so a part with it still fits in max.
  const room = max - 1
  const lines = text.replace(/\r\n?/g, "\n").split(/\n+/).map((line) => line.trim()).filter((line) => line !== "")
  lines.forEach((line, lineIndex) => {
    const sentences = line.split(LINKED_SENTENCE_BREAK).map((sentence) => sentence.trim()).filter((sentence) => sentence !== "")
    const lastSentence = sentences.length - 1
    if (lineIndex < lines.length - 1 && !/[.!?…:;]$/.test(sentences[lastSentence]!)) sentences[lastSentence] += "."
    sentences.forEach((sentence, index) => {
      const pieces: string[] = []
      // One language per sentence, also when it is cut: the voice must not change in the middle of it.
      const lang = langOf(sentence)
      let rest = sentence
      if (units.length === 0 && rest.length > SPEECH_LINKED_SECOND) {
        // The read opens with a long sentence: its first clauses go alone, so the first sound does not wait for all of it.
        const at = Math.max(...[",", ";", ":"].map((mark) => rest.lastIndexOf(`${mark} `, SPEECH_LINKED_FIRST - 1)))
        if (at + 1 >= SPEECH_PART_MIN) {
          pieces.push(rest.slice(0, at + 1))
          rest = rest.slice(at + 2).trim()
        }
      }
      while (rest.length > room) {
        const [head, tail] = cutHead(rest, room)
        pieces.push(head)
        rest = tail
      }
      pieces.push(rest)
      pieces.forEach((piece, at) => {
        const end = at < pieces.length - 1 ? "cut" : index === lastSentence ? "line" : "sentence"
        units.push({ text: piece, lang, end })
      })
    })
  })
  const groups: LinkedUnit<L>[][] = []
  let cur: LinkedUnit<L>[] = []
  let size = 0
  for (const unit of units) {
    const target = groups.length === 0 ? SPEECH_LINKED_FIRST : groups.length === 1 ? Math.min(SPEECH_LINKED_SECOND, room) : room
    if (cur.length > 0 && (unit.lang !== cur[0]!.lang || size + 1 + unit.text.length > target)) {
      groups.push(cur)
      cur = []
      size = 0
    }
    size = cur.length === 0 ? unit.text.length : size + 1 + unit.text.length
    cur.push(unit)
  }
  if (cur.length > 0) groups.push(cur)
  return groups.map((group, index) => {
    let text = ""
    group.forEach((unit, at) => {
      if (at > 0) text += group[at - 1]!.end === "line" ? "\n" : " "
      text += unit.text
    })
    const lang = group[0]!.lang
    const next = groups[index + 1]?.[0]
    if (next !== undefined && next.lang === lang && group[group.length - 1]!.end !== "line") text = continuedPart(text)
    return { text, lang }
  })
}

/** The end of a part whose paragraph goes on: "." becomes ","; no mark gets ","; "?", "!", ":", ";" and "…" stay. */
function continuedPart(text: string): string {
  if (text.endsWith(".")) return `${text.slice(0, -1)},`
  return /[,;:!?…]$/.test(text) ? text : `${text},`
}

/**
 * The head of `text` that fits `limit` characters, and the rest. The head ends at the last clause mark (`,;:`)
 * from SPEECH_PART_MIN on, else at the last space; with neither, it is hard-cut at `limit`. Pure.
 */
function cutHead(text: string, limit: number): [string, string] {
  if (text.length <= limit) return [text, ""]
  let clause = -1
  let space = -1
  for (let i = 1; i <= limit && i < text.length; i++) {
    if (!/\s/.test(text[i]!)) continue
    if (i >= SPEECH_PART_MIN && /[,;:]/.test(text[i - 1]!)) clause = i
    space = i
  }
  const at = clause > 0 ? clause : space > 0 ? space : limit
  return [text.slice(0, at).trim(), text.slice(at).trim()]
}

/** One model of the list (`voice.models`): a speech model (read-aloud) or a transcription model (dictation). */
export interface SpeechModelOption {
  ref: string
  name: string
  kind: "speech" | "transcription"
}

/**
 * The voice models of a `GET /api/model?types=speech&types=transcription` reply (`{ location, data: [...] }`, or a bare array).
 * Pure: entries without a provider or an ID are dropped; the ref is `providerID/id`, the form `voice.tts.model` and
 * `voice.stt.model` take.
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
    if (entry.type !== "speech" && entry.type !== "transcription") continue
    if (typeof entry.providerID !== "string" || typeof entry.id !== "string") continue
    if (entry.providerID === "" || entry.id === "") continue
    const name = typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name : entry.id
    out.push({ ref: `${entry.providerID}/${entry.id}`, name, kind: entry.type })
  }
  return out
}

/** The HTTP side of read-aloud: fake in tests, OpenCode's server in production (core/wb-voice-rpc.ts). */
export interface SpeechPort {
  /** POST the speech route for one chunk. `null`: the OpenCode server is not reachable. Stops at `signal`. */
  speak(body: SpeechBody, signal: AbortSignal): Promise<{ status: number; bytes: Uint8Array } | null>
  /** POST the speech route and hand the audio over as it arrives (streaming read-aloud). Absent: no streaming. `null`: not reachable. */
  stream?(body: SpeechBody, signal: AbortSignal): Promise<Upstream | null>
  /** POST the transcription route for one clip. `null`: the OpenCode server is not reachable (or did not answer in time). */
  transcribe(body: TranscriptionBody): Promise<{ status: number; body: unknown } | null>
  /** GET the speech and transcription models. `null`: not reachable, or the server answered with an error. */
  models(): Promise<unknown>
}

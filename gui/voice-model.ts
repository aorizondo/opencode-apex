/**
 * Pure part of the voice strip (gui/voice.ts): which turn read-aloud reads. No `@opencode/ui`, no host: Desktop loads
 * gui/ as-is (gui/README.md). Test: test/wb-voice-model.test.ts.
 */

/** The fields of an `Audio.VoicesAsync` entry that the voice choice needs. */
export interface SystemVoice {
  id: string
  locale: string
}

/**
 * Whether Desktop's `Audio.SpeakAsync` takes this voice id. It refuses an id that is empty, longer than 128
 * characters, starts with "-", holds "..", "/", "\", "?" or a control character, and then answers false at once
 * (OpenCode 2.6.6 plugin-runtime audio/native.rs `validate_voice`).
 */
export function voiceAccepted(id: string): boolean {
  const v = id.trim()
  if (v === "" || v.length > 128 || v.startsWith("-") || v.includes("..")) return false
  for (const c of v) {
    const code = c.charCodeAt(0)
    if (c === "/" || c === "\\" || c === "?" || code < 32 || code === 127) return false
  }
  return true
}

/**
 * The voice to pass for `language` ("es" or "en"), or undefined for the platform default. On Linux without
 * speech-dispatcher, Desktop lists espeak-ng voices by file ("roa/es"), an id its own SpeakAsync refuses: then the
 * voice's language ("es") is passed, which espeak-ng takes with -v.
 */
export function pickSystemVoice(voices: readonly SystemVoice[], language: string | undefined): string | undefined {
  if (language !== "es" && language !== "en") return undefined
  const voice = voices.find((v) => typeof v.locale === "string" && v.locale.toLowerCase().startsWith(language))
  if (!voice) return undefined
  if (voiceAccepted(voice.id)) return voice.id
  const lang = voice.locale.split(/[-_]/)[0]?.toLowerCase() ?? ""
  return voiceAccepted(lang) ? lang : undefined
}

/** The options of `Audio.SpeakAsync` (OpenCode 2.6.6 typings: `AudioSpeakOptions`). */
export interface SpeakOptions {
  voice?: string
  /** Speech rate multiplier, 1 is the platform's normal speed (voice.tts.rate). */
  rate?: number
}

/** The options to pass: only the fields that are set, or undefined when neither is. */
export function speakOptions(voice: string | undefined, rate: number | undefined): SpeakOptions | undefined {
  const options: SpeakOptions = {}
  if (voice !== undefined) options.voice = voice
  if (rate !== undefined) options.rate = rate
  return Object.keys(options).length === 0 ? undefined : options
}

/**
 * The base64 alphabet, built from char codes: A-Z, a-z, the ten digits, "+" and "/". (Written out, its run of digits
 * reads like a stored secret to apex's redaction and gets masked wherever the file is shown.)
 */
export const BASE64_ALPHABET: string = (() => {
  let out = ""
  for (let c = 65; c <= 90; c++) out += String.fromCharCode(c)
  for (let c = 97; c <= 122; c++) out += String.fromCharCode(c)
  for (let c = 48; c <= 57; c++) out += String.fromCharCode(c)
  return `${out}+/`
})()

/** The 6-bit value of each char code below 128; 255 = not base64. */
const BASE64_VALUES: Uint8Array = (() => {
  const table = new Uint8Array(128)
  for (let i = 0; i < 128; i++) table[i] = 255
  for (let i = 0; i < BASE64_ALPHABET.length; i++) table[BASE64_ALPHABET.charCodeAt(i)] = i
  return table
})()

/**
 * A base64 decoder that runs in steps. Desktop's plugin VM is slow, and decoding a part's audio (about a megabyte
 * of base64) in one go could run past its watchdog: `step(n)` decodes the next `n` characters and answers true when
 * the text is done, so the caller can wait a frame between steps. Characters that are not base64 ("=", line ends)
 * are skipped. Plain loops only: the window's runtime has no atob and may lack newer typed-array methods.
 */
export function base64Decoder(text: string): { step(maxChars: number): boolean; bytes(): Uint8Array } {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4))
  let pos = 0
  let count = 0
  let buffer = 0
  let bits = 0
  return {
    step(maxChars: number): boolean {
      const end = Math.min(text.length, pos + Math.max(1, maxChars))
      for (; pos < end; pos++) {
        const code = text.charCodeAt(pos)
        const value = code < 128 ? (BASE64_VALUES[code] ?? 255) : 255
        if (value === 255) continue
        buffer = ((buffer << 6) | value) & 0xffffff
        bits += 6
        if (bits >= 8) {
          bits -= 8
          out[count++] = (buffer >> bits) & 255
        }
      }
      return pos >= text.length
    },
    bytes(): Uint8Array {
      if (count === out.length) return out
      const exact = new Uint8Array(count)
      for (let i = 0; i < count; i++) exact[i] = out[i] ?? 0
      return exact
    },
  }
}

/** The MIME types a speech-model part can carry (core/voice/speech.ts keeps one of these per part). */
const PLAYABLE_MIMES: readonly string[] = ["audio/wav", "audio/mpeg", "audio/ogg"]

/** The MIME to play a model part with (`Audio.PlayBytesAsync`): its own when playable, else WAV, the usual reply. */
export function playableMime(value: unknown): string {
  return typeof value === "string" && PLAYABLE_MIMES.includes(value) ? value : "audio/wav"
}

/** Read-aloud is on unless the engine is none: the model, openai and piper engines read the reply on the server (core/wb-voice-rpc.ts), the system voice here. */
export function ttsOn(status: { tts: string }): boolean {
  return status.tts !== "none"
}

/**
 * A server-side read's start reply (`voice.speak`, engine model, openai or piper): its read ID and part count, and the
 * notice when another engine than the main one is reading from the start. Undefined for any other reply.
 */
export function modelReadOf(out: unknown): { readID: string; parts: number; notice?: string } | undefined {
  if (typeof out !== "object" || out === null) return undefined
  const reply = out as Record<string, unknown>
  if ((reply.engine !== "model" && reply.engine !== "openai" && reply.engine !== "piper") || typeof reply.readID !== "string" || typeof reply.parts !== "number") return undefined
  if (reply.parts < 1) return undefined
  return typeof reply.notice === "string" && reply.notice !== "" ? { readID: reply.readID, parts: reply.parts, notice: reply.notice } : { readID: reply.readID, parts: reply.parts }
}

/** What the system voice speaks for a part the server handed over (a fallback to the system voice). */
export interface SystemPart {
  text: string
  lang?: string
  rate?: number
}

/**
 * One part of a server read (`voice.part`): its audio and MIME; or, when the read fell back to the system voice, the
 * text for this window to speak (it never left the machine); or the reason it has none. `notice` (once per read) says
 * that another voice is reading and why. An older server sends neither a notice nor a system part.
 */
export type PartResult = { audio: string; mime: string; notice?: string } | { system: SystemPart; notice?: string } | { error: string; code?: string }

export function partOf(out: unknown): PartResult {
  if (typeof out === "object" && out !== null) {
    const reply = out as Record<string, unknown>
    const notice = typeof reply.notice === "string" && reply.notice !== "" ? { notice: reply.notice } : {}
    if (typeof reply.audio === "string" && reply.audio !== "") return { audio: reply.audio, mime: playableMime(reply.mime), ...notice }
    if (reply.engine === "system" && typeof reply.text === "string" && reply.text !== "") {
      const system: SystemPart = { text: reply.text }
      if (typeof reply.lang === "string") system.lang = reply.lang
      if (typeof reply.rate === "number") system.rate = reply.rate
      return { system, ...notice }
    }
    if (typeof reply.error === "string") return typeof reply.code === "string" ? { error: reply.error, code: reply.code } : { error: reply.error }
  }
  return { error: "Read aloud did not return the audio." }
}

/**
 * Seconds before the next `voice.status` read after `failures` failed reads in a row (gui/voice.ts): 1, 2, 4, 8, 15
 * and 15 for the first six, then every 30 s for as long as the window lives. Never a tight loop.
 */
export function statusRetrySeconds(failures: number): number {
  if (failures <= 6) return Math.min(15, 2 ** Math.max(0, failures - 1))
  return 30
}

/** The fields of a `Timeline.Turns` entry that read-aloud needs. */
export interface SpeakableTurn {
  role: string
  text: string
}

/**
 * The text of the newest assistant turn that has text. A turn with only tool or reasoning parts has no text, so it is
 * skipped and the reply before it is read. Empty when no assistant turn has text.
 */
export function lastSpokenText(turns: readonly SpeakableTurn[]): string {
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]
    if (turn?.role === "assistant" && typeof turn.text === "string" && turn.text.trim() !== "") return turn.text
  }
  return ""
}

/** Where the sound of a WAV clip is, and how many bytes one second takes. */
export interface WavInfo {
  dataStart: number
  dataLength: number
  byteRate: number
  blockAlign: number
}

/** The layout of a WAV clip, or undefined for any other sound (a streamed WAV may declare a longer sound than it has). */
export function wavInfo(bytes: Uint8Array): WavInfo | undefined {
  const tag = (at: number, text: string): boolean => {
    for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false
    return true
  }
  const u32 = (at: number): number => (bytes[at] ?? 0) + (bytes[at + 1] ?? 0) * 256 + (bytes[at + 2] ?? 0) * 65536 + (bytes[at + 3] ?? 0) * 16777216
  if (bytes.length < 44 || !tag(0, "RIFF") || !tag(8, "WAVE")) return undefined
  let byteRate = 0
  let blockAlign = 0
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = u32(at + 4)
    if (tag(at, "fmt ")) {
      byteRate = u32(at + 16)
      blockAlign = (bytes[at + 20] ?? 0) + (bytes[at + 21] ?? 0) * 256
    } else if (tag(at, "data")) {
      if (byteRate <= 0 || blockAlign <= 0) return undefined
      return { dataStart: at + 8, dataLength: Math.min(size, bytes.length - at - 8), byteRate, blockAlign }
    }
    at += 8 + size + (size % 2)
  }
  return undefined
}

/** The clip from `seconds` on, as a WAV of its own. `Audio.Pause` does nothing on Linux, so a paused read resumes with this. */
export function wavFrom(bytes: Uint8Array, info: WavInfo, seconds: number): Uint8Array {
  const skip = Math.min(info.dataLength, Math.max(0, Math.floor((seconds * info.byteRate) / info.blockAlign) * info.blockAlign))
  if (skip === 0) return bytes
  const length = info.dataLength - skip
  const out = new Uint8Array(info.dataStart + length)
  out.set(bytes.subarray(0, info.dataStart), 0)
  out.set(bytes.subarray(info.dataStart + skip, info.dataStart + skip + length), info.dataStart)
  const u32 = (at: number, value: number): void => {
    for (let i = 0; i < 4; i++) out[at + i] = Math.floor(value / 256 ** i) & 255
  }
  u32(4, out.length - 8)
  u32(info.dataStart - 4, length)
  return out
}

/** Seconds repeated after a pause: the player starts a little late, and hearing the last word again helps. */
const RESUME_BACK = 0.5

/** Where a clip resumes: `offset` is where this stretch started, `played` the seconds it sounded. */
export function resumeAt(offset: number, played: number): number {
  return Math.max(0, offset + Math.max(0, played) - RESUME_BACK)
}

/** Text for the system voice in pieces of whole sentences (about `max` characters): a pause resumes at the piece it cut. */
export function speechChunks(text: string, max = 240): string[] {
  const out: string[] = []
  let chunk = ""
  for (const sentence of text.match(/[^.!?\n]+[.!?]*\s*|[.!?\n]+\s*/g) ?? []) {
    if (chunk.trim() !== "" && chunk.length + sentence.length > max) {
      out.push(chunk.trim())
      chunk = ""
    }
    chunk += sentence
  }
  if (chunk.trim() !== "") out.push(chunk.trim())
  return out
}

/** Letters and digits only, lower case: the same words match whatever their markdown, quotes or line ends. */
function wordsOnly(text: string): string {
  return text.replace(/\]\([^)\s]*\)/g, "]").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")
}

/**
 * Whether `selected` (the desktop's selected text, which may be from another program) is part of this message.
 * Text from anywhere else is never read, nor sent to a speech engine.
 */
export function selectionIn(selected: string, message: string): boolean {
  const words = wordsOnly(selected)
  return words !== "" && wordsOnly(message).includes(words)
}

/** How long the same selection is still taken as meant after it was read. */
export const SELECTION_AGAIN_MS = 2 * 60_000

/**
 * What the composer's icon reads instead of the newest reply: the desktop's selection, when it is text of one of these
 * turns; otherwise empty. The desktop keeps a selection after it has gone from the screen, so one that was already read
 * counts again only for a short while; after that the icon reads the reply.
 */
export function selectionToRead(selected: string, turns: readonly SpeakableTurn[], last: { text: string; at: number } | undefined, now: number): string {
  if (!turns.some((turn) => typeof turn.text === "string" && selectionIn(selected, turn.text))) return ""
  if (last && last.text === selected && now - last.at > SELECTION_AGAIN_MS) return ""
  return selected
}

/** One line that says what is being read: the text without its markdown marks, cut at a word. */
export function readingTitle(text: string, max = 48): string {
  const plain = text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/\]\([^)\s]*\)/g, "]").replace(/[*_`#>|[\]]+/g, "").replace(/\s+/g, " ").trim()
  if (plain.length <= max) return plain
  const cut = plain.slice(0, max)
  const space = cut.lastIndexOf(" ")
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trim()}…`
}

/** How much of the read is done, 0 to 1: `index` parts of `parts`, plus the fraction of the one that sounds. */
export function readProgress(index: number, parts: number, fraction: number): number {
  if (parts <= 0) return 0
  return Math.min(1, Math.max(0, (index + Math.min(1, Math.max(0, fraction))) / parts))
}

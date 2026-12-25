/**
 * `core/voice/engine.ts` — the pure audio helpers of dictation: clip checks, base64, WAV wrapping. No provider code
 * and no network: dictation and read-aloud call OpenCode's speech routes (core/wb-voice-rpc.ts).
 *
 * Audio is pcm16 mono, little-endian. Nothing here logs text or audio.
 */

/** Default cap for one push-to-talk clip (`voice.maxSeconds`). */
export const DEFAULT_MAX_SECONDS = 60

const BYTES_PER_SAMPLE = 2

export type VoiceErrorCode = "too-long" | "unsupported"

/** The error of a clip check. The message is fixed text: it never carries audio or a transcript. */
export class VoiceError extends Error {
  readonly code: VoiceErrorCode

  constructor(code: VoiceErrorCode, message: string) {
    super(message)
    this.name = "VoiceError"
    this.code = code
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

/**
 * `core/voice/engine.ts` — two small pure helpers of read-aloud: the language hint and base64. No provider code and no network:
 * read-aloud calls OpenCode's speech route (core/wb-voice-rpc.ts). Dictation is not apex's job any more (2.4.42), so the clip
 * checks and the WAV wrapping that served it are gone.
 */

/** Language hint → provider code: "es-ES" → "es". "auto" or empty → undefined (provider detects). */
export function baseLang(lang: string): string | undefined {
  const tag = lang.trim().toLowerCase()
  if (!tag || tag === "auto") return undefined
  return tag.split(/[-_]/)[0]
}

/** Bytes → standard base64 (RPC payloads, `voice.part`). */
export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
}

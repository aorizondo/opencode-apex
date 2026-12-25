/**
 * `core/voice/engine.ts` — the pure audio helpers of dictation: the WAV wrapper, the clip cap, base64 and the language hint.
 * No network and no keys.
 *
 * Run: bun test/wb-voice.test.ts
 */

import { VoiceError, assertPcm16, base64ToBytes, baseLang, bytesToBase64, pcm16ToWav } from "../core/voice/engine.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const ascii = (bytes: Uint8Array, offset: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(offset, offset + length))

const pcmOf = (samples: number[]): Uint8Array => {
  const out = new Uint8Array(samples.length * 2)
  const view = new DataView(out.buffer)
  samples.forEach((s, i) => view.setInt16(i * 2, s, true))
  return out
}

async function errorOf(run: () => Promise<unknown>): Promise<VoiceError | undefined> {
  try {
    await run()
    return undefined
  } catch (err) {
    return err instanceof VoiceError ? err : undefined
  }
}

// ===========================================================================
console.log("\n## WAV")

const wav = pcm16ToWav(pcmOf([1, -2]), 16000)
const wavView = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
check("WAV: 44-byte header + data", wav.byteLength === 48)
check("WAV: RIFF/WAVE/fmt /data tags", ascii(wav, 0, 4) === "RIFF" && ascii(wav, 8, 4) === "WAVE" && ascii(wav, 12, 4) === "fmt " && ascii(wav, 36, 4) === "data")
check("WAV: RIFF size = 36 + data", wavView.getUint32(4, true) === 40)
check("WAV: PCM, mono, 16 bit", wavView.getUint16(20, true) === 1 && wavView.getUint16(22, true) === 1 && wavView.getUint16(34, true) === 16)
check("WAV: sample rate and byte rate", wavView.getUint32(24, true) === 16000 && wavView.getUint32(28, true) === 32000)
check("WAV: block align 2, data size 4", wavView.getUint16(32, true) === 2 && wavView.getUint32(40, true) === 4)
check("WAV: data bytes follow the header", wav.subarray(44).every((b, i) => b === pcmOf([1, -2])[i]))

// ===========================================================================
console.log("\n## Cap")

check("cap: exactly 60 s is accepted", (await errorOf(async () => assertPcm16(new Uint8Array(60 * 16000 * 2), 16000))) === undefined)
const tooLong = await errorOf(async () => assertPcm16(new Uint8Array(61 * 16000 * 2), 16000))
check("cap: 61 s rejected as too-long", tooLong?.code === "too-long")
const overridden = await errorOf(async () => assertPcm16(new Uint8Array(11 * 16000 * 2), 16000, 10))
check("cap: maxSeconds override", overridden?.code === "too-long")
check("cap: odd byte count unsupported", (await errorOf(async () => assertPcm16(new Uint8Array(3), 16000)))?.code === "unsupported")
check("cap: empty clip unsupported", (await errorOf(async () => assertPcm16(new Uint8Array(0), 16000)))?.code === "unsupported")
check("cap: bad rate unsupported", (await errorOf(async () => assertPcm16(new Uint8Array(4), 0)))?.code === "unsupported")

// ===========================================================================
console.log("\n## Base64")

const every = new Uint8Array(256).map((_, i) => i)
check("base64: round trip of all byte values", base64ToBytes(bytesToBase64(every)).join() === every.join())
check("base64: known value", bytesToBase64(new Uint8Array([72, 105])) === "SGk=")
check("base64: empty round trip", base64ToBytes("").byteLength === 0)
let badB64 = false
try {
  base64ToBytes("not base64!")
} catch (err) {
  badB64 = err instanceof TypeError
}
check("base64: malformed input is a TypeError", badB64)

// ===========================================================================
console.log("\n## Language hint")

check("lang: auto → undefined", baseLang("auto") === undefined && baseLang("") === undefined)
check("lang: es-ES → es", baseLang("es-ES") === "es")
check("lang: en → en", baseLang("en") === "en")

console.log(`\n${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)

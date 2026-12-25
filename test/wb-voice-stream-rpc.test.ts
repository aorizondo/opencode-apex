/**
 * Streaming read-aloud through the `voice.*` handlers (core/wb-voice-rpc.ts): when `voice.speak` offers a stream, what the
 * stream asks the speech route for, what the player gets at the loopback URL, how a stop, a pause, a quota limit and each kind
 * of failure end, and that the part-by-part path (`voice.part`) then goes on without repeating or losing text. The window's
 * decision (gui/voice-model.ts `streamNext`) is the one the window uses. A fake speech port, real loopback HTTP. No sound.
 *
 * Run: bun test/wb-voice-stream-rpc.test.ts
 */

import { createVoiceHandlers, type VoiceDeps } from "../core/wb-voice-rpc.js"
import { pcmFmt, wavWith, type SpeechBody, type SpeechPort } from "../core/voice/speech.js"
import type { Upstream } from "../core/voice/stream.js"
import { streamAllowed, streamNext, streamStateOf, streamUrlOf, wavFrom, wavInfo } from "../gui/voice-model.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail !== "" ? ` — ${String(detail)}` : ""}`)
  }
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
type Reply = Record<string, unknown>

const RATE = 24000
const MODEL = "opencode/kokoro-82m"
const SECRET = "TOPSECRET-XYZ"
/** The sound of a text: a tone that depends on the text, so a part heard twice, or out of order, shows. */
const seedOf = (text: string): number => [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 9973, 7)
const soundOf = (text: string, seconds = 0.5): Uint8Array => {
  const n = Math.round(seconds * RATE)
  const out = new Uint8Array(n * 2)
  const view = new DataView(out.buffer)
  const seed = seedOf(text)
  for (let i = 0; i < n; i++) view.setInt16(i * 2, ((i * 17 + seed * 13) % 30000) - 15000, true)
  return out
}
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let at = 0
  for (const p of parts) (out.set(p, at), (at += p.length))
  return out
}
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i])
const b64 = (bytes: Uint8Array): Uint8Array => new Uint8Array(Buffer.from(Buffer.from(bytes).toString("base64"), "base64"))
const decoded = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "base64"))

interface Fake {
  port: SpeechPort
  /** Bodies of the whole-clip requests and of the streamed ones. */
  whole: SpeechBody[]
  streamed: SpeechBody[]
  aborted: number[]
}

/** A speech port. `reply` decides what a streamed part answers (default: the part's sound, in 4800-byte chunks, `everyMs` apart). */
function fake(opts: { stream?: boolean; everyMs?: number; seconds?: number; reply?: (body: SpeechBody, index: number, signal: AbortSignal) => Upstream | null } = {}): Fake {
  const whole: SpeechBody[] = []
  const streamed: SpeechBody[] = []
  const aborted: number[] = []
  const port: SpeechPort = {
    async speak(body) {
      whole.push(body)
      // The part-by-part path answers a WAV of the same sound (24 kHz mono, as the model's PCM is wrapped).
      return { status: 200, bytes: wavWith(pcmFmt(RATE, 1), soundOf(body.text, opts.seconds)) }
    },
    async transcribe() {
      return null
    },
    async models() {
      return null
    },
  }
  if (opts.stream !== false) {
    port.stream = async (body, signal) => {
      const index = streamed.length
      streamed.push(body)
      signal.addEventListener("abort", () => aborted.push(index), { once: true })
      if (opts.reply) return opts.reply(body, index, signal)
      const data = soundOf(body.text, opts.seconds)
      return {
        status: 200,
        type: "audio/pcm",
        chunks: (async function* () {
          for (let at = 0; at < data.length; at += 4800) {
            if (signal.aborted) return
            yield data.subarray(at, at + 4800)
            if (opts.everyMs) await sleep(opts.everyMs)
          }
        })(),
      }
    }
  }
  return { port, whole, streamed, aborted }
}

function handlersOf(f: Fake, tts: Record<string, unknown> = {}, over: Partial<VoiceDeps> = {}) {
  let approvals = 0
  const deps: VoiceDeps = {
    config: () => ({ enabled: true, stt: { lang: "auto" }, tts: { model: MODEL, linked: false, stream: "auto", ...tts }, maxSeconds: 60 }) as unknown as ReturnType<VoiceDeps["config"]>,
    approve: async () => (approvals++, "once"),
    redactor: () => (text: string) => text.split(SECRET).join("[SECRET:hidden]"),
    speech: () => f.port,
    speechTimeoutMs: 400,
    streamLeadSeconds: 1000,
    ...over,
  }
  return { h: createVoiceHandlers(deps), approvals: () => approvals }
}

const SENTENCES = (n: number): string => Array.from({ length: n }, (_, i) => `Esta es la frase número ${i} y tiene bastante texto para llenar una parte entera de la lectura en voz alta, sin más.`).join(" ")
const TWO_PARTS = SENTENCES(6)

async function speak(h: ReturnType<typeof createVoiceHandlers>, text = TWO_PARTS, extra: Reply = {}): Promise<Reply> {
  return (await h["voice.speak"]!({ text, sessionID: "ses_1", directory: "/p", ...extra })) as Reply
}

async function fetchStream(h: ReturnType<typeof createVoiceHandlers>, readID: string): Promise<{ url: string | undefined; status: number; audio: Uint8Array }> {
  const url = streamUrlOf(await h["voice.stream"]!({ readID }))
  if (!url) return { url, status: 0, audio: new Uint8Array(0) }
  const res = await fetch(url)
  return { url, status: res.status, audio: new Uint8Array(await res.arrayBuffer()).subarray(44) }
}

const state = async (h: ReturnType<typeof createVoiceHandlers>, readID: string, extra: Reply = {}) => streamStateOf(await h["voice.streamState"]!({ readID, ...extra }))

/**
 * What the window does with a read, in the same steps (gui/voice.ts readTurn + playStream): the stream first, and from what
 * `streamNext` says, `voice.part` for the rest. Returns what was heard, in order, as PCM.
 */
async function window(h: ReturnType<typeof createVoiceHandlers>, started: Reply): Promise<{ heard: Uint8Array; notice?: string; fell: boolean }> {
  const readID = String(started.readID)
  const parts = Number(started.parts)
  let heard: Uint8Array = new Uint8Array(0)
  let at = { part: 0, offset: 0 }
  let fell = false
  if (started.stream === "auto" || started.stream === "on") {
    const got = await fetchStream(h, readID)
    heard = got.audio
    // The player hung up after the whole body (a played-out stream) or never got anything (status 502).
    const st = await state(h, readID, { played: got.status === 200, end: true })
    const next = streamNext(st, got.status === 200, 0)
    if (next.kind === "done") {
      await h["voice.stop"]!({ readID })
      return { heard, fell }
    }
    if (next.kind === "notice") return { heard, notice: next.text, fell }
    at = { part: next.part, offset: next.offset }
    fell = true
  }
  for (let index = at.part; index < parts; index++) {
    const part = (await h["voice.part"]!({ readID, index })) as Reply
    if (typeof part.audio !== "string") return { heard, notice: String(part.error), fell }
    const clip = decoded(part.audio)
    const info = wavInfo(clip)!
    const from = index === at.part ? at.offset : 0
    const played = from > 0 ? wavFrom(clip, info, from) : clip
    heard = cat(heard, played.subarray(info.dataStart))
  }
  return { heard, fell }
}

// ===========================================================================
console.log("\n## voice.speak offers the stream only when it can work")
{
  const f = fake()
  const { h } = handlersOf(f)
  const r = await speak(h)
  check("the speech port can stream, format unset, stream auto: offered as \"auto\"", r.engine === "model" && r.stream === "auto" && Number(r.parts) >= 2, JSON.stringify(r))
  check("no text and no audio in the reply, and no URL yet", !JSON.stringify(r).includes("frase") && !("url" in r))
  check("nothing was requested yet", f.streamed.length === 0 && f.whole.length === 0)
}
for (const [name, tts, port, want] of [
  ["stream on", { stream: "on" }, undefined, "on"],
  ["stream off", { stream: "off" }, undefined, undefined],
  ["format mp3 (the person's choice cannot be joined)", { format: "mp3" }, undefined, undefined],
  ["format opus", { format: "opus" }, undefined, undefined],
  ["format pcm", { format: "pcm" }, undefined, "auto"],
  ["format wav (explicit)", { format: "wav" }, undefined, "auto"],
  ["a speech port that cannot stream", {}, { stream: false }, undefined],
] as const) {
  const f = fake(port)
  const r = await speak(handlersOf(f, tts).h)
  check(`${name}: ${want ? `offered as ${want}` : "not offered"}`, r.stream === want, JSON.stringify(r))
}
{
  const f = fake()
  const { h } = handlersOf(f, { model: "google/gemini-tts" })
  await speak(h).then(async (r) => {
    const got = await fetchStream(h, String(r.readID))
    check("Google: the stream asks with no format (it only answers raw PCM) and plays", f.streamed[0] !== undefined && !("format" in f.streamed[0]!) && got.status === 200)
  })
}

// ===========================================================================
console.log("\n## What the stream asks for, and what it leaves out")
{
  const f = fake()
  const { h, approvals } = handlersOf(f, { voice: "ef_dora", speed: 1.1, instructions: "calm" })
  const r = await speak(h, `Hola ${SECRET}. ${SENTENCES(5)}`)
  const got = await fetchStream(h, String(r.readID))
  const body = f.streamed[0]!
  check("a format unset streams as pcm, at the voice and speed the read has", body.format === "pcm" && body.voice === "ef_dora" && body.speed === 1.1 && body.instructions === "calm", JSON.stringify(body))
  check("the text that left is the redacted one, and no language is sent", body.text.startsWith("Hola ") && !JSON.stringify(f.streamed).includes(SECRET) && !("language" in body), body.text.slice(0, 40))
  check("the consent was asked once, by voice.speak, not again for the stream", approvals() === 1)
  check("the part-by-part requests were not made: the stream carried the whole read", f.whole.length === 0 && got.status === 200)
}
{
  const f = fake()
  const { h } = handlersOf(f, { format: "wav" })
  const r = await speak(h)
  await fetchStream(h, String(r.readID))
  check("a format set to wav is asked as wav (it keeps its meaning)", f.streamed[0]!.format === "wav")
  const g = fake()
  const part = handlersOf(g, {})
  const r3 = await speak(part.h)
  await part.h["voice.part"]!({ readID: r3.readID, index: 0 })
  check("and the part-by-part path still asks for wav when it is unset", g.whole[0]!.format === "wav")
}

// ===========================================================================
console.log("\n## The player's stream: the parts in order, one read")
{
  const f = fake({ everyMs: 15 })
  const { h } = handlersOf(f)
  const r = await speak(h, SENTENCES(12))
  const parts = Number(r.parts)
  const got = await fetchStream(h, String(r.readID))
  const want = cat(...f.streamed.map((b) => soundOf(b.text)))
  check("several parts: all of them asked for, once each", parts >= 3 && f.streamed.length === parts, `${parts} / ${f.streamed.length}`)
  check("what the player got is the parts' sound back to back, in order", same(got.audio, want), `${got.audio.length} vs ${want.length}`)
  check("the texts asked for are the read's parts in order, nothing left out, nothing twice", f.streamed.map((b) => b.text).join(" ") === SENTENCES(12).replace(/\s+/g, " "), f.streamed.map((b) => b.text.length).join(","))
  const st = await state(h, String(r.readID))
  check("the state says it is done and where the sound is", st?.state === "done" && st.started && st.contacted && st.part >= 0, JSON.stringify(st))
  check("a second read of the same URL gets nothing", (await fetch(got.url!).catch(() => undefined))?.status !== 200)
  check("the door is shut when the player is gone", await fetch(got.url!).then(() => false, () => true))
  await h["voice.stop"]!({ readID: r.readID })
}
{
  // The read's own text longer than one request: many parts, the same.
  const f = fake()
  const { h } = handlersOf(f)
  const long = SENTENCES(60)
  const r = await speak(h, long)
  const got = await fetchStream(h, String(r.readID))
  check("a text of many requests streams whole and in order", Number(r.parts) >= 10 && same(got.audio, cat(...f.streamed.map((b) => soundOf(b.text)))) && f.streamed.length === Number(r.parts), `${r.parts} parts`)
  const linked = fake()
  const l = handlersOf(linked, { linked: true })
  const lr = await speak(l.h, "Primera frase corta. Segunda frase un poco más larga que la primera. Tercera.\n\nOtro párrafo con su texto.")
  const lg = await fetchStream(l.h, String(lr.readID))
  check("linked parts stream too", lg.status === 200 && same(lg.audio, cat(...linked.streamed.map((b) => soundOf(b.text)))) && linked.streamed.length === Number(lr.parts))
}

console.log("\n## The CAF container (ffplay's)")
{
  const f = fake()
  const { h } = handlersOf(f)
  const r = await speak(h)
  const url = streamUrlOf(await h["voice.stream"]!({ readID: r.readID, container: "caf" }))!
  const res = await fetch(url)
  const body = new Uint8Array(await res.arrayBuffer())
  const want = cat(...f.streamed.map((b) => soundOf(b.text)))
  const view = new DataView(body.buffer)
  check("a CAF header (lpcm, little endian, 24 kHz mono, data to the end) and then the same samples", res.headers.get("content-type") === "audio/x-caf" && String.fromCharCode(...body.subarray(0, 4)) === "caff" && String.fromCharCode(...body.subarray(28, 32)) === "lpcm" && view.getFloat64(20) === 24000 && view.getBigInt64(56) === -1n && same(body.subarray(68), want))
  await h["voice.stop"]!({ readID: r.readID })
}

// ===========================================================================
console.log("\n## Stop")
{
  const f = fake({ everyMs: 40 })
  const { h } = handlersOf(f)
  const r = await speak(h, SENTENCES(12))
  const url = streamUrlOf(await h["voice.stream"]!({ readID: r.readID }))!
  const res = await fetch(url)
  const reader = res.body!.getReader()
  await reader.read()
  check("a request to the provider is in flight", f.streamed.length >= 1 && f.aborted.length === 0)
  await h["voice.stop"]!({ readID: r.readID })
  await sleep(60)
  check("stop: the request to the provider is cancelled (no money spent on audio nobody hears)", f.aborted.includes(0))
  const rest = await reader.read().then(
    async (first) => {
      let n = first.done ? 0 : 1
      while (!first.done && !(await reader.read()).done) n++
      return n
    },
    () => 0,
  )
  void rest
  const after = f.streamed.length
  await sleep(300)
  check("stop: no further part is asked for", f.streamed.length === after && after <= 2, `${after}`)
  check("stop: the read is gone", ((await h["voice.stream"]!({ readID: r.readID })) as Reply).code === "gone" && (await h["voice.streamState"]!({ readID: r.readID }) as Reply).code === "gone")
  check("stop: the URL's door is shut", await fetch(url).then(() => false, () => true))
}
{
  const f = fake({ everyMs: 40 })
  const { h } = handlersOf(f)
  const a = await speak(h, SENTENCES(12))
  const urlA = streamUrlOf(await h["voice.stream"]!({ readID: a.readID }))!
  const readA = fetch(urlA).then((res) => res.arrayBuffer()).catch(() => undefined)
  await sleep(150)
  await h["voice.stop"]!({ readID: a.readID })
  const b = await speak(h, "Otra lectura. " + SENTENCES(2))
  const got = await fetchStream(h, String(b.readID))
  check("a new read replaces the previous one: the first one's request is cancelled, the second plays whole", f.aborted.includes(0) && got.status === 200 && got.audio.length > 0)
  await readA
}

// ===========================================================================
console.log("\n## Pause and resume through the handlers")
{
  const f = fake({ everyMs: 10 })
  const { h } = handlersOf(f)
  const r = await speak(h, SENTENCES(8))
  const readID = String(r.readID)
  const url = streamUrlOf(await h["voice.stream"]!({ readID }))!
  const ctl = new AbortController()
  const first = await fetch(url, { signal: ctl.signal })
  const reader = first.body!.getReader()
  let got = 0
  const t0 = Date.now()
  while (Date.now() - t0 < 700) got += (await reader.read()).value?.length ?? 0
  ctl.abort()
  await reader.cancel().catch(() => {})
  await sleep(80)
  const paused = await state(h, readID)
  await sleep(300)
  const later = await state(h, readID)
  const secondsIn = (st: typeof paused): number => (st ? st.resume.part * 0.5 + st.resume.offset : -1)
  check("paused: the server's playhead stopped where the player was (about 0.7 s of sound in)", paused !== undefined && secondsIn(paused) === secondsIn(later) && secondsIn(paused) > 0.3 && secondsIn(paused) < 1.1, JSON.stringify([paused?.resume, later?.resume]))
  const asked = f.streamed.length
  const again = await fetchStream(h, readID)
  const all = cat(...f.streamed.map((b) => soundOf(b.text)))
  const startedAt = (all.length - again.audio.length) / (RATE * 2)
  check("resume: a new URL goes on from the playhead, half a second before it, to the end of the read", again.status === 200 && same(again.audio, all.subarray(all.length - again.audio.length)) && startedAt > secondsIn(paused) - 0.6 && startedAt < secondsIn(paused), `starts at ${startedAt} s, playhead ${secondsIn(paused)} s`)
  check("resume: nothing was asked for twice", f.streamed.length >= asked && new Set(f.streamed.map((b) => b.text)).size === f.streamed.length)
  await h["voice.stop"]!({ readID })
}

// ===========================================================================
console.log("\n## Failures: the part-by-part path goes on without repeating or losing text")
{
  // Nothing sounded: the whole text goes the old way.
  const f = fake({ reply: () => null })
  const { h } = handlersOf(f)
  const r = await speak(h, SENTENCES(8))
  const heard = await window(h, r)
  const want = cat(...[...Array(Number(r.parts)).keys()].map((i) => soundOf(f.whole[i]!.text)))
  check("route not reachable for the stream: the read goes part by part from the start", heard.fell && f.whole.length === Number(r.parts) && same(heard.heard, want))
}
{
  const f = fake({ reply: (body, _i, signal) => (body.format === "pcm" ? { status: 400, type: "application/json", chunks: (async function* () { yield new TextEncoder().encode('{"error":"format"}') })() } : null) })
  const { h } = handlersOf(f)
  const r = await speak(h, SENTENCES(8))
  const heard = await window(h, r)
  check("a provider that refuses pcm (HTTP 400): part by part, the whole text once", heard.fell && f.whole.length === Number(r.parts) && heard.heard.length === Number(r.parts) * 24000)
  const again = await speak(h, SENTENCES(8))
  check("and the next read does not try the stream again for that model", again.stream === undefined, JSON.stringify(again))
}
{
  // A provider that only sends a whole MP3 clip.
  const mp3 = new Uint8Array(4000)
  mp3.set([0x49, 0x44, 0x33, 4, 0, 0])
  const f = fake({ reply: () => ({ status: 200, type: "audio/mpeg", chunks: (async function* () { yield mp3.subarray(0, 1500); yield mp3.subarray(1500) })() }) })
  const { h } = handlersOf(f)
  const r = await speak(h, SENTENCES(8))
  const readID = String(r.readID)
  const got = await fetchStream(h, readID)
  const st = await state(h, readID, { played: false })
  check("an MP3 answer cannot be joined: the player gets nothing, the state says the old path starts at the first part", got.status === 502 && st?.state === "broke" && st.resume.part === 0 && st.resume.offset === 0, JSON.stringify(st))
  const part = (await h["voice.part"]!({ readID, index: 0 })) as Reply
  check("the clip it read is the part: voice.part answers it with no second request", part.mime === "audio/mpeg" && decoded(String(part.audio)).length === 4000 && f.whole.length === 0 && f.streamed.length === 1, `${f.whole.length}/${f.streamed.length}`)
  const again = await speak(h, SENTENCES(8))
  check("and that model is not streamed again", again.stream === undefined)
}
{
  // A part that dies in the middle: heard 1 s of it; the old path goes on at that second of the part.
  let dies = true
  const f = fake({
    seconds: 2,
    reply: (body, index, signal) => {
      const data = soundOf(body.text, 2)
      const fail = index === 1 && dies
      return { status: 200, type: "audio/pcm", chunks: (async function* () { for (let at = 0; at < data.length; at += 4800) { if (signal.aborted) return; if (fail && at >= 48000) throw new Error("cut"); yield data.subarray(at, at + 4800) } })() }
    },
  })
  const { h } = handlersOf(f)
  const r = await speak(h, SENTENCES(8))
  const heard = await window(h, r)
  dies = false
  const parts = Number(r.parts)
  check("a part cut in the middle: no sound repeated and none lost (the old path continues inside it)", heard.fell && heard.heard.length === parts * 2 * RATE * 2, `${heard.heard.length} vs ${parts * 2 * RATE * 2}`)
  check("each part was asked for as a whole clip only from the broken one on", f.whole.length === parts - 1 && f.whole[0]!.text === f.streamed[1]!.text, `${f.whole.length}`)
}
{
  // A quota: the read ends with its notice, no request is repeated, the model rests.
  const f = fake({ reply: () => ({ status: 429, type: "application/json", chunks: (async function* () { yield new TextEncoder().encode('{"message":"Rate limit. Please retry in 30s."}') })() }) })
  const { h } = handlersOf(f)
  const r = await speak(h, SENTENCES(8))
  const out = await window(h, r)
  check("a quota notice reaches the window and ends the read: no part-by-part retry", out.notice?.includes("rate-limited") === true && !out.fell && f.whole.length === 0 && f.streamed.length === 1, JSON.stringify([out.notice, f.whole.length, f.streamed.length]))
  const next = await speak(h, SENTENCES(8))
  check("the model rests until the time the provider said: no request at all", next.code === "rate-limit" && f.streamed.length === 1, JSON.stringify(next))
}
{
  // The player hears the whole stream but the state says it broke at a part with another format.
  const f = fake({ reply: (body) => ({ status: 200, type: "audio/wav", chunks: (async function* () { yield wavWith(pcmFmt(body.text.includes("número 0 ") ? RATE : 16000, 1), soundOf(body.text)) })() }) })
  const { h } = handlersOf(f)
  const r = await speak(h, SENTENCES(8))
  const out = await window(h, r)
  check("parts of another rate cannot be joined: the rest goes part by part, nothing lost", out.fell && f.whole.length === Number(r.parts) - 1 && out.heard.length > 0, `${f.whole.length}/${r.parts}`)
}

// ===========================================================================
console.log("\n## Bad calls")
check("the window streams on Linux for auto, anywhere for on, never for off or nothing", streamAllowed("auto", "linux") && !streamAllowed("auto", "macos") && !streamAllowed("auto", "windows") && streamAllowed("on", "macos") && !streamAllowed(undefined, "linux") && !streamAllowed("off", "linux"))
{
  const f = fake()
  const { h } = handlersOf(f)
  check("an unknown read is gone", ((await h["voice.stream"]!({ readID: "nope" })) as Reply).code === "gone" && ((await h["voice.stream"]!({})) as Reply).code === "gone")
  const r = await speak(h)
  check("the state before any stream is gone, not a crash", ((await h["voice.streamState"]!({ readID: r.readID })) as Reply).code === "gone")
  const url = streamUrlOf(await h["voice.stream"]!({ readID: r.readID }))
  check("the URL has the shape the window accepts: loopback http and a token only", url !== undefined && streamUrlOf({ url: "http://127.0.0.1:1/short" }) === undefined && streamUrlOf({ url: "https://127.0.0.1:1/aaaaaaaaaaaaaaaaaaaa" }) === undefined && streamUrlOf({ url: "http://evil.example:1/aaaaaaaaaaaaaaaaaaaa" }) === undefined && streamUrlOf({ url: "http://127.0.0.1:80/aaaaaaaaaaaaaaaaaaaa/../x" }) === undefined)
  await h["voice.stop"]!({ readID: r.readID })
  const g = fake({ stream: false })
  const gh = handlersOf(g).h
  const gr = await speak(gh)
  check("asking for a stream the port cannot make is an error, not a hang", ((await gh["voice.stream"]!({ readID: gr.readID })) as Reply).code === "unsupported")
}
{
  const f = fake()
  const { h } = handlersOf(f, {}, { approve: async () => "denied" })
  const r = await speak(h)
  check("consent refused: no read, so no stream and nothing sent", r.code === "denied" && r.readID === undefined && f.streamed.length === 0)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

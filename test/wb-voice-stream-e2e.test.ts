/**
 * Streaming read-aloud end to end, without sound: a fake OpenCode speech route that makes audio slowly (HTTP on loopback), the
 * real live port (`serverStream`, `serverBytes`) and handlers, and a real `ffplay` as the player with SDL's dummy audio driver
 * (`SDL_AUDIODRIVER=dummy`: it decodes and "plays" in real time, silently). Measures the time from the request to the first
 * audio handed to the player, with the old part-by-part path and with the stream. Skipped when `ffplay` is not installed.
 *
 * Run: bun test/wb-voice-stream-e2e.test.ts
 */

import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createVoiceHandlers, defaultVoiceDeps, type VoiceDeps } from "../core/wb-voice-rpc.js"
import { pcmFmt, wavWith } from "../core/voice/speech.js"
import { streamStateOf, streamUrlOf } from "../gui/voice-model.js"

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

if (spawnSync("ffplay", ["-version"], { stdio: "ignore" }).status !== 0) {
  console.log("ffplay is not installed: skipped")
  console.log("\n0 ok, 0 fallos")
  process.exit(0)
}

const RATE = 24000
/** The fake provider's pace: a part of PART_SECONDS of sound, after FIRST_MS, 0.1 s of sound every EVERY_MS. */
let PART_SECONDS = 2
const FIRST_MS = 400
let EVERY_MS = 50
const tone = (seconds: number, hz: number): Uint8Array => {
  const n = Math.round(seconds * RATE)
  const out = new Uint8Array(n * 2)
  const view = new DataView(out.buffer)
  for (let i = 0; i < n; i++) view.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * hz * i) / RATE) * 6000), true)
  return out
}

interface Seen {
  at: number
  format: string | undefined
  text: string
  lastByteAt?: number
}
const seen: Seen[] = []
let t0 = Date.now()

/** OpenCode's `POST /api/experimental/generate/speech`, as the provider makes the audio: pcm streams, wav comes whole at the end. */
const route = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (req.method !== "POST" || url.pathname !== "/api/experimental/generate/speech") return new Response("no", { status: 404 })
    if (!req.headers.get("authorization")?.startsWith("Basic ")) return new Response("no", { status: 401 })
    const body = (await req.json()) as { text: string; format?: string }
    const entry: Seen = { at: Date.now() - t0, format: body.format, text: body.text }
    seen.push(entry)
    const data = tone(PART_SECONDS, 300 + (seen.length % 5) * 80)
    const everyMs = EVERY_MS
    const stream = new ReadableStream<Uint8Array>({
      async start(ctl) {
        await sleep(FIRST_MS)
        for (let at = 0; at < data.length; at += 4800) {
          ctl.enqueue(data.subarray(at, at + 4800))
          await sleep(everyMs)
        }
        entry.lastByteAt = Date.now() - t0
        ctl.close()
      },
    })
    if (body.format === "pcm") return new Response(stream, { headers: { "content-type": "audio/pcm" } })
    // wav (the old path's format): a provider that sends the clip whole, when it is made.
    const chunks: Uint8Array[] = []
    for await (const c of stream) chunks.push(c)
    const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
    let off = 0
    for (const c of chunks) (all.set(c, off), (off += c.length))
    return new Response(wavWith(pcmFmt(RATE, 1), all), { headers: { "content-type": "audio/wav" } })
  },
})

// The live port finds the server by its argv (`serve --port`) and the password by the environment, in a state directory of its own.
const state = mkdtempSync(join(tmpdir(), "wb-stream-e2e-"))
process.env.XDG_STATE_HOME = state
process.env.OPENCODE_SERVER_PASSWORD = "e2e-password"
process.argv = [process.argv[0]!, "opencode", "serve", "--hostname", "127.0.0.1", "--port", String(route.port)]

const cfg = (tts: Record<string, unknown>) => ({ enabled: true, stt: { lang: "auto" }, tts: { model: "fake/slow-tts", linked: false, stream: "auto", ...tts }, maxSeconds: 60 })
const handlersFor = (tts: Record<string, unknown>) => {
  const deps: VoiceDeps = { ...defaultVoiceDeps(() => cfg(tts) as unknown as ReturnType<VoiceDeps["config"]>), approve: async () => "once", redactor: () => (text: string) => text, streamLeadSeconds: 1 }
  return createVoiceHandlers(deps)
}
const TEXT = Array.from({ length: 9 }, (_, i) => `Esta es la frase número ${i} y tiene bastante texto para llenar una parte entera de la lectura en voz alta, sin más.`).join(" ")
type Reply = Record<string, unknown>

// ===========================================================================
console.log("\n## Before: part by part (the whole first part, then the player)")
let before = 0
{
  seen.length = 0
  const h = handlersFor({ stream: "off" })
  t0 = Date.now()
  const r = (await h["voice.speak"]!({ text: TEXT, sessionID: "s", directory: "/p" })) as Reply
  check("no stream is offered when it is off", r.stream === undefined && Number(r.parts) >= 3, JSON.stringify(r))
  const part = (await h["voice.part"]!({ readID: r.readID, index: 0 })) as Reply
  before = Date.now() - t0
  check("the first part comes whole (as a clip), only once it is all made", part.mime === "audio/wav" && typeof part.audio === "string" && before >= FIRST_MS + (PART_SECONDS * 10 * EVERY_MS) - 100, `${before} ms`)
  check("it asked the route for wav, the format that has always been the default", seen[0]?.format === "wav", seen[0]?.format)
  await h["voice.stop"]!({ readID: r.readID })
}

// ===========================================================================
console.log("\n## After: the stream (time to the first byte handed to the player)")
let after = 0
{
  seen.length = 0
  const h = handlersFor({})
  t0 = Date.now()
  const r = (await h["voice.speak"]!({ text: TEXT, sessionID: "s", directory: "/p" })) as Reply
  check("the stream is offered", r.stream === "auto")
  const started = Date.now()
  const url = streamUrlOf(await h["voice.stream"]!({ readID: r.readID }))
  const res = await fetch(url!)
  const reader = res.body!.getReader()
  let got = 0
  let firstAudio = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    got += value.length
    if (firstAudio === 0 && got > 44) firstAudio = Date.now() - started
  }
  after = firstAudio
  const parts = Number(r.parts)
  check("the first sound is handed over long before the first part is complete", firstAudio > 0 && firstAudio < FIRST_MS + 600 && firstAudio < before / 2, `${firstAudio} ms (before: ${before} ms)`)
  check("the route was asked for pcm, once per part, and the whole read arrived", seen.length === parts && seen.every((s) => s.format === "pcm") && got - 44 === parts * PART_SECONDS * RATE * 2, `${got - 44} bytes of ${parts * PART_SECONDS * RATE * 2}`)
  await h["voice.stop"]!({ readID: r.readID })
}
console.log(`  · time from the request to the first audio handed to the player: ${before} ms before, ${after} ms after`)

// ===========================================================================
console.log("\n## A real player (ffplay, SDL dummy audio): it starts before the slow clip is complete")
interface Played {
  code: number | null
  firstSoundAt: number
  endedAt: number
  killedAt?: number
}
/** ffplay as the desktop runs it for a URL (`-nodisp -autoexit`), silent. `firstSoundAt`: when its status line first shows a position. */
function play(url: string, killAfterMs?: number): Promise<Played> {
  return new Promise((resolve) => {
    const begun = Date.now()
    const p = spawn("ffplay", ["-nodisp", "-autoexit", "-loglevel", "info", "-protocol_whitelist", "http,https,tcp,tls,crypto", "-volume", "100", "-i", url], {
      env: { ...process.env, SDL_AUDIODRIVER: "dummy" },
      stdio: ["ignore", "ignore", "pipe"],
    })
    const out: Played = { code: null, firstSoundAt: 0, endedAt: 0 }
    p.stderr.on("data", (d: Buffer) => {
      const m = /(\d+\.\d+) M-A/.exec(d.toString())
      if (out.firstSoundAt === 0 && m && Number(m[1]) > 0) out.firstSoundAt = Date.now() - begun
    })
    if (killAfterMs !== undefined) setTimeout(() => ((out.killedAt = Date.now() - begun), p.kill("SIGKILL")), killAfterMs)
    p.on("exit", (code) => resolve({ ...out, code, endedAt: Date.now() - begun }))
  })
}
{
  seen.length = 0
  const h = handlersFor({})
  t0 = Date.now()
  const r = (await h["voice.speak"]!({ text: TEXT, sessionID: "s", directory: "/p" })) as Reply
  const parts = Number(r.parts)
  const url = streamUrlOf(await h["voice.stream"]!({ readID: r.readID, container: "caf" }))!
  const played = await play(url)
  const last = seen[seen.length - 1]!
  check("ffplay played the URL to the end and exited 0", played.code === 0, `exit ${played.code}`)
  check("it started to sound before the first part was complete, and long before the last was made", played.firstSoundAt > 0 && played.firstSoundAt < FIRST_MS + (PART_SECONDS * 10 * EVERY_MS) && played.firstSoundAt < (last.lastByteAt ?? 0) - 1000, `first sound ${played.firstSoundAt} ms; last byte of the provider at ${last.lastByteAt} ms`)
  check("every part was asked for once, in order, and the read ended by itself", seen.length === parts && (await h["voice.streamState"]!({ readID: r.readID })) !== undefined)
  const st = streamStateOf(await h["voice.streamState"]!({ readID: r.readID, played: true }))
  check("the server says it is done after the player's end", st?.state === "done" && st.started && st.contacted, JSON.stringify(st))
  await h["voice.stop"]!({ readID: r.readID })
  console.log(`  · parts asked for at ${seen.map((x) => x.at).join(", ")} ms (${parts} parts of ${PART_SECONDS} s)`)
  console.log(`  · ffplay: first sound ${played.firstSoundAt} ms after the URL, end ${played.endedAt} ms; the provider made its last byte at ${last.lastByteAt} ms`)
}
{
  // Pause = the player is killed (Audio.Stop on Linux); the next URL goes on from the server's playhead; the end is still exit 0.
  seen.length = 0
  const h = handlersFor({})
  t0 = Date.now()
  const r = (await h["voice.speak"]!({ text: TEXT, sessionID: "s", directory: "/p" })) as Reply
  const readID = r.readID
  const first = await play(streamUrlOf(await h["voice.stream"]!({ readID, container: "caf" }))!, 2000)
  await sleep(100)
  const paused = streamStateOf(await h["voice.streamState"]!({ readID }))
  check("a killed player leaves the read alive, the playhead stopped somewhere inside the first seconds", first.code !== 0 && paused?.state === "running" && paused.started && paused.resume.part * PART_SECONDS + paused.resume.offset > 0.2 && paused.resume.part * PART_SECONDS + paused.resume.offset < 2.2, JSON.stringify(paused))
  const asked = seen.length
  await sleep(500)
  check("while paused nothing more is asked for (money is not spent on audio nobody will hear soon)", seen.length === asked, `${asked} → ${seen.length}`)
  const second = await play(streamUrlOf(await h["voice.stream"]!({ readID, container: "caf" }))!)
  check("the second player goes on from there and plays to the end", second.code === 0 && second.firstSoundAt > 0, `exit ${second.code}`)
  const done = streamStateOf(await h["voice.streamState"]!({ readID, played: true }))
  check("and the read is done, every part asked for once", done?.state === "done" && seen.length === Number(r.parts), JSON.stringify(done))
  await h["voice.stop"]!({ readID })
}
{
  // Stop while it plays: ffplay is killed and the request to the provider is cancelled.
  seen.length = 0
  const h = handlersFor({})
  const r = (await h["voice.speak"]!({ text: TEXT, sessionID: "s", directory: "/p" })) as Reply
  const url = streamUrlOf(await h["voice.stream"]!({ readID: r.readID, container: "caf" }))!
  const playing = play(url)
  await sleep(1200)
  await h["voice.stop"]!({ readID: r.readID })
  const ended = await playing
  await sleep(200)
  const asked = seen.length
  await sleep(600)
  check("stop: the player's stream ends, no further part is asked for", ended.endedAt < 4000 && seen.length === asked && asked < Number(r.parts), `${ended.endedAt} ms, ${asked}/${r.parts}`)
  check("stop: the loopback server is gone", await fetch(url).then(() => false, () => true))
}

console.log("\n## ffplay's first sound with a part of realistic length (8 s of sound at 4 times real time), by container")
{
  PART_SECONDS = 8
  EVERY_MS = 25
  const times = { wav: 0, caf: 0 }
  for (const container of ["wav", "caf"] as const) {
    seen.length = 0
    const h = handlersFor({})
    const r = (await h["voice.speak"]!({ text: TEXT, sessionID: "s", directory: "/p" })) as Reply
    const url = streamUrlOf(await h["voice.stream"]!({ readID: r.readID, container }))!
    const played = await play(url, 2500)
    times[container] = played.firstSoundAt
    await h["voice.stop"]!({ readID: r.readID })
  }
  // The same part the old way: the whole clip made (0.4 s + 8 s at 4x = 2.4 s), then the player on a file (about 0.25 s).
  const wholeClip = FIRST_MS + PART_SECONDS * 10 * EVERY_MS
  console.log(`  · first sound: old path about ${wholeClip + 250} ms (clip made at ${wholeClip} ms), stream as WAV ${times.wav} ms, stream as CAF ${times.caf} ms`)
  check("a CAF stream starts to sound far sooner than a WAV one (ffplay probes 5 s of a WAV first), and sooner than the whole part", times.caf > 0 && times.caf < times.wav && times.caf < wholeClip, JSON.stringify(times))
}

route.stop(true)
rmSync(state, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

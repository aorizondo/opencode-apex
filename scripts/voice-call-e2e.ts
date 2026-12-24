/**
 * End-to-end check of the voice call against the real voice server of this machine (the one `voz-pc arrancar` starts), with a
 * recorded wav as the microphone and a counting sink instead of the speakers. It never opens the real microphone or speakers.
 * Usage: bun scripts/voice-call-e2e.ts [wav] [model]   (default ~/.local/share/hex/history-audio/27.wav, voice.call.model default)
 * Prints timings and counts; never the key, the URL or what was said.
 */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { createCallManager, liveSocket, FRAME_BYTES, type CallAudio, type CallManager } from "../daemon/call"
import { resolveCallTarget } from "../core/voice/call-config"

const wavPath = process.argv[2] ?? `${homedir()}/.local/share/hex/history-audio/27.wav`
const modelRef = process.argv[3] ?? "openai/gpt-realtime-2.1"

/** pcm16 mono 24 kHz of a wav (any rate; first channel), plus `tail` seconds of silence so the server's VAD ends the turn. */
function pcm24k(path: string, tail: number): Uint8Array {
  const b = readFileSync(path)
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let pos = 12
  let rate = 16000
  let channels = 1
  let data = new Uint8Array(0)
  while (pos + 8 <= b.length) {
    const id = b.toString("ascii", pos, pos + 4)
    const size = v.getUint32(pos + 4, true)
    if (id === "fmt ") {
      channels = v.getUint16(pos + 10, true)
      rate = v.getUint32(pos + 12, true)
    } else if (id === "data") data = new Uint8Array(b.buffer, b.byteOffset + pos + 8, Math.min(size, b.length - pos - 8))
    pos += 8 + size + (size % 2)
  }
  const src = new Int16Array(data.buffer, data.byteOffset, Math.floor(data.byteLength / 2 / channels) * channels)
  const n = Math.floor((src.length / channels) * (24000 / rate))
  const out = new Int16Array(n + 24000 * tail)
  for (let i = 0; i < n; i++) {
    const x = (i * rate) / 24000
    const i0 = Math.floor(x)
    const f = x - i0
    const a = src[i0 * channels] ?? 0
    const c = src[Math.min(i0 + 1, src.length / channels - 1) * channels] ?? 0
    out[i] = Math.round(a + (c - a) * f)
  }
  return new Uint8Array(out.buffer)
}

const t0 = performance.now()
const ms = () => Math.round(performance.now() - t0)
const marks: Array<[number, string]> = []
const mark = (what: string) => marks.push([ms(), what])
const when = (what: string, from = 0) => marks.find(([t, w]) => w === what && t >= from)?.[0]
const wait = (n: number) => new Promise((r) => setTimeout(r, n))

/** A microphone that plays the wav at real speed once `speak()` is called, and silence otherwise. */
function fakeMic() {
  let queue: Uint8Array = new Uint8Array(0)
  let onFrame: ((p: Uint8Array) => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let played = 0
  const audio: CallAudio & { speak(pcm: Uint8Array): void; bytesPlayed(): number; flushes(): number } = {
    startCapture(cb) {
      onFrame = cb
      timer = setInterval(() => {
        const frame = new Uint8Array(FRAME_BYTES)
        if (queue.length > 0) {
          frame.set(queue.subarray(0, FRAME_BYTES))
          queue = queue.subarray(Math.min(FRAME_BYTES, queue.length))
        }
        onFrame?.(frame)
      }, 40)
      mark("capture")
    },
    play(pcm) {
      played += pcm.length
      if (played === pcm.length) mark("first-audio")
      mark("audio")
    },
    flush() {
      mark("flush")
      played = 0
    },
    stop() {
      clearInterval(timer)
      mark("audio-stop")
    },
    speak(pcm) {
      queue = pcm
      mark("speak-start")
    },
    bytesPlayed: () => played,
    flushes: () => marks.filter(([, w]) => w === "flush").length,
  }
  return audio
}

const results: Array<[boolean, string]> = []
const ok = (cond: boolean, name: string, detail = "") => {
  results.push([cond, name])
  console.log(`  ${cond ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`)
}

function manager(mic: ReturnType<typeof fakeMic>, instructions?: string): CallManager {
  return createCallManager({
    config: async () => ({ enabled: true, model: modelRef, ...(instructions ? { instructions } : {}) }),
    resolve: (ref) => resolveCallTarget(ref),
    audio: () => mic,
    socket: liveSocket,
    now: Date.now,
    trace: (what) => {
      if (what.startsWith("event:") || what === "flush" || what === "ended" || what === "open") mark(what)
    },
  })
}

async function startWithRetry(m: CallManager, label: string): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    const reply = await m.start({ lang: "es" })
    if ("ok" in reply) {
      for (let j = 0; j < 100 && !m.state().snapshot?.elapsedMs && m.state().snapshot?.phase === "connecting"; j++) await wait(100)
      const snap = m.state().snapshot
      if (snap?.phase === "ended" && snap.errorCode === "busy") {
        console.log(`  (${label}: the voice server is busy, waiting 10 s)`)
        await wait(10_000)
        continue
      }
      return snap?.phase !== "ended"
    }
    return false
  }
  return false
}

const spoken = pcm24k(wavPath, 3)
const spokenMs = Math.round(spoken.length / 48 - 3000)
const longAnswer = "Answer every question with at least eight sentences, in Spanish, without stopping early."

console.log("call A: hears, answers (default instructions), mute, a second call is busy")
{
  const mic = fakeMic()
  const m = manager(mic)
  const connected = await startWithRetry(m, "call A")
  ok(connected, "connected (session configured, microphone opened)", `${when("event:ready") ?? "-"} ms after the start`)
  if (connected) {
    const phases = new Set<string>()
    const delegations: Array<{ id: string; request: string }> = []
    const sampler = setInterval(() => {
      const st = m.state()
      phases.add(st.snapshot?.phase ?? "?")
      delegations.push(...st.delegations)
    }, 50)
    mic.speak(spoken)
    const speechEnd = (when("speak-start") ?? 0) + spokenMs
    for (let i = 0; i < 800 && when("first-audio") === undefined; i++) await wait(50)
    const first = when("first-audio")
    ok(first !== undefined, "answers with audio", first ? `${first - speechEnd} ms from the end of the speech (VAD end of turn included) to the first audio` : "no audio in 40 s")
    const stopped = when("event:speech-stopped")
    const text = marks.find(([t, w]) => w === "event:response-started" && t > (stopped ?? 0))?.[0]
    if (stopped && first) console.log(`    speech-stopped ${stopped - speechEnd} ms after the end of the speech; response started ${text ? text - stopped : "-"} ms later; first audio ${first - stopped} ms after speech-stopped`)
    const snap = m.state().snapshot
    ok((snap?.heard ?? "").length > 0, "heard the dictation (transcript non-empty)", `${snap?.heard.length ?? 0} chars`)
    ok((snap?.said ?? "").length > 0, "has a line said", `${snap?.said.length ?? 0} chars`)
    ok(phases.has("hearing") && phases.has("speaking"), "phases seen", [...phases].join(","))
    for (let i = 0; i < 200 && m.state().snapshot?.phase !== "listening"; i++) await wait(100)
    if (delegations.length > 0) {
      const sentAt = ms()
      const sent = m.result(delegations[0]!.id, "Hay tres archivos en la carpeta: uno de notas, uno de código y uno de datos.")
      for (let i = 0; i < 400 && when("audio", sentAt) === undefined; i++) await wait(50)
      ok(sent && when("audio", sentAt) !== undefined, "delegation: the model delegated, and the session's result is spoken", `${when("audio", sentAt)! - sentAt} ms from the result to the first audio; request was ${delegations[0]!.request.length} chars`)
      for (let i = 0; i < 200 && m.state().snapshot?.phase !== "listening"; i++) await wait(100)
    } else console.log("    (the model did not delegate on this dictation: delegation not exercised)")

    m.mute(true)
    await wait(500)
    const quietFrom = ms()
    mic.speak(spoken)
    await wait(Math.min(12_000, spokenMs + 3000))
    const leaked = marks.some(([t, w]) => w === "event:speech-started" && t > quietFrom)
    ok(m.state().snapshot?.muted === true && !leaked, "mute: nothing the person says is heard", leaked ? "speech-started while muted" : "no speech-started while muted")
    m.mute(false)
    clearInterval(sampler)

    const second = manager(fakeMic())
    const reply = await second.start({ lang: "es" })
    if ("ok" in reply) {
      let s = second.state().snapshot
      for (let i = 0; i < 60 && s?.phase !== "ended"; i++) {
        await wait(100)
        s = second.state().snapshot
      }
      ok(s?.phase === "ended" && s.errorCode === "busy", "a second call while one runs is refused as busy", `${s?.phase}/${s?.errorCode}`)
      second.stop()
    } else ok(false, "second start", JSON.stringify(reply))

    const hang = ms()
    m.stop()
    ok(m.state().snapshot?.phase === "ended" && marks.some(([t, w]) => w === "audio-stop" && t >= hang), "hang up stops the audio")
  }
}

console.log("call B: barge-in on a long answer")
{
  const mic = fakeMic()
  const m = manager(mic, longAnswer)
  const connected = await startWithRetry(m, "call B")
  ok(connected, "connected")
  if (connected) {
    const from = ms()
    mic.speak(spoken)
    for (let i = 0; i < 800 && when("first-audio", from) === undefined; i++) await wait(50)
    const firstAudio = when("first-audio", from)
    ok(firstAudio !== undefined, "the long answer is playing")
    await wait(1500)
    const before = mic.flushes()
    const at = ms()
    mic.speak(spoken)
    for (let i = 0; i < 400 && mic.flushes() === before; i++) await wait(25)
    const started = marks.find(([t, w]) => w === "event:speech-started" && t >= at)?.[0]
    const flushAt = marks.find(([t, w]) => w === "flush" && t >= at)?.[0]
    ok(flushAt !== undefined && started !== undefined, "barge-in cuts the playback", flushAt !== undefined ? `the server reported speech ${started! - at} ms after the person began; the playback was cut ${flushAt - started!} ms after that report (kill of pacat adds a few ms)` : "no flush seen")
    m.stop()
  }
}

console.log("call D: delegation (the model is told to delegate everything)")
{
  const mic = fakeMic()
  const m = manager(mic, "Whatever the person says, immediately call the delegate function with their words as the request. After a result arrives, repeat it in one short sentence.")
  const connected = await startWithRetry(m, "call D")
  ok(connected, "connected")
  if (connected) {
    const found: Array<{ id: string; request: string }> = []
    const sampler = setInterval(() => found.push(...m.state().delegations), 50)
    const from = ms()
    mic.speak(spoken)
    for (let i = 0; i < 800 && found.length === 0; i++) await wait(50)
    ok(found.length > 0, "the model delegated", found.length ? `request of ${found[0]!.request.length} chars` : "no delegation in 40 s")
    if (found.length > 0) {
      for (let i = 0; i < 100; i++) {
        await wait(100)
        if (m.state().snapshot?.phase === "listening") break
      }
      const sentAt = ms()
      const sent = m.result(found[0]!.id, "Hay tres archivos en la carpeta: uno de notas, uno de código y uno de datos.")
      for (let i = 0; i < 600 && when("audio", sentAt) === undefined; i++) await wait(50)
      ok(sent && when("audio", sentAt) !== undefined, "the session's result is spoken", `${(when("audio", sentAt) ?? NaN) - sentAt} ms from the result to the first audio (${when("event:delegation", from) !== undefined ? "delegation seen" : ""})`)
    }
    clearInterval(sampler)
    m.stop()
  }
}

console.log("call C: the slot was freed")
{
  const t2 = ms()
  let freed = false
  let tries = 0
  for (; tries < 40 && !freed; tries++) {
    const m2 = manager(fakeMic())
    const reply = await m2.start({ lang: "es" })
    if ("ok" in reply) {
      for (let i = 0; i < 60; i++) {
        await wait(100)
        const s = m2.state().snapshot
        if (s?.phase === "listening") freed = true
        if (s?.phase === "ended" || freed) break
      }
      m2.stop()
    }
    if (!freed) await wait(250)
  }
  ok(freed, "a second call succeeds after hang up", `${ms() - t2} ms after the hang up (${tries} tries)`)
}
await wait(500)

const bad = results.filter(([c]) => !c).length
console.log(`\n${results.length - bad} ✓ · ${bad} ✗`)
if (process.env.CALL_E2E_MARKS) console.log(marks.filter(([, w]) => w !== "audio" && w !== "event:audio" && w !== "event:assistant-text").map(([t, w]) => `${t} ${w}`).join("\n"))
process.exit(bad ? 1 : 0)

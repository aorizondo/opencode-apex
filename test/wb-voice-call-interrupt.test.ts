/**
 * 2.4.42: the person cuts the voice off. The call tells the server where they stopped hearing (conversation.item.truncate, never more than
 * what was received), keeps the whole text, adds one short note for the voice model and takes it out again, goes on by itself after a noise,
 * and knows when a permission question was cut. A fake socket and fake audio, no network, no sound. Invented data only.
 * Run: bun test/wb-voice-call-interrupt.test.ts
 */
import { createCallManager, FRAME_BYTES, type CallAudio, type CallConfig, type CallDeps, type SocketHandlers } from "../daemon/call"
import type { CallTarget } from "../core/voice/call-config"
import { createPlayback, cutNote, heardMs, sentenceStart, splitHeard } from "../core/voice/interrupt"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) passed++
  else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

console.log("the arithmetic (pure)")
check("heard is what sounded, not what arrived, and never more than arrived", heardMs(1000, 3000, 1100, 50) === 50 && heardMs(1000, 3000, 2550, 50) === 1500 && heardMs(1000, 3000, 9000, 50) === 3000 && heardMs(1000, 3000, 1010, 50) === 0)
check("the text is split in proportion, not in the middle of a word", (() => {
  const { heardText, unheardText } = splitHeard("Uno dos tres. Cuatro cinco seis.", 1500, 3000)
  return `${heardText} ${unheardText}` === "Uno dos tres. Cuatro cinco seis." && heardText.length > 0
})())
check("the sentence start is found", sentenceStart("Uno dos tres. Cuatro cinco seis.", 20) === 14 && sentenceStart("Una sola frase", 8) === 0)
{
  const p = createPlayback(50)
  p.audio("a", 0, 1000, 5000, 0)
  p.audio("a", 0, 1000, 5001, 0)
  p.text("a", "Hola. Esto sigue.")
  check("nothing lost when everything sounded and nothing more is coming", p.cut(7100, false) === null)
  check("something is lost when the answer is still being made", p.cut(7100, true)?.heardMs === 2000)
  check("a cut in the middle gives the heard part and the rest", (() => {
    const c = p.cut(6050, false)!
    return c.heardMs === 1000 && c.receivedMs === 2000 && c.heardText.length > 0 && c.unheardText.length > 0 && c.resumeText.startsWith("Esto")
  })())
  check("the note is short, names both parts and says to ignore it for anything else", (() => {
    const note = cutNote(p.cut(6050, false)!)
    return note.length < 900 && /They heard only/.test(note) && /did not hear/.test(note) && /ignore this note/.test(note) && /repeat/.test(note)
  })())
}

function rig(cfg: Partial<CallConfig> = {}, over: Partial<CallDeps> = {}) {
  const sent: Array<Record<string, any>> = []
  let handlers!: SocketHandlers
  let clock = 1_000_000
  const audio: CallAudio = {
    startCapture(onFrame) {
      for (let i = 0; i < 6; i++) onFrame(new Uint8Array(FRAME_BYTES).fill(5))
    },
    play() {},
    flush() {},
    stop() {},
  }
  const target: CallTarget = { ref: "openai/m", name: "Model", protocol: "openai-realtime", model: "m", url: "ws://x/v1", authorization: "Bearer SECRET" }
  const deps: CallDeps = {
    config: async () => ({ enabled: true, model: "openai/m", ...cfg }),
    lateMs: 10,
    resolve: () => ({ ok: true, target }),
    audio: () => audio,
    socket: (_t, h) => {
      handlers = h
      return { send: (text) => void sent.push(JSON.parse(text)), close: () => {} }
    },
    now: () => clock,
    tickMs: 5,
    silentMicMs: 30,
    resumeMs: 25,
    fillerMs: 12,
    ...over,
  }
  const manager = createCallManager(deps)
  const server = (event: unknown) => handlers.message(JSON.stringify(event))
  const second = Buffer.alloc(48000).toString("base64")
  /** A response of three seconds of audio in item `id`, with its transcript, as the server sends it. `done`: it has finished. */
  const speak = (id: string, text: string, done = false): void => {
    server({ type: "response.created" })
    for (const part of text.match(/.{1,12}/g) ?? []) server({ type: "response.output_audio_transcript.delta", item_id: id, delta: part })
    for (let i = 0; i < 3; i++) server({ type: "response.output_audio.delta", item_id: id, content_index: 0, delta: second })
    if (done) server({ type: "response.done", response: { status: "completed" } })
  }
  const ofType = (type: string) => sent.filter((m) => m.type === type)
  const start = async () => {
    await manager.start({ lang: "es" })
    handlers.open()
    server({ type: "session.created" })
    server({ type: "session.updated" })
    clock += 3000
    server({ type: "response.created" })
    server({ type: "response.done", response: { status: "completed" } })
    sent.length = 0
  }
  return { manager, sent, server, speak, ofType, start, advance: (ms: number) => void (clock += ms), now: () => clock }
}
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms))
const TEXT = "Uno dos tres. Cuatro cinco seis. Siete ocho nueve."

console.log("a cut at the start, in the middle and near the end")
for (const [name, at, expect] of [["at the start", 100, 50], ["in the middle", 1550, 1500], ["near the end", 2900, 2850]] as const) {
  const r = rig()
  await r.start()
  r.speak("it1", TEXT)
  r.advance(at)
  r.server({ type: "input_audio_buffer.speech_started" })
  const t = r.ofType("conversation.item.truncate")
  check(`${name}: truncate with the item, content 0 and what sounded`, t.length === 1 && t[0]!.item_id === "it1" && t[0]!.content_index === 0 && t[0]!.audio_end_ms === expect, t)
  check(`${name}: never more than what was received`, t[0]!.audio_end_ms <= 3000)
  check(`${name}: the answer in progress is cancelled`, r.ofType("response.cancel").length === 1)
  r.manager.stop()
}
{
  const r = rig()
  await r.start()
  r.speak("it1", TEXT, true)
  r.advance(3200)
  r.server({ type: "input_audio_buffer.speech_started" })
  check("an answer heard to the end is not truncated and nothing is cancelled", r.ofType("conversation.item.truncate").length === 0 && r.ofType("response.cancel").length === 0)
  r.manager.stop()
}
{
  const r = rig()
  await r.start()
  r.speak("it1", TEXT)
  r.advance(1550)
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "error", error: { code: "invalid_value", message: "Audio content of 1500ms is shorter than audio_end_ms" } })
  r.server({ type: "error", error: { code: "no_active_response", message: "Cancellation failed: no response in progress" } })
  check("an error about the truncation or the cancel is not shown to the person", r.manager.state().snapshot?.error === undefined, r.manager.state().snapshot)
  r.manager.stop()
}

console.log("what is kept, the note, and when it goes")
{
  const r = rig()
  await r.start()
  r.speak("it1", TEXT)
  r.advance(1550)
  r.server({ type: "input_audio_buffer.speech_started" })
  const notes = r.sent.filter((m) => m.type === "conversation.item.create" && m.item?.role === "system")
  check("one short note, a system message with an id of ours", notes.length === 1 && /^apex_cut_1$/.test(notes[0]!.item.id) && /They heard only/.test(JSON.stringify(notes[0])) && /Cuatro cinco seis/.test(JSON.stringify(notes[0])), notes)
  r.server({ type: "input_audio_buffer.speech_stopped" })
  r.speak("it2", "Claro, sigo.", true)
  const gone = r.ofType("conversation.item.delete").filter((m) => m.item_id === "apex_cut_1")
  check("after the next answer that came out whole, the note is taken out", gone.length === 1, r.sent.filter((m) => m.type === "conversation.item.delete"))
  r.manager.stop()
}
{
  const r = rig()
  await r.start()
  r.speak("it1", TEXT)
  r.advance(1550)
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "input_audio_buffer.committed", item_id: "u1" })
  r.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "mejor dime qué tiempo hace en Madrid" })
  r.server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c1", arguments: JSON.stringify({ request: "mejor dime qué tiempo hace en Madrid" }) } })
  await tick(30)
  check("a request for work is another subject: the note goes at once", r.ofType("conversation.item.delete").some((m) => m.item_id === "apex_cut_1"))
  const d = r.manager.state().delegations.at(-1)
  check("what was not heard does not count as said: the talk keeps the heard part, marked", !!d?.chat?.some((l: string) => /cut off/.test(l) && /did not hear/.test(l)) && !d?.chat?.some((l: string) => l === `voice: ${TEXT}`), d?.chat)
  r.manager.stop()
}
{
  const r = rig()
  await r.start()
  r.speak("it1", TEXT)
  r.advance(1000)
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "response.created" })
  r.server({ type: "response.done", response: { status: "cancelled" } })
  check("a cancelled response does not end the note", !r.ofType("conversation.item.delete").some((m) => m.item_id === "apex_cut_1"))
  r.advance(100)
  r.speak("it2", "Otra respuesta.")
  r.advance(1200)
  r.server({ type: "input_audio_buffer.speech_started" })
  const ids = r.sent.filter((m) => m.type === "conversation.item.create" && m.item?.role === "system").map((m) => m.item.id)
  check("two cuts in a row: two truncations, one note at a time", r.ofType("conversation.item.truncate").length === 2 && ids.join() === "apex_cut_1,apex_cut_2" && r.ofType("conversation.item.delete").some((m) => m.item_id === "apex_cut_1"), [ids, r.ofType("conversation.item.truncate").length])
  r.manager.stop()
}

console.log("a noise, a cough, an uh-huh")
{
  const r = rig()
  await r.start()
  r.speak("it1", TEXT)
  r.advance(1550)
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "input_audio_buffer.speech_stopped" })
  r.server({ type: "response.done", response: { status: "cancelled" } })
  await tick(80)
  const again = r.ofType("response.create").at(-1)
  check("with no words after the cut it goes on by itself, from the start of the sentence that was cut", /Cuatro cinco seis/.test(JSON.stringify(again)) && !/Uno dos tres/.test(JSON.stringify(again)), again)
  r.manager.stop()
}
{
  const r = rig()
  await r.start()
  r.speak("it1", TEXT)
  r.advance(1550)
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "input_audio_buffer.committed", item_id: "u1" })
  r.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "oye, espera un momento, una cosa" })
  await tick(80)
  check("real words after the cut: it does not go on by itself", r.ofType("response.create").length === 0, r.ofType("response.create"))
  r.manager.stop()
}
{
  const r = rig()
  await r.start()
  r.speak("it1", TEXT)
  r.advance(1550)
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "input_audio_buffer.committed", item_id: "u1" })
  r.server({ type: "input_audio_buffer.speech_stopped" })
  r.server({ type: "response.done", response: { status: "cancelled" } })
  r.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "ajá" })
  await tick(80)
  check("a short uh-huh does not lose the rest", /Cuatro cinco seis/.test(JSON.stringify(r.ofType("response.create").at(-1))), r.ofType("response.create"))
  r.manager.stop()
}
{
  const r = rig({ resumeAfterNoise: false })
  await r.start()
  r.speak("it1", TEXT)
  r.advance(1550)
  r.server({ type: "input_audio_buffer.speech_started" })
  await tick(80)
  check("with the setting off it does not go on by itself", r.ofType("response.create").length === 0 && r.ofType("conversation.item.truncate").length === 1)
  r.manager.stop()
}
{
  const r = rig()
  await r.start()
  r.speak("it1", "¿Quieres que lo borre? Dime sí o no.")
  r.advance(1550)
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "input_audio_buffer.committed", item_id: "u1" })
  r.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "ok" })
  await tick(80)
  check("a short word after a cut question is an answer, not a filler: no going on", r.ofType("response.create").length === 0, r.ofType("response.create"))
  r.manager.stop()
}

console.log("a permission question that was cut")
{
  const meta = { tag: "permission", essential: "Permiso para ejecutar «rm -rf».", again: "Permiso para ejecutar «rm -rf». ¿Lo autorizo?" }
  const question = "Permiso para ejecutar «rm -rf». El texto exacto está en la pantalla. ¿Lo autorizo?"
  for (const [name, at, essential] of [["before the essentials were said", 300, false], ["after the essentials", 2400, true]] as const) {
    const r = rig()
    await r.start()
    r.manager.say(question, meta)
    r.server({ type: "response.created" })
    for (const part of question.match(/.{1,10}/g) ?? []) r.server({ type: "response.output_audio_transcript.delta", item_id: "q1", delta: part })
    for (let i = 0; i < 3; i++) r.server({ type: "response.output_audio.delta", item_id: "q1", content_index: 0, delta: Buffer.alloc(48000).toString("base64") })
    r.advance(at)
    r.server({ type: "input_audio_buffer.speech_started" })
    const cuts = (r.manager.state() as { askCuts?: Array<{ essential: boolean }> }).askCuts
    check(`${name}: the plugin is told, once`, cuts?.length === 1 && cuts[0]!.essential === essential && (r.manager.state() as { askCuts?: unknown }).askCuts === undefined, cuts)
    r.manager.stop()
  }
  const r = rig()
  await r.start()
  r.manager.say(question, meta)
  r.server({ type: "response.created" })
  for (const part of question.match(/.{1,10}/g) ?? []) r.server({ type: "response.output_audio_transcript.delta", item_id: "q1", delta: part })
  for (let i = 0; i < 3; i++) r.server({ type: "response.output_audio.delta", item_id: "q1", content_index: 0, delta: Buffer.alloc(48000).toString("base64") })
  r.advance(1000)
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "input_audio_buffer.speech_stopped" })
  r.server({ type: "response.done", response: { status: "cancelled" } })
  await tick(80)
  check("a noise after a cut question: only the essentials and the question are said again, not the whole", (() => {
    const again = JSON.stringify(r.ofType("response.create").at(-1))
    return /Permiso para ejecutar/.test(again) && !/texto exacto/.test(again)
  })(), r.ofType("response.create").at(-1))
  r.manager.stop()
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)

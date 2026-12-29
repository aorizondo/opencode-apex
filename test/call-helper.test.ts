/**
 * The call helper of the Desktop app (daemon/call-helper.ts, core/voice/helper-protocol.ts, core/voice/helper-session.ts) with fake audio and a
 * fake voice server: the first line starts it, the credential stays in it, a delegation goes out as an event and its result comes back as a
 * command, the greeting has its exact words and is skipped when the person speaks first, decider `session` asks the app for its requests, and a
 * closed stdin hangs the call up. No network, no sound.
 * Run: bun test/call-helper.test.ts
 */
import { FRAME_BYTES, type CallAudio, type SocketHandlers } from "../daemon/call"
import { runHelper, linesOf } from "../daemon/call-helper"
import { lineSplitter, parseCommand, parseEvent, type HelperEvent } from "../core/voice/helper-protocol"
import type { CallTarget } from "../core/voice/call-config"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

function queue() {
  const items: string[] = []
  let wake: (() => void) | undefined
  let closed = false
  return {
    push(line: string) {
      items.push(line)
      wake?.()
    },
    close() {
      closed = true
      wake?.()
    },
    async *iterate(): AsyncGenerator<string> {
      for (;;) {
        if (items.length > 0) yield items.shift()!
        else if (closed) return
        else await new Promise<void>((done) => (wake = done))
      }
    },
  }
}

const target: CallTarget = { ref: "openai/m", name: "Model", protocol: "openai-realtime", model: "m", url: "ws://x/v1", authorization: "Bearer SECRET-KEY-123" }

function rig(startExtra: Record<string, unknown> = {}) {
  const q = queue()
  const out: string[] = []
  const sent: Array<Record<string, unknown>> = []
  const log: string[] = []
  let handlers!: SocketHandlers
  let closedSocket = 0
  let frame: ((pcm: Uint8Array) => void) | undefined
  const audio: CallAudio = {
    startCapture(onFrame) {
      frame = onFrame
      log.push("capture")
    },
    play: (pcm) => void log.push(`play:${pcm.length}`),
    flush: () => void log.push("flush"),
    stop: () => void log.push("audio-stop"),
  }
  const done = runHelper(
    { input: q.iterate(), write: (text) => void out.push(text) },
    { audio: () => audio, socket: (_t, h) => ((handlers = h), { send: (text) => void sent.push(JSON.parse(text)), close: () => void closedSocket++ }), stateMs: 10, engine: { tickMs: 10 } },
  )
  const events = (): HelperEvent[] => out.flatMap((chunk) => chunk.split("\n").filter(Boolean)).map((l) => parseEvent(l)!).filter(Boolean)
  const start = (extra: Record<string, unknown> = {}) =>
    q.push(JSON.stringify({ op: "start", lang: "es", config: { enabled: true, model: "openai/m", source: "mic" }, target, decider: "remote", ...startExtra, ...extra }))
  const server = (event: unknown) => handlers.message(JSON.stringify(event))
  const ready = async () => {
    handlers.open()
    server({ type: "session.created" })
    await wait(20)
    // sound, so the call counts the microphone as live
    for (let i = 0; i < 8; i++) frame!(new Uint8Array(FRAME_BYTES).fill(5))
    server({ type: "session.updated" })
  }
  return { q, out, sent, log, done, events, start, server, ready, handlers: () => handlers, closedSocket: () => closedSocket }
}

console.log("protocol")
{
  check("a start needs a target and a protocol", parseCommand('{"op":"start","config":{},"target":{"url":"ws://x","model":"m","protocol":"nope"}}') === null)
  check("unknown commands are dropped", parseCommand('{"op":"format-disk"}') === null && parseCommand("not json") === null && parseCommand("[1]") === null)
  check("a result needs an id", parseCommand('{"op":"result","text":"x"}') === null && parseCommand('{"op":"result","id":"a","text":"x"}')?.op === "result")
  const split = lineSplitter()
  const bytes = new TextEncoder().encode('{"a":"ñ"}\n{"b":')
  const first = split.push(bytes.slice(0, 7))
  const second = split.push(bytes.slice(7))
  check("a line is rebuilt across chunks, even in the middle of a character", first.length === 0 && second.length === 1 && second[0] === '{"a":"ñ"}' && split.rest() === '{"b":')
  const big = lineSplitter(50)
  check("a line without end is not kept for ever", big.push("x".repeat(100)).length === 0 && big.rest() === "" && big.push("tail\n").length === 0 && big.push('{"ok":1}\n').length === 1)
  check("an event of the helper reads back", parseEvent('{"ev":"state","snapshot":null,"delegations":[]}')?.ev === "state" && parseEvent('{"ev":"x"}') === null)
  const lines: string[] = []
  for await (const l of linesOf((async function* () { yield "a\nb"; yield "\nc" })())) lines.push(l)
  check("linesOf yields the last line without newline", lines.join("|") === "a|b|c", lines)
}

console.log("a call, decider remote")
{
  const r = rig()
  r.start({ greeting: "Aló, mayordomo de mi-servidor, dime" })
  await wait(30)
  check("the helper answers started", r.events().some((e) => e.ev === "started"))
  await r.ready()
  check("the greeting is not said at once", !JSON.stringify(r.sent).includes("mayordomo de mi-servidor"))
  await wait(900)
  check("it is said after a moment, with its exact words", JSON.stringify(r.sent).includes("Aló, mayordomo de mi-servidor, dime"), r.sent.map((m) => m.type))
  r.server({ type: "response.created" })
  r.server({ type: "response.done" })
  r.server({ type: "input_audio_buffer.speech_stopped" })
  r.server({ type: "conversation.item.input_audio_transcription.completed", transcript: "lista los archivos" })
  r.server({ type: "response.created" })
  r.server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c1", arguments: '{"request":"lista los archivos"}' } })
  await wait(50)
  const state = r.events().filter((e) => e.ev === "state")
  const handed = state.flatMap((e) => (e.ev === "state" ? e.delegations : []))
  check("the request goes out as an event, once", handed.length === 1 && handed[0]!.request === "lista los archivos", handed)
  r.server({ type: "response.done" })
  // the "on it" answer of the voice, then the result
  r.server({ type: "response.created" })
  r.server({ type: "response.done" })
  r.q.push(JSON.stringify({ op: "result", id: "c1", text: "Hay tres archivos." }))
  await wait(50)
  check("its result comes back as a command and is spoken", JSON.stringify(r.sent).includes("Hay tres archivos."))
  r.q.push(JSON.stringify({ op: "mute", muted: true }))
  await wait(30)
  check("mute reaches the call", r.events().filter((e) => e.ev === "state").some((e) => e.ev === "state" && e.snapshot?.muted === true))
  check("the credential never appears in what the helper writes", !r.out.join("").includes("SECRET-KEY-123"))
  r.q.close()
  const code = await r.done
  check("a closed stdin hangs up and ends the helper", code === 0 && r.events().some((e) => e.ev === "ended") && r.log.includes("audio-stop") && r.closedSocket() >= 1, r.events().map((e) => e.ev))
}

console.log("greeting skipped when the person speaks first")
{
  const r = rig()
  r.start({ greeting: "Aló, mayordomo de x, dime" })
  await wait(30)
  r.handlers().open()
  r.server({ type: "session.created" })
  await wait(20)
  r.server({ type: "session.updated" })
  r.server({ type: "input_audio_buffer.speech_started" })
  await wait(900)
  check("no greeting over the person's words", !JSON.stringify(r.sent).includes("mayordomo de x"))
  r.q.close()
  await r.done
}

console.log("a start that fails")
{
  const q = queue()
  const out: string[] = []
  q.push(JSON.stringify({ op: "start", lang: "en", config: { enabled: false, model: "openai/m" }, target, decider: "remote" }))
  q.close()
  const code = await runHelper({ input: q.iterate(), write: (t) => void out.push(t) }, { audio: () => ({ startCapture() {}, play() {}, flush() {}, stop() {} }), socket: () => ({ send() {}, close() {} }) })
  const events = out.join("").split("\n").filter(Boolean).map((l) => parseEvent(l))
  check("a disabled call is reported with its code and the helper ends", code === 0 && events.some((e) => e?.ev === "failed" && e.code === "off"), events)
}

console.log("decider session: the app makes the requests")
{
  const r = rig()
  r.start({ decider: "session", session: { sessionID: "ses_1", directory: "/work" } })
  await wait(30)
  await r.ready()
  await wait(900)
  r.server({ type: "response.created" })
  r.server({ type: "response.done" })
  r.server({ type: "input_audio_buffer.speech_stopped" })
  r.server({ type: "conversation.item.input_audio_transcription.completed", transcript: "di hola" })
  r.server({ type: "response.created" })
  r.server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c9", arguments: '{"request":"di hola"}' } })
  await wait(60)
  const asked = () => r.events().filter((e) => e.ev === "request")
  check("a request of the voice becomes a prompt request for the app, not a delegation", asked().length === 1 && asked()[0]!.ev === "request" && asked()[0]!.path === "/api/session/ses_1/prompt" && asked()[0]!.method === "POST", asked())
  check("no delegation is handed to the app in this decider", r.events().every((e) => e.ev !== "state" || e.delegations.length === 0))
  const reply = (id: string, status: number, json?: unknown) => r.q.push(JSON.stringify({ op: "response", id, status, json }))
  reply((asked()[0] as { id: string }).id, 204)
  r.server({ type: "response.done" })
  await wait(1700)
  const polls = asked().filter((e) => e.ev === "request" && e.method === "GET")
  check("then it reads the session's messages through the app", polls.length >= 1 && polls[0]!.ev === "request" && polls[0]!.path.startsWith("/api/session/ses_1/message"), asked())
  r.q.close()
  await r.done
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)

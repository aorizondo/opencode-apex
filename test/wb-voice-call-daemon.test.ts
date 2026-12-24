/**
 * The daemon's call manager (daemon/call.ts) with a fake socket and fake audio: protocol order, one call at a time, mute,
 * barge-in, delegation hand-over, busy, watchdog, and that hanging up frees everything. No network, no sound.
 * Run: bun test/wb-voice-call-daemon.test.ts
 */
import { createCallManager, FRAME_BYTES, WATCHDOG_MS, createCallManager as _c, type CallAudio, type CallDeps, type SocketHandlers } from "../daemon/call"
import type { CallTarget } from "../core/voice/call-config"
import { createVoiceRoute } from "../daemon/voice"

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
void _c

function rig(protocol: "openai-realtime" | "openai-live" = "openai-realtime", enabled = true) {
  const sent: Array<Record<string, unknown>> = []
  const log: string[] = []
  let handlers!: SocketHandlers
  let socketsOpened = 0
  let socketsClosed = 0
  let frame: ((pcm: Uint8Array) => void) | undefined
  let clock = 1_000_000
  const audio: CallAudio = {
    startCapture(onFrame, source) {
      frame = onFrame
      log.push(`capture:${source ?? ""}`)
    },
    play(pcm) {
      log.push(`play:${pcm.length}`)
    },
    flush() {
      log.push("flush")
    },
    stop() {
      log.push("audio-stop")
    },
  }
  const target: CallTarget = { ref: "openai/m", name: "Model", protocol, model: "m", url: "ws://x/v1", authorization: "Bearer SECRET" }
  const deps: CallDeps = {
    config: async () => ({ enabled, model: "openai/m", source: "mic-src" }),
    resolve: () => ({ ok: true, target }),
    audio: () => audio,
    socket: (_t, h) => {
      handlers = h
      socketsOpened++
      return { send: (text) => void sent.push(JSON.parse(text)), close: () => void socketsClosed++ }
    },
    now: () => clock,
    tickMs: 10,
  }
  const manager = createCallManager(deps)
  const server = (event: unknown) => handlers.message(JSON.stringify(event))
  const types = () => sent.map((m) => m.type as string)
  return { manager, sent, log, server, types, advance: (ms: number) => void (clock += ms), frame: () => frame, handlers: () => handlers, opened: () => socketsOpened, closed: () => socketsClosed }
}
const tick = () => new Promise((r) => setTimeout(r, 5))

console.log("realtime call")
{
  const r = rig()
  check("start answers ok", JSON.stringify(await r.manager.start({ lang: "es" })) === '{"ok":true}')
  r.handlers().open()
  check("nothing is sent before session.created", r.sent.length === 0)
  r.server({ type: "session.created" })
  check("then session.update with the tool", r.types()[0] === "session.update")
  check("no capture before the session is configured", r.log.length === 0)
  r.server({ type: "session.updated" })
  await tick()
  check("session.updated starts the microphone with the configured source", r.log.includes("capture:mic-src"), r.log)
  check("a second start is refused (one call at a time)", (await r.manager.start({ lang: "es" }) as { code: string }).code === "in-call" && r.opened() === 1)
  check("state is listening", r.manager.state().snapshot?.phase === "listening")
  const pcm = new Uint8Array(FRAME_BYTES).fill(7)
  r.frame()!(pcm)
  const a = r.sent.at(-1) as { type: string; audio: string }
  check("a frame goes as input_audio_buffer.append, base64 of the pcm", a.type === "input_audio_buffer.append" && Buffer.from(a.audio, "base64").every((b) => b === 7))
  check("mute answers true", r.manager.mute(true) === true)
  r.frame()!(pcm)
  check("muted: silence is sent, not the voice", Buffer.from((r.sent.at(-1) as { audio: string }).audio, "base64").every((b) => b === 0))
  check("realtime has no mute message", !r.types().some((t) => t.includes("mute")))
  r.manager.mute(false)
  r.frame()!(pcm)
  check("unmuted: the voice again", Buffer.from((r.sent.at(-1) as { audio: string }).audio, "base64")[0] === 7)

  r.server({ type: "response.created" })
  r.server({ type: "response.output_audio.delta", delta: Buffer.alloc(960).toString("base64") })
  check("audio is played", r.log.includes("play:960"))
  check("state is speaking", r.manager.state().snapshot?.phase === "speaking")
  r.server({ type: "input_audio_buffer.speech_started" })
  check("barge-in flushes the playback at once", r.log.at(-1) === "flush")
  const before = r.log.length
  r.server({ type: "response.output_audio.delta", delta: Buffer.alloc(960).toString("base64") })
  check("late audio of the cut answer is dropped", r.log.length === before)
  r.server({ type: "response.created" })
  r.server({ type: "response.output_audio.delta", delta: Buffer.alloc(960).toString("base64") })
  check("the next answer plays again", r.log.at(-1) === "play:960")
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "input_audio_buffer.speech_started" })
  check("two speech starts in a row flush once (nothing playing)", r.log.filter((l) => l === "flush").length === 2)

  r.server({ type: "conversation.item.input_audio_transcription.completed", transcript: "lista los archivos" })
  r.server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c1", arguments: '{"request":"lista los archivos"}' } })
  r.server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c1", arguments: '{"request":"lista los archivos"}' } })
  const first = r.manager.state()
  check("the delegation is handed to the plugin once", first.delegations.length === 1 && first.delegations[0]!.request === "lista los archivos" && first.snapshot?.heard === "lista los archivos")
  check("and drained", r.manager.state().delegations.length === 0)
  check("the tool call got its output and a response was asked", r.sent.some((m) => (m.item as { type?: string } | undefined)?.type === "function_call_output") && r.types().at(-1) === "response.create")
  check("a result for an unknown delegation is refused", r.manager.result("nope", "x") === false)
  const n = r.sent.length
  check("a result is sent as a message plus response.create", r.manager.result("c1", "hay tres archivos") === true && r.sent.length === n + 2 && r.types().at(-1) === "response.create")

  r.advance(5000)
  r.manager.stop()
  check("hang up stops audio and closes the socket", r.log.includes("audio-stop") && r.closed() >= 1)
  const after = r.manager.state()
  check("the ended state stays for one read", after.snapshot?.phase === "ended" && after.snapshot.error === undefined)
  check("no key anywhere in what was sent or shown", !JSON.stringify([r.sent, after, r.log]).includes("SECRET"))
  check("a new call can start after hang up", (await r.manager.start({ lang: "en" }) as { ok?: boolean }).ok === true && r.opened() === 2)
  r.manager.stop()
}

console.log("live call")
{
  const r = rig("openai-live")
  await r.manager.start({ lang: "en" })
  r.handlers().open()
  check("live sends session.start at once", r.types()[0] === "session.start")
  r.server({ type: "session.started" })
  await tick()
  check("capture starts on session.started", r.log.some((l) => l.startsWith("capture")))
  r.frame()!(new Uint8Array(FRAME_BYTES))
  check("frames go as session.input_audio.append", r.types().at(-1) === "session.input_audio.append")
  r.manager.mute(true)
  check("mute is sent to a live server", r.types().at(-1) === "session.input_audio.mute")
  r.server({ type: "session.input_transcript.delta", delta: "abre el " })
  r.server({ type: "session.input_transcript.delta", delta: "archivo" })
  r.server({ type: "session.delegation.created", delegation: { id: "d1", target: "client" } })
  const d = r.manager.state().delegations
  check("the request is the user's words since the last delegation", d.length === 1 && d[0]!.request === "abre el archivo", d)
  check("no tool output for live", !r.sent.some((m) => (m.item as { type?: string } | undefined)?.type === "function_call_output"))
  r.manager.result("d1", "listo")
  check("live result is commentary on that delegation", JSON.stringify(r.sent.at(-1)) === JSON.stringify({ type: "session.commentary.append", delegation_id: "d1", content: "listo" }))
  r.manager.stop()
  check("hang up asks the live session to close", r.sent.some((m) => m.type === "session.close"))
}

console.log("failures")
{
  const busy = rig()
  await busy.manager.start({ lang: "en" })
  busy.handlers().close({ code: 1006, status: 429 })
  const s = busy.manager.state().snapshot
  check("an HTTP 429 refusal is busy", s?.phase === "ended" && s.errorCode === "busy", s)
  check("busy frees the slot and the microphone was never opened", busy.log.length === 0 && (await busy.manager.start({ lang: "en" }) as { ok?: boolean }).ok === true)
  busy.manager.stop()

  const ev = rig()
  await ev.manager.start({ lang: "en" })
  ev.handlers().open()
  ev.server({ type: "error", error: { code: "session_limit_reached", message: "another voice session is active" } })
  check("an error event with the busy code is busy too", ev.manager.state().snapshot?.errorCode === "busy")

  const refused = rig()
  await refused.manager.start({ lang: "en" })
  refused.handlers().close({ code: 1006 })
  check("a refused connection says it could not connect", refused.manager.state().snapshot?.errorCode === "connect")

  const cut = rig()
  await cut.manager.start({ lang: "en" })
  cut.handlers().open()
  cut.server({ type: "session.created" })
  cut.server({ type: "session.updated" })
  cut.handlers().close({ code: 1006 })
  const c = cut.manager.state().snapshot
  check("a cut call ends with a readable reason and frees audio", c?.phase === "ended" && c.errorCode === "closed" && cut.log.includes("audio-stop"), c)

  const soft = rig()
  await soft.manager.start({ lang: "en" })
  soft.handlers().open()
  soft.server({ type: "session.created" })
  soft.server({ type: "session.updated" })
  soft.server({ type: "error", error: { code: "x", message: "audio too short" } })
  const sf = soft.manager.state().snapshot
  check("a non-fatal error stays readable and the call goes on", sf?.phase === "listening" && sf.error === "audio too short")
  soft.manager.stop()

  const off = rig("openai-realtime", false)
  const reply = await off.manager.start({ lang: "en" }) as { code: string }
  check("calls off: refused, no socket", reply.code === "off" && off.opened() === 0)
  const st = await off.manager.status()
  check("status of an off call", st.enabled === false && st.available === false)

  const ok = rig()
  const status = await ok.manager.status()
  check("status of a ready call has name and protocol, no URL or key", status.available && status.name === "Model" && !JSON.stringify(status).includes("SECRET") && !JSON.stringify(status).includes("ws://"))
}

console.log("window gone")
{
  const r = rig()
  await r.manager.start({ lang: "en" })
  r.handlers().open()
  r.server({ type: "session.created" })
  r.server({ type: "session.updated" })
  await tick()
  r.advance(WATCHDOG_MS + 1)
  await new Promise((done) => setTimeout(done, 40))
  const gone = r.manager.state().snapshot
  check("nobody polling: the call hangs up by itself, audio stopped, socket closed", gone?.phase === "ended" && gone.errorCode === "abandoned" && r.log.includes("audio-stop") && r.closed() >= 1, gone)
  check("and the slot is free", (await r.manager.start({ lang: "en" }) as { ok?: boolean }).ok === true)
  r.manager.stop()
}

console.log("the route")
{
  const r = rig()
  const route = createVoiceRoute({ call: r.manager })
  const reply = async (action: string, body: Record<string, unknown> = {}) => (await route("POST", `/workbench/voice/call/${action}`, body))!.body as Record<string, unknown>
  check("start through the route", (await reply("start", { lang: "es" })).ok === true)
  check("state through the route", (await reply("state") as { snapshot: { phase: string } }).snapshot.phase === "connecting")
  check("mute through the route", (await reply("mute", { muted: true })).ok === true)
  check("result with no id is refused", (await reply("result", { id: "", text: "x" })).ok === false)
  check("unknown action", (await reply("nope")).code === "unsupported")
  await reply("stop")
  check("stopped through the route", (await reply("state") as { snapshot: { phase: string } }).snapshot.phase === "ended")
  check("a path it does not own is null", (await route("POST", "/workbench/voice/other", {})) === null)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

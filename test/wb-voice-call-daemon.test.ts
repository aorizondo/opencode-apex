/**
 * The daemon's call manager (daemon/call.ts) with a fake socket and fake audio: protocol order, one call at a time, mute,
 * barge-in, delegation hand-over, busy, watchdog, and that hanging up frees everything. No network, no sound.
 * Run: bun test/wb-voice-call-daemon.test.ts
 */
import { createCallManager, FRAME_BYTES, WATCHDOG_MS, createCallManager as _c, type CallAudio, type CallDeps, type SocketHandlers, echoCancel, pulseAudio } from "../daemon/call"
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

function rig(protocol: "openai-realtime" | "openai-live" = "openai-realtime", enabled = true, options: { other?: string; source?: string | null; quiet?: { silenceMs?: number; workMs?: number } } = {}) {
  const sent: Array<Record<string, unknown>> = []
  const log: string[] = []
  let handlers!: SocketHandlers
  let socketsOpened = 0
  let socketsClosed = 0
  let frame: ((pcm: Uint8Array) => void) | undefined
  let clock = 1_000_000
  const audio: CallAudio = {
    otherMic: () => options.other,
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
    config: async () => ({ enabled, model: "openai/m", ...options.quiet, ...(options.source === null ? {} : { source: "mic-src" }) }),
    resolve: () => ({ ok: true, target }),
    audio: () => audio,
    socket: (_t, h) => {
      handlers = h
      socketsOpened++
      return { send: (text) => void sent.push(JSON.parse(text)), close: () => void socketsClosed++ }
    },
    now: () => clock,
    tickMs: 10,
    silentMicMs: 30,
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
  await tick()
  check("the microphone opens at once, with the configured source", r.log.includes("capture:mic-src"), r.log)
  const early = new Uint8Array(FRAME_BYTES).fill(5)
  r.frame()!(new Uint8Array(FRAME_BYTES))
  for (let i = 0; i < 4 + 2; i++) r.frame()!(early)
  check("nothing is sent before the session is ready, and it does not claim to listen", r.types().length === 1 && r.manager.state().snapshot?.phase === "connecting")
  r.server({ type: "session.updated" })
  const kept = r.sent.find((m) => m.type === "input_audio_buffer.append") as { type: string; audio: string }
  check("what was said meanwhile is sent then, without the dead start", kept.type === "input_audio_buffer.append" && Buffer.from(kept.audio, "base64").length === FRAME_BYTES * 2 && Buffer.from(kept.audio, "base64").every((b) => b === 5))
  check("and it is answered like a call: a tone and a greeting", r.log.at(-1)!.startsWith("play:") && /Aló/.test(JSON.stringify(r.sent.at(-1))))
  r.server({ type: "response.created" })
  r.server({ type: "response.done" })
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

  r.advance(3000)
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

  r.server({ type: "input_audio_buffer.speech_stopped" })
  r.server({ type: "conversation.item.input_audio_transcription.completed", transcript: "lista los archivos" })
  r.server({ type: "response.created" })
  r.server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c1", arguments: '{"request":"lista los archivos"}' } })
  r.server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c1", arguments: '{"request":"lista los archivos"}' } })
  const first = r.manager.state()
  check("the delegation is handed to the plugin once", first.delegations.length === 1 && first.delegations[0]!.request === "lista los archivos" && first.snapshot?.heard === "lista los archivos")
  check("and drained", r.manager.state().delegations.length === 0)
  check("the tool call got its output at once; the response waits for the current one", (r.sent.at(-1)!.item as { type?: string } | undefined)?.type === "function_call_output")
  r.server({ type: "response.done" })
  check("then the response that says it is on it", r.types().at(-1) === "response.create")
  check("a result for an unknown delegation is refused", r.manager.result("nope", "x") === false)
  const n = r.sent.length
  check("no wait line while a response is being made", r.manager.progress("c1", "Sigo con ello.") === false && r.sent.length === n)
  r.server({ type: "response.created" })
  r.server({ type: "response.output_audio.delta", delta: Buffer.alloc(48_000).toString("base64") })
  r.server({ type: "response.done" })
  check("nor while its audio still plays", r.manager.progress("c1", "Sigo con ello.") === false)
  r.advance(3000)
  check("a wait line is one response that says exactly it", r.manager.progress("c1", "Sigo con ello.") === true && /Sigo con ello\./.test(JSON.stringify(r.sent.at(-1))) && (r.sent.at(-1)!.response as { tool_choice?: string }).tool_choice === "none")
  r.server({ type: "response.created" })
  const m = r.sent.length
  check("a result that arrives while it talks waits instead of being lost", r.manager.result("c1", "hay tres archivos") === true && r.sent.length === m)
  r.server({ type: "response.done" })
  check("then it is said word for word", r.sent.length === m + 1 && r.types().at(-1) === "response.create" && /hay tres archivos/.test(JSON.stringify(r.sent.at(-1))))
  r.server({ type: "error", error: { code: "conversation_already_has_active_response", message: "x" } })
  r.server({ type: "response.created" })
  const k = r.sent.length
  r.server({ type: "response.done" })
  check("a refused response is asked again", r.sent.length === k + 1 && r.types().at(-1) === "response.create")
  r.server({ type: "response.created" })
  r.server({ type: "response.done" })
  r.server({ type: "input_audio_buffer.speech_started" })
  check("nothing is said over the person", r.manager.progress("c1", "x") === false)
  r.manager.result("c1", "otro")
  r.server({ type: "input_audio_buffer.speech_stopped" })
  const w = r.sent.length
  r.manager.state()
  check("a turn just heard goes first", r.sent.length === w)
  r.advance(7000)
  r.manager.state()
  check("a turn with no words does not hold the result for ever", r.sent.length === w + 1)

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
  check("the microphone is open", r.log.some((l) => l.startsWith("capture")))
  r.frame()!(new Uint8Array(FRAME_BYTES).fill(1))
  check("frames go as session.input_audio.append, and the greeting as commentary", r.types().at(-2) === "session.input_audio.append" && r.types().at(-1) === "session.commentary.append")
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
  check("busy frees the slot and closes the microphone", busy.log.at(-1) === "audio-stop" && (await busy.manager.start({ lang: "en" }) as { ok?: boolean }).ok === true)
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
  await tick()
  soft.frame()!(new Uint8Array(FRAME_BYTES).fill(1))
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

console.log("a microphone that does not sound")
{
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const zero = new Uint8Array(FRAME_BYTES)
  const slow = rig()
  await slow.manager.start({ lang: "es" })
  slow.handlers().open()
  slow.server({ type: "session.created" })
  slow.server({ type: "session.updated" })
  await tick()
  slow.frame()!(zero)
  check("server ready but microphone asleep: still connecting", slow.manager.state().snapshot?.phase === "connecting")
  for (let i = 0; i < 4; i++) slow.frame()!(new Uint8Array(FRAME_BYTES).fill(100))
  check("the pop of a microphone waking up is neither sent nor taken for a voice", slow.manager.state().snapshot?.phase === "connecting" && !slow.types().includes("input_audio_buffer.append"))
  slow.frame()!(new Uint8Array(FRAME_BYTES).fill(1))
  check("it listens with the first real sound", slow.manager.state().snapshot?.phase === "listening")
  slow.server({ type: "response.created" })
  slow.server({ type: "response.output_audio.delta", delta: Buffer.alloc(960).toString("base64") })
  slow.server({ type: "response.done" })
  slow.server({ type: "input_audio_buffer.speech_started" })
  check("nothing cuts the greeting", !slow.log.includes("flush"))
  slow.server({ type: "input_audio_buffer.speech_stopped" })
  check("a noise with no words does not leave it thinking for ever", slow.manager.state().snapshot?.phase === "thinking" && (slow.advance(7000), slow.frame()!(new Uint8Array(FRAME_BYTES).fill(1)), slow.manager.state().snapshot?.phase === "listening"))
  check("no warning while it sounds", slow.manager.state().snapshot?.micSilent === undefined)
  slow.advance(700)
  slow.frame()!(zero)
  check("a microphone that goes silent during the call is shown", slow.manager.state().snapshot?.micSilent === true)
  slow.manager.stop()
  const eager = rig()
  await eager.manager.start({ lang: "es" })
  eager.handlers().open()
  eager.server({ type: "session.created" })
  await tick()
  for (let i = 0; i < 6; i++) eager.frame()!(new Uint8Array(FRAME_BYTES).fill(40))
  eager.server({ type: "session.updated" })
  check("whoever is already talking is not greeted over", !/Aló/.test(JSON.stringify(eager.sent)) && eager.types().includes("input_audio_buffer.append"))
  eager.manager.stop()
  const swap = rig("openai-realtime", true, { other: "laptop", source: null })
  await swap.manager.start({ lang: "es" })
  await wait(45)
  check("a dead default microphone gives way to the computer's", swap.log.includes("capture:laptop"), swap.log)
  await wait(45)
  check("both dead: the call ends and says why", swap.manager.state().snapshot?.errorCode === "silent-mic")
  const own = rig("openai-realtime", true, { other: "laptop" })
  await own.manager.start({ lang: "es" })
  await wait(45)
  check("a source set by hand is never replaced", !own.log.includes("capture:laptop") && own.manager.state().snapshot?.errorCode === "silent-mic")
}

console.log("a forgotten call")
{
  const wait = (ms = 25) => new Promise((r) => setTimeout(r, ms))
  const open = async (cfg: { silenceMs?: number; workMs?: number }) => {
    const r = rig("openai-realtime", true, { quiet: cfg })
    await r.manager.start({ lang: "es" })
    r.handlers().open()
    r.server({ type: "session.created" })
    r.server({ type: "session.updated" })
    await tick()
    r.frame()!(new Uint8Array(FRAME_BYTES).fill(1))
    return r
  }
  const spoken = (r: ReturnType<typeof rig>) => { r.server({ type: "response.created" }); r.server({ type: "response.output_audio.delta", delta: Buffer.alloc(4800).toString("base64") }); r.server({ type: "response.done" }) }
  const pass = async (r: ReturnType<typeof rig>, ms: number) => { for (let left = ms; left > 0; left -= 20_000) { r.manager.state(); r.advance(Math.min(left, 20_000)); r.manager.state(); await wait() } }
  const heard = (r: ReturnType<typeof rig>, text: string) => r.sent.some((m) => JSON.stringify(m).includes(text))
  const r = await open({ silenceMs: 30_000, workMs: 300_000 })
  spoken(r)
  await pass(r, 25_000)
  check("a short silence is left alone", !heard(r, "Sigues"))
  await pass(r, 10_000)
  check("a long one gets a question", heard(r, "¿Sigues ahí?"))
  spoken(r)
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "input_audio_buffer.speech_stopped" })
  r.server({ type: "conversation.item.input_audio_transcription.completed", transcript: "Sí, dime" })
  spoken(r)
  await pass(r, 35_000)
  check("an answer starts the count again: it asks, it does not warn", !heard(r, "cuelgo en unos"))
  spoken(r)
  r.server({ type: "conversation.item.input_audio_transcription.completed", transcript: "..." })
  await pass(r, 35_000)
  check("a noise is no answer: the warning", heard(r, "cuelgo en unos segundos"))
  spoken(r)
  await pass(r, 20_000)
  check("then the goodbye, still on the line", heard(r, "Hasta luego") && r.manager.state().snapshot?.phase !== "ended")
  spoken(r)
  await pass(r, 1000)
  check("and it hangs up saying why", r.manager.state().snapshot?.errorCode === "silence" && r.log.includes("audio-stop"), r.manager.state().snapshot)
  const w = await open({ silenceMs: 30_000, workMs: 300_000 })
  spoken(w)
  w.server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c1", arguments: '{"request":"x"}' } })
  spoken(w)
  await pass(w, 200_000)
  check("work under way: no question", !heard(w, "Sigues") && w.manager.state().snapshot?.phase !== "ended")
  await pass(w, 160_000)
  check("work that takes long: it says so and hangs up", heard(w, "va para largo") && w.manager.state().snapshot?.errorCode === "long-work", w.manager.state().snapshot)
  const never = await open({ silenceMs: 0, workMs: 0 })
  spoken(never)
  await pass(never, 600_000)
  check("0 turns it off", never.manager.state().snapshot?.phase === "listening")
  never.manager.stop()
}

console.log("echo cancellation")
{
  const calls: string[] = []
  const fake = (sink: string, load: string | null) => (args: readonly string[]) => {
    calls.push(args.join(" "))
    if (args[0] === "list") return "12\tmodule-echo-cancel\tsource_name=apex_call_mic\n13\tmodule-other\t"
    if (args[0] === "get-default-sink") return sink
    if (args[0] === "get-default-source") return "mic"
    return args[0] === "load-module" ? load : ""
  }
  const undo = echoCancel(fake("speakers", "77"))
  check("one left behind is removed, only ours", calls.includes("unload-module 12") && !calls.includes("unload-module 13"))
  check("it sits between the default devices", calls.some((c) => c.startsWith("load-module module-echo-cancel") && c.includes("source_master=mic") && c.includes("sink_master=speakers")))
  undo?.()
  check("and is removed at the end", calls.at(-1) === "unload-module 77")
  check("not with Bluetooth, and a failure is not fatal", echoCancel(fake("bluez_output.x", "77")) === null && echoCancel(fake("speakers", null)) === null)
  const argv: string[][] = []
  let undone = 0
  const child = () => ({ on() {}, stdout: { on() {} }, stdin: { on() {}, write() {}, destroy() {} }, kill() {} })
  const spawn = ((_: string, a: string[]) => (argv.push(a), child())) as never
  const audio = pulseAudio(spawn, () => () => void undone++)
  audio.startCapture(() => {})
  audio.play(new Uint8Array(2))
  audio.stop()
  check("microphone and voice both go through it", argv[0]!.includes("--device=apex_call_mic") && argv[1]!.includes("--device=apex_call_out") && undone === 1)
  const own = pulseAudio(spawn, () => { throw new Error("must not run") })
  own.startCapture(() => {}, "my-mic")
  check("a source set by hand is used as it is", argv.at(-1)!.includes("--device=my-mic"))
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

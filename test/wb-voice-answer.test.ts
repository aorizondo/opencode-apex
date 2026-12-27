/**
 * 2.4.42, the review's V2, V3, V6, V7, V8, V9 and V11: a spoken yes answers the one permission that was heard just before it, and nothing
 * else. Three parts: the call (daemon/call.ts) says which question each word follows; the two modes take it only for that one; and both
 * together, from the voice server's events to OpenCode's permission. Fake socket, sound, clock and OpenCode. Invented data only.
 * Run: bun test/wb-voice-answer.test.ts
 */
import { createCallManager, FRAME_BYTES, type CallAudio, type CallDeps, type SocketHandlers, type StateReply } from "../daemon/call"
import { createVoiceRoute } from "../daemon/voice"
import type { CallTarget } from "../core/voice/call-config"
import type { CallDaemonPort } from "../core/voice-call-client"
import { ASK_TTL_MS, createButler, type Ask, type ButlerServer } from "../core/voice-call-butler.js"
import { createConsent } from "../core/voice-call-consent.js"
import { createCallHandlers } from "../core/wb-voice-call-rpc"

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) pass++
  else {
    fail++
    console.log(`  ✗ ${name}`, extra ?? "")
  }
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))

const SECOND = Buffer.alloc(48000).toString("base64")
function phone(protocol: "openai-realtime" | "openai-live" = "openai-realtime", over: Partial<CallDeps> = {}, clock = { now: 1_000_000 }) {
  const sent: Array<Record<string, any>> = []
  let handlers!: SocketHandlers
  const audio: CallAudio = {
    startCapture(onFrame) {
      for (let i = 0; i < 6; i++) onFrame(new Uint8Array(FRAME_BYTES).fill(5))
    },
    play() {},
    flush() {},
    stop() {},
  }
  const target: CallTarget = { ref: "openai/m", name: "Model", protocol, model: "m", url: "ws://x/v1", authorization: "Bearer SECRET" }
  const manager = createCallManager({
    config: async () => ({ enabled: true, model: "openai/m" }),
    lateMs: 5,
    holdMs: 100_000,
    resolve: () => ({ ok: true, target }),
    audio: () => audio,
    socket: (_t, h) => {
      handlers = h
      return { send: (text) => void sent.push(JSON.parse(text)), close: () => {} }
    },
    now: () => clock.now,
    tickMs: 100_000,
    silentMicMs: 100_000,
    resumeMs: 25,
    fillerMs: 12,
    ...over,
  })
  const server = (event: unknown) => handlers.message(JSON.stringify(event))
  let n = 0
  /** The voice says it: `seconds` of sound; `done`: the server has finished making it (the sound goes on). */
  const speak = (text: string, seconds = 3, done = true): void => {
    const id = `it${++n}`
    server({ type: "response.created" })
    for (const part of text.match(/.{1,12}/g) ?? []) server({ type: "response.output_audio_transcript.delta", item_id: id, delta: part })
    for (let i = 0; i < seconds; i++) server({ type: "response.output_audio.delta", item_id: id, content_index: 0, delta: SECOND })
    if (done) server({ type: "response.done", response: { status: "completed" } })
  }
  let u = 0
  /** The person starts to talk now; the words come when the returned function is called. */
  const talk = (): ((words: string) => void) => {
    const id = `u${++u}`
    server({ type: "input_audio_buffer.speech_started" })
    server({ type: "input_audio_buffer.speech_stopped" })
    server({ type: "input_audio_buffer.committed", item_id: id })
    return (words) => server({ type: "conversation.item.input_audio_transcription.completed", item_id: id, transcript: words })
  }
  let c = 0
  const delegate = async (): Promise<void> => {
    server({ type: "response.created" })
    server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: `c${++c}`, arguments: '{"request":""}' } })
    server({ type: "response.done", response: { status: "completed" } })
    await tick(10)
  }
  const open = (): void => {
    handlers.open()
    if (protocol === "openai-live") return server({ type: "session.started" })
    server({ type: "session.created" })
    server({ type: "session.updated" })
    clock.now += 3000
    server({ type: "response.created" })
    server({ type: "response.done", response: { status: "completed" } })
    sent.length = 0
  }
  /** The questions and lines the voice was asked to say, in order. */
  const lines = (): string[] => sent.filter((m) => m.type === "response.create" && m.response?.instructions).map((m) => String(m.response.instructions).replace(/^.*?function: /, ""))
  return { manager, sent, server, speak, talk, delegate, open, lines, clock, advance: (ms: number) => void (clock.now += ms) }
}
const META = { tag: "permission", ask: "A", essential: "Permiso para ejecutar «rm -rf» (borra).", again: "Permiso para ejecutar «rm -rf» (borra). ¿Lo autorizo?" }
const QUESTION = "Permiso para ejecutar «rm -rf» (borra). El texto exacto está en la pantalla. ¿Lo autorizo? Di «sí, procede» o «no lo hagas»."
const started = async (protocol: "openai-realtime" | "openai-live" = "openai-realtime", over: Partial<CallDeps> = {}) => {
  const r = phone(protocol, over)
  await r.manager.start({ lang: "es" })
  r.open()
  return r
}
const answerOf = (state: StateReply) => state.delegations.at(-1)?.answer

console.log("V6 and V7: a question that is cut is known as such, whole or repeated")
{
  const r = await started()
  r.manager.say(QUESTION, META)
  r.speak(QUESTION, 4)
  r.advance(300)
  r.server({ type: "input_audio_buffer.speech_started" })
  const cuts = r.manager.state().askCuts
  check("cut after the server finished making it, while it still sounds: not heard", cuts?.length === 1 && cuts[0]!.essential === false && cuts[0]!.ask === "A", cuts)
  r.server({ type: "input_audio_buffer.speech_stopped" })
  await tick(60)
  // Nobody answers a noise: after a while the line is free again.
  r.advance(7000)
  r.manager.state()
  check("a noise: the essentials and the question again", r.lines().at(-1) === META.again, r.lines())
  r.speak(META.again, 3)
  r.advance(100)
  r.server({ type: "input_audio_buffer.speech_started" })
  const again = r.manager.state().askCuts
  check("the repeated question cut at once: not heard either, and still the same question", again?.length === 1 && again[0]!.essential === false && again[0]!.ask === "A", again)
  r.server({ type: "input_audio_buffer.speech_stopped" })
  await tick(60)
  r.advance(7000)
  r.manager.state()
  r.speak(META.again, 3)
  r.advance(2700)
  r.server({ type: "input_audio_buffer.speech_started" })
  check("and heard when the essentials did sound", r.manager.state().askCuts?.[0]?.essential === true)
  r.manager.stop()
}
{
  const r = await started()
  r.manager.say(QUESTION, META)
  r.server({ type: "response.created" })
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "response.done", response: { status: "cancelled" } })
  const cuts = r.manager.state().askCuts
  check("a question cancelled before any sound is told once as not heard", cuts?.length === 1 && cuts[0]!.essential === false, cuts)
  r.manager.stop()
}
{
  const r = await started()
  r.manager.say(QUESTION, META)
  r.speak(QUESTION, 4)
  r.advance(5000)
  r.server({ type: "input_audio_buffer.speech_started" })
  check("a question heard to the end is not a cut one", r.manager.state().askCuts === undefined)
  r.manager.stop()
}

console.log("V8 and V3: which question the words follow")
{
  const r = await started()
  r.talk()("Vale, perfecto")
  r.manager.say(QUESTION, META)
  r.advance(7000)
  r.manager.state()
  r.speak(QUESTION, 4)
  r.advance(4500)
  r.talk()("Mmm, a ver")
  await r.delegate()
  const d = r.manager.state().delegations.at(-1)
  check("what was said before the question is not part of the answer", d?.answer?.words === "Mmm, a ver" && d.answer.ask === "A" && d.answer.read === true && d.request.includes("Vale, perfecto"), d)
  r.manager.stop()
}
{
  const r = await started()
  const late = r.talk()
  r.advance(7000)
  r.manager.state()
  r.manager.say(QUESTION, META)
  r.speak(QUESTION, 4)
  r.advance(4500)
  late("sí, adelante")
  await r.delegate()
  check("nor is something said before it whose transcript came after", answerOf(r.manager.state()) === undefined)
  r.manager.stop()
}
{
  const r = await started()
  r.manager.say("Una respuesta larga de otra cosa.")
  r.speak("Una respuesta larga de otra cosa.", 5)
  r.manager.say(QUESTION, META)
  r.speak(QUESTION, 4)
  r.advance(1000)
  r.talk()("sí, procede")
  await r.delegate()
  const s = r.manager.state()
  check("a question still behind another sound was not heard: a yes is not for it", answerOf(s) === undefined && s.askCuts?.[0]?.essential === false, s)
  r.advance(20_000)
  r.talk()("sí, procede")
  await r.delegate()
  check("and time passing does not make it heard", answerOf(r.manager.state()) === undefined)
  r.manager.stop()
}
{
  const r = await started()
  r.manager.say(QUESTION, META)
  r.speak(QUESTION, 4)
  r.advance(4500)
  r.manager.say("Han pasado los tests. ¿Los subo?")
  r.speak("Han pasado los tests. ¿Los subo?", 2)
  r.advance(2500)
  r.talk()("sí")
  await r.delegate()
  check("another line in between: the yes is for that one", answerOf(r.manager.state()) === undefined)
  r.manager.stop()
}
{
  const r = await started()
  r.talk()("mira los tests")
  await r.delegate()
  const id = r.manager.state().delegations[0]!.id
  r.speak("Vale, voy con ello.", 1)
  r.advance(1500)
  r.manager.say(QUESTION, META)
  r.speak(QUESTION, 4)
  r.advance(9000)
  check("a wait line goes out", r.manager.progress(id, "Sigo con ello."))
  r.speak("Sigo con ello.", 1)
  r.advance(1500)
  r.talk()("sí, procede")
  await r.delegate()
  const a = answerOf(r.manager.state())
  check("a wait line of apex's own asks nothing: the yes is still for the question", a?.ask === "A" && a.words === "sí, procede" && a.read === true, a)
  r.manager.stop()
}
{
  const r = await started()
  r.talk()("mira los tests")
  await r.delegate()
  const id = r.manager.state().delegations[0]!.id
  r.speak("Vale, voy con ello.", 1)
  r.advance(1500)
  r.manager.say(QUESTION, META)
  r.speak(QUESTION, 4)
  r.advance(9000)
  r.manager.progress(id, "Sigo con ello, dame un momento.")
  r.speak("Sigo con ello, dame un momento.", 3)
  r.advance(500)
  r.server({ type: "input_audio_buffer.speech_started" })
  r.server({ type: "input_audio_buffer.speech_stopped" })
  await tick(60)
  r.advance(7000)
  r.manager.state()
  check("a wait line cut by a noise is said again", /Sigo con ello/.test(r.lines().at(-1) ?? ""), r.lines())
  r.speak("Sigo con ello, dame un momento.", 3)
  r.advance(3500)
  r.talk()("sí")
  await r.delegate()
  check("and it still asks nothing: the yes is for the question", answerOf(r.manager.state())?.ask === "A")
  r.manager.stop()
}
{
  const r = await started()
  r.manager.say(QUESTION, META)
  r.speak(QUESTION, 4)
  r.advance(300)
  r.talk()("sí")
  await r.delegate()
  check("a yes over the first words carries that the essentials were not heard", answerOf(r.manager.state())?.read === false)
  r.manager.stop()
}
{
  const r = await started()
  r.manager.say(QUESTION, META)
  r.speak(QUESTION, 4)
  r.advance(4500)
  r.talk()("sí")
  r.talk()("no, espera")
  await r.delegate()
  check("everything said after the question counts, not only the yes", answerOf(r.manager.state())?.words === "sí no, espera")
  r.manager.stop()
}
{
  const r = await started()
  r.manager.say(QUESTION, META)
  r.sent.length = 0
  r.server({ type: "error", error: { code: "conversation_already_has_active_response", message: "active_response" } })
  r.server({ type: "response.done", response: { status: "completed" } })
  r.speak(QUESTION, 4)
  r.advance(4500)
  r.talk()("sí")
  await r.delegate()
  check("a question the server made wait is still a question", answerOf(r.manager.state())?.ask === "A")
  r.manager.stop()
}
{
  const r = await started("openai-live")
  r.server({ type: "session.input_transcript.delta", delta: "Vale, perfecto" })
  r.server({ type: "session.delegation.created", delegation: { id: "d1", target: "client" } })
  await tick(10)
  check("GPT-Live: before the question, no answer", answerOf(r.manager.state()) === undefined)
  r.manager.say(QUESTION, META)
  r.server({ type: "session.output_transcript.delta", delta: QUESTION })
  r.server({ type: "session.output_audio.delta", delta: SECOND })
  r.advance(4000)
  for (const delta of ["Sí,", " procede"]) r.server({ type: "session.input_transcript.delta", delta })
  r.server({ type: "session.delegation.created", delegation: { id: "d2", target: "client" } })
  await tick(10)
  const a = answerOf(r.manager.state())
  check("GPT-Live: the words after it are its answer", a?.ask === "A" && a.words.trim() === "Sí, procede" && a.read, a)
  r.manager.stop()
}

function rig(replies: Array<string | null>, over: Partial<ButlerServer> = {}, reading: "brief" | "full" | "notice" = "brief", redact: (t: string) => string | undefined = (t) => t) {
  const log: string[] = []
  const prompts: string[] = []
  let messages: unknown[] = []
  let clock = 0
  const asks: { permissions: Ask[]; questions: Ask[] } = { permissions: [], questions: [] }
  const server: ButlerServer = {
    open: async () => "butler",
    prompt: async (_id, text) => {
      prompts.push(text)
      const reply = replies.shift()
      messages = [{ type: "user", text }, ...(reply ? [{ type: "assistant", content: [{ type: "text", text: reply }] }, { type: "idle" }] : [])]
      return true
    },
    messages: async (id) => (id === "butler" ? messages : []),
    info: async (id) => ({ title: `T ${id}`, directory: "/" }),
    permissions: async () => asks.permissions,
    questions: async () => asks.questions,
    allow: async (_s, id, allow) => {
      log.push(`${id}:${allow}`)
      asks.permissions = asks.permissions.filter((p) => p.id !== id)
      return true
    },
    answer: async () => true,
    create: async () => "new1",
    setModel: async () => true,
    models: async () => [],
    sessions: async () => [],
    stop: async () => true,
    active: async () => new Set(),
    remove: async () => undefined,
    review: async () => ({ ok: true, reason: "" }),
    ...over,
  }
  const butler = createButler({ ...(process.env.APEX_TEST_CALL_SCOPE === "session" ? { scope: "session" as const } : {}), server, now: () => clock, sleep: async (ms) => void (clock += ms), redact, reading: () => reading }, { sessionID: "ses_1", directory: "/" }, "es")
  const say = (words: string, ask: string | null, read = true) => butler.turn(words, "", true, [], [], ask === null ? null : { ask, words, read })
  return { butler, log, prompts, asks, say, wait: (ms: number) => void (clock += ms) }
}
const OPEN = '{"say":""}'
const ALLOW = (id: string) => `{"say":"Hecho.","do":[{"type":"permission","id":"${id}","allow":true}]}`
const A: Ask = { id: "A", sessionID: "ses_1", line: "shell: ls -la" }
const B: Ask = { id: "B", sessionID: "ses_1", line: "shell: git push --force", forced: true }

console.log("V2 and V3, mode butler: one question at a time, and the yes is for the one heard")
{
  const r = rig([OPEN, ALLOW("B"), ALLOW("A")])
  r.asks.permissions = [A, B]
  const q = (await r.butler.asks("ses_1")) ?? ""
  check("two at once: the dangerous one is asked first, alone", /git push/.test(q) && !/ls -la/.test(q) && r.butler.lastAsk?.()?.id === "B", q)
  check("the other waits while that one is open", (await r.butler.asks("ses_1")) === null)
  await r.say("sí, procede", "B")
  check("the yes allows the one that was heard", r.log.join() === "B:true", r.log)
  const second = (await r.butler.asks("ses_1")) ?? ""
  check("then the other one is asked", /ls -la/.test(second) && r.butler.lastAsk?.()?.id === "A", second)
  await r.say("sí", "A")
  check("and allowed by its own yes", r.log.join() === "B:true,A:true", r.log)
}
{
  const r = rig([OPEN, ALLOW("B"), ALLOW("A")])
  r.asks.permissions = [A]
  await r.butler.asks("ses_1")
  r.asks.permissions = [A, B]
  check("one that arrives while the first sounds is not asked yet", (await r.butler.asks("ses_1")) === null)
  await r.say("sí, procede", "A")
  check("a yes to the first never allows the second, whatever the butler answers", !r.log.includes("B:true"), r.log)
}
{
  const r = rig([OPEN, ALLOW("A"), ALLOW("A"), ALLOW("A")])
  r.asks.permissions = [A]
  await r.butler.asks("ses_1")
  const early = await r.say("vale, perfecto", null)
  check("a yes said before the question sounded allows nothing: apex asks it again itself", r.log.length === 0 && /ls -la.*¿Lo autorizo\?/.test(early?.say ?? "") && early?.ask?.id === "A", early)
  const cut = await r.say("sí", "A", false)
  check("nor one over its first words", r.log.length === 0 && cut?.ask?.id === "A", cut)
  await r.say("sí", "A")
  check("then a heard one does", r.log.join() === "A:true")
}
{
  const r = rig([OPEN, ALLOW("A"), ALLOW("A")])
  r.asks.permissions = [A]
  await r.butler.asks("ses_1")
  r.wait(ASK_TTL_MS + 1000)
  const late = await r.say("sí", "A")
  check("after a minute it is asked again", r.log.length === 0 && /¿Lo autorizo\?/.test(late?.say ?? ""), late)
  await r.say("sí", "A")
  check("and that yes counts: it is not refused for ever", r.log.join() === "A:true", r.log)
}
{
  const r = rig([OPEN, '{"say":"Borra la carpeta de compilación. ¿Te parece?"}', ALLOW("A")])
  r.asks.permissions = [{ ...A, line: "shell: rm -rf dist" }]
  await r.butler.asks("ses_1")
  const out = await r.say("¿y eso qué hace?", "A")
  check("after an explanation the question that ends it is apex's own, about that permission", /^Borra la carpeta de compilación\. Permiso para ejecutar «rm -rf dist».*¿Lo autorizo\?/.test(out?.say ?? "") && !/Te parece/.test(out?.say ?? "") && out?.ask?.id === "A", out)
}
{
  const r = rig([OPEN, '{"say":"","do":[]}'])
  r.asks.permissions = [A]
  await r.butler.asks("ses_1")
  r.asks.permissions = []
  await r.butler.asks("ses_1")
  check("answered on the screen: the call knows and no longer waits for it", r.butler.canAnswer?.("ses_1") === false)
}

{
  const r = rig([OPEN, ALLOW("A")])
  r.asks.permissions = [A]
  await r.butler.asks("ses_1")
  r.asks.permissions = []
  await r.butler.asks("ses_1")
  r.asks.permissions = [A]
  check("one missing from a single read of the list is asked again, not forgotten", /ls -la/.test((await r.butler.asks("ses_1")) ?? ""))
}

console.log("the same for the orders apex holds back")
{
  const RISKY = '{"say":"Voy.","do":[{"type":"send","text":"Borra la carpeta dist"}]}'
  const review = async () => ({ ok: false, reason: "no" })
  const r = rig([OPEN, RISKY, '{"say":"Eso borra la carpeta dist. ¿Lo hago?"}', '{"say":"","do":[{"type":"confirm","id":"h1"}]}', '{"say":"Borra dist. ¿Lo hago?"}'], { review })
  const held = await r.say("limpia lo viejo", null)
  check("a held order's question has a name of its own", held?.ask?.tag === "order" && held.ask.id === "h1" && held.sent.length === 0, held)
  r.asks.permissions = [B]
  check("no permission is asked over it", (await r.butler.asks("ses_1")) === null)
  const wrong = await r.say("sí, hazlo", null)
  check("a yes that was not said after that question does not release it, by code or by the butler", wrong?.sent.length === 0 && wrong.ask?.id === "h1", wrong)
  const right = await r.say("sí, hazlo", "h1")
  check("the one said after it does", right?.sent[0]?.text === "Borra la carpeta dist", right)
  for (const words of ["Vale, déjalo", "Puedes cancelar", "Vale, para", "Hazlo mañana"]) {
    const x = rig([OPEN, RISKY, '{"say":"Eso borra la carpeta dist. ¿Lo hago?"}', '{"say":"De acuerdo."}'], { review })
    await x.say("limpia lo viejo", null)
    check(`«${words}» releases nothing`, (await x.say(words, "h1"))?.sent.length === 0)
  }
  const two = rig([OPEN, '{"say":"Voy.","do":[{"type":"send","text":"Borra la carpeta dist"},{"type":"send","text":"Publica la web"}]}', '{"say":"Eso borra dist. ¿Lo hago?"}'], { review })
  const first = await two.say("limpia y publica", null)
  check("two dangerous orders at once: only one waits for the yes", (two.prompts[2]!.match(/\[held\]/g) ?? []).length === 1 && /one at a time/.test(two.prompts[2]!) && first?.ask?.id === "h1", two.prompts[2])
  const out = await two.say("sí", "h1")
  check("and the yes sends that one alone", out?.sent.length === 1 && out.sent[0]!.text === "Borra la carpeta dist", out)
}

console.log("V11, mode butler: ordinary ones are read by apex too, and no secret goes to a model")
{
  const redact = (t: string) => t.replace(/demo-\d+/g, "[SECRET]")
  const secret: Ask = { id: "S", sessionID: "ses_1", line: "webfetch: https://api.example/x X-Auth: demo-123456", message: "con demo-123456" }
  for (const reading of ["notice", "brief", "full"] as const) {
    const r = rig([OPEN, '{"say":"Quiere usar la clave demo-123456."}', '{"say":"Vale."}'], {}, reading, redact)
    r.asks.permissions = [secret]
    const q = (await r.butler.asks("ses_1")) ?? ""
    await r.say("¿qué?", "S")
    check(`${reading}: apex's own reading, with no secret, and none in what the butler gets`, /¿Lo autorizo\?/.test(q) && !/demo-/.test(q) && !r.prompts.some((p) => p.includes("demo-")) && r.prompts.some((p) => p.includes("[permission] id S")), [q, r.prompts])
    if (reading === "notice") check("notice says no detail", /permiso en la pantalla/.test(q) && !/página/.test(q), q)
  }
  const none = rig([OPEN, '{"say":"Vale."}'], {}, "brief", () => undefined)
  none.asks.permissions = [secret]
  await none.butler.asks("ses_1")
  await none.say("¿qué?", "S")
  check("with no redaction engine the butler gets no details either", !none.prompts.some((p) => p.includes("demo-") || p.includes("api.example")), none.prompts)
}

console.log("V2, V3, V8 and V9, mode direct")
{
  const log: string[] = []
  let waiting: Ask[] = [A, B]
  let clock = 0
  let broken = false
  const server = {
    permissions: async () => {
      if (broken) throw new Error("x")
      return waiting
    },
    allow: async (_s: string, id: string, allow: boolean) => {
      const there = waiting.some((p) => p.id === id)
      if (there) log.push(`${id}:${allow}`)
      waiting = waiting.filter((p) => p.id !== id)
      return there
    },
  }
  const make = () => createConsent(server, "es", { redact: (t) => t, now: () => clock })
  const yes = (ask: string, read = true) => ({ ask, words: "sí, procede", read })
  let c = make()
  const first = (await c.asks("ses_1")) ?? ""
  check("two at once: one is asked, the dangerous one", /git push/.test(first) && c.lastAsk()?.id === "B", first)
  check("the other waits", (await c.asks("ses_1")) === null)
  check("the yes allows it", /autorizado/.test((await c.turn("sí, procede", true, yes("B"))) ?? "") && log.join() === "B:true")
  check("and the other is asked next, not lost", /ls -la/.test((await c.asks("ses_1")) ?? ""))
  waiting = [A, B]
  log.length = 0
  c = make()
  waiting = [A]
  await c.asks("ses_1")
  waiting = [A, B]
  await c.asks("ses_1")
  await c.turn("sí, procede", true, yes("A"))
  check("a yes to A never allows B, that arrived meanwhile", log.join() === "A:true", log)

  waiting = [A]
  log.length = 0
  c = make()
  await c.asks("ses_1")
  check("a yes from before the question allows nothing: asked again", /¿Lo autorizo\?/.test((await c.turn("vale, perfecto", true, null)) ?? "") && log.length === 0)
  check("nor one over its first words", /¿Lo autorizo\?/.test((await c.turn("sí", true, yes("A", false))) ?? "") && log.length === 0)
  check("a request from before the question goes on to the session", (await c.turn("añade los tests del login", true, null)) === null)
  check("words before and after the question: only the ones after are judged", /¿Lo autorizo\?/.test((await c.turn("Vale, perfecto Mmm, a ver", true, { ask: "A", words: "Mmm, a ver", read: true })) ?? "") && log.length === 0)
  clock += 30 * 60_000
  check("half an hour later a normal request is not taken for an answer", (await c.turn("añade los tests del login", true, { ask: "A", words: "añade los tests del login", read: true })) === null)
  check("but a yes then is asked again, not granted", /¿Lo autorizo\?/.test((await c.turn("sí", true, yes("A"))) ?? "") && log.length === 0)
  broken = true
  check("a server that does not answer loses nothing", (await c.asks("ses_1")) === null && c.canAnswer("ses_1"))
  broken = false
  waiting = []
  const four = await Promise.all(["pasa los tests", "abre la web", "mira el login", "haz un resumen"].map((w) => c.turn(w, true, { ask: "A", words: w, read: true })))
  check("answered on the screen: the next requests go to the session, none is lost", four.every((x) => x === null) && !c.canAnswer("ses_1"), four)
}
{
  const waiting: Ask[] = [A, { ...A, id: "C", line: "shell: cat b" }]
  let clock = 0
  const c = createConsent({ permissions: async () => waiting, allow: async () => true }, "es", { redact: (t) => t, now: () => clock })
  const heard: string[] = []
  for (let i = 0; i < 12; i++) {
    if (await c.asks("ses_1")) heard.push(c.lastAsk()!.id)
    clock += ASK_TTL_MS + 1
  }
  check("nobody answers: each one is asked, the one passed over once more, and never without end", heard.includes("A") && heard.includes("C") && heard.length <= 4, heard)
}

console.log("all together: the voice server's events, the call, the plugin and OpenCode")
async function whole(mode: "direct" | "butler", replies: string[] = [], over: Partial<ButlerServer> = {}) {
  const clock = { now: 1_000_000 }
  const line = phone("openai-realtime", {}, clock)
  const route = createVoiceRoute({ call: line.manager })
  const daemon: CallDaemonPort = { post: async (action, body) => ((await route("POST", `/workbench/voice/call/${action}`, JSON.parse(JSON.stringify(body)) as Record<string, unknown>))?.body ?? null) as never }
  const r = rig(replies, over)
  const prompts: string[] = []
  const handlers = createCallHandlers({
    config: () => ({ enabled: true, call: { enabled: true, model: "openai/m", mode } }) as never,
    daemon,
    session: { prompt: async (_s, _d, text) => (prompts.push(text), true), messages: async () => ({ data: [] }) },
    butler: () => r.butler,
    consent: () => createConsent({ permissions: async () => r.asks.permissions, allow: async (_s, id, allow) => (r.log.push(`${id}:${allow}`), (r.asks.permissions = r.asks.permissions.filter((p) => p.id !== id)), true) }, "es", { redact: (t) => t, now: () => clock.now }),
    resolve: () => ({ ok: true, target: { ref: "openai/m", name: "M", protocol: "openai-realtime", model: "m", url: "ws://h/v1" } }),
    now: () => clock.now,
    // Real pauses are short; the call's clock moves only when the test says so.
    sleep: async () => void (await tick(1)),
  })
  const start = handlers["call.start"]!({ sessionID: "ses_1", directory: "/p", lang: "es" } as never)
  await tick(5)
  line.open()
  await start
  /** Work under way, so the plugin follows the session and sees its permissions. */
  line.talk()("lanza los tests de siempre")
  await line.delegate()
  await tick(20)
  let heard = 0
  /** Five seconds: a window that asks for the state now and then, too seldom for its card to count as in view. */
  const later = async (): Promise<void> => {
    await handlers["call.state"]!({} as never)
    line.advance(5000)
  }
  /** The voice says what it was asked to, line by line, each one to its end; it stops at the line `until` matches, just as it begins to sound. */
  const hear = async (until?: RegExp): Promise<string> => {
    for (let idle = 0; idle < 4; ) {
      await tick(15)
      const next = line.lines()[heard]
      if (next === undefined) {
        idle++
        continue
      }
      idle = 0
      heard++
      line.speak(next, 4)
      if (until?.test(next)) return next
      await later()
    }
    return ""
  }
  // The first line («on it») is heard, and the time in which the call does not look for permissions is over.
  if (!over.review) {
    await hear()
    await later()
  }
  return { ...line, hear, later, look: async () => void (await handlers["call.state"]!({} as never)), asks: r.asks, log: r.log, prompts, stop: async () => (await handlers["call.stop"]!({} as never), line.manager.stop()) }
}
{
  const r = await whole("direct")
  r.asks.permissions = [A]
  check("the question goes out", (await r.hear(/ls -la/)) !== "", r.lines())
  r.asks.permissions = [A, B]
  r.advance(300)
  r.talk()("sí")
  await r.delegate()
  const again = await r.hear(/ls -la/)
  check("direct: a yes before the essentials were heard, with nothing in view, allows nothing", r.log.length === 0, r.log)
  check("the same question is said again", /ls -la.*¿Lo autorizo\?/.test(again), r.lines())
  await r.later()
  r.talk()("sí, procede")
  await r.delegate()
  await tick(60)
  check("direct: the yes heard after it allows that one alone", r.log.join() === "A:true", r.log)
  check("and nothing of that reached the session as a request", r.prompts.length === 1, r.prompts)
  check("then the other one is asked", (await r.hear(/git push/)) !== "", r.lines())
  await r.later()
  r.talk()("vale, déjalo")
  await r.delegate()
  check("a sentence that is no yes allows nothing and asks again", (await r.hear(/git push/)) !== "" && r.log.join() === "A:true", r.log)
  await r.later()
  r.talk()("no")
  await r.delegate()
  await tick(60)
  check("a no denies it", r.log.join() === "A:true,B:false", r.log)
  await r.stop()
}
{
  const r = await whole("butler", [OPEN, '{"say":"Lo lanzo.","do":[{"type":"send","text":"Lanza los tests"}]}', ALLOW("B"), ALLOW("A")])
  r.asks.permissions = [A, B]
  check("butler: the dangerous one is asked", (await r.hear(/git push/)) !== "", r.lines())
  await r.later()
  r.talk()("sí, procede")
  await r.delegate()
  await tick(60)
  check("butler: its yes allows it", r.log.join() === "B:true", r.log)
  check("then the other one is asked", (await r.hear(/ls -la/)) !== "", r.lines())
  await r.later()
  r.talk()("dale")
  await r.delegate()
  await tick(60)
  check("and allowed", r.log.join() === "B:true,A:true", r.log)
  await r.stop()
}

{
  // The window is open: a permission's card is in view, so a yes over its first words counts; a held order has no card.
  const r = await whole("direct")
  r.asks.permissions = [A]
  await r.hear(/ls -la/)
  r.advance(300)
  await r.look()
  r.talk()("sí")
  await r.delegate()
  await tick(60)
  check("in view: a yes over the first words of a permission counts", r.log.join() === "A:true", r.log)
  await r.stop()
  const SAY = '{"say":"Eso borra la carpeta dist y todo lo que hay dentro. ¿Lo hago?"}'
  const CONFIRM = '{"say":"","do":[{"type":"confirm","id":"h1"}]}'
  const h = await whole("butler", [OPEN, '{"say":"Voy.","do":[{"type":"send","text":"Borra la carpeta dist"}]}', SAY, CONFIRM, SAY], { review: async () => ({ ok: false, reason: "no" }) })
  await h.hear(/Eso borra/)
  h.advance(300)
  await h.look()
  h.talk()("sí")
  await h.delegate()
  await tick(60)
  check("a held order is on no screen: a yes over its first words sends nothing", h.prompts.length === 0, h.prompts)
  check("and it is asked again", (await h.hear(/Eso borra/)) !== "", h.lines())
  await h.later()
  h.talk()("sí, hazlo")
  await h.delegate()
  await tick(60)
  check("the yes heard after it sends it", h.prompts.length === 1 && /Borra la carpeta dist/.test(h.prompts[0]!), h.prompts)
  await h.stop()
}

console.log(`\n${pass} ✓ · ${fail} ✗`)
process.exit(fail === 0 ? 0 : 1)

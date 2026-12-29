/**
 * The rules of the spoken yes (wb-voice-answer, wb-voice-yes, wb-voice-permission-read) when the Desktop app makes the call, end to end: the
 * voice server's events, the real helper (daemon/call-helper.ts), the real controller of the window (gui/call-desktop.ts), the queue
 * (core/voice-call-remote.ts) and the real decider on the server. Which question a yes answers, what was heard of it, and replies and requests
 * lost, repeated or late between the app and the server. Fake socket, sound, clock and OpenCode. Invented data only.
 * Run: bun test/call-yes-helper.test.ts
 */
import { FRAME_BYTES, type SocketHandlers } from "../daemon/call"
import { runHelper } from "../daemon/call-helper"
import { createDesktopCall, type DesktopHost, type ProcExit, type ProcLike } from "../gui/call-desktop"
import type { Destination } from "../gui/call-target-model"
import { ASK_TTL_MS, createButler, type Ask, type ButlerServer } from "../core/voice-call-butler"
import { createConsent } from "../core/voice-call-consent"
import { createCallHandlers } from "../core/wb-voice-call-rpc"
import { verdictOf } from "../core/voice/consent"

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
const tick = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms))
const until = async (cond: () => boolean, ms = 1500): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await tick(5)) if (cond()) return true
  return cond()
}
const SECOND = Buffer.alloc(48000).toString("base64")
const A: Ask = { id: "A", sessionID: "ses_1", line: "shell: ls -la" }
const B: Ask = { id: "B", sessionID: "ses_1", line: "shell: git push --force", forced: true }
const OPEN = '{"say":""}'
const ALLOW = (id: string) => `{"say":"Hecho.","do":[{"type":"permission","id":"${id}","allow":true}]}`

type Fault = "none" | "lose-reply" | "lose-request" | "twice"

async function whole(mode: "direct" | "butler", replies: string[] = [], options: { showing?: string; review?: ButlerServer["review"] } = {}) {
  const clock = { now: 1_000_000 }
  let permissions: Ask[] = []
  const log: string[] = []
  const prompts: string[] = []
  const allow = async (_s: string, id: string, yes: boolean) => {
    if (!permissions.some((p) => p.id === id)) return false
    log.push(`${id}:${yes}`)
    permissions = permissions.filter((p) => p.id !== id)
    return true
  }
  let messages: unknown[] = []
  const server: ButlerServer = {
    open: async () => "butler",
    prompt: async (_id, text) => {
      const reply = replies.shift() ?? OPEN
      messages = [{ type: "user", text }, { type: "assistant", content: [{ type: "text", text: reply }] }, { type: "idle" }]
      return true
    },
    messages: async (id) => (id === "butler" ? messages : []),
    info: async () => ({ title: "Tests", directory: "/p" }),
    permissions: async () => permissions,
    questions: async () => [],
    allow,
    answer: async () => true,
    create: async () => "new1",
    setModel: async () => true,
    models: async () => [],
    sessions: async () => [],
    stop: async () => true,
    active: async () => new Set(),
    remove: async () => undefined,
    review: options.review ?? (async () => ({ ok: true, reason: "" })),
  }
  const handlers = createCallHandlers({
    config: () => ({ enabled: true, call: { enabled: true, model: "openai/m", mode, silenceSeconds: 0, workMinutes: 0, session: {}, vocabulary: {}, tools: {}, transcription: {}, turnDetection: {} } }) as never,
    daemon: { post: async () => { throw new Error("the daemon is not used") } },
    session: { prompt: async (_s, _d, text) => (prompts.push(text), true), messages: async () => ({ data: [] }) },
    butler: () => createButler({ ...(process.env.APEX_TEST_CALL_SCOPE === "session" ? { scope: "session" as const } : {}), server, now: () => clock.now, sleep: async () => void (await tick(1)), redact: (t) => t }, { sessionID: "ses_1", directory: "/p" }, "es"),
    consent: () => createConsent({ permissions: async () => permissions, allow }, "es", { redact: (t) => t, now: () => clock.now }),
    resolve: () => ({ ok: true, target: { ref: "openai/m", name: "M", protocol: "openai-realtime", model: "m", url: "wss://voice.example/v1/realtime" } }),
    now: () => clock.now,
    sleep: async () => void (await tick(1)),
  })

  // --- the computer of the person: the helper, with a fake sound card and a fake voice server
  const sent: Array<Record<string, any>> = []
  let wire!: SocketHandlers
  const spawn = (spec: { stdin: string }): ProcLike => {
    const items = spec.stdin.split("\n").filter(Boolean)
    const outputs: Array<(s: string, t: string) => void> = []
    const exits: Array<(e: ProcExit) => void> = []
    let wake: (() => void) | undefined
    let closed = false
    let alive = true
    const input = async function* () {
      for (;;) {
        if (items.length > 0) yield items.shift()!
        else if (closed) return
        else await new Promise<void>((done) => (wake = done))
      }
    }
    setTimeout(() => {
      void runHelper(
        { input: input(), write: (t) => outputs.forEach((f) => f("stdout", t)) },
        {
          audio: () => ({ startCapture: (on) => { for (let i = 0; i < 6; i++) on(new Uint8Array(FRAME_BYTES).fill(5)) }, play() {}, flush() {}, stop() {} }),
          socket: (_t, h) => ((wire = h), { send: (t) => void sent.push(JSON.parse(t)), close() {} }),
          now: () => clock.now,
          stateMs: 5,
          engine: { tickMs: 100_000, lateMs: 5, holdMs: 100_000, silentMicMs: 100_000, resumeMs: 25, fillerMs: 12 },
        },
      ).then(() => ((alive = false), exits.forEach((f) => f({ code: 0, timedOut: false, killed: false }))))
    }, 0)
    const end = () => ((closed = true), wake?.())
    return {
      Write: (text, close) => (items.push(...text.split("\n").filter(Boolean)), wake?.(), close && end(), alive),
      Kill: end,
      Running: () => alive,
      Output: { Connect: (f) => void outputs.push(f) },
      Exited: { Connect: (f) => void exits.push(f) },
    }
  }

  // --- the way between the app and the server
  let fault: Fault = "none"
  let faults = 0
  let syncs = 0
  /** Only syncs that carry something the person said: those are the ones that matter. */
  const carries = (input: any): boolean => (input?.state?.delegations?.length ?? 0) > 0
  const host: DesktopHost = {
    spawn: spawn as never,
    async rpc(_server, method, input) {
      const copy = () => JSON.parse(JSON.stringify(input ?? {})) as never
      const run = async () => JSON.parse(JSON.stringify(await handlers[method]!(copy())))
      if (method === "call.remote.sync" && fault !== "none" && carries(input) && faults < 1) {
        faults++
        if (fault === "lose-request") return undefined
        const out = await run()
        if (fault === "lose-reply") return undefined
        await run()
        return { ok: true, json: { output: out } }
      }
      const output = await run()
      if (method === "call.remote.sync") syncs++
      return { ok: true, json: { output } }
    },
    request: async () => undefined,
    helperFile: async () => "/data/call-helper.mjs",
    secret: async () => null,
    servers: () => [{ key: "local", name: "Mi PC", ready: true }],
    sameMachine: () => true,
    viewing: () => (options.showing ? { server: "local", sessionId: options.showing } : null),
    now: Date.now,
    sleep: (ms) => tick(Math.min(ms, 5)),
    locale: () => "es",
  }
  const call = createDesktopCall(host, { changed() {}, handoff() {} })
  const dest: Destination = { ok: true, mode, host: "local", hostName: "Mi PC", speakName: "Mi PC", decider: "server", origin: { server: "local", serverName: "Mi PC", sessionId: "ses_1", directory: "/p", title: "" } }
  const started = await call.start({ dest, lang: "es", crossServer: true })
  if (!started.ok) throw new Error(JSON.stringify(started))
  const event = (e: unknown) => wire.message(JSON.stringify(e))
  wire.open()
  event({ type: "session.created" })
  event({ type: "session.updated" })
  clock.now += 3000
  event({ type: "response.created" })
  event({ type: "response.done", response: { status: "completed" } })
  sent.length = 0

  /** Time goes by as it does for a window that is alive: never so much at once, without a sync, that the server takes it for gone. */
  const pass = async (ms: number): Promise<void> => {
    for (let left = ms; left > 0; left -= 5000) {
      clock.now += Math.min(left, 5000)
      const before = syncs
      await until(() => syncs >= before + 2 || !call.active())
    }
  }
  let item = 0
  let said = 0
  let calls = 0
  let heard = 0
  const speak = (text: string, seconds = 4) => {
    const id = `it${++item}`
    event({ type: "response.created" })
    for (const part of text.match(/.{1,12}/g) ?? []) event({ type: "response.output_audio_transcript.delta", item_id: id, delta: part })
    for (let i = 0; i < seconds; i++) event({ type: "response.output_audio.delta", item_id: id, content_index: 0, delta: SECOND })
    event({ type: "response.done", response: { status: "completed" } })
  }
  const say = async (words: string) => {
    const id = `u${++said}`
    event({ type: "input_audio_buffer.speech_started" })
    event({ type: "input_audio_buffer.speech_stopped" })
    event({ type: "input_audio_buffer.committed", item_id: id })
    event({ type: "conversation.item.input_audio_transcription.completed", item_id: id, transcript: words })
    event({ type: "response.created" })
    event({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: `c${++calls}`, arguments: '{"request":""}' } })
    event({ type: "response.done", response: { status: "completed" } })
    await tick(60)
  }
  const lines = () => sent.filter((m) => m.type === "response.create" && m.response?.instructions).map((m) => String(m.response.instructions).replace(/^.*?function: /, ""))
  /** The voice says what it was asked to, each line to its end; it stops at the one that matches, just as it begins to sound. */
  const hear = async (match?: RegExp): Promise<string> => {
    for (let idle = 0; idle < 12; ) {
      await tick(10)
      const next = lines()[heard]
      if (next === undefined) {
        idle++
        // The call only looks for permissions as its clock goes on.
        clock.now += 200
        continue
      }
      idle = 0
      heard++
      speak(next)
      if (match?.test(next)) return next
      await pass(5000)
    }
    return ""
  }
  /** Work under way, so the server follows the session and sees its permissions. */
  await say("lanza los tests de siempre")
  if (!options.review) {
    await hear()
    await pass(5000)
  }
  return {
    say, hear, lines, log, prompts, clock, call,
    ask: (list: Ask[]) => void (permissions = list),
    pass,
    fail: (f: Fault) => ((fault = f), (faults = 0)),
    faults: () => faults,
    stop: async () => (call.stop(), await until(() => !call.active())),
  }
}

console.log("which question a yes answers, mode direct")
{
  const r = await whole("direct")
  r.ask([A])
  check("the question reaches the voice through the queue", (await r.hear(/ls -la/)) !== "", r.lines())
  r.ask([A, B])
  await r.pass(300)
  await r.say("sí")
  check("a yes over its first words, with that session not on the screen, allows nothing", r.log.length === 0, r.log)
  check("the same question is said again", /ls -la.*¿Lo autorizo\?/.test(await r.hear(/ls -la/)), r.lines())
  await r.pass(5000)
  await r.say("sí, procede")
  check("the yes heard after it allows that one alone", (await until(() => r.log.length > 0)) && r.log.join() === "A:true", r.log)
  check("and is no request for the session", r.prompts.length === 1, r.prompts)
  check("then the other one is asked", (await r.hear(/git push/)) !== "", r.lines())
  await r.pass(5000)
  await r.say("vale, déjalo")
  check("a sentence that is no yes allows nothing and it is asked again", (await r.hear(/git push/)) !== "" && r.log.join() === "A:true", r.log)
  await r.pass(5000)
  await r.say("no")
  check("a no denies it", (await until(() => r.log.length > 1)) && r.log.join() === "A:true,B:false", r.log)
  check("hanging up ends the helper", await r.stop())
}

console.log("which question a yes answers, mode butler")
{
  const r = await whole("butler", [OPEN, '{"say":"Lo lanzo.","do":[{"type":"send","text":"Lanza los tests"}]}', ALLOW("B"), ALLOW("A")])
  r.ask([A, B])
  check("the dangerous one is asked first", (await r.hear(/git push/)) !== "", r.lines())
  await r.pass(5000)
  await r.say("sí, procede")
  check("its yes allows it alone", (await until(() => r.log.length > 0)) && r.log.join() === "B:true", r.log)
  check("then the other", (await r.hear(/ls -la/)) !== "", r.lines())
  await r.pass(5000)
  await r.say("dale")
  check("and its own yes allows it", (await until(() => r.log.length > 1)) && r.log.join() === "B:true,A:true", r.log)
  await r.stop()
}

console.log("what is on the screen")
{
  const seen = await whole("direct", [], { showing: "ses_1" })
  seen.ask([A])
  await seen.hear(/ls -la/)
  await seen.pass(300)
  await tick(60)
  await seen.say("sí")
  check("the window shows the session that asks: a yes over the first words counts", (await until(() => seen.log.length > 0)) && seen.log.join() === "A:true", seen.log)
  await seen.stop()
  const other = await whole("direct", [], { showing: "ses_other" })
  other.ask([A])
  await other.hear(/ls -la/)
  await other.pass(300)
  await tick(60)
  await other.say("sí")
  await tick(60)
  check("it shows another session: the card is not in view, nothing is allowed", other.log.length === 0, other.log)
  await other.stop()
}

console.log("lost, repeated and late between the app and the server")
for (const fault of ["lose-reply", "lose-request", "twice"] as const) {
  const r = await whole("direct")
  r.ask([B])
  await r.hear(/git push/)
  await r.pass(5000)
  r.fail(fault)
  await r.say("sí, procede")
  check(`${fault}: the yes counts once, for that question`, (await until(() => r.log.length > 0)) && (await tick(80), r.log.join() === "B:true"), r.log)
  check(`${fault}: the fault did happen`, r.faults() === 1)
  check(`${fault}: the yes is not taken for a request, and the person hears that it is done`, r.prompts.length === 1 && (await r.hear(/autorizado/)) !== "", { prompts: r.prompts, lines: r.lines() })
  await r.stop()
  const work = await whole("direct")
  work.fail(fault)
  await work.say("añade los tests del login")
  await tick(80)
  check(`${fault}: a request reaches the session once`, work.prompts.filter((p) => p.includes("tests del login")).length === 1, work.prompts)
  await work.stop()
}
{
  const r = await whole("direct")
  r.ask([A])
  await r.hear(/ls -la/)
  await r.pass(5000)
  r.ask([])
  await tick(40)
  r.ask([B])
  await r.say("sí, procede")
  await tick(60)
  check("A was answered on the screen and B arrived meanwhile: the yes to A never allows B", r.log.length === 0, r.log)
  await r.stop()
  const late = await whole("direct")
  late.ask([A])
  await late.hear(/ls -la/)
  await late.pass(ASK_TTL_MS + 5000)
  await late.say("sí")
  check("a yes that comes after its minute is asked again, not granted", late.log.length === 0 && (await late.hear(/ls -la/)) !== "", late.log)
  await late.stop()
}

console.log("a risky order that apex holds back")
{
  const SAY = '{"say":"Eso borra la carpeta dist y todo lo que hay dentro. ¿Lo hago?"}'
  const h = await whole("butler", [OPEN, '{"say":"Voy.","do":[{"type":"send","text":"Borra la carpeta dist"}]}', SAY, '{"say":"","do":[{"type":"confirm","id":"h1"}]}', SAY], { showing: "ses_1", review: async () => ({ ok: false, reason: "no" }) })
  await h.hear(/Eso borra/)
  await h.pass(300)
  await h.say("sí")
  check("it is on no screen: a yes over its first words sends nothing, also with the session in view", h.prompts.length === 0, h.prompts)
  check("and it is asked again", (await h.hear(/Eso borra/)) !== "", h.lines())
  await h.pass(5000)
  h.fail("lose-reply")
  await h.say("sí, hazlo")
  await until(() => h.prompts.length > 0)
  await tick(80)
  check("the yes heard after it sends it, once, also when the reply is lost", h.prompts.length === 1 && /Borra la carpeta dist/.test(h.prompts[0]!), h.prompts)
  await h.stop()
}

console.log("the words (the same reader for both ways)")
{
  for (const words of ["creo que sí", "sí, pero mañana", "si puedes", "¿sí?", "sí, y borra lo demás"]) check(`«${words}» is no yes`, verdictOf(words) !== "yes")
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)

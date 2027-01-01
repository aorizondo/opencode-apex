/**
 * Plugin side of the voice call (core/wb-voice-call-rpc.ts) with a fake daemon and a fake OpenCode session: delegation goes to
 * the session of the call as one user prompt and its answer comes back shortened; a busy session is waited for, never
 * interrupted; a window that stops asking hangs the call up. Time is a fake clock.
 * Run: bun test/wb-voice-call-rpc.test.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Butler, TurnResult } from "../core/voice-call-butler.js"
import { callHandlers, createCallHandlers, MAX_STEPS, WINDOW_GONE_MS, type SessionPort } from "../core/wb-voice-call-rpc"
import type { CallDaemonPort } from "../core/voice-call-client"
import type { CallSnapshot } from "../core/voice/call"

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

const snap = (phase: CallSnapshot["phase"], extra: Partial<CallSnapshot> = {}): CallSnapshot => ({ phase, muted: false, elapsedMs: 1000, heard: "", said: "", model: "M", ...extra })

function rig(options: { enabled?: boolean; busyTurns?: number; tool?: string; asks?: () => boolean; refuse?: () => boolean; butler?: Butler; web?: boolean } = {}) {
  let clock = 0
  const posts: Array<{ action: string; body: Record<string, unknown>; spawn: boolean }> = []
  const prompts: Array<{ sessionID: string; directory: string; text: string }> = []
  let phase: CallSnapshot["phase"] = "listening"
  let queued: Array<{ id: string; request: string; heard?: boolean; reading?: string; tool?: { name: string; arguments: unknown } }> = []
  let startReply: Record<string, unknown> = { ok: true }
  /** The session's messages after the prompt: [] while busy with another turn, then the answer. */
  let reads = 0
  const answerAfter = options.busyTurns ?? 0
  const daemon: CallDaemonPort = {
    async post(action, body, spawn) {
      posts.push({ action, body, spawn })
      if (action === "start") return startReply as never
      if (action === "web") return { ok: true, url: "http://127.0.0.1:1/call/T" } as never
      if (action === "state") {
        const out = { snapshot: snap(phase), delegations: queued }
        queued = []
        return out as never
      }
      if (action === "progress") return { ok: !(options.refuse?.() ?? false) } as never
      if (action === "stop") {
        phase = "ended"
        return { ok: true } as never
      }
      return { ok: true } as never
    },
  }
  const session: SessionPort = {
    async prompt(sessionID, directory, text) {
      prompts.push({ sessionID, directory, text })
      return true
    },
    async messages() {
      reads++
      const sent = prompts.at(-1)!.text
      if (reads <= answerAfter) return { data: [{ type: "user", text: sent, time: { created: 5 } }, ...(options.tool ? [{ type: "assistant", time: { created: 6 }, content: [{ type: "tool", name: options.tool, state: { status: "running" } }] }] : [])] }
      return { data: [{ type: "user", text: sent, time: { created: 5 } }, { type: "assistant", time: { created: 6 }, content: [{ type: "text", text: "Hay **tres** archivos.\n```sh\nls\n```" }] }, { type: "idle", time: { created: 7 } }] }
    },
  }
  if (options.asks) session.waiting = async () => options.asks!()
  const handlers = createCallHandlers({
    config: () => ({ enabled: options.enabled ?? true, call: { enabled: options.enabled ?? true, model: "openai/m", ...(options.web ? { web: { enabled: true } } : {}) } }) as never,
    server: () => ({ baseUrl: "http://127.0.0.1:4096", password: null, updatedAt: 0 }),
    daemon,
    session,
    ...(options.butler ? { butler: () => options.butler! } : {}),
    resolve: () => ({ ok: true, target: { ref: "openai/m", name: "M", protocol: "openai-realtime", model: "m", url: "ws://secret-host/v1", authorization: "Bearer SECRET" } }),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
      await new Promise((r) => setTimeout(r, 0))
    },
  })
  return { handlers, posts, prompts, queue: (id: string, request: string, extra: { heard?: boolean; reading?: string; tool?: { name: string; arguments: unknown } } = {}) => void queued.push({ id, request, ...extra }), setStart: (r: Record<string, unknown>) => void (startReply = r), setPhase: (p: CallSnapshot["phase"]) => void (phase = p), advance: (ms: number) => void (clock += ms) }
}
const call = (r: ReturnType<typeof rig>, m: string, input: unknown = {}) => (r.handlers[m]!(input as never) as Promise<Record<string, unknown>>)
const settle = async (n = 30) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 1))
}

console.log("status")
{
  const on = rig()
  const s = await call(on, "call.status")
  check("ready: name and protocol, no URL and no key", s.available === true && s.name === "M" && s.protocol === "openai-realtime" && !JSON.stringify(s).includes("SECRET") && !JSON.stringify(s).includes("secret-host"), s)
  const off = rig({ enabled: false })
  check("off: not enabled, no icon", (await call(off, "call.status")).enabled === false)
  check("off: start refused, the daemon is not even asked", (await call(off, "call.start", { sessionID: "ses_1" })).code === "off" && off.posts.length === 0)
}

console.log("one call, one session")
{
  const r = rig()
  check("a start with no session is refused", (await call(r, "call.start", {})).code === "no-session")
  check("start spawns the daemon, other actions never do", (await call(r, "call.start", { sessionID: "ses_1", directory: "/p", lang: "es" })).ok === true && r.posts[0]!.spawn === true && r.posts[0]!.body.lang === "es")
  await settle()
  check("a second start is refused while one runs", (await call(r, "call.start", { sessionID: "ses_2" })).code === "in-call")
  const st = await call(r, "call.state")
  check("state is the pump's snapshot for that session", st.active === true && st.sessionID === "ses_1" && (st.snapshot as CallSnapshot).phase === "listening")
  check("the pump only polls: no spawn", r.posts.filter((p) => p.action === "state").every((p) => p.spawn === false))
  check("mute goes to the daemon", (await call(r, "call.mute", { muted: true })).ok === true && r.posts.at(-1)!.body.muted === true)
  await call(r, "call.stop")
  check("stop tells the daemon", r.posts.some((p) => p.action === "stop"))
  const after = await call(r, "call.state")
  check("after hanging up the state is ended, not the last live phase", after.active === false && (after.snapshot as CallSnapshot | null)?.phase === "ended", after)
  await settle()
  const later = await call(r, "call.state")
  check("and it stays ended", later.active === false && (later.snapshot === null || (later.snapshot as CallSnapshot).phase === "ended"), later)
}

console.log("delegation")
{
  const r = rig({ busyTurns: 2 })
  await call(r, "call.start", { sessionID: "ses_1", directory: "/proj", lang: "es" })
  r.queue("c1", "lista los archivos")
  await settle(80)
  check("the request is one user prompt to the call's session, in its directory, marked as voice", r.prompts.length === 1 && r.prompts[0]!.sessionID === "ses_1" && r.prompts[0]!.directory === "/proj" && r.prompts[0]!.text.startsWith("[Voice call] lista los archivos\n\n("), r.prompts)
  const result = r.posts.find((p) => p.action === "result")
  check("the answer goes back shortened to speech, after the session finished its queue", result?.body.id === "c1" && result.body.text === "Hay tres archivos.", result)
  check("only that one session was ever written to", r.prompts.every((p) => p.sessionID === "ses_1"))
  await call(r, "call.stop")
}

console.log("a slow session")
{
  const said = (r: ReturnType<typeof rig>) => r.posts.filter((p) => p.action === "progress").map((p) => p.body.text as string)
  const quick = rig({ busyTurns: 2 })
  await call(quick, "call.start", { sessionID: "s", directory: "/p", lang: "es" })
  quick.queue("c1", "x")
  await settle(80)
  check("a quick answer gets no wait line", said(quick).length === 0 && quick.posts.some((p) => p.action === "result"))
  await call(quick, "call.stop")
  const slow = rig({ busyTurns: 24, tool: "shell" })
  await call(slow, "call.start", { sessionID: "s", directory: "/p", lang: "es" })
  slow.queue("c1", "x")
  for (let i = 0; i < 90; i++) {
    await settle(3)
    await call(slow, "call.state")
  }
  check("a slow one says what it is doing, then only that it goes on", said(slow)[0] === "Sigo con ello. Estoy ejecutando unos comandos." && said(slow)[1] === "Dame un momento más." && said(slow).length < 5, said(slow))
  check("and the result still arrives after them", slow.posts.findLastIndex((p) => p.action === "result") > slow.posts.findLastIndex((p) => p.action === "progress"))
  await call(slow, "call.stop")
  const asks = rig({ busyTurns: 14, asks: () => true })
  await call(asks, "call.start", { sessionID: "s", directory: "/p", lang: "es" })
  asks.queue("c1", "x")
  for (let i = 0; i < 40; i++) {
    await settle(3)
    await call(asks, "call.state")
  }
  check("a pending permission is said once at first, never approved", /permiso/.test(said(asks)[0] ?? "") && asks.prompts.length === 1, said(asks))
  await call(asks, "call.stop")
}

console.log("a session that cannot answer")
{
  const r = rig()
  r.handlers["call.start"]
  await call(r, "call.start", { sessionID: "ses_1", lang: "es" })
  // replace the session with one that refuses: build a second rig through the same API
  const refusing = createCallHandlers({
    config: () => ({ enabled: true, call: { enabled: true, model: "openai/m" } }) as never,
    daemon: { post: async (a) => (a === "state" ? ({ snapshot: snap("listening"), delegations: [{ id: "d9", request: "haz algo" }] } as never) : ({ ok: true } as never)) },
    session: { prompt: async () => false, messages: async () => null },
    resolve: () => ({ ok: false, code: "x", error: "x" }),
    now: Date.now,
    sleep: (ms) => new Promise((d) => setTimeout(d, Math.min(ms, 2))),
  })
  const sent: Array<Record<string, unknown>> = []
  const spy = createCallHandlers({
    config: () => ({ enabled: true, call: { enabled: true, model: "openai/m" } }) as never,
    daemon: { post: async (a, b) => { sent.push({ a, ...b }); return a === "state" ? ({ snapshot: snap("listening"), delegations: sent.length < 3 ? [{ id: "d9", request: "haz algo" }] : [] } as never) : ({ ok: true } as never) } },
    session: { prompt: async () => false, messages: async () => null },
    resolve: () => ({ ok: false, code: "x", error: "x" }),
    now: Date.now,
    sleep: (ms) => new Promise((d) => setTimeout(d, Math.min(ms, 2))),
  })
  void refusing
  await spy["call.start"]!({ sessionID: "ses_1", lang: "es" } as never)
  await settle(80)
  const apology = sent.find((m) => m.a === "result")
  check("a refused prompt becomes a short spoken apology in the call's language", apology?.id === "d9" && /No pude/.test(String(apology.text)), apology)
  await spy["call.stop"]!({} as never)
  await call(r, "call.stop")
}

console.log("a butler in between")
{
  const wait = async () => { for (let i = 0; i < 40; i++) { await call(r, "call.state"); await new Promise((d) => setTimeout(d, 2)) } }
  const notes: string[] = []
  let closed = false
  let answer: TurnResult | null = { say: "Le pido que lo mire.", sent: [{ sessionID: "ses_2", directory: "/otra", title: "Pagos", text: "Mira los tests" }], hangUp: false }
  let question: string | null = "¿Lo permito?"
  const butler: Butler = { turn: async () => answer, asks: async () => { const q = question; question = null; return q }, resume: async () => null, done: (_s, l) => void notes.push(l), close: () => void (closed = true) }
  const r = rig({ butler, busyTurns: 4 })
  await r.handlers["call.start"]!({ sessionID: "ses_1", directory: "/w", lang: "es" } as never)
  r.queue("d1", "mira los tes")
  await wait()
  const spoken = r.posts.filter((p) => p.action === "say" || p.action === "result").map((p) => `${p.action}:${p.body.text}`)
  check("the butler's words, then the session's question, then the answer", spoken[0] === "say:Le pido que lo mire." && spoken[1] === "say:¿Lo permito?" && spoken[2]!.startsWith("result:De la sesión Pagos: Hay tres archivos."), spoken)
  check("the work went where the butler said, as it wrote it", r.prompts.length === 1 && r.prompts[0]!.sessionID === "ses_2" && r.prompts[0]!.directory === "/otra" && r.prompts[0]!.text.includes("Mira los tests"))
  check("the butler knows the answer the person heard", notes.length === 1 && notes[0]!.includes("Hay tres archivos"))
  answer = null
  r.queue("d2", "tal cual")
  await wait()
  check("without an answer the words go straight to the session of the call", r.prompts[1]?.sessionID === "ses_1" && r.prompts[1].text.includes("tal cual"))
  r.queue("d2b", "borra la carpeta dist")
  await wait()
  check("a risky order never goes to the session unchecked when the butler fails", r.prompts.length === 2 && r.posts.some((p) => p.action === "result" && String(p.body.text).startsWith("No he podido revisar")), r.prompts.length)
  answer = { say: "Hasta luego.", sent: [], hangUp: true }
  r.queue("d3", "cuelga")
  await wait()
  check("hanging up says goodbye first", r.posts.some((p) => p.action === "bye" && p.body.text === "Hasta luego."))
  await r.handlers["call.stop"]!({} as never)
  await wait()
  check("the butler goes away with the call", closed)
}

console.log("a permission and a butler")
{
  const said = (r: ReturnType<typeof rig>) => r.posts.filter((p) => p.action === "progress").map((p) => p.body.text as string)
  for (const [byVoice, name] of [[true, "the person may answer aloud"], [false, "screen only"]] as const) {
    const butler: Butler = { turn: async () => null, asks: async () => null, resume: async () => null, done: () => undefined, close: () => undefined, canAnswer: () => byVoice }
    const r = rig({ butler, busyTurns: 14, asks: () => true })
    await call(r, "call.start", { sessionID: "s", directory: "/p", lang: "es" })
    r.queue("c1", "x")
    for (let i = 0; i < 40; i++) {
      await settle(3)
      await call(r, "call.state")
    }
    check(`the wait line for a permission: ${name}`, byVoice ? /decírmelo/.test(said(r)[0] ?? "") && /pantalla/.test(said(r)[0] ?? "") : /pantalla/.test(said(r)[0] ?? "") && !/decírmelo/.test(said(r)[0] ?? ""), said(r))
    await call(r, "call.stop")
  }
}

console.log("several sessions")
{
  /** Each session answers after its own number of reads; `long` ones push the request out of the messages read. */
  const orchestra = (turns: TurnResult[], reads: Record<string, number>, long: string[] = []) => {
    let clock = 0
    let ended = false
    let closed = 0
    const queue = [{ id: "d1", request: "todo" }]
    const posts: string[] = []
    const prompts: Record<string, string[]> = {}
    const seen: Record<string, number> = {}
    const done: string[] = []
    const plans: string[] = []
    const butler: Butler = { turn: async () => turns.shift() ?? null, resume: async (then) => (plans.push(then), turns.shift() ?? null), done: (s, t, told) => void done.push(`${s}:${told}:${t}`), asks: async () => null, close: () => void closed++ }
    const over = (s: string) => (seen[s] ?? 0) > (reads[s] ?? 0)
    const handlers = createCallHandlers({
      config: () => ({ enabled: true, call: { enabled: true, model: "openai/m" } }) as never,
      daemon: { async post(action: string, body: Record<string, unknown>) {
        if (action === "state") return { snapshot: snap(ended ? "ended" : "listening"), delegations: queue.splice(0) } as never
        if (action !== "start") posts.push(`${action}:${body.text ?? ""}`)
        if (action === "stop" || action === "bye") ended = true
        return { ok: true } as never
      } } as CallDaemonPort,
      session: {
        prompt: async (s, _d, text) => ((prompts[s] ??= []).push(text), (seen[s] = 0), true),
        async messages(s) {
          seen[s] = (seen[s] ?? 0) + 1
          const answer = { type: "assistant", content: [{ type: "text", text: `Fin de ${s}.` }] }
          const lost = long.includes(s) && (seen[s]! > 2 || !prompts[s])
          return [...(lost ? [] : [{ type: "user", text: prompts[s]!.at(-1) }]), ...(over(s) ? [answer, ...(lost ? [] : [{ type: "idle" }])] : [{ type: "assistant", content: [{ type: "tool", name: "shell", state: { status: "running" } }] }])]
        },
        working: async (s) => !over(s),
      },
      butler: () => butler,
      resolve: () => ({ ok: true, target: { ref: "openai/m", name: "M", protocol: "openai-realtime", model: "m", url: "ws://h", authorization: "" } }),
      now: () => clock,
      sleep: async (ms) => { clock += ms; await new Promise((r) => setTimeout(r, 0)) },
    })
    const go = async (n = 150) => { for (let i = 0; i < n; i++) { await handlers["call.state"]!({} as never); await new Promise((d) => setTimeout(d, 1)) } }
    return { handlers, posts, prompts, done, plans, go, closed: () => closed, start: () => handlers["call.start"]!({ sessionID: "ses_1", directory: "/w", lang: "es" } as never), heard: () => posts.filter((p) => /^(say|result|bye):/.test(p)) }
  }
  const to = (sessionID: string, title: string, text = "x", watch = false) => ({ sessionID, directory: "/w", title, text, ...(watch ? { watch } : {}) })

  const both = orchestra([{ say: "Van las dos.", sent: [to("ses_1", "Api"), to("ses_2", "Web")], hangUp: false }], { ses_1: 6, ses_2: 2 })
  await both.start(); await both.go()
  check("both work at once and each result says whose it is, in the order they end", both.heard().join("|") === "say:Van las dos.|say:De la sesión Web: Fin de ses_2.|result:De la sesión Api: Fin de ses_1.", both.heard())

  const chain = orchestra([{ say: "Empiezo por la api.", sent: [to("ses_1", "Api")], hangUp: false, then: "luego la web" }, { say: "", sent: [to("ses_2", "Web")], hangUp: false }], { ses_1: 2, ses_2: 2 })
  await chain.start(); await chain.go()
  check("a plan: the first result goes to the butler, not to the person", chain.done[0] === "ses_1:false:Fin de ses_1." && chain.plans[0] === "luego la web" && chain.heard().join("|") === "say:Empiezo por la api.|result:De la sesión Web: Fin de ses_2.", chain.heard())

  const mute = orchestra([{ say: "", sent: [to("ses_1", "Api")], hangUp: false, then: "luego la web" }], { ses_1: 2 })
  await mute.start(); await mute.go()
  check("no next step from the butler: the person hears the result anyway", mute.heard().join("|") === "result:Fin de ses_1.", mute.heard())

  const endless = orchestra(Array.from({ length: 20 }, () => ({ say: "", sent: [to("ses_1", "Api")], hangUp: false, then: "otra vez" })), { ses_1: 1 })
  await endless.start(); await endless.go(400)
  check("a plan that never ends is cut", endless.plans.length === MAX_STEPS && endless.heard().length === 1, [endless.plans.length, endless.heard()])

  const hung = orchestra([{ say: "", sent: [to("ses_1", "Api")], hangUp: false, then: "luego la web" }, { say: "Voy con la web.", sent: [to("ses_2", "Web", "Publica")], hangUp: false }], { ses_1: 60, ses_2: 1 })
  await hung.start(); await hung.go(20)
  await hung.handlers["call.stop"]!({} as never); await hung.go(20)
  check("hanging up does not end the butler while a plan has steps left", hung.closed() === 0)
  await hung.go(150)
  check("the plan goes on in silence, then the butler goes away", hung.prompts.ses_2?.length === 1 && hung.closed() >= 1 && hung.heard().length === 0, [hung.prompts, hung.closed(), hung.heard()])

  const far = orchestra([{ say: "", sent: [to("ses_1", "Api")], hangUp: false }], { ses_1: 8 }, ["ses_1"])
  await far.start(); await far.go()
  check("a job so long that its request scrolled away still ends", far.heard().join("|") === "result:Fin de ses_1.", far.heard())

  const eye = orchestra([{ say: "Te aviso.", sent: [to("ses_3", "Pagos", "", true)], hangUp: false }], { ses_3: 4 }, ["ses_3"])
  await eye.start(); await eye.go()
  check("a session that was already working is followed without writing to it", eye.prompts.ses_3 === undefined && eye.heard().at(-1) === "result:De la sesión Pagos: Fin de ses_3.", eye.heard())
}

console.log("the window is gone")
{
  const r = rig()
  await call(r, "call.start", { sessionID: "ses_1" })
  await settle()
  r.advance(WINDOW_GONE_MS + 1000)
  await settle(60)
  check("nobody asked for the state: the call is hung up", r.posts.some((p) => p.action === "stop"))
}

console.log("the call ends")
{
  const r = rig()
  await call(r, "call.start", { sessionID: "ses_1" })
  r.setPhase("ended")
  let st = await call(r, "call.state")
  for (let i = 0; i < 100 && (st.snapshot as CallSnapshot | null)?.phase !== "ended"; i++) {
    await settle(1)
    st = await call(r, "call.state")
  }
  check("the ended state stays readable until the window has read it", (st.snapshot as CallSnapshot | null)?.phase === "ended", st)
  await settle(60)
  check("then the call is forgotten", (await call(r, "call.state")).snapshot === null)
  check("and a new call can start", (await call(r, "call.start", { sessionID: "ses_1" })).ok === true)
  await call(r, "call.stop")
}

console.log("2.4.31: heard, and custom tools")
{
  const turns: Array<[string, string, boolean | undefined]> = []
  const butler: Butler = { turn: async (w, reading, heard) => (turns.push([w, reading, heard]), null), asks: async () => null, resume: async () => null, done: () => {}, close: () => {} }
  const r = rig({ butler })
  const wait = async () => { for (let i = 0; i < 40; i++) { await call(r, "call.state"); await new Promise((d) => setTimeout(d, 2)) } }
  await r.handlers["call.start"]!({ sessionID: "ses_1", directory: "/w", lang: "es" } as never)
  r.queue("d1", "sí, dale", { heard: true })
  r.queue("d2", "sí", { heard: false })
  r.queue("d3", "", { heard: true, reading: "", tool: { name: "set_reminder", arguments: { what: "leche" } } })
  r.queue("d4", "apúntame eso", { heard: true, tool: { name: "set_reminder", arguments: { what: "pan" } } })
  r.queue("d5", "viejo")
  await wait()
  check("the butler is told whether the words are the person's own", turns[0]![2] === true && turns[1]![2] === false, turns)
  check("a daemon that says nothing counts as the person's words (older daemon)", turns[4]![2] === true)
  check("a tool call is named to the butler with its arguments, as the voice model's reading", turns[2]![0] === 'the voice model called the tool "set_reminder" with arguments {"what":"leche"}' && turns[2]![2] === true, turns[2])
  check("with the person's words too, the words stay the request and the tool is the reading", turns[3]![0] === "apúntame eso" && turns[3]![1] === 'the voice model called the tool "set_reminder" with arguments {"what":"pan"}', turns[3])
  check("with no butler the session gets it too: the tool and its arguments in the prompt", r.prompts[2]!.text.includes("set_reminder") && r.prompts[2]!.text.includes("leche") && !r.prompts[2]!.text.includes("Transcrito"), r.prompts.map((p) => p.text))
}

console.log("a call in the browser")
{
  const off = rig()
  check("off: refused, and the status says nothing of it", (await call(off, "call.start", { sessionID: "ses_1", lang: "es", web: true })).code === "web-off" && !("web" in (await call(off, "call.status"))) && off.posts.length === 0)
  const r = rig({ web: true })
  check("on: the status says it", (await call(r, "call.status")).web === true)
  const reply = await call(r, "call.start", { sessionID: "ses_1", directory: "/p", lang: "es", web: true })
  check("the window that asked gets the link", reply.ok === true && reply.url === "http://127.0.0.1:1/call/T", reply)
  const post = r.posts.find((p) => p.action === "web")!
  check("the daemon is told where this OpenCode is, and starts if it was not running", post.spawn && post.body.directory === "/p" && (post.body.server as { baseUrl: string }).baseUrl === "http://127.0.0.1:4096" && !r.posts.some((p) => p.action === "start"), post)
  check("a second one is refused, without the link", (await call(r, "call.start", { sessionID: "ses_2", lang: "es", web: true })).code === "in-call")
  check("another window follows the call and never gets the link", !JSON.stringify(await call(r, "call.state")).includes("/call/T"))
  r.advance(WINDOW_GONE_MS * 3)
  await settle()
  check("it goes on when no window asks for it: its page owns it", !r.posts.some((p) => p.action === "stop"))
  check("\"Keep the call\" goes to the daemon", (await call(r, "call.keep")).ok === true && r.posts.some((p) => p.action === "keep"))
  await call(r, "call.stop")
  check("and the window hangs it up", r.posts.some((p) => p.action === "stop"))
  check("nothing is kept once it is over", (await call(r, "call.keep")).ok === false)
  for (const web of [true, false]) {
    const ended = rig({ web: true })
    await call(ended, "call.start", { sessionID: "ses_1", directory: "/p", lang: "es", web })
    ended.setPhase("ended")
    await settle(10)
    if (web) await call(ended, "call.state")
    await settle(80)
    const late = (await call(ended, "call.state")).snapshot as CallSnapshot | null
    check(web ? "a hidden window, which asks once a minute, still learns how a call of the browser ended, whoever asked before" : "the other calls forget it after 5 s, as before", web ? late?.phase === "ended" : late === null, late)
  }
  const plain = rig({ web: true })
  check("a call without `web` is the same as before", JSON.stringify(await call(plain, "call.start", { sessionID: "ses_1", directory: "/p", lang: "es" })) === '{"ok":true}' && Object.keys(plain.posts[0]!.body).sort().join() === "context,lang", plain.posts[0])
  await call(plain, "call.stop")
}

console.log("the address of this OpenCode")
{
  // The live wiring, with a daemon made by hand: what is told to the daemon when `events.server.url` is set.
  const home = mkdtempSync(join(tmpdir(), "apex-call-server-"))
  const before = process.env.APEX_DAEMON_HOME
  process.env.APEX_DAEMON_HOME = home
  const told: Array<{ baseUrl?: string } | null> = []
  const fake = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/v1/health") return Response.json({ version: "999.0.0" })
      if (!pathname.endsWith("/web")) return Response.json({ ok: true })
      told.push(((await request.json()) as { server: { baseUrl?: string } | null }).server)
      return Response.json({ error: "enough", code: "off" })
    },
  })
  writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port: fake.port, token: "t", version: "999.0.0" }))
  const config = () => ({ enabled: true, call: { enabled: true, model: "openai/m", mode: "direct", butler: {}, web: { enabled: true } } }) as never
  const start = (serverUrl?: string) => callHandlers(config, undefined, { serverUrl: () => serverUrl })["call.start"]!({ sessionID: "ses_1", directory: "/p", lang: "es", web: true } as never)
  await start("http://10.0.0.5:4096")
  check("the one of `events.server.url` is told to the daemon", told[0]?.baseUrl === "http://10.0.0.5:4096", told)
  await start()
  check("not set: what this process finds by itself, here nothing", told.length === 2 && told[1] === null, told)
  fake.stop(true)
  if (before === undefined) delete process.env.APEX_DAEMON_HOME
  else process.env.APEX_DAEMON_HOME = before
  rmSync(home, { recursive: true, force: true })
}
console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

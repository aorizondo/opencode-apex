/**
 * A call whose microphone is a page in the browser (daemon/call-web.ts), with the real call manager, the real listener on loopback and a fake
 * page and OpenCode server: the link, who may use it, the relay, and every way it ends. No browser, no audio. Run: bun test/call-web.test.ts
 */
import { Server } from "node:http"
import { askServer, createWebCalls, type WebCallDeps } from "../daemon/call-web"
import { createCallManager, type CallAudio, type CallConfig, type CallManager } from "../daemon/call"
import { createVoiceRoute } from "../daemon/voice"
import { isProtectedPort } from "../daemon/ports"
import type { AskServer } from "../core/voice/web-broker"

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
type Obj = Record<string, any>
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end && !cond()) await wait(5)
  return cond()
}

const SDP = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
const MODELS = { status: 200, body: { data: { models: [{ provider: "openai", model: "live", name: "Live", engine: "openai-live", transports: ["webrtc"], available: true }] } } }
const ANSWER = { status: 200, body: { data: { transport: { type: "webrtc", sdp: "v=0 answer" } } } }

function world(over: { config?: Partial<CallConfig>; web?: Obj; session?: { status: number; body: unknown } | null | ((signal?: AbortSignal) => Promise<{ status: number; body: unknown } | null>); limits?: WebCallDeps["limits"]; connectMs?: number } = {}) {
  const clock = { skew: 0 }
  const now = () => Date.now() + clock.skew
  const bodies: Obj[] = []
  const noAudio = (): CallAudio => { throw new Error("this computer's microphone is not used") }
  const manager: CallManager = createCallManager({
    config: async () => ({ enabled: true, model: "openai/live", butler: false, ...over.config }),
    resolve: () => ({ ok: false, code: "x", error: "the target of a socket is not used" }),
    audio: noAudio,
    socket: () => { throw new Error("no socket is opened") },
    now,
    tickMs: 20,
    silentMicMs: 300,
    ...(over.connectMs ? { connectMs: over.connectMs } : {}),
  })
  const ask: AskServer = async (method, _path, body, _timeoutMs, signal) => (method === "GET" ? MODELS : (bodies.push(body as Obj), typeof over.session === "function" ? over.session(signal) : over.session === undefined ? ANSWER : over.session))
  const web = createWebCalls({ manager: () => manager, settings: async () => ({ enabled: true, model: "openai/live", web: { enabled: true, ...over.web } }), now, limits: { tickMs: 10, goneMs: 150, ...over.limits } })
  const route = createVoiceRoute({ call: manager, web })
  const post = async (action: string, body: Obj = {}) => (await route("POST", `/workbench/voice/call/${action}`, body))!.body as Obj
  const begin = () => web.begin({ lang: "es", ask }) as Promise<{ ok?: true; url: string; code?: string; error?: string }>
  return { clock, bodies, manager, web, post, begin }
}

let pages = 0
/** What the script of the page does, by hand. */
function page(url: string) {
  const name = (++pages).toString(16).padStart(48, "0")
  const origin = new URL(url).origin
  const got: Obj[] = []
  let batch = 0
  let stop = new AbortController()
  const headers = (extra: Obj = {}) => ({ "content-type": "application/json", origin, "x-apex-page": name, ...extra })
  let side = ""
  const send = (path: string, body: unknown, extra: Obj = {}) => fetch(url + path, { method: "POST", headers: headers(extra), body: typeof body === "string" ? body : JSON.stringify(body) })
  return {
    name,
    got,
    send,
    states: () => got.filter((m) => m.t === "state").map((m) => m.s as Obj),
    sent: () => got.filter((m) => m.t === "send").map((m) => JSON.parse(m.m as string) as Obj),
    end: () => got.find((m) => m.t === "end")?.s as Obj | undefined,
    async down(last = 0): Promise<number> {
      stop = new AbortController()
      const res = await fetch(`${url}/down`, { headers: { "x-apex-page": name, "x-apex-last": String(last), ...(side ? { "x-apex-window": side } : {}) }, signal: stop.signal })
      if (!res.ok) return res.status
      void (async () => {
        let rest = ""
        const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
        for (;;) {
          const part = await reader.read()
          if (part.done) return
          const blocks = (rest + part.value).split("\n\n")
          rest = blocks.pop()!
          for (const b of blocks) if (/^data: /m.test(b)) got.push({ id: Number(/^id: (\d+)/m.exec(b)![1]), ...(JSON.parse(/^data: (.*)$/m.exec(b)![1]!) as Obj) })
        }
      })().catch(() => undefined)
      return res.status
    },
    /** The line again, as the small window (join) or as the page whose window did not come (back). */
    from: (which: "join" | "back") => ((side = which), undefined),
    bye: () => send("/up", { bye: true }),
    cut: () => stop.abort(),
    up: (...parts: Obj[]) => send("/up", { n: ++batch, parts }),
    again: (...parts: Obj[]) => send("/up", { n: batch, parts }),
    event: (e: Obj) => send("/up", { n: ++batch, parts: [{ event: JSON.stringify(e) }] }),
    offer: async (sdp = SDP) => (await send("/offer", { sdp })).json() as Promise<Obj>,
  }
}
type Page = ReturnType<typeof page>
/** A call up to "listening". */
async function listening(w: ReturnType<typeof world>): Promise<Page> {
  const { url } = await w.begin()
  const p = page(url)
  await p.down()
  void p.up({ mic: true })
  await p.offer()
  await p.event({ type: "session.started" })
  await until(() => p.states().at(-1)?.phase === "listening")
  return p
}

console.log("what the page says again")
{
  const w = world({ connectMs: 400 })
  const { url } = await w.begin()
  const p = page(url)
  await p.down()
  await p.offer()
  // Its first batches never came: neither the microphone nor the start of the session.
  const started = JSON.stringify({ type: "session.started" })
  await p.up({ ping: true, mic: true, link: "connected", started })
  check("the microphone and the start of the session, in any later word of it, are enough", await until(() => p.states().at(-1)?.phase === "listening"), p.states().at(-1))
  await p.event({ type: "session.input_transcript.delta", delta: "Hola" })
  await until(() => p.states().at(-1)?.phase === "hearing")
  await p.up({ ping: true, mic: true, link: "connected", started })
  await p.event({ type: "session.started" })
  await wait(50)
  check("said again, it changes nothing", p.states().at(-1)?.phase === "hearing" && p.states().at(-1)?.heard === "Hola", p.states().at(-1))
  w.web.close()
}
for (const [name, ping, code] of [
  ["the browser never reached the voice server", { link: "connecting, channel connecting" }, "no-link"],
  ["connected, and the voice server said nothing", { link: "connected" }, "no-start"],
  ["the page said nothing at all", undefined, "no-link"],
] as const) {
  const w = world({ connectMs: 200 })
  const { url } = await w.begin()
  const p = page(url)
  await p.down()
  await p.up({ mic: true })
  await p.offer()
  if (ping) await p.up({ ping: true, mic: true, ...ping })
  check(`a call that does not begin says what was missing: ${name}`, (await until(() => p.end() !== undefined)) && p.end()!.errorCode === code && (code !== "no-link" || String(p.end()!.error).includes(ping ? "connecting, channel connecting" : "said nothing")), p.end())
  w.web.close()
}

console.log("the window below the bar")
{
  const w = world()
  const p = await listening(w)
  check("a call in a page of its own: no window is named", !("bar" in (await w.post("state")).snapshot))
  await p.up({ bar: "wabc123" })
  check("the room names the one in its frame, and the window hears it", (await w.post("state")).snapshot.bar === "wabc123")
  await p.up({ bar: "<b>" })
  check("nothing else passes for a name", !("bar" in (await w.post("state")).snapshot))
  await p.up({ ping: true, bar: "wabc123" })
  p.cut()
  check("the page is gone: at once no longer, before the call ends", (await until(() => w.web.bar() === "", 140)) && (await w.post("state")).snapshot.phase !== "ended" && w.web.busy())
  w.web.close()
}

console.log("the link")
{
  const w = world()
  const { url } = await w.begin()
  check("loopback, with a long random token", /^http:\/\/127\.0\.0\.1:\d+\/call\/[A-Za-z0-9_-]{43}$/.test(url))
  check("its port is never given to the tunnel", isProtectedPort(Number(new URL(url).port)))
  check("a second call is told", (await w.begin()).code === "in-call" && (await w.post("start", { lang: "es" })).code === "in-call")
  check("the window sees that the page is not open", (await w.post("state")).snapshot.stage === "page")
  const html = await fetch(url)
  const text = await html.text()
  const h = html.headers
  const csp = h.get("content-security-policy") ?? ""
  check("the page, never stored, framed nor telling where it was", html.status === 200 && h.get("cache-control") === "no-store" && h.get("referrer-policy") === "no-referrer" && h.get("x-frame-options") === "DENY" && (h.get("permissions-policy") ?? "").includes("microphone=(self)"))
  check("its policy allows only its own script", csp.startsWith("default-src 'none'") && /script-src 'nonce-[^']+'/.test(csp) && !csp.includes("unsafe") && text.includes(/script-src 'nonce-([^']+)'/.exec(csp)![1]!))
  check("the page has neither the token nor the server", !text.includes(url.split("/").pop()!) && !text.includes("openai/live"))
  check("it touches no storage", !/localStorage|sessionStorage|indexedDB|document\.cookie/.test(text))
  check("in the language of the call", text.includes('lang="es"') && text.includes("Empezar llamada"))
  check("looking at it does not use it up", (await fetch(url)).status === 200)
  const wrong = await fetch(url.slice(0, -4) + "AAAA")
  check("another token is a page with nothing", wrong.status === 410 && !(await wrong.text()).includes("<script"))
  check("nothing else is served", (await fetch(new URL("/", url))).status === 404 && (await fetch(new URL("/v1/state", url))).status === 404)

  const p = page(url)
  check("somebody else's site is refused", (await p.send("/up", { n: 1, parts: [] }, { origin: "https://evil.example" })).status === 403 && (await fetch(`${url}/down`, { headers: { "x-apex-page": "0".repeat(48), "sec-fetch-site": "cross-site" } })).status === 403)
  check("a page nobody opened cannot offer", (await p.send("/offer", { sdp: SDP })).status === 409)
  check("it opens", (await p.down()) === 200 && (await until(() => p.states().length === 1)))
  check("the window sees it", (await w.post("state")).snapshot.stage === "mic")
  const other = page(url)
  check("a second page is refused, and so is a reload", (await other.down()) === 409 && (await other.up({ hangup: true })).status === 409 && (await fetch(url)).status === 410)
  check("a body too large, or none", (await p.send("/offer", { sdp: SDP + "a=x\r\n".repeat(20_000) })).status === 413 && (await p.send("/up", "{")).status === 400 && (await p.send("/up", { n: 1, parts: new Array(33).fill({}) })).status === 400)
  check("not an offer", (await p.send("/offer", { sdp: "hello" })).status === 400)
  check("OpenCode was asked for nothing yet", w.bodies.length === 0)
  w.web.close()
}

console.log("a call")
{
  const w = world()
  const { url } = await w.begin()
  const p = page(url)
  await p.down()
  await p.up({ mic: true })
  const answer = await p.offer()
  check("the offer gets the answer", answer.sdp === "v=0 answer", answer)
  const body = w.bodies[0]!
  check("OpenCode got the model, the instructions and the offer, and no key", body.model === "live" && body.session.delegation.type === "client" && body.session.instructions.length > 0 && body.session.model === undefined && body.transport.sdp === SDP && body.transport.dcid === 4)
  await p.event({ type: "session.started" })
  check("it listens", await until(() => p.states().at(-1)?.phase === "listening"))
  await wait(60)
  check("nothing is said to who has not spoken: no greeting, no start, no audio", p.sent().length === 0, p.sent())
  await p.event({ type: "session.input_transcript.delta", delta: "Lista los archivos" })
  await p.event({ type: "session.delegation.created", delegation: { id: "d1", target: "client", x_task: { text: "List the files" } } })
  let d: Obj | undefined
  await until(() => (void w.post("state").then((s) => (d ??= s.delegations[0])), d !== undefined))
  check("the request is the person's own words", d?.id === "d1" && d.request === "Lista los archivos" && d.heard === true, d)
  await until(() => p.states().at(-1)?.phase === "thinking" || p.states().at(-1)?.phase === "listening")
  await p.event({ type: "session.output_transcript.delta", delta: "Voy." })
  check("the page shows both", await until(() => p.states().at(-1)?.said === "Voy." && p.states().at(-1)?.heard === "Lista los archivos"), p.states().at(-1))
  await p.up({ silent: true })
  check("the voice ended when the page hears it end", await until(() => p.states().at(-1)?.phase === "listening"))
  w.clock.skew += 1500
  check("a line of progress", (await w.post("progress", { id: "d1", text: "Sigo en ello." })).ok === true && (await until(() => p.sent().length === 1)) && p.sent()[0]!.content.startsWith("Status update, not the result: ") && p.sent()[0]!.delegation_id === "d1", p.sent())
  await w.post("result", { id: "d1", text: "Hay tres. ".repeat(200) })
  await until(() => p.sent().length > 2)
  check("the result, in parts and with no mark", p.sent().slice(1).every((m) => m.delegation_id === "d1" && m.content.length <= 1400 && !m.content.includes("Status update")) && p.sent().length === 3, p.sent().map((m) => String(m.content).length))

  await p.event({ type: "session.output_transcript.delta", delta: "Hay tres" })
  await until(() => p.states().at(-1)?.phase === "speaking")
  await p.event({ type: "info", code: "output_audio_interrupted" })
  check("interrupted: it listens", await until(() => p.states().at(-1)?.phase === "listening"))

  await w.post("mute", { muted: true })
  check("muted from the window: the page and the voice server know", (await until(() => p.states().at(-1)?.muted === true)) && p.sent().at(-1)!.type === "session.input_audio.mute")
  check("a state says which press of the page it already has: none", p.got.findLast((m) => m.t === "state")!.k === 0)
  await p.up({ mute: false, k: 1 })
  check("and back from the page", (await until(() => p.states().at(-1)?.muted === false)) && (await w.post("state")).snapshot.muted === false)
  check("that state has its press", p.got.findLast((m) => m.t === "state")!.k === 1)
  await p.up({ mute: false, k: 2 })
  check("a press that changes nothing is told too", await until(() => p.got.findLast((m) => m.t === "state")!.k === 2))
  const before = p.sent().length
  await p.again({ mute: true })
  await wait(40)
  check("a batch sent twice counts once", p.sent().length === before && (await w.post("state")).snapshot.muted === false)

  await p.up({ mic: false })
  check("a microphone that stopped is shown", (await wait(650), await until(() => p.states().at(-1)?.micSilent === true)))
  await p.up({ mic: true })

  const last = p.got.at(-1)!.id as number
  p.cut()
  await wait(30)
  await p.event({ type: "session.output_transcript.delta", delta: ", listo" })
  await wait(40)
  check("a link cut for a moment comes back with what it missed, once", (await p.down(last)) === 200 && (await until(() => /listo/.test(p.states().at(-1)?.said ?? ""))) && new Set(p.got.map((m) => m.id)).size === p.got.length)

  await p.up({ hangup: true })
  check("hung up in the page: the voice server is told, then the page", (await until(() => p.end() !== undefined)) && p.sent().at(-1)!.type === "session.close" && p.end()!.error === undefined, p.end())
  const after = await w.post("state")
  check("and the window sees the end, with no error", after.snapshot.phase === "ended" && after.snapshot.error === undefined)
  const [over, never] = [await fetch(url), await fetch(url.slice(0, -4) + "AAAA")]
  const same = async (r: Response) => [r.status, (await r.text()).replace(/nonce="[^"]*"/g, ""), r.headers.get("content-type")].join()
  check("the link is over, and reads the same as one that never was", over.status === 410 && (await same(over)) === (await same(never)))
  const next = await w.begin()
  check("another call can be made", next.ok === true && next.url !== url)
  w.web.close()
}

console.log("every way it ends")
{
  const code = async (w: ReturnType<typeof world>) => (await w.post("state")).snapshot?.errorCode as string | undefined
  for (const [fail, want] of [["mic-denied", "mic-denied"], ["no-mic", "no-mic"], ["mic", "mic-busy"], ["whatever", "rtc"]] as const) {
    const w = world()
    const p = page((await w.begin()).url)
    await p.down()
    await p.up({ fail })
    check(`the page could not start: ${fail}`, (await code(w)) === want && (await until(() => p.end()?.errorCode === want)))
    w.web.close()
  }
  for (const [status, message, want] of [[503, "Too many concurrent sessions", "busy"], [400, "bad voice", "refused"], [404, "", "no-broker"]] as const) {
    const w = world({ session: { status, body: message ? { message } : undefined } })
    const p = page((await w.begin()).url)
    await p.down()
    await p.up({ mic: true })
    const reply = await p.offer()
    check(`the broker says ${status}: ${want}`, reply.code === want && (await code(w)) === want, reply)
    w.web.close()
  }
  {
    // OpenCode answers only when it is let to, or fails when its caller goes.
    let gone: boolean | undefined
    let letGo = () => {}
    const w = world({ session: (signal) => new Promise((done) => {
      gone = false
      letGo = () => done(ANSWER)
      signal?.addEventListener("abort", () => ((gone = true), done(null)))
    }) })
    const p = page((await w.begin()).url)
    await p.down()
    await p.up({ mic: true })
    const answer = p.offer()
    await until(() => gone === false)
    await p.up({ hangup: true })
    check("hung up while OpenCode was asking: that request is dropped, and it is no failure", (await until(() => gone === true)) && (await answer).sdp === undefined && (await until(() => p.end() !== undefined)) && p.end()!.error === undefined && (await code(w)) === undefined, p.end())
    letGo()
    w.web.close()
  }  {
    const w = world({ limits: { openMs: 1000 } })
    const { url } = await w.begin()
    w.clock.skew += 1100
    await until(() => !w.web.busy())
    check("a link nobody opens expires", (await code(w)) === "page-timeout" && (await fetch(url)).status === 410 && (await page(url).down()) === 409)
    w.web.close()
  }
  {
    const w = world({ limits: { startMs: 1000 } })
    const p = page((await w.begin()).url)
    await p.down()
    w.clock.skew += 1100
    check("a page where nobody presses Start expires", (await until(() => p.end()?.errorCode === "page-timeout")) && (await code(w)) === "page-timeout")
    w.web.close()
  }
  {
    const w = world({ limits: { windowMs: 1000 } })
    await w.begin()
    w.clock.skew += 1100
    check("the plugin went away before the start", await until(() => !w.web.busy()))
    w.web.close()
  }
  {
    const w = world()
    const p = await listening(w)
    p.cut()
    check("its page closed", (await until(() => !w.manager.active())) && (await code(w)) === "page-closed")
    w.web.close()
  }
  {
    const w = world()
    const p = await listening(w)
    await p.up({ bye: true })
    check("the page said it was leaving", (await code(w)) === "page-closed")
    w.web.close()
  }
  {
    const w = world({ limits: { quietMs: 1000 } })
    await listening(w)
    w.clock.skew += 1100
    check("a computer that went to sleep", (await until(() => !w.manager.active())) && (await code(w)) === "page-closed")
    w.web.close()
  }
  {
    const w = world()
    const p = await listening(w)
    await p.up({ lost: true })
    check("the connection was lost", (await code(w)) === "closed" && (await until(() => p.end()?.errorCode === "closed")))
    w.web.close()
  }
  {
    const w = world()
    const p = await listening(w)
    await w.post("stop")
    check("hung up from the window", (await until(() => p.end() !== undefined)) && p.sent().at(-1)!.type === "session.close" && (await code(w)) === undefined)
    w.web.close()
  }
  {
    const w = world()
    const p = page((await w.begin()).url)
    await p.down()
    await w.post("stop")
    check("hung up from the window before the start", (await until(() => p.end() !== undefined)) && !w.web.busy() && (await w.post("state")).snapshot.phase === "ended")
    w.web.close()
  }
  {
    const w = world({ config: { silenceMs: 1000 } })
    const p = await listening(w)
    w.clock.skew += 1500
    await wait(60)
    check("silence: nothing is asked aloud", p.sent().length === 0 && w.manager.active())
    w.clock.skew += 2000
    check("and it hangs up at the limit", (await until(() => p.end()?.errorCode === "silence")) && p.sent().every((m) => m.type === "session.close"), p.sent())
    w.web.close()
  }
}

console.log("nobody talks: it is shown twice before it hangs up")
{
  const idle = (p: Page) => p.states().at(-1)?.idle as { last: boolean; work: boolean; leftMs: number } | undefined
  /** Time passes, and the plugin asks for the state as it always does. */
  const jump = (w: ReturnType<typeof world>, ms: number): void => {
    w.clock.skew += ms
    w.manager.state()
  }
  const settings = { config: { silenceMs: 30_000, workMs: 300_000 }, limits: { quietMs: 1e9 } }
  {
    const w = world(settings)
    const p = await listening(w)
    jump(w, 29_000)
    await wait(60)
    check("before the limit, nothing", idle(p) === undefined && w.manager.active())
    jump(w, 1_500)
    check("at silenceSeconds: are you there?", (await until(() => idle(p)?.last === false)) && idle(p)!.work === false && idle(p)!.leftMs > 40_000, idle(p))
    check("the window of OpenCode sees it too", (await w.post("state")).snapshot.idle?.last === false)
    jump(w, 29_000)
    await wait(60)
    check("still the same question until the same time has passed", idle(p)?.last === false && w.manager.active())
    jump(w, 1_500)
    check("then the countdown, of 15 s", (await until(() => idle(p)?.last === true)) && idle(p)!.leftMs > 14_000 && idle(p)!.leftMs <= 15_000, idle(p))
    jump(w, 13_000)
    await wait(60)
    const left = (await w.post("state")).snapshot.idle?.leftMs as number
    check("it counts down and the call is still on", w.manager.active() && left > 0 && left < 2_500, left)
    jump(w, 2_500)
    check("and it hangs up, saying why to both", (await until(() => p.end()?.errorCode === "silence")) && (await w.post("state")).snapshot.errorCode === "silence" && (await w.post("state")).snapshot.idle === undefined, p.end())
    check("nothing was sent to be said", p.sent().every((m) => m.type === "session.close"), p.sent())
    w.web.close()
  }
  for (const [name, reset] of [
    ["speech", (_w: ReturnType<typeof world>, p: Page) => p.event({ type: "session.input_transcript.delta", delta: "Sí, aquí" })],
    ["the button of the page", (_w: ReturnType<typeof world>, p: Page) => p.up({ keep: true })],
    ["the button of OpenCode", (w: ReturnType<typeof world>, _p: Page) => w.post("keep")],
  ] as const) {
    const w = world(settings)
    const p = await listening(w)
    jump(w, 31_000)
    await until(() => idle(p)?.last === false)
    await reset(w, p)
    check(`${name} answers the question`, await until(() => idle(p) === undefined), idle(p))
    // What was heard was no request: the call goes back to listening.
    await p.up({ silent: true })
    await until(() => p.states().at(-1)?.phase === "listening")
    jump(w, 31_000)
    await until(() => idle(p)?.last === false)
    jump(w, 31_000)
    check("the silence starts again from there, with both steps", await until(() => idle(p)?.last === true), idle(p))
    await reset(w, p)
    check(`${name} stops the countdown`, (await until(() => idle(p) === undefined)) && (jump(w, 16_000), await wait(80), w.manager.active()), idle(p))
    w.web.close()
  }
  {
    const w = world(settings)
    const p = await listening(w)
    jump(w, 31_000)
    await until(() => idle(p)?.last === false)
    await p.event({ type: "session.input_transcript.delta", delta: " ... " })
    await wait(60)
    check("a noise with no words answers nothing", idle(p)?.last === false, idle(p))
    w.web.close()
  }
  {
    const w = world(settings)
    const p = await listening(w)
    jump(w, 3_600_000)
    check("the computer slept: it asks first, it does not hang up at once", (await until(() => idle(p)?.last === false)) && w.manager.active(), p.end())
    w.web.close()
  }
  {
    const w = world(settings)
    const p = await listening(w)
    await p.event({ type: "session.input_transcript.delta", delta: "Haz la copia" })
    await p.event({ type: "session.delegation.created", delegation: { id: "d1", target: "client" } })
    await until(() => p.states().at(-1)?.phase === "thinking")
    jump(w, 120_000)
    await wait(60)
    check("work under way: silenceSeconds does not count", idle(p) === undefined && w.manager.active(), idle(p))
    jump(w, 136_000)
    check("before workMinutes, the question says that the work goes on", (await until(() => idle(p)?.work === true)) && idle(p)!.last === false, idle(p))
    jump(w, 30_500)
    check("then the countdown", await until(() => idle(p)?.last === true && idle(p)!.work), idle(p))
    jump(w, 15_500)
    check("and it hangs up at workMinutes, saying so", await until(() => p.end()?.errorCode === "long-work"), p.end())
    w.web.close()
  }
  {
    const w = world(settings)
    const p = await listening(w)
    await p.event({ type: "session.input_transcript.delta", delta: "Haz la copia" })
    await p.event({ type: "session.delegation.created", delegation: { id: "d1", target: "client" } })
    jump(w, 256_000)
    await until(() => idle(p)?.work === true)
    await w.post("result", { id: "d1", text: "Hecha." })
    check("the answer came: no question is left", await until(() => idle(p) === undefined), idle(p))
    w.web.close()
  }
  {
    const w = world({ ...settings, config: { silenceMs: 0, workMs: 0 } })
    const p = await listening(w)
    jump(w, 3_000_000)
    await wait(100)
    check("0: it never asks and never hangs up", idle(p) === undefined && w.manager.active())
    w.web.close()
  }
}

console.log("the small window of the page")
{
  const w = world()
  const { url } = await w.begin()
  const p = page(url)
  check("before the page is open, either address gives it", (await fetch(`${url}?window`)).status === 200 && (await p.down()) === 200)
  check("the link is used, but its page may open again in a window", (await fetch(url)).status === 410 && (await fetch(`${url}?window`)).status === 200)
  check("however a proxy writes it", (await fetch(`${url}?window=`)).status === 200 && (await fetch(`${url}?window&utm=1`)).status === 200 && (await fetch(`${url}?a=1&window=`)).status === 200 && (await fetch(`${url}?windows`)).status === 410)
  check("where only the same page can go on", (await page(url).down()) === 409 && (await p.down()) === 200)
  void p.up({ mic: true })
  await p.offer()
  check("once the call began, not even that", (await fetch(`${url}?window`)).status === 410)
  w.web.close()
}
{
  const w = world()
  const { url } = await w.begin()
  const p = page(url)
  await p.down()
  check("another page cannot say that it did not come", (await page(url).bye()).status === 409 && w.web.busy())
  await p.bye()
  check("it closed before it came: the line is free at once, and OpenCode knows why", !w.web.busy() && (await w.post("state")).snapshot.errorCode === "page-closed" && (await w.begin()).ok === true)
  w.web.close()
}
{
  const w = world()
  const { url } = await w.begin()
  const p = page(url)
  await p.down()
  p.from("join")
  check("it came", (await p.down()) === 200 && (await fetch(`${url}?window`)).status === 410)
  await p.bye()
  check("the page cannot end its call any more", w.web.busy() && p.end() === undefined)
  p.from("back")
  check("nor take the line back", (await p.down()) === 409 && w.web.busy())
  const quiet = await fetch(`${url}/down`, { headers: { "x-apex-page": p.name } })
  check("nor somebody who does not say which side it is", quiet.status === 409 && w.web.busy() && p.end() === undefined, quiet.status)
  p.from("join")
  await p.down()
  void p.up({ mic: true })
  check("and its first words count", (await p.offer()).sdp === "v=0 answer" && (await p.event({ type: "session.started" }), await until(() => p.states().at(-1)?.phase === "listening")))
  w.web.close()
}
{
  const w = world()
  const { url } = await w.begin()
  const p = page(url)
  await p.down()
  p.from("back")
  check("it never came: the page has the line again", (await p.down()) === 200)
  p.from("join")
  check("and a window that comes late does not", (await p.down()) === 409 && (await fetch(`${url}?window`)).status === 410)
  p.from("back")
  await p.down()
  void p.up({ mic: true })
  check("the call is made in the page", (await p.offer()).sdp === "v=0 answer")
  w.web.close()
}

console.log("the request that carries the password")
{
  const got: string[] = []
  const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => (got.push(request.headers.get("authorization") ?? "none"), Response.json({})) })
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => (new URL(request.url).pathname === "/moved" ? Response.redirect(`http://127.0.0.1:${other.port}/`, 307) : Response.json({ auth: request.headers.get("authorization") })) })
  const ask = askServer({ baseUrl: `http://127.0.0.1:${server.port}`, password: { kind: "value", value: "p" }, updatedAt: 0 }, "/p")
  check("it goes to OpenCode", ((await ask("GET", "/here"))?.body as Obj).auth === `Basic ${btoa("opencode:p")}`)
  check("and is not sent on to where a redirect says", (await ask("POST", "/moved", {})) === null && got.length === 0, got)
  const stop = new AbortController()
  stop.abort()
  check("nor sent when the call is already over", (await ask("POST", "/here", {}, 1000, stop.signal)) === null)
  server.stop(true)
  other.stop(true)
}
console.log("where it is served")
{
  const servers: Server[] = []
  const listen = Server.prototype.listen
  Server.prototype.listen = function (this: Server, ...args: unknown[]) {
    servers.push(this)
    return listen.apply(this, args as never)
  } as never
  const one = world()
  await one.begin()
  Server.prototype.listen = listen
  const survives = () => {
    try {
      return servers[0]!.emit("error", new Error("x")) && servers[0]!.emit("error", new Error("y"))
    } catch {
      return false
    }
  }
  check("an error of the listener while it serves does not end the daemon", servers.length === 1 && survives())
  one.web.close()

  const probe = Bun.serve({ port: 0, hostname: "0.0.0.0", fetch: () => new Response("") })
  const port = probe.port!
  const w = world({ web: { url: "https://code.example.com/apex-call", port } })
  check("a port that is taken", (await w.begin()).code === "web-port")
  probe.stop(true)
  const { url } = await w.begin()
  const token = url.split("/").pop()!
  check("the public address", url === `https://code.example.com/apex-call/${token}`)
  const near = (path: string) => fetch(`http://127.0.0.1:${port}${path}`)
  check("with the path of the proxy, or without it; no other", (await near(`/apex-call/${token}`)).status === 200 && (await near(`/${token}`)).status === 200 && (await near(`/other/${token}`)).status === 404)
  const wrong = "A".repeat(43)
  check("a wrong link is over there too; what is not a link of a call is not found", (await near(`/apex-call/${wrong}`)).status === 410 && (await near(`/${wrong}`)).status === 410 && (await near(`/other/${wrong}`)).status === 404 && (await near("/apex-call/")).status === 404)
  const down = (origin?: string) => fetch(`http://127.0.0.1:${port}/${token}/up`, { method: "POST", headers: { "content-type": "application/json", "x-apex-page": "0".repeat(48), ...(origin ? { origin } : {}) }, body: "{}" })
  check("only the public address is its origin", (await down(`http://127.0.0.1:${port}`)).status === 403 && (await down()).status === 403 && (await down("https://code.example.com")).status === 409)
  w.web.close()
  check("closed with the daemon", await near(`/${token}`).then(() => false, () => true))
  const off = world({ web: { enabled: false } })
  check("off", (await off.begin()).code === "web-off")
  const bad = world({ web: { url: "http://code.example.com", port } })
  check("an address a browser would refuse", (await bad.begin()).code === "web-url")
}

console.log(`${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
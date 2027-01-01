/**
 * The script of the call page (daemon/call-page.ts) in a page made by hand: what the microphone does when Mute is pressed here and in OpenCode,
 * whatever order the states arrive in; the question when nobody talks; and the small window the call moves to. No browser, no audio. Run: bun test/call-page.test.ts
 */
import { runInNewContext } from "node:vm"
import { callPage } from "../daemon/call-page"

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
const settle = () => new Promise<void>((r) => setTimeout(r, 5))
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function element(): Obj {
  const on: Obj = {}
  return {
    style: {},
    classList: { toggle() {} },
    setAttribute() {},
    appendChild() {},
    addEventListener: (name: string, f: () => void) => void (on[name] = f),
    click: () => on.click?.(),
    play: async () => undefined,
    textContent: "",
  }
}

/**
 * A page in a call that listens. `window`: what the page finds in its own window besides the usual (the small one has a name; where `open` and
 * `matchMedia` exist, Start moves the call to a small window). `press`: Start is pressed. `fast`: its timers run this many times faster.
 * `refused`: what the daemon says to a page that asks for the line from this side.
 */
async function inCall(over: { window?: Obj; press?: boolean; fast?: number; refused?: string; latency?: number; micError?: string; up?: (body: Obj) => number; start?: Obj } = {}) {
  const fast = over.fast ?? 1
  /** The side each request of the line named, and the bodies of the posts. */
  const sides: string[] = []
  const bodies: Obj[] = []
  /** Every value the microphone was given since it was opened. */
  const mic: boolean[] = []
  const track = { readyState: "live", muted: false, stop() {}, set enabled(value: boolean) { mic.push(value) } }
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] }
  const made: Obj[] = []
  const posted: Obj[] = []
  const audio = element()
  const document = {
    currentScript: { nonce: "" },
    body: element(),
    documentElement: element(),
    createElement: () => (made.push(element()), made.at(-1)!),
    querySelector: () => audio,
  }
  let down: ReadableStreamDefaultController<Uint8Array>
  let sent = 0
  const say = async (message: Obj) => {
    down.enqueue(new TextEncoder().encode(`id: ${++sent}\ndata: ${JSON.stringify(message)}\n\n`))
    await settle()
  }
  let channel: Obj = {}
  const timers: Array<ReturnType<typeof setInterval>> = []
  const heardBy: Obj = {}
  /** The notes the page played, in Hz. */
  const notes: number[] = []
  const window: Obj = {
    addEventListener: (name: string, f: (event: Obj) => void) => void (heardBy[name] = f),
    removeEventListener() {},
    close() {},
    RTCPeerConnection: class {
      iceGatheringState = "complete"
      localDescription = { sdp: "v=0" }
      connectionState = "connected"
      createDataChannel = () => (channel = { readyState: "open", send() {} })
      addTrack() {}
      createOffer = async () => ({})
      setLocalDescription = async () => undefined
      setRemoteDescription = async () => undefined
      close() {}
    },
    ...over.window,
  }
  const node = () => ({ connect: () => node(), getFloatTimeDomainData() {}, start() {}, stop() {}, frequency: { set value(hz: number) { notes.push(hz) } }, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} } })
  const script = /<script nonce="">([\s\S]*)<\/script>/.exec(callPage("en", ""))![1]!
  runInNewContext(script, {
    window,
    document,
    RTCPeerConnection: window.RTCPeerConnection,
    navigator: { mediaDevices: { getUserMedia: async () => { if (over.micError) throw Object.assign(new Error("no"), { name: over.micError }); return stream }, addEventListener() {}, removeEventListener() {} } },
    AudioContext: class {
      outputLatency = over.latency
      resume = async () => undefined
      close = async () => undefined
      createMediaStreamSource = node
      createAnalyser = node
      createOscillator = node
      createGain = node
    },
    location: { pathname: "/call/T", origin: "http://here" },
    crypto,
    TextDecoder,
    Float32Array,
    fetch: async (url: string, init: Obj) => {
      if (url.endsWith("/down")) sides.push(init.headers["x-apex-window"] ?? "")
      if (url.endsWith("/down") && over.refused !== undefined && sides.at(-1) === over.refused) return { ok: false, status: 409 }
      if (url.endsWith("/down")) return { ok: true, status: 200, body: new ReadableStream({ start: (c) => void (down = c) }) }
      if (url.endsWith("/up")) bodies.push(JSON.parse(init.body))
      const status = url.endsWith("/up") ? (over.up?.(bodies.at(-1)!) ?? 200) : 200
      if (status !== 200) return { ok: false, status }
      if (url.endsWith("/up")) posted.push(...(bodies.at(-1)!.parts ?? []))
      return { ok: true, status: 200, json: async () => ({ sdp: "v=0 answer" }) }
    },
    setTimeout: (f: () => void, ms: number, ...args: unknown[]) => setTimeout(f, ms / fast, ...args),
    clearTimeout,
    setInterval: (f: () => void, ms: number) => (timers.push(setInterval(f, ms / fast)), timers.at(-1)),
    clearInterval,
  })
  await settle()
  const state = (muted: boolean, k: number, heard = "", idle?: Obj) => say({ t: "state", k, s: { phase: "listening", muted, micSilent: false, heard, said: "", elapsedMs: 1000, idle } })
  const waiting = { t: "state", k: 0, s: { phase: "connecting", muted: false, micSilent: false, heard: "", said: "", elapsedMs: 0 } }
  await (over.start ? say(waiting) : state(false, 0))
  if (over.press !== false) made.find((e) => e.id === "start")!.click()
  await settle()
  if (!over.start) await state(false, 0, "hello")
  mic.length = 0
  notes.length = 0
  const byId = (id: string) => made.find((e) => e.id === id)!
  return {
    mic,
    notes,
    state,
    say,
    byId,
    posted,
    sides,
    bodies,
    hear: (event: Obj) => channel.onmessage({ data: JSON.stringify(event) }),
    document: document as Obj,
    window,
    heardBy,
    texts: () => made.filter((e) => !e.hidden).map((e) => e.textContent).join(" | "),
    mute: made.find((e) => e.id === "mute")!,
    asked: () => posted.filter((p) => "mute" in p),
    end: () => timers.forEach(clearInterval),
  }
}

console.log("what the call waits for")
{
  // Nothing gets through at first: a proxy that says 403, then one that says 502.
  let refusals = 0
  const p = await inCall({ start: {}, fast: 20, up: () => (refusals < 14 ? (++refusals % 2 ? 403 : 502) : 200) })
  p.hear({ type: "session.started", session: { id: "live_1" } })
  await wait(14 * 2_000 / 20 + 300)
  check("refused over and over: the microphone and the start of the session arrive all the same", refusals === 14 && p.posted.some((m) => m.mic === true) && p.posted.some((m) => String(m.event ?? m.started).includes("session.started")), [refusals, p.posted])
  const numbers = p.bodies.slice(0, 15).map((b) => b.n)
  check("each time with the same number, so it is taken once", new Set(numbers).size === 1, numbers)
  p.end()
}
{
  const p = await inCall({ start: {}, fast: 20 })
  p.hear({ type: "session.started", session: { id: "live_1" } })
  // How often it says it goes by the clock.
  await wait(2_400)
  const again = p.posted.filter((m) => m.ping === true && String(m.started).includes("live_1"))
  check("taken and lost later: said again every second, with the microphone and the connection", again.length >= 2 && again.every((m) => m.mic === true && m.link === "connected"), p.posted)
  await p.state(false, 0)
  await settle()
  const before = p.posted.length
  await wait(5_400)
  const later = p.posted.slice(before).filter((m) => m.ping === true)
  check("until the call has begun", later.length >= 1 && later.length <= 2 && later.every((m) => !("started" in m) && m.mic === true), later)
  p.end()
}
{
  const p = await inCall({ start: {}, fast: 20, up: (body) => ((body.parts as Obj[] | undefined)?.some((m) => String(m.event).includes("bad")) ? 413 : 200) })
  p.hear({ type: "bad" })
  p.hear({ type: "session.started", session: { id: "live_2" } })
  await wait(100)
  check("a part that is refused takes none of the others with it", p.posted.some((m) => String(m.event).includes("live_2")) && !p.posted.some((m) => String(m.event).includes("bad")), p.posted)
  p.end()
}

console.log("mute")
{
  const p = await inCall()
  check("in a call, with its button", p.mute.textContent === "Mute", p.mute.textContent)
  p.mute.click()
  await settle()
  check("pressed here: the microphone closes at once and the call is told", p.mic.join() === "false" && p.asked().length === 1 && p.asked()[0]!.mute === true, [p.mic, p.asked()])
  await p.state(false, 0, "hello there")
  check("a state from before the press does not open it again", p.mic.join() === "false" && p.mute.textContent === "Unmute", [p.mic, p.mute.textContent])
  await p.state(true, 1)
  check("the call took it: still closed", !p.mic.includes(true) && p.mute.textContent === "Unmute", p.mic)
  await p.state(false, 1)
  check("unmuted in OpenCode: it opens", p.mic.at(-1) === true && p.mute.textContent === "Mute", p.mic)
  await p.state(true, 1)
  check("muted in OpenCode: it closes", p.mic.at(-1) === false && p.mute.textContent === "Unmute", p.mic)

  p.mute.click()
  p.mute.click()
  await settle()
  p.mic.length = 0
  await p.state(false, 2)
  check("two quick presses: the state of the first one does not undo the second", p.mic.length === 0 && p.mute.textContent === "Unmute", [p.mic, p.mute.textContent])
  await p.state(true, 3)
  check("and the last one stands", !p.mic.includes(true) && p.mute.textContent === "Unmute", p.mic)
  p.end()
}

console.log("nobody talks")
{
  const p = await inCall()
  const ask = (last: boolean, work = false) => p.state(false, 0, "hello", { last, work, leftMs: last ? 15_000 : 45_000 })
  check("while somebody talks there is no question", p.byId("notice").hidden === true)
  await ask(false)
  check("the question, with its button, and the name of the tab", p.byId("notice").hidden === false && p.texts().includes("Are you there?") && p.byId("keep").textContent === "Keep the call" && String(p.document.title).includes("Are you there?"), p.texts())
  const soft = p.notes.splice(0)
  check("a soft tone", soft.length === 2, soft)
  check("the microphone is closed while it sounds: it is not speech", p.mic.join() === "false", p.mic)
  await ask(false)
  check("once: the same state again does not sound", p.notes.length === 0, p.notes)
  await new Promise((r) => setTimeout(r, 900))
  check("then the microphone is open again", p.mic.join() === "false,true", p.mic)
  await ask(true)
  check("the countdown, with another tone", p.texts().includes("about to hang up") && p.notes.length > 2 && p.notes[0] !== soft[0] && p.byId("notice").className.includes("last"), [p.texts(), p.notes])
  p.byId("mute").click()
  await new Promise((r) => setTimeout(r, 1600))
  check("muted meanwhile: the end of the tone does not open it", p.mic.at(-1) === false, p.mic)
  check("and the question says that it is muted", p.texts().includes("Your microphone is muted."), p.texts())
  p.byId("mute").click()
  p.notes.length = 0
  p.byId("keep").click()
  await settle()
  check("the button tells the call and takes the question away at once", p.posted.filter((m) => m.keep === true).length === 1 && p.byId("notice").hidden === true && !String(p.document.title).includes("Are you there?"), p.posted)
  await p.state(false, 2, "hello")
  await p.state(false, 2, "hello", { last: false, work: true, leftMs: 45_000 })
  check("the next time it sounds again, and with work it says that the work goes on", p.notes.length === 2 && p.texts().includes("The work goes on"), [p.notes, p.texts()])
  await p.state(false, 2, "hello, yes")
  check("somebody talked: no question", p.byId("notice").hidden === true)
  await p.say({ t: "end", s: { error: "x", errorCode: "silence" } })
  await new Promise((r) => setTimeout(r, 800))
  check("hung up: the reason stays", p.texts().includes("The call ended because nobody was talking."), p.texts())
  p.end()
}

console.log("the small window")
const NAME = "a".repeat(48)
/** A computer with a mouse. */
const desk = (query: string) => ({ matches: query.includes("fine") })
{
  const opened: string[][] = []
  const win = { closed: false }
  let closed = 0
  const p = await inCall({ window: { matchMedia: desk, open: (...args: string[]) => (opened.push(args), win), close: () => void closed++ } })
  check("Start opens it, with the name of this page", opened.length === 1 && opened[0]![0] === "/call/T?window" && /^apex-call-[0-9a-f]{48}$/.test(opened[0]![1]!) && opened[0]![2]!.startsWith("popup"), opened)
  check("this page takes no microphone and says nothing more", p.mic.length === 0 && p.posted.length === 0 && p.texts().includes("The call is in its small window"), [p.mic, p.posted])
  check("and stays until the call is on", closed === 0)
  p.heardBy.message({ source: {}, origin: "http://here", data: "live" })
  p.heardBy.message({ source: win, origin: "http://elsewhere", data: "live" })
  check("nobody else can close it", closed === 0)
  p.heardBy.message({ source: win, origin: "http://here", data: "live" })
  check("connected: this page closes, and OpenCode is in front", closed === 1)
  p.heardBy.pagehide?.()
  await settle()
  check("closing it does not end the call", p.posted.length === 0, p.posted)
  win.closed = true
  await new Promise((r) => setTimeout(r, 600))
  p.end()
}
{
  const p = await inCall({ window: { matchMedia: desk, open: () => null } })
  check("blocked: the call is made in this page, which says how to go back", p.texts().includes("Listening") && p.texts().includes("Go back to the OpenCode tab"), p.texts())
  p.end()
  const phone = await inCall({ window: { matchMedia: (query: string) => ({ matches: query.includes("coarse") }), open: () => { throw new Error("opened") } } })
  check("on a phone too", phone.texts().includes("Listening"), phone.texts())
  phone.end()
}
{
  const told: unknown[][] = []
  const p = await inCall({ press: false, window: { name: `apex-call-${NAME}`, matchMedia: desk, open: () => { throw new Error("opened") }, opener: { postMessage: (...args: unknown[]) => void told.push(args) } } })
  check("the window starts by itself and listens", p.texts().includes("Listening"), p.texts())
  check("its name is not left for the next page", p.window.name === "")
  check("it tells the page that opened it, once, and only to this address", told.filter((m) => m[0] === "live").length === 1 && told.every((m) => m[1] === "http://here"), told)
  check("and before that, that it is here; the daemon is told which side it is", told[0]![0] === "here" && p.sides.join() === "join", [told, p.sides])
  await p.say({ t: "end", s: { error: "x", errorCode: "busy" } })
  check("the page hears how it ended", told.at(-1)![0] !== "live" && /already has a call/.test((told.at(-1)![0] as Obj).over), told.at(-1))
  p.end()
  const denied: unknown[][] = []
  const q = await inCall({ press: false, micError: "NotAllowedError", window: { name: `apex-call-${NAME}`, opener: { postMessage: (...args: unknown[]) => void denied.push(args) } } })
  check("the microphone was not allowed: the page hears that too", denied.some((m) => /did not allow the microphone/.test(String((m[0] as Obj).over))), denied)
  q.end()
}

console.log("the small window that does not come")
{
  const moved = async (over: Parameters<typeof inCall>[0] = {}) => {
    const win: Obj = { closed: false, close: () => void (win.closed = true) }
    const opened: string[][] = []
    const p = await inCall({ fast: 50, ...over, window: { matchMedia: desk, open: (...args: string[]) => (opened.push(args), win), ...over.window } })
    return { p, win, opened, hear: (data: unknown) => p.heardBy.message({ source: win, origin: "http://here", data }), goodbyes: () => p.bodies.filter((b) => b.bye === true).length }
  }
  const later = (ms: number) => new Promise((r) => setTimeout(r, ms / 50 + 40))
  {
    const { p, win, goodbyes } = await moved()
    check("while it may still come, nothing is given up", goodbyes() === 0)
    win.closed = true
    await later(1_000)
    check("closed without a word: the call is not given up, the page takes the line again", goodbyes() === 0 && p.sides.join() === ",back", [p.bodies, p.sides])
    check("and offers Start, saying what happened", p.texts().includes("The small window closed before the call was in it. Start it in this page.") && p.byId("start").hidden === false, p.texts())
    p.byId("start").click()
    await settle()
    await p.state(false, 0, "hello")
    check("which makes the call here", p.texts().includes("Listening"), p.texts())
    p.end()
  }
  {
    const { p, win } = await moved()
    win.closed = true
    await later(1_000)
    p.heardBy.pagehide()
    await settle()
    check("a page left at that point gives the line up", p.posted.some((m) => m.bye === true), p.posted)
    p.end()
  }
  {
    const { p, win, hear } = await moved()
    hear("here")
    win.closed = true
    await later(1_000)
    check("one that had come and was closed: it said goodbye by itself, and the page says why it is over", p.sides.join() === "" && p.texts().includes("The small window closed before the call connected."), [p.sides, p.texts()])
    p.end()
  }
  {
    const { p, win, hear, goodbyes } = await moved()
    hear("live")
    win.closed = true
    await later(1_000)
    check("closed after the call was on: that is not for this page to end", goodbyes() === 0 && p.texts().includes("Call ended"), [p.bodies, p.texts()])
    p.end()
  }
  {
    const { p, win, opened } = await moved()
    await later(5_000)
    check("an error page: it is given a moment", p.texts().includes("The call is in its small window"), p.texts())
    await later(5_000)
    check("then the page takes the line again and offers the call", p.sides.join() === ",back" && win.closed === true && p.texts().includes("The small window did not open the call") && p.byId("start").hidden === false, [p.sides, p.texts()])
    p.byId("start").click()
    await settle()
    await p.state(false, 0, "hello")
    check("and makes it here, with no other window", opened.length === 1 && p.texts().includes("Listening"), [opened.length, p.texts()])
    p.end()
  }
  {
    const { p, win, hear } = await moved({ refused: "back" })
    await later(10_000)
    check("it came at that very moment: the call stays there", win.closed === false && p.texts().includes("The call is in its small window"), [p.sides, p.texts()])
    hear("here")
    hear({ over: "The browser did not allow the microphone." })
    check("it ended before the call was on: the page says why", p.texts().includes("The browser did not allow the microphone.") && p.texts().includes("To call again"), p.texts())
    p.end()
  }
  {
    const { p, win, hear } = await moved()
    for (let i = 0; i < 6; i++) {
      hear("here")
      await later(2_000)
    }
    check("it waits for the microphone as long as the person needs", p.texts().includes("The call is in its small window") && win.closed === false)
    await later(10_000)
    check("but one that says nothing more has crashed", p.texts().includes("The call was cut.") && p.sides.join() === "", [p.sides, p.texts()])
    let closed = 0
    p.window.close = () => void closed++
    p.heardBy.message({ source: {}, origin: "http://here", data: "live" })
    check("somebody else does not change that", closed === 0 && p.texts().includes("The call was cut."))
    hear("live")
    check("unless it was only slow: the call is on, and the page closes", closed === 1 && p.texts().includes("The call is on, in its small window") && !p.texts().includes("The call was cut."), p.texts())
    win.closed = true
    await later(1_000)
    check("and its end is the usual one", p.texts().includes("Call ended"), p.texts())
    p.end()
  }
  {
    const { p } = await moved()
    await p.say({ t: "end", s: { error: "x", errorCode: "page-timeout" } })
    check("the call ended meanwhile: the page says so", p.texts().includes("The call was not started in time."), p.texts())
    p.end()
  }
  const pen = (query: string) => ({ matches: query.includes("fine") || query.includes("coarse") })
  const { p, opened } = await moved({ fast: 1, window: { matchMedia: pen } })
  check("a phone with a pen is a phone: the call is made in the page", opened.length === 0 && p.texts().includes("Listening"), p.texts())
  p.end()
  const laptop = await moved({ fast: 1, window: { matchMedia: (query: string) => ({ matches: query.includes("any-pointer") }) } })
  check("a laptop with a touch screen is not", laptop.opened.length === 1)
  laptop.p.end()
}

console.log("a slow speaker")
for (const [latency, open, name] of [[0.6, 1_550, "the microphone waits for what the speaker still has to play"], [Infinity, 1_950, "but never more than a second"]] as const) {
  const p = await inCall({ latency })
  await p.state(false, 0, "hello", { last: false, work: false, leftMs: 45_000 })
  // Two notes of 220 ms and 350 ms: 790 ms with no delay.
  await new Promise((r) => setTimeout(r, 950))
  const closed = p.mic.join() === "false"
  await new Promise((r) => setTimeout(r, open - 950))
  check(name, closed && p.mic.join() === "false,true", p.mic)
  p.end()
}

console.log(`${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
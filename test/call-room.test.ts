/**
 * OpenCode Web with the call in a bar (daemon/call-room.ts): the page itself, its addresses, when the daemon opens its port and what it answers there,
 * and its script in a page made by hand: which window.open it takes, and everything that sends a call back to its tab. No browser; the real one is
 * scripts/web-call-e2e.ts. Run: bun test/call-room.test.ts
 */
import { runInNewContext } from "node:vm"
import { roomHeaders, roomPage } from "../daemon/call-room"
import { pageHeaders } from "../daemon/call-page"
import { createWebCalls } from "../daemon/call-web"
import { createCallManager, type CallManager } from "../daemon/call"
import { askForRoom, wantsRoom } from "../core/voice-call-room"
import { apexConfigSchema, type ApexConfig } from "../core/config"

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
const TOKEN = "t".repeat(43)
const at = { prefix: "/apex-call", query: "", home: false }

console.log("the page")
{
  const html = roomPage("es", "N", { ...at, query: "session=ses_abc1" })
  check("the frame is in the HTML, so OpenCode is there even if the script fails", /<iframe id="app"[^>]* src="\/\?apex-room=1&amp;session=ses_abc1"/.test(html), html.slice(0, 2000).length)
  check("with a link to OpenCode without the bar", /<a id="plain" href="\/\?apex-room=1&amp;session=ses_abc1">Abrir OpenCode sin la barra de llamada/.test(html))
  const odd = roomPage("en", "N", { ...at, query: 'session=ses_"><script>x&auth_token=hunter2&server=https://evil.example' })
  check("nothing else of its address gets into the page", !/hunter2|evil\.example|<script>x/.test(odd) && odd.includes('src="/?apex-room=1"'))
  check("one script and one style, with the nonce, and nothing from elsewhere", (html.match(/<script/g) ?? []).length === 1 && html.includes('<script nonce="N">') && html.includes('<style nonce="N">') && !/(?:src|href)="(?:https?:)?\/\//.test(html))
  check("no storage and no cookies", !/localStorage|sessionStorage|indexedDB|document\.cookie|caches\b/.test(html))
  const h = roomHeaders("N")
  const csp = h["content-security-policy"]!
  check("its policy: only its nonce, only this address in the frame, and nobody frames it", csp.startsWith("default-src 'none'") && csp.includes("script-src 'nonce-N'") && csp.includes("frame-src 'self'") && csp.includes("frame-ancestors 'none'") && !/unsafe|https?:|\*/.test(csp), csp)
  const call = pageHeaders("N")
  const same = ["cross-origin-opener-policy", "cross-origin-resource-policy", "referrer-policy", "x-frame-options", "x-content-type-options", "cache-control"]
  check("the rest as strict as the call page", same.every((k) => h[k] === call[k]) && h["cross-origin-opener-policy"] === "same-origin", h)
  check("the camera is for this address only, and the page never asks for it", h["permissions-policy"]!.includes("camera=(self)") && call["permissions-policy"]!.includes("camera=()") && !html.includes("video"))
}

console.log("the script")
function element(tag = ""): Obj {
  const on: Obj = {}
  let text = ""
  const el: Obj = {
    tag, on, children: [] as Obj[], style: {}, hidden: false,
    classList: { toggle() {} },
    setAttribute(name: string, value: string) { el[name] = value },
    getAttribute: (name: string) => el[name],
    appendChild: (child: Obj) => (el.children.push(child), child),
    addEventListener: (name: string, f: (event: Obj) => void) => void (on[name] = f),
    click: () => on.click?.({}),
    play: async () => undefined,
    get textContent() { return text },
    set textContent(value: string) { text = value; el.children = [] },
  }
  return el
}
const words = (el: Obj): string => (el.hidden ? "" : [el.textContent, ...el.children.map(words)].filter(Boolean).join(" | "))
const byId = (el: Obj, id: string): Obj | undefined => (el.id === id ? el : el.children.map((c: Obj) => byId(c, id)).find(Boolean))

/** A room with OpenCode in its frame. `down`: what the daemon says to who asks for the line. `fast`: its timers run this many times faster. */
function room(over: { home?: boolean; hash?: string; rtc?: boolean; down?: number | "never"; fast?: number } = {}) {
  const fast = over.fast ?? 1
  const timers: Array<ReturnType<typeof setInterval>> = []
  const native: string[] = []
  const tabs: unknown[][] = []
  const went: string[] = []
  const asked: string[] = []
  const posted: Obj[] = []
  const origin = "http://here"
  const inner = (path: string): Obj => ({ location: { origin, search: path.slice(path.indexOf("?")), replace: (url: string) => void went.push(url) }, document: { title: "Fix login", getElementById: (id: string) => (id === "page" ? { tagName: "SCRIPT" } : null), querySelector: () => null }, focus() {}, open: (url: string) => (native.push(url), "native"), MessageEvent: class { constructor(readonly type: string, readonly init: Obj) {} }, navigator: { serviceWorker: { got: [] as Obj[], dispatchEvent(e: Obj) { this.got.push(e) } } } })
  const frame = element("iframe")
  frame.src = "/?apex-room=1"
  frame.contentWindow = inner("/?apex-room=1&session=ses_one")
  const bar = element("header"), trouble = element("p"), audio = element("audio")
  bar.hidden = trouble.hidden = true
  const heard: Obj = {}
  const location: Obj = { origin, pathname: "/apex-call/room", search: "", hash: over.hash ?? "" }
  const document: Obj = { title: "", body: element(), activeElement: null, getElementById: (id: string) => ({ app: frame, bar, trouble })[id as "app"], createElement: element, querySelector: () => audio, documentElement: element() }
  let down: ReadableStreamDefaultController<Uint8Array> | undefined
  let sent = 0
  const track = { readyState: "live", muted: false, stop() {}, enabled: true }
  const RTC = class {
    iceGatheringState = "complete"
    localDescription = { sdp: "v=0" }
    createDataChannel = () => ({ readyState: "open", send() {} })
    addTrack() {}
    createOffer = async () => ({})
    setLocalDescription = async () => undefined
    setRemoteDescription = async () => undefined
    close() {}
  }
  const node = () => ({ connect: () => node(), getFloatTimeDomainData() {}, start() {}, stop() {}, frequency: {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} } })
  const Audio = class {
    resume = async () => undefined
    close = async () => undefined
    createMediaStreamSource = node
    createAnalyser = node
    createOscillator = node
    createGain = node
  }
  const ears: unknown[] = []
  const listens = { addEventListener: (_name: string, f: unknown) => void ears.push(f), removeEventListener: (_name: string, f: unknown) => void ears.splice(ears.indexOf(f), 1) }
  const window: Obj = { addEventListener: (name: string, f: (e: Obj) => void) => (listens.addEventListener(name, f), void (heard[name] = f)), removeEventListener: listens.removeEventListener, open: (...args: unknown[]) => (tabs.push(args), null), close() {}, AudioContext: Audio, ...(over.rtc === false ? {} : { RTCPeerConnection: RTC }) }
  const worker: Obj = { controller: {}, addEventListener: (_: string, f: (e: Obj) => void) => void (worker.hear = f) }
  const script = /<script nonce="N">([\s\S]*)<\/script>/.exec(roomPage("en", "N", { ...at, home: over.home === true }))![1]!
  runInNewContext(script, {
    window, document, location, URL, URLSearchParams, RTCPeerConnection: RTC, AudioContext: Audio, crypto, TextDecoder, Float32Array,
    history: { state: 7, replaceState: (state: unknown, _t: string, url: string) => { if (state !== 7) throw new Error("lost the state of the entry"); const to = new URL(url, origin); Object.assign(location, { pathname: to.pathname, search: to.search, hash: to.hash }) } },
    navigator: { serviceWorker: worker, mediaDevices: { getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }), ...listens } },
    fetch: async (url: string, init: Obj) => {
      asked.push(url)
      if (url.endsWith("/up")) posted.push(...(JSON.parse(init.body).parts ?? []))
      if (url.endsWith("/down") && over.down === "never") return new Promise(() => undefined)
      if (url.endsWith("/down") && typeof over.down === "number") return { ok: false, status: over.down }
      if (url.endsWith("/down")) return { ok: true, status: 200, body: new ReadableStream({ start: (c) => void (down = c) }) }
      return { ok: true, status: 200, json: async () => ({ sdp: "v=0 answer" }) }
    },
    setTimeout: (f: () => void, ms: number, ...args: unknown[]) => setTimeout(f, ms / fast, ...args),
    clearTimeout,
    setInterval: (f: () => void, ms: number) => (timers.push(setInterval(f, ms / fast)), timers.at(-1)),
    clearInterval,
  })
  return {
    /** How many listeners the page has. */
    ears: () => ears.length,
    frame, bar, trouble, document, location, native, tabs, went, asked, posted, worker, inner,
    open: (url: string) => frame.contentWindow.open(url),
    leaves: () => { let stopped = false; heard.beforeunload?.({ preventDefault: () => void (stopped = true) }); return stopped },
    say: async (message: Obj) => { down!.enqueue(new TextEncoder().encode(`id: ${++sent}\ndata: ${JSON.stringify(message)}\n\n`)); await wait(10) },
    state: (s: Obj = {}) => ({ t: "state", k: 0, s: { phase: "listening", muted: false, micSilent: false, heard: "", said: "", elapsedMs: 1000, ...s } }),
    end: () => timers.forEach(clearInterval),
  }
}
{
  const r = room()
  check("a link of a call is taken: no tab", r.open(`http://here/apex-call/${TOKEN}`) === r.frame.contentWindow && r.native.length === 0 && r.bar.hidden === false)
  await wait(10)
  check("and the line is asked for at that address", r.asked.join() === `/apex-call/${TOKEN}/down`, r.asked)
  await r.say(r.state({ phase: "connecting", elapsedMs: 0 }))
  await r.say(r.state())
  check("it starts by itself", words(r.bar).includes("Listening") && words(r.bar).includes("Hang up") && words(r.bar).includes("Mute") && !words(r.bar).includes("Start call"), words(r.bar))
  check("a reload asks first", r.leaves())
  check("the same link again is the same call", r.open(`/apex-call/${TOKEN}`) === r.frame.contentWindow && r.native.length === 0)
  check("another one while it runs opens as always", r.open(`/apex-call/${"u".repeat(43)}`) === "native")
  await r.say(r.state({ idle: { last: false, work: false, leftMs: 45_000 } }))
  check("nobody talks: the question, with its button", words(r.bar).includes("Are you there?") && byId(r.bar, "keep")!.textContent === "Keep the call")
  await wait(600)
  check("and in the name of the tab, next to the one of OpenCode", r.document.title === "(!) Are you there? · Fix login", r.document.title)
  byId(r.bar, "keep")!.click()
  await wait(10)
  check("the button keeps the call", r.posted.some((p) => p.keep === true))
  r.frame.contentWindow = r.inner("/?apex-room=1&session=ses_two")
  r.frame.on.load()
  check("the frame went to another document: the call goes on, and its window.open is looked at too", words(r.bar).includes("Listening") && r.open(`/apex-call/${TOKEN}`) === r.frame.contentWindow && r.native.length === 1)
  check("the address follows the session", r.location.pathname + r.location.search === "/apex-call/room?session=ses_two", r.location)
  await r.say({ t: "end", s: { error: "x", errorCode: "silence" } })
  await wait(800)
  check("hung up: the reason stays, and a reload does not ask", words(r.bar).includes("nobody was talking") && !r.leaves(), words(r.bar))
  byId(r.bar, "dismiss")!.click()
  check("until it is closed", r.bar.hidden === true && r.bar.children.length === 0)
  r.end()
}
{
  const r = room()
  const no = [`https://evil.example/apex-call/${TOKEN}`, `http://here:81/apex-call/${TOKEN}`, `http://u:p@here/apex-call/${TOKEN}`, `/apex-call/${TOKEN}?window`, `/apex-call/${TOKEN}#x`, `/apex-call/${TOKEN}/down`, `/apex-call/${TOKEN}x`, `/other/${TOKEN}`, "/apex-call/room", "https://opencode.ai/", "javascript:alert(1)", "http://[bad", ""]
  const went = no.filter((url) => r.open(url) !== "native")
  check("only the exact address of a call is taken", went.length === 0 && r.native.length === no.length && r.bar.hidden === true, went)
  r.end()
  const old = room({ rtc: false })
  check("a browser that cannot make calls: the tab, which says so", old.open(`/apex-call/${TOKEN}`) === "native" && old.bar.hidden === true)
  old.end()
}
for (const [name, down] of [["the daemon does not know the link", 404], ["another page has it", 409], ["nobody answers", "never"]] as const) {
  const r = room({ down, fast: 50 })
  r.open(`/apex-call/${TOKEN}`)
  await wait(8_000 / 50 + 60)
  check(`${name}: its tab, and a link to it`, r.tabs.length === 1 && r.tabs[0]![0] === `/apex-call/${TOKEN}` && String(r.tabs[0]![2]).includes("noopener") && byId(r.bar, "tab")?.href === `/apex-call/${TOKEN}` && words(r.bar).includes("Open the call page") && !r.leaves(), [r.tabs, words(r.bar)])
  r.end()
}
{
  const r = room({ home: true, hash: "#pair=abc" })
  check("what follows the # goes to OpenCode and not to this address", r.went.join() === "/?apex-room=1#pair=abc" && r.location.hash === "", [r.went, r.location])
  check("entered by the address of OpenCode, it shows that one", r.location.pathname + r.location.search === "/?session=ses_one", r.location)
  const click = { type: "NOTIFICATION_CLICK", id: "1" }
  r.worker.hear({ origin: "http://elsewhere", source: r.worker.controller, data: click })
  r.worker.hear({ origin: "http://here", source: {}, data: click })
  r.worker.hear({ origin: "http://here", source: r.worker.controller, data: { type: "start", link: `/apex-call/${TOKEN}` } })
  const got = r.frame.contentWindow.navigator.serviceWorker.got as Obj[]
  check("messages only from the service worker of this address, and only a notification", got.length === 0 && r.bar.hidden === true, got)
  r.worker.hear({ origin: "http://here", source: r.worker.controller, data: click })
  check("which OpenCode gets", got.length === 1 && got[0]!.init.data === click)
  r.end()
}
{
  const r = room({ fast: 50 })
  Object.defineProperty(r.frame, "contentWindow", { value: { get location() { throw new Error("another address") } }, writable: true })
  await wait(4_000 / 50)
  check("a page on its way is not a failure", r.trouble.hidden === true)
  await wait(8_000 / 50 + 60)
  check("OpenCode does not come: the link to it without the bar", r.trouble.hidden === false)
  r.frame.contentWindow = r.inner("/?apex-room=1")
  await wait(40)
  check("it came after all", r.trouble.hidden === true)
  r.frame.contentWindow = null
  r.frame.on.load()
  check("an error page is said at once", r.trouble.hidden === false)
  r.end()
}
{
  const other = (r: ReturnType<typeof room>, password: boolean) => ({ ...r.inner("/?apex-room=1"), document: { title: "502 Bad Gateway", getElementById: () => null, querySelector: (q: string) => (password && q.includes("password") ? {} : null) } })
  const r = room({ fast: 50 })
  r.frame.contentWindow = other(r, false)
  r.frame.on.load()
  check("a page that is not OpenCode (the 502 of a proxy): not before it has drawn itself", r.trouble.hidden === true)
  await wait(3_000 / 50 + 60)
  check("then the link to OpenCode without the bar", r.trouble.hidden === false)
  check("and its name is not taken for the one of a session", !r.document.title.includes("502"), r.document.title)
  r.frame.contentWindow = other(r, true)
  await wait(40)
  check("a login in front of OpenCode is no failure", r.trouble.hidden === true)
  r.frame.contentWindow = r.inner("/?apex-room=1")
  await wait(40)
  check("nor OpenCode after it", r.trouble.hidden === true)
  r.end()
}

console.log("one call after another")
{
  const r = room({ fast: 20 })
  const drawn = (id: string) => void (r.frame.contentWindow.document.querySelector = (q: string) => (q.includes("apex-call-drawer-") ? { id: `apex-call-drawer-${id}` } : null))
  const before = r.ears()
  const counts: number[] = []
  for (const letter of ["a", "b", "c"]) {
    drawn(`w${letter}`)
    r.open(`/apex-call/${letter.repeat(43)}`)
    await wait(10)
    await r.say(r.state({ phase: "connecting", elapsedMs: 0 }))
    await r.say(r.state())
    check(`call ${letter}: the daemon hears which window of OpenCode is below the bar`, r.posted.some((m) => m.bar === `w${letter}`), r.posted)
    if (letter === "b") {
      r.posted.length = 0
      r.frame.contentWindow = r.inner("/?apex-room=1")
      await wait(2_000 / 20)
      check("OpenCode reloads: that window is no more", r.posted.some((m) => m.bar === ""), r.posted)
      drawn("wnew")
      await wait(2_000 / 20)
      check("and the new one is named when it is seen", r.posted.some((m) => m.bar === "wnew"), r.posted)
      r.frame.contentWindow.document.querySelector = () => null
      r.posted.length = 0
      await wait(6_000 / 20)
      check("still the same one when its drawer has nothing to show", r.posted.every((m) => m.bar === undefined || m.bar === "wnew"), r.posted)
    }
    counts.push(r.ears())
    await r.say({ t: "end", s: {} })
    await wait(1_000 / 20 + 60)
  }
  check("no call leaves a listener behind", r.ears() === before && new Set(counts).size === 1, [before, counts, r.ears()])
  r.end()
}

console.log("the port")
{
  const free = () => { const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") }); const { port } = probe; probe.stop(true); return port! }
  const port = free()
  const settings = { enabled: true, model: "openai/live", web: { enabled: true, url: "https://code.example.com/apex-call", port } as Obj }
  const manager: CallManager = createCallManager({ config: async () => ({ enabled: true, model: "openai/live", butler: false }), resolve: () => ({ ok: false, code: "x", error: "x" }), audio: () => { throw new Error("no audio") }, socket: () => { throw new Error("no socket") }, now: Date.now })
  const clock = { skew: 0 }
  const make = (from: () => typeof settings = () => settings) => createWebCalls({ manager: () => manager, settings: async () => from() as never, now: () => Date.now() + clock.skew })
  const web = make()
  const get = (path: string, init: Obj = {}) => fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual", ...init })
  check("closed until the daemon is asked", await get("/room").then(() => false, () => true))
  check("open before the first call", (await web.keepRoom()) === true && (await get("/apex-call/room")).status === 200)
  const r = await get("/apex-call/room?session=ses_a")
  check("the room, with its headers, and with the path taken off by the proxy too", r.headers.get("content-security-policy")!.includes("frame-src 'self'") && r.headers.get("cross-origin-opener-policy") === "same-origin" && (await r.text()).includes("session=ses_a") && (await get("/room")).status === 200)
  check("and nothing else", (await get("/apex-call/")).status === 404 && (await get("/apex-call/room/x")).status === 404 && (await get("/index.html")).status === 404 && (await get("/other/room")).status === 404 && (await get(`/apex-call/${TOKEN}`)).status === 410)
  check("only to be read", (await get("/apex-call/room", { method: "POST" })).status === 405)
  const to = async (path: string) => { const x = await get(path); return [x.status, x.headers.get("location"), x.headers.get("cache-control")].join(" ") }
  check("the address of OpenCode leads to it, with its session", (await to("/")) === "302 /apex-call/room?home no-store" && (await to("/?session=ses_a")) === "302 /apex-call/room?home&session=ses_a no-store", await to("/?session=ses_a"))
  check("one that says more (a sign-in link) goes whole to OpenCode", (await to("/?session=ses_a&auth_token=a%3D")) === "302 /?apex-room=1&session=ses_a&auth_token=a%3D no-store" && (await to("/?session=//evil")) === "302 /?apex-room=1&session=//evil no-store", await to("/?session=ses_a&auth_token=a%3D"))
  check("never round and round", (await to("/?apex-room=1")) === "404  no-store" && (await to("/?session=ses_a&apex-room=1")).startsWith("404"), await to("/?apex-room=1"))
  check("asked again: the same port, still open", (await web.keepRoom()) && (await web.keepRoom()) && (await get("/apex-call/room")).status === 200)
  const other = make()
  check("somebody else who wants the port does not take it, and says so", (await other.keepRoom()) === false && (await get("/apex-call/room")).status === 200)
  web.close()
  await wait(20)
  check("when it is free, the next time it is had", (await other.keepRoom()) === true)

  settings.web.enabled = false
  clock.skew += 5_000
  check("turned off: no page, and who still comes gets OpenCode", (await to("/apex-call/room?session=ses_a")) === "302 /?apex-room=1&session=ses_a no-store" && (await to("/")) === "302 /?apex-room=1 no-store" && (await other.keepRoom()) === false, await to("/"))
  other.close()
  for (const [name, change] of [["off", { enabled: false }], ["no port", { port: undefined }], ["no address", { url: undefined }]] as const) {
    const w = make(() => ({ ...settings, web: { ...settings.web, ...{ enabled: true }, ...change } }))
    check(`${name}: no port is opened`, (await w.keepRoom()) === false && (await get("/room").then(() => false, () => true)))
    w.close()
  }
}

console.log("who asks the daemon for it")
{
  const voice = (web: Obj, call: Obj = {}): ApexConfig["voice"] => (apexConfigSchema.parse({ voice: { enabled: true, call: { enabled: true, web, ...call } } }) as ApexConfig).voice
  const full = { enabled: true, url: "https://code.example.com/apex-call", port: 47821 }
  check("only with all of it on, an address and a port", wantsRoom(voice(full)) && !wantsRoom(voice({ ...full, enabled: false })) && !wantsRoom(voice({ enabled: true })) && !wantsRoom(voice({ enabled: true, port: 47821 })) && !wantsRoom(voice(full, { enabled: false })))
  const posts: unknown[][] = []
  const warned: string[] = []
  const daemon = (reply: Obj | null) => ({ post: async (...args: unknown[]) => (posts.push(args), await wait(10), reply) }) as never
  await askForRoom(voice({ enabled: true }), daemon({ ok: true }), (l) => void warned.push(l))
  check("else no daemon is started", posts.length === 0)
  await Promise.all([1, 2, 3].map(() => askForRoom(voice(full), daemon({ ok: true }), (l) => void warned.push(l))))
  check("several folders at once ask once, and the daemon is started for it", posts.length === 1 && posts[0]![0] === "room" && posts[0]![2] === true && warned.length === 0, posts)
  {
    const seen: string[] = []
    let calls = 3
    const late = { post: async (action: string) => (seen.push(action), { ok: true }) } as never
    await askForRoom(voice(full), late, () => {}, { held: async () => (seen.push("held"), --calls > 0), sleep: async () => void seen.push("wait") })
    check("an older daemon in a call: it waits for the end, and only then asks", seen.join() === "held,wait,held,wait,held,room", seen)
    let asked = 0
    await askForRoom(voice(full), { post: async () => (asked++, { ok: true }) } as never, () => {}, { held: async () => true, stopped: () => asked++ > 2, sleep: async () => undefined })
    check("closed meanwhile: it asks for nothing", asked < 6)
  }
  await askForRoom(voice(full), daemon(null), (l) => void warned.push(l))
  check("a daemon that could not is said", warned.length === 1 && warned[0]!.includes("47821"), warned)
}

console.log(`${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
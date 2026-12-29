/**
 * The shortcut with the app open (core/voice-call-route.ts, `call.route` and `call.toggle` of core/wb-voice-call-rpc.ts) and the notices of the
 * sessions the butler made (core/voice-call-created.ts). Fake clock, fake app, fake server. Run: bun test/call-route-created.test.ts
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACK_WAIT_MS, createRouteBook, ROUTE_TTL_MS } from "../core/voice-call-route"
import { createCreatedWatch, ENDED_MS, GRACE_MS, sessionDoneLine, WATCH_MS, type CreatedEntry } from "../core/voice-call-created"
import { createCallHandlers } from "../core/wb-voice-call-rpc"
import { apexConfigSchema } from "../core/config"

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

console.log("the book of routes")
{
  let clock = 1000
  const book = createRouteBook(() => clock)
  check("empty: no app", book.pick() === null)
  book.hear({ window: "w1", route: { kind: "session", server: "local", sessionId: "s1", directory: "/a" } })
  clock += 100
  book.hear({ window: "w2", route: { kind: "session", server: "http://x", sessionId: "s2", directory: "/b" } })
  check("two windows: the one that changed session last", book.pick()?.window === "w2")
  clock += 100
  book.hear({ window: "w1", route: { kind: "session", server: "local", sessionId: "s1", directory: "/a" } })
  check("a repeat of the same route is a heartbeat, not a change", book.pick()?.window === "w2")
  clock += 100
  book.hear({ window: "w1", route: { kind: "session", server: "local", sessionId: "s3", directory: "/a" } })
  check("a new session makes that window the latest", book.pick()?.window === "w1" && book.pick()?.sessionId === "s3")
  book.hear({ window: "w1", closed: true })
  check("a window that says goodbye is gone", book.pick()?.window === "w2")
  clock += ROUTE_TTL_MS + 1
  check("a note expires: the app is taken for closed", book.pick() === null)
  book.hear({ window: "", route: { kind: "home" } })
  check("a note with no window is ignored", book.pick() === null)
  book.hear({ window: "w3", route: { kind: "x".repeat(500), server: "s".repeat(1000) } })
  check("lengths are cut", book.pick()!.kind.length <= 20 && book.pick()!.server.length <= 300)
}

console.log("asking the app")
{
  let clock = 0
  const book = createRouteBook(() => clock)
  const sleep = async (ms: number) => void (clock += ms)
  check("no note: nobody to ask", (await book.ask(() => {}, sleep)) === false)
  book.hear({ window: "w1", route: { kind: "home", server: "local" } })
  let asked = ""
  const yes = await book.ask((nonce) => {
    asked = nonce
    book.hear({ window: "w1", ack: nonce })
  }, sleep)
  check("a window that answers makes the press the app's", yes === true && asked !== "")
  const waited = clock
  const no = await book.ask(() => {}, sleep)
  check("one that does not answer (closed a moment ago) leaves the old path", no === false && clock - waited >= ACK_WAIT_MS - 50)
  const stale = await book.ask((nonce) => book.hear({ window: "w1", ack: `${nonce}x` }), sleep)
  check("an answer for another number does not count", stale === false)
}

console.log("call.toggle with the app")
{
  const base = apexConfigSchema.parse({ voice: { enabled: true, call: { enabled: true, model: "p/m" } } })
  let started = 0
  const announced: Array<{ name: string; data: Record<string, unknown> }> = []
  let clock = 0
  const route = createRouteBook(() => clock)
  const daemon = { async post(action: string) { if (action === "start") started++; return action === "state" ? ({ snapshot: { phase: "listening", muted: false, elapsedMs: 1, heard: "", said: "", model: "M" }, delegations: [] } as never) : ({ ok: true } as never) } }
  const handlers = createCallHandlers({
    config: () => base.voice,
    daemon,
    session: { async prompt() { return true }, async messages() { return { data: [] } } },
    resolve: () => ({ ok: true, target: { ref: "p/m", name: "M", protocol: "openai-realtime", model: "m", url: "wss://x/v1/realtime?model=m" } }),
    lastSession: async () => ({ sessionID: "ses_1", directory: "/p", title: "T" }),
    butlerOn: () => true,
    announce: (name, data) => {
      announced.push({ name, data })
      // The app answers at once.
      if (name === "call.shortcut") void handlers["call.route"]!({ window: String(data.window), ack: data.nonce } as never)
    },
    route,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
      await new Promise((r) => setTimeout(r, 0))
    },
  })
  const toggle = () => handlers["call.toggle"]!({ lang: "es" } as never) as Promise<Record<string, unknown>>
  const first = await toggle()
  check("no window noted: the old path, a call made by the daemon", first.action === "started" && started === 1 && announced.length === 0, first)
  await handlers["call.stop"]!({} as never)
  await handlers["call.route"]!({ window: "w1", route: { kind: "session", server: "local", sessionId: "s", directory: "/p" } } as never)
  const second = await toggle()
  check("a window noted and answering: the press goes to the app, no call by the daemon", second.action === "app" && started === 1 && announced[0]?.name === "call.shortcut" && announced[0]?.data.window === "w1", second)
  announced.length = 0
  const silent = createCallHandlers({ config: () => base.voice, daemon, session: { async prompt() { return true }, async messages() { return { data: [] } } }, resolve: () => ({ ok: true, target: { ref: "p/m", name: "M", protocol: "openai-realtime", model: "m", url: "wss://x" } }), lastSession: async () => ({ sessionID: "s", directory: "/", title: "" }), butlerOn: () => true, announce: () => {}, route, now: () => clock, sleep: async (ms) => void (clock += ms) })
  const third = (await silent["call.toggle"]!({} as never)) as Record<string, unknown>
  check("a window that is noted but does not answer: the old path after a short wait", third.action === "started", third)
  const off = apexConfigSchema.parse({ voice: { enabled: true, call: { enabled: true, model: "p/m", desktop: { enabled: false } } } })
  const legacy = createCallHandlers({ config: () => off.voice, daemon, session: { async prompt() { return true }, async messages() { return { data: [] } } }, resolve: () => ({ ok: true, target: { ref: "p/m", name: "M", protocol: "openai-realtime", model: "m", url: "wss://x" } }), lastSession: async () => ({ sessionID: "s", directory: "/", title: "" }), butlerOn: () => true, announce: (name, data) => { if (name === "call.shortcut") announced.push({ name, data }) }, route, now: () => clock, sleep: async (ms) => void (clock += ms) })
  const fourth = (await legacy["call.toggle"]!({} as never)) as Record<string, unknown>
  check("voice.call.desktop.enabled: false never asks the app", fourth.action === "started" && announced.length === 0, fourth)
}

console.log("sessions the butler made")
{
  const root = mkdtempSync(join(tmpdir(), "apex-created-"))
  const file = join(root, "call-created.json")
  let clock = 1_000_000
  let active: ReadonlySet<string> | null = new Set()
  const told: CreatedEntry[] = []
  let delivered = true
  const make = () => createCreatedWatch({ file, now: () => clock, server: () => "http://srv", active: async () => active, notify: async (e) => (told.push(e), delivered) })
  let watch = make()
  watch.record({ id: "ses_a", title: "Fix login", directory: "/p", server: "http://srv", lang: "es" })
  watch.record({ id: "ses_b", title: "Other server's", directory: "/p", server: "http://elsewhere", lang: "es" })
  check("recorded in a file with the server it belongs to", JSON.parse(readFileSync(file, "utf8")).length === 2)
  watch.stop()
  await watch.tick()
  check("a session this young is left alone", told.length === 0)
  clock += GRACE_MS + 1
  active = new Set(["ses_a"])
  await watch.tick()
  check("still working: nothing, but it is marked as seen", told.length === 0 && watch.entries().find((e) => e.id === "ses_a")?.seen === true)
  // a restart: a new watcher reads the same file
  watch = make()
  active = new Set()
  delivered = false
  await watch.tick()
  check("after a restart it is found again and, no longer working, announced", told.length === 1 && told[0]!.id === "ses_a" && told[0]!.title === "Fix login", told)
  check("a notice that was not delivered stays for the next time", watch.entries().some((e) => e.id === "ses_a"))
  delivered = true
  await watch.tick()
  check("delivered: gone from the register, announced once", told.length === 2 && !watch.entries().some((e) => e.id === "ses_a") && (await (async () => (await watch.tick(), told.length))()) === 2)
  check("another server's entry is never touched", watch.entries().some((e) => e.id === "ses_b" && e.server === "http://elsewhere") && told.every((e) => e.id !== "ses_b"))
  watch.record({ id: "ses_c", title: "", directory: "/p", server: "http://srv", lang: "en" })
  clock += GRACE_MS + 1
  await watch.tick()
  check("a session never seen working is not taken for finished at once", told.length === 2)
  clock += ENDED_MS
  await watch.tick()
  check("but after a long while it is", told.length === 3 && told[2]!.id === "ses_c")
  watch.record({ id: "ses_d", title: "Done in the call", directory: "/p", server: "http://srv", lang: "en" })
  watch.forget("ses_d")
  check("a session the call followed to the end is forgotten, so it is not announced twice", !watch.entries().some((e) => e.id === "ses_d"))
  watch.record({ id: "ses_e", title: "x", directory: "/p", server: "http://srv", lang: "en" })
  clock += GRACE_MS + 1
  active = null
  await watch.tick()
  check("a server that does not say what runs: no guess", told.length === 3)
  writeFileSync(file, "not json")
  check("a broken register is an empty one", watch.entries().length === 0)
  check("the words, in the call's language", sessionDoneLine("es", "Fix login") === "Ha terminado la sesión Fix login." && sessionDoneLine("en", "") === "A session I opened has finished." && sessionDoneLine("en-US", "A\nB") === "The session A B has finished.")
  check("the watcher runs on its own interval", WATCH_MS >= 5000)
  watch.stop()
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)

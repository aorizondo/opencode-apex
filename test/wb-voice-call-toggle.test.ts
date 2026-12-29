/**
 * `call.toggle` (2.4.32, core/wb-voice-call-rpc.ts): the keyboard shortcut starts a call for the last active session or hangs the
 * running one up; no window is needed. Fake daemon, fake sessions, fake clock. Also: which session counts as the last active one,
 * a call with no session at all, a call without a window outliving 15 s and still ended (daemon, upper bound), and a window
 * seeing a call it did not start.
 * Run: bun test/wb-voice-call-toggle.test.ts
 */
import { readFileSync } from "node:fs"
import { MAX_CALL_MS } from "../daemon/call"
import { createCallHandlers, HEADLESS_MAX_MS, WINDOW_GONE_MS, type SessionPort } from "../core/wb-voice-call-rpc"
import { createButler, lastActiveSession, type Butler } from "../core/voice-call-butler"
import type { CallDaemonPort } from "../core/voice-call-client"
import type { CallSnapshot } from "../core/voice/call"
import { endedUnlessActive, inCall, snapshotOf } from "../gui/call-model"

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

function rig(options: { last?: { sessionID: string; directory: string; title: string } | null; butler?: boolean; resolveFails?: boolean; startDelay?: number } = {}) {
  let clock = 0
  const posts: Array<{ action: string; body: Record<string, unknown> }> = []
  let phase: CallSnapshot["phase"] = "connecting"
  let extra: Partial<CallSnapshot> = {}
  let started = 0
  let release: (() => void) | undefined
  const origins: Array<{ sessionID: string; directory: string }> = []
  const changed: string[] = []
  const daemon: CallDaemonPort = {
    async post(action, body) {
      posts.push({ action, body })
      if (action === "start") {
        started++
        // A start that takes a moment: lets a second press arrive while the first one is still starting.
        if (options.startDelay) await new Promise<void>((done) => (release = done))
        return { ok: true } as never
      }
      if (action === "state") return { snapshot: snap(phase, extra), delegations: [] } as never
      if (action === "stop") {
        phase = "ended"
        return { ok: true } as never
      }
      return { ok: true } as never
    },
  }
  const session: SessionPort = { prompt: async () => true, messages: async () => ({ data: [] }) }
  const butler = { turn: async () => null, resume: async () => null, done() {}, asks: async () => null, close() {} } as Butler
  const handlers = createCallHandlers({
    config: () => ({ enabled: true, call: { enabled: true, model: "openai/m" } }) as never,
    daemon,
    session,
    resolve: () => (options.resolveFails ? { ok: false, code: "no-model", error: "openai/m is not declared in the OpenCode config" } : { ok: true, target: { ref: "openai/m", name: "M", protocol: "openai-realtime", model: "m", url: "ws://h/v1", authorization: "Bearer X" } }),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
      await new Promise((r) => setTimeout(r, 0))
    },
    lastSession: async () => (options.last === undefined ? { sessionID: "ses_last", directory: "/proj", title: "Last one" } : options.last),
    butlerOn: () => options.butler === true,
    ...(options.butler ? { butler: (origin: { sessionID: string; directory: string }) => (origins.push(origin), butler) } : {}),
    changed: () => void changed.push("changed"),
    shared: {},
  })
  return {
    handlers,
    posts,
    origins,
    changed,
    started: () => started,
    release: () => release?.(),
    setPhase: (p: CallSnapshot["phase"], e: Partial<CallSnapshot> = {}) => {
      phase = p
      extra = e
    },
    advance: (ms: number) => void (clock += ms),
  }
}
type Rig = ReturnType<typeof rig>
const call = (r: Rig, m: string, input: unknown = {}) => r.handlers[m]!(input as never) as Promise<Record<string, unknown>>
const settle = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 1))
}
const wait = (r: Rig, ms: number) => (async () => {
  // The pump's fake sleep advances the clock 500 ms a step and this adds 500 more: 1 s per round.
  for (let left = ms; left > 0; left -= 1000) {
    r.advance(500)
    await new Promise((x) => setTimeout(x, 1))
  }
})()

console.log("toggle: start and stop")
{
  const r = rig()
  r.setPhase("listening")
  const first = await call(r, "call.toggle", { lang: "es" })
  check("no call running: it starts one for the last active session", first.ok === true && first.action === "started" && first.sessionID === "ses_last" && first.title === "Last one", first)
  check("the daemon is spawned for it, with the language", r.posts[0]!.action === "start" && r.posts[0]!.body.lang === "es")
  check("windows are told (call.changed)", r.changed.length === 1)
  const st = await call(r, "call.state")
  check("the state is the call of that session", st.active === true && st.sessionID === "ses_last")
  const second = await call(r, "call.toggle", {})
  check("a call running: the next press hangs it up", second.ok === true && second.action === "stopped" && r.posts.some((p) => p.action === "stop"), second)
  check("and the state says ended, not the last live phase", ((await call(r, "call.state")).snapshot as CallSnapshot).phase === "ended")
  const third = await call(r, "call.toggle", {})
  check("another press after that starts a new one", third.ok === true && third.action === "started" && r.started() === 2, third)
  await call(r, "call.stop")
}

console.log("toggle: two quick presses and a press while connecting")
{
  const r = rig({ startDelay: 1 })
  const a = call(r, "call.toggle", {})
  await settle()
  const b = await call(r, "call.toggle", {})
  check("a press while the first is still starting does nothing: not a second call, not a hang-up", b.code === "starting" && r.started() === 1 && !r.posts.some((p) => p.action === "stop"), b)
  r.release()
  r.setPhase("listening")
  check("the first press goes on and the call is up", (await a).action === "started" && r.started() === 1)
  await call(r, "call.stop")
  // A press while the call is connecting (it exists, no state yet) hangs it up.
  const c = rig()
  const first = call(c, "call.toggle", {})
  await settle()
  const press = await call(c, "call.toggle", {})
  check("a press while connecting hangs the call up", press.action === "stopped" && c.posts.some((p) => p.action === "stop") && c.started() === 1, press)
  check("and the press that was waiting for it to connect ends without an error", (await first).ok === true)
}

console.log("toggle: errors the person must hear about")
{
  const bad = rig({ resolveFails: true })
  const reply = await call(bad, "call.toggle", {})
  check("a voice model that is not set up: the readable error, the daemon is not asked", reply.code === "no-model" && String(reply.error).includes("not declared") && bad.posts.length === 0, reply)
  const off = rig()
  off.setPhase("ended", { error: "Could not connect to the voice server (is it running? is it busy?).", errorCode: "connect" })
  const down = await call(off, "call.toggle", {})
  check("a voice server that is off: the connection error comes back from the toggle itself", down.code === "connect" && String(down.error).includes("Could not connect"), down)
  const disabled = createCallHandlers({ config: () => ({ enabled: false, call: { enabled: false, model: "x" } }) as never, daemon: { post: async () => null } as never, session: {} as never, resolve: () => ({ ok: false, code: "x", error: "x" }), now: () => 0, sleep: async () => {} })
  check("voice off: refused with a clear text", ((await disabled["call.toggle"]!({} as never)) as { code: string }).code === "off")
}

console.log("which session")
{
  const list = { data: [
    { id: "ses_old", title: "Old", time: { updated: 1000 }, location: { directory: "/a" } },
    { id: "ses_new", title: "New", time: { updated: 5000 }, location: { directory: "/b" } },
    { id: "ses_kid", parentID: "ses_new", title: "Child", time: { updated: 9000 }, location: { directory: "/b" } },
    { id: "ses_arch", title: "Archived", time: { updated: 8000, archived: 8001 }, location: { directory: "/c" } },
    { id: "ses_call", title: "apex · call", metadata: { apexCall: true }, time: { updated: 9500 }, location: { directory: "/h" } },
    { id: "ses_adv", title: "advisor", metadata: { apexAdvisorFor: "x" }, time: { updated: 9600 }, location: { directory: "/h" } },
  ] }
  const last = lastActiveSession(list)
  check("the most recently used root session: not a child, not archived, not apex's hidden ones", last?.sessionID === "ses_new" && last.directory === "/b" && last.title === "New", last)
  check("none at all: null", lastActiveSession({ data: [list.data[2], list.data[3]] }) === null && lastActiveSession(null) === null)
  check("times as ISO strings work too", lastActiveSession({ data: [{ id: "a", time: { updated: "2026-12-01T00:00:00Z" } }, { id: "b", time: { updated: "2026-12-02T00:00:00Z" } }] })?.sessionID === "b")
}

console.log("no session at all")
{
  const withButler = rig({ last: null, butler: true })
  withButler.setPhase("listening")
  const reply = await call(withButler, "call.toggle", {})
  check("with a butler the call starts anyway, no session id in the reply", reply.ok === true && reply.action === "started" && !("sessionID" in reply), reply)
  check("the butler opens with no origin session", withButler.origins.length === 1 && withButler.origins[0]!.sessionID === "")
  check("the state carries an empty session", (await call(withButler, "call.state")).sessionID === "")
  await call(withButler, "call.stop")
  const without = rig({ last: null, butler: false })
  const refused = await call(without, "call.toggle", {})
  check("without a butler and without a session: a clear error, nothing started", refused.code === "no-session" && /no session/i.test(String(refused.error)) && without.posts.length === 0, refused)
  // The butler itself with no origin: it reads nothing about it and the opening says so.
  const asked: string[] = []
  let infoCalls = 0
  const butler = createButler({
    server: {
      open: async () => "ses_butler",
      prompt: async (_s: string, text: string) => (asked.push(text), true),
      messages: async () => ({ data: [{ type: "user", text: asked.at(-1), time: { created: 1 } }, { type: "assistant", time: { created: 2 }, content: [{ type: "text", text: '{"say":""}' }] }, { type: "idle", time: { created: 3 } }] }),
      info: async () => (infoCalls++, null),
      sessions: async () => ["ses_x | Some | /x"],
      projects: async () => ["proj | /p"],
      active: async () => new Set<string>(),
      remove: async () => {},
    } as never,
    now: Date.now,
    sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 2))),
  }, { sessionID: "", directory: "" }, "en")
  const turn = await butler.turn("send it to the other one", "", true).catch(() => null)
  butler.close()
  check("the opening says there is no default session and still lists sessions and projects", asked[0]!.includes("no session open") && asked[0]!.includes("ses_x | Some | /x") && asked[0]!.includes("proj | /p") && !/^session: /m.test(asked[0]!), asked[0])
  check("nothing was read about an origin session", infoCalls === 0)
  void turn
}

console.log("a call without a window")
{
  const r = rig()
  r.setPhase("listening")
  await call(r, "call.toggle", {})
  // Nobody asks for `call.state` for far longer than WINDOW_GONE_MS.
  await wait(r, WINDOW_GONE_MS * 3)
  check("it is not hung up for lack of a window", !r.posts.some((p) => p.action === "stop"), r.posts.filter((p) => p.action === "stop").length)
  check("the pump keeps reading the daemon", r.posts.filter((p) => p.action === "state").length > 20)
  // The daemon ends it (silence, long work, its own bound): the call is over and the store lets go.
  r.setPhase("ended", { error: "The call ended because nobody was talking.", errorCode: "silence" })
  await wait(r, 2000)
  const after = await call(r, "call.state")
  check("silence at the daemon ends it: the plugin shows it ended", after.active === false && (after.snapshot as CallSnapshot).errorCode === "silence", after)
  // A window-started call still hangs up when its window is gone (unchanged).
  const w = rig()
  w.setPhase("listening")
  await call(w, "call.start", { sessionID: "ses_1", directory: "/p", lang: "es" })
  await wait(w, WINDOW_GONE_MS + 2000)
  check("a call a window started still hangs up when nobody polls", w.posts.some((p) => p.action === "stop"))
  // The upper bound, for a daemon that never ends it.
  const cap = rig()
  cap.setPhase("listening")
  await call(cap, "call.toggle", {})
  await wait(cap, HEADLESS_MAX_MS - 60_000)
  check("before the bound it runs", !cap.posts.some((p) => p.action === "stop"))
  await wait(cap, 120_000)
  check("at the bound the plugin hangs it up itself", cap.posts.some((p) => p.action === "stop"))
  check("the bound sits above the daemon's own MAX_CALL_MS, which is armed whatever silenceSeconds and workMinutes say", HEADLESS_MAX_MS > MAX_CALL_MS && MAX_CALL_MS <= 60 * 60_000 && /\}, MAX_CALL_MS\)/.test(readFileSync(new URL("../daemon/call.ts", import.meta.url), "utf8")))
  check("the silence check is skipped only when silenceSeconds is 0 (the daemon's bound still applies)", /if \(silenceMs === 0\) return\n/.test(readFileSync(new URL("../daemon/call.ts", import.meta.url), "utf8")))
}

console.log("a window sees a call it did not start")
{
  const r = rig()
  r.setPhase("listening")
  await call(r, "call.toggle", {})
  // What gui/call.ts `adopt()` reads when a window opens or hears `call.changed`.
  const out = await call(r, "call.state")
  const adopted = snapshotOf(out)
  check("the window's own reading of the state sees a live call with its controls", !!adopted && inCall(adopted) && out.active === true && endedUnlessActive(out, adopted)?.phase === "listening", out)
  await call(r, "call.mute", { muted: true })
  check("mute works for it", r.posts.some((p) => p.action === "mute" && p.body.muted === true))
  const source = readFileSync(new URL("../gui/call.ts", import.meta.url), "utf8")
  check("the window listens to call.changed instead of polling while idle", /onServerEvents\(Server, "rpc\.apex-ui\.call\.changed"\)\.Connect/.test(source) && !/setInterval/.test(source))
  check("an adopted call draws on every session", /!anywhere/.test(source) && /anywhere = true/.test(source))
  const contract = readFileSync(new URL("../rpc-ui.ts", import.meta.url), "utf8")
  check("the contract declares call.toggle and call.changed", contract.includes('"call.toggle"') && contract.includes('"call.changed"'))
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

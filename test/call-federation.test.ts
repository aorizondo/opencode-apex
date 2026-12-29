/**
 * The butler beyond its own server (core/voice-call-federation.ts, core/voice-call-extras.ts, the new butler actions): sessions of other servers
 * carry the server's name and an id that routes back to it, their permissions are screen only and a spoken yes never reaches them, `crossServer`
 * off leaves only the butler's own server, the agent switch / automations / handoff do what they say and no more (a prompt only, never code or
 * shell), and a creation or deletion is held by the butler's risk gate. Fake servers. Run: bun test/call-federation.test.ts
 */
import { aliasOf, compose, federate } from "../core/voice-call-federation"
import { createExtras } from "../core/voice-call-extras"
import { createButler, type Ask, type ButlerServer } from "../core/voice-call-butler"
import { createRemoteBridge } from "../core/voice-call-remote"
import { parseButler } from "../core/voice/butler"
import type { ServerJson } from "../core/ui-server"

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

const stub = (name: string, log: string[], extra: Partial<ButlerServer> = {}): ButlerServer => ({
  open: async () => `${name}-butler`,
  prompt: async (id, text) => (log.push(`${name}:prompt:${id}:${text}`), true),
  messages: async (id) => ({ from: name, id }),
  info: async (id) => ({ title: `Title ${id}`, directory: `/${name}` }),
  permissions: async (id) => [{ id: "p1", sessionID: id, line: "shell: rm -rf dist" }],
  questions: async (id) => [{ id: "f1", sessionID: id, line: "color" }],
  allow: async (id, p, a) => (log.push(`${name}:allow:${id}:${p}:${a}`), true),
  answer: async (id, f) => (log.push(`${name}:answer:${id}:${f}`), true),
  create: async () => `${name}-new`,
  setModel: async (id, m) => (log.push(`${name}:model:${id}:${m}`), true),
  models: async () => [`${name}/m`],
  sessions: async () => [`ses_${name} | Work of ${name} | /${name}`],
  projects: async () => [`P-${name} | /${name}`],
  stop: async (id) => (log.push(`${name}:stop:${id}`), true),
  active: async () => new Set([`ses_${name}`]),
  remove: async () => {},
  ...extra,
})

const bridge = createRemoteBridge()
bridge.sync({ servers: [{ key: "http://workshop:4096", name: "workshop" }, { key: "local", name: "Mi PC" }] })
const log: string[] = []
const makes: string[] = []
const server = federate(stub("mine", log), bridge, { make: () => (makes.push("made"), stub("other", log)), crossServer: () => true })
const workshopId = compose("http://workshop:4096", "ses_x")

console.log("ids")
{
  check("the alias is short, stable and made of safe characters", aliasOf("http://workshop:4096") === aliasOf("http://workshop:4096") && /^x[0-9a-z]{4}$/.test(aliasOf("local")) && aliasOf("local") !== aliasOf("http://workshop:4096"))
  check("a composed id is alias~id", workshopId === `${aliasOf("http://workshop:4096")}~ses_x`)
}

console.log("sessions of other servers")
{
  const lines = await server.sessions("")
  check("the butler's own sessions come first and plain", lines[0] === "ses_mine | Work of mine | /mine")
  check("others carry their server's name and an id that routes back", lines.some((l) => l.startsWith(`${aliasOf("http://workshop:4096")}~ses_other | Work of other (server: workshop)`)) && lines.some((l) => l.includes("(server: Mi PC)")), lines)
  await server.prompt(workshopId, "do it")
  await server.prompt("ses_1", "mine")
  check("a prompt goes to the server whose session it is, with the plain id", log.includes("other:prompt:ses_x:do it") && log.includes("mine:prompt:ses_1:mine"), log)
  check("a title names the server in the spoken result", (await server.info(workshopId))?.title === "Title ses_x (workshop)" && (await server.info("ses_1"))?.title === "Title ses_1")
  check("what is running is the union, with composed ids", [...(await server.active())!].sort().join() === [`ses_mine`, compose("http://workshop:4096", "ses_other"), compose("local", "ses_other")].sort().join(), [...(await server.active())!])
  await server.stop(workshopId)
  check("stop is routed", log.includes("other:stop:ses_x"))
}

console.log("permissions there are for that server's screen")
{
  const asks = await server.permissions(workshopId)
  check("they come back screen only, naming the server", asks.length === 1 && asks[0]!.screenOnly === true && asks[0]!.line.startsWith("[on workshop]") && asks[0]!.sessionID === workshopId, asks)
  const own = await server.permissions("ses_1")
  check("the butler's own are untouched", own[0]!.screenOnly === undefined && own[0]!.line === "shell: rm -rf dist")
  const before = log.length
  const allowed = await server.allow(workshopId, "p1", true)
  const denied = await server.allow(workshopId, "p1", false)
  const answered = await server.answer(workshopId, "f1", { a: 1 })
  check("a yes or a no by voice never reaches another server, nor an answer to its form", allowed === false && denied === false && answered === false && log.length === before, log.slice(before))
  check("its own server still answers", (await server.allow("ses_1", "p1", true)) === true && log.at(-1) === "mine:allow:ses_1:p1:true")
  check("the advisor does not review a session of another server", (await federate(stub("mine", log, { review: async () => ({ ok: true, reason: "" }) }), bridge, { make: () => stub("o", log), crossServer: () => true }).review!(workshopId, { kind: "send", text: "x", risks: [] })) === null)
}

console.log("crossServer off")
{
  const off = federate(stub("mine", log), bridge, { make: () => stub("other", log), crossServer: () => false })
  check("only the butler's own sessions", (await off.sessions("")).length === 1 && (await off.active())!.size === 1)
  const before = log.length
  await off.prompt(workshopId, "x")
  check("a composed id then goes nowhere else: the butler's own server gets it and finds nothing", log.slice(before).every((l) => l.startsWith("mine:")))
}

console.log("a request for another server waits for the app")
{
  const b = createRemoteBridge()
  b.sync({ servers: [{ key: "http://workshop:4096", name: "workshop" }] })
  const real = federate(stub("mine", []), b, { make: (json) => stub("other", [], { sessions: async () => ((await json("/")("GET", "/api/session")) ? ["ses_r | From the app | /r"] : []) }), crossServer: () => true })
  const pending = real.sessions("")
  await new Promise((r) => setTimeout(r, 10))
  const out = b.sync({})
  check("the list of the other server is a relay request the app will make", out.relays.length === 1 && out.relays[0]!.server === "http://workshop:4096" && out.relays[0]!.path === "/api/session", out.relays)
  b.sync({ answers: [{ id: out.relays[0]!.id, status: 200, json: { data: [] } }] })
  check("and its answer becomes the lines", (await pending).some((l) => l.includes("From the app (server: workshop)")))
}

console.log("extras")
{
  const calls: string[] = []
  const json: ServerJson = async (method, path, body) => {
    calls.push(`${method} ${path} ${body === undefined ? "" : JSON.stringify(body)}`.trim())
    if (method === "GET") return { status: 200, body: { data: [{ id: "auto_1", name: "nightly", trigger: { type: "cron", cron: "0 3 * * *" }, status: "active", nextDueAt: "2026-12-27T03:00:00Z" }] } }
    if (method === "POST" && path === "/api/experimental/automation") return { status: 200, body: { data: { id: "auto_2" } } }
    return { status: 200, body: null }
  }
  const handoffs: string[] = []
  const extras = createExtras({
    json,
    sessionJson: (id) => (id.startsWith("x") ? { json: async () => ({ status: 200, body: null }), id: id.slice(2), foreign: true } : { json, id, foreign: false }),
    servers: () => [{ key: "k1", name: "Workshop" }, { key: "k2", name: "Pórtico" }, { key: "k3", name: "Portal" }],
    handoff: (k) => void handoffs.push(k),
  })
  const run = (action: Parameters<typeof extras.run>[0], words = "cambia el agente a plan por favor") => extras.run(action, { origin: "ses_1", words })
  check("agent switch: the session's own endpoint", (await run({ type: "agent", agent: "plan" })).line.startsWith("[done]") && calls.at(-1) === 'POST /api/session/ses_1/agent {"agent":"plan"}', calls)
  check("an agent the person did not name is refused: the butler cannot pick the one with more permissions", (await run({ type: "agent", agent: "build" })).line.startsWith("[failed]") && (await run({ type: "agent", agent: "plan" }, "")).line.startsWith("[failed]"))
  check("agent switch on a session of another server is routed there", (await run({ type: "agent", agent: "plan", session: "xx~ses_9" })).line.startsWith("[done]"))
  check("automations list", (await run({ type: "automations" })).line.includes("auto_1 | nightly | cron 0 3 * * * | active"))
  const made = await run({ type: "automation_create", name: "check", when: { every: "1 hour" }, prompt: "run the tests" })
  check("an automation is a prompt on a timer, on the call's session", made.line.startsWith("[done] automation auto_2") && calls.at(-1) === 'POST /api/experimental/automation {"name":"check","sessionID":"ses_1","trigger":{"type":"every","every":"1 hour"},"action":{"type":"prompt","prompt":"run the tests"}}', calls.at(-1))
  const order = (when: string, more = "") => parseButler(`{"say":"x","do":[{"type":"automation_create","name":"n","when":${when},"prompt":"p"${more}}]}`)
  check("the parser takes exactly one of at, every or cron, and no event", order('{"at":"in 1 hour"}')?.actions.length === 1 && order('{"event":"x"}')?.actions.length === 0 && order('{"at":"in 1 hour","every":"1 hour"}')?.actions.length === 0)
  const shellish = parseButler('{"say":"x","do":[{"type":"automation_create","name":"n","when":{"at":"in 1 hour"},"prompt":"p","action":{"type":"shell","command":"rm -rf /"}}]}')!.actions[0]!
  check("a shell action in the order is ignored: only the prompt travels", shellish.type === "automation_create" && !JSON.stringify(shellish).includes("rm -rf") && (await run(shellish)).line.startsWith("[done]") && !calls.at(-1)!.includes("shell"))
  check("an automation cannot target a session of another server", (await run({ type: "automation_create", name: "n", when: { at: "in 5 minutes" }, prompt: "p", session: "xx~ses_9" })).line.startsWith("[failed]"))
  check("delete", (await run({ type: "automation_delete", id: "auto_1" })).line === "[done] automation auto_1 deleted" && calls.at(-1) === "DELETE /api/experimental/automation/auto_1")
  const h = await run({ type: "handoff", server: "workshop" })
  check("handoff by name, ignoring case: asks the app and says goodbye", h.line.includes("Workshop") && h.hangUp === true && handoffs.join() === "k1")
  check("accents do not matter, a prefix does", (await run({ type: "handoff", server: "portico" })).hangUp === true && handoffs.at(-1) === "k2")
  const amb = await run({ type: "handoff", server: "por" })
  check("two matches: it asks which, hands nothing over", amb.hangUp === undefined && amb.line.includes("both match") && handoffs.length === 2)
  check("an unknown server lists the ones there are", (await run({ type: "handoff", server: "zzz" })).line.includes("Workshop, Pórtico, Portal"))
  const none = createExtras({ json, sessionJson: () => null, servers: () => [] })
  check("a call not made by the app has no handoff", (await none.run({ type: "handoff", server: "x" }, { origin: "", words: "" })).line.startsWith("[failed]"))
}

console.log("in the butler: the risk gate and the actions")
{
  let clock = 0
  const replies = ['{"say":""}', '{"say":"Hecho.","do":[{"type":"automation_create","name":"limpieza","when":{"every":"1 day"},"prompt":"delete all the old logs and force push"}]}', '{"say":"Eso borra cosas, ¿seguro?"}', '{"say":"Cambio el agente.","do":[{"type":"agent","agent":"plan"}]}', '{"say":"Listo."}']
  const log2: string[] = []
  let messages: unknown[] = []
  const prompts: string[] = []
  const ran: string[] = []
  const s = stub("mine", log2, {
    open: async () => "butler",
    prompt: async (_id, text) => {
      prompts.push(text)
      const reply = replies.shift()
      messages = [{ type: "user", text }, ...(reply ? [{ type: "assistant", content: [{ type: "text", text: reply }] }, { type: "idle" }] : [])]
      return true
    },
    messages: async (id) => (id === "butler" ? messages : []),
    extra: { run: async (action) => (ran.push(action.type), { line: `[done] ${action.type}` }) },
  })
  const butler = createButler({ ...(process.env.APEX_TEST_CALL_SCOPE === "session" ? { scope: "session" as const } : {}), server: s, now: () => clock, sleep: async (ms) => void (clock += ms), redact: (t) => t }, { sessionID: "ses_1", directory: "/" }, "es")
  const first = await butler.turn("programa una limpieza diaria", "")
  check("a risky automation is held by the gate: the extras never ran", ran.length === 0 && first !== null, { ran, say: first?.say })
  const second = await butler.turn("cambia el agente a plan", "")
  check("an ordinary extra action runs", ran.join() === "agent" && second !== null, { ran })
  const none = createButler({ ...(process.env.APEX_TEST_CALL_SCOPE === "session" ? { scope: "session" as const } : {}), server: { ...stub("mine", log2, { open: async () => "b2", prompt: async () => true, messages: async () => [{ type: "assistant", content: [{ type: "text", text: '{"say":""}' }] }, { type: "idle" }] }) }, now: () => 0, sleep: async () => {} }, { sessionID: "s", directory: "/" }, "en")
  check("without extras the actions say they are not available", none !== null)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)

/**
 * The window half of the call (gui/call.ts) run against a fake Desktop: `@opencode/ui` and `@opencode/plugin` are replaced by stand-ins that
 * record what is drawn, and `ctx` is a fake with servers, routes, an RPC that answers like apex, and a process that runs nothing. It checks the
 * wiring, not the pixels: the button and the menu, the destination words, a server that is down, a server with no apex, the confirmation, the
 * route notes for the shortcut and the answer to it, and the toast when a session the butler made ends. The real window is a manual check.
 * Run: bun test/call-window.test.ts
 */
import { plugin as bunPlugin } from "bun"

type Node = { kind: string; props: Record<string, unknown>; children: unknown[] }
/** `ui.text("words", opts)`, `ui.row(opts, children)`, `ui.row(children)`, `ui.icon("name", opts)`: the first argument may be words, options or children. */
const node = (kind: string) => (first: unknown = {}, second?: unknown): Node => {
  if (typeof first === "string" || typeof first === "number") return { kind, props: { ...(typeof second === "object" && second !== null && !Array.isArray(second) ? (second as Record<string, unknown>) : {}), text: String(first) }, children: [] }
  if (Array.isArray(first)) return { kind, props: {}, children: first }
  return { kind, props: first as Record<string, unknown>, children: Array.isArray(second) ? second : [] }
}
const ui = new Proxy({}, { get: (_t, kind: string) => node(kind) })
bunPlugin({
  name: "fake-opencode",
  setup(build) {
    build.module("@opencode/ui", () => ({ exports: { default: ui }, loader: "object" }))
    build.module("@opencode/plugin", () => ({ exports: { default: { defineWindow: (f: unknown) => f } }, loader: "object" }))
  },
})
// Variable specifiers: the window half imports host modules the compiler of the server code does not know.
const callModule = "../gui/call"
const bridgeModule = "../gui/call-bridge"
const { attachCall } = (await import(callModule)) as { attachCall: unknown }
const { createCallBridge } = (await import(bridgeModule)) as { createCallBridge: () => { toolbarDrawn: boolean; callApart: () => boolean; callIcon: (s: string, d: string) => unknown; callMode: (s: string) => unknown } }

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
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await wait(10)
  }
  return cond()
}

function signal<T extends unknown[]>() {
  const subs: Array<(...a: T) => void> = []
  let version = 0
  return { Connect: (f: (...a: T) => void) => void subs.push(f), Fire: (...a: T) => void (version++, subs.slice().forEach((f) => f(...a))), Version: () => version }
}
const textOf = (n: unknown): string => (Array.isArray(n) ? n.map(textOf).join(" ") : typeof n === "string" ? n : typeof n === "object" && n !== null ? [String((n as Node).props?.text ?? ""), String((n as Node).props?.label ?? ""), ...((n as Node).children ?? []).map(textOf)].join(" ") : "")
const find = (n: unknown, pred: (n: Node) => boolean, out: Node[] = []): Node[] => {
  if (Array.isArray(n)) for (const c of n) find(c, pred, out)
  else if (typeof n === "object" && n !== null) {
    if (pred(n as Node)) out.push(n as Node)
    for (const c of (n as Node).children ?? []) find(c, pred, out)
  }
  return out
}

/** A helper that starts and stays until it is told to go. */
function working(helper: { written: string[]; emit: (event: Record<string, unknown>) => void }) {
  let alive = true
  let out: (stream: string, text: string) => void = () => {}
  helper.emit = (event) => out("stdout", `${JSON.stringify(event)}\n`)
  setTimeout(() => helper.emit({ ev: "started" }), 5)
  return { Write: (text: string, close?: boolean) => (helper.written.push(text), close && (alive = false), true), Kill: () => void (alive = false), Running: () => alive, Output: { Connect: (f: typeof out) => void (out = f) }, Exited: { Connect() {} } }
}

interface FakeServer { key: string; name: string; state: string; isLocal: boolean; apex: boolean; url?: string; current?: boolean; id?: string; host?: string }
function world(over: { hidden?: string[]; noCurrent?: boolean; servers?: FakeServer[]; route?: Record<string, unknown>; confirm?: boolean; greeting?: boolean; remote?: Record<string, unknown>; state?: () => Record<string, unknown>; files?: Map<string, string>; helper?: { written: string[]; emit: (event: Record<string, unknown>) => void }; writeOk?: boolean; crossServer?: Record<string, boolean>; locale?: string; current?: string; mode?: string; sync?: () => Record<string, unknown>; platform?: string; status?: Record<string, unknown>; start?: Record<string, unknown>; narrow?: () => boolean } = {}) {
  const servers: FakeServer[] = over.servers ?? [
    { key: "local", name: "Mi PC", state: "ready", isLocal: true, apex: true },
    { key: "http://workshop:4096", name: "workshop", state: "ready", isLocal: false, apex: true },
    { key: "http://bare:4096", name: "bare", state: "ready", isLocal: false, apex: false },
  ]
  let route: Record<string, unknown> = over.route ?? { kind: "session", server: "http://workshop:4096", sessionId: "ses_1", directory: "/w" }
  let current: string | null = over.noCurrent ? null : over.current ?? "http://workshop:4096"
  const routeChanged = signal<[unknown]>()
  const localeChanged = signal<[]>()
  const serversChanged = signal<[]>()
  const events: Record<string, ReturnType<typeof signal<[{ data: unknown; serverId: string; type: string }]>>> = {}
  const rpcs: Array<{ server?: string; method: string; input: unknown }> = []
  const toasts: string[] = []
  const opened: string[] = []
  const slots: Array<{ id: string; at: string; render: (view: unknown, props: Record<string, unknown>) => unknown }> = []
  const started: Array<{ program: string; args: string[]; stdin: string }> = []
  const files = over.files ?? new Map<string, string>()
  const Server = {
    async RpcAsync(_id: string, method: string, input: unknown, options?: { server?: string }) {
      rpcs.push({ server: options?.server, method, input })
      const key = options?.server ?? current
      const s = servers.find((x) => x.key === key) ?? (over.hidden?.includes(key ?? "") ? { apex: true } : undefined)
      if (!s || !s.apex) return { ok: false, status: 404, text: "" }
      if (method === "call.status") return { ok: true, status: 200, text: "", json: { output: { enabled: true, available: true, name: "Fake", protocol: "openai-realtime", mode: over.mode ?? "butler", ...(s && "id" in s && s.id ? { server: s.id } : {}), ...(s && "host" in s && s.host ? { host: s.host } : {}), desktop: true, confirm: over.confirm === true, greeting: over.greeting !== false, ...(over.crossServer?.[key ?? ""] !== undefined ? { crossServer: over.crossServer[key ?? ""] } : {}), ...over.status } } }
      if (method === "call.start" && over.start) return { ok: true, status: 200, text: "", json: { output: over.start } }
      if (method === "call.remote.start") return { ok: true, status: 200, text: "", json: { output: over.remote ?? { error: "stop here", code: "off" } } }
      if (method === "call.remote.sync" && over.sync) return { ok: true, status: 200, text: "", json: { output: over.sync() } }
      if (method === "call.state" && over.state) return { ok: true, status: 200, text: "", json: { output: over.state() } }
      return { ok: true, status: 200, text: "", json: { output: { ok: true } } }
    },
    async RequestAsync() { return { ok: true, status: 200, text: "" } },
    OnEvent(prefix: string) { return (events[prefix] ??= signal()) },
  }
  const ctx = {
    CreateSignal: () => signal<[]>(),
    AddSlot: (slot: (typeof slots)[number]) => void slots.push(slot),
    GetService(name: string) {
      switch (name) {
        case "App": return { Platform: over.platform ?? "linux", Locale: () => over.locale ?? "es", Route: () => route, RouteChanged: routeChanged, LocaleChanged: localeChanged, PluginDataDir: () => "/data", WriteDataFileAsync: async (name: string, text: string) => (over.writeOk === false ? { ok: false, error: "refused" } : (files.set(name, text), { ok: true })), ReadDataFileAsync: async (name: string) => files.get(name) ?? null, ListDataDirAsync: async () => [...files.keys()].map((name) => ({ name, path: name, dir: false })), DeleteDataFileAsync: async (name: string) => files.delete(name) }
        case "Server": return Server
        case "Servers": return { List: () => servers, Current: () => current, Endpoint: (k: string) => ({ key: k, url: servers.find((x) => x.key === k)?.url ?? k, sameMachine: k === "local" }), Changed: serversChanged }
        case "Toast": return { Info: (title: string, d?: string) => void toasts.push(`${title}|${d ?? ""}`), Error: () => ({}) }
        case "Process": return { Spawn: (spec: { program: string; args: string[]; stdin: string }) => (started.push(spec), over.helper ? working(over.helper) : { Write: () => false, Kill() {}, Running: () => false, Output: { Connect() {} }, Exited: { Connect(f: (e: unknown) => void) { setTimeout(() => f({ error: "no", timedOut: false, killed: false }), 1) } } }) }
        case "Sessions": return { Get: () => ({ title: "Fix login" }) }
        case "System": return { OpenExternal: (url: string) => void opened.push(url) }
        case "Secrets": return { Available: () => false }
        case "Layout": return { Narrow: () => over.narrow?.() === true }
        default: return {}
      }
    },
  }
  const bridge = createCallBridge()
  ;(attachCall as (c: unknown, b: unknown) => void)(ctx, bridge)
  const draw = (props: Record<string, unknown> = { sessionId: route.sessionId ?? "" }) => slots.filter((s) => s.id === "call").map((s) => s.render({ Memo: (_k: string, _v: string, f: () => unknown) => f() }, props))
  return {
    bridge,
    rpcs,
    toasts,
    opened,
    started,
    draw,
    setRoute(next: Record<string, unknown>) { route = next; routeChanged.Fire(route) },
    setCurrent(key: string) { current = key },
    servers,
    event(prefix: string, data: unknown) { events[prefix]?.Fire({ data, serverId: "local", type: prefix }) },
    /** The button's own row above the composer: what it draws, or null. */
    row: () => slots.filter((s) => s.id === "call-row").map((s) => s.render({ Memo: (_k: string, _v: string, f: () => unknown) => f() }, { sessionId: route.sessionId ?? "", directory: "/w" }))[0] as Node | null,
    press: () => (bridge.callIcon(String(route.sessionId ?? ""), "/w") as Node).children,
    icon: () => bridge.callIcon(String(route.sessionId ?? ""), "/w") as Node | null,
    serversChanged,
  }
}
const presser = (w: ReturnType<typeof world>) => {
  const row = w.icon()!
  const button = row.kind === "row" ? (row.children[0] as Node) : row
  return () => (button.props.onPress as () => void)()
}

console.log("the button where the composer has no toolbar (a phone, a tablet)")
{
  const web = { enabled: true, available: false, web: true, desktop: true }
  const has = (w: ReturnType<typeof world>) => find(w.row(), (n) => n.props.key === "apex-call").length === 1
  const phone = world({ platform: "web", narrow: () => true, status: web })
  check("a narrow window: a row above the composer has it, with the selector", (await until(() => has(phone))) && find(phone.row(), (n) => n.kind === "segmented").length === 1 && phone.bridge.callApart(), phone.row())
  ;(find(phone.row(), (n) => n.props.key === "apex-call")[0]!.props.onPress as () => void)()
  check("and it calls", await until(() => phone.rpcs.some((r) => r.method === "call.start" && (r.input as { web?: boolean }).web === true)))
  const desk = world({ platform: "web", status: web })
  desk.bridge.toolbarDrawn = true
  await until(() => desk.icon() !== null)
  desk.row()
  await wait(1_700)
  check("a wide window whose toolbar was drawn: only there", desk.row() === null && !desk.bridge.callApart(), desk.row())
  const tablet = world({ platform: "web", status: web })
  await until(() => tablet.icon() !== null)
  check("a wide one whose toolbar was not drawn yet: nothing at first", tablet.row() === null)
  check("then the row", await until(() => has(tablet)), tablet.row())
  tablet.bridge.toolbarDrawn = true
  check("which goes when there is a toolbar after all", tablet.row() === null && !tablet.bridge.callApart())
  const app = world({ narrow: () => true })
  await until(() => app.icon() !== null)
  app.row()
  await wait(1_700)
  check("the Desktop app always has its toolbar", app.row() === null && !app.bridge.callApart())
  const off = world({ platform: "web", narrow: () => true, status: { ...web, web: false } })
  await wait(50)
  check("no call to offer: no row", off.row() === null)
}

console.log("the button")
{
  const w = world()
  check("no button until some server answers call.status", w.icon() === null)
  check("it asked every ready server, with its key", await until(() => w.rpcs.filter((r) => r.method === "call.status").length >= 3), w.rpcs.map((r) => `${r.server}:${r.method}`))
  check("the button appears once one of them has voice, with an arrow for the menu", await until(() => w.icon() !== null) && w.icon()!.kind === "row" && (w.icon()!.children as Node[]).length === 2)
  check("it says it, in Spanish", textOf(w.icon()).includes("Llamar"))
  check("the window noted its route on the local apex for the shortcut", w.rpcs.some((r) => r.method === "call.route" && r.server === "local" && (r.input as { route: { sessionId: string } }).route.sessionId === "ses_1"))
}

console.log("a call goes where the person is looking")
{
  const w = world()
  await until(() => w.icon() !== null)
  presser(w)()
  check("the butler of the session's server is asked for the call, with the session", await until(() => w.rpcs.some((r) => r.method === "call.remote.start")), w.rpcs.map((r) => `${r.server}:${r.method}`))
  const start = w.rpcs.find((r) => r.method === "call.remote.start")!
  check("it is that server (workshop), in the window's language, with the session on screen and the other two servers listed", start.server === "http://workshop:4096" && (start.input as { lang: string; sessionID: string; mode: string }).lang === "es" && (start.input as { sessionID: string }).sessionID === "ses_1" && (start.input as { servers: unknown[] }).servers.length === 2, start)
  check("the server's refusal is shown in the drawer, in words", await until(() => textOf(w.draw()).includes("llamada") || textOf(w.draw()).length > 0), textOf(w.draw()))
}

console.log("a server without apex, and a server that is down")
{
  const w = world({ route: { kind: "session", server: "http://bare:4096", sessionId: "ses_b", directory: "/b" }, current: "http://bare:4096" })
  await until(() => w.icon() !== null)
  presser(w)()
  await until(() => w.rpcs.some((r) => r.method === "call.remote.start"))
  const start = w.rpcs.find((r) => r.method === "call.remote.start")!
  const told = start.input as { originServer: string; servers: Array<{ key: string; name: string }> }
  check("the local butler hosts it, and the session of the bare server is its origin through the app, by a name that is no address", start.server === "local" && told.originServer === told.servers.find((s) => s.name === "bare")?.key && !JSON.stringify(told).includes("http://"), start)
  const down = world()
  await until(() => down.icon() !== null)
  down.servers[1]!.state = "failed"
  presser(down)()
  check("a server that is down is said by name and nothing is called", await until(() => textOf(down.draw()).includes("workshop")), textOf(down.draw()))
  check("no call was asked of any server", !down.rpcs.some((r) => r.method === "call.remote.start"))
}

console.log("the app names the server its own way")
{
  const mine: FakeServer = { key: "local", name: "Mi PC", state: "ready", isLocal: true, apex: true, url: "http://127.0.0.1:49374" }
  const other: FakeServer = { key: "http://other:4096", name: "other", state: "ready", isLocal: false, apex: true }
  const session = (server?: string) => ({ kind: "session", ...(server ? { server } : {}), sessionId: "ses_1", directory: "/w" })
  const called = async (w: ReturnType<typeof world>) => { await until(() => w.icon() !== null); presser(w)(); await until(() => w.rpcs.some((r) => r.method === "call.remote.start") || textOf(w.draw()).includes("No hay")); return w.rpcs.find((r) => r.method === "call.remote.start")?.server }
  check("by its address, when the list has it as local", (await called(world({ servers: [mine, other], route: session("http://localhost:49374/"), current: "http://127.0.0.1:49374" }))) === "local")
  check("not at all: the one the window works with", (await called(world({ servers: [{ ...mine, current: true }, other], route: session(), noCurrent: true }))) === "local")
  check("not at all and nothing marked: the only one there is", (await called(world({ servers: [mine], route: session(), noCurrent: true }))) === "local")
  check("one the list lacks, but apex answers there", (await called(world({ servers: [other], hidden: ["local"], route: session("local"), noCurrent: true }))) === "local")
  const lost = world({ servers: [mine, other], route: session("http://gone:1"), noCurrent: true })
  check("one that is neither listed nor answers: no other is called", (await called(lost)) === undefined)
  check("and the message says what was seen", textOf(lost.draw()).includes("http://gone:1") && textOf(lost.draw()).includes("Mi PC"), textOf(lost.draw()))
}

console.log("one server listed twice")
{
  const side: FakeServer = { key: "local", name: "sidecar", state: "ready", isLocal: true, apex: true, id: "p1", host: "workshop-pc" }
  const tunnel: FakeServer = { key: "https://x.opentunnel.example", name: "workshop-pc", state: "ready", isLocal: false, apex: true, id: "p1", host: "workshop-pc" }
  const far: FakeServer = { key: "http://far:4096", name: "far", state: "ready", isLocal: false, apex: true, id: "p2", host: "far" }
  const at = (server: string) => world({ servers: [tunnel, side, far].map((s) => ({ ...s })), route: { kind: "session", server, sessionId: "ses_1", directory: "/w" }, current: server })
  for (const from of ["local", "https://x.opentunnel.example"]) {
    const w = at(from)
    await until(() => w.icon() !== null && w.rpcs.filter((r) => r.method === "call.status").length >= 3)
    await wait(20)
    ;((w.icon()!.children as Node[])[1]!.props.onPress as () => void)()
    await wait(20)
    const drawn = textOf(w.draw())
    check(`one butler for it, with the computer's name (${from})`, drawn.split("Mayordomo de workshop-pc").length === 2 && !drawn.includes("sidecar") && drawn.includes("Mayordomo de far"), drawn)
    const c = at(from)
    await until(() => c.icon() !== null && c.rpcs.filter((r) => r.method === "call.status").length >= 3)
    await wait(20)
    presser(c)()
    check("the call goes to it by the address of this computer", await until(() => c.rpcs.some((r) => r.method === "call.remote.start")) && c.rpcs.find((r) => r.method === "call.remote.start")!.server === "local", c.rpcs.filter((r) => r.method === "call.remote.start"))
  }
}

console.log("the menu and the confirmation")
{
  const w = world()
  await until(() => w.icon() !== null)
  const arrow = (w.icon()!.children as Node[])[1]!
  ;(arrow.props.onPress as () => void)()
  const drawn = textOf(w.draw())
  check("the arrow lists this session and the butler of each server with apex", drawn.includes("Esta sesión") && drawn.includes("Mayordomo de Mi PC") && drawn.includes("Mayordomo de workshop") && !drawn.includes("Mayordomo de bare"), drawn)
  const items = find(w.draw(), (n) => n.kind === "button")
  const local = items.find((b) => String(b.props.text).includes("Mi PC"))!
  ;(local.props.onPress as () => void)()
  check("picking another butler calls that server's, keeping the session as its origin", await until(() => w.rpcs.some((r) => r.method === "call.remote.start" && r.server === "local")), w.rpcs.map((r) => `${r.server}:${r.method}`))
  const asked = world({ confirm: true })
  await until(() => asked.icon() !== null)
  presser(asked)()
  await until(() => textOf(asked.draw()).includes("Llamar al mayordomo"))
  check("with the setting on it asks before calling, in the interface language", textOf(asked.draw()).includes("¿Llamar al mayordomo de workshop?") && !asked.rpcs.some((r) => r.method === "call.remote.start"), textOf(asked.draw()))
  const yes = find(asked.draw(), (n) => n.kind === "button" && String(n.props.text) === "Llamar")[0]!
  ;(yes.props.onPress as () => void)()
  check("yes starts it", await until(() => asked.rpcs.some((r) => r.method === "call.remote.start")))
  const english = world({ locale: "en-US", confirm: true })
  await until(() => english.icon() !== null)
  presser(english)()
  check("and in English", await until(() => textOf(english.draw()).includes("Call the butler of workshop?")), textOf(english.draw()))
}

console.log("the shortcut and the notices")
{
  const w = world()
  await until(() => w.icon() !== null)
  w.rpcs.length = 0
  w.event("rpc.apex-ui.call.shortcut", { nonce: "n1", window: "someone-else" })
  await wait(30)
  check("a shortcut for another window is ignored", !w.rpcs.some((r) => r.method === "call.route" && (r.input as { ack?: string }).ack))
  const mine = (w.rpcs.find((r) => r.method === "call.route")?.input ?? (await (async () => { w.setRoute({ kind: "session", server: "http://workshop:4096", sessionId: "ses_2", directory: "/w" }); await wait(20); return w.rpcs.find((r) => r.method === "call.route")?.input })())) as { window: string }
  w.rpcs.length = 0
  w.event("rpc.apex-ui.call.shortcut", { nonce: "n7", window: mine.window })
  check("one for this window is answered at once and starts the call", await until(() => w.rpcs.some((r) => r.method === "call.route" && (r.input as { ack?: string }).ack === "n7")) && (await until(() => w.rpcs.some((r) => r.method === "call.remote.start"))), w.rpcs.map((r) => r.method))
  w.event("rpc.apex-ui.call.session-done", { data: { sessionID: "s", title: "Fix login" } })
  check("a session the butler made ending is a toast, in the language", w.toasts[0] === "Sesión terminada|Fix login", w.toasts)
}

console.log("the helper's file")
const HELPER = { ok: true, call: "c1", helper: { credential: "temporary", config: {}, context: {}, target: { protocol: "openai-realtime", model: "m", url: "wss://voice.example/v1/realtime", authorization: "Bearer ek" } } }
const sourceModule = "../gui/call-helper-source"
const { HELPER_HASH, HELPER_SOURCE } = (await import(sourceModule)) as { HELPER_HASH: string; HELPER_SOURCE: string }
const NAME = `call-helper-${HELPER_HASH}.mjs`
{
  const files = new Map([[NAME, "somebody else's program"], ["call-helper-0123456789abcdef.mjs", "an older version"], ["notes.txt", "mine"]])
  const w = world({ remote: HELPER, files })
  await until(() => w.icon() !== null)
  presser(w)()
  await until(() => w.started.length > 0)
  check("another program left in its place is not run: it is written again first", w.started[0]?.args.at(-1) === `/data/${NAME}` && files.get(NAME) === HELPER_SOURCE, w.started[0]?.args)
  await wait(20)
  check("helpers of older versions go, nothing else does", [...files.keys()].sort().join() === [NAME, "notes.txt"].sort().join(), [...files.keys()])
  const refused = world({ remote: HELPER, writeOk: false, files: new Map([[NAME, "somebody else's program"]]) })
  await until(() => refused.icon() !== null)
  presser(refused)()
  check("a file that cannot be written is not run, whatever is there", (await until(() => textOf(refused.draw()).includes("ayudante"))) && refused.started.length === 0, { started: refused.started.length, text: textOf(refused.draw()) })
}

const LISTENING = { phase: "listening", muted: false, elapsedMs: 1, heard: "", said: "", model: "M" }
console.log("presses")
{
  const quiet = world({ remote: HELPER, confirm: true, greeting: false })
  await until(() => quiet.icon() !== null)
  presser(quiet)()
  await until(() => textOf(quiet.draw()).includes("Llamar al mayordomo"))
  ;(find(quiet.draw(), (n) => n.kind === "button" && String(n.props.text) === "Llamar")[0]!.props.onPress as () => void)()
  await until(() => quiet.started.length > 0)
  check("confirmed with the greeting off: no greeting", quiet.started[0] !== undefined && !quiet.started[0].stdin.includes("greeting"), quiet.started[0]?.stdin.slice(0, 200))
}
{
  const helper = { written: [] as string[], emit: (_event: Record<string, unknown>) => {} }
  let live = false
  const w = world({ remote: HELPER, helper, state: () => (live ? { active: true, sessionID: "ses_1", snapshot: LISTENING } : { active: false, snapshot: null, sessionID: "" }) })
  await until(() => w.icon() !== null)
  const press = presser(w)
  press()
  press()
  await until(() => w.started.length > 0)
  await wait(100)
  helper.emit({ ev: "state", snapshot: LISTENING, delegations: [] })
  check("two quick presses are one call, and no error over it", w.started.length === 1 && textOf(w.draw()).includes("Escuchando"), textOf(w.draw()))
  press()
  check("the next one hangs that call up, on the helper", await until(() => helper.written.join("").includes('"stop"')), helper.written)
  helper.emit({ ev: "state", snapshot: { ...LISTENING, phase: "ended" }, delegations: [] })
  await wait(50)
  // Then one started elsewhere (the shortcut with the daemon) is picked up.
  live = true
  w.event("rpc.apex-ui.call.changed", {})
  await until(() => textOf(w.draw()).includes("Escuchando"))
  w.rpcs.length = 0
  press()
  check("a call picked up after one of its own is hung up on the server, not on a helper that is gone", await until(() => w.rpcs.some((r) => r.method === "call.stop")), w.rpcs.map((r) => r.method))
}

console.log("the selector Session | Global")
{
  const chooser = (w: ReturnType<typeof world>, sid = "ses_1") => w.bridge.callMode(sid) as Node | null
  const labels = (n: Node | null) => ((n?.props.items ?? []) as Array<{ label: string }>).map((i) => i.label).join()
  const helper = { written: [] as string[], emit: (_event: Record<string, unknown>) => {} }
  let about: Record<string, unknown> = { scope: "session", sessionID: "ses_1" }
  const w = world({ remote: HELPER, helper, sync: () => ({ active: true, commands: [], relays: [], about }) })
  await until(() => w.icon() !== null)
  check("before a call: Sesión and Global, on the setting", labels(chooser(w)) === "Sesión,Global" && chooser(w)!.props.value === "butler", chooser(w))
  ;(chooser(w)!.props.onChange as (e: unknown) => void)({ value: "session" })
  presser(w)()
  await until(() => w.started.length > 0)
  check("the picked one is the mode of the call, and the greeting names the session", (w.rpcs.find((r) => r.method === "call.remote.start")!.input as { mode: string }).mode === "session" && w.started[0]!.stdin.includes("en la sesión Fix login, dime"), w.started[0]?.stdin.slice(-200))
  await wait(80)
  helper.emit({ ev: "state", snapshot: LISTENING, delegations: [] })
  await until(() => chooser(w) !== null)
  check("during the call it stays there and shows what the butler looks after", labels(chooser(w)) === "Sesión,Global" && chooser(w)!.props.value === "session", chooser(w))
  ;(chooser(w)!.props.onChange as (e: unknown) => void)({ value: "butler" })
  const asked = () => w.rpcs.filter((r) => r.method === "call.scope").at(-1)
  await until(() => asked() !== undefined)
  check("picking the other one asks the call's server, for that call", asked()!.server === "http://workshop:4096" && (asked()!.input as { call: string; scope: string }).call === "c1" && (asked()!.input as { scope: string }).scope === "global" && chooser(w)!.props.value === "butler", asked())
  about = { scope: "global", sessionID: "ses_1" }
  await wait(400)
  w.setRoute({ kind: "session", server: "http://workshop:4096", sessionId: "ses_2", directory: "/w" })
  check("on another session it is there too", chooser(w, "ses_2")?.props.value === "butler")
  ;(chooser(w, "ses_2")!.props.onChange as (e: unknown) => void)({ value: "session" })
  await until(() => (asked()!.input as { scope: string }).scope === "session")
  check("back to Session: the one on the screen now", (asked()!.input as { sessionID?: string }).sessionID === "ses_2", asked())
  about = { scope: "session", sessionID: "ses_2" }
  check("and the drawer of the call goes with it", await until(() => textOf(w.draw({ sessionId: "ses_2" })).includes("Escuchando")), textOf(w.draw({ sessionId: "ses_2" })))
  presser(w)()
  const direct = world({ mode: "direct" })
  await until(() => direct.icon() !== null)
  check("with direct in the settings there is no selector to undo it", chooser(direct) === null)
  presser(direct)()
  await until(() => direct.rpcs.some((r) => r.method === "call.remote.start"))
  check("and the button calls the session, with no butler", (direct.rpcs.find((r) => r.method === "call.remote.start")!.input as { mode: string }).mode === "direct")
}

console.log("other servers, when this computer says no")
{
  const w = world({ remote: HELPER, crossServer: { local: false }, route: { kind: "session", server: "http://bare:4096", sessionId: "ses_b", directory: "/b" }, current: "http://bare:4096" })
  await until(() => w.icon() !== null)
  presser(w)()
  await until(() => w.rpcs.some((r) => r.method === "call.remote.start"))
  check("voice.call.crossServer off in the local apex counts for every server", (w.rpcs.find((r) => r.method === "call.remote.start")!.input as { sessionID?: string }).sessionID === undefined, w.rpcs.find((r) => r.method === "call.remote.start"))
}

console.log("other servers, with nothing written")
{
  // The butler picked in the menu, over a session of another server.
  const callTo = async (name: string, screen: string, crossServer?: Record<string, boolean>) => {
    const w = world({ remote: HELPER, route: { kind: "session", server: screen, sessionId: "ses_1", directory: "/d" }, current: screen, ...(crossServer ? { crossServer } : {}) })
    await until(() => w.icon() !== null)
    ;((w.icon()!.children as Node[])[1]!.props.onPress as () => void)()
    ;(find(w.draw(), (n) => n.kind === "button").find((b) => String(b.props.text).includes(name))!.props.onPress as () => void)()
    await until(() => w.rpcs.some((r) => r.method === "call.remote.start"))
    return w.rpcs.find((r) => r.method === "call.remote.start")!.input as { sessionID?: string; crossServer?: boolean }
  }
  const mine = await callTo("Mi PC", "http://workshop:4096")
  check("the butler of this computer gets the session of the other server, and is told it may reach them", mine.sessionID === "ses_1" && mine.crossServer === true, mine)
  const theirs = await callTo("workshop", "local")
  check("the butler of another server does not, and is told so", theirs.sessionID === undefined && theirs.crossServer === false, theirs)
  const insists = await callTo("workshop", "local", { "http://workshop:4096": true })
  check("not even when its own server says yes", insists.sessionID === undefined && insists.crossServer === false, insists)
  const allowed = await callTo("workshop", "local", { local: true })
  check("with true in the local apex it does", allowed.sessionID === "ses_1" && allowed.crossServer === true, allowed)
}

console.log("a call in the browser")
{
  const page = { ok: true, url: "http://127.0.0.1:5010/call/TOKEN" }
  let snapshot: Record<string, unknown> = { phase: "connecting", muted: false, elapsedMs: 0, heard: "", said: "", model: "Fake", stage: "page" }
  let begun = false
  const state = () => (begun ? { active: snapshot.phase !== "ended", snapshot, sessionID: "ses_1" } : { active: false, snapshot: null, sessionID: "" })
  const plain = world({ platform: "web" })
  await until(() => plain.rpcs.filter((r) => r.method === "call.status").length >= 3)
  await wait(20)
  check("in a browser, a server that does not do it offers no call", plain.icon() === null)

  // What the daemon needs for a socket of its own is not needed here: `available` may be false.
  const w = world({ platform: "web", status: { web: true, available: false }, start: page, state })
  check("with voice.call.web.enabled there is a button, with no menu", (await until(() => w.icon() !== null)) && w.icon()!.kind === "iconButton", w.icon())
  begun = true
  presser(w)()
  check("it asks for a call of the browser, for the session on screen", await until(() => w.opened.length > 0), w.rpcs.map((r) => r.method))
  const start = w.rpcs.find((r) => r.method === "call.start")!.input as Record<string, unknown>
  check("and says so to the server", start.web === true && start.sessionID === "ses_1" && start.directory === "/w" && !w.rpcs.some((r) => r.method === "call.remote.start"), start)
  check("and opens the page", w.opened.length === 1 && w.opened[0] === page.url)
  check("the drawer says so, with a button in case the browser blocked it", textOf(w.draw()).includes("Abriendo la página de llamada") && textOf(w.draw()).includes("Abrir la página de llamada"), textOf(w.draw()))
  ;(find(w.draw(), (n) => n.props.key === "apex-call-page")[0]!.props.onPress as () => void)()
  check("which opens the same page", w.opened.length === 2 && w.opened[1] === page.url)
  check("no clock and no mute before it begins", find(w.draw(), (n) => n.props.key === "apex-call-mute").length === 0)
  snapshot = { ...snapshot, stage: "mic" }
  check("the page is open: what to do in it, and no button to open it again", (await until(() => textOf(w.draw()).includes("Pulsa Empezar llamada"))) && find(w.draw(), (n) => n.props.key === "apex-call-page").length === 0, textOf(w.draw()))
  snapshot = { ...snapshot, stage: undefined, phase: "listening", elapsedMs: 1000 }
  check("then it is a call like any other", (await until(() => textOf(w.draw()).includes("Escuchando"))) && find(w.draw(), (n) => n.props.key === "apex-call-mute").length === 1, textOf(w.draw()))
  {
    const controls = () => [...find(w.draw(), (n) => ["apex-call-mute", "apex-call-end", "apex-call-keep", "apex-call-page"].includes(String(n.props.key))), ...(w.icon() ? [w.icon()!] : []), ...(w.row() ? [w.row()!] : [])]
    const key = String(find(w.draw(), (n) => String(n.props.key).startsWith("apex-call-drawer-"))[0]?.props.key)
    check("the drawer carries the name of this window, for the bar to read", /^apex-call-drawer-w[a-z0-9]{1,15}$/.test(key), key)
    const narrow = { ...snapshot, heard: "", said: "" }
    snapshot = { ...narrow, bar: key.slice("apex-call-drawer-".length), idle: { last: false, work: false, leftMs: 45_000 } }
    check("the bar above this window holds the call: no button of it is here too", await until(() => controls().length === 0), controls().map((n) => n.props.key))
    check("and with nothing said there is no drawer", textOf(w.draw()).trim() === "", textOf(w.draw()))
    snapshot = { ...snapshot, heard: "cuenta", said: "Voy" }
    check("what is said is read here", (await until(() => textOf(w.draw()).includes("Voy"))) && textOf(w.draw()).includes("cuenta") && controls().length === 0 && !textOf(w.draw()).includes("Escuchando"), textOf(w.draw()))
    snapshot = { ...snapshot, bar: "wother" }
    check("the bar of another window: this one keeps its buttons", await until(() => controls().length >= 4), controls().map((n) => n.props.key))
    snapshot = { ...snapshot, bar: key.slice("apex-call-drawer-".length) }
    await until(() => controls().length === 0)
    snapshot = { ...snapshot, bar: undefined }
    const from = Date.now()
    check("the bar is gone: the buttons are back at the next look", (await until(() => controls().length >= 4)) && Date.now() - from < 900, Date.now() - from)
    snapshot = { ...narrow, idle: undefined }
  }
  snapshot = { ...snapshot, idle: { last: false, work: false, leftMs: 45_000 } }
  check("nobody talks: the drawer asks, with a button", (await until(() => textOf(w.draw()).includes("¿Sigues ahí?"))) && find(w.draw(), (n) => n.props.key === "apex-call-keep")[0]?.props.text === "Mantener la llamada", textOf(w.draw()))
  snapshot = { ...snapshot, idle: { last: true, work: false, leftMs: 14_200 } }
  check("then it counts down", await until(() => textOf(w.draw()).includes("se cuelga en 15 s")), textOf(w.draw()))
  snapshot = { ...snapshot, idle: { last: true, work: false, leftMs: 9_900 } }
  check("second by second", await until(() => textOf(w.draw()).includes("se cuelga en 10 s")), textOf(w.draw()))
  const keep = find(w.draw(), (n) => n.props.key === "apex-call-keep")[0]!
  snapshot = { ...snapshot, idle: undefined }
  ;(keep.props.onPress as () => void)()
  check("the button keeps the call", w.rpcs.some((r) => r.method === "call.keep") && !textOf(w.draw()).includes("se cuelga") && textOf(w.draw()).includes("Escuchando"), textOf(w.draw()))
  snapshot = { ...snapshot, phase: "ended", error: "x", errorCode: "silence" }
  check("hung up for silence: it says so", await until(() => textOf(w.draw()).includes("nadie hablaba")), textOf(w.draw()))
  await wait(4_200)
  check("and it stays there to be read", textOf(w.draw()).includes("nadie hablaba"), textOf(w.draw()))

  // Another call, which ends another way.
  snapshot = { ...snapshot, phase: "listening", error: undefined, errorCode: undefined }
  presser(w)()
  await until(() => textOf(w.draw()).includes("Escuchando"))
  snapshot = { ...snapshot, phase: "ended", error: "x", errorCode: "mic-denied" }
  check("and why it ended is told in words", await until(() => textOf(w.draw()).includes("El navegador no permitió el micrófono")), textOf(w.draw()))

  const taken = world({ platform: "web", status: { web: true }, start: { error: "x", code: "web-port" } })
  await until(() => taken.icon() !== null)
  presser(taken)()
  check("a port that is taken is said, and nothing is opened", (await until(() => textOf(taken.draw()).includes("voice.call.web.port"))) && taken.opened.length === 0, textOf(taken.draw()))

  begun = false
  const app = world({ status: { web: true }, start: page, state })
  await until(() => app.icon() !== null)
  presser(app)()
  check("in the app the button calls as before", (await until(() => app.rpcs.some((r) => r.method === "call.remote.start"))) && app.opened.length === 0)
  const menu = world({ status: { web: true }, start: page, state })
  await until(() => menu.icon() !== null)
  ;((menu.icon()!.children as Node[])[1]!.props.onPress as () => void)()
  ;(find(menu.draw(), (n) => n.props.key === "apex-call-pick-browser")[0]!.props.onPress as () => void)()
  check("and the menu has the browser too", await until(() => menu.opened[0] === page.url), menu.opened)
  const none = world()
  await until(() => none.icon() !== null)
  ;((none.icon()!.children as Node[])[1]!.props.onPress as () => void)()
  check("only when the server does it", find(none.draw(), (n) => n.props.key === "apex-call-pick-browser").length === 0)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)

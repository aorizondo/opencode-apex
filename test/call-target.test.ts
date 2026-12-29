/**
 * Who a call talks to (gui/call-target-model.ts): the butler of the server of the session on screen, the window's server from the start page, a
 * server without apex (the local butler answers, for that session or for all; mode direct goes to the session itself), a server that is down (reported, never replaced), the
 * menu for another butler or "this session", and the exact greeting in the interface language. Pure.
 * Run: bun test/call-target.test.ts
 */
import { callingLine, chooseTarget, confirmLine, greetingLine, mayCross, menuItems, noticeLine, refusalLine, speakable, type Destination, type ServerView, type TargetInput } from "../gui/call-target-model"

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

const local: ServerView = { key: "local", name: "Mi PC", state: "ready", isLocal: true, apex: true }
const workshop: ServerView = { key: "http://workshop:4096", name: "workshop", state: "ready", isLocal: false, apex: true }
const bare: ServerView = { key: "http://bare:4096", name: "bare", state: "ready", isLocal: false, apex: false }
const base = (over: Partial<TargetInput> = {}): TargetInput => ({ route: { kind: "session", server: workshop.key, sessionId: "ses_1", directory: "/w" }, current: workshop.key, servers: [local, workshop, bare], mode: "butler", crossServer: () => true, title: "Pagos", ...over })
const dest = (t: ReturnType<typeof chooseTarget>): Destination => {
  if (!t.ok) throw new Error(`refused: ${t.reason}`)
  return t
}

console.log("a session on screen")
{
  const d = dest(chooseTarget(base()))
  check("butler mode: the butler of the session's server, with the session as origin", d.mode === "butler" && d.host === workshop.key && d.decider === "server" && d.origin?.sessionId === "ses_1" && d.origin.server === workshop.key && d.notice === undefined, d)
  const s = dest(chooseTarget(base({ mode: "session" })))
  check("session mode: the butler of that server, for that session", s.mode === "session" && s.host === workshop.key && s.decider === "server" && s.origin?.sessionId === "ses_1")
  const other = dest(chooseTarget(base({ route: { kind: "session", server: local.key, sessionId: "ses_9" }, current: workshop.key })))
  check("the window's server is not what counts: the session's server is", other.host === local.key && other.origin?.server === local.key)
}

console.log("other pages")
{
  const home = dest(chooseTarget(base({ route: { kind: "home", server: workshop.key }, current: workshop.key })))
  check("home: the butler of the window's server, no origin", home.mode === "butler" && home.host === workshop.key && home.origin === undefined)
  const draft = dest(chooseTarget(base({ route: { kind: "draft" }, current: local.key })))
  check("a draft or settings page: the window's server", draft.host === local.key)
  const none = chooseTarget(base({ route: { kind: "home" }, current: null }))
  check("no server at all: nothing to call", !none.ok && none.reason === "no-server")
  const noSession = chooseTarget(base({ route: { kind: "home" }, mode: "session" }))
  check("session mode with no session on screen asks to open one", !noSession.ok && noSession.reason === "no-session")
}

console.log("a server without apex")
{
  const d = dest(chooseTarget(base({ route: { kind: "session", server: bare.key, sessionId: "ses_2", directory: "/b" }, current: bare.key })))
  check("butler mode: the local butler answers, and the notice says it", d.mode === "butler" && d.host === local.key && d.notice === "no-apex" && d.speakName === "bare", d)
  check("the butler reaches the session through the app (it keeps the origin)", d.origin?.server === bare.key && d.origin.sessionId === "ses_2")
  check("the greeting names the server and the local butler", greetingLine("es", d) === "Aló, mayordomo local. bare no tiene apex, dime." && greetingLine("en", d) === "Hello, local butler. bare has no apex, go ahead.")
  const onBare = { route: { kind: "session", server: bare.key, sessionId: "ses_2", directory: "/b" }, current: bare.key }
  const s = dest(chooseTarget(base({ ...onBare, mode: "session" })))
  check("session mode: the local butler too, for that session, reached through the app; the notice says where permissions are answered", s.mode === "session" && s.decider === "server" && s.host === local.key && s.notice === "no-apex-session" && s.origin?.server === bare.key && s.origin.sessionId === "ses_2", s)
  const shut = chooseTarget(base({ ...onBare, mode: "session", crossServer: () => false }))
  check("session mode with crossServer off: that butler could not reach its only session, so there is no call, and it says why", !shut.ok && shut.reason === "no-reach" && /bare/.test(refusalLine("es", shut)) && /voice\.call\.crossServer/.test(refusalLine("en", shut)), shut)
  const straight = dest(chooseTarget(base({ ...onBare, mode: "direct", crossServer: () => false })))
  check("mode direct: no butler, the helper decides, the settings come from the local apex", straight.mode === "direct" && straight.decider === "helper" && straight.host === local.key && straight.notice === "no-apex-session" && straight.origin?.server === bare.key, straight)
  const nowhere = chooseTarget(base({ servers: [{ ...local, apex: false }, bare], route: { kind: "session", server: bare.key, sessionId: "x" }, current: bare.key }))
  check("without apex on the local one either there is nobody to talk to", !nowhere.ok && nowhere.reason === "no-apex")
  const cross = dest(chooseTarget(base({ route: { kind: "session", server: bare.key, sessionId: "ses_2" }, current: bare.key, crossServer: () => false })))
  check("with crossServer off the butler does not get the session of another server", cross.origin === undefined && cross.notice === "no-apex", cross)
}

console.log("who may reach the other servers (voice.call.crossServer)")
{
  const may = (host: string, settings: Record<string, boolean | undefined>) => mayCross(host, (server) => settings[server])
  check("not written: the butler of the app's own server, and no other", may("local", {}) && !may(workshop.key, {}))
  check("another server saying yes does not count: this computer decides", !may(workshop.key, { [workshop.key]: true }) && !may(workshop.key, { local: false, [workshop.key]: true }))
  check("true in the local apex: every butler, but one whose server says no", may("local", { local: true }) && may(workshop.key, { local: true }) && !may(workshop.key, { local: true, [workshop.key]: false }))
  check("false: none", !may("local", { local: false }) && !may(workshop.key, { local: false }))
  const pick = (server: string, settings: Record<string, boolean | undefined>) => dest(chooseTarget(base({ choice: { kind: "butler", server }, route: { kind: "session", server: server === "local" ? workshop.key : "local", sessionId: "ses_1" }, crossServer: (host) => may(host, settings) })))
  check("the setting looked at is that of the butler called, not of the screen", pick("local", {}).origin?.server === workshop.key && pick(workshop.key, {}).origin === undefined && pick(workshop.key, {}).notice === "no-cross")
}

console.log("a server that is down")
{
  const down = chooseTarget(base({ servers: [local, { ...workshop, state: "failed" }, bare] }))
  check("it is reported with its name", !down.ok && down.reason === "down" && down.server === "workshop")
  check("and the line says that no other is called", !down.ok && /workshop/.test(refusalLine("en", down)) && /No llamo a otro/.test(refusalLine("es", down)))
  const localDown = chooseTarget(base({ servers: [{ ...local, state: "stopped" }, workshop, bare], route: { kind: "session", server: bare.key, sessionId: "s" }, current: bare.key }))
  check("a no-apex server whose local butler is down reports the local one", !localDown.ok && localDown.reason === "down" && localDown.server === "Mi PC")
  const starting = chooseTarget(base({ servers: [local, { ...workshop, state: "starting" }] }))
  check("a server still starting is not a place to call", !starting.ok && starting.reason === "down")
}

console.log("the menu")
{
  const items = menuItems({ route: base().route, servers: [local, workshop, bare, { ...bare, key: "x", name: "dead", state: "failed", apex: true }] })
  check("this session first, then the butler of each server that may have one, with the dead one marked", items[0]!.id === "session" && items.slice(1).map((i) => i.name).join() === "Mi PC,workshop,dead" && items[3]!.down === true, items)
  check("no session on screen: no 'this session' entry", menuItems({ route: { kind: "home" }, servers: [local] }).every((i) => i.id !== "session"))
  const other = dest(chooseTarget(base({ choice: { kind: "butler", server: local.key } })))
  check("another butler: that server's, keeping the session on screen as origin (across servers)", other.host === local.key && other.mode === "butler" && other.origin?.server === workshop.key, other)
  const noCross = dest(chooseTarget(base({ choice: { kind: "butler", server: local.key }, crossServer: () => false })))
  check("across servers with crossServer off: no origin", noCross.origin === undefined && noCross.notice === "no-cross")
  const sess = dest(chooseTarget(base({ choice: { kind: "session" }, mode: "butler" })))
  check('"this session" forces mode session for this call', sess.mode === "session" && sess.origin?.sessionId === "ses_1")
  const dead = chooseTarget(base({ choice: { kind: "butler", server: "x" }, servers: [local, { ...bare, key: "x", name: "dead", state: "failed", apex: true }] }))
  check("a butler picked on a dead server is reported, not replaced", !dead.ok && dead.reason === "down" && dead.server === "dead")
}

console.log("words")
{
  const d = dest(chooseTarget(base()))
  check("the butler's greeting, exact, in Spanish and English", greetingLine("es", d) === "Aló, mayordomo de workshop, dime." && greetingLine("en-US", d) === "Hello, butler of workshop, go ahead.")
  const s = dest(chooseTarget(base({ mode: "session" })))
  check("session mode: the butler and the session's title, exact", greetingLine("es-MX", s) === "Aló, mayordomo de workshop, en la sesión Pagos, dime." && greetingLine("fr", s) === "Hello, butler of workshop, in the session Pagos, go ahead.", greetingLine("es", s))
  for (const title of ["", "Arreglar el inicio de sesión de la tienda y revisar los pagos", "/srv/app/main.ts", "New session - 2026-12-27T10:00:00Z", "¿Lo autorizo? Sí", "a1b2c3d4e5"]) {
    const ugly = dest(chooseTarget(base({ mode: "session", title })))
    check(`a title that is no name (${title.slice(0, 20) || "none"}): only "this session"`, greetingLine("es", ugly) === "Aló, mayordomo de workshop, en esta sesión, dime." && greetingLine("en", ugly) === "Hello, butler of workshop, in this session, go ahead.", greetingLine("es", ugly))
  }
  const direct = dest(chooseTarget(base({ mode: "direct" })))
  check("mode direct says what it said: the session", direct.mode === "direct" && greetingLine("es", direct) === "Aló, sesión de workshop, dime." && callingLine("en", direct) === "Calling the session on workshop")
  check("with direct in the settings, 'this session' is direct, and another butler is still a butler", dest(chooseTarget(base({ mode: "direct", choice: { kind: "session" } }))).mode === "direct" && dest(chooseTarget(base({ mode: "direct", choice: { kind: "butler", server: local.key } }))).mode === "butler")
  check("the drawer while it calls, session mode", callingLine("es", s) === "Llamando al mayordomo de workshop, en esta sesión" && confirmLine("en", s) === "Call the butler of workshop, in this session?")
  check("a name that could break out is cleaned and short", speakable('x"}\n<b>' + "y".repeat(80)).length <= 40 && !/["{}<>\n]/.test(speakable('x"}\n<b>')))
  check("the drawer's line and the confirmation", callingLine("es", d) === "Llamando al mayordomo de workshop" && confirmLine("es", d) === "¿Llamar al mayordomo de workshop?" && confirmLine("en", d) === "Call the butler of workshop?")
  check("notices exist in both languages", noticeLine("es", "no-apex", "bare").includes("mayordomo local") && noticeLine("en", "no-apex-session", "bare").includes("screen") && noticeLine("en", "no-cross", "x").length > 10)
  const unknown = dest(chooseTarget(base({ servers: [local, { ...workshop, apex: undefined }] })))
  check("apex not asked yet counts as present: the call itself finds out", unknown.host === workshop.key)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)

/**
 * What the person typed, as the window vouches for it: the window's half (gui/typed.ts), the server's (core/typed-ledger.ts), its file, the
 * hook and the RPC, and the notice when no window can (core/typed-notice.ts). A live OpenCode Web is scripts/typed-e2e.ts.
 * Run: bun test/typed-ledger.test.ts
 */

import { Effect } from "effect"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Before any import of apex: the hook saves under the state folder.
const TMP = mkdtempSync(join(tmpdir(), "apex-typed-"))
process.env.XDG_STATE_HOME = join(TMP, "state")

const LEDGER = await import("../core/typed-ledger.js")
const { registryDirectory } = await import("../core/registry.js")
const { createUiPresence, sharePresence, shownInWindow, windowPresent } = await import("../core/ui-presence.js")
const { noteUnheard, SETTLE_MS } = await import("../core/typed-notice.js")
// Loaded by path: the window's files have their own types (gui/tsconfig.json).
const { attachTyped } = (await import(new URL("../gui/typed.ts", import.meta.url).pathname)) as { attachTyped: (ctx: unknown) => void }
const { typedPrint } = await import("../gui/typed-hash.js")
const { UI_RPC_DEFINITION } = await import("../rpc-ui.js")

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}
const settle = () => new Promise((done) => setTimeout(done, 20))
const T = 1_000_000
const seen = { isPresent: () => true, dir: TMP }
const note = (id: string, text: string, at = T, metadata?: Record<string, unknown>, sessionID = "s") => LEDGER.notePrompt({ sessionID, messageID: id, prompt: { text }, metadata }, at, TMP)
const attest = (text: string, now = T, sessionID = "s", deps: object = seen) => LEDGER.attestTyped({ instance: "w1", sessionID, ...typedPrint(text) }, { ...seen, now, ...deps })
const typed = (id: string, text: string, metadata?: unknown) => LEDGER.typedPredicate(TMP)({ id, type: "user", text, metadata })

console.log("\n## The two halves of a message")
{
  LEDGER.resetTyped()
  note("m1", "sube la rama")
  check("only the server saw it: not typed", !typed("m1", "sube la rama"))
  check("the window vouches for it: typed", "status" in attest("sube la rama", T + 50) && typed("m1", "sube la rama"))
  attest("publica", T + 100)
  note("m2", "  publica\n", T + 150)
  check("the other way round, and OpenCode's trimming does not matter", typed("m2", "publica"))
  attest("dale", T + 200)
  note("m3", "dale", T + 210)
  note("m4", "dale", T + 220)
  check("one send vouches for one message", typed("m3", "dale") && !typed("m4", "dale"))
  note("m5", "otra cosa", T + 300)
  attest("otra frase", T + 310)
  check("another text: not typed", !typed("m5", "otra cosa"))
  note("m6", "en otra sesion", T + 400, undefined, "s2")
  attest("en otra sesion", T + 410)
  check("another session: not typed", !typed("m6", "en otra sesion"))
  note("m7", "tarde", T + 1000)
  attest("tarde", T + 1001 + LEDGER.MATCH_MS)
  check("too long after: not typed", !typed("m7", "tarde"))
  note("m8", "sin ventana", T + 20_000)
  check("a window that does not report its presence vouches for nothing", "error" in attest("sin ventana", T + 20_001, "s", { isPresent: () => false }) && !typed("m8", "sin ventana"))
  attest("quoted text", T + 30_000)
  note("m9", "> passage\n\nquoted text", T + 30_001, { displayText: "quoted text", comments: [{ text: "passage" }] })
  check("with a quoted passage the box is what counts (displayText)", typed("m9", "> passage\n\nquoted text", { displayText: "quoted text" }))
  check("edited since, in the queue: no longer what he typed", !typed("m2", "publica la base de datos") && !typed("m9", "> passage\n\nquoted text", { displayText: "other" }))
  for (const [n, metadata] of ([{ somePlugin: 1 }, { automation: { id: "a", run: 1 } }, { apexHidden: true }, { apexDelivered: "note" }] as Record<string, unknown>[]).entries()) {
    note(`p${n}`, "sube la rama ya", T + 40_000, metadata)
    attest("sube la rama ya", T + 40_001)
    check(`a program's message takes no vouching: ${Object.keys(metadata)}`, !typed(`p${n}`, "sube la rama ya", metadata))
    LEDGER.resetTyped()
  }
  const wrong = [null, [], {}, { instance: "a b" }, { instance: "w", sessionID: 1 }, { instance: "w", sessionID: "s", length: -1, hash: "a" }, { instance: "w", sessionID: "s", length: 1, hash: "zz" }]
  check("a report that is not one is refused", wrong.every((input) => "error" in LEDGER.attestTyped(input, seen)))
}

console.log("\n## The hook never gets in the way of a prompt")
{
  const errors: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => void errors.push(args.join(" "))
  let threw = false
  try {
    const bad = { sessionID: "s", messageID: "b1", get prompt(): never { throw new Error("boom") } }
    LEDGER.notePrompt(bad, T, TMP)
    LEDGER.notePrompt(undefined as never, T, TMP)
  } catch {
    threw = true
  }
  console.error = original
  check("an error in it is caught and logged", !threw && errors.length === 2, errors)
  let hook: ((event: unknown) => Effect.Effect<void>) | undefined
  await Effect.runPromise(LEDGER.registerTypedLedger({ session: { hook: (name: string, fn: never) => Effect.sync(() => void (name === "prompt" && (hook = fn))) } } as never) as Effect.Effect<void>)
  const event = { sessionID: "ses_h", messageID: "h1", prompt: { text: "hola" }, metadata: { agent: "x" } }
  const before = JSON.stringify(event)
  const t = performance.now()
  for (let i = 0; i < 1000; i++) Effect.runSync(hook!({ ...event, messageID: `h${i}`, prompt: { text: "hola ".repeat(200) } }))
  check("it is synchronous and quick, and changes nothing", performance.now() - t < 1000 && (Effect.runSync(hook!(event)), JSON.stringify(event) === before), performance.now() - t)
  check("and it knows the last message that may be his", LEDGER.newestPrompt("ses_h")?.messageID === "h1")
  LEDGER.resetTyped()
}

console.log("\n## The file")
{
  // What the checks above left to save goes to its own folder first.
  await settle()
  const dir = join(TMP, "file")
  LEDGER.notePrompt({ sessionID: "s", messageID: "k1", prompt: { text: "guarda esto" } }, Date.now(), dir)
  LEDGER.attestTyped({ instance: "w1", sessionID: "s", ...typedPrint("guarda esto") }, { isPresent: () => true, dir })
  await settle()
  const file = join(dir, LEDGER.TYPED_FILE)
  const raw = readFileSync(file, "utf8")
  check("private, with no text in it", (statSync(file).mode & 0o777) === 0o600 && raw.includes("k1") && !raw.includes("guarda"), raw)
  LEDGER.resetTyped()
  check("after a restart the message is still his", LEDGER.typedPredicate(dir)({ id: "k1", type: "user", text: "guarda esto" }) && !LEDGER.typedPredicate(dir)({ id: "k1", type: "user", text: "borra esto" }))
  writeFileSync(file, "{ not json")
  check("a broken file: nothing is typed, and nothing throws", !LEDGER.typedPredicate(dir)({ id: "k1", type: "user", text: "guarda esto" }))
  LEDGER.resetTyped()
}

console.log("\n## The window's half")
{
  const sent: { method: string; input: Record<string, unknown>; directory?: string }[] = []
  const slots: Record<string, (value: never) => void> = {}
  const timers: (() => void)[] = []
  ;(globalThis as { task?: unknown }).task = { delay: (_seconds: number, fn: () => void) => void timers.push(fn) }
  const services: Record<string, unknown> = {
    App: { Route: () => ({ kind: "session", sessionId: "ses_route", directory: "/p" }) },
    Composer: { Text: () => "borrador", TextChanged: { Connect: (fn: never) => void (slots.text = fn) }, Submitted: { Connect: (fn: never) => void (slots.sent = fn) } },
    Server: { RpcAsync: async (_rpc: string, method: string, input: Record<string, unknown>, at: { directory?: string }) => void sent.push({ method, input, directory: at.directory }) },
  }
  attachTyped({ GetService: (name: string) => services[name] })
  const change = (text: string) => slots.text!(text as never)
  const submit = (event: object = { sessionId: "ses_1", directory: "/q", mode: "normal" }) => slots.sent!(event as never)
  const last = () => sent.at(-1)!.input
  check("on load it says that it can vouch, with no text, and again every 20 s", sent.length === 1 && sent[0]!.method === "typed.attest" && Object.keys(last()).join() === "instance" && (timers[0]!(), [sent.length, timers.length].join() === "2,2"))
  submit()
  check("a draft that was there before is known", last().hash === typedPrint("borrador").hash && last().sessionID === "ses_1" && sent.at(-1)!.directory === "/q", last())
  change("sube la ra")
  change("sube la rama")
  change("")
  submit()
  check("the box is empty by the time it says it was sent: the last text counts", last().hash === typedPrint("sube la rama").hash && last().length === 12)
  check("the text itself never leaves the window", !JSON.stringify(sent).includes("rama"))
  submit()
  check("a text vouches for one send only", last().length === 0)
  change("x")
  submit({})
  check("with no session in the event, the one on view", last().sessionID === "ses_route")
  const schema = (UI_RPC_DEFINITION as unknown as { methods: Record<string, { input: { properties: object } }> }).methods["typed.attest"]!
  check("the RPC takes what it sends", sent.every(({ input }) => Object.keys(input).every((key) => key in schema.input.properties)))
}

console.log("\n## Presence, in any project's instance")
{
  const [a, b] = [createUiPresence(), createUiPresence()]
  const drop = [sharePresence(a), sharePresence(b)]
  const report = (client: "desktop" | "web" | "tui", instance: string, sessionID: string, focused = true) => b.report({ client, instance, sessionID, focused, activeAt: Date.now() })
  report("web", "w1", "r1")
  report("tui", "t1", "r2")
  report("desktop", "w3", "r3", false)
  check("a window another instance knows is present", windowPresent("w1") && !windowPresent("nope"))
  check("shown: a window in front; not a terminal, nor one hidden, nor an old report", shownInWindow("r1") && !shownInWindow("r2") && !shownInWindow("r3") && !shownInWindow("r1", Date.now() + 60_000))
  for (const one of drop) one()
  check("gone with its instance", !windowPresent("w1"))
}

console.log("\n## When no window can recognise him, he is told once")
{
  LEDGER.resetTyped()
  const store = new Map<string, unknown>()
  const told: string[] = []
  const ctx = {
    storage: { get: (key: string) => Effect.sync(() => store.get(key)), set: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)) },
    session: { prompt: ({ text }: { text: string }) => Effect.sync(() => void told.push(text)), get: () => Effect.fail(new Error("none")) },
    location: { directory: TMP },
  } as never
  const later = Date.now() + SETTLE_MS + 1
  await noteUnheard(ctx, "r", Date.now())
  check("not in the first minute: a window may not have said hello yet", told.length === 0)
  LEDGER.attestTyped({ instance: "w1" }, { ...seen, now: later })
  await noteUnheard(ctx, "r", later)
  check("not while a window can vouch for him", told.length === 0)
  LEDGER.resetTyped()
  await noteUnheard(ctx, "r", later)
  await noteUnheard(ctx, "r", later)
  check("else once, in plain words, with what to do", told.length === 1 && /cannot tell which messages you typed/.test(told[0]!) && /press Enable/.test(told[0]!) && /ask you more/.test(told[0]!), told)
  store.set([...store.keys()][0]!, "0.0.1")
  await noteUnheard(ctx, "r", later)
  check("and once more after an update", told.length === 2)
}

check("nothing was written outside the test's folder", registryDirectory().startsWith(TMP))
rmSync(TMP, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
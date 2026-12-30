/**
 * Settings write flow (core/settings.ts): free keys written after the reply, sensitive keys pending until
 * confirmed (nonce single use, expiry, attempts), no value or nonce in events, project scope refuses sensitive
 * keys, pending survives a plugin reload, migration of opencode-apex.jsonc, and the RPC contract
 * (core/settings-rpc.ts). Temp dirs and in-memory storage only. Run: bun test/settings-flow.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "jsonc-parser"
import { UI_RPC_DEFINITION } from "../rpc-ui.js"
import { createSettings, type SettingsDeps } from "../core/settings.js"
import { createSettingsRpc } from "../core/settings-rpc.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}

const root = mkdtempSync(join(tmpdir(), "apex-s6-flow-"))
const home = join(root, "home")
const configDir = join(root, "xdg")
const globalDir = join(configDir, "opencode")
const proj = join(home, "proj")
mkdirSync(join(proj, ".git"), { recursive: true })
mkdirSync(globalDir, { recursive: true })
const globalFile = join(globalDir, "opencode.json")

// One harness: storage and events survive a "reload" (a new createSettings over the same storage).
const storage = new Map<string, unknown>()
const events: { name: string; data: Record<string, unknown> }[] = []
const queue: (() => Promise<void>)[] = []
let clock = 1_000_000
const deps = (): SettingsDeps => ({
  projectDir: proj,
  home,
  configDir,
  env: {},
  systemDir: null,
  storage: { get: async (key) => storage.get(key), set: async (key, value) => void storage.set(key, value) },
  emit: (name, data) => events.push({ name, data }),
  schedule: (job) => queue.push(job),
  now: () => clock,
  pendingTtlMs: 1000,
  maxNonceAttempts: 5,
})
const flush = async () => {
  for (const job of queue.splice(0)) await job()
}
const readGlobal = () => parse(readFileSync(globalFile, "utf-8"), [], { allowTrailingComma: true }) as any
const quiet = () => {
  const original = console.warn
  console.warn = () => undefined
  return () => {
    console.warn = original
  }
}

console.log("free keys: accepted at once, written after the reply")
{
  const settings = createSettings(deps())
  const refusedFirst = (await settings.set({ scope: "global", changes: [{ path: "plan.minSteps", value: 6 }] })) as any
  check("no apex entry anywhere: the first write needs the person's OK (create-entry)", refusedFirst.code === "create-entry" && !existsSync(globalFile), refusedFirst)
  const reply = (await settings.set({ scope: "global", createEntry: true, changes: [{ path: "plan.minSteps", value: 6 }] })) as any
  check("status accepted, no pending", reply.status === "accepted" && reply.pending === null, reply)
  check("applies on reload (watcher on by default)", reply.applies === "reload")
  check("not written before the deferred job runs", !existsSync(globalFile))
  await flush()
  check("written to the global opencode.json (created with the apex entry)", readGlobal().plugins[0].options.plan.minSteps === 6, readGlobal())
  check("event carries paths only", events.some((e) => e.name === "settings.changed" && JSON.stringify(e.data) === JSON.stringify({ scope: "global", paths: ["plan.minSteps"] })), events)
  check("a null value resets the key (removed from the file)", (await settings.set({ scope: "global", changes: [{ path: "plan.minSteps", value: null }] })) !== null)
  await flush()
  check("reset removed the key", readGlobal().plugins[0].options.plan?.minSteps === undefined)
}

console.log("validation before any nonce or write")
{
  const settings = createSettings(deps())
  const before = queue.length
  const bad = (await settings.set({ scope: "global", changes: [{ path: "plan.minSteps", value: "nope" }] })) as any
  check("invalid value refused with code invalid", bad.code === "invalid" && bad.error !== undefined, bad)
  check("nothing queued for an invalid value", queue.length === before)
  check("unknown path refused", ((await settings.set({ scope: "global", changes: [{ path: "nope.x", value: 1 }] })) as any).code === "unknown")
  check("duplicate path refused", ((await settings.set({ scope: "global", changes: [{ path: "plan.minSteps", value: 1 }, { path: "plan.minSteps", value: 2 }] })) as any).code === "duplicate")
  check("empty change list refused", ((await settings.set({ scope: "global", changes: [] })) as any).code === "empty")
}

console.log("read-aloud speed: a free number key above 0; the retired rate key is refused")
{
  const settings = createSettings(deps())
  const outOfRange = (await settings.set({ scope: "global", changes: [{ path: "voice.tts.speed", value: 0 }] })) as any
  check("speed 0 refused with code invalid", outOfRange.code === "invalid", outOfRange)
  const retired = (await settings.set({ scope: "global", changes: [{ path: "voice.tts.rate", value: 1.2 }] })) as any
  check("the retired rate key is not a setting", retired.status !== "accepted", retired)
  const ok = (await settings.set({ scope: "global", changes: [{ path: "voice.tts.speed", value: 1.2 }] })) as any
  check("speed 1.2 accepted without a nonce", ok.status === "accepted", ok)
  await flush()
  check("speed 1.2 written to the global config", readGlobal().plugins?.[0]?.options?.voice?.tts?.speed === 1.2, readGlobal())
}

console.log("sensitive keys: pending, then confirm with the nonce (single use)")
{
  const settings = createSettings(deps())
  const reply = (await settings.set({ scope: "global", changes: [{ path: "guard.mode", value: "enforce" }] })) as any
  check("status pending with a pendingID and nonce", reply.status === "pending" && typeof reply.pending?.pendingID === "string" && typeof reply.pending?.nonce === "string", reply)
  check("nothing written yet", queue.length === 0 && readGlobal().plugins[0].options.guard === undefined)
  const { pendingID, nonce } = reply.pending
  const stored = JSON.stringify([...storage.entries()])
  check("nonce is not stored in clear (hash only)", !stored.includes(nonce))
  check("pending change lives in storage (survives a reload)", stored.includes(pendingID))

  const wrong = (await settings.confirm({ pendingID, nonce: "not-the-nonce" })) as any
  check("wrong nonce refused", wrong.code === "nonce", wrong)

  // A reload: a new plugin instance over the same storage confirms the pending change.
  const reloaded = createSettings(deps())
  const ok = (await reloaded.confirm({ pendingID, nonce })) as any
  check("right nonce accepted after a reload", ok.status === "accepted" && ok.changed?.[0] === "guard.mode", ok)
  await flush()
  check("sensitive value written after confirm", readGlobal().plugins[0].options.guard?.mode === "enforce")
  const again = (await reloaded.confirm({ pendingID, nonce })) as any
  check("nonce is single use", again.code === "unknown", again)
  const events2 = JSON.stringify(events)
  check("no nonce or pendingID in any event", !events2.includes(nonce) && !events2.includes(pendingID))
  check("no value in any event", !events2.includes("enforce"))
}

console.log("confirm guards (addConfirmGuard): a refusal keeps the file, keep or drop, no guard unchanged")
{
  const settings = createSettings(deps())
  const reply = (await settings.set({ scope: "global", changes: [{ path: "guard.mode", value: "report" }] })) as any
  const { pendingID, nonce } = reply.pending
  let seenPaths: string[] = []
  const remove = settings.addConfirmGuard(["guard.mode"], async (pending) => {
    seenPaths = pending.changes.map((change) => change.path)
    return { ok: false, code: "busy", message: "guard says no", keep: false }
  })
  const refused = (await settings.confirm({ pendingID, nonce })) as any
  await flush()
  check("a refusing guard ends confirm with its code", refused.code === "busy" && refused.error === "guard says no" && refused.kept === false, refused)
  check("the guard sees the pending change's paths", JSON.stringify(seenPaths) === JSON.stringify(["guard.mode"]), seenPaths)
  check("a refused change is not written", readGlobal().plugins[0].options.guard?.mode === "enforce")
  check("a dropped change cannot be confirmed later", ((await settings.confirm({ pendingID, nonce })) as any).code === "unknown")
  remove()
  const next = (await settings.set({ scope: "global", changes: [{ path: "guard.mode", value: "report" }] })) as any
  const kept = await settings.addConfirmGuard(["guard.mode"], async () => ({ ok: false, code: "busy", message: "later", keep: true }))
  const held = (await settings.confirm({ pendingID: next.pending.pendingID, nonce: next.pending.nonce })) as any
  check("keep: the refusal leaves the change pending", held.code === "busy" && held.kept === true, held)
  kept()
  const done = (await settings.confirm({ pendingID: next.pending.pendingID, nonce: next.pending.nonce })) as any
  await flush()
  check("keep: after the guard is removed, the same change confirms and is written", done.status === "accepted" && readGlobal().plugins[0].options.guard?.mode === "report", done)
  const other = (await settings.set({ scope: "global", changes: [{ path: "guard.mode", value: "enforce" }] })) as any
  await settings.addConfirmGuard(["machines.providers"], async () => ({ ok: false, code: "busy", message: "other path", keep: false }))
  const unmatched = (await settings.confirm({ pendingID: other.pending.pendingID, nonce: other.pending.nonce })) as any
  await flush()
  check("a guard on another path does not touch this change", unmatched.status === "accepted", unmatched)
}

console.log("confirm guards: an ordinary confirm reads no layers; a failed read on a guarded path refuses, never throws")
{
  // The layers are read through the apex config reader, which reads the environment: once armed, any environment read throws.
  let armed = false
  const env = new Proxy({} as Record<string, string | undefined>, {
    get: () => {
      if (armed) throw new Error("layers read")
      return undefined
    },
    ownKeys: () => [],
    getOwnPropertyDescriptor: () => undefined,
  })
  const settings = createSettings({ ...deps(), env } as SettingsDeps)
  settings.addConfirmGuard(["machines.providers"], async () => ({ ok: false, code: "busy", message: "never asked", keep: true }))
  const plain = (await settings.set({ scope: "global", changes: [{ path: "guard.mode", value: "report" }] })) as any
  armed = true
  const ordinary = (await settings.confirm({ pendingID: plain.pending.pendingID, nonce: plain.pending.nonce })) as any
  armed = false
  await flush()
  check("an ordinary confirm (no guard on its path) is accepted and reads no layers", ordinary.status === "accepted" && readGlobal().plugins[0].options.guard?.mode === "report", ordinary)

  settings.addConfirmGuard(["guard.mode"], async () => ({ ok: true }))
  const guarded = (await settings.set({ scope: "global", changes: [{ path: "guard.mode", value: "enforce" }] })) as any
  armed = true
  let thrown = false
  let refused: any
  try {
    refused = await settings.confirm({ pendingID: guarded.pending.pendingID, nonce: guarded.pending.nonce })
  } catch {
    thrown = true
  }
  armed = false
  check("a failed read on a guarded path does not throw out of confirm", !thrown, refused)
  check("the failed read refuses unavailable and keeps the change pending", refused?.code === "unavailable" && refused?.kept === true, refused)
  const again = (await settings.confirm({ pendingID: guarded.pending.pendingID, nonce: guarded.pending.nonce })) as any
  await flush()
  check("once the read works, the kept change confirms", again.status === "accepted", again)
}

console.log("sensitive keys: expiry and attempts")
{
  const settings = createSettings(deps())
  const reply = (await settings.set({ scope: "global", changes: [{ path: "guard.fallback", value: "deny" }] })) as any
  clock += 5000
  const expired = (await settings.confirm({ pendingID: reply.pending.pendingID, nonce: reply.pending.nonce })) as any
  check("expired nonce refused", expired.code === "expired", expired)
  check("expired change is gone", ((await settings.confirm({ pendingID: reply.pending.pendingID, nonce: reply.pending.nonce })) as any).code === "unknown")

  clock = 1_000_000
  const second = (await settings.set({ scope: "global", changes: [{ path: "guard.fallback", value: "deny" }] })) as any
  for (let i = 0; i < 5; i++) await settings.confirm({ pendingID: second.pending.pendingID, nonce: "wrong" })
  check("dropped after the maximum wrong nonces", ((await settings.confirm({ pendingID: second.pending.pendingID, nonce: second.pending.nonce })) as any).code === "unknown")

  const third = (await settings.set({ scope: "global", changes: [{ path: "guard.keep", value: 300 }] })) as any
  const cancelled = (await settings.cancel({ pendingID: third.pending.pendingID })) as any
  check("cancel drops the pending change", cancelled.status === "cancelled")
  check("confirm after cancel refused", ((await settings.confirm({ pendingID: third.pending.pendingID, nonce: third.pending.nonce })) as any).code === "unknown")
}

console.log("project scope: sensitive keys refused, free keys go to the project's own entry")
{
  const settings = createSettings(deps())
  const refused = (await settings.set({ scope: "project", changes: [{ path: "guard.mode", value: "report" }] })) as any
  check("sensitive key refused in project scope", refused.code === "sensitive-project", refused)
  check("nothing queued for the refusal", queue.length === 0)
  const mixed = (await settings.set({ scope: "project", changes: [{ path: "tour.model", value: "p-model" }] })) as any
  check("free project key accepted", mixed.status === "accepted")
  await flush()
  const projectFile = join(proj, ".opencode", "opencode.jsonc")
  const written = parse(readFileSync(projectFile, "utf-8"), [], { allowTrailingComma: true }) as any
  check("created .opencode/opencode.jsonc with the global entry's package", written.plugins[0].package === "opencode-apex" && written.plugins[0].options.tour.model === "p-model", written)
  check("global file untouched by the project write", readGlobal().plugins[0].options.tour?.model !== "p-model")
}

console.log("secret keys: references only; a literal is refused before anything is planned, stored or replied")
{
  const settings = createSettings(deps())
  const queued = queue.length
  const literal = (await settings.set({ scope: "global", changes: [{ path: "cred.kdbx.password", value: "hunter2-literal" }] })) as any
  check("literal refused with code literal-secret", literal.code === "literal-secret" && literal.paths.includes("cred.kdbx.password"), literal)
  check("the literal is not in the reply", !JSON.stringify(literal).includes("hunter2"))
  check("nothing queued or stored for the refusal", queue.length === queued && !JSON.stringify([...storage.entries()]).includes("hunter2"))
  const header = (await settings.set({ scope: "global", changes: [{ path: "browser.headers", value: { Authorization: "Bearer abc-literal" } }] })) as any
  check("literal header refused, path names the header only", header.code === "literal-secret" && header.paths[0] === "browser.headers.Authorization" && !JSON.stringify(header).includes("abc-literal"), header)
  const pendingRef = (await settings.set({ scope: "global", changes: [{ path: "browser.headers", value: { Authorization: "Bearer ${API_TOKEN}" } }] })) as any
  check("reference (with scheme) is accepted and goes through confirm", pendingRef.status === "pending" && queue.length === queued, pendingRef)
  check("pending diff shows the reference text", JSON.stringify(pendingRef.pending.changes).includes("${API_TOKEN}"))
  await settings.confirm({ pendingID: pendingRef.pending.pendingID, nonce: pendingRef.pending.nonce })
  await flush()
  check("reference written to the file", readGlobal().plugins[0].options.browser.headers.Authorization === "Bearer ${API_TOKEN}")
  const view = (await settings.get({ scope: "global" })) as any
  const row = view.entries.find((entry: any) => entry.path === "browser.headers")
  check("get: kind reference with the reference text, set true", row.value.kind === "reference" && row.value.set === true && row.value.entries[0].reference === "Bearer ${API_TOKEN}", row.value)
  check("get: never the literal of a secret key", !JSON.stringify(view).includes("abc-literal"))
  const storedAll = JSON.stringify([...storage.entries()]) + JSON.stringify(events)
  check("no literal in storage or events", !storedAll.includes("abc-literal") && !storedAll.includes("hunter2"))

  // A literal that was already in the file (written by hand before this change): get says literal, never shows it.
  const handWritten = { plugins: [{ package: "opencode-apex", options: { redact: { key: "hex:00112233445566778899aabbccddeeff" }, guard: { mode: "enforce" } } }] }
  writeFileSync(globalFile, JSON.stringify(handWritten, null, 2))
  const legacy = (await settings.get({ scope: "global" })) as any
  const key = legacy.entries.find((entry: any) => entry.path === "redact.key")
  check("legacy literal: get says kind literal, no value", key.value.kind === "literal" && key.value.set === true && !JSON.stringify(legacy).includes("00112233445566778899"), key.value)
  check("legacy literal: a diff does not echo it either", !JSON.stringify(await settings.set({ scope: "global", changes: [{ path: "redact.key", value: "env:REDACT_KEY" }] })).includes("00112233445566778899"))
}

console.log("migrate: global opencode-apex.jsonc -> global entry (sensitive through confirm)")
{
  writeFileSync(
    join(globalDir, "opencode-apex.jsonc"),
    `// old file\n{ "plan": { "minSteps": 8 }, "guard": { "fallback": "deny" }, "obsoleteKey": 1 }\n`,
  )
  const settings = createSettings(deps())
  const reply = (await settings.migrate({ scope: "global" })) as any
  check("pending for the sensitive key, free key accepted", reply.status === "pending" && reply.moved.includes("plan.minSteps"), reply)
  check("obsolete key dropped with a notice", reply.dropped.includes("obsoleteKey"), reply.dropped)
  await flush()
  check("free key moved into the global entry", readGlobal().plugins[0].options.plan.minSteps === 8)
  check("old file kept until the pending change is confirmed", existsSync(join(globalDir, "opencode-apex.jsonc")))
  await settings.confirm({ pendingID: reply.pending.pendingID, nonce: reply.pending.nonce })
  await flush()
  check("sensitive key moved after confirm", readGlobal().plugins[0].options.guard.fallback === "deny")
  check("a key the entry already sets is not touched by the migrate", readGlobal().plugins[0].options.guard.mode === "enforce")
  check("old global file renamed to .migrated", !existsSync(join(globalDir, "opencode-apex.jsonc")) && existsSync(join(globalDir, "opencode-apex.jsonc.migrated")))
}

console.log("migrate: local opencode-apex.jsonc -> project entry, sensitive keys dropped")
{
  mkdirSync(join(proj, ".opencode"), { recursive: true })
  writeFileSync(join(proj, ".opencode", "opencode-apex.jsonc"), `{ "tour": { "model": "local-model" }, "guard": { "mode": "report" } }`)
  const settings = createSettings(deps())
  const reply = (await settings.migrate({ scope: "project" })) as any
  check("project migrate accepted, sensitive dropped", reply.status === "accepted" && reply.dropped.includes("guard.mode") && reply.moved.includes("tour.model"), reply)
  await flush()
  const written = parse(readFileSync(join(proj, ".opencode", "opencode.jsonc"), "utf-8"), [], { allowTrailingComma: true }) as any
  check("tour.model in the project entry", written.plugins[0].options.tour.model === "local-model")
  check("guard not written to the project", written.plugins[0].options.guard === undefined)
  check("local file renamed .migrated", existsSync(join(proj, ".opencode", "opencode-apex.jsonc.migrated")) && !existsSync(join(proj, ".opencode", "opencode-apex.jsonc")))
  check("nothing to migrate when no file", ((await settings.migrate({ scope: "project" })) as any).note === "nothing to migrate")
}

console.log("migrate: a literal secret is refused, never stored, and the old file is kept")
{
  writeFileSync(join(globalDir, "opencode-apex.jsonc"), `{ "tour": { "model": "from-old" }, "cred": { "kdbx": { "password": "legacy-literal-pw" } } }`)
  const settings = createSettings(deps())
  const reply = (await settings.migrate({ scope: "global" })) as any
  check("literal password refused, listed by path", reply.refused?.includes("cred.kdbx.password") && reply.status === "accepted", reply)
  check("free key still moved", reply.moved.includes("tour.model"), reply)
  check("the literal is not in the reply or in storage", !JSON.stringify(reply).includes("legacy-literal-pw") && !JSON.stringify([...storage.entries()]).includes("legacy-literal-pw"))
  await flush()
  check("the literal is not written into opencode.json", !readFileSync(globalFile, "utf-8").includes("legacy-literal-pw"))
  check("old file kept (not renamed) so the person can fix it", existsSync(join(globalDir, "opencode-apex.jsonc")))
}

console.log("RPC contract: every settings/callbacks/cred method is registered and answers")
{
  const calls: string[] = []
  const fakeCallbacks = {
    create: async (input: any) => {
      calls.push(`create:${input.name}:${input.secret ?? "none"}`)
      return { id: "cb_1", name: input.name, url: "http://x", secretFile: "/tmp/s", verify: "none", tokenIn: "header" }
    },
    list: async () => [{ id: "cb_1", name: "n", verify: "none", url: "u", pending: 0, dropped: 0, createdAt: 1 }],
    remove: async (_dir: string, id: string) => ({ deleted: id === "cb_1" }),
    messages: async () => [],
    ack: async () => ({ acked: 0 }),
  }
  const rpc = createSettingsRpc({
    ...deps(),
    directory: proj,
    version: "test",
    callbacks: fakeCallbacks as never,
    credentials: () => ({
      entries: () => [{ name: "svc", password: "pw-should-not-leak", url: "https://user:pw@host.example/api?token=tok-123", kind: "login" }],
    }),
  })
  const declared = Object.keys((UI_RPC_DEFINITION as any).methods).filter((name) => /^(settings|callbacks)\.|^cred\.list$/.test(name))
  check("every settings/callbacks/cred.list method is declared", declared.length === 11, declared)
  check("every declared method has a handler", declared.every((name) => typeof rpc.handlers[name] === "function"), declared.filter((n) => !rpc.handlers[n]))

  const createSecret = (await rpc.handlers["callbacks.create"]!({ name: "hook", secret: "shh" })) as any
  check("callbacks.create refuses a secret", createSecret.code === "secret" && !calls.some((c) => c.includes("shh")), createSecret)
  const created = (await rpc.handlers["callbacks.create"]!({ name: "hook", verify: "none" })) as any
  check("callbacks.create passes name only, no secret", created.id === "cb_1" && calls.includes("create:hook:none"), calls)
  check("callbacks.delete needs idOrName", ((await rpc.handlers["callbacks.delete"]!({})) as any).code === "invalid")
  check("callbacks.delete removes", ((await rpc.handlers["callbacks.delete"]!({ idOrName: "cb_1" })) as any).deleted === true)
  check("callbacks.list returns the list", ((await rpc.handlers["callbacks.list"]!({})) as any).callbacks.length === 1)
  const creds = JSON.stringify(await rpc.handlers["cred.list"]!({}))
  check("cred.list has no password, no query string", !creds.includes("pw-should-not-leak") && !creds.includes("tok-123") && creds.includes("svc"), creds)
  const schema = (await rpc.handlers["settings.schema"]!({})) as any
  check("settings.schema lists every key", schema.entries.length > 100)
}

console.log("settings page: a reload hands old fields back by creation order; Discard leaves nothing staged")
{
  type Tree = { kind: string; props: Record<string, unknown>; children: Tree[] }
  const page = (await import("./settings-search-load.test.js")) as typeof import("./settings-search-load.test.js")
  const rows = page.previewRows()
  const fieldsOf = (tree: Tree) => page.walk(tree).filter((item) => item.kind === "field" && String(item.props.key ?? "").startsWith("field-"))
  const textsOf = (tree: Tree) => new Map(fieldsOf(tree).map((item) => [String(item.props.key), (item.props.editor as { Text(): string }).Text()]))
  const staged = (tree: Tree) => page.walk(tree).some((item) => item.props.key === "apply-bar")
  // Every field drawn makes its editor on the first draw; the second draw is what a person sees next.
  const drawFor = (opened: Awaited<ReturnType<typeof page.openPage>>, query: string) => (opened.search.SetText(query), opened.draw(), opened.draw() as Tree)
  const cleanTexts = async (query: string) => textsOf(drawFor(await page.openPage(rows), query))
  const fields: import("./settings-search-load.test.js").HostField[] = []
  const before = await page.openPage(rows, { fields })
  // More fields than the reloaded page makes before Discard, so the fields Discard makes again are old ones too.
  for (const query of ["puerta", "url", "segundos", "e", "a", "o", "i"]) drawFor(before, query)
  // The reload: new code, the same host fields, editors numbered from 0 again, drawn in another order.
  const after = await page.openPage(rows, { fields })
  check("the reloaded page's search field starts empty", after.search.Text() === "")
  for (const query of ["segundos", "url", "puerta"]) {
    const tree = drawFor(after, query)
    const want = await cleanTexts(query)
    const got = textsOf(tree)
    check(`after a reload, "${query}": every field shows its own value`, want.size > 0 && got.size === want.size && [...want].every(([key, text]) => got.get(key) === text), { want: [...want], got: [...got] })
    check(`after a reload, "${query}": nothing staged`, !staged(tree))
  }
  let tree = drawFor(after, "puerta")
  for (const item of fieldsOf(tree).slice(0, 2)) (item.props.editor as { SetText(text: string): void }).SetText("typed by hand")
  tree = after.draw() as Tree
  check("typed text is staged and survives a redraw", staged(tree) && [...textsOf(tree).values()].filter((text) => text === "typed by hand").length === 2)
  const discard = page.walk(tree).find((item) => item.kind === "button" && item.props.text === "Descartar")
  ;(discard?.props.onPress as (() => void) | undefined)?.()
  tree = drawFor(after, "puerta")
  const want = await cleanTexts("puerta")
  check("Discard: nothing staged", discard !== undefined && !staged(tree))
  check("Discard: every field shows its stored value", [...want].every(([key, text]) => textsOf(tree).get(key) === text), { want: [...want], got: [...textsOf(tree)] })
}

const restore = quiet()
restore()
rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

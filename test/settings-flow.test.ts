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
  const reply = (await settings.set({ scope: "global", changes: [{ path: "plan.minSteps", value: 6 }] })) as any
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

console.log("reply contract: no value in the RPC reply for secrets, pending diff redacts them")
{
  const settings = createSettings(deps())
  const reply = (await settings.set({ scope: "global", changes: [{ path: "cred.kdbx.password", value: "hunter2-secret" }] })) as any
  check("sensitive secret: diff shows <redacted>", JSON.stringify(reply.pending.changes).includes("<redacted>") && !JSON.stringify(reply.pending.changes).includes("hunter2"), reply.pending.changes)
}

console.log("migrate: global opencode-apex.jsonc -> global entry (sensitive through confirm)")
{
  writeFileSync(
    join(globalDir, "opencode-apex.jsonc"),
    `// old file\n{ "plan": { "minSteps": 8 }, "guard": { "mode": "enforce" }, "obsoleteKey": 1 }\n`,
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
  check("sensitive key moved after confirm", readGlobal().plugins[0].options.guard.mode === "enforce")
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
  check("every settings/callbacks/cred.list method is declared", declared.length === 10, declared)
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

const restore = quiet()
restore()
rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

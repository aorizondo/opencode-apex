/**
 * settings.migrate keeps the effective config (core/settings.ts migrationChanges): keys set in both files, objects
 * and lists present in both, the lower global file, project scope merging into what the target has. Also: 2.0.1
 * loading parity fixtures (a global entry with no project entry; a global entry plus an old global
 * opencode-apex.jsonc) against the 2.0.1 loader when that checkout is present. Temp dirs only.
 * Run: bun test/settings-migrate.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "jsonc-parser"
import { loadApexConfig } from "../core/config.js"
import { createSettings } from "../core/settings.js"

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

const base = mkdtempSync(join(tmpdir(), "apex-s37-migrate-"))
const originalWarn = console.warn
console.warn = () => undefined

let counter = 0
function makeCase(env: Record<string, string | undefined> = {}) {
  const root = join(base, `case-${++counter}`)
  const home = join(root, "home")
  const configDir = join(root, "xdg")
  const globalDir = join(configDir, "opencode")
  const proj = join(home, "proj")
  mkdirSync(join(proj, ".git"), { recursive: true })
  mkdirSync(globalDir, { recursive: true })
  const storage = new Map<string, unknown>()
  const queue: (() => Promise<void>)[] = []
  const settings = createSettings({
    projectDir: proj,
    home,
    configDir,
    env,
    systemDir: null,
    storage: { get: async (key) => storage.get(key), set: async (key, value) => void storage.set(key, value) },
    schedule: (job) => queue.push(job),
  })
  const load = async (options?: Record<string, unknown>) => (await loadApexConfig({ projectDir: proj, home, configDir, env, systemDir: null, options })).config
  return {
    home,
    configDir,
    globalDir,
    proj,
    settings,
    load,
    env,
    flush: async () => {
      for (const job of queue.splice(0)) await job()
    },
    readJson: (file: string) => parse(readFileSync(file, "utf-8"), [], { allowTrailingComma: true }) as any,
  }
}

const entry = (options: Record<string, unknown>, pkg = "opencode-apex") => ({ plugins: [{ package: pkg, options }] })
const writeJson = (file: string, value: unknown) => {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}
/** Key order does not matter: a migrate may write an object's keys in another order. */
const canon = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canon).join(",")}]`
    : value !== null && typeof value === "object"
      ? `{${Object.keys(value as object)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${canon((value as Record<string, unknown>)[key])}`)
          .join(",")}}`
      : JSON.stringify(value)
const same = (a: unknown, b: unknown) => canon(a) === canon(b)

/** Runs a migrate and, for a pending reply, confirms it; then applies the queued writes. */
async function migrateAll(c: ReturnType<typeof makeCase>, scope: "global" | "project") {
  const reply = (await c.settings.migrate({ scope })) as any
  await c.flush()
  if (reply.pending) {
    const confirmed = (await c.settings.confirm({ pendingID: reply.pending.pendingID, nonce: reply.pending.nonce })) as any
    if (confirmed.error) throw new Error(`confirm failed: ${JSON.stringify(confirmed)}`)
    await c.flush()
  }
  return reply
}

console.log("global migrate: keys set in both files and objects present in both keep the effective config")
{
  const c = makeCase()
  const globalJson = join(c.globalDir, "opencode.json")
  writeJson(globalJson, entry({
    plan: { minSteps: 5 },
    tour: { model: "entry-model" },
    agents: { librarian: { promptAppend: "entry-lib" } },
    swarm: { agents: { fixer: { model: "entry/fixer" } } },
    guard: { mode: "enforce" },
  }))
  writeFileSync(
    join(c.globalDir, "opencode-apex.jsonc"),
    JSON.stringify({
      plan: { minSteps: 2, reminderEvery: 7 },
      tour: { model: "old-model", notice: false },
      agents: { librarian: { promptAppend: "old-lib" }, advisor: { promptAppend: "old-adv" } },
      swarm: { agents: { fixer: { model: "old/fixer" }, researcher: { model: "old/res" } } },
      guard: { mode: "report", keep: 300 },
    }),
  )
  const before = await c.load()
  check("before: the entry wins over the old file on every shared key", before.plan.minSteps === 5 && before.tour.model === "entry-model" && before.guard.mode === "enforce")
  const reply = await migrateAll(c, "global")
  const after = await c.load()
  check("effective config identical before and after the migrate", same(before, after), { before: before.plan, after: after.plan })
  check("kept values: entry wins, old-only keys carried over", after.plan.minSteps === 5 && after.plan.reminderEvery === 7 && after.tour.model === "entry-model" && after.tour.notice === false)
  check("objects merged: entry's librarian, old advisor", after.agents.librarian?.promptAppend === "entry-lib" && after.agents.advisor?.promptAppend === "old-adv", after.agents)
  check("nested records merged: entry's fixer, old researcher", (after.swarm.agents.fixer?.model as any) === "entry/fixer" && (after.swarm.agents.researcher?.model as any) === "old/res", after.swarm.agents)
  check("sensitive: the entry's guard.mode kept, the old-only guard.keep moved", after.guard.mode === "enforce" && after.guard.keep === 300)
  const written = c.readJson(globalJson).plugins[0].options
  check("the entry itself still holds its own values", written.plan.minSteps === 5 && written.tour.model === "entry-model" && written.agents.librarian.promptAppend === "entry-lib" && written.swarm.agents.fixer.model === "entry/fixer")
  const skipped: string[] = reply.skipped
  check(
    "skipped keys are returned (deep paths)",
    ["plan.minSteps", "tour.model", "agents.librarian.promptAppend", "swarm.agents.fixer.model", "guard.mode"].every((path) => skipped.includes(path)),
    skipped,
  )
  check("moved lists only what was written", reply.moved.includes("plan.reminderEvery") && reply.moved.includes("agents") && !reply.moved.includes("plan.minSteps") && !reply.moved.includes("tour.model"), reply.moved)
  check("the reply says why keys were skipped", typeof reply.note === "string" && reply.note.includes("skipped"), reply.note)
  check("old file renamed .migrated (its values stay there)", existsSync(join(c.globalDir, "opencode-apex.jsonc.migrated")) && !existsSync(join(c.globalDir, "opencode-apex.jsonc")))
}

console.log("global migrate: a key set by the lower of two global files is skipped (the old file sits below both)")
{
  const c = makeCase()
  writeJson(join(c.globalDir, "opencode.json"), entry({ plan: { minSteps: 4 }, tour: { model: "json-model" } }))
  writeFileSync(join(c.globalDir, "opencode.jsonc"), `// later\n{ "plugins": [ { "package": "opencode-apex", "options": { "plan": { "closeCheck": false } } } ] }\n`)
  writeFileSync(join(c.globalDir, "opencode-apex.jsonc"), JSON.stringify({ tour: { model: "old-model" }, plan: { minSteps: 1, reminderEvery: 6 } }))
  const before = await c.load()
  check("before: opencode.json beats the old file", before.tour.model === "json-model" && before.plan.minSteps === 4)
  const reply = await migrateAll(c, "global")
  const after = await c.load()
  check("effective identical (the migrate writes into the jsonc, which wins over opencode.json)", same(before, after), { before: before.tour, after: after.tour })
  check("the key opencode.json sets is skipped, not copied into the winning jsonc", reply.skipped.includes("tour.model") && reply.skipped.includes("plan.minSteps"), reply.skipped)
  check("only the old-only key reached the jsonc", c.readJson(join(c.globalDir, "opencode.jsonc")).plugins[0].options.plan.reminderEvery === 6 && c.readJson(join(c.globalDir, "opencode.jsonc")).plugins[0].options.tour === undefined)
}

console.log("global migrate: OPENCODE_CONFIG does not shadow: its keys still move into the global entry")
{
  const root = join(base, "override-case")
  const file = join(root, "custom.json")
  writeJson(file, entry({ tour: { model: "override-model" } }))
  const c = makeCase({ OPENCODE_CONFIG: file })
  writeJson(join(c.globalDir, "opencode.json"), entry({ plan: { minSteps: 3 } }))
  writeFileSync(join(c.globalDir, "opencode-apex.jsonc"), JSON.stringify({ tour: { model: "old-model" }, plan: { reminderEvery: 2 } }))
  const before = await c.load()
  const reply = await migrateAll(c, "global")
  const after = await c.load()
  check("effective identical with OPENCODE_CONFIG set", same(before, after) && after.tour.model === "override-model" && after.plan.reminderEvery === 2)
  check("the key only OPENCODE_CONFIG sets is not skipped, it moves for other sessions", !reply.skipped.includes("tour.model") && reply.moved.includes("tour.model"), reply)
  check("it is written into the global entry", c.readJson(join(c.globalDir, "opencode.json")).plugins[0].options.tour.model === "old-model")
}

console.log("global migrate: a list key (events.subscriptions) is skipped when the entry has one, moved when it has none")
{
  const sub = (agent: string) => ({ agent, filters: [], deliverAs: "synthetic" })
  const withEntry = makeCase()
  writeJson(join(withEntry.globalDir, "opencode.json"), entry({ events: { subscriptions: [sub("entry-agent")] } }))
  writeFileSync(join(withEntry.globalDir, "opencode-apex.jsonc"), JSON.stringify({ events: { subscriptions: [sub("old-agent")] } }))
  const before = await withEntry.load()
  const reply = await migrateAll(withEntry, "global")
  const after = await withEntry.load()
  check("list: effective identical, the entry's list wins as before", same(before, after) && after.events.subscriptions[0]?.agent === "entry-agent", after.events.subscriptions)
  check("list: skipped, and the old list is not written into the entry", reply.skipped.includes("events.subscriptions") && withEntry.readJson(join(withEntry.globalDir, "opencode.json")).plugins[0].options.events.subscriptions[0].agent === "entry-agent", reply)

  const without = makeCase()
  writeJson(join(without.globalDir, "opencode.json"), entry({ plan: { minSteps: 3 } }))
  writeFileSync(join(without.globalDir, "opencode-apex.jsonc"), JSON.stringify({ events: { subscriptions: [sub("old-agent")] } }))
  const beforeNo = await without.load()
  await migrateAll(without, "global")
  const afterNo = await without.load()
  check("list: moved whole when the entry has none, effective identical", same(beforeNo, afterNo) && afterNo.events.subscriptions[0]?.agent === "old-agent")
}

console.log("global migrate: extras.mcp in both files merges per server, the entry wins")
{
  const c = makeCase()
  writeJson(join(c.globalDir, "opencode.json"), entry({ extras: { mcp: { shared: { type: "remote", url: "https://entry.example.com" } } } }))
  writeFileSync(
    join(c.globalDir, "opencode-apex.jsonc"),
    JSON.stringify({ extras: { mcp: { shared: { type: "remote", url: "https://old.example.com" }, extra: { type: "local", command: ["x"] } } } }),
  )
  const before = await c.load()
  await migrateAll(c, "global")
  const after = await c.load()
  check("effective identical", same(before, after))
  check("the entry's server kept its url, the old-only server arrived", (after.extras.mcp.shared as any).url === "https://entry.example.com" && (after.extras.mcp.extra as any).type === "local", after.extras.mcp)
}

console.log("project migrate: values are deep-merged into what the project entry already has")
{
  const c = makeCase()
  // 2.5.0-beta.1: the trust gate asks by default; this case is about merging repository files, so the person says "always" (as in 2.4).
  writeJson(join(c.globalDir, "opencode.json"), entry({ tour: { model: "global-model" }, projectConfig: { trust: "always" } }))
  writeJson(join(c.proj, "opencode.json"), entry({ plan: { minSteps: 7 }, agents: { a: { promptAppend: "proj-a" } }, swarm: { agents: { fixer: { model: "proj/fixer" } } } }))
  mkdirSync(join(c.proj, ".opencode"), { recursive: true })
  writeFileSync(
    join(c.proj, ".opencode", "opencode-apex.jsonc"),
    JSON.stringify({ plan: { minSteps: 9, reminderEvery: 3 }, agents: { b: { promptAppend: "local-b" } }, swarm: { agents: { researcher: { model: "local/res" } } } }),
  )
  const before = await c.load()
  check("before: the old local file wins over the project entry, agents merged", before.plan.minSteps === 9 && before.agents.a?.promptAppend === "proj-a" && before.agents.b?.promptAppend === "local-b")
  const reply = await migrateAll(c, "project")
  const after = await c.load()
  check("effective config identical before and after", same(before, after))
  const written = c.readJson(join(c.proj, "opencode.json")).plugins[0].options
  check("the project entry keeps what it had and gains the old values", written.agents.a.promptAppend === "proj-a" && written.agents.b.promptAppend === "local-b" && written.swarm.agents.fixer.model === "proj/fixer" && written.swarm.agents.researcher.model === "local/res", written)
  check("the old value wins on a shared scalar (as before)", written.plan.minSteps === 9 && written.plan.reminderEvery === 3)
  check("moved lists the written keys, nothing is skipped in project scope", reply.moved.includes("agents") && reply.skipped.length === 0, reply)
  check("local file renamed", existsSync(join(c.proj, ".opencode", "opencode-apex.jsonc.migrated")))
}

console.log("a confirm re-merges against the files as they are then")
{
  const c = makeCase()
  const file = join(c.globalDir, "opencode.json")
  writeJson(file, entry({ plan: { minSteps: 3 } }))
  writeFileSync(join(c.globalDir, "opencode-apex.jsonc"), JSON.stringify({ guard: { mode: "report", keep: 300 } }))
  const reply = (await c.settings.migrate({ scope: "global" })) as any
  check("pending for the sensitive keys", reply.status === "pending", reply)
  // Between the migrate and the confirm, the person sets guard.mode in the entry: the old value must not overwrite it.
  writeJson(file, entry({ plan: { minSteps: 3 }, guard: { mode: "enforce" } }))
  const confirmed = (await c.settings.confirm({ pendingID: reply.pending.pendingID, nonce: reply.pending.nonce })) as any
  await c.flush()
  const options = c.readJson(file).plugins[0].options
  check("accepted", confirmed.status === "accepted", confirmed)
  check("the value set meanwhile is kept, the old-only key is added", options.guard.mode === "enforce" && options.guard.keep === 300, options)
}

console.log("2.0.1 loading parity: a global entry with no project entry; a global entry plus an old global jsonc")
{
  // ctx.options is the entry OpenCode loaded: with no project entry, that is the global entry's options.
  const entryOptions = {
    plan: { minSteps: 5 },
    tour: { model: "entry-model" },
    agents: { librarian: { promptAppend: "entry-lib" } },
    guard: { mode: "enforce" },
  }
  const oldOptions = {
    plan: { minSteps: 2, reminderEvery: 7 },
    tour: { model: "old-model", notice: false },
    agents: { advisor: { promptAppend: "old-adv" } },
    guard: { mode: "report", keep: 300 },
  }
  const legacyPath = "/workspace/opencode-apex/core/config.ts"
  type Legacy = { loadApexConfig: (input: any) => Promise<{ config: unknown }>; resetSensitiveConfigWarnings: () => void }
  let legacy = null as Legacy | null
  if (existsSync(legacyPath)) {
    try {
      legacy = (await import(legacyPath)) as Legacy
    } catch {
      legacy = null
    }
  }
  if (!legacy) console.log("  (2.0.1 checkout not available: comparing against fixed expectations only)")

  for (const fixture of [
    { name: "global entry, no project entry", withOld: false },
    { name: "global entry + old global opencode-apex.jsonc", withOld: true },
  ]) {
    const c = makeCase()
    writeJson(join(c.globalDir, "opencode.json"), entry(entryOptions))
    if (fixture.withOld) writeFileSync(join(c.globalDir, "opencode-apex.jsonc"), JSON.stringify(oldOptions))
    const now = await c.load(entryOptions)
    check(`${fixture.name}: entry wins over the old file on shared keys`, now.plan.minSteps === 5 && now.tour.model === "entry-model" && now.guard.mode === "enforce" && now.agents.librarian?.promptAppend === "entry-lib")
    check(`${fixture.name}: old-only keys still apply`, fixture.withOld ? now.plan.reminderEvery === 7 && now.guard.keep === 300 && now.agents.advisor?.promptAppend === "old-adv" : now.plan.reminderEvery !== 7)
    if (legacy) {
      legacy.resetSensitiveConfigWarnings()
      const old = (await legacy.loadApexConfig({ projectDir: c.proj, home: c.home, configDir: c.configDir, env: {}, options: entryOptions })).config as any
      // The schema gained keys and defaults since 2.0.1 (agents, plan.reminderEvery): compare the keys both versions have.
      const project = (config: any) => ({
        minSteps: config.plan.minSteps,
        model: config.tour.model,
        notice: config.tour.notice,
        mode: config.guard.mode,
        keep: config.guard.keep,
      })
      check(`${fixture.name}: same effective values as the 2.0.1 loader`, same(project(old), project(now)), { old: project(old), now: project(now) })
    }
  }
}

console.warn = originalWarn
rmSync(base, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

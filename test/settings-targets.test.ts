/**
 * Where a settings write goes (core/settings.ts targetOf) and the hardening around it: a write never adds an apex
 * entry in a scope apex is not loaded from, the later global file wins, relative local-path entries, concurrent
 * confirms, a retry after a failed plan, ignoredFrom without a trusted winner, per-value secret checks and edits,
 * and URL tokens. Temp dirs and in-memory storage only. Run: bun test/settings-targets.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "jsonc-parser"
import { readApexEntries } from "../core/config.js"
import { createSettings, scrubUrl } from "../core/settings.js"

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

const base = mkdtempSync(join(tmpdir(), "apex-s37-targets-"))
const originalWarn = console.warn
console.warn = () => undefined

interface Case {
  root: string
  home: string
  configDir: string
  globalDir: string
  proj: string
  queue: (() => Promise<void>)[]
  storage: Map<string, unknown>
  events: { name: string; data: Record<string, unknown> }[]
  settings: ReturnType<typeof createSettings>
  flush: () => Promise<void>
  readJson: (file: string) => any
}

let counter = 0
/** A fresh world: global dir, project dir, in-memory storage, a manual write queue. */
function makeCase(env: Record<string, string | undefined> = {}, systemDir: string | null = null): Case {
  const root = join(base, `case-${++counter}`)
  const home = join(root, "home")
  const configDir = join(root, "xdg")
  const globalDir = join(configDir, "opencode")
  const proj = join(home, "proj")
  mkdirSync(join(proj, ".git"), { recursive: true })
  mkdirSync(globalDir, { recursive: true })
  const storage = new Map<string, unknown>()
  const queue: (() => Promise<void>)[] = []
  const events: { name: string; data: Record<string, unknown> }[] = []
  const settings = createSettings({
    projectDir: proj,
    home,
    configDir,
    env,
    systemDir,
    storage: { get: async (key) => storage.get(key), set: async (key, value) => void storage.set(key, value) },
    emit: (name, data) => events.push({ name, data }),
    schedule: (job) => queue.push(job),
  })
  return {
    root,
    home,
    configDir,
    globalDir,
    proj,
    queue,
    storage,
    events,
    settings,
    flush: async () => {
      for (const job of queue.splice(0)) await job()
    },
    readJson: (file) => parse(readFileSync(file, "utf-8"), [], { allowTrailingComma: true }),
  }
}

const entry = (options: Record<string, unknown> = {}, pkg = "opencode-apex") => ({ plugins: [{ package: pkg, options }] })
const writeJson = (file: string, value: unknown) => {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}

console.log("global write, no source has an apex entry: refused until the person allows creating one")
{
  const c = makeCase()
  const view = (await c.settings.get({ scope: "global" })) as any
  check("get: target says createIfMissing and needsCreateOk", view.target.createIfMissing === true && view.target.needsCreateOk === true && !view.target.refused, view.target)
  const refused = (await c.settings.set({ scope: "global", changes: [{ path: "plan.minSteps", value: 6 }] })) as any
  check("set without createEntry: code create-entry, names the file", refused.code === "create-entry" && refused.target.file === join(c.globalDir, "opencode.json"), refused)
  check("nothing queued, no file created", c.queue.length === 0 && !existsSync(join(c.globalDir, "opencode.json")))
  const sensitive = (await c.settings.set({ scope: "global", changes: [{ path: "guard.mode", value: "report" }] })) as any
  check("a sensitive set is refused before a nonce is issued", sensitive.code === "create-entry" && !JSON.stringify(sensitive).includes("nonce") && c.storage.size === 0, sensitive)
  const ok = (await c.settings.set({ scope: "global", createEntry: true, changes: [{ path: "plan.minSteps", value: 6 }] })) as any
  await c.flush()
  const written = c.readJson(join(c.globalDir, "opencode.json"))
  check("createEntry: written with a new global entry", ok.status === "accepted" && written.plugins[0].package === "opencode-apex" && written.plugins[0].options.plan.minSteps === 6, written)
  check("the next write needs no OK (an entry exists now)", ((await c.settings.set({ scope: "global", changes: [{ path: "plan.minSteps", value: 7 }] })) as any).status === "accepted")
}

console.log("sensitive + createEntry: the OK travels with the pending change")
{
  const c = makeCase()
  const reply = (await c.settings.set({ scope: "global", createEntry: true, changes: [{ path: "guard.mode", value: "report" }] })) as any
  check("pending issued", reply.status === "pending", reply)
  const confirmed = (await c.settings.confirm({ pendingID: reply.pending.pendingID, nonce: reply.pending.nonce })) as any
  await c.flush()
  check("confirm creates the entry and writes", confirmed.status === "accepted" && c.readJson(join(c.globalDir, "opencode.json")).plugins[0].options.guard.mode === "report", confirmed)
}

console.log("global write: the global entry exists, or the later global file wins")
{
  const c = makeCase()
  writeJson(join(c.globalDir, "opencode.json"), entry({ plan: { minSteps: 1 } }))
  await c.settings.set({ scope: "global", changes: [{ path: "plan.minSteps", value: 2 }] })
  await c.flush()
  check("one global file: written there", c.readJson(join(c.globalDir, "opencode.json")).plugins[0].options.plan.minSteps === 2)

  const both = makeCase()
  writeJson(join(both.globalDir, "opencode.json"), entry({ plan: { minSteps: 1 } }))
  writeFileSync(join(both.globalDir, "opencode.jsonc"), `// later file\n{ "plugins": [ { "package": "opencode-apex", "options": { "plan": { "minSteps": 5 } } } ] }\n`)
  const view = (await both.settings.get({ scope: "global" })) as any
  check("get: the target is the later file (jsonc)", view.target.file === join(both.globalDir, "opencode.jsonc"), view.target)
  check("get: the effective value is the jsonc one", view.entries.find((e: any) => e.path === "plan.minSteps").value === 5)
  await both.settings.set({ scope: "global", changes: [{ path: "plan.minSteps", value: 9 }] })
  await both.flush()
  check("written to opencode.jsonc, the file the merge reads last", both.readJson(join(both.globalDir, "opencode.jsonc")).plugins[0].options.plan.minSteps === 9)
  check("opencode.json untouched", both.readJson(join(both.globalDir, "opencode.json")).plugins[0].options.plan.minSteps === 1)
  check("the comment of the jsonc survives", readFileSync(join(both.globalDir, "opencode.jsonc"), "utf-8").includes("// later file"))
}

console.log("global write: the entry lives in OPENCODE_CONFIG")
{
  const root = join(base, "override")
  const file = join(root, "custom.json")
  writeJson(file, entry({ plan: { minSteps: 3 } }))
  const c = makeCase({ OPENCODE_CONFIG: file })
  const view = (await c.settings.get({ scope: "global" })) as any
  check("get: target is the OPENCODE_CONFIG file, nothing to create", view.target.file === file && view.target.createIfMissing === false && !view.target.refused, view.target)
  const reply = (await c.settings.set({ scope: "global", changes: [{ path: "plan.minSteps", value: 4 }] })) as any
  await c.flush()
  check("written to OPENCODE_CONFIG", reply.status === "accepted" && c.readJson(file).plugins[0].options.plan.minSteps === 4, reply)
  check("no global opencode.json was created", !existsSync(join(c.globalDir, "opencode.json")) && !existsSync(join(c.globalDir, "opencode.jsonc")))
}

console.log("global write refused: apex is loaded only from a project file, OPENCODE_CONFIG_CONTENT or managed config")
{
  const fromProject = makeCase()
  writeJson(join(fromProject.proj, "opencode.json"), entry({ plan: { minSteps: 2 } }))
  const view = (await fromProject.settings.get({ scope: "global" })) as any
  check("get: target refused with no-entry", view.target.refused?.code === "no-entry" && view.target.needsCreateOk === false, view.target)
  check("get: every row of the refused scope is read-only with the reason", view.entries.every((e: any) => e.readOnly === true && typeof e.readOnlyReason === "string"))
  const reply = (await fromProject.settings.set({ scope: "global", createEntry: true, changes: [{ path: "plan.minSteps", value: 3 }] })) as any
  check("project-only: global write refused with no-entry, even with createEntry", reply.code === "no-entry", reply)
  check("project-only: no global file created, nothing queued", !existsSync(join(fromProject.globalDir, "opencode.json")) && fromProject.queue.length === 0)
  const migrateReply = (await fromProject.settings.migrate({ scope: "global" })) as any
  check("a global migrate with no old file is a no-op", migrateReply.note === "nothing to migrate")
  writeFileSync(join(fromProject.globalDir, "opencode-apex.jsonc"), `{ "plan": { "minSteps": 8 } }`)
  const refusedMigrate = (await fromProject.settings.migrate({ scope: "global" })) as any
  check("a global migrate is refused too, the old file is kept", refusedMigrate.code === "no-entry" && existsSync(join(fromProject.globalDir, "opencode-apex.jsonc")), refusedMigrate)
  const projectWrite = (await fromProject.settings.set({ scope: "project", changes: [{ path: "plan.minSteps", value: 4 }] })) as any
  await fromProject.flush()
  check("the project scope still writes into the project entry", projectWrite.status === "accepted" && fromProject.readJson(join(fromProject.proj, "opencode.json")).plugins[0].options.plan.minSteps === 4)

  const content = JSON.stringify(entry({ plan: { minSteps: 2 } }))
  const fromContent = makeCase({ OPENCODE_CONFIG_CONTENT: content })
  const contentReply = (await fromContent.settings.set({ scope: "global", createEntry: true, changes: [{ path: "plan.minSteps", value: 3 }] })) as any
  check("OPENCODE_CONFIG_CONTENT only: global write refused with no-entry", contentReply.code === "no-entry" && !existsSync(join(fromContent.globalDir, "opencode.json")), contentReply)

  const managed = join(base, "managed-etc")
  writeJson(join(managed, "opencode.json"), entry({ plan: { minSteps: 2 } }))
  const fromManaged = makeCase({}, managed)
  const managedReply = (await fromManaged.settings.set({ scope: "global", createEntry: true, changes: [{ path: "tour.model", value: "x" }] })) as any
  check("managed config only: global write refused with no-entry", managedReply.code === "no-entry" && !existsSync(join(fromManaged.globalDir, "opencode.json")), managedReply)
}

console.log("project write: the new project entry copies the package string apex is loaded with")
{
  const pinned = makeCase()
  writeJson(join(pinned.globalDir, "opencode.json"), entry({}, "opencode-apex@2.0.1"))
  await pinned.settings.set({ scope: "project", changes: [{ path: "tour.model", value: "p" }] })
  await pinned.flush()
  check("a pinned version is copied as written", pinned.readJson(join(pinned.proj, ".opencode", "opencode.jsonc")).plugins[0].package === "opencode-apex@2.0.1")

  const relative = makeCase()
  const checkout = join(relative.globalDir, "apex-checkout")
  mkdirSync(checkout, { recursive: true })
  writeJson(join(checkout, "package.json"), { name: "opencode-apex", version: "2.1.0" })
  writeJson(join(relative.globalDir, "opencode.json"), entry({}, "./apex-checkout"))
  const view = (await relative.settings.get({ scope: "global" })) as any
  check("a relative local-path global entry is recognised from the config file's folder", view.target.file === join(relative.globalDir, "opencode.json") && view.target.createIfMissing === false, view.target)
  await relative.settings.set({ scope: "project", changes: [{ path: "tour.model", value: "p" }] })
  await relative.flush()
  const projectEntry = relative.readJson(join(relative.proj, ".opencode", "opencode.jsonc")).plugins[0]
  check("the relative path is made absolute before it is copied into the project entry", projectEntry.package === checkout, projectEntry)

  const parent = makeCase()
  writeJson(join(parent.home, "opencode.json"), entry({}, "opencode-apex@1.2.3"))
  await parent.settings.set({ scope: "project", changes: [{ path: "tour.model", value: "p" }] })
  await parent.flush()
  check("apex loaded only from a parent folder's file: its package string is used", parent.readJson(join(parent.proj, ".opencode", "opencode.jsonc")).plugins[0].package === "opencode-apex@1.2.3")
}

console.log("relative local-path entries resolve from the config file's folder, not the working directory")
{
  const root = join(base, "relative")
  const global = join(root, "xdg", "opencode")
  const proj = join(root, "home", "proj")
  mkdirSync(join(proj, ".git"), { recursive: true })
  mkdirSync(join(proj, "vendor", "apex"), { recursive: true })
  writeJson(join(proj, "vendor", "apex", "package.json"), { name: "opencode-apex" })
  mkdirSync(join(proj, ".opencode", "tools", "other"), { recursive: true })
  writeJson(join(proj, ".opencode", "tools", "other", "package.json"), { name: "some-other" })
  writeJson(join(proj, "opencode.json"), { plugins: [{ package: "./vendor/apex", options: { plan: { minSteps: 11 } } }] })
  writeJson(join(proj, ".opencode", "opencode.json"), { plugins: [{ package: "./tools/other", options: { plan: { minSteps: 12 } } }] })
  mkdirSync(global, { recursive: true })
  const before = process.cwd()
  process.chdir(tmpdir())
  try {
    const entries = await readApexEntries({ projectDir: proj, home: join(root, "home"), configDir: join(root, "xdg"), env: {}, systemDir: null })
    check("./vendor/apex counts from the project file's folder", entries.some((e) => (e.options.plan as any)?.minSteps === 11), entries)
    check("a relative path of another plugin is not apex", !entries.some((e) => (e.options.plan as any)?.minSteps === 12))
  } finally {
    process.chdir(before)
  }
}

console.log("two concurrent confirms: exactly one passes")
{
  const c = makeCase()
  writeJson(join(c.globalDir, "opencode.json"), entry({}))
  const reply = (await c.settings.set({ scope: "global", changes: [{ path: "guard.mode", value: "report" }] })) as any
  const { pendingID, nonce } = reply.pending
  const results = (await Promise.all([c.settings.confirm({ pendingID, nonce }), c.settings.confirm({ pendingID, nonce })])) as any[]
  const accepted = results.filter((r) => r.status === "accepted")
  check("one accepted, the other unknown", accepted.length === 1 && results.filter((r) => r.code === "unknown").length === 1, results)
  await c.flush()
  check("one write queued and applied", c.readJson(join(c.globalDir, "opencode.json")).plugins[0].options.guard.mode === "report")
  const five = await Promise.all(Array.from({ length: 5 }, () => c.settings.confirm({ pendingID, nonce })))
  check("later confirms stay unknown", five.every((r: any) => r.code === "unknown"))
}

console.log("a confirm whose plan fails keeps the pending change, so a retry works")
{
  const c = makeCase()
  const file = join(c.globalDir, "opencode.json")
  writeJson(file, entry({}))
  const reply = (await c.settings.set({ scope: "global", changes: [{ path: "guard.mode", value: "report" }] })) as any
  const { pendingID, nonce } = reply.pending
  const good = readFileSync(file, "utf-8")
  writeFileSync(file, "{ not json")
  const failedConfirm = (await c.settings.confirm({ pendingID, nonce })) as any
  check("unparsable file: confirm fails with a code", failedConfirm.code === "unparsable", failedConfirm)
  writeFileSync(file, good)
  const retried = (await c.settings.confirm({ pendingID, nonce })) as any
  await c.flush()
  check("retry with the same nonce works once the file is fixed", retried.status === "accepted" && c.readJson(file).plugins[0].options.guard.mode === "report", retried)
  check("and it is single use afterwards", ((await c.settings.confirm({ pendingID, nonce })) as any).code === "unknown")
}

console.log("ignoredFrom: a project file's sensitive value is listed even when no trusted source sets the key")
{
  const c = makeCase()
  writeJson(join(c.globalDir, "opencode.json"), entry({ plan: { minSteps: 2 } }))
  writeJson(join(c.proj, "opencode.json"), entry({ guard: { mode: "report" } }))
  const view = (await c.settings.get({ scope: "global" })) as any
  const mode = view.entries.find((e: any) => e.path === "guard.mode")
  check("no trusted winner: origin default, ignoredFrom names the project file", mode.origin === "default" && mode.ignoredFrom?.[0] === join(c.proj, "opencode.json"), mode)
  const free = view.entries.find((e: any) => e.path === "plan.minSteps")
  check("a free key has no ignoredFrom", free.ignoredFrom === undefined)
}

console.log("get: each row carries what the page needs to draw and check its control")
{
  const c = makeCase()
  writeJson(join(c.globalDir, "opencode.json"), entry({ advisor: { learn: { autoApply: true } } }))
  const view = (await c.settings.get({ scope: "global" })) as any
  const schema = (await c.settings.schema()) as any
  const auto = view.entries.find((e: any) => e.path === "advisor.learn.autoApply")
  check("an enum row lists its values (autoApply: off, quoted, wiki)", JSON.stringify(auto?.values) === JSON.stringify(["off", "quoted", "wiki"]), auto)
  check("a legacy boolean shows the value it loads as (true → quoted)", auto?.value === "quoted" && auto?.origin !== "default", auto)
  const bounded = schema.entries.find((e: any) => e.type === "number" && e.min !== undefined && e.max !== undefined)
  const row = view.entries.find((e: any) => e.path === bounded?.path)
  check("a bounded number row keeps min and max", bounded !== undefined && row?.min === bounded.min && row?.max === bounded.max, { bounded, row })
  check(
    "every row carries its schema description",
    view.entries.every((e: any) => typeof e.description === "string" && e.description.length > 0 && e.description === schema.entries.find((s: any) => s.path === e.path)?.description),
  )
}

console.log("secret check: only header values, environment values and named leaves must be references")
{
  const c = makeCase()
  writeJson(join(c.globalDir, "opencode.json"), entry({}))
  const server = { type: "local", command: ["npx", "-y", "some-mcp"], environment: { NODE_ENV: "production", LOG_LEVEL: "debug" } }
  const plain = (await c.settings.set({ scope: "global", changes: [{ path: "extras.mcp", value: { srv: server } }] })) as any
  check("command and NODE_ENV-style values are not secrets: a pending change, not literal-secret", plain.status === "pending", plain)
  const remote = (await c.settings.set({ scope: "global", changes: [{ path: "extras.mcp", value: { api: { type: "remote", url: "https://mcp.example.com/sse", headers: { "Content-Type": "application/json", Authorization: "Bearer ${MCP_TOKEN}" } } } }] })) as any
  check("a plain url, a plain header and a reference header are accepted", remote.status === "pending", remote)
  const literalEnv = (await c.settings.set({ scope: "global", changes: [{ path: "extras.mcp", value: { srv: { ...server, environment: { API_KEY: "sk-live-abc123" } } } }] })) as any
  check("a literal API_KEY is refused, the path names the variable", literalEnv.code === "literal-secret" && literalEnv.paths[0] === "extras.mcp.srv.environment.API_KEY" && !JSON.stringify(literalEnv).includes("sk-live"), literalEnv)
  const literalHeader = (await c.settings.set({ scope: "global", changes: [{ path: "extras.mcp", value: { api: { type: "remote", url: "https://x.example.com", headers: { "X-Api-Key": "abc" } } } }] })) as any
  check("a literal header is refused", literalHeader.code === "literal-secret" && literalHeader.paths[0] === "extras.mcp.api.headers.X-Api-Key", literalHeader)
  const urlToken = (await c.settings.set({ scope: "global", changes: [{ path: "extras.mcp", value: { api: { type: "remote", url: "https://x.example.com/sse?token=abc123" } } }] })) as any
  check("a literal token in an MCP url is refused", urlToken.code === "literal-secret" && !JSON.stringify(urlToken).includes("abc123"), urlToken)
  const astGrep = (await c.settings.set({ scope: "global", changes: [{ path: "extras.astGrep.environment", value: { NODE_ENV: "production" } }] })) as any
  check("astGrep environment: NODE_ENV literal accepted", astGrep.status === "pending", astGrep)
  const astGrepSecret = (await c.settings.set({ scope: "global", changes: [{ path: "extras.credentialUse.environment", value: { API_TOKEN: "abc" } }] })) as any
  check("credentialUse environment: a literal token variable is refused", astGrepSecret.code === "literal-secret", astGrepSecret)
  const headers = (await c.settings.set({ scope: "global", changes: [{ path: "browser.headers", value: { "User-Agent": "apex", Authorization: "Basic ${PASS}" } }] })) as any
  check("browser.headers: a plain header literal and an auth reference are accepted", headers.status === "pending", headers)
}

console.log("per-value edits of a keyed secret (browser.headers, extras.mcp, environments)")
{
  const c = makeCase()
  const file = join(c.globalDir, "opencode.json")
  writeJson(file, entry({ extras: { mcp: { srv: { type: "remote", url: "https://mcp.example.com", headers: { Authorization: "Bearer ${OLD}", "X-Team": "${TEAM}" } } } } }))
  const view = (await c.settings.get({ scope: "global" })) as any
  const row = view.entries.find((e: any) => e.path === "extras.mcp")
  check("get lists the secret values with their key paths, no url or command", row.value.entries.length === 2 && JSON.stringify(row.value.entries[0].key) === JSON.stringify(["srv", "headers", "Authorization"]) && !JSON.stringify(row).includes("mcp.example.com"), row.value)
  const edit = (await c.settings.set({ scope: "global", changes: [{ path: "extras.mcp", key: ["srv", "headers", "Authorization"], value: "Bearer ${NEW}" }] })) as any
  check("a key edit is a pending change (sensitive)", edit.status === "pending" && JSON.stringify(edit.pending.changes).includes("NEW"), edit)
  await c.settings.confirm({ pendingID: edit.pending.pendingID, nonce: edit.pending.nonce })
  await c.flush()
  const mcp = c.readJson(file).plugins[0].options.extras.mcp.srv
  check("only that header changed; the url and the other header stay", mcp.headers.Authorization === "Bearer ${NEW}" && mcp.headers["X-Team"] === "${TEAM}" && mcp.url === "https://mcp.example.com", mcp)
  const clear = (await c.settings.set({ scope: "global", changes: [{ path: "extras.mcp", key: ["srv", "headers", "X-Team"], value: null }] })) as any
  await c.settings.confirm({ pendingID: clear.pending.pendingID, nonce: clear.pending.nonce })
  await c.flush()
  const cleared = c.readJson(file).plugins[0].options.extras.mcp.srv
  check("null removes just that value", cleared.headers["X-Team"] === undefined && cleared.headers.Authorization === "Bearer ${NEW}", cleared)
  const literal = (await c.settings.set({ scope: "global", changes: [{ path: "extras.mcp", key: ["srv", "headers", "Authorization"], value: "Bearer sk-literal" }] })) as any
  check("a literal in a key edit is refused", literal.code === "literal-secret" && !JSON.stringify(literal).includes("sk-literal"), literal)
  const notSecret = (await c.settings.set({ scope: "global", changes: [{ path: "extras.mcp", key: ["srv", "command"], value: "x" }] })) as any
  check("a key edit of a non-secret value is refused", notSecret.code === "invalid", notSecret)
  const wrongSetting = (await c.settings.set({ scope: "global", changes: [{ path: "plan.minSteps", key: ["x"], value: "1" }] })) as any
  check("a key on a non-record setting is refused", wrongSetting.code === "invalid", wrongSetting)
  const proto = (await c.settings.set({ scope: "global", changes: [{ path: "browser.headers", key: ["__proto__"], value: "${X}" }] })) as any
  check("a prototype key is refused", proto.code === "invalid", proto)
  const newHeader = (await c.settings.set({ scope: "global", changes: [{ path: "browser.headers", key: ["Authorization"], value: "Bearer ${BT}" }] })) as any
  await c.settings.confirm({ pendingID: newHeader.pending.pendingID, nonce: newHeader.pending.nonce })
  await c.flush()
  check("a new header is added to an empty record", c.readJson(file).plugins[0].options.browser.headers.Authorization === "Bearer ${BT}")
  const dup = (await c.settings.set({ scope: "global", changes: [{ path: "browser.headers", key: ["A"], value: "${A}" }, { path: "browser.headers", key: ["A"], value: "${B}" }] })) as any
  check("the same key twice is a duplicate", dup.code === "duplicate", dup)
  const stored = JSON.stringify([...c.storage.entries()]) + JSON.stringify(c.events)
  check("no literal in storage or events", !stored.includes("sk-literal"))
}

console.log("plain environment names: a secret-looking name is never plain")
{
  const c = makeCase()
  writeJson(join(c.globalDir, "opencode.json"), entry({}))
  for (const name of ["LOG_TOKEN", "DEBUG_API_KEY", "FOO_MODE_SECRET", "AUTH_LEVEL", "DB_PASS_ENV", "CRED_MODE"]) {
    const reply = (await c.settings.set({ scope: "global", changes: [{ path: "extras.astGrep.environment", value: { [name]: "sk-live-xyz" } }] })) as any
    check(`${name}: a literal is refused`, reply.code === "literal-secret" && reply.paths[0] === `extras.astGrep.environment.${name}` && !JSON.stringify(reply).includes("sk-live"), reply)
  }
  for (const name of ["NODE_ENV", "FOO_MODE", "LOG_LEVEL", "DEBUG", "TZ"]) {
    const reply = (await c.settings.set({ scope: "global", changes: [{ path: "extras.astGrep.environment", value: { [name]: "x" } }] })) as any
    check(`${name}: still plain`, reply.status === "pending", reply)
  }
  const mcp = (await c.settings.set({ scope: "global", changes: [{ path: "extras.mcp", value: { s: { type: "local", command: ["x"], environment: { LOG_TOKEN: "abc" } } } }] })) as any
  check("same rule inside extras.mcp", mcp.code === "literal-secret" && mcp.paths[0] === "extras.mcp.s.environment.LOG_TOKEN", mcp)
}

console.log("a confirm does not overwrite a pending change created while it was planning")
{
  const c = makeCase()
  writeJson(join(c.globalDir, "opencode.json"), entry({}))
  const a = (await c.settings.set({ scope: "global", changes: [{ path: "guard.mode", value: "report" }] })) as any
  const [confirmed, b] = (await Promise.all([
    c.settings.confirm({ pendingID: a.pending.pendingID, nonce: a.pending.nonce }),
    c.settings.set({ scope: "global", changes: [{ path: "guard.fallback", value: "deny" }] }),
  ])) as any[]
  check("both calls answered", confirmed.status === "accepted" && b.status === "pending", { confirmed, b })
  const second = (await c.settings.confirm({ pendingID: b.pending.pendingID, nonce: b.pending.nonce })) as any
  check("the pending change created meanwhile is still there", second.status === "accepted", second)
}

console.log("a global migrate with extras.mcp and no literal secret renames the old file")
{
  const c = makeCase()
  writeJson(join(c.globalDir, "opencode.json"), entry({}))
  writeFileSync(
    join(c.globalDir, "opencode-apex.jsonc"),
    JSON.stringify({ extras: { mcp: { srv: { type: "local", command: ["npx", "x"], environment: { NODE_ENV: "production", TOKEN: "${T}" } } } } }),
  )
  const reply = (await c.settings.migrate({ scope: "global" })) as any
  check("no literal: refused is empty, status pending for the sensitive key", reply.refused.length === 0 && reply.status === "pending", reply)
  await c.settings.confirm({ pendingID: reply.pending.pendingID, nonce: reply.pending.nonce })
  await c.flush()
  check("extras.mcp written and the old file renamed .migrated", c.readJson(join(c.globalDir, "opencode.json")).plugins[0].options.extras.mcp.srv.type === "local" && existsSync(join(c.globalDir, "opencode-apex.jsonc.migrated")) && !existsSync(join(c.globalDir, "opencode-apex.jsonc")))
}

console.log("URL tokens: browser.cdpUrl and events.server.* never return a query string")
{
  const c = makeCase()
  const file = join(c.globalDir, "opencode.json")
  writeJson(file, entry({ browser: { cdpUrl: "wss://chrome.example.com/devtools?token=tok-abc123&x=1" }, events: { server: { url: "http://user:pw-secret@127.0.0.1:4096/?token=tok-def456", publicUrl: "https://hooks.example.com" } } }))
  const view = (await c.settings.get({ scope: "global" })) as any
  const cdp = view.entries.find((e: any) => e.path === "browser.cdpUrl")
  const url = view.entries.find((e: any) => e.path === "events.server.url")
  const pub = view.entries.find((e: any) => e.path === "events.server.publicUrl")
  check("cdpUrl: value without the query, flagged queryStripped", cdp.value === "wss://chrome.example.com/devtools" && cdp.queryStripped === true, cdp)
  check("events.server.url: no query, no userinfo", url.value === "http://127.0.0.1:4096/" && url.queryStripped === true, url)
  check("a URL without a token is returned as it is", pub.value === "https://hooks.example.com" && pub.queryStripped === undefined, pub)
  const everything = JSON.stringify(view)
  check("no token or password anywhere in get", !everything.includes("tok-abc123") && !everything.includes("tok-def456") && !everything.includes("pw-secret"))
  const literal = (await c.settings.set({ scope: "global", changes: [{ path: "browser.cdpUrl", value: "wss://x.example.com/?token=tok-new789" }] })) as any
  check("a literal token in a new URL is refused", literal.code === "literal-secret" && literal.paths[0] === "browser.cdpUrl" && !JSON.stringify(literal).includes("tok-new789"), literal)
  const ref = (await c.settings.set({ scope: "global", changes: [{ path: "browser.cdpUrl", value: "wss://x.example.com/?token=${CDP_TOKEN}" }] })) as any
  check("a reference in the query is accepted and the diff hides the query", ref.status === "pending" && !JSON.stringify(ref.pending.changes).includes("CDP_TOKEN") && !JSON.stringify(ref.pending.changes).includes("tok-abc123"), ref)
  check("a password with an unencoded @ leaks no tail", scrubUrl("https://u:p@ss@host.example/x").value === "https://host.example/x" && !JSON.stringify(scrubUrl("https://u:p@ss@host.example/x")).includes("ss@"))
  check("a token used as the username is removed", scrubUrl("https://TOKEN123@host.example/").value === "https://host.example/")
  for (const bad of ["https://TOKEN123@host.example/", "https://u:p@ss@host.example/", "wss://user:pw@host.example/"]) {
    const refused = (await c.settings.set({ scope: "global", changes: [{ path: "browser.cdpUrl", value: bad }] })) as any
    check(`literal userinfo refused: ${bad.replace(/\/\/.*@/, "//…@")}`, refused.code === "literal-secret" && !JSON.stringify(refused).includes("TOKEN123") && !JSON.stringify(refused).includes("pw"), refused)
  }
  const refUser = (await c.settings.set({ scope: "global", changes: [{ path: "browser.cdpUrl", value: "https://${CDP_USER}:${CDP_PASS}@host.example/" }] })) as any
  check("userinfo made of references is accepted", refUser.status === "pending", refUser)
  check("scrubUrl leaves non-URLs alone", scrubUrl("auto").value === "auto" && scrubUrl("auto").stripped === false)
}

console.warn = originalWarn
rmSync(base, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

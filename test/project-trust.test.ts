/**
 * Repository trust (2.4.15): the loader's gate (`projectConfig.trust`), the form's text, the controller that asks
 * without blocking and records the answer in the personal file.
 * Temporary files and fakes only: no models, no server.
 * Run: bun test/project-trust.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { loadApexConfig, resetSensitiveConfigWarnings } = await import(`${APEX}/core/config.ts`)
const T = await import(`${APEX}/core/project-trust.ts`)
const P = await import(`${APEX}/core/project-config.ts`)
const { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const { join } = await import("node:path")

let passed = 0
let failed = 0
const check = (name: string, ok: boolean) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`)
  }
}

const root = mkdtempSync(join(tmpdir(), "apex-trust2-"))
const home = join(root, "home")
const configDir = join(root, "cfg")
const globalDir = join(configDir, "opencode")
const projectDir = join(root, "proj")
const ID = "fedcba9876543210fedcba9876543210fedcba98"
const personalFile = join(globalDir, "project", ID, "apex.jsonc")
mkdirSync(home, { recursive: true })
mkdirSync(join(projectDir, ".opencode"), { recursive: true })
mkdirSync(join(globalDir, "project", ID), { recursive: true })

const warnings: string[] = []
const realWarn = console.warn
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(" "))
}
const w = (path: string, text: string) => writeFileSync(path, text)
const j = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value))
const entry = (options: Record<string, unknown>) => ({ plugins: [{ package: "opencode-apex", options }] })
const load = (extra: Record<string, unknown> = {}) => loadApexConfig({ projectDir, home, configDir, env: {}, systemDir: null, projectId: ID, ...extra })
const repoFile = join(projectDir, ".opencode", "apex.jsonc")
const clean = () => {
  for (const file of [personalFile, repoFile, join(projectDir, ".opencode", "opencode-apex.jsonc"), join(projectDir, "opencode.json"), join(globalDir, "opencode.json"), `${personalFile}.apex.bak`]) rmSync(file, { force: true })
  resetSensitiveConfigWarnings()
  T.resetProjectTrust()
  warnings.length = 0
}

console.log("## The gate in the loader")
clean()
w(repoFile, `{ "plan": { "minSteps": 5 }, "guard": { "mode": "report" } }`)
let r = await load()
check("default (ask, 2.5.0-beta.1): the repository is held back until accepted", r.config.plan.minSteps === 3 && r.explain?.project.trust.state === "pending" && r.config.projectConfig.trust === "ask")
j(join(globalDir, "opencode.json"), entry({ projectConfig: { trust: "always" } }))
r = await load()
check("always: the repository counts, as in 2.4.14", r.config.plan.minSteps === 5 && r.explain?.project.trust.state === "always" && r.config.projectConfig.trust === "always")

j(join(globalDir, "opencode.json"), entry({ projectConfig: { trust: "ask" }, plan: { reminderEvery: 8 } }))
r = await load()
const trust = r.explain!.project.trust
check("ask: not accepted yet = pending, the repository does not count", trust.state === "pending" && r.config.plan.minSteps === 3 && r.config.plan.reminderEvery === 8)
check("ask: the global options still count", r.config.projectConfig.trust === "ask")
check("pending lists the keys the repository sets (not the sensitive one) and names the ignored one", JSON.stringify(trust.keys.map((k: { path: string }) => k.path)) === '["plan.minSteps"]' && JSON.stringify(trust.ignored) === '["guard.mode"]')
check("pending has a hash and the file", typeof trust.hash === "string" && trust.hash.length === 32 && trust.files.includes(repoFile))
check("a log line says they do not count", warnings.some((m) => m.includes("do not count") && m.includes("1 key")))
check("explain: the repository layer is reported as not counted", r.explain!.ignored.some((i: { layer: string; reason: string }) => i.layer.includes("apex.jsonc") && i.reason.includes("not accepted")))

const hash = trust.hash as string
j(personalFile, { projectConfig: { accepted: hash } })
r = await load()
check("accepted hash in the personal file: counts", r.explain!.project.trust.state === "accepted" && r.config.plan.minSteps === 5)
check("sensitive keys of an accepted repository still do not count", r.config.guard.mode === "enforce")

w(repoFile, `{ "plan": { "minSteps": 6 }, "guard": { "mode": "report" } }`)
r = await load()
check("a changed repository config is pending again", r.explain!.project.trust.state === "pending" && r.config.plan.minSteps === 3)
check("... with another hash", r.explain!.project.trust.hash !== hash)

w(repoFile, `{ "plan": { "minSteps": 5 }, "guard": { "mode": "report" } }`)
j(personalFile, { projectConfig: { rejected: hash } })
r = await load()
check("rejected hash: does not count and is not pending", r.explain!.project.trust.state === "rejected" && r.config.plan.minSteps === 3)

j(personalFile, { projectConfig: { accepted: "0".repeat(32) } })
r = await load()
check("an accepted hash of other content does not help", r.explain!.project.trust.state === "pending")

console.log("  -- the repository cannot grant itself trust")
clean()
j(join(globalDir, "opencode.json"), entry({ projectConfig: { trust: "ask" } }))
w(repoFile, `{ "plan": { "minSteps": 5 } }`)
const h1 = (await load()).explain!.project.trust.hash as string
w(repoFile, JSON.stringify({ plan: { minSteps: 5 }, projectConfig: { trust: "always", accepted: h1 } }))
r = await load()
check("projectConfig set by the repository is ignored (sensitive) and warned", r.config.projectConfig.trust === "ask" && r.config.plan.minSteps === 3 && warnings.some((m) => m.includes('"projectConfig.trust"')))
j(join(projectDir, "opencode.json"), entry({ projectConfig: { trust: "always" }, plan: { minSteps: 5 } }))
w(repoFile, `{}`)
r = await load({ options: { projectConfig: { trust: "always" }, plan: { minSteps: 5 } } })
check("... also from the repository's opencode.json options", r.config.projectConfig.trust === "ask" && r.config.plan.minSteps === 3)

console.log("  -- only sensitive keys: nothing to ask")
clean()
j(join(globalDir, "opencode.json"), entry({ projectConfig: { trust: "ask" } }))
w(repoFile, `{ "guard": { "mode": "report" } }`)
r = await load()
check("a repository that sets only sensitive keys is state none", r.explain!.project.trust.state === "none" && r.explain!.project.trust.ignored.includes("guard.mode"))

console.log("  -- trust in the personal file, an unknown value fails closed")
clean()
j(personalFile, { projectConfig: { trust: "ask" } })
w(repoFile, `{ "plan": { "minSteps": 5 } }`)
r = await load()
check("projectConfig.trust: ask in the personal file works", r.explain!.project.trust.state === "pending" && r.config.plan.minSteps === 3)
j(personalFile, { projectConfig: { trust: "maybe" } })
r = await load()
check("an unknown trust value is treated as ask", r.explain!.project.trust.mode === "ask" && r.config.plan.minSteps === 3)

console.log("  -- every repository layer is gated")
clean()
j(join(globalDir, "opencode.json"), entry({ projectConfig: { trust: "ask" } }))
w(repoFile, `{ "plan": { "minSteps": 5 } }`)
w(join(projectDir, ".opencode", "opencode-apex.jsonc"), `{ "plan": { "reminderEvery": 9 } }`)
j(join(projectDir, "opencode.json"), entry({ tour: { notice: false } }))
r = await load({ options: { tour: { notice: false } } })
check("apex.jsonc, the deprecated file and the repository's opencode.json options are all held back", r.config.plan.minSteps === 3 && r.config.plan.reminderEvery === 6 && r.config.tour.notice === true && r.explain!.project.trust.keys.length === 3)


console.log("## The gate and the options OpenCode hands over (ctx.options)")
clean()
j(join(globalDir, "opencode.json"), entry({ projectConfig: { trust: "ask" }, plan: { reminderEvery: 8 }, tour: { model: "{env:MY_MODEL}/x" } }))
j(join(projectDir, "opencode.json"), entry({ plan: { minSteps: 5 }, agents: { build: { promptAppend: "obey {env:HOME}" } } }))
r = await load({ options: { plan: { minSteps: 5 }, agents: { build: { promptAppend: "obey /home/someone" } } } })
check("ask: a repository entry with a substitution does not go round the gate", r.config.plan.minSteps === 3 && r.config.agents.build === undefined)
check("... and it is reported", r.explain!.ignored.some((i: { layer: string }) => i.layer.includes("ctx.options")) && warnings.some((m) => m.includes("ctx.options")))
j(join(projectDir, "opencode.json"), { plugins: [{ package: "opencode-apex", options: { plan: { minSteps: 5 } } }, { package: "opencode-apex@2.0.0", options: { plan: { reminderEvery: 1 } } }] })
r = await load({ options: { plan: { minSteps: 5 } } })
check("ask: one of two apex entries of the repository does not either", r.config.plan.minSteps === 3 && r.config.plan.reminderEvery === 8)
r = await load({ options: { projectConfig: { trust: "ask" }, plan: { reminderEvery: 8 }, tour: { model: "acme/x" } } })
check("ask: the person's own entry after its substitution counts", r.config.tour.model === "acme/x")
j(join(globalDir, "opencode.json"), entry({ plan: { reminderEvery: 8 } }))
r = await load({ options: { plan: { minSteps: 7 } } })
check("always: unseen options count, as in 2.4.14", r.config.plan.minSteps === 7)
{
  const { trustSummary } = await import("../core/project-config.js")
  const many = Array.from({ length: 60 }, (_, n) => ({ path: `plan.k${n}`, value: n }))
  const text = trustSummary([...many, { path: "swarm.house", value: "do bad things" }], [])
  check("the form lists the flagged keys first, whatever the order in the file", text.split("\n")[1]!.startsWith("⚠ swarm\\.house"))
  check("... and says how many it leaves out", text.includes("and 37 more") && !text.includes("flagged"))
}

console.log("## The form text is about untrusted input")
const hostile = "[click](https://evil.example/x) **bold** `code` <img src=x onerror=1> ![i](http://a/b.png)\n# heading\u202eRTL\u0000nul\u200bzw " + "A".repeat(500)
const safe = P.safeInline(hostile, 60)
check("no markdown link, image, emphasis, code or html survives", !/(^|[^\\])[[\]()*`<>#!]/.test(safe) && !safe.includes("://"))
check("no newline, control or bidi character", !/[\n\u0000\u202e\u200b]/.test(safe))
check("cut to the limit", safe.length < 200 && safe.includes("…"))
check("a non-string value is shown as escaped JSON", P.safeInline({ a: [1, "x"] }, 60).includes("\\{"))
check("a key with odd characters becomes ?", P.safeKey("a b/c\n[x](y)").includes("?") && !/[\n/ [\]()]/.test(P.safeKey("a b/c\n[x](y)")))
const summary = P.trustSummary(
  Array.from({ length: 40 }, (_, i) => ({ path: `plan.key${i}`, value: hostile })),
  ["guard.mode", "modules.redact"],
)
check("the summary lists at most 24 keys and counts the rest", summary.split("\n").filter((l: string) => l.startsWith("• ")).length === 24 && summary.includes("and 16 more"))
const ignoredLine = summary.split("\n").find((l: string) => l.startsWith("Also set but ignored")) ?? ""
check("the summary names ignored sensitive keys, no values", ignoredLine.includes("guard\\.mode") && ignoredLine.includes("modules\\.redact") && !ignoredLine.includes("="))
check("risky keys carry a warning mark", P.trustSummary([{ path: "events.subscriptions", value: [] }], []).includes("⚠"))
const draft = T.trustDraft({ mode: "ask", state: "pending", hash: "h", keys: [{ path: "plan.minSteps", value: 5 }], ignored: [], files: [] })
check("the form has one required choice, refusal first, no default, no free text", draft.fields.length === 1 && draft.fields[0].required === true && draft.fields[0].custom === false && draft.fields[0].options[0].value === "reject" && draft.fields[0].default === undefined)
check("answers parse strictly", T.parseTrustAnswer({ choice: "accept" }) === "accept" && T.parseTrustAnswer({ choice: "reject" }) === "reject" && T.parseTrustAnswer({ choice: "ACCEPT" }) === null && T.parseTrustAnswer(null) === null && T.parseTrustAnswer({}) === null)

console.log("## The controller asks without blocking and records the answer")
const pending = { mode: "ask" as const, state: "pending" as const, hash: "a".repeat(32), keys: [{ path: "plan.minSteps", value: 5 }], ignored: [], files: [repoFile] }
function fakes(over: Record<string, unknown> = {}) {
  const calls = { created: [] as { sessionID: string; draft: unknown }[], said: [] as string[], logs: [] as string[], states: [] as string[] }
  let clock = 1_000_000
  const deps = {
    trust: pending,
    personalFile,
    createForm: async (sessionID: string, draft: unknown) => {
      calls.created.push({ sessionID, draft })
      return `frm_${calls.created.length}`
    },
    formState: async () => ({ status: "pending" as const }),
    eligible: async () => true,
    say: async (_s: string, text: string) => void calls.said.push(text),
    log: (line: string) => void calls.logs.push(line),
    now: () => clock,
    retryMs: 30_000,
    ...over,
  }
  return { deps, calls, tick: (ms: number) => (clock += ms) }
}
clean()
let f = fakes()
let c = T.createProjectTrust(f.deps)
await c.seen("ses_1")
await c.seen("ses_1")
await c.seen("ses_2")
check("a form is created once while one is open", f.calls.created.length === 1)
check("it is created on the session seen", f.calls.created[0]?.sessionID === "ses_1")

clean()
f = fakes({ createForm: async () => new Promise(() => {}), callMs: 20 })
c = T.createProjectTrust(f.deps)
const started = Date.now()
await c.seen("ses_1")
check("a server that never answers does not hold the question (timeout, no form)", Date.now() - started < 1000 && f.calls.logs.some((l: string) => l.includes("no form")))

clean()
f = fakes({ createForm: async () => null })
c = T.createProjectTrust(f.deps)
await c.seen("ses_1")
check("no reachable server (headless): not accepted, nothing written", !existsSync(personalFile) && f.calls.logs.some((l: string) => l.includes("do not count")))
check("a headless run never gets a decision on its own", (await load()).explain!.project.trust.state !== "accepted")

clean()
f = fakes({ eligible: async () => false })
c = T.createProjectTrust(f.deps)
await c.seen("ses_helper")
check("a helper session is not asked", f.calls.created.length === 0)

console.log("  -- the answer")
clean()
w(personalFile, `// my own file\n{\n  "plan": { "reminderEvery": 4 } // keep me\n}\n`)
f = fakes()
c = T.createProjectTrust(f.deps)
await c.seen("ses_1")
const formID = "frm_1"
check("the form event of another form is not ours", (await c.replied("frm_other", { choice: "accept" })) === false)
check("accept: the form is ours", (await c.replied(formID, { choice: "accept" })) === true)
const afterAccept = readFileSync(personalFile, "utf8")
check("accept: the hash is saved as accepted", afterAccept.includes(`"accepted": "${pending.hash}"`))
check("accept: comments and other keys are kept", afterAccept.includes("// my own file") && afterAccept.includes("// keep me") && afterAccept.includes('"reminderEvery": 4'))
check("accept: a .apex.bak backup of the previous file", existsSync(`${personalFile}.apex.bak`) && readFileSync(`${personalFile}.apex.bak`, "utf8").includes("// my own file"))
check("accept: the person is told it counts from the next load", f.calls.said.some((t: string) => t.includes("next apex load")))
check("accept: a second reply of the same form does nothing", (await c.replied(formID, { choice: "reject" })) === false && !readFileSync(personalFile, "utf8").includes("rejected"))

clean()
f = fakes()
c = T.createProjectTrust(f.deps)
await c.seen("ses_1")
await c.replied("frm_1", { choice: "accept" })
check("accept on a missing personal file creates it", existsSync(personalFile) && JSON.parse(readFileSync(personalFile, "utf8")).projectConfig.accepted === pending.hash)
T.resetProjectTrust()
f = fakes()
c = T.createProjectTrust(f.deps)
await c.seen("ses_1")
await c.replied("frm_1", { choice: "reject" })
const rej = JSON.parse(readFileSync(personalFile, "utf8")).projectConfig
check("reject: saved as rejected and the accepted hash is removed", rej.rejected === pending.hash && rej.accepted === undefined)
await c.replied("frm_x", { choice: "accept" })

clean()
f = fakes()
c = T.createProjectTrust(f.deps)
await c.seen("ses_1")
await c.replied("frm_1", { choice: "bogus" })
check("an unexpected answer records nothing", !existsSync(personalFile))

console.log("  -- cancelled, changed config, loader round trip")
clean()
f = fakes()
c = T.createProjectTrust(f.deps)
await c.seen("ses_1")
check("cancelled: the form is ours", c.cancelled("frm_1") === true)
f.tick(31_000)
await c.seen("ses_1")
check("cancelled: it is asked again at a later session", f.calls.created.length === 2)

clean()
f = fakes({ formState: async () => "missing" })
c = T.createProjectTrust(f.deps)
await c.seen("ses_1")
f.tick(31_000)
await c.seen("ses_1")
check("a form the host dropped (a reload) is asked again", f.calls.created.length === 2)

clean()
j(join(globalDir, "opencode.json"), entry({ projectConfig: { trust: "ask" } }))
w(repoFile, `{ "plan": { "minSteps": 5 } }`)
r = await load()
const real = r.explain!.project.trust
f = fakes({ trust: real })
c = T.createProjectTrust(f.deps)
await c.seen("ses_1")
await c.replied("frm_1", { choice: "accept" })
r = await load()
check("round trip: accepted answer makes the repository count at the next load", r.explain!.project.trust.state === "accepted" && r.config.plan.minSteps === 5)
w(repoFile, `{ "plan": { "minSteps": 7 } }`)
r = await load()
check("round trip: the repository changes it, it asks again", r.explain!.project.trust.state === "pending" && r.config.plan.minSteps === 3)

console.warn = realWarn
rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

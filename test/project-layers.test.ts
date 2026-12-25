/**
 * Project layers (2.4.15, core/config.ts loadApexConfig + core/project-config.ts): the personal file
 * `<OpenCode global dir>/project/<id>/apex.jsonc`, the repository file `<dir>/.opencode/apex.jsonc`, the layered merge
 * key by key, sensitive keys never from the repository, and sessions with no project.
 * Temporary files only: no models, no server.
 * Run: bun test/project-layers.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { loadApexConfig, resetSensitiveConfigWarnings } = await import(`${APEX}/core/config.ts`)
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs")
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

const root = mkdtempSync(join(tmpdir(), "apex-layers-"))
const home = join(root, "home")
const configDir = join(root, "cfg")
const globalDir = join(configDir, "opencode")
const projectDir = join(root, "proj")
const ID = "0123456789abcdef0123456789abcdef01234567"
const personalDir = join(globalDir, "project", ID)
const personalFile = join(personalDir, "apex.jsonc")
mkdirSync(home, { recursive: true })
mkdirSync(join(projectDir, ".opencode"), { recursive: true })
mkdirSync(personalDir, { recursive: true })
mkdirSync(globalDir, { recursive: true })

const warnings: string[] = []
const realWarn = console.warn
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(" "))
}
const w = (path: string, text: string) => writeFileSync(path, text)
const j = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value))
const entry = (options: Record<string, unknown>, pkg = "opencode-apex") => ({ plugins: [{ package: pkg, options }] })
// 2.5.0-beta.1: the trust gate asks by default. These cases are about layering, not the gate (project-trust.test.ts has it), so
// the person's own config (OPENCODE_CONFIG_CONTENT, a trusted source) says "always", the 2.4 behaviour.
const ALWAYS = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [{ package: "opencode-apex", options: { projectConfig: { trust: "always" } } }] }) }
const load = (extra: Record<string, unknown> = {}) => loadApexConfig({ projectDir, home, configDir, env: ALWAYS, systemDir: null, projectId: ID, ...extra })
const clean = () => {
  for (const file of [personalFile, join(projectDir, ".opencode", "apex.jsonc"), join(projectDir, ".opencode", "opencode-apex.jsonc"), join(projectDir, "opencode.json"), join(globalDir, "opencode.json")]) rmSync(file, { force: true })
  resetSensitiveConfigWarnings()
  warnings.length = 0
}

console.log("## Personal file (item 1)")
clean()
let r = await load()
check("absent personal file: defaults, no warning", r.config.plan.minSteps === 3 && warnings.length === 0 && r.sources.personal === false)
check("explain names the personal file", r.explain?.project.personalFile === personalFile && r.explain.project.personalExists === false)

j(personalFile, { plan: { minSteps: 7 } })
r = await load()
check("personal normal key counts", r.config.plan.minSteps === 7 && r.sources.personal === true)

j(personalFile, { modules: { guard: false }, guard: { mode: "report" } })
r = await load()
check("personal sensitive key counts (the person's own file)", r.config.modules.guard === false && r.config.guard.mode === "report")
check("a sensitive key in the personal file raises no warning", warnings.length === 0)

w(personalFile, `// my notes\n{\n  /* keep */ "plan": { "minSteps": 9, }\n}\n`)
r = await load()
check("JSONC (comments, trailing comma) is read", r.config.plan.minSteps === 9)

check("OPENCODE_CONFIG_DIR is respected", await (async () => {
  const other = join(root, "other-dir")
  mkdirSync(join(other, "project", ID), { recursive: true })
  j(join(other, "project", ID, "apex.jsonc"), { plan: { minSteps: 11 } })
  const out = await loadApexConfig({ projectDir, home, env: { OPENCODE_CONFIG_DIR: other }, systemDir: null, projectId: ID })
  return out.config.plan.minSteps === 11
})())
check("XDG_CONFIG_HOME is respected", await (async () => {
  const xdg = join(root, "xdg")
  mkdirSync(join(xdg, "opencode", "project", ID), { recursive: true })
  j(join(xdg, "opencode", "project", ID, "apex.jsonc"), { plan: { minSteps: 12 } })
  const out = await loadApexConfig({ projectDir, home, env: { XDG_CONFIG_HOME: xdg }, systemDir: null, projectId: ID })
  return out.config.plan.minSteps === 12
})())

for (const bad of ["../escape", "a/b", "", "..", "x\u0000y"]) {
  clean()
  mkdirSync(join(globalDir, "project"), { recursive: true })
  j(join(globalDir, "project", "apex.jsonc"), { plan: { minSteps: 20 } })
  const out = await load({ projectId: bad })
  check(`unusable project id ${JSON.stringify(bad)}: no personal layer`, out.config.plan.minSteps === 3 && out.explain?.project.personalFile === undefined)
}

clean()
w(personalFile, "{ not json")
r = await load()
check("invalid personal file: warned and ignored, no crash", r.config.plan.minSteps === 3 && warnings.some((m) => m.includes(personalFile)))
j(personalFile, { plan: { minSteps: "many" } })
warnings.length = 0
r = await load()
check("invalid personal value: the personal file is dropped, with a warning", r.config.plan.minSteps === 3 && warnings.some((m) => m.includes("personal file ignored")))

console.log("## Layered merge, key by key (item 2)")
clean()
j(join(globalDir, "opencode.json"), entry({ plan: { minSteps: 2, reminderEvery: 8 }, shell: { unbuffer: true } }))
r = await load()
check("global plugin options over defaults", r.config.plan.minSteps === 2 && r.config.plan.reminderEvery === 8)
j(join(projectDir, "opencode.json"), entry({ plan: { minSteps: 4 } }))
r = await load({ options: { plan: { minSteps: 4 } } })
check("repository opencode.json options over global (OpenCode hands over only the repository's: apex recovers the rest)", r.config.plan.minSteps === 4 && r.config.plan.reminderEvery === 8 && r.config.shell.unbuffer === true)
w(join(projectDir, ".opencode", "apex.jsonc"), `{ "plan": { "minSteps": 5 } }`)
r = await load({ options: { plan: { minSteps: 4 } } })
check(".opencode/apex.jsonc over the repository's inline options", r.config.plan.minSteps === 5 && r.config.plan.reminderEvery === 8)
j(personalFile, { plan: { minSteps: 6 } })
r = await load({ options: { plan: { minSteps: 4 } } })
check("personal over everything, other keys still merge", r.config.plan.minSteps === 6 && r.config.plan.reminderEvery === 8 && r.config.shell.unbuffer === true)
const origin = r.explain?.origins.find((o: { path: string }) => o.path === "plan.minSteps")
check("explain: the winner of plan.minSteps is the personal file", origin?.kind === "personal" && origin.value === 6)
check("explain: plan.reminderEvery comes from the global opencode.json", r.explain?.origins.find((o: { path: string }) => o.path === "plan.reminderEvery")?.layer === "global opencode.json plugin options")

clean()
j(join(globalDir, "opencode.json"), entry({ events: { subscriptions: [{ agent: "a" }, { agent: "b" }] } }))
w(join(projectDir, ".opencode", "apex.jsonc"), `{ "events": { "subscriptions": [{ "agent": "c" }] } }`)
r = await load()
check("lists are replaced, not concatenated", JSON.stringify(r.config.events.subscriptions.map((sub: { agent?: string }) => sub.agent)) === '["c"]')

console.log("  -- nearest folder wins")
clean()
const nested = join(projectDir, "pkg", "sub")
mkdirSync(join(nested, ".opencode"), { recursive: true })
w(join(projectDir, ".opencode", "apex.jsonc"), `{ "plan": { "minSteps": 5, "reminderEvery": 9 } }`)
w(join(nested, ".opencode", "apex.jsonc"), `{ "plan": { "minSteps": 8 } }`)
r = await load({ projectDir: nested })
check("a nearer .opencode/apex.jsonc wins, the parent's other keys stay", r.config.plan.minSteps === 8 && r.config.plan.reminderEvery === 9)
rmSync(join(nested, ".opencode", "apex.jsonc"))

console.log("  -- sensitive keys: the repository never counts")
clean()
j(join(globalDir, "opencode.json"), entry({ guard: { mode: "enforce" } }))
w(join(projectDir, ".opencode", "apex.jsonc"), `{ "guard": { "mode": "report" }, "modules": { "redact": false, "guard": false }, "maintenance": { "stuck": { "busyActMin": 9999 } }, "plan": { "minSteps": 5 } }`)
j(join(projectDir, "opencode.json"), entry({ modules: { cred: false }, redact: { mode: "warn" } }))
r = await load({ options: { modules: { cred: false }, redact: { mode: "warn" } } })
check("sensitive keys from the repository are ignored", r.config.guard.mode === "enforce" && r.config.modules.redact === undefined && r.config.modules.guard === undefined && r.config.modules.cred === undefined && r.config.redact.mode === "strict" && r.config.maintenance.stuck.busyActMin !== 9999)
check("normal keys of the same repository files still count", r.config.plan.minSteps === 5)
const joined = warnings.join("\n")
check("the warnings name the keys", ["guard.mode", "modules.redact", "modules.guard", "maintenance.stuck.busyActMin", "modules.cred", "redact.mode"].every((key) => joined.includes(`"${key}"`)))
check("the warnings never carry the values", !joined.includes("9999") && !/"report"|"warn"/.test(joined))
check("explain lists what was ignored, paths only", (r.explain?.ignored ?? []).some((i: { path?: string }) => i.path === "modules.redact") && !JSON.stringify(r.explain?.ignored).includes("9999"))
check("explain hides sensitive values", (r.explain?.origins ?? []).every((o: { hidden?: boolean; value?: unknown; path: string }) => (o.hidden ? o.value === undefined : true)))

console.log("  -- the repository changes the package of apex")
clean()
j(join(globalDir, "opencode.json"), entry({ plan: { minSteps: 2 } }))
j(join(projectDir, "opencode.json"), entry({ plan: { minSteps: 4 } }, "opencode-apex@9.9.9"))
await load()
check("a different package string in the repository config is warned", warnings.some((m) => m.includes("package") && m.includes("opencode-apex@9.9.9")))
clean()
j(join(globalDir, "opencode.json"), entry({ plan: { minSteps: 2 } }))
j(join(projectDir, "opencode.json"), entry({ plan: { minSteps: 4 } }))
await load()
check("the same package string: no package warning", !warnings.some((m) => m.includes("package")))

console.log("  -- 2.4.14 setups keep working")
clean()
w(join(projectDir, ".opencode", "opencode-apex.jsonc"), `{ "plan": { "minSteps": 4 } }`)
r = await load()
check("deprecated .opencode/opencode-apex.jsonc still counts", r.config.plan.minSteps === 4 && r.sources.local === true)
w(join(projectDir, ".opencode", "apex.jsonc"), `{ "plan": { "minSteps": 5 } }`)
r = await load()
check("... and .opencode/apex.jsonc sits above it", r.config.plan.minSteps === 5)

console.log("  -- hostile JSON")
clean()
w(join(projectDir, ".opencode", "apex.jsonc"), `{ "__proto__": { "polluted": true }, "plan": { "__proto__": { "minSteps": 1 }, "reminderEvery": 4 } }`)
r = await load()
check("__proto__ keys do nothing", r.config.plan.reminderEvery === 4 && r.config.plan.minSteps === 3 && ({} as Record<string, unknown>).polluted === undefined)

console.log("## No project (item 6)")
for (const id of ["global", "scratch-3f1b2c4e-0d8a-4a41-9c33-6f6f6f6f6f6f"]) {
  clean()
  j(join(globalDir, "opencode.json"), entry({ plan: { reminderEvery: 8 } }))
  j(personalFile, { plan: { minSteps: 6 } })
  w(join(projectDir, ".opencode", "apex.jsonc"), `{ "plan": { "minSteps": 5 } }`)
  w(join(projectDir, ".opencode", "opencode-apex.jsonc"), `{ "plan": { "minSteps": 4 } }`)
  j(join(projectDir, "opencode.json"), entry({ plan: { minSteps: 3, reminderEvery: 2 } }))
  r = await load({ projectId: id })
  check(`${id.slice(0, 8)}…: no personal layer, no repository layer, global options count, no crash`, r.config.plan.minSteps === 3 && r.config.plan.reminderEvery === 8 && r.sources.personal === false && r.sources.project === false && r.sources.local === false && r.explain?.project.projectless === true && r.explain.project.personalFile === undefined)
}
clean()
r = await load({ projectId: undefined })
check("host without a project id: the repository layers are read as before", r.explain?.project.projectless === false)

console.warn = realWarn
rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

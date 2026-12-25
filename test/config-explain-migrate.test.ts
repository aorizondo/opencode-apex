/**
 * 2.4.15: settings.explain / /apex-config (where each value comes from), the personal scope of the settings backend
 * (comments and .apex.bak kept), and the migration of the obsolete opencode-apex.jsonc to its new places.
 * Temporary files only.
 * Run: bun test/config-explain-migrate.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// 2.5.0-beta.1: the repository trust gate asks by default. This test is about layering, not the gate (project-trust.test.ts has it), so
// the person's own config (OPENCODE_CONFIG_CONTENT, a trusted source) says "always", as in 2.4.
const ALWAYS: Record<string, string | undefined> = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [{ package: "opencode-apex", options: { projectConfig: { trust: "always" } } }] }) }
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { loadApexConfig } = await import(`${APEX}/core/config.ts`)
const { createSettings } = await import(`${APEX}/core/settings.ts`)
const { renderExplanation, runMigrate } = await import(`${APEX}/core/config-commands.ts`)
const { rememberLoaded } = await import(`${APEX}/core/loaded-config.ts`)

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

const base = mkdtempSync(join(tmpdir(), "apex-explain-"))
const warnings: string[] = []
const realWarn = console.warn
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "))
const ID = "1111222233334444555566667777888899990000"
let counter = 0
function makeCase(projectId: string | undefined = ID, gate = false) {
  const root = join(base, `case-${++counter}`)
  const home = join(root, "home")
  const configDir = join(root, "xdg")
  const globalDir = join(configDir, "opencode")
  const proj = join(home, "proj")
  mkdirSync(join(proj, ".opencode"), { recursive: true })
  mkdirSync(globalDir, { recursive: true })
  const storage = new Map<string, unknown>()
  const queue: (() => Promise<void>)[] = []
  const settings = createSettings({
    projectDir: proj,
    projectId,
    home,
    configDir,
    env: gate ? {} : ALWAYS,
    systemDir: null,
    storage: { get: async (key: string) => storage.get(key), set: async (key: string, value: unknown) => void storage.set(key, value) },
    schedule: (job: () => Promise<void>) => queue.push(job),
  })
  const personal = join(globalDir, "project", String(projectId), "apex.jsonc")
  return {
    root, home, configDir, globalDir, proj, settings, personal, storage,
    flush: async () => {
      for (const job of queue.splice(0)) await job()
    },
    load: () => loadApexConfig({ projectDir: proj, home, configDir, env: gate ? {} : ALWAYS, systemDir: null, projectId }),
  }
}
const entry = (options: Record<string, unknown>) => ({ plugins: [{ package: "opencode-apex", options }] })
const j = (file: string, value: unknown) => {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, JSON.stringify(value))
}
const w = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, text)
}

console.log("## legacy file log line")
{
  const c = makeCase()
  warnings.length = 0
  w(join(c.proj, ".opencode", "opencode-apex.jsonc"), `{ "plan": { "minSteps": 4 } }`)
  await c.settings.explain()
  check("a read-only look (explain) does not log or use up the one line", !warnings.some((m) => m.includes("deprecated")))
  await c.load()
  const line = warnings.find((m) => m.includes("opencode-apex.jsonc is deprecated"))
  check("a legacy file present: one log line says so, with the command", line !== undefined && line.includes("/apex-config-migrate"))
  warnings.length = 0
  await c.load()
  check("only once per process", warnings.every((m) => !m.includes("deprecated")))
}

console.log("## settings.explain")
{
  const c = makeCase()
  j(join(c.globalDir, "opencode.json"), entry({ plan: { minSteps: 2, reminderEvery: 6 }, guard: { mode: "report" }, redact: { key: "env:SECRET_KEY_NAME" } }))
  w(join(c.proj, ".opencode", "apex.jsonc"), `{ "plan": { "minSteps": 5 }, "guard": { "mode": "enforce" }, "modules": { "redact": false }, "shell": { "unbuffer": false } }`)
  j(c.personal, { shell: { unbuffer: true }, idleCompact: { afterMinutes: 33 } })
  const view = await c.settings.explain()
  const by = (path: string) => view.settings.find((s: { path: string }) => s.path === path)
  check("plan.minSteps: the repository's value wins over global, from the repository file", by("plan.minSteps")?.value === 5 && by("plan.minSteps")?.layer === "repository .opencode/apex.jsonc")
  check("idleCompact.afterMinutes: from the personal file", by("idleCompact.afterMinutes")?.value === 33 && by("idleCompact.afterMinutes")?.layer === "personal project file")
  check("a key set to its default is not listed (plan.reminderEvery = 6)", by("plan.reminderEvery") === undefined)
  check("shell.unbuffer: the personal file (true = default since 2.5.0-beta.1) is not listed", by("shell.unbuffer") === undefined)
  check("a sensitive key is listed with its layer and NO value", by("guard.mode")?.hidden === true && by("guard.mode")?.value === undefined && by("guard.mode")?.layer === "global opencode.json plugin options")
  check("a secret key is hidden too", by("redact.key")?.hidden === true && !JSON.stringify(view).includes("SECRET_KEY_NAME"))
  check("the repository's sensitive keys are reported as ignored, with the reason, no values", view.ignored.some((i: { path?: string; reason: string }) => i.path === "modules.redact" && /never from a repository/.test(i.reason)) && view.ignored.some((i: { path?: string }) => i.path === "guard.mode"))
  check("project info", view.project.id === ID && view.project.personalExists === true && view.project.projectless === false && view.project.trust.state === "always")
  check("layers list the repository and personal layers as counted", view.layers.some((l: { kind: string; counted: boolean }) => l.kind === "project" && l.counted) && view.layers.some((l: { kind: string; counted: boolean }) => l.kind === "personal" && l.counted))
  const text = renderExplanation(view)
  check("the text names layers and hides sensitive values", text.includes("plan\\.minSteps") && text.includes("repository .opencode/apex.jsonc") && text.includes("‹hidden›") && !text.includes("report"))
}

console.log("  -- the trust gate shows in explain")
{
  const c = makeCase(ID, true)
  j(join(c.globalDir, "opencode.json"), entry({ projectConfig: { trust: "ask" } }))
  w(join(c.proj, ".opencode", "apex.jsonc"), `{ "plan": { "minSteps": 5 } }`)
  const view = await c.settings.explain()
  check("pending: the repository value is not listed, the layer is not counted, the reason says why", view.settings.every((s: { path: string }) => s.path !== "plan.minSteps") && view.layers.some((l: { kind: string; counted: boolean }) => l.kind === "project" && !l.counted) && view.ignored.some((i: { reason: string }) => /not accepted yet/.test(i.reason)))
  check("trust state and key count", view.project.trust.state === "pending" && view.project.trust.keyCount === 1)
  const text = renderExplanation(view)
  check("the text says it is NOT counting", /NOT counting until you accept/.test(text))
  const get = (await c.settings.get({ scope: "global" })) as { entries: { path: string; value: unknown; origin: string }[] }
  check("settings.get does not show the held-back repository value either", get.entries.find((e) => e.path === "plan.minSteps")?.origin === "default")
}

console.log("  -- changed since load")
{
  const c = makeCase()
  j(c.personal, { idleCompact: { afterMinutes: 33 } })
  const first = await c.load()
  rememberLoaded(c.proj, { fingerprint: first.explain.fingerprint, signatures: first.explain.signatures, at: Date.now() })
  let view = await c.settings.explain()
  check("unchanged files: not changed since load", view.changedSinceLoad === false && view.changed.length === 0)
  j(c.personal, { idleCompact: { afterMinutes: 44 }, plan: { minSteps: 9 } })
  view = await c.settings.explain()
  check("the personal file edited while running: flagged, with the paths (names only)", view.changedSinceLoad === true && view.changed.includes("idleCompact.afterMinutes") && view.changed.includes("plan.minSteps"))
  check("... and explain already shows the new value", view.settings.find((s: { path: string }) => s.path === "idleCompact.afterMinutes")?.value === 44)
  check("... while the text warns the running apex keeps the loaded values", /keeps the loaded ones/.test(renderExplanation(view)))
  const second = await c.load()
  check("a later load applies it", second.config.idleCompact.afterMinutes === 44 && second.config.plan.minSteps === 9)
}

console.log("  -- no project")
{
  const c = makeCase("global")
  j(join(c.globalDir, "opencode.json"), entry({ plan: { minSteps: 2 } }))
  w(join(c.proj, ".opencode", "apex.jsonc"), `{ "plan": { "minSteps": 5 } }`)
  const view = await c.settings.explain()
  check("explain with no project: no personal file, no repository layer, global counts", view.project.projectless === true && view.project.personalFile === undefined && view.settings.find((s: { path: string }) => s.path === "plan.minSteps")?.value === 2)
  check("the text says so", /no project/.test(renderExplanation(view)))
  const set = await c.settings.set({ scope: "personal", changes: [{ path: "plan.minSteps", value: 4 }] })
  check("personal scope with no project is refused", (set as { code?: string }).code === "no-project")
}

console.log("## Settings page: the personal scope")
{
  const c = makeCase()
  w(c.personal, `// my file\n{\n  "plan": { "reminderEvery": 4 } // keep\n}\n`)
  const get = (await c.settings.get({ scope: "personal" })) as { target: { file: string; exists: boolean }; entries: { path: string; value: unknown; origin: string; readOnly: boolean }[] }
  check("get(personal): the target is the personal file", get.target.file === c.personal && get.target.exists === true)
  check("get(personal): a sensitive key is editable there", get.entries.find((e) => e.path === "guard.mode")?.readOnly === false)
  const set = (await c.settings.set({ scope: "personal", changes: [{ path: "plan.minSteps", value: 8 }] })) as { status: string; applies: string }
  await c.flush()
  const after = readFileSync(c.personal, "utf8")
  check("a normal key is written, comments and other keys kept", set.status === "accepted" && after.includes("// my file") && after.includes("// keep") && after.includes('"minSteps": 8') && after.includes('"reminderEvery": 4'))
  check("a .apex.bak backup holds the previous file", existsSync(`${c.personal}.apex.bak`) && !readFileSync(`${c.personal}.apex.bak`, "utf8").includes("minSteps"))
  check("it says it applies after a restart (nothing reloads on this file)", set.applies === "restart")
  const sensitive = (await c.settings.set({ scope: "personal", changes: [{ path: "guard.mode", value: "report" }] })) as { status: string; pending: { pendingID: string; nonce: string } }
  check("a sensitive key in the personal scope asks for the confirmation", sensitive.status === "pending" && typeof sensitive.pending.nonce === "string")
  const done = (await c.settings.confirm({ pendingID: sensitive.pending.pendingID, nonce: sensitive.pending.nonce })) as { status: string }
  await c.flush()
  check("confirmed: written to the personal file", done.status === "accepted" && JSON.parse(readFileSync(c.personal, "utf8").replace(/\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1")).guard.mode === "report")
  check("the loader reads it (sensitive counts in the personal file)", (await c.load()).config.guard.mode === "report")
  const bad = (await c.settings.set({ scope: "personal", changes: [{ path: "plan.minSteps", value: "many" }] })) as { code?: string }
  check("an invalid value is refused", bad.code === "invalid")
  const proj = (await c.settings.set({ scope: "project", changes: [{ path: "guard.mode", value: "report" }] })) as { code?: string }
  check("the project scope still refuses sensitive keys", proj.code === "sensitive-project")
  w(c.personal, "{ bad")
  const broken = (await c.settings.set({ scope: "personal", changes: [{ path: "plan.minSteps", value: 3 }] })) as { code?: string }
  check("an unparsable personal file is refused, not overwritten", broken.code === "unparsable" && readFileSync(c.personal, "utf8") === "{ bad")
}

console.log("## Migration of the obsolete files (item 5)")
{
  const c = makeCase()
  const legacy = join(c.proj, ".opencode", "opencode-apex.jsonc")
  const text = `// team notes\n{\n  "plan": { "minSteps": 4 }, // keep this comment\n  "guard": { "mode": "report" },\n  "old": { "gone": 1 }\n}\n`
  w(legacy, text)
  const before = (await c.load()).config.plan.minSteps
  const reply = (await c.settings.migrate({ scope: "project-file" as never })) as { status: string; moved: string[]; dropped: string[] }
  check("nothing moves until the person runs it", before === 4 && existsSync(legacy))
  await c.flush()
  const target = join(c.proj, ".opencode", "apex.jsonc")
  check("project-file: the old text is copied as it is (comments kept)", reply.status === "accepted" && readFileSync(target, "utf8") === text)
  check("the old file is renamed to .migrated, not deleted", !existsSync(legacy) && readFileSync(`${legacy}.migrated`, "utf8") === text)
  check("the effective config is the same after migrating", (await c.load()).config.plan.minSteps === 4)
  w(legacy, `{ "plan": { "reminderEvery": 9 } }`)
  const again = (await c.settings.migrate({ scope: "project-file" as never })) as { moved: string[] }
  await c.flush()
  check("a second legacy file does not overwrite the first backup", existsSync(`${legacy}.migrated`) && readdirSync(join(c.proj, ".opencode")).filter((f) => f.startsWith("opencode-apex.jsonc.migrated")).length === 2 && readFileSync(`${legacy}.migrated`, "utf8") === text)
  check("an existing target keeps its keys and takes the missing ones", again.moved.includes("plan.reminderEvery") && readFileSync(target, "utf8").includes('"minSteps": 4') && readFileSync(target, "utf8").includes("9") && readFileSync(target, "utf8").includes("// keep this comment"))
  check("a .apex.bak of the target was kept", existsSync(`${target}.apex.bak`))
}
{
  const c = makeCase()
  const legacy = join(c.proj, ".opencode", "opencode-apex.jsonc")
  w(legacy, `{ "plan": { "minSteps": 4, "reminderEvery": 9 }, "guard": { "mode": "report" }, "modules": { "redact": false } }`)
  j(c.personal, { plan: { minSteps: 7 } })
  const reply = (await c.settings.migrate({ scope: "personal" as never })) as { moved: string[]; dropped: string[]; skipped: string[]; note: string }
  await c.flush()
  const personal = JSON.parse(readFileSync(c.personal, "utf8"))
  check("personal: keys the personal file already has stay", personal.plan.minSteps === 7 && reply.skipped.includes("plan.minSteps"))
  check("personal: missing normal keys are moved", personal.plan.reminderEvery === 9)
  check("personal: the repository file's sensitive keys are NOT moved to a trusted place", personal.guard === undefined && personal.modules === undefined && reply.dropped.includes("guard.mode") && /not moved/.test(reply.note))
  check("personal: the old file is kept as .migrated", !existsSync(legacy) && existsSync(`${legacy}.migrated`))
  const cfg = (await c.load()).config
  check("personal: the loader now takes them from the personal file, sensitive ones stay at their defaults", cfg.plan.reminderEvery === 9 && cfg.guard.mode === "enforce")
}
{
  const c = makeCase("global")
  w(join(c.proj, ".opencode", "opencode-apex.jsonc"), `{ "plan": { "minSteps": 4 } }`)
  const reply = (await c.settings.migrate({ scope: "personal" as never })) as { code?: string }
  check("no project: migrating to personal is refused", reply.code === "no-project")
}
{
  // The existing global migration still works, and the command text.
  const c = makeCase()
  w(join(c.globalDir, "opencode-apex.jsonc"), `{ "plan": { "minSteps": 4 } }`)
  j(join(c.globalDir, "opencode.json"), entry({ shell: { unbuffer: true } }))
  const out = await runMigrate(c.settings, "global")
  await c.flush()
  check("/apex-config-migrate global: moves into the global entry, old file kept as .migrated", /migration global/.test(out) && existsSync(join(c.globalDir, "opencode-apex.jsonc.migrated")) && JSON.stringify(JSON.parse(readFileSync(join(c.globalDir, "opencode.json"), "utf8"))).includes('"minSteps":4'), out)
  check("/apex-config-migrate with no argument prints the usage and moves nothing", /Usage/.test(await runMigrate(c.settings, "")))
  check("a command with an unknown place prints the usage", /Usage/.test(await runMigrate(c.settings, "elsewhere")))
}

console.warn = realWarn
rmSync(base, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)

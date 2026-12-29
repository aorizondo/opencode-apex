/**
 * B1 merge (core/config.ts readApexEntries / loadApexConfig) and origin resolution (settings.get).
 * Temp dirs only. Run: bun test/settings-sources.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadApexConfig, readApexEntries, resetSensitiveConfigWarnings } from "../core/config.js"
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

const root = mkdtempSync(join(tmpdir(), "apex-s6-sources-"))
const home = join(root, "home")
const configDir = join(root, "xdg")
const globalDir = join(configDir, "opencode")
const proj = join(home, "proj")
const projectOpencode = join(proj, "opencode.json")
mkdirSync(join(proj, ".git"), { recursive: true })
mkdirSync(globalDir, { recursive: true })
mkdirSync(join(proj, ".opencode"), { recursive: true })

const write = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value, null, 2))
const warnings: string[] = []
const originalWarn = console.warn
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(" "))
}
const silent = () => {
  warnings.length = 0
  resetSensitiveConfigWarnings()
}

// Global opencode.json: the trusted apex entry. Project opencode.json: replaces it wholesale in OpenCode (B1).
write(join(globalDir, "opencode.json"), {
  plugins: [{ package: "opencode-apex", options: { tour: { model: "global-model" }, plan: { minSteps: 5 }, guard: { mode: "enforce" } } }],
})
write(projectOpencode, {
  plugins: [{ package: "opencode-apex", options: { plan: { minSteps: 7 }, guard: { mode: "report" } } }],
})
// 2.5.0-beta.1: the repository trust gate asks by default. This test is about layering, not the gate (project-trust.test.ts has it), so
// the person's own config (OPENCODE_CONFIG_CONTENT, a trusted source) says "always", as in 2.4.
const ALWAYS: Record<string, string | undefined> = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [{ package: "opencode-apex", options: { projectConfig: { trust: "always" } } }] }) }
const env = ALWAYS
const base = { projectDir: proj, home, configDir, env, systemDir: null }

console.log("B1: project entries merge with the global entry, not replace it")
{
  silent()
  const loaded = await loadApexConfig({ ...base })
  check("project plan.minSteps wins over global", loaded.config.plan.minSteps === 7)
  check("global tour.model kept (merged, not replaced)", loaded.config.tour.model === "global-model")
  check("sensitive guard.mode from the project file ignored: global enforce kept", loaded.config.guard.mode === "enforce")
  check("one warning names the ignored project key", warnings.some((w) => w.includes("guard.mode") && w.includes("ignored")), warnings)
}

console.log("project walk: every ancestor up to the filesystem root, like OpenCode (discovery.ts:96)")
{
  silent()
  const parent = join(home, "parent")
  mkdirSync(join(parent, "child", ".git"), { recursive: true })
  write(join(parent, "opencode.json"), { plugins: [{ package: "opencode-apex", options: { plan: { minSteps: 2 }, tour: { model: "parent" } } }] })
  write(join(parent, "child", "opencode.json"), { plugins: [{ package: "opencode-apex", options: { plan: { minSteps: 3 } } }] })
  const loaded = await loadApexConfig({ ...base, projectDir: join(parent, "child") })
  check("nearest project file wins over the global entry and its ancestors", loaded.config.plan.minSteps === 3)
  check("a git dir does not stop the walk: ancestor file read", loaded.config.tour.model === "parent")
  const noGit = join(parent, "nogit")
  mkdirSync(noGit, { recursive: true })
  const noGitLoaded = await loadApexConfig({ ...base, projectDir: noGit })
  check("no git root: ancestors still read (no stop)", noGitLoaded.config.plan.minSteps === 2)
  const disabled = await loadApexConfig({ ...base, projectDir: join(parent, "child"), env: { OPENCODE_DISABLE_PROJECT_CONFIG: "1" } })
  check("OPENCODE_DISABLE_PROJECT_CONFIG skips project files", disabled.config.plan.minSteps === 5 && disabled.config.tour.model === "global-model")
  const atGlobal = await loadApexConfig({ ...base, projectDir: globalDir })
  check("projectDir equal to the global dir: no walk, global file kept", atGlobal.config.tour.model === "global-model")
  // OpenCode order (config.ts:399-407): every project file first, then every .opencode folder, root → nearest.
  mkdirSync(join(parent, ".opencode"), { recursive: true })
  write(join(parent, ".opencode", "opencode.json"), { plugins: [{ package: "opencode-apex", options: { plan: { minSteps: 4 } } }] })
  const order = (await readApexEntries({ ...base, projectDir: join(parent, "child") })).map((entry) => entry.path)
  const at = (file: string) => order.indexOf(file)
  check(
    "order: parent file, child file, then parent .opencode",
    at(join(parent, "opencode.json")) < at(join(parent, "child", "opencode.json")) && at(join(parent, "child", "opencode.json")) < at(join(parent, ".opencode", "opencode.json")),
    order,
  )
  check(".opencode folder overrides the direct project files (loaded later)", (await loadApexConfig({ ...base, projectDir: join(parent, "child") })).config.plan.minSteps === 4)
  rmSync(join(parent, ".opencode"), { recursive: true, force: true })
}

console.log("a local-path plugin entry whose package.json is opencode-apex is recognised")
{
  silent()
  const pathDir = join(root, "checkout-named-differently")
  mkdirSync(pathDir, { recursive: true })
  write(join(pathDir, "package.json"), { name: "opencode-apex", version: "2.0.0" })
  const pathProj = join(root, "pathproj")
  mkdirSync(join(pathProj, ".git"), { recursive: true })
  write(join(pathProj, "opencode.json"), { plugins: [{ package: pathDir, options: { plan: { minSteps: 12 } } }] })
  const entries = await readApexEntries({ ...base, projectDir: pathProj })
  check("path entry counted as an apex entry", entries.some((entry) => entry.options.plan !== undefined && (entry.options.plan as any).minSteps === 12), entries)
  const other = join(root, "other-plugin")
  mkdirSync(other, { recursive: true })
  write(join(other, "package.json"), { name: "some-other", version: "1.0.0" })
  write(join(pathProj, "opencode.json"), { plugins: [{ package: other, options: { plan: { minSteps: 13 } } }] })
  check("a path entry of another plugin is not apex", !(await readApexEntries({ ...base, projectDir: pathProj })).some((entry) => (entry.options.plan as any)?.minSteps === 13))
}

console.log("ctx.options: a fallback layer only when no file entry equals it")
{
  silent()
  const same = await loadApexConfig({ ...base, options: { plan: { minSteps: 7 }, guard: { mode: "report" } } })
  check("ctx.options equal to the project entry: no extra layer", same.config.plan.minSteps === 7)
  const other = await loadApexConfig({ ...base, options: { plan: { minSteps: 9 } } })
  check("ctx.options unknown to the files: extra layer on top", other.config.plan.minSteps === 9)
  const sensitive = await loadApexConfig({ ...base, options: { guard: { mode: "report" }, tour: { model: "x" } } })
  check("ctx.options sensitive value is not trusted", sensitive.config.guard.mode === "enforce")
}

console.log("deprecated opencode-apex.jsonc: still read, kept precedence, warned once")
{
  silent()
  write(join(proj, ".opencode", "opencode-apex.jsonc"), { plan: { minSteps: 9 } })
  const loaded = await loadApexConfig({ ...base })
  check("local deprecated file keeps its precedence (wins over the project entry)", loaded.config.plan.minSteps === 9)
  check("deprecation warned", warnings.some((w) => w.includes("deprecated")), warnings)
  silent()
  await loadApexConfig({ ...base })
  check("deprecation warned once per process", warnings.filter((w) => w.includes("deprecated")).length === 0, warnings)
}

console.log("origins (settings.get): origin, deprecated override, read-only, redaction")
{
  // Remove the deprecated local file for a clean origin check, then add it back below.
  rmSync(join(proj, ".opencode", "opencode-apex.jsonc"), { force: true })
  const storage = new Map<string, unknown>()
  const settings = createSettings({
    projectDir: proj,
    home,
    configDir,
    env,
    systemDir: null,
    storage: { get: async (k) => storage.get(k), set: async (k, v) => void storage.set(k, v) },
  })
  const view = (await settings.get({ scope: "global" })) as { entries: any[] }
  const row = (path: string) => view.entries.find((entry) => entry.path === path)
  check("global entry value has origin opencode.json (global)", row("tour.model")?.origin === "opencode.json (global)", row("tour.model"))
  check("project entry value has origin project opencode.json", row("plan.minSteps")?.origin === "project opencode.json", row("plan.minSteps"))
  check("default origin for untouched keys", row("idleCompact.afterMinutes")?.origin === "default")
  check("sensitive key: project file listed as ignoredFrom", row("guard.mode")?.ignoredFrom?.includes(projectOpencode) === true, row("guard.mode"))

  write(join(proj, ".opencode", "opencode-apex.jsonc"), { plan: { minSteps: 11 } })
  const withDeprecated = (await settings.get({ scope: "project" })) as { entries: any[] }
  const dep = withDeprecated.entries.find((entry) => entry.path === "plan.minSteps")
  check("deprecated file wins: origin is the deprecated file", dep?.origin === "opencode-apex.jsonc (deprecated)", dep)
  check("deprecated winner is marked overridden by its file", dep?.overriddenBy === join(proj, ".opencode", "opencode-apex.jsonc"), dep)
  check("project scope: sensitive keys are read-only", withDeprecated.entries.find((e) => e.path === "guard.mode")?.readOnly === true)
  rmSync(join(proj, ".opencode", "opencode-apex.jsonc"), { force: true })

  write(join(globalDir, "opencode.json"), {
    plugins: [{ package: "opencode-apex", options: { browser: { headers: { Authorization: "Bearer abc123" } }, tour: { model: "global-model" } } }],
  })
  const secretView = (await settings.get({ scope: "global" })) as { entries: any[] }
  const headers = secretView.entries.find((entry) => entry.path === "browser.headers")
  check("secret key: get gives a summary, not the value", headers?.value?.kind === "literal" && headers?.value?.set === true && headers?.redacted === true, headers)
  check("secret never appears in the reply", !JSON.stringify(secretView).includes("abc123"))
  check("raw values: ${VAR} is returned as written", ((await settings.get({ scope: "global" })) as { entries: any[] }).entries.find((e) => e.path === "tour.model")?.value === "global-model")
}

console.log("managed config: read-only origin")
{
  const managed = join(root, "etc-opencode")
  mkdirSync(managed, { recursive: true })
  write(join(managed, "opencode.json"), { plugins: [{ package: "opencode-apex", options: { tour: { model: "managed-model" } } }] })
  const settings = createSettings({
    projectDir: proj,
    home,
    configDir,
    env,
    systemDir: managed,
    storage: { get: async () => undefined, set: async () => undefined },
  })
  const view = (await settings.get({ scope: "global" })) as { entries: any[] }
  const tour = view.entries.find((entry) => entry.path === "tour.model")
  check("managed value wins with origin managed config", tour?.origin === "managed config" && tour?.value === "managed-model", tour)
  check("managed value is read-only", tour?.readOnly === true && tour?.readOnlyReason === "managed config is read-only", tour)
}

console.warn = originalWarn
rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

/**
 * Config trust (core/config.ts, loadApexConfig): sensitive keys count only from the global sources
 * (global file, plugin options in the global opencode.json, OPENCODE_CONFIG_CONTENT). Non-sensitive
 * keys keep the precedence global < inline < project. Temporary files only: no models, no server.
 * Run: bun test/config-trust.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { loadApexConfig, resetSensitiveConfigWarnings, SENSITIVE_CONFIG_PATHS } = await import(`${APEX}/core/config.ts`)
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

const root = mkdtempSync(join(tmpdir(), "apex-trust-"))
const projectDir = join(root, "proj")
const home = join(root, "home")
const configDir = join(root, "cfg")
const globalFile = join(configDir, "opencode", "opencode-apex.jsonc")
const globalOpencode = join(configDir, "opencode", "opencode.json")
const projectFile = join(projectDir, ".opencode", "opencode-apex.jsonc")
mkdirSync(join(projectDir, ".opencode"), { recursive: true })
mkdirSync(join(configDir, "opencode"), { recursive: true })
mkdirSync(home, { recursive: true })

const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value))
const warnings: string[] = []
const realWarn = console.warn
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(" "))
}
const load = (extra: Record<string, unknown> = {}) => loadApexConfig({ projectDir, home, configDir, env: {}, ...extra })
/** Warnings naming a key (quoted, so "modules.guard" does not match another key). */
const warned = (key: string) => warnings.filter((w) => w.includes(`"${key}"`)).length
const fresh = () => {
  resetSensitiveConfigWarnings()
  warnings.length = 0
}

console.log("sensitive keys: the project file cannot change them")
{
  write(projectFile, { modules: { guard: false, advisor: false }, guard: { mode: "enforce" } })
  fresh()
  const c = await load()
  check("project: modules.guard=false is ignored", c.config.modules.guard !== false)
  check("project: modules.advisor=false is ignored", c.config.modules.advisor !== false)
  check("project: guard.mode=enforce is ignored (default report)", c.config.guard.mode === "report")
  check("project: one warning per key, naming the file", warned("modules.guard") === 1 && warnings.some((w) => w.includes("project file")))
  rmSync(projectFile, { force: true })
}

console.log("sensitive keys: inline plugin options without an equal global value")
{
  fresh()
  const c = await load({ options: { grants: { allow: [{ action: "shell", pattern: "rm *" }] }, modules: { redact: false } } })
  check("inline: grants.allow without a global value is ignored", c.config.grants.allow.length === 0)
  check("inline: modules.redact=false is ignored", c.config.modules.redact !== false)
  check("inline: warning names ctx.options", warnings.some((w) => w.includes("plugin options (ctx.options)")))
}

console.log("sensitive keys: the same values in the global sources count")
{
  write(globalFile, { modules: { guard: true }, grants: { allow: [{ action: "shell", pattern: "ls *" }] } })
  write(globalOpencode, { plugins: [{ package: "opencode-apex", options: { modules: { advisor: false } } }] })
  fresh()
  const c = await load()
  check("global file: modules.guard=true counts", c.config.modules.guard === true)
  check("global file: grants.allow counts", c.config.grants.allow.some((r: any) => r.pattern === "ls *"))
  check("global opencode.json (plugins): modules.advisor=false counts", c.config.modules.advisor === false)
  check("no warnings for global values", warnings.filter((w) => w.includes("is ignored")).length === 0)
  const same = await load({ options: { modules: { advisor: false } } })
  check("ctx.options equal to the global value: counts, no warning", same.config.modules.advisor === false && warned("modules.advisor") === 0)
}

console.log("OPENCODE_CONFIG: replaces the global opencode.json path")
{
  const custom = join(root, "custom-opencode.json")
  write(custom, { plugins: [{ package: "opencode-apex", options: { modules: { cred: false } } }] })
  fresh()
  const c = await load({ env: { OPENCODE_CONFIG: custom } })
  check("OPENCODE_CONFIG: modules.cred=false counts", c.config.modules.cred === false)
  check("OPENCODE_CONFIG: the XDG path is not read (advisor not false)", c.config.modules.advisor !== false)
}

console.log("OPENCODE_CONFIG_CONTENT counts as global")
{
  fresh()
  const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [{ package: "opencode-apex", options: { modules: { redact: false } } }] }) }
  const c = await load({ env })
  check("content: modules.redact=false counts", c.config.modules.redact === false)
  check("content: no warning", warned("modules.redact") === 0)
}

console.log("legacy plugin entry shapes")
{
  write(globalOpencode, { plugin: [["opencode-apex@2.0.1", { modules: { tempAccess: false } }], "some-other-plugin"] })
  fresh()
  const c = await load()
  check("legacy plugin: [name@version, options] tuple counts", c.config.modules.tempAccess === false)
  write(globalOpencode, { plugin: ["opencode-apex"] })
  const bare = await load()
  check("legacy plugin: bare string carries no options", bare.config.modules.tempAccess !== false)
}

console.log("non-sensitive keys: global < inline < project")
{
  write(globalFile, { plan: { minSteps: 4 } })
  write(globalOpencode, { plugins: [{ package: "opencode-apex", options: { idleCompact: { afterMinutes: 30 } } }] })
  write(projectFile, { plan: { minSteps: 7 }, idleCompact: { afterMinutes: 9 } })
  fresh()
  const c = await load({ options: { plan: { minSteps: 5 }, ui: { forms: false } } })
  check("project beats inline and global (plan.minSteps=7)", c.config.plan.minSteps === 7)
  check("project beats the global opencode.json (idleCompact.afterMinutes=9)", c.config.idleCompact.afterMinutes === 9)
  check("inline non-sensitive key still works (ui.forms=false)", c.config.ui.forms === false)
  check("non-sensitive keys: no warnings", warnings.length === 0)
  rmSync(projectFile, { force: true })
}

console.log("one warning per key and source")
{
  write(projectFile, { modules: { events: false } })
  fresh()
  await load()
  await load()
  check("two loads of the same project file: one warning", warned("modules.events") === 1)
  await load({ options: { modules: { events: false } } })
  await load({ options: { modules: { events: false } } })
  check("inline source adds one warning, not one per load", warned("modules.events") === 2)
  rmSync(projectFile, { force: true })
}

console.log("sensitive list")
{
  const has = (path: string) => SENSITIVE_CONFIG_PATHS.includes(path)
  check("whole blocks: guard, advisor, grants, redact, cred", ["guard", "advisor", "grants", "redact", "cred"].every(has))
  check("module switches: guard, advisor, redact, cred, tempAccess, endpoints", ["modules.guard", "modules.advisor", "modules.redact", "modules.cred", "modules.tempAccess", "modules.endpoints"].every(has))
  check("parts: events.server and events.tools", has("events.server") && has("events.tools"))
}

console.warn = realWarn
console.log(`\n${passed} ok, ${failed} failed`)
rmSync(root, { recursive: true, force: true })
if (failed) process.exit(1)

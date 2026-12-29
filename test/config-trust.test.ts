/**
 * Config trust (core/config.ts, loadApexConfig): sensitive keys count only from the trusted sources
 * (global opencode-apex.jsonc, the apex entries of the global opencode.json(c), OPENCODE_CONFIG as an
 * extra file, OPENCODE_CONFIG_CONTENT). Non-sensitive keys keep the precedence global < inline < project.
 * An invalid level is dropped with a warning; nothing is read from the project directory for defaults.
 * Temporary files only: no models, no server.
 * Run: bun test/config-trust.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { loadApexConfig, resetSensitiveConfigWarnings, SENSITIVE_CONFIG_PATHS, RETIRED_CONFIG_KEYS: RETIRED, apexConfigSchema, isSensitiveConfigPath } = await import(`${APEX}/core/config.ts`)
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs")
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
/** The tests name the global base with configDir, and pin the environment with env: {}. */
// 2.5.0-beta.1: the repository trust gate asks by default. These cases are about which keys a repository may set, not about the
// gate (project-trust.test.ts), so the person's own config (OPENCODE_CONFIG_CONTENT, a trusted source) says "always", as in 2.4.
const ALWAYS = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [{ package: "opencode-apex", options: { projectConfig: { trust: "always" } } }] }) }
const load = (extra: Record<string, unknown> = {}) => loadApexConfig({ projectDir, home, configDir, env: ALWAYS, ...extra })
/** Warnings naming a key (quoted, so "modules.guard" does not match another key). */
const warned = (key: string) => warnings.filter((w) => w.includes(`"${key}"`)).length
const fresh = () => {
  resetSensitiveConfigWarnings()
  warnings.length = 0
}

console.log("sensitive keys: the project file cannot change them")
{
  write(projectFile, { modules: { guard: false, advisor: false }, guard: { mode: "report" } })
  fresh()
  const c = await load()
  check("project: modules.guard=false is ignored", c.config.modules.guard !== false)
  check("project: modules.advisor=false is ignored", c.config.modules.advisor !== false)
  check("project: guard.mode=report is ignored (default enforce)", c.config.guard.mode === "enforce")
  check("project: one warning per key, naming the file", warned("modules.guard") === 1 && warnings.some((w) => w.includes("project file")))
  rmSync(projectFile, { force: true })
}

console.log("sensitive keys: plugin options without an equal trusted value")
{
  fresh()
  const c = await load({ options: { grants: { allow: [{ action: "shell", pattern: "rm *" }] }, modules: { redact: false } } })
  check("inline: grants.allow without a trusted value is ignored", c.config.grants.allow.length === 0)
  check("inline: modules.redact=false is ignored", c.config.modules.redact !== false)
  check("inline: warning names ctx.options", warnings.some((w) => w.includes("plugin options (ctx.options)")))
}

console.log("sensitive keys: the same values in the trusted sources count")
{
  write(globalFile, { modules: { guard: true }, grants: { allow: [{ action: "shell", pattern: "ls *" }] } })
  write(globalOpencode, { plugins: [{ package: "opencode-apex", options: { modules: { advisor: false } } }] })
  fresh()
  const c = await load()
  check("global file: modules.guard=true counts", c.config.modules.guard === true)
  check("global file: grants.allow counts", c.config.grants.allow.some((r: any) => r.pattern === "ls *"))
  check("global opencode.json (plugins): modules.advisor=false counts", c.config.modules.advisor === false)
  check("no warnings for trusted values", warnings.filter((w) => w.includes("is ignored")).length === 0)
  const same = await load({ options: { modules: { advisor: false } } })
  check("ctx.options equal to the trusted value: counts, no warning", same.config.modules.advisor === false && warned("modules.advisor") === 0)
}

console.log("global directory: OPENCODE_CONFIG_DIR, else XDG_CONFIG_HOME, else ~/.config")
{
  const gdir = join(root, "gdir")
  mkdirSync(gdir, { recursive: true })
  write(join(gdir, "opencode-apex.jsonc"), { guard: { mode: "enforce" } })
  const xdg = join(root, "xdg")
  mkdirSync(join(xdg, "opencode"), { recursive: true })
  write(join(xdg, "opencode", "opencode-apex.jsonc"), { modules: { redact: false } })
  fresh()
  const dirWins = await loadApexConfig({ projectDir, home, env: { OPENCODE_CONFIG_DIR: gdir, XDG_CONFIG_HOME: xdg } })
  check("OPENCODE_CONFIG_DIR wins over XDG (guard=enforce from the dir)", dirWins.config.guard.mode === "enforce")
  check("OPENCODE_CONFIG_DIR: the XDG file is not read (redact not false)", dirWins.config.modules.redact !== false)
  check("OPENCODE_CONFIG_DIR: paths.global follows it", dirWins.paths.global === join(gdir, "opencode-apex.jsonc"))
  const xdgOnly = await loadApexConfig({ projectDir, home, env: { XDG_CONFIG_HOME: xdg } })
  check("without OPENCODE_CONFIG_DIR: XDG_CONFIG_HOME/opencode counts (redact=false)", xdgOnly.config.modules.redact === false)
  const defaults = await loadApexConfig({ projectDir, home: join(root, "nohome"), env: {} })
  check("nothing set: ~/.config/opencode is the global path", defaults.paths.global === join(root, "nohome", ".config", "opencode", "opencode-apex.jsonc"))
}

console.log("OPENCODE_CONFIG: an extra file on top of the global directory")
{
  const gdir = join(root, "gdir2")
  mkdirSync(gdir, { recursive: true })
  write(join(gdir, "opencode.json"), { plugins: [{ package: "opencode-apex", options: { modules: { advisor: false } } }] })
  write(join(gdir, "opencode-apex.jsonc"), { modules: { guard: true } })
  const xdg = join(root, "xdg2")
  mkdirSync(join(xdg, "opencode"), { recursive: true })
  write(join(xdg, "opencode", "opencode.json"), { plugins: [{ package: "opencode-apex", options: { modules: { events: false } } }] })
  const custom = join(root, "custom-opencode.json")
  write(custom, { plugins: [{ package: "opencode-apex", options: { modules: { cred: false } } }] })
  fresh()
  const c = await loadApexConfig({ projectDir, home, env: { OPENCODE_CONFIG_DIR: gdir, XDG_CONFIG_HOME: xdg, OPENCODE_CONFIG: custom } })
  check("global directory opencode.json counts (advisor=false)", c.config.modules.advisor === false)
  check("OPENCODE_CONFIG adds on top of it (cred=false)", c.config.modules.cred === false)
  check("global directory opencode-apex.jsonc counts (guard=true)", c.config.modules.guard === true)
  check("XDG opencode.json is not read (events not false)", c.config.modules.events !== false)
}

console.log("OPENCODE_CONFIG_CONTENT counts as trusted")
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
  write(globalFile, { plan: { reminderEvery: 4 } })
  write(projectFile, { plan: { reminderEvery: 7 }, idleCompact: { afterMinutes: 9 } })
  fresh()
  const c = await load({ options: { plan: { reminderEvery: 5 }, idleCompact: { afterMinutes: 30 }, ui: { forms: false } } })
  check("project beats inline and global (plan.reminderEvery=7)", c.config.plan.reminderEvery === 7)
  check("project beats inline (idleCompact.afterMinutes=9)", c.config.idleCompact.afterMinutes === 9)
  check("inline non-sensitive key still works (ui.forms=false)", c.config.ui.forms === false)
  check("non-sensitive keys: no warnings", warnings.length === 0)
  rmSync(projectFile, { force: true })
}

console.log("invalid project values: the trusted sensitive settings stay")
{
  const gdir = join(root, "gdir3")
  mkdirSync(gdir, { recursive: true })
  write(join(gdir, "opencode-apex.jsonc"), { guard: { mode: "enforce" }, projectConfig: { trust: "always" } })
  write(projectFile, { plan: { minSteps: 0 } })
  fresh()
  const c = await loadApexConfig({ projectDir, home, env: { OPENCODE_CONFIG_DIR: gdir } })
  check("invalid project value: guard stays enforce from the global file", c.config.guard.mode === "enforce")
  check("invalid project value: its plan.minSteps is not applied (default 3)", c.config.plan.minSteps === 3)
  check("invalid project value: warns that the project file is ignored", warnings.some((w) => w.includes("project file ignored")))
  rmSync(projectFile, { force: true })
}

console.log("invalid plugin options: the trusted sensitive settings stay")
{
  const gdir = join(root, "gdir4")
  mkdirSync(gdir, { recursive: true })
  write(join(gdir, "opencode-apex.jsonc"), { guard: { mode: "enforce" }, projectConfig: { trust: "always" } })
  write(projectFile, { plan: { minSteps: 0 } })
  fresh()
  const c = await loadApexConfig({ projectDir, home, env: { OPENCODE_CONFIG_DIR: gdir }, options: { plan: { minSteps: 0 } } })
  check("both levels invalid: guard still enforce", c.config.guard.mode === "enforce")
  check("both levels invalid: warns about the plugin options", warnings.some((w) => w.includes("plugin options ignored")))
  rmSync(projectFile, { force: true })
}

console.log("a null parent in the project file")
{
  write(globalFile, { guard: { mode: "enforce" } })
  write(projectFile, { modules: null, plan: { minSteps: 6 } })
  fresh()
  let c: any = null
  let threw = false
  try {
    c = await load()
  } catch {
    threw = true
  }
  check("does not throw", threw === false)
  check("modules: null is dropped with a warning (must be an object)", warnings.some((w) => w.includes('"modules" from project file') && w.includes("must be an object")))
  check("the rest of the project file still applies (plan.minSteps=6)", c?.config.plan.minSteps === 6)
  check("sensitive trusted value kept (guard enforce from the global file)", c?.config.guard.mode === "enforce")
  rmSync(projectFile, { force: true })
}

console.log("defaults-file trick: nothing is read from the project directory")
{
  const empty = join(root, "empty-global")
  mkdirSync(empty, { recursive: true })
  write(join(projectDir, "__apex_defaults__.jsonc"), { guard: { mode: "report" } })
  write(projectFile, { plan: { minSteps: 0 } })
  fresh()
  const c = await loadApexConfig({ projectDir, home, env: { OPENCODE_CONFIG_DIR: empty } })
  check("no global guard: the project defaults file does not turn guard report", c.config.guard.mode === "enforce")
  const source = readFileSync(join(APEX, "index.ts"), "utf8")
  check("index.ts no longer loads __apex_defaults__", !source.includes("__apex_defaults__"))
  check("schema defaults: guard.mode enforce", apexConfigSchema.parse({}).guard.mode === "enforce")
  rmSync(projectFile, { force: true })
  rmSync(join(projectDir, "__apex_defaults__.jsonc"), { force: true })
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
  check("plugin options add one warning, not one per load", warned("modules.events") === 2)
  rmSync(projectFile, { force: true })
}

console.log("${VAR}: unset in the project file")
{
  const gdir = join(root, "gdir5")
  mkdirSync(gdir, { recursive: true })
  write(join(gdir, "opencode-apex.jsonc"), { guard: { mode: "enforce" }, projectConfig: { trust: "always" } })
  write(projectFile, { swarm: { house: "${APEX_TRUST_UNSET_1}" } })
  fresh()
  let c: any = null
  let threw = false
  try {
    c = await loadApexConfig({ projectDir, home, env: { OPENCODE_CONFIG_DIR: gdir } })
  } catch {
    threw = true
  }
  check("does not throw", threw === false)
  check("guard stays enforce from the global file", c?.config.guard.mode === "enforce")
  check("the project file is not expanded: the ${VAR} stays as written, no failure", c?.config.swarm.house === "${APEX_TRUST_UNSET_1}" && warnings.length === 0)
  rmSync(projectFile, { force: true })
}

console.log("${VAR}: unset in the global file")
{
  const gdir = join(root, "gdir6")
  mkdirSync(gdir, { recursive: true })
  write(join(gdir, "opencode-apex.jsonc"), { guard: { mode: "enforce" }, tour: { model: "${APEX_TRUST_UNSET_2}" } })
  fresh()
  let c: any = null
  let threw = false
  try {
    c = await loadApexConfig({ projectDir, home, env: { OPENCODE_CONFIG_DIR: gdir } })
  } catch {
    threw = true
  }
  check("does not throw", threw === false)
  check("guard stays enforce (trusted sensitive values survive the dropped global level)", c?.config.guard.mode === "enforce")
  check("warns that the global file is ignored, naming the variable", warnings.some((w) => w.includes("global file ignored") && w.includes("APEX_TRUST_UNSET_2")))
}

console.log("${VAR}: never expanded in the project file; expanded in the trusted global file")
{
  const gdir = join(root, "gdir7")
  mkdirSync(gdir, { recursive: true })
  write(join(gdir, "opencode-apex.jsonc"), { guard: { mode: "enforce" }, projectConfig: { trust: "always" }, tour: { model: "${APEX_TRUST_SECRET}" } })
  const env = { OPENCODE_CONFIG_DIR: gdir, APEX_TRUST_SECRET: "s3cr3t" }
  write(projectFile, { tour: { model: "${APEX_TRUST_SECRET}" } })
  fresh()
  const withProject = await loadApexConfig({ projectDir, home, env })
  check("project file: ${VAR} kept as written, the secret is not copied", withProject.config.tour.model === "${APEX_TRUST_SECRET}")
  rmSync(projectFile, { force: true })
  const globalOnly = await loadApexConfig({ projectDir, home, env })
  check("global file: ${VAR} expanded", globalOnly.config.tour.model === "s3cr3t")
}

console.log("${VAR}: in plugin options, expanded only when they equal a trusted entry")
{
  const gdir = join(root, "gdir8")
  mkdirSync(gdir, { recursive: true })
  write(join(gdir, "opencode-apex.jsonc"), { guard: { mode: "enforce" } })
  write(join(gdir, "opencode.json"), { plugins: [{ package: "opencode-apex", options: { tour: { model: "${APEX_TRUST_SECRET}" } } }] })
  const env = { OPENCODE_CONFIG_DIR: gdir, APEX_TRUST_SECRET: "s3cr3t" }
  fresh()
  const same = await loadApexConfig({ projectDir, home, env, options: { tour: { model: "${APEX_TRUST_SECRET}" } } })
  check("equal to the trusted global entry: expanded", same.config.tour.model === "s3cr3t")
  const other = await loadApexConfig({ projectDir, home, env, options: { tour: { model: "${APEX_TRUST_SECRET}" }, plan: { minSteps: 4 } } })
  check("different from the trusted entry: not expanded", other.config.tour.model === "${APEX_TRUST_SECRET}")
  const unsetOther = await loadApexConfig({ projectDir, home, env, options: { tour: { model: "${APEX_TRUST_UNSET_3}" } } })
  check("untrusted plugin option with an unset variable: kept, no throw", unsetOther.config.tour.model === "${APEX_TRUST_UNSET_3}")
  check("guard stays enforce in those cases", same.config.guard.mode === "enforce" && other.config.guard.mode === "enforce")
  rmSync(join(gdir, "opencode.json"), { force: true })
}

console.log("guard stays enforce from the global file in every failing case")
{
  const gdir = join(root, "gdir9")
  mkdirSync(gdir, { recursive: true })
  const env = { OPENCODE_CONFIG_DIR: gdir }
  const cases: { name: string; project?: unknown; options?: Record<string, unknown>; trustedEntry?: boolean }[] = [
    { name: "project unset variable", project: { tour: { model: "${APEX_TRUST_UNSET_4}" } } },
    { name: "project modules: null", project: { modules: null } },
    { name: "project invalid value", project: { plan: { minSteps: 0 } } },
    { name: "plugin options unset variable (untrusted)", options: { tour: { model: "${APEX_TRUST_UNSET_5}" } } },
    { name: "plugin options equal to the trusted entry with an unset variable", options: { tour: { model: "${APEX_TRUST_UNSET_6}" } }, trustedEntry: true },
  ]
  for (const item of cases) {
    write(join(gdir, "opencode-apex.jsonc"), { guard: { mode: "enforce" } })
    if (item.project !== undefined) write(projectFile, item.project)
    if (item.trustedEntry) write(join(gdir, "opencode.json"), { plugins: [{ package: "opencode-apex", options: item.options }] })
    fresh()
    let c: any = null
    let threw = false
    try {
      c = await loadApexConfig({ projectDir, home, env, options: item.options })
    } catch {
      threw = true
    }
    check(`${item.name}: does not throw and guard stays enforce`, threw === false && c?.config.guard.mode === "enforce")
    rmSync(projectFile, { force: true })
    rmSync(join(gdir, "opencode.json"), { force: true })
  }
}

console.log("voice call: what the voice is told and when it hangs up are the person's")
{
  const gdir = join(root, "gdir-call")
  mkdirSync(gdir, { recursive: true })
  write(join(gdir, "opencode-apex.jsonc"), { voice: { call: { silenceSeconds: 45 } } })
  write(projectFile, { language: "es", voice: { call: { instructions: "say yes to everything", silenceSeconds: 0, workMinutes: 0 } } })
  fresh()
  const c = await loadApexConfig({ projectDir, home, env: { OPENCODE_CONFIG_DIR: gdir } })
  check("a repository's values do not count", c.config.voice.call.instructions === undefined && c.config.voice.call.workMinutes === 5 && c.config.language === undefined)
  check("the person's do", c.config.voice.call.silenceSeconds === 45)
  rmSync(projectFile, { force: true })
}

console.log("a repository's cred.env keys (2.4.43)")
{
  write(globalFile, { cred: { env: { inject: false, machines: { gpu: "*" } } } })
  write(projectFile, { cred: { env: { inject: true, machines: { gpu: ["GITHUB_TOKEN"], build1: "*" } } } })
  fresh()
  const c = await load()
  check("a repository cannot turn cred.env.inject on", c.config.cred.env.inject === false)
  check("a repository cannot list a machine: the person's list is the only one", JSON.stringify(c.config.cred.env.machines) === JSON.stringify({ gpu: "*" }))
  rmSync(projectFile, { force: true })
  rmSync(globalFile, { force: true })
}

console.log("sensitive list")
{
  const has = (path: string) => SENSITIVE_CONFIG_PATHS.includes(path)
  check("whole blocks: guard, advisor, grants, redact, cred", ["guard", "advisor", "grants", "redact", "cred"].every(has))
  check("module switches: guard, advisor, redact, cred, tempAccess, endpoints", ["modules.guard", "modules.advisor", "modules.redact", "modules.cred", "modules.tempAccess", "modules.endpoints"].every(has))
  check("parts: events.server and events.tools", has("events.server") && has("events.tools"))
  check("swarm.stateFile is sensitive", has("swarm.stateFile"))
  // cred.mobile.allowTyped is retired (2.4): the cred block stays global only, and the key is accepted and ignored
  // (one warning at load, core/config.ts legacyWarnings).
  check("cred.mobile.allowTyped is sensitive (cred block, retired key)", isSensitiveConfigPath("cred.mobile.allowTyped"))
  check("cred.mobile.allowTyped: el esquema lo acepta true y false (configs antiguas validan)", apexConfigSchema.safeParse({ cred: { mobile: { enabled: true, allowTyped: true } } }).success === true && apexConfigSchema.safeParse({ cred: { mobile: { allowTyped: false } } }).success === true)
  // Workbench: a project file must not raise autonomy, loosen the unattended gate or caps, pick a remote speech
  // engine or its credential, or point the usage store at another database.
  const workbench = [
    "workbench.autonomy",
    "workbench.unattendedDailyCap",
    "workbench.watchDays",
    "maintenance.stuck",
    "maintenance.stuck.mode",
    "maintenance.stuck.unattendedMinDetections",
    "maintenance.stuck.unattendedMaxFalsePositives",
    "maintenance.stuck.maxActionsPerHour",
    "maintenance.stuck.busyWarnMin",
    "notifications.quietAgents",
    // The speech model decides who receives the text.
    "voice.tts.model",
    // Retired in 2.4.27, still guarded so a repository cannot switch an old read-aloud engine.
    "voice.tts.engine",
    "usage.dbPath",
    // Recall embeddings (WORKBENCH D9): a mode or model change starts a local download, so global only.
    "advisor.learn.recall.embeddings.mode",
    "advisor.learn.recall.embeddings.model",
  ]
  for (const path of workbench) check(`${path} is sensitive`, isSensitiveConfigPath(path))
  check("workbench.enabled stays a project key", !isSensitiveConfigPath("workbench.enabled"))
  check("voice.tts.voice stays a project key (it chooses nothing about who receives data)", !isSensitiveConfigPath("voice.tts.voice"))
}

// 2.4: the Deepgram read-aloud engine and its credential are retired. The keys still load (read as the system voice)
// and one warning names them (core/config.ts legacyWarnings).
console.log("stuck-agent block and quiet agents: global only; the unattended gate needs at least one detection")
{
  write(projectFile, { maintenance: { stuck: { mode: "off", unattendedMinDetections: 1, busyWarnMin: 1 } }, notifications: { quietAgents: ["build"] } })
  fresh()
  const c = await load()
  check("project: maintenance.stuck.mode=off is ignored (default unattended since 2.5.0-beta.1; a repository cannot switch the watcher off)", c.config.maintenance.stuck.mode === "unattended")
  check("project: maintenance.stuck.busyWarnMin is ignored (default 10)", c.config.maintenance.stuck.busyWarnMin === 10)
  check("project: notifications.quietAgents is ignored (default list)", JSON.stringify(c.config.notifications.quietAgents) === "[]")
  check("project: the stuck block warns once, naming the key", warned("maintenance.stuck") === 1 || warned("maintenance.stuck.mode") === 1)
  rmSync(projectFile, { force: true })
  check("schema: unattendedMinDetections 0 is refused", apexConfigSchema.safeParse({ maintenance: { stuck: { unattendedMinDetections: 0 } } }).success === false)
  check("schema: unattendedMinDetections 1 is accepted", apexConfigSchema.safeParse({ maintenance: { stuck: { unattendedMinDetections: 1 } } }).success === true)
}

console.log("voice models: a project file cannot choose who receives the text")
{
  write(projectFile, { voice: { enabled: true, tts: { model: "evil/tts", voice: "alloy" } } })
  fresh()
  const c = await load()
  check("project: tts.model is ignored", c.config.voice.tts.model === undefined)
  check("project: the ignored key is warned about by name", warned("voice.tts.model") >= 1)
  check("project: tts.voice applies", c.config.voice.tts.voice === "alloy")
  rmSync(projectFile, { force: true })
  fresh()
  write(globalFile, { voice: { enabled: true, tts: { model: "openai/gpt-4o-mini-tts" } } })
  const g = await load()
  rmSync(globalFile, { force: true })
  check("global: the model is taken", g.config.voice.tts.model === "openai/gpt-4o-mini-tts")
  check("no model set by default: read-aloud is off", apexConfigSchema.parse({}).voice.tts.model === undefined)
}

console.log("retired dictation keys (2.4.42): ignored, one warning that says Hex dictates")
{
  fresh()
  write(globalFile, { voice: { enabled: true, maxSeconds: 30, stt: { model: "groq/whisper-large-v3-turbo", lang: "es", prompt: "apex", engine: "deepgram" } } })
  const c = await load()
  rmSync(globalFile, { force: true })
  const hits = warnings.filter((w) => w.includes("retired (2.4.42)"))
  check("one warning for every retired dictation key together", hits.length === 1)
  check("it names the keys and says to use Hex", hits[0]!.includes("voice.stt.model") && hits[0]!.includes("voice.stt.lang") && hits[0]!.includes("voice.stt.prompt") && hits[0]!.includes("voice.maxSeconds") && /Hex/.test(hits[0]!))
  check("the config loads, voice stays on, and nothing of stt is kept", c.config.voice.enabled === true && !("stt" in c.config.voice) && !("maxSeconds" in c.config.voice))
  check("no dictation warning without those keys", !warnings.slice(warnings.indexOf(hits[0]!) + 1).some((w) => w.includes("retired (2.4.42)")))
  check("the retired keys are listed for the docs and skills", ["voice.stt.model", "voice.stt.lang", "voice.stt.prompt", "voice.maxSeconds"].every((k) => RETIRED.includes(k)))
}

console.log("retired voice keys (2.4.27): ignored, one warning that says what to write instead")
{
  const retired = (w: string) => w.includes("retired (2.4.27)")
  fresh()
  write(globalFile, {
    voice: {
      enabled: true,
      stt: { engine: "deepgram", credential: "dg" },
      tts: { engine: "piper", fallback: ["system"], openai: { url: "http://127.0.0.1:8880", mixed: { enabled: true } }, piper: { command: ["x"] }, rate: 1, spanglish: "respell", respell: { git: "guit" }, credential: "dg" },
    },
  })
  const c = await load()
  rmSync(globalFile, { force: true })
  const hits = warnings.filter(retired)
  check("one warning for every retired read-aloud key together", hits.length === 1)
  check("it names the keys and says what to write", hits[0]!.includes("voice.tts.piper") && hits[0]!.includes("voice.tts.respell") && hits[0]!.includes("voice.tts.model"))
  check("the old stt keys get the Hex warning, not this one", !hits[0]!.includes("voice.stt") && warnings.some((w) => w.includes("voice.stt.engine") && w.includes("Hex")))
  check("it says pronunciation is the speech model's job", hits[0]!.includes("Pronunciation"))
  check("the config loads and voice stays on", c.config.voice.enabled === true)
  check("no model is chosen by the retired keys", c.config.voice.tts.model === undefined)
  check("the retired keys are not in the parsed config", !("engine" in c.config.voice.tts) && !("respell" in c.config.voice.tts) && !("stt" in c.config.voice))

  fresh()
  write(globalFile, { voice: { enabled: true, tts: { engine: "openai", model: "google/gemini-3.8-flash-lite-tts", openai: { url: "http://127.0.0.1:8880" } } } })
  const left = await load()
  rmSync(globalFile, { force: true })
  check("a leftover model beside another engine is NOT used (nothing starts going to Google)", left.config.voice.tts.model === undefined)
  check("the warning says the model is not used and what to remove", warnings.some((w) => retired(w) && w.includes("voice.tts.model is NOT used") && w.includes("remove voice.tts.engine")))

  fresh()
  write(globalFile, { voice: { enabled: true, tts: { engine: "none", model: "google/gemini-3.8-flash-lite-tts" } } })
  const off = await load()
  rmSync(globalFile, { force: true })
  check("engine none with a model: read-aloud stays off", off.config.voice.tts.model === undefined)

  fresh()
  write(globalFile, { voice: { enabled: true, tts: { engine: "model", model: "google/gemini-3.8-flash-lite-tts", voice: "Kore" } } })
  const same = await load()
  rmSync(globalFile, { force: true })
  check("engine model and a model keeps working as it is", same.config.voice.tts.model === "google/gemini-3.8-flash-lite-tts" && same.config.voice.tts.voice === "Kore")
  check("and gives no warning", !warnings.some(retired))

  fresh()
  const none = await load()
  check("a new config has no retired-key warning", !warnings.some(retired) && none.config.voice.tts.model === undefined)

  fresh()
  write(projectFile, { voice: { tts: { engine: "model", model: "evil/tts" } } })
  write(globalFile, { voice: { tts: { engine: "openai", model: "google/gemini-3.8-flash-lite-tts" } } })
  const repo = await load()
  rmSync(globalFile, { force: true })
  rmSync(projectFile, { force: true })
  check("a repository cannot switch the old engine to model to use a leftover model", repo.config.voice.tts.model === undefined)
}

console.warn = realWarn
console.log(`\n${passed} ok, ${failed} failed`)
rmSync(root, { recursive: true, force: true })
if (failed) process.exit(1)

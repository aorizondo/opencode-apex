/**
 * 2.5.0-beta.1 defaults: an empty config is a working, coherent setup; a 2.4 config keeps what it wrote down; the keys a
 * repository may not set stay that way; pre-release versions are accepted everywhere the version is read.
 * Temp dirs only. Run: bun test/defaults-2-5.test.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const C = await import(`${APEX}/core/config.ts`)
const { newerVersion } = await import(`${APEX}/core/daemon-client.ts`)
const T = await import(`${APEX}/core/tour-state.ts`)
const { DEFAULT_STUCK_OPTIONS } = await import(`${APEX}/core/stuck-rules.ts`)
const { DEFAULT_NUDGE } = await import(`${APEX}/core/memory-track.ts`)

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

const root = mkdtempSync(join(tmpdir(), "apex-d25-"))
const home = join(root, "home")
const configDir = join(root, "cfg")
const globalDir = join(configDir, "opencode")
const projectDir = join(root, "proj")
mkdirSync(home, { recursive: true })
mkdirSync(globalDir, { recursive: true })
mkdirSync(join(projectDir, ".opencode"), { recursive: true })
const warnings: string[] = []
const realWarn = console.warn
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "))
const entry = (options: Record<string, unknown>) => JSON.stringify({ plugins: [{ package: "opencode-apex", options }] })
const load = (options?: Record<string, unknown>, env: Record<string, string | undefined> = {}) => {
  if (options) writeFileSync(join(globalDir, "opencode.json"), entry(options))
  else rmSync(join(globalDir, "opencode.json"), { force: true })
  C.resetSensitiveConfigWarnings()
  warnings.length = 0
  return C.loadApexConfig({ projectDir, home, configDir, env, systemDir: null })
}

console.log("empty config: a working, coherent setup")
{
  const { config: c, raw } = await load()
  check("no warnings and no key written", warnings.length === 0 && JSON.stringify(raw?.merged) === "{}", warnings)
  check("the watcher acts, outside the workbench switch, with the open gate", c.maintenance.stuck.mode === "unattended" && c.maintenance.stuck.gate === "open" && c.maintenance.stuck.standalone === true)
  check("workbench on; its autonomy stays supervised", c.workbench.enabled === true && c.workbench.autonomy === "supervised")
  check("safe defaults, compaction agent and fan-out (without apex_llm) on", c.swarm.safeDefaults === true && c.swarm.compactionAgent === true && c.swarm.fanout.enabled === true && c.swarm.fanout.llm.enabled === false && c.swarm.fanout.workers.enabled === true)
  check("idle compaction prepares and applies on return, from 100k tokens", c.idleCompact.mode === "hold" && c.idleCompact.applyOn === "resume" && c.idleCompact.minTokens === 100_000)
  check("memory: nudge and daily pass on; import off (2.5.0-beta.6); embeddings off; store stays apex", c.advisor.learn.nudge.enabled && c.advisor.learn.daily.enabled && !c.memory.import.claude.enabled && c.advisor.learn.recall.embeddings.mode === "off" && c.memory.store === "apex")
  check("plan: checks, progress, alias, bar on", c.plan.checks && c.plan.progress && c.plan.todoAlias && c.plan.bar)
  check("shell: unbuffer and live output on", c.shell.unbuffer && c.shell.liveOutput.autoOpen)
  check("secrets: injection and source cleaning on; mirror and the .kdbx stay off", c.cred.env.inject && c.redact.source.enabled && !c.cred.env.mirror && !c.cred.kdbx.enabled)
  check("trust asks", c.projectConfig.trust === "ask")
  check("stays off: voice, call, ast-grep, explore, memory sync module", !c.voice.enabled && !c.voice.call.enabled && !c.extras.astGrep.enabled && !c.swarm.explore.enabled && c.modules.memorySync === undefined && c.voice.tts.model === undefined)
  // Coherence: what a flipped feature needs is on too.
  check("coherent: the plan bar and live output need modules.ui, which is on (undefined = on in index.ts)", c.modules.ui === undefined || c.modules.ui === true)
  check("coherent: redact source needs strict mode and the redact module", c.redact.mode === "strict" && c.modules.redact !== false)
  check("coherent: hold mode needs learn's beforeCompact (on) and the nudge is a learn feature (learn on)", c.advisor.learn.beforeCompact.enabled && c.advisor.learn.enabled)
  check("the duplicated defaults agree with the schema", DEFAULT_STUCK_OPTIONS.mode === c.maintenance.stuck.mode && DEFAULT_STUCK_OPTIONS.gate === c.maintenance.stuck.gate && DEFAULT_STUCK_OPTIONS.standalone === c.maintenance.stuck.standalone && DEFAULT_NUDGE.enabled === c.advisor.learn.nudge.enabled)
  check("keepTwoFourMeaning changes nothing for an empty config", JSON.stringify(C.keepTwoFourMeaning(c, {})) === JSON.stringify(c))
}

console.log("\na 2.4 config with everything written off keeps its values")
const OFF24 = {
  modules: { ui: false, idleCompact: false },
  workbench: { enabled: false },
  maintenance: { stuck: { mode: "shadow", gate: "earned", standalone: false } },
  swarm: { safeDefaults: false, compactionAgent: false, fanout: { enabled: false, llm: { enabled: true } } },
  idleCompact: { mode: "eager" },
  advisor: { learn: { nudge: { enabled: false }, daily: { enabled: false } } },
  memory: { import: { claude: { enabled: false } } },
  plan: { checks: false, progress: false, todoAlias: false, bar: false },
  shell: { unbuffer: false, liveOutput: { autoOpen: false } },
  cred: { env: { inject: false } },
  redact: { source: { enabled: false } },
  projectConfig: { trust: "always" },
}
{
  const { config: c } = await load(OFF24)
  check("every written key comes back as written", c.modules.ui === false && c.modules.idleCompact === false && c.workbench.enabled === false && c.maintenance.stuck.mode === "shadow" && c.maintenance.stuck.gate === "earned" && c.maintenance.stuck.standalone === false && c.swarm.safeDefaults === false && c.swarm.compactionAgent === false && c.swarm.fanout.enabled === false && c.swarm.fanout.llm.enabled === true && c.idleCompact.mode === "eager" && !c.advisor.learn.nudge.enabled && !c.advisor.learn.daily.enabled && !c.memory.import.claude.enabled && !c.plan.checks && !c.plan.progress && !c.plan.todoAlias && !c.plan.bar && !c.shell.unbuffer && !c.shell.liveOutput.autoOpen && !c.cred.env.inject && !c.redact.source.enabled && c.projectConfig.trust === "always")
  check("no warnings", warnings.length === 0, warnings)
}
{
  const { config: c } = await load({ modules: { idleCompact: true }, swarm: { fanout: { enabled: true } }, maintenance: { stuck: { mode: "unattended" } } })
  check("one key set, its companion keeps the 2.4 meaning: eager, apex_llm on, workbench-bound watcher, earned gate", c.idleCompact.mode === "eager" && c.swarm.fanout.llm.enabled === true && c.maintenance.stuck.standalone === false && c.maintenance.stuck.gate === "earned")
  const off = (await load({ workbench: { enabled: false } })).config
  check("workbench switched off by hand keeps the watcher bound to it", off.maintenance.stuck.standalone === false && off.maintenance.stuck.mode === "unattended")
}

console.log("\na 2.4 config with many keys on keeps them")
{
  const MANY = {
    modules: { ui: true, idleCompact: true },
    workbench: { enabled: true, autonomy: "unattended", unattendedDailyCap: 5 },
    maintenance: { stuck: { mode: "supervised", gate: "open", busyActMin: 30 } },
    swarm: { safeDefaults: true, compactionAgent: true, fanout: { enabled: true, maxConcurrent: 2 }, strictLanes: false },
    idleCompact: { mode: "hold", minTokens: 50_000, maxSummariesPerDay: 2 },
    advisor: { learn: { nudge: { enabled: true, maxTurns: 10 }, daily: { enabled: true, hour: 5 }, autoApply: "wiki" } },
    plan: { checks: true, bar: true, minSteps: 5 },
    cred: { env: { inject: true, mirror: true } },
    redact: { source: { enabled: true, incremental: false } },
    projectConfig: { trust: "ask" },
  }
  const { config: c } = await load(MANY)
  check("values as written", c.workbench.autonomy === "unattended" && c.workbench.unattendedDailyCap === 5 && c.maintenance.stuck.mode === "supervised" && c.maintenance.stuck.busyActMin === 30 && c.swarm.fanout.maxConcurrent === 2 && c.swarm.strictLanes === false && c.idleCompact.mode === "hold" && c.idleCompact.minTokens === 50_000 && c.idleCompact.maxSummariesPerDay === 2 && c.advisor.learn.nudge.maxTurns === 10 && c.advisor.learn.daily.hour === 5 && c.advisor.learn.autoApply === "wiki" && c.plan.minSteps === 5 && c.cred.env.mirror === true && c.redact.source.incremental === false && c.projectConfig.trust === "ask")
  check("a supervised watcher keeps the gate it had (earned) because the mode was set by hand", c.maintenance.stuck.gate === "open" && c.maintenance.stuck.standalone === false)
}

console.log("\nwhat a repository may not set stays that way")
{
  const PROJECT_FILE = join(projectDir, ".opencode", "opencode-apex.jsonc")
  writeFileSync(PROJECT_FILE, JSON.stringify({ swarm: { safeDefaults: false, fanout: { enabled: false } }, maintenance: { stuck: { mode: "off" } }, plan: { checks: false }, redact: { source: { enabled: false } }, cred: { env: { inject: false } }, projectConfig: { trust: "always" }, tour: { notice: false } }))
  const open = (await load({ projectConfig: { trust: "always" } })).config
  check("trust always: the sensitive lists do not get weaker (safeDefaults, fan-out, watcher, checks, redact, inject, trust stay on)", open.swarm.safeDefaults && open.swarm.fanout.enabled && open.maintenance.stuck.mode === "unattended" && open.plan.checks && open.redact.source.enabled && open.cred.env.inject && open.projectConfig.trust === "always", open.swarm)
  check("…while a normal key of the repository counts (tour.notice)", open.tour.notice === false)
  const asked = (await load()).config
  check("default ask: the repository's normal key does not count until accepted", asked.tour.notice === true)
  for (const key of ["swarm.safeDefaults", "swarm.fanout.enabled", "maintenance.stuck.mode", "maintenance.stuck.gate", "maintenance.stuck.standalone", "plan.checks", "cred.env.inject", "redact.source.enabled", "projectConfig.trust"]) {
    if (!C.isSensitiveConfigPath(key)) check(`${key} is sensitive`, false)
  }
  check("every flipped key that was sensitive still is", ["swarm.safeDefaults", "swarm.fanout.enabled", "swarm.fanout.llm.enabled", "maintenance.stuck.mode", "maintenance.stuck.gate", "maintenance.stuck.standalone", "plan.checks", "cred.env.inject", "redact.source.enabled", "projectConfig.trust"].every((k) => C.isSensitiveConfigPath(k)))
  rmSync(PROJECT_FILE, { force: true })
}

console.log("\npre-release versions")
{
  const pkg = JSON.parse(readFileSync(join(APEX, "package.json"), "utf8")).version as string
  check("package.json is 2.5.0-beta.6", pkg === "2.5.0-beta.6", pkg)
  check("index.ts VERSION is the same", readFileSync(join(APEX, "index.ts"), "utf8").includes(`const VERSION = "${pkg}"`))
  check("gui/plugin.toml version is the same", readFileSync(join(APEX, "gui/plugin.toml"), "utf8").includes(`version = "${pkg}"`))
  check("core/version.ts reads it as is", (await import(`${APEX}/core/version.ts`)).APEX_VERSION === pkg)
  check("CHANGELOG has the entry publish.yml greps for", new RegExp(`^## \\[${pkg.replace(/\./g, "\\.")}\\]`, "m").test(readFileSync(join(APEX, "CHANGELOG.md"), "utf8")))
  const workflow = readFileSync(join(APEX, ".github/workflows/publish.yml"), "utf8")
  check("publish.yml sends a hyphenated version to next whatever the Release says", workflow.includes(`grep -q -- '-'`) && workflow.includes("DIST=next"))
  check("daemon handshake: beta.2 > beta.1 > 2.4.31; final > beta; equal is not newer", newerVersion("2.5.0-beta.2", "2.5.0-beta.1") && newerVersion("2.5.0-beta.1", "2.4.31") && newerVersion("2.5.0", "2.5.0-beta.9") && !newerVersion("2.5.0-beta.1", "2.5.0") && !newerVersion("2.5.0-beta.1", "2.5.0-beta.1") && newerVersion("2.5.0-beta.10", "2.5.0-beta.2") && !newerVersion("2.4.31", "2.5.0-beta.1"))
  check("tour compareVersions orders pre-releases", T.compareVersions("2.5.0-beta.1", "2.5.0") < 0 && T.compareVersions("2.5.0", "2.5.0-beta.1") > 0 && T.compareVersions("2.5.0-beta.2", "2.5.0-beta.1") > 0 && T.compareVersions("2.4.31", "2.5.0-beta.1") < 0 && T.compareVersions("2.5.0-beta.1", "2.5.0-beta.1") === 0)
  check("compat's host comparison ignores a suffix (it reads OpenCode's version)", (await import(`${APEX}/core/compat.ts`)).compareVersions("2.6.4-beta.1", "2.6.4") === 0)
  check("state: a beta install is an update from 2.4.31 and nothing for the same version", T.noticeKind({ version: "2.4.31" }, pkg) === "update" && T.noticeKind({ version: pkg }, pkg) === null)
}

console.log("\nthe one-time notice")
{
  const text = T.noticeText("update", "2.5.0-beta.1", "2.4.31")
  check("from 2.4.31: the 2.5.0-beta.1 news, three lines, with how to turn things off", text.includes("apex 2.5.0-beta.1 news") && text.split("\n").filter((l: string) => l.startsWith("- ")).length === 3 && text.includes("docs/MIGRATION-2.5.md"), text)
  check("only that version's news, not the old ones", !text.includes("2.2.0 news") && !text.includes("2.1.0 news"))
  check("a beta user is not shown it again after the final release", !T.noticeText("update", "2.5.0", "2.5.0-beta.1").includes("2.5.0-beta.1 news"))
}

console.log("\n2.5.0-beta.6: memory, embeddings, automations, the gate")
{
  const H = await import(`${APEX}/core/memory-home.ts`)
  const { MODULE_DEFAULTS } = await import(`${APEX}/core/module-state.ts`)
  const { MODULE_DEFAULT_ON } = await import(`${APEX}/gui/settings-layout.ts`)
  const { withAutonomy } = await import(`${APEX}/core/autonomy.ts`)
  const fresh = { wikiDir: join(root, "fresh", "wiki"), skillsDir: join(root, "fresh", "skills") }
  const withMemory = { wikiDir: join(root, "has", "wiki"), skillsDir: join(root, "has", "skills") }
  mkdirSync(join(withMemory.wikiDir, "entities"), { recursive: true })
  writeFileSync(join(withMemory.wikiDir, "entities", "User.md"), "# User\n")

  // (a) memory store
  {
    const { raw } = await load()
    check("memory: a new install (nothing written, no apex memory) gets OpenCode's folder", H.resolveMemoryStore({ explicit: H.explicitStore(raw), pointer: undefined, apex: fresh }).store === "opencode")
    check("memory: an install that already has apex memory keeps apex", H.resolveMemoryStore({ explicit: H.explicitStore(raw), pointer: undefined, apex: withMemory }).store === "apex")
    const wikiWritten = await load({ advisor: { learn: { wiki: { dir: join(root, "my-wiki") } } } })
    check("memory: a written wiki folder with no pages yet keeps apex (its folder is not replaced)", H.resolveMemoryStore({ explicit: H.explicitStore(wikiWritten.raw), pointer: undefined, apex: fresh, keepApex: H.keepsApexStore(wikiWritten.raw) }).store === "apex")
    const syncWritten = await load({ memorySync: { repo: "git@example.invalid:owner/memory.git" }, modules: { memorySync: true } })
    check("memory: memory sync configured on a second machine (no local memory yet) stays on apex", H.resolveMemoryStore({ explicit: H.explicitStore(syncWritten.raw), pointer: undefined, apex: fresh, keepApex: H.keepsApexStore(syncWritten.raw) }).store === "apex")
    const trueNew = await load()
    check("memory: a true new install (nothing written) gets opencode with keepApex false", H.resolveMemoryStore({ explicit: H.explicitStore(trueNew.raw), pointer: undefined, apex: fresh, keepApex: H.keepsApexStore(trueNew.raw) }).store === "opencode")
    const apexWritten = await load({ memory: { store: "apex" } })
    check("memory: a value written as apex wins over the new default", H.resolveMemoryStore({ explicit: H.explicitStore(apexWritten.raw), pointer: undefined, apex: fresh }).store === "apex")
    const opencodeWritten = await load({ memory: { store: "opencode" } })
    check("memory import: off when nothing is written", (await load()).config.memory.import.claude.enabled === false)
    check("memory import: a written true stays on, a written false stays off", (await load({ memory: { import: { claude: { enabled: true } } } })).config.memory.import.claude.enabled === true && (await load({ memory: { import: { claude: { enabled: false } } } })).config.memory.import.claude.enabled === false)
    check("memory: a value written as opencode is kept even with apex memory", H.resolveMemoryStore({ explicit: H.explicitStore(opencodeWritten.raw), pointer: undefined, apex: withMemory }).store === "opencode")
  }

  // (c) recall embeddings model
  {
    const e0 = (await load()).config.advisor.learn.recall.embeddings
    check("embeddings: empty config is mode off with hs-embed-1", e0.mode === "off" && e0.model === "hs-embed-1", e0)
    const e24 = (await load({ advisor: { learn: { recall: { embeddings: { mode: "shadow" } } } } })).config.advisor.learn.recall.embeddings
    check("embeddings: a 2.4 config with a mode and no model keeps multilingual-e5-small", e24.mode === "shadow" && e24.model === "multilingual-e5-small", e24)
    const eBoth = (await load({ advisor: { learn: { recall: { embeddings: { mode: "shadow", model: "hs-embed-1" } } } } })).config.advisor.learn.recall.embeddings
    check("embeddings: a written model wins", eBoth.model === "hs-embed-1", eBoth)
    const eModel = (await load({ advisor: { learn: { recall: { embeddings: { model: "multilingual-e5-small" } } } } })).config.advisor.learn.recall.embeddings
    check("embeddings: a model written with no mode is the written one, mode still off", eModel.model === "multilingual-e5-small" && eModel.mode === "off", eModel)
  }

  // (b) automations bridge
  {
    check("automations: off in the module table and not in the settings page's on-list", MODULE_DEFAULTS.automations === false && !MODULE_DEFAULT_ON.has("automations"))
    check("automations: index.ts falls back to off", readFileSync(join(APEX, "index.ts"), "utf8").includes("modules?.automations ?? false"))
    check("automations: an empty config leaves it unset (off)", (await load()).config.modules.automations === undefined)
    check("automations: written true turns it on", (await load({ modules: { automations: true } })).config.modules.automations === true)
    check("automations: written false stays off", (await load({ modules: { automations: false } })).config.modules.automations === false)
  }

  // (d) the gate is not a level
  {
    const none = (await load()).config
    for (const level of ["manual", "supervised", "unattended"]) {
      const out = withAutonomy((await load({ autonomy: level })).config, { merged: { autonomy: level } })
      check(`autonomy ${level}: the stuck gate keeps its default (open)`, out.config.maintenance.stuck.gate === none.maintenance.stuck.gate && none.maintenance.stuck.gate === "open")
    }
  }
}

console.warn = realWarn
rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

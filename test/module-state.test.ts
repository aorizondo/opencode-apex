/**
 * 2.4.42: apex_stats lists everything that is on. One source of module and feature states (core/module-state.ts), used by apex_stats,
 * the tour script and the tour setup form.
 * Run: bun test/module-state.test.ts
 */
import { Effect } from "effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { apexConfigSchema, RETIRED_CONFIG_KEYS } = await import(`${APEX}/core/config.ts`)
const { MODULE_DEFAULTS, moduleStates, effectiveModules, featureStates } = await import(`${APEX}/core/module-state.ts`)
const { statsReport, readStats } = await import(`${APEX}/core/tour-stats.ts`)
const { register: registerTour } = await import(`${APEX}/tour.ts`)
const { tourScript } = await import(`${APEX}/core/tour-script.ts`)
const { tourConfigDraft } = await import(`${APEX}/core/tour-config-form.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === "" ? "" : ` ${JSON.stringify(detail)}`}`)
}

// The schema's modules and this file never drift apart
const schemaKeys = Object.keys((apexConfigSchema.shape.modules as any)._def.innerType.shape).filter((key) => !RETIRED_CONFIG_KEYS.includes(`modules.${key}`) || key === "browser").sort()
check("every modules.* key of the schema that is not retired is in MODULE_DEFAULTS, and nothing else", JSON.stringify(schemaKeys) === JSON.stringify(Object.keys(MODULE_DEFAULTS).sort()), { schemaKeys, ours: Object.keys(MODULE_DEFAULTS).sort() })
const states = moduleStates(apexConfigSchema.parse({}))
check("defaults: the report lists every module", Object.keys(states).length === schemaKeys.length)
check("defaults: plan, swarm, guard on; ui, idleCompact off", states.plan.effective && states.swarm.effective && states.guard.effective && !states.ui.effective && !states.idleCompact.effective)

// A config like the one in the report
const config = apexConfigSchema.parse({
  modules: { ui: true, idleCompact: true, memorySync: true, agentRequest: true },
  workbench: { enabled: true },
  voice: { enabled: true, call: { enabled: true }, tts: { model: "prov/model" } },
  maintenance: { stuck: { mode: "supervised" } },
  swarm: { fanout: { enabled: true } },
  plan: { checks: true, progress: true, todoAlias: true, bar: true },
})
const s = moduleStates(config)
const mods = effectiveModules(s)
check("modules: ui, idleCompact, memorySync, agentRequest on", mods.ui && mods.idleCompact && mods.memorySync && mods.agentRequest)
const features = featureStates(config, mods)
const on = (name: string) => features.find((f: any) => f.name === name)?.on
const mode = (name: string) => features.find((f: any) => f.name === name)?.mode
check("features: voice, call and tts on; no dictation feature at all", on("voice") && on("voice.call") && on("voice.tts") && !features.some((f: any) => f.name.includes("stt")))
check("features: workbench on with its mode", on("workbench") && mode("workbench") === "supervised")
check("features: stuck watcher shows its mode", on("maintenance.stuck") && mode("maintenance.stuck") === "supervised")
check("features: swarm fanout on, safeDefaults off", on("swarm.fanout") && on("swarm.safeDefaults") === false)
check("features: the four plan options on", ["checks", "progress", "todoAlias", "bar"].every((k) => on(`plan.${k}`)))
check("features: unbuffer off, liveOutput.autoOpen off", on("shell.unbuffer") === false && on("shell.liveOutput.autoOpen") === false)
check("features: hostFlags off by default", on("hostFlags") === false)

// A parent that is off turns its children off
const noPlan = apexConfigSchema.parse({ modules: { plan: false, swarm: false, cred: false }, plan: { bar: true }, swarm: { fanout: { enabled: true } }, cred: { kdbx: { enabled: true }, env: { inject: true } } })
const f2 = featureStates(noPlan, effectiveModules(moduleStates(noPlan)))
const on2 = (name: string) => f2.find((f: any) => f.name === name)?.on
check("plan off: plan.bar is off even if its key is true", on2("plan.bar") === false)
check("swarm off: fanout is off", on2("swarm.fanout") === false)
check("cred off: kdbx and env.inject are off", on2("cred.kdbx") === false && on2("cred.env.inject") === false)
const noAdvisor = apexConfigSchema.parse({ modules: { advisor: false }, advisor: { learn: { daily: { enabled: true } } } })
check("advisor off: learning options are off", featureStates(noAdvisor, effectiveModules(moduleStates(noAdvisor))).find((f: any) => f.name === "advisor.learn.daily")?.on === false)
const warn = apexConfigSchema.parse({ redact: { mode: "warn", source: { enabled: true } } })
check("redact.source needs strict mode", featureStates(warn, effectiveModules(moduleStates(warn))).find((f: any) => f.name === "redact.source")?.on === false)

// Failed modules are not on; automations need events and endpoints
const failedStates = moduleStates(config, new Set(["swarm", "idle compact"]))
check("a module that failed to load is off, and says why", !failedStates.swarm.effective && failedStates.swarm.configured && failedStates.swarm.why === "failed" && !failedStates.idleCompact.effective)
check("automations off when events is off", moduleStates(apexConfigSchema.parse({ modules: { events: false } })).automations.why === "needs-events")

// No secret value or path in the report: only names and states
const secretConfig = apexConfigSchema.parse({ voice: { enabled: true, tts: { model: "SECRET-MODEL-ID" } }, cred: { kdbx: { enabled: true, path: "/home/someone/private.kdbx" } } })
const text = JSON.stringify(featureStates(secretConfig, effectiveModules(moduleStates(secretConfig))))
check("report holds no model id, path or secret", !text.includes("SECRET-MODEL-ID") && !text.includes("private.kdbx") && !text.includes("/home"))

// apex_stats through the real tool
const base = mkdtempSync(join(tmpdir(), "apex-modstate-"))
let tools: any[] = []
const ctx: any = {
  tool: { transform: (fn: any) => Effect.sync(() => fn({ add: (t: any) => tools.push(t) })) },
  permission: { hook: () => Effect.void },
  session: { hook: () => Effect.void },
  command: { transform: () => Effect.void },
}
let failedNow: string[] = []
await Effect.runPromise(
  Effect.scoped(
    registerTour(ctx, {}, {
      version: "t",
      modules: {},
      forms: true,
      stateFile: join(base, "tour.json"),
      demoDir: join(base, "demo"),
      live: () => {
        const st = moduleStates(config, new Set(failedNow))
        return { modules: st, features: featureStates(config, effectiveModules(st)), failed: failedNow }
      },
    }),
  ),
)
const stats = tools.find((t) => t.name === "apex_stats")
let out: any = ((await Effect.runPromise(stats.execute({}))) as any).output
check("apex_stats: modules keep their shape ({on, off})", Array.isArray(out.modules.on) && Array.isArray(out.modules.off))
check("apex_stats: ui, memorySync on; every schema module is listed", out.modules.on.includes("ui") && out.modules.on.includes("memorySync") && out.modules.on.length + out.modules.off.length === schemaKeys.length)
check("apex_stats: features on/off/modes", out.features.on.includes("plan.bar") && out.features.off.includes("shell.unbuffer") && out.features.modes["maintenance.stuck"] === "supervised")
check("apex_stats: no failed field when nothing failed", out.failed === undefined)
failedNow = ["swarm"]
out = ((await Effect.runPromise(stats.execute({}))) as any).output
check("apex_stats: a failed module is listed off and named in failed", out.modules.off.includes("swarm") && out.failed?.includes("swarm") && !out.features.on.includes("swarm.fanout"))

// Cautious options are reported as options with their catch, and nothing mentions dictation by Apex
out = ((await Effect.runPromise(stats.execute({}))) as any).output
check("apex_stats: features.optional names the cautious options that are off, with a catch", Object.keys(out.features.optional).includes("cred.env.mirror") && Object.keys(out.features.optional).includes("memory.import.claude") && Object.keys(out.features.optional).includes("memory.store") && Object.values(out.features.optional).every((t: any) => t.length > 10 && t.length < 90), out.features.optional)
check("apex_stats: no STT in the report", ![...out.features.on, ...out.features.off, ...out.modules.on, ...out.modules.off].some((n: string) => /(^|\.)stt(\.|$)|dictat/i.test(n)))
check("script: optional options are not gaps", tourScript({ mode: "update", step: "news", version: "x" }).includes("features.optional"))
check("script: no dictation by apex suggested", !/voice\.stt/.test(tourScript({ mode: "update", step: "", version: "x" })))

// The setup form offers only switches that do what they say
const draft = tourConfigDraft({ plan: true }, true)
check("form draft unchanged for plain modules", draft.fields.length === 2)
const statesFailed = moduleStates(config, new Set(["swarm"]))
const offered = Object.entries(statesFailed).filter(([, st]: any) => st.effective === st.configured).map(([name]) => name)
check("form: a failed module and a module that depends on an off one are not offered", !offered.includes("swarm") && offered.includes("plan"))
check("form: automations off by dependency is not offered", !Object.entries(moduleStates(apexConfigSchema.parse({ modules: { endpoints: false } }))).filter(([, st]: any) => st.effective === st.configured).map(([n]) => n).includes("automations"))

// The script tells the model about the new fields, briefly
const script = tourScript({ mode: "update", step: "", version: "x" })
check("script: stats, news and config use modules and features", script.includes("features") && script.includes("failed"))
check("script stays short", script.length < 9000, script.length)

console.log(failed === 0 ? "\nall module-state checks passed" : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)

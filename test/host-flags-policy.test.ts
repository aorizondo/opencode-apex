/**
 * 2.4.42 host flags: the policy (core/host-flags.ts planHostFlags, core/host-flags-table.ts). Pure.
 * Run: bun test/host-flags-policy.test.ts
 */
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { planHostFlags, EMPTY_STATE } = await import(`${APEX}/core/host-flags.ts`)
const { HOST_FLAG_RULES, hostKnows } = await import(`${APEX}/core/host-flags-table.ts`)
const { hostFlagModules } = await import(`${APEX}/host-flags.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === "" ? "" : ` ${JSON.stringify(detail)}`}`)
}
const allOn = { plan: true, compaction: true, memory: true, credInject: true, swarm: true }
const base = { hostVersion: "2.6.6", env: undefined, block: undefined, state: EMPTY_STATE, modules: allOn }
const line = (plan: any, name: string) => plan.lines.find((l: any) => l.name === name)
const change = (plan: any, name: string) => plan.changes.find((c: any) => c.name === name)

// Table sanity: one entry per flag, every rule has both languages and a version
check("table: unique names", new Set(HOST_FLAG_RULES.map((r: any) => r.name)).size === HOST_FLAG_RULES.length)
check("table: reasons in both languages", HOST_FLAG_RULES.every((r: any) => r.reason.en && r.reason.es && r.since))
check("table: portkey, location_idle_timeout, subagent_depth are not in it", !HOST_FLAG_RULES.some((r: any) => ["portkey", "location_idle_timeout", "subagent_depth"].includes(r.name)))

// All modules on, nothing written by the person
let plan = planHostFlags(base)
check("media_blob on is proposed", change(plan, "media_blob")?.value === true)
check("compaction_jobs off is proposed with the module on", change(plan, "compaction_jobs")?.value === false)
check("home_memory off proposed", change(plan, "home_memory")?.value === false)
check("opt-in-only flag set false is not written (already off)", !change(plan, "todo") && line(plan, "todo").status === "default-off")
check("bifrost never proposed", !change(plan, "bifrost") && line(plan, "bifrost").status === "not-proposed")
check("portkey absent from the plan", !line(plan, "portkey"))

// Module off: the flag is not touched
plan = planHostFlags({ ...base, modules: { ...allOn, memory: false, swarm: false } })
check("memory module off: home_memory untouched", !change(plan, "home_memory") && line(plan, "home_memory").status === "module-off")
check("swarm module off: codemode_agents untouched", !change(plan, "codemode_agents"))
check("a module that is on still turns its flag off", change(plan, "compaction_jobs")?.value === false)

// The person's flags are never overwritten
plan = planHostFlags({ ...base, block: { media_blob: false, home_memory: true } })
check("person's false stays", !change(plan, "media_blob") && line(plan, "media_blob").status === "yours-differs")
check("person's true over our off stays", !change(plan, "home_memory") && line(plan, "home_memory").setBy === "you")
plan = planHostFlags({ ...base, block: { sqlite_fts: true } })
check("person's same value: nothing to do", !change(plan, "sqlite_fts") && line(plan, "sqlite_fts").status === "yours-same")

// OPENCODE_FLAGS
plan = planHostFlags({ ...base, env: "media_blob,-machines" })
check("env names a flag: not written", !change(plan, "media_blob") && line(plan, "media_blob").status === "env")
check("env -name: not written", !change(plan, "machines"))
plan = planHostFlags({ ...base, env: "all" })
check("env all: non opt-in flags left alone", !change(plan, "media_blob") && !change(plan, "home_memory"))
check("env all: opt-in-only flag still written (all does not cover it)", change(plan, "model_speeds")?.value === true)

// Host version
plan = planHostFlags({ ...base, hostVersion: undefined })
check("unknown host version: nothing written", plan.changes.length === 0)
plan = planHostFlags({ ...base, hostVersion: "2.5.0" })
check("old host: flags newer than it are not written", !change(plan, "session_asset") && !!change(plan, "media_blob"))
plan = planHostFlags({ ...base, hostVersion: "2.6.7" })
check("2.6.7: flags gone from its registry not written", !change(plan, "idle_compaction") && !change(plan, "env_secrets") && !change(plan, "codemode_wait") && !change(plan, "identity_status"))
check("2.6.7: still-known flags written", !!change(plan, "subagent_join") && !!change(plan, "compaction_jobs"))
plan = planHostFlags({ ...base, hostVersion: "2.7.0" })
check("newer host: flags missing from the published schema not written", !change(plan, "subagent_join") && !change(plan, "compaction_jobs") && !change(plan, "codemode_shell_timeout"))
check("newer host: published flags written", !!change(plan, "media_blob") && !!change(plan, "home_memory"))
plan = planHostFlags({ ...base, hostVersion: "2.7.0", block: {} })
check("2.7.0 host: no_project, subagent_join, compaction_jobs, codemode_shell_timeout, opencode_api never written", ["no_project", "subagent_join", "compaction_jobs", "codemode_shell_timeout", "opencode_api"].every((name) => !change(plan, name)))
plan = planHostFlags({ ...base, hostVersion: "2.6.7", block: {} })
check("2.6.7 host: no_project still written (its registry has it)", change(plan, "no_project")?.value === true)
check("hostKnows: 2.6.0 knows idle_compaction", hostKnows(HOST_FLAG_RULES.find((r: any) => r.name === "idle_compaction"), "2.6.0") === "known")

// Obsolete keys are reported, never removed
plan = planHostFlags({ ...base, hostVersion: "2.6.7", block: { idle_compaction: true, session_tools: true, media_blob: true } })
check("obsolete: removed + deprecated keys listed", plan.obsolete.includes("idle_compaction") && plan.obsolete.includes("session_tools") && !plan.obsolete.includes("media_blob"))
check("obsolete: no change removes them", !plan.changes.some((c: any) => c.value === undefined))

// requires
plan = planHostFlags({ ...base, block: { full_codemode: false } })
check("codemode_repl waits for full_codemode", !change(plan, "codemode_repl") && line(plan, "codemode_repl").status === "needs-other")
plan = planHostFlags(base)
check("codemode_repl written together with full_codemode", change(plan, "codemode_repl")?.value === true)

// Ownership: apex's own flags
const owned = { version: 1, file: "/x", createdBlock: true, flags: { home_memory: { value: false, at: 1 }, media_blob: { value: true, at: 1 } } }
plan = planHostFlags({ ...base, state: owned, block: { home_memory: false, media_blob: true } })
check("owned and as wanted: ok, no change", line(plan, "home_memory").status === "ok" && !change(plan, "home_memory"))
plan = planHostFlags({ ...base, modules: { ...allOn, memory: false }, state: owned, block: { home_memory: false, media_blob: true } })
check("owned, module turned off: removed again", change(plan, "home_memory")?.value === undefined && line(plan, "home_memory").status === "will-remove")
plan = planHostFlags({ ...base, state: owned, block: { home_memory: true, media_blob: true } })
check("person changed an owned flag: becomes theirs, released", !change(plan, "home_memory") && plan.released.includes("home_memory"))
plan = planHostFlags({ ...base, state: owned, block: { media_blob: true } })
check("person deleted an owned flag: not put back", !change(plan, "home_memory") && line(plan, "home_memory").note === "you removed it")

// Module detection
const modules = hostFlagModules({ modules: {}, cred: { kdbx: { enabled: true }, env: { inject: true } } }, false)
check("modules: defaults (plan on, compaction off, swarm on, memory on)", modules.plan && !modules.compaction && modules.swarm && modules.memory)
check("modules: cred inject needs kdbx + inject + redact strict", modules.credInject)
check("modules: redact warn mode is not enough", !hostFlagModules({ redact: { mode: "warn" }, cred: { kdbx: { enabled: true }, env: { inject: true } } }, false).credInject)
check("modules: no inject is not enough", !hostFlagModules({}, false).credInject)
check("modules: a failed module counts as off", !hostFlagModules({}, false, new Set(["swarm"])).swarm)
check("modules: idleCompact true", hostFlagModules({ modules: { idleCompact: true } }, false).compaction)

console.log(failed === 0 ? "\nall host-flags policy checks passed" : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)

/**
 * 2.4.13: `provider/model#variant@speed` in swarm models and the promotions of the catalogue (experimental.model_speeds and
 * experimental.model_promotions): what is shown, and the warning that never changes a model.
 * Ejecutar: bun test/swarm-speed-promo.test.ts
 */

import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TMP = mkdtempSync(join(tmpdir(), "apex-speed-promo-"))
process.env.XDG_STATE_HOME = join(TMP, "state")
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { register, parseModel, pickModel, validateCandidates, toCard } = await import(`${APEX}/swarm.ts`)
const { resolveSpeed, formatModel } = await import(`${APEX}/core/model-tiers.ts`)
const { resolveFanout, chooseModel } = await import(`${APEX}/core/fanout-core.ts`)
const promo = await import(`${APEX}/core/model-promotions.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

console.log("\n1. @speed")
check("parseModel reads the speed after the variant", same(parseModel("openai/gpt-5.5#high@fast"), { providerID: "openai", id: "gpt-5.5", variant: "high", speed: "fast" }))
check("…and without a variant", same(parseModel("openai/gpt-5.5@fast"), { providerID: "openai", id: "gpt-5.5", speed: "fast" }))
check("a spec without @ is as before", same(parseModel("opencode-go/minimax-m4#medium"), { providerID: "opencode-go", id: "minimax-m4", variant: "medium" }))
check("an @ in the middle of an id is not a speed", parseModel("p/model@2025-01#low")?.speed === undefined && parseModel("p/model@2025-01#low")?.id === "model@2025-01")
const catalog = new Map<string, string[]>([
  ["openai/gpt-5.5", ["low", "high"]],
  ["openai/gpt-5.5-fast", ["low", "high"]],
  ["p/plain", ["low"]],
  ["p/odd", ["low"]],
  ["p/odd-flex", []],
])
check("resolveSpeed: the model <id>-<speed> when the catalogue has it", same(resolveSpeed(parseModel("openai/gpt-5.5#high@fast"), catalog), { providerID: "openai", id: "gpt-5.5-fast", variant: "high" }))
check("…else the base model, without a speed key", same(resolveSpeed(parseModel("p/plain#low@fast"), catalog), { providerID: "p", id: "plain", variant: "low" }))
check("…a variant the speed model lacks is dropped", same(resolveSpeed(parseModel("p/odd#low@flex"), catalog), { providerID: "p", id: "odd-flex" }))
check("…without a catalogue yet, the base model", same(resolveSpeed(parseModel("openai/gpt-5.5#high@fast"), null), { providerID: "openai", id: "gpt-5.5", variant: "high" }))
check("pickModel resolves it and returns no speed key", same(pickModel(["openai/gpt-5.5#high@fast"], catalog), { providerID: "openai", id: "gpt-5.5-fast", variant: "high" }))
check("pickModel falls back to the next candidate only when the BASE is missing", same(pickModel(["nope/x@fast", "p/plain#low@fast"], catalog), { providerID: "p", id: "plain", variant: "low" }))
check("pickModel: a missing variant keeps the speed", same(pickModel(["openai/gpt-5.5#max@fast"], catalog), { providerID: "openai", id: "gpt-5.5-fast" }))
check("formatModel of a parsed spec round-trips", formatModel(parseModel("openai/gpt-5.5#high@fast")) === "openai/gpt-5.5#high@fast")
check("validateCandidates accepts a speed the catalogue lacks (it falls back) and checks the base", same(validateCandidates("fast", ["p/plain#low@fast"], catalog), []) && validateCandidates("fast", ["nope/x@fast"], catalog).length === 1)
const chosen = chooseModel({ requested: "openai/gpt-5.5#high@fast", roleModel: null, catalog, blocks: {} })
check("apex_agent's model: also takes @speed", chosen.ok && chosen.model?.id === "gpt-5.5-fast" && chosen.model?.variant === "high" && !("speed" in chosen.model), chosen)
void resolveFanout

console.log("\n2. Promotions: the card and the warning")
const NOW = Date.parse("2026-03-10T12:00:00Z")
check("promotionOf reads factor and until, and nothing else", same(promo.promotionOf({ experimental: { promotion: { factor: 0.5, until: "2026-03-12" } } }), { factor: 0.5, until: "2026-03-12" }) && promo.promotionOf({}) === undefined && promo.promotionOf({ experimental: { promotion: { factor: "x", until: "2026-03-12" } } }) === undefined && promo.promotionOf({ experimental: { promotion: { factor: 0, until: "March" } } }) === undefined)
check("toCard carries the promotion", same(toCard({ providerID: "p", id: "m", experimental: { promotion: { factor: 0, until: "2026-04-01" } } }).promotion, { factor: 0, until: "2026-04-01" }) && toCard({ providerID: "p", id: "m" }).promotion === undefined)
check("state: far ahead is active, within 3 days ending, past ended", promo.promotionState({ factor: 0.5, until: "2026-04-01" }, NOW) === "active" && promo.promotionState({ factor: 0.5, until: "2026-03-12" }, NOW) === "ending" && promo.promotionState({ factor: 0.5, until: "2026-03-10" }, NOW) === "ended")
check("description: free, half price, other", promo.describePromotion({ factor: 0, until: "2026-04-01" }) === "free until 2026-04-01 (UTC)" && promo.describePromotion({ factor: 0.5, until: "2026-04-01" }).startsWith("half price") && promo.describePromotion({ factor: 0.7, until: "2026-04-01" }).startsWith("×0.7"))
const seen = new Map()
const tiers = [{ tier: "fast", candidates: ["p/free#low", "p/other"] }, { tier: "deep", candidates: ["p/big"] }]
const cat = new Map([["p/free", []], ["p/other", []], ["p/big", []]])
const watch = (promotions: Record<string, any>, now = NOW) => promo.watchPromotions({ tiers, promotions: new Map(Object.entries(promotions)), catalog: cat, seen, now })
check("an active promotion far from its end: no warning", watch({ "p/free": { factor: 0, until: "2026-04-01" } }).length === 0)
const ending = watch({ "p/free": { factor: 0, until: "2026-03-12" } })
check("a promotion about to end warns, with the tier", ending.length === 1 && ending[0].state === "ending" && ending[0].tier === "fast", ending)
const gone = watch({})
check("a model that had a promotion and has none now: ended", gone.length === 1 && gone[0].state === "ended" && gone[0].ref === "p/free", gone)
check("a model outside every tier is not watched", promo.watchPromotions({ tiers, promotions: new Map([["p/else", { factor: 0, until: "2026-03-11" }]]), catalog: new Map([["p/else", []]]), seen: new Map(), now: NOW }).length === 0)
const text = promo.promotionNote(ending, "apex_swarm_models")
check("the note says what was and was not done", text.includes("`p/free` is free until 2026-03-12 (UTC)") && text.includes("Nothing was changed") && promo.promotionNote([], "t") === "", text)

console.log("\n3. Through the swarm module")
const agents = new Map<string, any>([["build", { id: "build", permissions: [] }]])
const editor = {
  list: () => [...agents.values()],
  get: (id: string) => agents.get(id),
  default: () => {},
  update: (id: string, fn: (agent: any) => void) => {
    const agent = agents.get(id) ?? { id, permissions: [] }
    fn(agent)
    agents.set(id, agent)
  },
  remove: (id: string) => void agents.delete(id),
}
let transformAgents: any
let tool: any
const sent: any[] = []
const catalogData = [
  { providerID: "p", id: "free", variants: [{ id: "low" }], capabilities: { tools: true, input: ["text"] }, cost: { input: 0, output: 0 }, experimental: { promotion: { factor: 0, until: "2026-03-12" } } },
  { providerID: "p", id: "free-fast", variants: [{ id: "low" }], capabilities: { tools: true, input: ["text"] }, cost: { input: 1, output: 2 } },
  { providerID: "p", id: "paid", variants: [{ id: "low" }], capabilities: { tools: true, input: ["text"] }, cost: { input: 1, output: 2 } },
]
const ctx: any = {
  agent: { transform: (fn: any) => Effect.sync(() => { transformAgents = fn; fn(editor) }), reload: () => Effect.sync(() => transformAgents(editor)) },
  permission: { hook: () => Effect.void },
  model: { list: () => Effect.succeed({ data: catalogData }) },
  skill: { transform: (fn: any) => Effect.sync(() => fn({ get: () => undefined, add: () => undefined })) },
  tool: { transform: (fn: any) => Effect.sync(() => fn({ add: (t: any) => (tool = t) })) },
  command: { transform: (fn: any) => Effect.sync(() => fn({ get: () => undefined, add: () => undefined })) },
  event: { subscribe: () => Stream.empty },
  session: { hook: () => Effect.void },
}
const stateFile = join(TMP, "swarm.json")
await Effect.runPromise(
  Effect.scoped(
    register(ctx, {
      config: { tiers: { fast: ["p/free#low@fast", "p/paid#low"], orchestrator: ["p/paid#low"] }, stateFile },
      modules: { events: true, endpoints: false, guard: false, advisor: false },
    }) as Effect.Effect<void, never, Scope.Scope>,
  ),
)
void sent
const status: any = (await Effect.runPromise(tool.execute({ action: "status" }) as Effect.Effect<any>)).output
const saved: any = (await Effect.runPromise(tool.execute({ action: "set", tiers: { fast: ["p/free#low@fast", "p/paid#low"] } }) as Effect.Effect<any>)).output
check("set accepts a candidate with @speed", !saved.report.startsWith("Not saved"), saved.report)
check("a tier with @fast resolves to the speed model that the catalogue has", same(agents.get("explore")?.model, { providerID: "p", id: "free-fast", variant: "low" }), agents.get("explore")?.model)
check("status: the card lists the promotion", /p\/free \|.*PROMO free until 2026-03-12 \(UTC\)/.test(status.report), status.report.slice(0, 600))
check("status: the tier line says it, and flags an ending promotion", /✓ p\/free#low@fast \(config\) · promotion: free until 2026-03-12 \(UTC\)/.test(status.report) , status.report)
check("status: nothing was changed by the promotion", same(agents.get("build")?.model, { providerID: "p", id: "paid", variant: "low" }))

console.log("\n4. The fan-out is off unless asked for")
const surface = async (fanout: unknown, taken: string[] = []) => {
  const tools: string[] = []
  const skills: string[] = [...taken]
  const hooks: string[] = []
  const bare: any = {
    ...ctx,
    skill: { transform: (fn: any) => Effect.sync(() => fn({ get: (id: string) => (skills.includes(id) ? { id } : undefined), add: (item: any) => skills.push(item.id) })) },
    tool: { transform: (fn: any) => Effect.sync(() => fn({ add: (item: any) => tools.push(item.name) })) },
    session: { hook: (name: string) => Effect.sync(() => void hooks.push(name)) },
    experimental: { generate: { text: () => Effect.succeed({ text: "" }) } },
  }
  await Effect.runPromise(
    Effect.scoped(
      register(bare, { config: { stateFile: join(TMP, `surface-${hooks.length}-${Math.random()}.json`), ...(fanout === undefined ? {} : { fanout }) }, modules: { events: true, endpoints: false, guard: false, advisor: false } }) as Effect.Effect<void, never, Scope.Scope>,
    ),
  )
  return { tools, skills, hooks }
}
const off = await surface(undefined)
check("a 2.4.12 config: no fan-out tool, no skill, no context hooks", !off.tools.some((name) => /^apex_(agent|llm|worker|return)$/.test(name)) && !off.skills.includes("apex-fanout") && !["context", "compaction", "generate"].some((name) => off.hooks.includes(name)), off)
const disabled = await surface({ enabled: false })
check("fanout.enabled false is the same", !disabled.tools.some((name) => /^apex_(agent|llm|worker|return)$/.test(name)) && !disabled.skills.includes("apex-fanout"))
const on = await surface({ enabled: true })
// The host already has an apex-fanout (the person's): apex keeps its hands off it, the rest of the fan-out stays.
const heldFanout = await surface({ enabled: true }, ["apex-fanout"])
check("fanout on, the person's apex-fanout kept: not added again, the tools still come", heldFanout.skills.filter((id) => id === "apex-fanout").length === 1 && heldFanout.tools.includes("apex_agent"), heldFanout)
check("fanout.enabled: the four tools, the skill, and the hooks that hide apex_return", ["apex_agent", "apex_llm", "apex_worker", "apex_return"].every((name) => on.tools.includes(name)) && on.skills.includes("apex-fanout") && ["context", "compaction", "generate"].every((name) => on.hooks.includes(name)), on)
check("swarm.fanout is a sensitive setting (global only)", (await import(`${APEX}/core/config.ts`)).SENSITIVE_CONFIG_PATHS.includes("swarm.fanout"))

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

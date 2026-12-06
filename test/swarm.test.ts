/**
 * Módulo swarm: elección de modelos por nivel, agentes definidos y permisos por rol.
 * Ejecutar: bun test/swarm.test.ts
 */

import { Effect, Stream } from "effect"
import { mkdtempSync, existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Scope } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { register, parseModel, pickModel, resolveModels, tighten, ROLES, tierCandidates, assess, maintenanceNote, readState, writeState, validateCandidates, DEFAULT_TIERS } =
  await import(`${APEX}/swarm.ts`)
const { loadPackagedSkills } = await import(`${APEX}/core/skills.ts`)
const TMP = mkdtempSync(join(tmpdir(), "apex-swarm-"))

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

console.log("\n1. Modelos")
check("parseModel con variante", same(parseModel("opencode-go/minimax-m4#medium"), { providerID: "opencode-go", id: "minimax-m4", variant: "medium" }))
check("parseModel con / en el id", same(parseModel("claude-acp/claude/haiku#low"), { providerID: "claude-acp", id: "claude/haiku", variant: "low" }))
check("parseModel inválido", parseModel("sin-barra") === null && parseModel("p/") === null)
const catalog = new Map<string, string[]>([
  ["p/b", ["low", "high"]],
  ["p/c", []],
])
check("sin catálogo: el primero", same(pickModel(["p/a#low", "p/b"], null), { providerID: "p", id: "a", variant: "low" }))
check("salta los que no existen", same(pickModel(["p/a#low", "p/b#high"], catalog), { providerID: "p", id: "b", variant: "high" }))
check("variante inexistente: se quita", same(pickModel(["p/c#high"], catalog), { providerID: "p", id: "c" }))
check("ninguno en catálogo: null", pickModel(["p/x", "p/y"], catalog) === null)
const resolved = resolveModels({ tiers: { fast: "p/b#low" }, agents: { oracle: { model: ["p/zz", "p/c"] } } }, catalog)
check("nivel configurado gana al de fábrica", same(resolved.explore, { providerID: "p", id: "b", variant: "low" }), resolved.explore)
check("modelo por agente gana al nivel", same(resolved.oracle, { providerID: "p", id: "c" }), resolved.oracle)

check("aprendido > config > fábrica", same(tierCandidates("fast", { tiers: { fast: ["p/cfg"] } }, { tiers: { fast: ["p/learned"] }, known: [] }), ["p/learned", "p/cfg", ...DEFAULT_TIERS.fast]))
check("sin repetidos", tierCandidates("fast", { tiers: { fast: DEFAULT_TIERS.fast[0] } }, null).length === DEFAULT_TIERS.fast.length)

console.log("\n1b. Revisión del catálogo")
const cat2 = new Map<string, string[]>([["p/b", ["low"]], ["p/c", []], ["p/new", ["high"]]])
const st = (over: any = {}) => ({ tiers: {}, known: ["p/b", "p/c"], lastReview: Date.now(), ...over })
const a1 = assess({ tiers: { fast: ["p/gone#low", "p/b#low"] } }, st(), cat2, ["p/b", "p/c", "p/new"], ["fast"])
check("degradado: primer candidato desaparecido", a1.degraded.length === 1 && a1.degraded[0].lost === "p/gone#low" && same(a1.degraded[0].now, { providerID: "p", id: "b", variant: "low" }), a1)
check("modelos nuevos: no antes de reviewDays", a1.fresh.length === 0)
const a2 = assess({ tiers: { fast: ["p/b#low"] } }, st({ lastReview: Date.now() - 8 * 86400000 }), cat2, ["p/b", "p/c", "p/new"], ["fast"])
check("modelos nuevos: tras reviewDays", same(a2.fresh, ["p/new"]) && a2.degraded.length === 0, a2)
const a3 = assess({ tiers: { fast: ["p/b#low"] } }, st({ known: [], lastReview: undefined }), cat2, ["p/new"], ["fast"])
check("primera vez: sin revisión", a3.fresh.length === 0)
check("solo niveles en uso", assess({ tiers: { vision: ["p/gone"] } }, st(), cat2, [], ["fast"]).degraded.every((d: any) => d.tier !== "vision"))
check("nota con motivos y skill", maintenanceNote(a1).includes("apex-swarm-models") && maintenanceNote(a1).includes("p/gone#low"))
check("sin motivos: nota vacía", maintenanceNote({ degraded: [], fresh: [] }) === "")
check("validación: modelo y variante", validateCandidates("fast", ["p/b#low", "p/c"], cat2).length === 0 && validateCandidates("fast", ["p/b#max", "p/x", "nope"], cat2).length === 3 && validateCandidates("huge", ["p/b"], cat2).length === 1)
const sf = join(TMP, "sub", "state.json")
writeState(sf, { tiers: { deep: ["p/c"] }, known: ["p/c"], lastReview: 5 })
check("estado: escribe y lee", same(readState(sf), { tiers: { deep: ["p/c"] }, known: ["p/c"], lastReview: 5 }))
check("estado ausente: vacío", same(readState(join(TMP, "nada.json")), { tiers: {}, known: [] }))

console.log("\n2. Permisos")
const limits = new Map(ROLES.map((role: any) => [role.id, role.limits]))
const ev = (agent: string, action: string, effect: "allow" | "ask" | "deny") => ({ agent, action, effect }) as any
const e1 = ev("oracle", "edit", "allow")
check("oracle no edita", tighten(e1, limits) && e1.effect === "deny" && typeof e1.message === "string")
const e2 = ev("fixer", "edit", "allow")
check("fixer sí edita", !tighten(e2, limits) && e2.effect === "allow")
const e3 = ev("fixer", "subagent", "allow")
check("ningún subagente delega", tighten(e3, limits) && e3.effect === "deny")
const e4 = ev("git-ops", "edit", "allow")
check("git-ops: editar pregunta", tighten(e4, limits) && e4.effect === "ask")
const e5 = ev("git-ops", "edit", "deny")
check("nunca abre un deny", !tighten(e5, limits) && e5.effect === "deny")
const e6 = ev("build", "subagent", "allow")
check("build delega", !tighten(e6, limits) && e6.effect === "allow")
const e8 = ev("explore", "shell", "allow")
check("explore sin shell", tighten(e8, limits) && e8.effect === "deny")
const e9 = ev("oracle", "shell", "allow")
check("oracle conserva shell", !tighten(e9, limits))
const e10 = ev("fixer", "apex_swarm_models", "allow")
check("subagentes no tocan los modelos", tighten(e10, limits) && e10.effect === "deny")
const e7 = ev("claude-auto", "edit", "allow")
check("agentes ajenos: sin tocar", !tighten(e7, limits))

console.log("\n3. register con un ctx simulado")
const agents = new Map<string, any>([
  ["build", { id: "build", permissions: [] }],
  ["general", { id: "general", mode: "subagent", permissions: [] }],
  ["explore", { id: "explore", mode: "subagent", permissions: [{ action: "*", resource: "*", effect: "deny" }] }],
])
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
let permissionHook: any
let transformAgents: any
let tool: any
// Como el host (core/tool/runtime.ts): una tool con esquema de salida devuelve `{ output }`.
const runTool = async (effect: any) => {
  const result: any = await Effect.runPromise(effect)
  if (!result || !("output" in result)) throw new Error("Tool did not return its declared output")
  return result.output
}
const skills: any[] = []
const catalogData = [
  { providerID: "claude-acp", id: "claude/haiku", variants: [{ id: "low" }, { id: "medium" }, { id: "high" }], capabilities: { tools: true, input: ["text", "image"] }, limit: { context: 1000000 }, cost: { input: 1, output: 5 } },
  { providerID: "p", id: "cheap", variants: [{ id: "low" }], capabilities: { tools: true, input: ["text"] }, cost: { input: 0, output: 0 } },
]
const ctx: any = {
  agent: { transform: (fn: any) => Effect.sync(() => { transformAgents = fn; fn(editor) }), reload: () => Effect.sync(() => transformAgents(editor)) },
  permission: { hook: (_: string, fn: any) => Effect.sync(() => void (permissionHook = fn)) },
  model: { list: () => Effect.succeed({ data: catalogData }) },
  skill: { transform: (fn: any) => Effect.sync(() => fn({ add: (s: any) => skills.push(s) })) },
  tool: { transform: (fn: any) => Effect.sync(() => fn({ add: (t: any) => (tool = t) })) },
  event: { subscribe: () => Stream.empty },
}
const stateFile = join(TMP, "swarm.json")
await Effect.runPromise(
  Effect.scoped(
    register(ctx, {
      config: { tiers: { orchestrator: "claude-acp/claude/haiku#medium" }, agents: { observer: { disabled: true } }, house: "HOUSE-EXTRA", stateFile },
      modules: { events: true, endpoints: false, guard: false, advisor: true },
    }) as Effect.Effect<void, never, Scope.Scope>,
  ),
)
const build = agents.get("build")
check("build: prompt de orquestador", build.system.includes("orchestrator") && build.mode === "primary")
check("build: sección apex según módulos", build.system.includes("apex_subscribe") && !build.system.includes("apex_tunnel") && build.system.includes("apex_guard_report"))
check("build: texto de casa al final", build.system.trimEnd().endsWith("HOUSE-EXTRA"))
check("build: modelo del nivel", same(build.model, { providerID: "claude-acp", id: "claude/haiku", variant: "medium" }), build.model)
check("roles nuevos creados", ["researcher", "fixer", "oracle", "git-ops"].every((id) => agents.get(id)?.mode === "subagent"))
check("descripción = regla de uso", agents.get("fixer").description.startsWith("Use for"))
check("rol desactivado: no se crea", !agents.has("observer"))
check("general oculto", agents.get("general").hidden === true)
check("explore conserva sus permisos de fábrica", agents.get("explore").permissions.length === 1)
check("subagentes sin sección apex", !agents.get("fixer").system.includes("apex_subscribe"))
const pe = { agent: "oracle", action: "write", effect: "allow" } as any
await Effect.runPromise(permissionHook(pe))
check("hook de permisos registrado", pe.effect === "deny")
check("skill registrada por el módulo", skills.some((s) => s.id === "apex-swarm-models"))
check("skill en el paquete", loadPackagedSkills().some((s: any) => s.id === "apex-swarm-models"))
check("tool registrada", tool?.name === "apex_swarm_models")
const status: any = await runTool(tool.execute({ action: "status" }))
check("status: niveles y catálogo", status.report.includes("orchestrator [build] → claude-acp/claude/haiku#medium") && status.report.includes("p/cheap | ? | 0/0 | low"), status.report.slice(0, 400))
const bad: any = await runTool(tool.execute({ action: "set", tiers: { fast: ["p/nope#low"] } }))
check("set: rechaza lo que no está en catálogo", bad.report.startsWith("Not saved") && !existsSync(stateFile))
const ok: any = await runTool(tool.execute({ action: "set", tiers: { fast: ["p/cheap#low"] }, note: "test" }))
check("set: guarda y aplica", ok.report.includes("explore:") && same(agents.get("explore").model, { providerID: "p", id: "cheap", variant: "low" }), ok.report)
const saved = JSON.parse(readFileSync(stateFile, "utf8"))
check("set: estado con known y revisión", same(saved.tiers.fast, ["p/cheap#low"]) && saved.known.length === 2 && typeof saved.lastReview === "number" && saved.note === "test")
check("nivel sin candidatos: nota en build", agents.get("build").instructions?.selected?.includes("tier `deep`"), agents.get("build").instructions)
const fix: any = await runTool(tool.execute({ action: "set", tiers: { deep: ["claude-acp/claude/haiku#high"], vision: ["claude-acp/claude/haiku#low"], specialist: ["p/cheap#low"] } }))
check("resuelto: nota retirada", agents.get("build").instructions === undefined && fix.report.includes("Nothing pending"), fix.report)

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
process.exit(0)

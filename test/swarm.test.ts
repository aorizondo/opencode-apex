/**
 * Módulo swarm: elección de modelos por nivel, agentes definidos y permisos por rol.
 * Ejecutar: bun test/swarm.test.ts
 */

import { Effect, Queue, Stream } from "effect"
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Scope } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { register, parseModel, pickModel, resolveModels, tighten, ROLES, tierCandidates, assess, maintenanceNote, readState, writeState, validateCandidates, DEFAULT_TIERS, quotaNote, QUOTA_ERROR_TYPES } =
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
const quotaCat = new Map<string, string[]>([["p/b", ["low"]], ["q/c", []]])
check("cuota: salta el proveedor bloqueado", same(pickModel(["p/b#low", "q/c"], quotaCat, new Set(["p"])), { providerID: "q", id: "c" }))
check("cuota: todos bloqueados: null", pickModel(["p/b#low"], quotaCat, new Set(["p"])) === null)
check("cuota: resolveModels no usa el bloqueado", resolveModels({ tiers: { fast: "p/b#low" } }, quotaCat, { tiers: {}, known: [], blocked: { p: Date.now() + 600_000 } }).explore === null)
check("cuota: bloqueo vencido no cuenta", resolveModels({ tiers: { fast: "p/b#low" } }, quotaCat, { tiers: {}, known: [], blocked: { p: Date.now() - 1 } }).explore?.providerID === "p")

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
const until = Date.now() + 3_600_000
const sb = join(TMP, "blocked.json")
writeState(sb, { tiers: {}, known: [], blocked: { p: until, viejo: Date.now() - 1 } })
check("estado: bloqueos vigentes ida y vuelta; vencidos fuera", same(readState(sb), { tiers: {}, known: [], blocked: { p: until } }), readState(sb))
check("cuota: nota solo con cambios y bloqueo", quotaNote({}, [{ role: "explore", from: null, to: null }]) === "" && quotaNote({ p: until }, []) === "")
check("cuota: nota informativa, no la de mantenimiento", (() => {
  const note = quotaNote({ p: until }, [{ role: "explore", from: { providerID: "p", id: "cheap", variant: "low" }, to: { providerID: "q", id: "c" } }])
  return note.includes("`p`") && note.includes("`explore`: `p/cheap#low` → `q/c`") && note.includes("re-launch") && !note.includes("mandatory")
})())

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

console.log("\n4. Cuota de un proveedor")
const failure = (sessionID: string, type: string) => ({ type: "session.execution.failed", data: { sessionID, error: { type, message: "Your OpenCode Go limit is used up" } } })
// register corre en un fiber que sigue vivo (no en un Effect.scoped que termina), para poder
// mandarle eventos por las colas de model.updated y session.execution.failed.
const quotaSwarm = async (config: Record<string, unknown>, file: string) => {
  const agents = new Map<string, any>([
    ["build", { id: "build", permissions: [] }],
    ["explore", { id: "explore", mode: "subagent", permissions: [] }],
  ])
  const updated = await Effect.runPromise(Queue.unbounded<unknown>())
  const failed = await Effect.runPromise(Queue.unbounded<unknown>())
  const sessions: Record<string, unknown> = {
    ses_p: { id: "ses_p", agent: "explore", model: { providerID: "p", id: "cheap" } },
  }
  const editor = {
    get: (id: string) => agents.get(id),
    update: (id: string, fn: (agent: any) => void) => {
      const agent = agents.get(id) ?? { id, permissions: [] }
      fn(agent)
      agents.set(id, agent)
    },
  }
  let transformAgents: any
  let tool: any
  const ctx: any = {
    agent: { transform: (fn: any) => Effect.sync(() => { transformAgents = fn; fn(editor) }), reload: () => Effect.sync(() => transformAgents(editor)) },
    permission: { hook: () => Effect.void },
    model: { list: () => Effect.succeed({ data: catalogData }) },
    skill: { transform: (fn: any) => Effect.sync(() => fn({ add: () => {} })) },
    tool: { transform: (fn: any) => Effect.sync(() => fn({ add: (t: any) => (tool = t) })) },
    session: { get: ({ sessionID }: { sessionID: string }) => Effect.succeed(sessions[sessionID]) },
    event: { subscribe: (opts: { types: string[] }) => Stream.fromQueue(opts.types.includes("model.updated") ? updated : failed) },
  }
  const fiber = Effect.runFork(
    Effect.scoped(
      Effect.andThen(
        register(ctx, { config: { ...config, stateFile: file }, modules: { events: true, endpoints: false, guard: false, advisor: true } }) as Effect.Effect<void, never, Scope.Scope>,
        Effect.never,
      ),
    ),
  )
  const settle = async (done: () => boolean) => {
    for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(10)
  }
  const push = (queue: typeof updated, event: unknown) => Effect.runPromise(Queue.offer(queue, event))
  const explore = () => agents.get("explore")?.model
  // Primer model.updated: carga el catálogo y aplica (como en un arranque real). Sin catálogo
  // ya hay modelos (el primer candidato), así que se espera un rato en vez de mirar el estado.
  await push(updated, { type: "model.updated" })
  await Bun.sleep(150)
  return { agents, fiber, explore, settle, push, failed, updated, tool: () => tool, settleTool: () => settle(() => tool !== undefined) }
}

// Todos los niveles con un candidato del catálogo de prueba: así no hay nota de mantenimiento que mezclar.
const quotaTiers = {
  orchestrator: "claude-acp/claude/haiku#medium",
  fast: ["p/cheap#low", "claude-acp/claude/haiku#low"],
  specialist: "claude-acp/claude/haiku#low",
  deep: "claude-acp/claude/haiku#high",
  vision: "claude-acp/claude/haiku",
}
const quotaFile = join(TMP, "quota.json")
const q = await quotaSwarm({ tiers: quotaTiers }, quotaFile)
await q.settleTool()
check("cuota: sin bloqueo, explore en p", same(q.explore(), { providerID: "p", id: "cheap", variant: "low" }), q.explore())
await Effect.runPromise(Queue.offer(q.failed, { type: "session.execution.failed", data: { sessionID: "ses_p", error: { type: "provider", message: "rate limited" } } }))
await Bun.sleep(100)
check("cuota: error que no es de cuota no hace nada", same(q.explore(), { providerID: "p", id: "cheap", variant: "low" }) && !JSON.parse(readFileSync(quotaFile, "utf8")).blocked, q.explore())
await q.push(q.failed, failure("ses_p", "provider.quota"))
await q.settle(() => q.explore()?.providerID === "claude-acp")
check("cuota: explore pasa al siguiente proveedor", same(q.explore(), { providerID: "claude-acp", id: "claude/haiku", variant: "low" }), q.explore())
const quotaSaved = JSON.parse(readFileSync(quotaFile, "utf8"))
check("cuota: persiste el bloqueo hasta +60 min", typeof quotaSaved.blocked?.p === "number" && quotaSaved.blocked.p > Date.now() + 59 * 60_000 && quotaSaved.blocked.p <= Date.now() + 61 * 60_000, quotaSaved.blocked)
const buildNote = q.agents.get("build").instructions?.selected as string | undefined
check("cuota: build recibe la nota informativa", !!buildNote && buildNote.includes("`p`") && buildNote.includes("`explore`: `p/cheap#low` → `claude-acp/claude/haiku#low`") && buildNote.includes("re-launch") && !buildNote.includes("mandatory"), buildNote)
check("cuota: al acabar, unselected es el de cuota (no el de mantenimiento)", q.agents.get("build").instructions?.unselected === "The quota block has ended; agents are back on their usual models.", q.agents.get("build").instructions)
const statusQuota: any = await runTool(q.tool().execute({ action: "status" }))
check("cuota: status lista el bloqueo y marca candidatos", statusQuota.report.includes("QUOTA") && statusQuota.report.includes("p until") && statusQuota.report.includes("quota-blocked until"), statusQuota.report.slice(0, 300))
const unblocked: any = await runTool(q.tool().execute({ action: "unblock", provider: "p" }))
check("cuota: unblock devuelve el proveedor y recarga", unblocked.report.startsWith("Unblocked p") && same(q.explore(), { providerID: "p", id: "cheap", variant: "low" }) && q.agents.get("build").instructions === undefined, unblocked.report)

const expiryFile = join(TMP, "expiry.json")
const e = await quotaSwarm({ quotaCooldownMinutes: 0.0005, tiers: quotaTiers }, expiryFile)
await e.push(e.failed, failure("ses_p", "provider.quota"))
await e.settle(() => e.explore()?.providerID === "claude-acp")
check("expiry: el bloqueo corto deja a explore en el otro proveedor", e.explore()?.providerID === "claude-acp", e.explore())
await Bun.sleep(80)
await e.push(e.updated, { type: "model.updated" })
await e.settle(() => e.explore()?.providerID === "p")
check("expiry: al vencer vuelve el proveedor y se recargan los agentes", same(e.explore(), { providerID: "p", id: "cheap", variant: "low" }) && e.agents.get("build").instructions === undefined, e.explore())
check("expiry: el fichero ya no guarda el bloqueo", Object.keys(JSON.parse(readFileSync(expiryFile, "utf8")).blocked ?? {}).length === 0)

const blockedIn = (file: string): Record<string, number> => JSON.parse(readFileSync(file, "utf8")).blocked ?? {}

console.log("\n4b. Tipos de error que bloquean")
check("cuota: tipos de error de cuota", same([...QUOTA_ERROR_TYPES].sort(), ["provider.budget-limit", "provider.chatgpt-limit", "provider.chatgpt-workspace-limit", "provider.free-limit", "provider.go-limit", "provider.quota"]), [...QUOTA_ERROR_TYPES])
for (const [i, type] of [...QUOTA_ERROR_TYPES].entries()) {
  const file = join(TMP, `type-${i}.json`)
  const h = await quotaSwarm({ tiers: quotaTiers }, file)
  await h.push(h.failed, failure("ses_p", type))
  await h.settle(() => "p" in blockedIn(file))
  check(`cuota: ${type} bloquea al proveedor`, "p" in blockedIn(file), blockedIn(file))
}
for (const type of ["provider.rate-limit", "provider.model-budget-limit"]) {
  const file = join(TMP, `no-${type}.json`)
  const h = await quotaSwarm({ tiers: quotaTiers }, file)
  await h.push(h.failed, failure("ses_p", type))
  await Bun.sleep(150)
  check(`cuota: ${type} no bloquea`, !("p" in blockedIn(file)) && same(h.explore(), { providerID: "p", id: "cheap", variant: "low" }), h.explore())
}

console.log("\n4c. Varias instancias y escrituras")
{
  const file = join(TMP, "repeat.json")
  const later = Date.now() + 90 * 60_000
  writeState(file, { tiers: {}, known: [], blocked: { p: later } })
  const h = await quotaSwarm({ tiers: quotaTiers }, file)
  await h.push(h.failed, failure("ses_p", "provider.quota"))
  await Bun.sleep(150)
  check("cuota: un fallo repetido no acorta el bloqueo vigente", blockedIn(file).p === later, blockedIn(file))
}
{
  const file = join(TMP, "tiers.json")
  const h = await quotaSwarm({ tiers: quotaTiers }, file)
  const theirs = readState(file)
  writeState(file, { ...theirs, tiers: { ...theirs.tiers, specialist: ["other/x#low"] } })
  await h.settleTool()
  await runTool(h.tool().execute({ action: "set", tiers: { deep: ["claude-acp/claude/haiku#high"] } }))
  const after = readState(file)
  check("varias instancias: un set no pisa los niveles de otra instancia", same(after.tiers.specialist, ["other/x#low"]) && same(after.tiers.deep, ["claude-acp/claude/haiku#high"]), after.tiers)
}
{
  const file = join(TMP, "other-block.json")
  const h = await quotaSwarm({ tiers: quotaTiers }, file)
  writeState(file, { ...readState(file), blocked: { p: Date.now() + 60 * 60_000 } })
  await h.push(h.updated, { type: "model.updated" })
  await h.settle(() => h.explore()?.providerID === "claude-acp")
  check("varias instancias: un bloqueo de otra se aplica en model.updated", h.explore()?.providerID === "claude-acp", h.explore())
}
{
  const file = join(TMP, "other-unblock.json")
  const h = await quotaSwarm({ tiers: quotaTiers }, file)
  await h.push(h.failed, failure("ses_p", "provider.quota"))
  await h.settle(() => h.explore()?.providerID === "claude-acp")
  writeState(file, { ...readState(file), blocked: {} })
  await h.push(h.updated, { type: "model.updated" })
  await h.settle(() => h.explore()?.providerID === "p")
  check("varias instancias: un desbloqueo de otra gana (el fichero manda)", h.explore()?.providerID === "p", h.explore())
}
{
  const file = join(TMP, "race.json")
  const h = await quotaSwarm({ tiers: quotaTiers }, file)
  await Promise.all([h.push(h.failed, failure("ses_p", "provider.quota")), h.push(h.updated, { type: "model.updated" }), h.push(h.updated, { type: "model.updated" })])
  await h.settle(() => h.explore()?.providerID === "claude-acp" && "p" in blockedIn(file))
  check("apply en serie: eventos a la vez, estado coherente", h.explore()?.providerID === "claude-acp" && "p" in blockedIn(file) && !!h.agents.get("build").instructions?.selected?.includes("`explore`"), h.explore())
}

console.log("\n4d. Fallo al escribir el fichero")
{
  // Un fichero donde debería haber un directorio: escribir falla.
  writeFileSync(join(TMP, "blocker"), "no es un directorio")
  const h = await quotaSwarm({ tiers: quotaTiers }, join(TMP, "blocker", "swarm.json"))
  await h.push(h.failed, failure("ses_p", "provider.quota"))
  await h.settle(() => h.explore()?.providerID === "claude-acp")
  check("escritura fallida: el bloqueo sigue en memoria", h.explore()?.providerID === "claude-acp", h.explore())
  const report: any = await runTool(h.tool().execute({ action: "set", tiers: { fast: ["p/cheap#low"] } }))
  check("escritura fallida: la tool lo dice y no aplica nada", report.report.startsWith("Not saved: could not write") && h.explore()?.providerID === "claude-acp", report.report)
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
process.exit(0)

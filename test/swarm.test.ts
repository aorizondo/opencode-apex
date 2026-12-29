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
const { register, parseModel, pickModel, resolveModels, applyRolePolicy, ROLES, tierCandidates, assess, maintenanceNote, readState, writeState, validateCandidates, DEFAULT_TIERS, quotaNote, QUOTA_ERROR_TYPES, isQuotaFailure } =
  await import(`${APEX}/swarm.ts`)
const { loadPackagedSkills } = await import(`${APEX}/core/skills.ts`)
const { rolePolicies } = await import(`${APEX}/core/swarm-policy.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)
const { applyLibrarianModel, librarianModelChoice } = await import(`${APEX}/core/learn-librarian.ts`)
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
check("cuota: la opción de mantener el respaldo solo si todo aterrizó en un candidato", (() => {
  const from = { providerID: "p", id: "cheap", variant: "low" }
  const landed = quotaNote({ p: until }, [{ role: "explore", from, to: { providerID: "q", id: "c" } }], [])
  const fellBack = quotaNote({ p: until }, [{ role: "explore", from, to: null }], [])
  return landed.includes('"keep the current fallback" (action ack)') && !fellBack.includes("keep the current fallback")
})())
check("cuota: nota solo con cambios y bloqueo pendiente", quotaNote({}, [{ role: "explore", from: null, to: null }], []) === "" && quotaNote({ p: until }, [], []) === "")
check("cuota: nota obligatoria con los pasos", (() => {
  const note = quotaNote({ p: until }, [{ role: "explore", from: { providerID: "p", id: "cheap", variant: "low" }, to: { providerID: "q", id: "c" } }], ["zen"])
  return note.includes("`p`") && note.includes("`explore`: `p/cheap#low` → `q/c`") && note.includes("re-launch") && note.includes("mandatory") && note.includes("`zen`") && note.includes('action "ack"') && !note.includes("informational")
})())

console.log("\n2. Permisos")
const PROJ = "/repo"
const policies = rolePolicies(PROJ)
const pol = { projectDir: PROJ, home: "/home/u", autoAllow: true }
const ev = (agent: string, action: string, effect: "allow" | "ask" | "deny", resources: string[] = [], reason?: string) =>
  ({ agent, action, effect, resources, ...(reason ? { metadata: { reason } } : {}) }) as any
const run = (e: any, options = pol) => (applyRolePolicy(e, policies, options), e.effect)
check("oracle no edita (con mensaje)", run(ev("oracle", "edit", "allow", ["/repo/a.ts"])) === "deny")
check("fixer edita dentro del proyecto sin preguntar", run(ev("fixer", "edit", "ask", ["/repo/src/a.ts"])) === "allow")
check("fixer fuera del proyecto: como venga", run(ev("fixer", "edit", "ask", ["/etc/hosts"])) === "ask")
check("fixer: varios ficheros, uno fuera → no sube", run(ev("fixer", "edit", "ask", ["/repo/a.ts", "/etc/hosts"])) === "ask")
check("ningún subagente delega", run(ev("fixer", "subagent", "allow")) === "deny")
check("subagente no pregunta al usuario", (() => { const e = ev("oracle", "question", "allow"); run(e); return e.effect === "deny" && e.message.includes("NEEDS") })())
check("git-ops: no edita (es de fixer)", run(ev("git-ops", "edit", "allow", ["/repo/x"])) === "deny" && run(ev("git-ops", "write", "ask", ["/repo/x"])) === "deny")
check("nunca rebaja un deny", run(ev("fixer", "edit", "deny", ["/repo/a.ts"])) === "deny")
check("build delega sin preguntar", run(ev("build", "subagent", "ask")) === "allow")
check("explore: inspección sin preguntar", run(ev("explore", "shell", "ask", ["git log --oneline -5"])) === "allow")
check("explore: shell que no es inspección → deny", run(ev("explore", "shell", "allow", ["npm install foo"])) === "deny")
check("explore: inspección encadenada con algo más → deny", run(ev("explore", "shell", "ask", ["git log", "rm -rf x"])) === "deny")
check("redirecciones inocuas: no cuentan", run(ev("explore", "shell", "ask", ["git log 2>&1"])) === "allow" && run(ev("explore", "shell", "ask", ["ls x 2>/dev/null"])) === "allow" && run(ev("build", "shell", "ask", ["git status >/dev/null"])) === "allow")
check("git -C <dir>: cuenta el subcomando", run(ev("explore", "shell", "ask", ["git -C /repo log --oneline"])) === "allow" && run(ev("fixer", "shell", "allow", ["git -C /repo commit -m x"])) === "deny")
check("find: lee sí, -delete/-exec no", run(ev("explore", "shell", "ask", ["find . -name x"])) === "allow" && run(ev("explore", "shell", "ask", ["find . -name x -delete"])) === "deny" && run(ev("explore", "shell", "ask", ["find . -exec rm {} ;"])) === "deny")
check("explore: redirección → deny", run(ev("explore", "shell", "allow", ["cat a > b"])) === "deny")
check("explore: sin web (es de researcher)", run(ev("explore", "webfetch", "ask", ["https://x"])) === "deny")
check("researcher: web sin preguntar", run(ev("researcher", "webfetch", "ask", ["https://x"])) === "allow")
check("oracle: tests sin preguntar, sed -i no", run(ev("oracle", "shell", "ask", ["bun test"])) === "allow" && run(ev("oracle", "shell", "allow", ["sed -i s/a/b/ f"])) === "deny")
check("fixer: commit es de git-ops", run(ev("fixer", "shell", "allow", ["git commit -m x"])) === "deny")
check("build: force-push pregunta aunque la config lo deje", run(ev("build", "shell", "allow", ["git push --force"])) === "ask")
check("build: redirección no sube a allow", run(ev("build", "shell", "ask", ["cat a > b"])) === "ask")
check("comando no troceable: nunca sube", run(ev("build", "shell", "ask", ["git log; rm -rf x"], "unparsed")) === "ask")
check("autoAllow=false: solo endurece", run(ev("explore", "shell", "ask", ["git log"]), { ...pol, autoAllow: false }) === "ask" && run(ev("oracle", "edit", "allow", ["/repo/a"]), { ...pol, autoAllow: false }) === "deny")
check("subagentes no tocan los modelos", run(ev("fixer", "apex_swarm_models", "allow")) === "deny")
check("consulta de enjambre: build y plan sí, subagentes no", run(ev("build", "apex_swarm_advice", "ask")) === "allow" && run(ev("plan", "apex_swarm_advice", "ask")) === "allow" && run(ev("fixer", "apex_swarm_advice", "allow")) === "deny")
check("agentes ajenos: sin tocar", run(ev("claude-auto", "edit", "ask", ["/repo/a"])) === "ask")
check("sin web: observer, fixer y git-ops (es de researcher)", ["observer", "fixer", "git-ops"].every((role) => run(ev(role, "webfetch", "allow", ["https://x"])) === "deny" && run(ev(role, "websearch", "ask", ["q"])) === "deny"))
check("oracle: web sin preguntar por defecto", run(ev("oracle", "webfetch", "ask", ["https://x"])) === "allow")
check("fixer: publicar es de git-ops", ["npm publish", "pnpm publish --tag next", "bun publish", "yarn npm publish"].every((cmd) => run(ev("fixer", "shell", "allow", [cmd])) === "deny"))
check("git-ops: shell libre por defecto (como venga)", run(ev("git-ops", "shell", "allow", ["npm version patch"])) === "allow")
check("plan: no edita el proyecto (con mensaje)", (() => { const e = ev("plan", "edit", "allow", ["/repo/src/a.ts"]); run(e); return e.effect === "deny" && e.message.includes("plan role") })() && run(ev("plan", "write", "allow", ["src/a.ts"])) === "deny")
check("plan: escribe en sus carpetas de planes", run(ev("plan", "edit", "allow", ["/repo/.opencode/plan/x.md"])) === "allow" && run(ev("plan", "write", "allow", [".opencode/plan/x.md"])) === "allow" && run(ev("plan", "edit", "allow", ["/home/u/.opencode/plan/x.md"])) === "allow")
check("plan: carpeta del proyecto solo con plan.projectDir", (() => {
  const off = rolePolicies(PROJ, { planProjectDir: false })
  const e = ev("plan", "edit", "allow", ["/repo/.opencode/plan/x.md"])
  applyRolePolicy(e, off, pol)
  const h = ev("plan", "edit", "allow", ["/home/u/.opencode/plan/x.md"])
  applyRolePolicy(h, off, pol)
  return e.effect === "deny" && h.effect === "allow"
})())
check("strictLanes: oracle sin web; git-ops solo git, gh, paquetes e inspección", (() => {
  const strict = rolePolicies(PROJ, { strictLanes: true })
  const go = (e: any) => (applyRolePolicy(e, strict, pol), e.effect)
  return (
    go(ev("oracle", "webfetch", "ask", ["https://x"])) === "deny" &&
    go(ev("git-ops", "shell", "allow", ["npm version patch"])) === "deny" &&
    go(ev("git-ops", "shell", "ask", ["git commit -m x"])) === "allow" &&
    go(ev("git-ops", "shell", "ask", ["gh pr create"])) === "allow" &&
    go(ev("git-ops", "shell", "ask", ["npm view apex version"])) === "allow" &&
    go(ev("git-ops", "shell", "ask", ["ls -la"])) === "allow" &&
    go(ev("git-ops", "shell", "allow", ["git push --force"])) === "ask" &&
    go(ev("git-ops", "shell", "allow", ["git rebase -i main"])) === "ask"
  )
})())
check("swarm.strictLanes: false por defecto en la config", apexConfigSchema.parse({}).swarm.strictLanes === false && apexConfigSchema.parse({ swarm: { strictLanes: true } }).swarm.strictLanes === true)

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
  skill: { transform: (fn: any) => Effect.sync(() => fn({ get: (id: string) => skills.find((s) => s.id === id), add: (s: any) => skills.push(s) })) },
  tool: { transform: (fn: any) => Effect.sync(() => fn({ add: (t: any) => (tool = t) })) },
  command: { transform: (fn: any) => Effect.sync(() => fn({ add: () => undefined })) },
  event: { subscribe: () => Stream.empty },
  session: { hook: () => Effect.void },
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
check("build: sección apex según módulos", build.system.includes("apex_callback_create") && !build.system.includes("apex_tunnel") && !build.system.includes("apex_guard_report"))
check("build: el texto de casa NO va en el system (va en el hook de cola)", !build.system.includes("HOUSE-EXTRA"))
check("build: modelo del nivel", same(build.model, { providerID: "claude-acp", id: "claude/haiku", variant: "medium" }), build.model)
check("roles nuevos creados", ["researcher", "fixer", "oracle", "git-ops"].every((id) => agents.get(id)?.mode === "subagent"))
check("descripción = regla de uso", agents.get("fixer").description.startsWith("Use for"))
check("rol desactivado: no se crea", !agents.has("observer"))
check("general oculto", agents.get("general").hidden === true)
check("explore conserva sus permisos de fábrica", agents.get("explore").permissions.length === 1)
check("subagentes sin sección apex", !agents.get("fixer").system.includes("apex_callback_create"))
check(
  "build y plan: conocimiento heredado, skills y anticipación",
  ["build", "plan"].every((id) => ["# Inherited knowledge", "# Skills before recall", "# One turn ahead"].every((h) => agents.get(id).system.includes(h))),
)
check("subagentes: memoria como pista y «Worth recording»", ["explore", "fixer", "oracle"].every((id) => agents.get(id).system.includes("Worth recording:")))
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
// Cada evento lleva su id, como el sobre real: el reparto entre instancias (core/event-claim.ts) lo usa como clave.
let failureSeq = 0
const failure = (sessionID: string, type: string, status?: number) => ({
  id: `evt_swarm_${++failureSeq}`,
  type: "session.execution.failed",
  data: { sessionID, error: { type, message: "Your OpenCode Go limit is used up", ...(status === undefined ? {} : { status }) } },
})
// Modelo por defecto de OpenCode (ctx.model.default), para el respaldo de la auto-reanudación.
const defaultModel = { providerID: "claude-acp", id: "claude/haiku" }
// Build en un proveedor que se va a quedar sin cuota, y su hija (subagente) en el mismo.
const buildSessions = {
  ses_b: { id: "ses_b", agent: "build", model: { providerID: "p", id: "cheap" } },
  ses_child: { id: "ses_child", agent: "build", parentID: "ses_b", model: { providerID: "p", id: "cheap" } },
}

// register corre en un fiber que sigue vivo (no en un Effect.scoped que termina), para poder
// mandarle eventos por las colas de model.updated y session.execution.failed.
const quotaSwarm = async (
  config: Record<string, unknown>,
  file: string,
  extra: Record<string, unknown> = {},
  options: { catalog?: boolean; technical?: { advisor?: string | string[]; librarian?: string | string[] } } = {},
) => {
  const agents = new Map<string, any>([
    ["build", { id: "build", permissions: [] }],
    ["explore", { id: "explore", mode: "subagent", permissions: [] }],
  ])
  const updated = await Effect.runPromise(Queue.unbounded<unknown>())
  const failed = await Effect.runPromise(Queue.unbounded<unknown>())
  const switches: Array<{ sessionID: string; model: { providerID: string; id: string; variant?: string } }> = []
  const prompts: Array<{ sessionID: string; text: string; resume?: boolean }> = []
  const sessions: Record<string, unknown> = {
    ses_p: { id: "ses_p", agent: "explore", model: { providerID: "p", id: "cheap" } },
    ...extra,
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
    // Como el contexto real: el reparto de eventos por directorio lee ctx.location (core/event-claim.ts).
    location: { directory: "/tmp/apex-swarm-test-project" },
    agent: { transform: (fn: any) => Effect.sync(() => { transformAgents = fn; fn(editor) }), reload: () => Effect.sync(() => transformAgents(editor)) },
    permission: { hook: () => Effect.void },
    model: { list: () => Effect.succeed({ data: catalogData }), default: () => Effect.succeed({ data: defaultModel }) },
    skill: { transform: (fn: any) => Effect.sync(() => fn({ get: () => undefined, add: () => {} })) },
    tool: { transform: (fn: any) => Effect.sync(() => fn({ add: (t: any) => (tool = t) })) },
    command: { transform: (fn: any) => Effect.sync(() => fn({ add: () => undefined })) },
    session: {
      get: ({ sessionID }: { sessionID: string }) => Effect.succeed(sessions[sessionID]),
      hook: () => Effect.void,
      switchModel: (input: any) => Effect.sync(() => void switches.push(input)),
      synthetic: (input: any) => Effect.sync(() => void prompts.push(input)),
    },
    event: { subscribe: (opts: { types: string[] }) => Stream.fromQueue(opts.types.includes("model.updated") ? updated : failed) },
  }
  const fiber = Effect.runFork(
    Effect.scoped(
      Effect.andThen(
        register(ctx, { config: { ...config, stateFile: file }, modules: { events: true, endpoints: false, guard: false, advisor: true }, technical: options.technical }) as Effect.Effect<void, never, Scope.Scope>,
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
  // Sin `catalog: false` el catálogo carga ya; con false, `models` se queda en lo de antes de cargarlo.
  if (options.catalog !== false) {
    await push(updated, { type: "model.updated" })
    await Bun.sleep(150)
  }
  return { agents, fiber, explore, settle, push, failed, updated, switches, prompts, tool: () => tool, settleTool: () => settle(() => tool !== undefined) }
}

// Todos los niveles con un candidato del catálogo de prueba: así no hay nota de mantenimiento que mezclar.
const quotaTiers = {
  orchestrator: "claude-acp/claude/haiku#medium",
  fast: ["p/cheap#low", "claude-acp/claude/haiku#low"],
  specialist: "claude-acp/claude/haiku#low",
  deep: "claude-acp/claude/haiku#high",
  vision: "claude-acp/claude/haiku",
}
// Build con el proveedor sin cuota como primer candidato: al bloquearse, pasa a claude.
const buildTiers = { ...quotaTiers, orchestrator: ["p/cheap#low", "claude-acp/claude/haiku#medium"] }
const quotaFile = join(TMP, "quota.json")
const q = await quotaSwarm({ tiers: quotaTiers }, quotaFile)
await q.settleTool()
check("cuota: sin bloqueo, explore en p", same(q.explore(), { providerID: "p", id: "cheap", variant: "low" }), q.explore())
await Effect.runPromise(Queue.offer(q.failed, { id: `evt_swarm_${++failureSeq}`, type: "session.execution.failed", data: { sessionID: "ses_p", error: { type: "provider", message: "rate limited" } } }))
await Bun.sleep(100)
check("cuota: error que no es de cuota no hace nada", same(q.explore(), { providerID: "p", id: "cheap", variant: "low" }) && !JSON.parse(readFileSync(quotaFile, "utf8")).blocked, q.explore())
await q.push(q.failed, failure("ses_p", "provider.quota"))
await q.settle(() => q.explore()?.providerID === "claude-acp")
check("cuota: explore pasa al siguiente proveedor", same(q.explore(), { providerID: "claude-acp", id: "claude/haiku", variant: "low" }), q.explore())
const quotaSaved = JSON.parse(readFileSync(quotaFile, "utf8"))
check("cuota: persiste el bloqueo hasta +60 min", typeof quotaSaved.blocked?.p === "number" && quotaSaved.blocked.p > Date.now() + 59 * 60_000 && quotaSaved.blocked.p <= Date.now() + 61 * 60_000, quotaSaved.blocked)
const buildNote = q.agents.get("build").instructions?.selected as string | undefined
check("cuota: build recibe la nota obligatoria", !!buildNote && buildNote.includes("`p`") && buildNote.includes("`explore`: `p/cheap#low` → `claude-acp/claude/haiku#low`") && buildNote.includes("re-launch") && buildNote.includes("mandatory") && !buildNote.includes("mantenimiento pendiente"), buildNote)
check("cuota: al acabar, unselected es el de cuota (no el de mantenimiento)", q.agents.get("build").instructions?.unselected === "The quota maintenance is finished: the swarm uses its usual models again once the provider's block ends.", q.agents.get("build").instructions)
const statusQuota: any = await runTool(q.tool().execute({ action: "status" }))
check("cuota: status lista el bloqueo y marca candidatos", statusQuota.report.includes("QUOTA") && statusQuota.report.includes("p until") && statusQuota.report.includes("quota-blocked until"), statusQuota.report.slice(0, 300))
const unblocked: any = await runTool(q.tool().execute({ action: "unblock", provider: "p" }))
check("cuota: unblock devuelve el proveedor y recarga", unblocked.report.startsWith("Unblocked p") && same(q.explore(), { providerID: "p", id: "cheap", variant: "low" }) && q.agents.get("build").instructions === undefined, unblocked.report)

const expiryFile = join(TMP, "expiry.json")
const e = await quotaSwarm({ quotaCooldownMinutes: 0.01, tiers: quotaTiers }, expiryFile)
await e.push(e.failed, failure("ses_p", "provider.quota"))
await e.settle(() => e.explore()?.providerID === "claude-acp")
check("expiry: el bloqueo corto deja a explore en el otro proveedor", e.explore()?.providerID === "claude-acp", e.explore())
await Bun.sleep(700)
await e.push(e.updated, { type: "model.updated" })
await e.settle(() => e.explore()?.providerID === "p")
check("expiry: al vencer vuelve el proveedor y se recargan los agentes", same(e.explore(), { providerID: "p", id: "cheap", variant: "low" }) && e.agents.get("build").instructions === undefined, e.explore())
check("expiry: el fichero ya no guarda el bloqueo", Object.keys(JSON.parse(readFileSync(expiryFile, "utf8")).blocked ?? {}).length === 0)

console.log("\n4b. Bibliotecario y advisor con cuota")
// El bibliotecario corre en su sesión con el modelo que le elige cada pase (applyLibrarianModel). Si su
// sesión falla por cuota, se bloquea el proveedor de ESE modelo (no el del advisor), y el pase siguiente
// toma el siguiente candidato sin reiniciar.
const libFile = join(TMP, "librarian.json")
const libCandidates = ["p/cheap", "claude-acp/claude/haiku"]
const libSwitches: Array<{ sessionID: string; model: { providerID: string; id: string } }> = []
const libCtx: any = {
  agent: { get: () => Effect.succeed(null) },
  model: { list: () => Effect.succeed({ data: [] }) },
  session: { switchModel: (input: any) => Effect.sync(() => void libSwitches.push(input)) },
}
const libApplied = new Map<string, string>()
// `blockedIn` se declara más abajo: aquí se lee el fichero directamente.
const libBlocked = (): Record<string, number> => JSON.parse(readFileSync(libFile, "utf8")).blocked ?? {}
const lib = await quotaSwarm({ tiers: quotaTiers }, libFile, {
  ses_lib: { id: "ses_lib", agent: "apex-librarian" },
  ses_adv: { id: "ses_adv", agent: "apex-advisor", model: { providerID: "advisorprov", id: "x" } },
}, { technical: { librarian: libCandidates } })
await lib.settleTool()
const firstPick = librarianModelChoice(libCandidates, readState(libFile))
check("bibliotecario: el primer pase elige el primer candidato", firstPick === "p/cheap", firstPick)
check("bibliotecario: el pase cambia la sesión a ese modelo", (await applyLibrarianModel(libCtx, "ses_lib", firstPick, libApplied)) === true && same(libSwitches.at(-1)?.model, { providerID: "p", id: "cheap" }), libSwitches)
await lib.push(lib.failed, failure("ses_lib", "provider.quota"))
await lib.settle(() => libBlocked().p !== undefined)
check("bibliotecario: cuota en su sesión bloquea su proveedor", libBlocked().p !== undefined && libBlocked()["claude-acp"] === undefined, libBlocked())
const statusLib: any = await runTool(lib.tool().execute({ action: "status" }))
check("bibliotecario: el proveedor bloqueado sale en QUOTA de status", statusLib.report.includes("QUOTA") && statusLib.report.includes("p until"), statusLib.report.slice(0, 400))
const nextPick = librarianModelChoice(libCandidates, readState(libFile))
check("bibliotecario: el pase siguiente toma el siguiente candidato", nextPick === "claude-acp/claude/haiku", nextPick)
check("bibliotecario: el cambio llega a la sesión sin reiniciar", (await applyLibrarianModel(libCtx, "ses_lib", nextPick, libApplied)) === true && same(libSwitches.at(-1)?.model, { providerID: "claude-acp", id: "claude/haiku" }), libSwitches.at(-1))
await lib.push(lib.failed, failure("ses_adv", "provider.quota"))
await Bun.sleep(100)
check("advisor: su cuota la trata advisor.ts, el enjambre no la bloquea dos veces", libBlocked()["advisorprov"] === undefined, libBlocked())

console.log("\n4c. Mantenimiento: advisor y bibliotecario")
const techLearned = { tiers: {}, known: ["p/b", "p/c"], lastReview: Date.now() }
const techCat = new Map<string, string[]>([["q/c", []], ["p/b", ["low"]]])
const techA = assess({ tiers: {} }, techLearned, techCat, [], [], Date.now(), [], [{ name: "librarian", candidates: ["p/gone#low", "q/c"], tiered: true }])
check("mantenimiento: bibliotecario con primer candidato fuera del catálogo", techA.degradedTechnical.length === 1 && techA.degradedTechnical[0].name === "librarian" && techA.degradedTechnical[0].lost === "p/gone#low" && techA.degradedTechnical[0].now?.providerID === "q", techA.degradedTechnical)
const techB = assess({ tiers: {} }, { ...techLearned, blocked: { q: Date.now() + 600_000 } }, techCat, [], [], Date.now(), [], [{ name: "advisor", candidates: ["q/c", "p/b#low"], tiered: true }])
check("mantenimiento: un bloqueo temporal por cuota no cuenta como degradado (como los niveles)", techB.degradedTechnical.length === 0 && maintenanceNote(techB) === "", techB.degradedTechnical)
const techBTier = assess({ tiers: { fast: ["q/c", "p/b#low"] } }, { ...techLearned, blocked: { q: Date.now() + 600_000 } }, techCat, [], ["fast"], Date.now(), [], [])
check("mantenimiento: igual que un nivel con el proveedor bloqueado", techBTier.degraded.length === 0)
check("mantenimiento: bloqueado y fuera del catálogo sigue siendo degradado", (() => {
  const gone = assess({ tiers: {} }, { ...techLearned, blocked: { q: Date.now() + 600_000 } }, techCat, [], [], Date.now(), [], [{ name: "advisor", candidates: ["p/gone#low", "q/c", "p/b#low"], tiered: true }])
  return gone.degradedTechnical.length === 1 && gone.degradedTechnical[0].lost === "p/gone#low" && gone.degradedTechnical[0].now?.providerID === "p"
})())
const techC = assess({ tiers: {} }, techLearned, techCat, [], [], Date.now(), [], [{ name: "advisor", candidates: ["q/c"], tiered: true }])
check("mantenimiento: lista sana no se marca", techC.degradedTechnical.length === 0, techC.degradedTechnical)
const techNote = maintenanceNote(techA)
check("mantenimiento: la nota nombra al bibliotecario", techNote.includes("librarian model lost its first choice `p/gone#low`") && techNote.includes("Swarm model maintenance pending"), techNote)
const techPinned = assess({ tiers: {} }, techLearned, techCat, [], [], Date.now(), [], [{ name: "librarian", candidates: ["p/gone#low", "q/c"], tiered: false }])
const pinnedNote = maintenanceNote(techPinned)
check("mantenimiento: modelo fijado degradado nombra la clave de config, no un cambio de nivel", pinnedNote.includes("change `advisor.librarian.model`") && pinnedNote.includes("a tier save cannot fix it") && !pinnedNote.includes("apex-swarm-models"), pinnedNote)
const pinnedAdvisor = maintenanceNote(assess({ tiers: {} }, techLearned, techCat, [], [], Date.now(), [], [{ name: "advisor", candidates: ["p/gone#low"], tiered: false }]))
check("mantenimiento: advisor fijado nombra advisor.model", pinnedAdvisor.includes("change `advisor.model`"), pinnedAdvisor)
const mixedNote = maintenanceNote(assess({ tiers: {} }, techLearned, techCat, [], [], Date.now(), [], [{ name: "advisor", candidates: ["p/gone#low"], tiered: false }, { name: "librarian", candidates: ["p/gone2#low", "q/c"], tiered: true }]))
check("mantenimiento: mezcla con un nivel: sigue la tarea de mantenimiento y nombra la clave fijada", mixedNote.includes("apex-swarm-models") && mixedNote.includes("change `advisor.model`") && mixedNote.includes("librarian model lost its first choice"), mixedNote)

const blockedIn = (file: string): Record<string, number> => JSON.parse(readFileSync(file, "utf8")).blocked ?? {}
const handledIn = (file: string): string[] => JSON.parse(readFileSync(file, "utf8")).handled ?? []
const buildNoteOf = (h: { agents: Map<string, any> }): string | undefined => h.agents.get("build")?.instructions?.selected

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
{
  // Un fallo de otro directorio lo trata su instancia: esta no bloquea ni reanuda nada.
  const other = join(TMP, "other-dir.json")
  const oh = await quotaSwarm({ tiers: quotaTiers }, other)
  await oh.push(oh.failed, { ...failure("ses_p", "provider.quota"), location: { directory: "/tmp/otro-proyecto" } })
  await Bun.sleep(150)
  check("otro directorio: no bloquea ni cambia el modelo", !("p" in blockedIn(other)) && same(oh.explore(), { providerID: "p", id: "cheap", variant: "low" }), oh.explore())
  // Control: el mismo fallo con el directorio de esta instancia sí bloquea.
  const own = join(TMP, "own-dir.json")
  const ow = await quotaSwarm({ tiers: quotaTiers }, own)
  await ow.push(ow.failed, { ...failure("ses_p", "provider.quota"), location: { directory: "/tmp/apex-swarm-test-project" } })
  await ow.settle(() => "p" in blockedIn(own))
  check("mismo directorio: sí bloquea (control)", "p" in blockedIn(own), blockedIn(own))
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

console.log("\n4e. Saldo insuficiente (402)")
check("402: cuenta como cuota aunque el tipo sea genérico", isQuotaFailure({ type: "provider", status: 402 }))
check("402: otros estados no cuentan", !isQuotaFailure({ type: "provider", status: 500 }) && !isQuotaFailure({ type: "provider.rate-limit", status: 429 }))
{
  const file = join(TMP, "402.json")
  const h = await quotaSwarm({ tiers: quotaTiers }, file)
  await h.push(h.failed, failure("ses_p", "provider", 402))
  await h.settle(() => "p" in blockedIn(file))
  check("402: bloquea al proveedor con tipo genérico", "p" in blockedIn(file), blockedIn(file))
}

console.log("\n4f. Nota obligatoria, resuelta y reanudación")
{
  // Build en el proveedor que se queda sin saldo: la nota es obligatoria y la sesión se reanuda.
  const file = join(TMP, "build-resume.json")
  const h = await quotaSwarm({ tiers: buildTiers, fallbackProviders: ["zen"] }, file, buildSessions)
  await h.push(h.failed, failure("ses_b", "provider.quota", 402))
  await h.settle(() => h.prompts.length > 0)
  check("reanudación: build pasa a su nuevo modelo", h.switches.length === 1 && same(h.switches[0]?.model, { providerID: "claude-acp", id: "claude/haiku", variant: "medium" }) && h.switches[0]?.sessionID === "ses_b", h.switches)
  check("reanudación: la sesión recibe el aviso y se despierta", h.prompts.length === 1 && h.prompts[0]?.resume === true && h.prompts[0]?.text === "The provider p ran out of quota or balance, so this session was switched to claude-acp/claude/haiku#medium. Continue the task you were doing; the agents already run on replacement models. Before you end your turn, do the swarm quota maintenance (skill apex-swarm-models).", h.prompts)
  const note = buildNoteOf(h)
  check("nota: primero re-lanzar y terminar la tarea; el mantenimiento va antes de terminar el turno", !!note && note.includes("First re-launch every subagent") && note.includes("Before you end your turn:") && note.includes('keep the current fallback" (action ack)') && note.includes("keep the blocked provider's candidates first"), note)
  check("nota: build recibe la nota obligatoria con los pasos y los proveedores pre-aprobados", !!note && note.includes("mandatory") && note.includes('"Quota failover" section') && note.includes("`zen`") && note.includes("question") && note.includes('action "ack"'), note)
  await h.push(h.failed, failure("ses_b", "provider.quota"))
  await Bun.sleep(150)
  check("reanudación: no se reanuda otra vez dentro de 10 minutos", h.switches.length === 1 && h.prompts.length === 1, h.switches.length)
}
{
  // La hija de build se queda como está: build la relanza.
  const file = join(TMP, "child.json")
  const h = await quotaSwarm({ tiers: buildTiers }, file, buildSessions)
  await h.push(h.failed, failure("ses_child", "provider.quota"))
  await Bun.sleep(150)
  check("reanudación: una sesión hija no se reanuda", h.switches.length === 0 && h.prompts.length === 0 && "p" in blockedIn(file))
}
{
  const file = join(TMP, "no-resume.json")
  const h = await quotaSwarm({ tiers: buildTiers, resumeOnQuota: false }, file, buildSessions)
  await h.push(h.failed, failure("ses_b", "provider.quota"))
  await h.settle(() => "p" in blockedIn(file))
  await Bun.sleep(100)
  check("reanudación: resumeOnQuota false no reanuda, pero sí bloquea", h.switches.length === 0 && "p" in blockedIn(file))
}
{
  // Build sin ningún candidato libre: se reanuda con el modelo por defecto de OpenCode.
  const file = join(TMP, "default-model.json")
  const h = await quotaSwarm({ tiers: { ...quotaTiers, orchestrator: ["p/cheap#low"] } }, file, buildSessions)
  await h.push(h.failed, failure("ses_b", "provider.quota"))
  await h.settle(() => h.switches.length > 0)
  check("reanudación: sin modelo de rol, usa el por defecto de OpenCode", h.switches.length === 1 && same(h.switches[0]?.model, { providerID: "claude-acp", id: "claude/haiku" }) && (h.prompts[0]?.text ?? "").includes("claude-acp/claude/haiku"), h.switches)
}
{
  // Set guardado: la nota desaparece y el informe lo dice.
  const file = join(TMP, "set-handled.json")
  const h = await quotaSwarm({ tiers: buildTiers }, file, buildSessions)
  await h.push(h.failed, failure("ses_b", "provider.quota"))
  await h.settle(() => buildNoteOf(h)?.includes("mandatory") === true)
  await h.settleTool()
  const report: any = await runTool(h.tool().execute({ action: "set", tiers: { deep: ["claude-acp/claude/haiku#high"] } }))
  check("nota: set la marca resuelta y la quita", report.report.startsWith("Saved to") && handledIn(file).includes("p") && h.agents.get("build").instructions === undefined, { report: report.report, handled: handledIn(file) })
}
{
  // Ack: el usuario descarta los reemplazos; la nota se va sin cambiar modelos.
  const file = join(TMP, "ack.json")
  const h = await quotaSwarm({ tiers: buildTiers }, file, buildSessions)
  await h.push(h.failed, failure("ses_b", "provider.quota"))
  await h.settle(() => buildNoteOf(h)?.includes("mandatory") === true)
  await h.settleTool()
  const first: any = await runTool(h.tool().execute({ action: "ack" }))
  const second: any = await runTool(h.tool().execute({ action: "ack" }))
  check("nota: ack la marca resuelta y la quita sin cambiar modelos", first.report.startsWith("Acknowledged p") && handledIn(file).includes("p") && h.agents.get("build").instructions === undefined && same(h.agents.get("build").model, { providerID: "claude-acp", id: "claude/haiku", variant: "medium" }), first.report)
  check("nota: ack sin nada pendiente lo dice", second.report.startsWith("Nothing to acknowledge"), second.report)
}
{
  // Un ack de otra instancia: el fichero lo guarda y esta instancia lo ve, aunque luego escriba otro bloqueo.
  const file = join(TMP, "merge-handled.json")
  const a = await quotaSwarm({ tiers: buildTiers }, file, buildSessions)
  await a.push(a.failed, failure("ses_b", "provider.quota"))
  await a.settle(() => buildNoteOf(a)?.includes("mandatory") === true)
  const b = await quotaSwarm({ tiers: buildTiers }, file, buildSessions)
  await b.settleTool()
  await runTool(b.tool().execute({ action: "ack" }))
  await a.push(a.failed, failure("ses_p", "provider.quota"))
  await Bun.sleep(150)
  check("handled sobrevive al merge entre instancias", handledIn(file).includes("p") && a.agents.get("build").instructions === undefined, handledIn(file))
}
{
  const file = join(TMP, "fallback-status.json")
  const h = await quotaSwarm({ tiers: buildTiers, fallbackProviders: ["zen", "opencode"] }, file, buildSessions)
  await h.push(h.failed, failure("ses_b", "provider.quota"))
  await h.settle(() => "p" in blockedIn(file))
  await h.settleTool()
  const status: any = await runTool(h.tool().execute({ action: "status" }))
  check("status: muestra proveedores pre-aprobados y el estado del bloqueo", status.report.includes("fallback providers (replacements without asking): zen, opencode") && status.report.includes("waiting for a decision"), status.report.slice(0, 300))
}
check("config: fallbackProviders [] y resumeOnQuota true por defecto", (() => {
  const parsed = apexConfigSchema.parse({}).swarm
  return same(parsed.fallbackProviders, []) && parsed.resumeOnQuota === true && parsed.quotaCooldownMinutes === 60
})())

console.log("\n4g. Revisión: presupuesto por modelo, modelo viejo, archivadas y niveles no afectados")
check("402 con tope de gasto de modelo no es cuota", !isQuotaFailure({ type: "provider.model-budget-limit", status: 402 }))
{
  const file = join(TMP, "model-budget.json")
  const h = await quotaSwarm({ tiers: quotaTiers }, file)
  await h.push(h.failed, failure("ses_p", "provider.model-budget-limit", 402))
  await Bun.sleep(150)
  check("402 con provider.model-budget-limit no bloquea al proveedor", !("p" in blockedIn(file)) && same(h.explore(), { providerID: "p", id: "cheap", variant: "low" }), blockedIn(file))
}
{
  // Catálogo sin cargar: `models` sigue en p (bloqueado); la reanudación va al respaldo por defecto.
  const file = join(TMP, "stale-model.json")
  const h = await quotaSwarm({ tiers: buildTiers }, file, buildSessions, { catalog: false })
  await h.push(h.failed, failure("ses_b", "provider.quota"))
  await h.settle(() => h.switches.length > 0)
  check("reanudación: si el modelo del rol está en el proveedor bloqueado, usa el respaldo", h.switches.length === 1 && same(h.switches[0]?.model, { providerID: "claude-acp", id: "claude/haiku" }) && (h.prompts[0]?.text ?? "").includes("claude-acp/claude/haiku"), h.switches)
}
{
  const file = join(TMP, "archived.json")
  const h = await quotaSwarm({ tiers: buildTiers }, file, {
    ses_arch: { id: "ses_arch", agent: "build", model: { providerID: "p", id: "cheap" }, time: { created: 1, updated: 2, archived: 3 } },
  })
  await h.push(h.failed, failure("ses_arch", "provider.quota"))
  await Bun.sleep(150)
  check("reanudación: una sesión archivada no se reanuda", h.switches.length === 0 && h.prompts.length === 0 && "p" in blockedIn(file), h.switches)
}
{
  // parentID null es una sesión raíz (no hija).
  const file = join(TMP, "null-parent.json")
  const h = await quotaSwarm({ tiers: buildTiers }, file, {
    ses_null: { id: "ses_null", agent: "build", parentID: null, model: { providerID: "p", id: "cheap" } },
  })
  await h.push(h.failed, failure("ses_null", "provider.quota"))
  await h.settle(() => h.switches.length > 0)
  check("reanudación: parentID null cuenta como sesión raíz", h.switches.length === 1 && h.switches[0]?.sessionID === "ses_null", h.switches)
}
{
  // build no usa el proveedor bloqueado (q): no hay nivel afectado, la sesión solo sigue y status lo dice.
  const file = join(TMP, "no-tier.json")
  const h = await quotaSwarm({ tiers: buildTiers }, file, {
    ses_bq: { id: "ses_bq", agent: "build", model: { providerID: "q", id: "x" } },
  })
  await h.push(h.failed, failure("ses_bq", "provider.quota"))
  await h.settle(() => h.prompts.length > 0)
  const prompt = h.prompts[0]?.text ?? ""
  check("wake: sin nivel afectado, solo pide seguir la tarea", prompt === "The provider q ran out of quota or balance, so this session was switched to p/cheap#low. Continue the task you were doing.", prompt)
  await h.settleTool()
  const status: any = await runTool(h.tool().execute({ action: "status" }))
  check("status: un bloqueo sin nivel afectado figura como no tier affected", status.report.includes("q until") && status.report.includes("no tier affected") && !status.report.includes("waiting for a decision"), status.report.slice(0, 400))
}

console.log("\n5. tune: ajustar una sesión hija en vez de abrir otra")
{
  const file = join(TMP, "tune.json")
  const h = await quotaSwarm({ tiers: buildTiers }, file, {
    ses_root: { id: "ses_root", agent: "build", model: { providerID: "claude-acp", id: "claude/haiku", variant: "medium" } },
    ses_kid: { id: "ses_kid", agent: "explore", parentID: "ses_root", model: { providerID: "claude-acp", id: "claude/haiku", variant: "low" } },
    ses_other: { id: "ses_other", agent: "explore", parentID: "ses_x", model: { providerID: "p", id: "cheap" } },
  })
  await h.settleTool()
  const tune = (input: Record<string, unknown>, caller = "ses_root") => runTool(h.tool().execute({ action: "tune", ...input }, { sessionID: caller }))
  const up: any = await tune({ sessionID: "ses_kid", variant: "high" })
  check("tune: sube el esfuerzo de su hija", h.switches.length === 1 && same(h.switches[0], { sessionID: "ses_kid", model: { providerID: "claude-acp", id: "claude/haiku", variant: "high" } }) && up.report.includes('sessionID "ses_kid"'), up.report)
  const swap: any = await tune({ sessionID: "ses_kid", model: "p/cheap#low" })
  check("tune: cambia de modelo", h.switches.length === 2 && same(h.switches[1]?.model, { providerID: "p", id: "cheap", variant: "low" }), swap.report)
  const foreign: any = await tune({ sessionID: "ses_other", variant: "low" })
  const root: any = await tune({ sessionID: "ses_root", variant: "high" }, "ses_root")
  const badVariant: any = await tune({ sessionID: "ses_kid", model: "p/cheap#xhigh" })
  const missing: any = await tune({ sessionID: "ses_kid", model: "p/nope" })
  check(
    "tune: rechaza sesiones ajenas, raíz, variantes y modelos inexistentes",
    h.switches.length === 2 && [foreign, root, badVariant, missing].every((r) => r.report.startsWith("Not tuned")),
    [foreign, root, badVariant, missing].map((r) => r.report),
  )
}

console.log("\n6. Niveles compartidos (core/model-tiers.ts) y valores por defecto")
{
  const tiersMod = await import(`${APEX}/core/model-tiers.ts`)
  const learned = { tiers: { fast: ["p/learned#low"] }, known: [] }
  const fromTiers = tiersMod.tierCandidatesOf("fast", { fast: ["p/config#low", "p/learned#low"] }, learned)
  check(
    "tierCandidatesOf: aprendido, luego config, luego fábrica, sin repetir",
    same(fromTiers.slice(0, 2), ["p/learned#low", "p/config#low"]) && new Set(fromTiers).size === fromTiers.length && fromTiers.includes(tiersMod.DEFAULT_TIERS.fast[0]),
    fromTiers,
  )
  check(
    "swarm.tierCandidates y model-tiers dan lo mismo (re-exportación)",
    same(tierCandidates("fast", { tiers: { fast: "p/config#low" } }, learned), tiersMod.tierCandidatesOf("fast", { fast: "p/config#low" }, learned)),
  )
  check("swarm re-exporta pickModel y QUOTA_ERROR_TYPES del módulo común", pickModel === tiersMod.pickModel && QUOTA_ERROR_TYPES === tiersMod.QUOTA_ERROR_TYPES)
  const lockFile = join(TMP, "tiers-state.json")
  for (let i = 0; i < 3; i++) tiersMod.commitState(lockFile, (disk: any) => ({ ...disk, known: [...disk.known, `p/m${i}`] }))
  const committed = tiersMod.readState(lockFile)
  check(
    "commitState: escrituras seguidas se acumulan y no deja el bloqueo",
    same(committed.known, ["p/m0", "p/m1", "p/m2"]) && !existsSync(`${lockFile}.lock`),
    committed,
  )
  const defaults = apexConfigSchema.parse({})
  check("advisor.decisive viene a true por defecto (1.6.0)", defaults.advisor.decisive === true)
  check("advisor.decisive: false sigue siendo válido", apexConfigSchema.parse({ advisor: { decisive: false } }).advisor.decisive === false)
}

console.log("\nSkill guard")
{
  // OpenCode's `add` replaces a skill with the same id: apex adds its skill only where the host has none (swarm.ts).
  const runGuarded = async (taken: string[]) => {
    const added: string[] = []
    const host: any = {
      ...ctx,
      skill: { transform: (fn: any) => Effect.sync(() => fn({ get: (id: string) => (taken.includes(id) ? { id } : undefined), add: (item: any) => void added.push(item.id) })) },
    }
    let threw = false
    try {
      await Effect.runPromise(
        Effect.scoped(register(host, { config: { stateFile: join(TMP, `skill-guard-${taken.length}.json`) }, modules: { events: true, endpoints: false, guard: false, advisor: false } }) as Effect.Effect<void, never, Scope.Scope>),
      )
    } catch {
      threw = true
    }
    return { added, threw }
  }
  const free = await runGuarded([])
  check("the host offers no apex-swarm-models: the skill is added", !free.threw && free.added.includes("apex-swarm-models"), free)
  const held = await runGuarded(["apex-swarm-models"])
  check("the host already has apex-swarm-models: nothing added, nothing thrown", !held.threw && !held.added.includes("apex-swarm-models"), held)
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
process.exit(0)

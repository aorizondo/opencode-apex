/**
 * Planes del modo Plan en la carpeta del proyecto (core/plan-path.ts): texto del modo Plan (nombra las dos
 * carpetas), permiso `edit` del agente plan sobre `<proyecto>/.opencode/plan/*`, reconocimiento del `.md` que
 * Plan escribe (tablero), hook `context`, no-op con el proyecto en HOME y registro del interruptor `plan.projectDir`.
 * Ejecutar: bun test/plan-path.test.ts
 */
import { Effect } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const P = await import(`${APEX}/core/plan-path.ts`)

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

const HOME = "/tmp/plan-test-home"
const PROJECT = "/tmp/plan-test-project"
const planText = (dir: string) =>
  `You are in Plan mode. Discuss the plan with the user directly in the conversation. Do not create or update plan files unless the user explicitly asks you to; when they do, write them only in:\n${dir}/.opencode/plan`
const bothText = (project: string, home: string) =>
  `You are in Plan mode. Discuss the plan with the user directly in the conversation. Do not create or update plan files unless the user explicitly asks you to; when they do, write them in the folder the user names: ${project}/.opencode/plan, or ${home}/.opencode/plan by default`

console.log("rewritePlanPath")
check(
  "el texto del modo Plan nombra la carpeta del proyecto y la de HOME por defecto",
  P.rewritePlanPath(planText(HOME), HOME, PROJECT) === bothText(PROJECT, HOME),
  P.rewritePlanPath(planText(HOME), HOME, PROJECT),
)
check(
  "no toca un texto sin la frase del modo Plan",
  P.rewritePlanPath(`write plans only in: ${HOME}/.opencode/plan`, HOME, PROJECT) === `write plans only in: ${HOME}/.opencode/plan`,
)
check("con el proyecto en HOME devuelve el texto igual", P.rewritePlanPath(planText(HOME), HOME, HOME) === planText(HOME))
check(
  "no casa con un prefijo distinto de la carpeta (`planner`)",
  P.rewritePlanPath(`${P.PLAN_MODE_MARK} only in:\n${HOME}/.opencode/planner`, HOME, PROJECT) ===
    `${P.PLAN_MODE_MARK} only in:\n${HOME}/.opencode/planner`,
)
check(
  "la ruta del proyecto se inserta literal (sin patrones $ de replace)",
  P.rewritePlanPath(planText(HOME), HOME, "/tmp/a$&b").includes("/tmp/a$&b/.opencode/plan, or"),
)

console.log("projectPlanPermissions")
const perms = P.projectPlanPermissions(HOME, PROJECT)
check(
  "dos permisos edit allow: forma relativa y absoluta de la carpeta del proyecto",
  JSON.stringify(perms) ===
    JSON.stringify([
      { action: "edit", resource: ".opencode/plan/*", effect: "allow" },
      { action: "edit", resource: `${PROJECT}/.opencode/plan/*`, effect: "allow" },
    ]),
  perms,
)
check("proyecto en HOME: sin permisos", P.projectPlanPermissions(HOME, HOME).length === 0)
const { matches } = await import(`${APEX}/core/guard.ts`)
const casesRelative = [".opencode/plan/test.md", ".opencode/plan/sub/a.md"]
const casesAbsolute = [`${PROJECT}/.opencode/plan/test.md`, `${PROJECT}/.opencode/plan/sub/a.md`]
check(
  "la regla relativa casa con las rutas relativas de la carpeta de planes",
  casesRelative.every((value) => matches(perms[0].resource, value)),
)
check(
  "la regla absoluta casa con las rutas absolutas de la carpeta de planes",
  casesAbsolute.every((value) => matches(perms[1].resource, value)),
)
check(
  "ninguna regla casa con notes.md de la raíz ni con planner",
  !perms.some((rule: { resource: string }) => matches(rule.resource, "notes.md") || matches(rule.resource, ".opencode/planner/a.md")),
)

console.log("planFileFromWrite")
check(
  "un .md en la carpeta del proyecto es el fichero del plan",
  P.planFileFromWrite(`${PROJECT}/.opencode/plan/test.md`, HOME, PROJECT) === `${PROJECT}/.opencode/plan/test.md`,
)
check(
  "un .md en la carpeta de HOME también",
  P.planFileFromWrite(`${HOME}/.opencode/plan/a.md`, HOME, PROJECT) === `${HOME}/.opencode/plan/a.md`,
)
check(
  "una ruta relativa se resuelve contra el proyecto",
  P.planFileFromWrite(".opencode/plan/rel.md", HOME, PROJECT) === `${PROJECT}/.opencode/plan/rel.md`,
)
check("un fichero que no es .md no cuenta", P.planFileFromWrite(`${PROJECT}/.opencode/plan/x.txt`, HOME, PROJECT) === undefined)
check("el notes.txt de la raíz no cuenta", P.planFileFromWrite(`${PROJECT}/notes.md`, HOME, PROJECT) === undefined)
check(
  "no sale de las dos carpetas con ..",
  P.planFileFromWrite(`${PROJECT}/.opencode/plan/../../secret.md`, HOME, PROJECT) === undefined,
)
check("un prefijo distinto (`plan-old`) no cuenta", P.planFileFromWrite(`${PROJECT}/.opencode/plan-old/a.md`, HOME, PROJECT) === undefined)
check("sin ruta no cuenta", P.planFileFromWrite(undefined, HOME, PROJECT) === undefined)

console.log("registerPlanPath (transform del agente y hook context)")
const transforms: Array<(editor: any) => void> = []
const captured: Array<(event: any) => any> = []
const fakeCtx = (directory: string) => ({
  location: { directory },
  agent: {
    transform: (fn: (editor: any) => void) => {
      transforms.push(fn)
      return Effect.void
    },
  },
  session: {
    hook: (name: string, fn: (event: any) => any) => {
      if (name === "context") captured.push(fn)
      return Effect.void
    },
  },
})
const agentWith = (permissions: unknown[]) => ({ id: "plan", permissions })
const runRegister = (directory: string) => {
  transforms.length = 0
  captured.length = 0
  Effect.runSync(P.registerPlanPath(fakeCtx(directory) as any, HOME))
}
const applyTransforms = (agents: Record<string, any>) => {
  const editor = {
    get: (id: string) => agents[id],
    update: (id: string, fn: (agent: any) => void) => {
      if (agents[id]) fn(agents[id])
    },
  }
  for (const fn of transforms) fn(editor)
}

runRegister(PROJECT)
const agents: Record<string, any> = { plan: agentWith([{ action: "edit", resource: `${HOME}/.opencode/plan/*`, effect: "allow" }]) }
applyTransforms(agents)
check(
  "los permisos se añaden después de los de OpenCode (el último gana)",
  agents.plan.permissions.length === 3 &&
    agents.plan.permissions[1].resource === ".opencode/plan/*" &&
    agents.plan.permissions[2].resource === `${PROJECT}/.opencode/plan/*` &&
    agents.plan.permissions[2].effect === "allow",
  agents.plan.permissions,
)
const others: Record<string, any> = { build: agentWith([]) }
applyTransforms(others)
check("otros agentes no cambian", others.build.permissions.length === 0)

runRegister(HOME)
check("proyecto en HOME: no registra transform ni hook", transforms.length === 0 && captured.length === 0)

const event = (): any => ({
  sessionID: "ses_plan_test",
  system: [{ type: "text", text: planText(HOME) }, { type: "text", text: "Other rules." }],
  messages: [
    { role: "system", content: [{ type: "text", text: planText(HOME) }] },
    { role: "user", content: [{ type: "text", text: `copy of ${HOME}/.opencode/plan, not a rule` }] },
  ],
})
runRegister(PROJECT)
const hook = captured[0]
if (!hook) throw new Error("registerPlanPath no registró el hook context")
const ev: any = event()
Effect.runSync(hook(ev))
check("system: el texto del modo Plan nombra las dos carpetas", ev.system[0].text === bothText(PROJECT, HOME), ev.system[0])
check("system: el resto de partes no cambia", ev.system[1].text === "Other rules.")
check(
  "mensaje system: el texto también cambia",
  ev.messages[0].content[0].text === bothText(PROJECT, HOME),
  ev.messages[0],
)
check("mensaje de usuario: no se reescribe", ev.messages[1].content[0].text === `copy of ${HOME}/.opencode/plan, not a rule`)
const ev2: any = event()
Effect.runSync(hook(ev2))
check("la reescritura es determinista (misma salida en cada petición)", ev2.system[0].text === bothText(PROJECT, HOME))

console.log("config")
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)
check("plan.projectDir por defecto es true", apexConfigSchema.parse({}).plan.projectDir === true)
check("plan.projectDir acepta false", apexConfigSchema.parse({ plan: { projectDir: false } }).plan.projectDir === false)

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

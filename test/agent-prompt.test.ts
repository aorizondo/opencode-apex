/**
 * Prompts de los agentes de apex (`agents.<id>`): precedencia prompt → promptAppend, esquema de la
 * config, huella que rota con el prompt efectivo, y la escritura real del agente con un contexto falso.
 * Sin modelos, sin servidor: el editor del agente es un objeto plano.
 * Ejecutar: bun test/agent-prompt.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"

const TMP = mkdtempSync(join(tmpdir(), "apex-agent-prompt-"))
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const { composeAgentPrompt } = await import(`${APEX}/core/agent-prompt.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)
const LIB = await import(`${APEX}/core/learn-librarian.ts`)
const ADV = await import(`${APEX}/core/advisor-agent.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

/** Contexto mínimo de Plugin.Context: `agent.transform` ejecuta el callback con un editor plano. */
function fakeAgentContext() {
  const agents: Record<string, Record<string, unknown>> = {}
  const editor = {
    update(id: string, fn: (agent: Record<string, unknown>) => void) {
      const agent = (agents[id] ??= {})
      fn(agent)
    },
    get(id: string) {
      return agents[id]
    },
  }
  const ctx = {
    agent: {
      transform: (fn: (editor: unknown) => void) => Effect.sync(() => fn(editor)),
    },
  }
  return { ctx, agents }
}

// ===========================================================================
console.log("\n## composeAgentPrompt: precedencia")

check("sin opciones: el prompt por defecto", composeAgentPrompt("BASE") === "BASE")
check("prompt reemplaza al por defecto", composeAgentPrompt("BASE", { prompt: "MINE" }) === "MINE")
check("prompt vacío o de espacios no cuenta", composeAgentPrompt("BASE", { prompt: "   " }) === "BASE")
check("promptAppend va al final, con línea en blanco", composeAgentPrompt("BASE", { promptAppend: "EXTRA" }) === "BASE\n\nEXTRA")
check(
  "prompt + promptAppend: reemplazo y después la cola",
  composeAgentPrompt("BASE", { prompt: "MINE", promptAppend: "EXTRA" }) === "MINE\n\nEXTRA",
)
check("promptAppend vacío no añade nada", composeAgentPrompt("BASE", { promptAppend: "  " }) === "BASE")

// ===========================================================================
console.log("\n## config: agents.<id> en el esquema")

const parsed = apexConfigSchema.parse({ agents: { "apex-librarian": { prompt: "P", promptAppend: "A", bogus: 1 } } })
check("agents se acepta con prompt y promptAppend", parsed.agents["apex-librarian"].prompt === "P" && parsed.agents["apex-librarian"].promptAppend === "A")
check("una clave desconocida dentro de agents.<id> se descarta", !("bogus" in parsed.agents["apex-librarian"]))
check("agents por defecto es {}", Object.keys(apexConfigSchema.parse({}).agents).length === 0)

// ===========================================================================
console.log("\n## bibliotecario: prompt por defecto y huella")

const librarianBase = LIB.librarianSystemPrompt({ wikiDir: TMP })
check("ya no dice «Memory tools of other kinds: never»", !librarianBase.includes("Memory tools of other kinds"))
check("sigue diciendo «Only the tools listed here»", librarianBase.includes("Only the tools listed here."))

const fpDefault = (LIB.recordLibrarianPrompt(librarianBase), LIB.librarianPromptFingerprint())
LIB.recordLibrarianPrompt(composeAgentPrompt(librarianBase, { promptAppend: "Extra rule." }))
const fpAppend = LIB.librarianPromptFingerprint()
check("la huella cambia cuando cambia el prompt efectivo (promptAppend)", fpDefault !== fpAppend)
LIB.recordLibrarianPrompt(librarianBase)
check("la huella vuelve al mismo valor con el mismo prompt", LIB.librarianPromptFingerprint() === fpDefault)

{
  const { ctx, agents } = fakeAgentContext()
  await Effect.runPromise(
    LIB.ensureLibrarianAgent(ctx as never, { wikiDir: TMP, prompt: "LIBRARIAN-OWN", promptAppend: "LIBRARIAN-TAIL" }) as never,
  )
  const system = agents["apex-librarian"]?.system
  check("ensureLibrarianAgent escribe prompt + promptAppend", system === "LIBRARIAN-OWN\n\nLIBRARIAN-TAIL", String(system).slice(0, 80))
  check("la huella registrada es la del prompt efectivo", LIB.librarianPromptFingerprint() === ADV.promptFingerprint("LIBRARIAN-OWN\n\nLIBRARIAN-TAIL"))
}

{
  const { ctx, agents } = fakeAgentContext()
  await Effect.runPromise(LIB.ensureLibrarianAgent(ctx as never, { wikiDir: TMP }) as never)
  const system = String(agents["apex-librarian"]?.system ?? "")
  check("sin opciones: el prompt por defecto de apex", system === LIB.librarianSystemPrompt({ wikiDir: TMP }))
}

// ===========================================================================
console.log("\n## advisor: prompt por defecto, reemplazo y cola")

const advisorBase = ADV.advisorSystemPrompt(true)
{
  const { ctx, agents } = fakeAgentContext()
  await Effect.runPromise(ADV.ensureAdvisorAgent(ctx as never, { decisive: true, prompt: "ADVISOR-OWN", promptAppend: "ADVISOR-TAIL" }) as never)
  check("ensureAdvisorAgent: prompt reemplaza y promptAppend va al final", agents["apex-advisor"]?.system === "ADVISOR-OWN\n\nADVISOR-TAIL")
}
{
  const { ctx, agents } = fakeAgentContext()
  await Effect.runPromise(ADV.ensureAdvisorAgent(ctx as never, { decisive: true, system: "CONFIG-SYSTEM", prompt: "AGENT-PROMPT" }) as never)
  check("agents.apex-advisor.prompt gana sobre advisor.system", agents["apex-advisor"]?.system === "AGENT-PROMPT", String(agents["apex-advisor"]?.system))
}
{
  const { ctx, agents } = fakeAgentContext()
  await Effect.runPromise(ADV.ensureAdvisorAgent(ctx as never, { decisive: true }) as never)
  check("sin opciones: el prompt por defecto del advisor", agents["apex-advisor"]?.system === advisorBase)
  ADV.recordAdvisorPrompt(composeAgentPrompt(advisorBase, { promptAppend: "Extra." }))
  check("huella del advisor cambia con promptAppend", ADV.advisorPromptFingerprint() !== ADV.promptFingerprint(advisorBase))
}

// ===========================================================================
console.log("\n## swarm: prompt por rol (composeRoleSystem, sin contexto)")

const SWARM = await import(`${APEX}/swarm.ts`)
const primary = { system: "ROLE", mode: "primary" }
check("primario sin opciones: rol + reglas extra", SWARM.composeRoleSystem(primary, "EXTRA", undefined) === "ROLE\n\nEXTRA")
check("prompt reemplaza al rol; las reglas extra siguen", SWARM.composeRoleSystem(primary, "EXTRA", { prompt: "OWN" }) === "OWN\n\nEXTRA")
check(
  "promptAppend va después de swarm.house (las reglas extra)",
  SWARM.composeRoleSystem(primary, "HOUSE", { promptAppend: "TAIL" }) === "ROLE\n\nHOUSE\n\nTAIL",
)
check(
  "subagente: sin reglas extra, solo promptAppend al final",
  SWARM.composeRoleSystem({ system: "SUB", mode: "subagent" }, "HOUSE", { promptAppend: "TAIL" }) === "SUB\n\nTAIL",
)

console.log(`\n${passed} ✓ ${failed} ✗`)
process.exit(failed > 0 ? 1 : 0)

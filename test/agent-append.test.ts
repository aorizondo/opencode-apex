/**
 * Texto de cola de los agentes de apex (core/agent-append.ts): `promptAppend` y `swarm.house` (build y
 * plan) se añaden al FINAL del system desde el hook `context`, también sobre un `system` nativo; el texto
 * es estable entre peticiones; la huella de los agentes ocultos incluye la cola; el esquema de
 * `agents.<id>` solo lee `promptAppend`. Contexto falso, sin servidor. Ejecutar: bun test/agent-append.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"

const TMP = mkdtempSync(join(tmpdir(), "apex-agent-append-"))
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const APPEND = await import(`${APEX}/core/agent-append.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)
const LIB = await import(`${APEX}/core/learn-librarian.ts`)
const ADV = await import(`${APEX}/core/advisor-agent.ts`)
const HIDDEN = await import(`${APEX}/core/hidden-agent.ts`)
const SWARM = await import(`${APEX}/swarm.ts`)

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

/** Contexto que captura los hooks `context`/`compaction`/`generate` de `session.hook`. */
function fakeSessionContext() {
  const hooks: Record<string, (event: unknown) => Effect.Effect<void>> = {}
  const ctx = {
    session: {
      hook: (name: string, fn: (event: unknown) => Effect.Effect<void>) =>
        Effect.sync(() => {
          hooks[name] = fn
        }),
    },
  }
  return { ctx, hooks }
}

/** Evento del hook `context` con un system nativo (una parte de texto) y la parte de instrucciones. */
const eventFor = (agent: string, system: string[] = ["NATIVE SYSTEM", "INSTRUCTIONS"]) => ({
  agent,
  system: system.map((text) => ({ type: "text", text })),
  tools: {},
})

const lastText = (event: { system: { text: string }[] }) => event.system.at(-1)?.text

// ===========================================================================
console.log("\n## texto de cola por agente: build y plan reciben swarm.house")

{
  const texts = APPEND.agentAppends({}, "HOUSE")
  check("house va a build", texts.build === "HOUSE")
  check("house va a plan", texts.plan === "HOUSE")
  check("house NO va a explore ni a los subagentes", texts.explore === undefined && texts.researcher === undefined)
  check("sin house y sin promptAppend: nada", Object.keys(APPEND.agentAppends({}, undefined)).length === 0)
  const both = APPEND.agentAppends({ build: { promptAppend: "TAIL" } }, "HOUSE")
  check("house y promptAppend: house primero, luego la cola", both.build === "HOUSE\n\nTAIL", both.build)
  const other = APPEND.agentAppends({ "apex-librarian": { promptAppend: "WIKI" } }, "HOUSE")
  check("promptAppend de otro agente: solo a ese agente", other["apex-librarian"] === "WIKI" && other.build === "HOUSE" && other.explore === undefined)
}

// ===========================================================================
console.log("\n## hook context: la cola va al final, también sobre un system nativo")

APPEND.setAgentAppends({ build: "HOUSE-TEXT", "apex-advisor": "ADVISOR-TAIL" })
{
  const { ctx, hooks } = fakeSessionContext()
  await Effect.runPromise(APPEND.registerAgentAppend(ctx as never) as never)
  check("registra context, compaction y generate", ["context", "compaction", "generate"].every((name) => typeof hooks[name] === "function"))

  const build = eventFor("build")
  Effect.runSync(hooks.context!(build))
  check("build: la cola es la última parte del system", lastText(build as never) === "HOUSE-TEXT")
  check("build: el system nativo y las instrucciones siguen delante", build.system.length === 3 && build.system[0]!.text === "NATIVE SYSTEM")

  const replaced = eventFor("build", ["REPLACED BY THE USER"])
  Effect.runSync(hooks.context!(replaced))
  check("un system nativo que reemplaza el de apex conserva la cola", replaced.system.length === 2 && lastText(replaced as never) === "HOUSE-TEXT")

  const a = eventFor("build")
  const b = eventFor("build")
  Effect.runSync(hooks.context!(a))
  Effect.runSync(hooks.generate!(b))
  check("texto estable entre peticiones y hooks (byte a byte)", lastText(a as never) === lastText(b as never) && lastText(a as never) === "HOUSE-TEXT")

  const explore = eventFor("explore")
  Effect.runSync(hooks.context!(explore))
  check("otro agente sin cola: system intacto", explore.system.length === 2)

  const advisor = eventFor("apex-advisor")
  Effect.runSync(hooks.context!(advisor))
  check("apex-advisor: su promptAppend al final", lastText(advisor as never) === "ADVISOR-TAIL")
}

// ===========================================================================
console.log("\n## huella: el efectivo incluye la cola")

{
  APPEND.setAgentAppends({ "apex-librarian": "LIB-TAIL" })
  check("effectivePrompt añade la cola con una línea en blanco", APPEND.effectivePrompt("apex-librarian", "BASE") === "BASE\n\nLIB-TAIL")
  check("effectivePrompt sin cola: el system tal cual", APPEND.effectivePrompt("apex-advisor", "BASE") === "BASE")

  // Huella del bibliotecario: el sistema nativo más la cola; cambiar la cola rota la sesión.
  const fakeHost = (system: string, listed: unknown[] = [{ providerID: "acp", id: "haiku", cost: { input: 1, output: 5 } }]) => {
    const agents: Record<string, Record<string, unknown>> = {}
    return {
      agents,
      agent: {
        get: () => Effect.succeed({ location: {}, data: { system, model: undefined } }),
        transform: (fn: (editor: unknown) => void) =>
          Effect.sync(() =>
            fn({
              update(id: string, update: (agent: Record<string, unknown>) => void) {
                update((agents[id] ??= {}))
              },
              get: (id: string) => agents[id],
              list: () => [],
              default: () => undefined,
              remove: () => undefined,
            }),
          ),
        reload: () => Effect.void,
      },
      model: { list: () => Effect.succeed({ data: listed }) },
      tool: { list: () => Effect.succeed([]) },
    }
  }
  const host = fakeHost("NATIVE-L")
  await Effect.runPromise(LIB.ensureLibrarianAgent(host as never, { wikiDir: join(TMP, "wiki") }) as never)
  await HIDDEN.reconcileToolset(host as never, "apex-librarian")
  check("huella del bibliotecario = nativo + cola", LIB.librarianPromptFingerprint() === ADV.promptFingerprint("NATIVE-L\n\nLIB-TAIL"))

  APPEND.setAgentAppends({ "apex-librarian": "LIB-TAIL-EDITED" })
  const host2 = fakeHost("NATIVE-L")
  await HIDDEN.reconcileToolset(host2 as never, "apex-librarian")
  check("editar la cola cambia la huella (rota la sesión)", LIB.librarianPromptFingerprint() === ADV.promptFingerprint("NATIVE-L\n\nLIB-TAIL-EDITED"))

  APPEND.setAgentAppends({})
  const host3 = fakeHost("NATIVE-L")
  await HIDDEN.reconcileToolset(host3 as never, "apex-librarian")
  check("sin cola: la huella es la del system", LIB.librarianPromptFingerprint() === ADV.promptFingerprint("NATIVE-L"))
}

// ===========================================================================
console.log("\n## esquema: agents.<id> solo lee promptAppend")

{
  const parsed = apexConfigSchema.parse({ agents: { "apex-librarian": { promptAppend: "A", bogus: 1 } } })
  check("promptAppend se acepta", parsed.agents["apex-librarian"].promptAppend === "A")
  check("una clave desconocida se descarta", !("bogus" in parsed.agents["apex-librarian"]))
  check("agents por defecto es {}", Object.keys(apexConfigSchema.parse({}).agents).length === 0)
}

// ===========================================================================
console.log("\n## swarm: reglas de herramientas en el prompt, house fuera")

{
  const primary = { system: "ROLE", mode: "primary" }
  check("primario: rol + reglas extra", SWARM.composeRoleSystem(primary, "EXTRA") === "ROLE\n\nEXTRA")
  check("primario sin reglas extra: solo el rol", SWARM.composeRoleSystem(primary, "") === "ROLE")
  check("subagente: nunca reglas extra", SWARM.composeRoleSystem({ system: "SUB", mode: "subagent" }, "EXTRA") === "SUB")
}

console.log(`\n${passed} ✓ ${failed} ✗`)
process.exit(failed > 0 ? 1 : 0)

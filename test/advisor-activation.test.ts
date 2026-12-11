/**
 * `core/advisor-session.ts` — actividad del árbol con cursor y cambio de modelo del advisor.
 * Contexto de OpenCode falso y registro en un directorio temporal (inyectables).
 */

import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const { Effect } = await import("effect")
const SESSION = await import(`${APEX}/core/advisor-session.ts`)
const FAILOVER = await import(`${APEX}/core/advisor-failover.ts`)
const REGISTRY = await import(`${APEX}/core/registry.ts`)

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

const dir = mkdtempSync(join(tmpdir(), "apex-activation-"))

interface Msg {
  id: string
  type: string
  text?: string
  content?: unknown[]
}

function ctxWith(messages: Msg[], switches: unknown[] = [], failSwitch = false) {
  return {
    agent: { get: () => Effect.fail(new Error("no agent in this stub")) },
    session: {
      context: () => Effect.succeed(messages),
      switchModel: (input: unknown) => {
        switches.push(input)
        return failSwitch ? Effect.fail(new Error("sin modelo")) : Effect.succeed(undefined)
      },
    },
  } as never
}

const userMsg = (id: string, text: string): Msg => ({ id, type: "user", text })
const agentMsg = (id: string, text: string): Msg => ({ id, type: "assistant", content: [{ type: "text", text }] })

try {
  // =========================================================================
  console.log("\n## Actividad: cursor en el registro")

  const rootID = "ses_act"
  const first = [userMsg("m1", "arregla el puerto 8080"), agentMsg("m2", "Hecho.")]
  const text1 = await SESSION.takeRootActivityIn(ctxWith(first), rootID, 5000, undefined, dir)
  check("primera vez: entra la actividad", text1.includes("[user] arregla el puerto 8080") && text1.includes("[agent] Hecho."))
  check("primera vez: el cursor queda en el último mensaje", REGISTRY.readRecord(rootID, dir).advisor?.cursor === "m2")

  const text2 = await SESSION.takeRootActivityIn(ctxWith(first), rootID, 5000, undefined, dir)
  check("sin nada nuevo: «(no new activity)»", text2 === "(no new activity)")

  const grown = [...first, userMsg("m3", "ahora el 8081")]
  const text3 = await SESSION.takeRootActivityIn(ctxWith(grown), rootID, 5000, undefined, dir)
  check("lo nuevo y solo lo nuevo", text3.includes("ahora el 8081") && !text3.includes("arregla el puerto"))
  check("cursor avanza al nuevo", REGISTRY.readRecord(rootID, dir).advisor?.cursor === "m3")

  // =========================================================================
  console.log("\n## Actividad: peek no guarda; presupuesto; redact")

  const peekRoot = "ses_peek"
  const peek = await SESSION.peekRootActivity(ctxWith(first), peekRoot, 5000, undefined, dir)
  check("peek: ve el bloque y el cursor propuesto", peek.text.includes("arregla") && peek.cursor === "m2")
  check("peek: no guarda el cursor", REGISTRY.readRecord(peekRoot, dir).advisor === undefined)

  SESSION.saveActivityCursor(peekRoot, peek.cursor, dir)
  check("saveActivityCursor guarda", REGISTRY.readRecord(peekRoot, dir).advisor?.cursor === "m2")
  SESSION.saveActivityCursor(peekRoot, undefined, dir)
  check("saveActivityCursor sin cursor no toca nada", REGISTRY.readRecord(peekRoot, dir).advisor?.cursor === "m2")

  const budgetRoot = "ses_budget"
  const many = Array.from({ length: 6 }, (_, i) => userMsg(`b${i}`, `mensaje ${i} ${"x".repeat(60)}`))
  const small = await SESSION.takeRootActivityIn(ctxWith(many), budgetRoot, 150, undefined, dir)
  check("presupuesto sin cursor: no pasa del tope y se queda con lo más reciente", small.length <= 400 && small.includes("mensaje 5") && !small.includes("mensaje 0"), small.slice(0, 120))

  const redacted = await SESSION.takeRootActivityIn(
    ctxWith([userMsg("r1", "clave secreta-123")]),
    "ses_redact",
    5000,
    (text: string) => text.replaceAll("secreta-123", "[REDACTED]"),
    dir,
  )
  check("el redact se aplica antes de salir", redacted.includes("[REDACTED]") && !redacted.includes("secreta-123"))

  const failing = await SESSION.takeRootActivityIn(
    { session: { context: () => Effect.fail(new Error("x")) } } as never,
    "ses_err",
    5000,
    undefined,
    dir,
  )
  check("error al leer la sesión: sin actividad, sin cursor", failing === "(no new activity)" && REGISTRY.readRecord("ses_err", dir).advisor === undefined)

  // =========================================================================
  console.log("\n## Modelo de la sesión advisor")

  const switches: { sessionID: string; model: { providerID: string; id: string } }[] = []
  const applied = new Map<string, string>()
  const ctx = ctxWith([], switches as unknown[])

  check("sin especificación: no toca nada", (await SESSION.applyAdvisorModel(ctx, "adv_1", undefined, applied)) === false && switches.length === 0)
  check("sin barra: no toca nada", (await SESSION.applyAdvisorModel(ctx, "adv_1", "sinbarra", applied)) === false && switches.length === 0)
  check("modelo vacío tras la barra: no toca nada", (await SESSION.applyAdvisorModel(ctx, "adv_1", "opencode/", applied)) === false)

  const ok1 = await SESSION.applyAdvisorModel(ctx, "adv_1", "opencode/big-pickle", applied)
  check("primera vez: cambia el modelo", ok1 === true && switches.length === 1)
  check("el cambio lleva proveedor y modelo", switches[0]?.sessionID === "adv_1" && switches[0]?.model.providerID === "opencode" && switches[0]?.model.id === "big-pickle")
  check("modelo en uso anotado", FAILOVER.advisorModelInUse() === "opencode/big-pickle")
  check("el mismo modelo no se vuelve a pedir", (await SESSION.applyAdvisorModel(ctx, "adv_1", "opencode/big-pickle", applied)) === true && switches.length === 1)

  await SESSION.applyAdvisorModel(ctx, "adv_1", "otro/modelo", applied)
  check("otro modelo: se vuelve a cambiar", switches.length === 2 && applied.get("adv_1") === "otro/modelo")

  const failApplied = new Map<string, string>()
  const failSwitches: unknown[] = []
  const failCtx = ctxWith([], failSwitches, true)
  const failed1 = await SESSION.applyAdvisorModel(failCtx, "adv_2", "opencode/x", failApplied)
  check("fallo de switchModel: false y no se recuerda", failed1 === false && failApplied.get("adv_2") === undefined)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
// Caché del advisor: clave = agente + acción + recursos normalizados; los procesos solo en kill.
{
  const { generateCacheKey } = await import(`${APEX}/advisor.ts`)
  const same = generateCacheKey("build", "shell", ["ls -la"], "")
  check("caché: recursos con espacios sobrantes → misma clave", same === generateCacheKey("build", "shell", ["ls -la", "ls -la "], ""))
  check("caché: otro agente → otra clave", same !== generateCacheKey("plan", "shell", ["ls -la"], ""))
  check("caché: orden de los recursos no cambia la clave", generateCacheKey("build", "shell", ["a", "b"], "") === generateCacheKey("build", "shell", ["b", "a"], ""))
  check("caché: sin procesos, la clave no depende de la conversación", same === generateCacheKey("build", "shell", ["ls -la"]))
  const kill = generateCacheKey("build", "shell", ["kill 1234"], "PID 1234 · user")
  check("caché: kill con otro proceso afectado → otra clave", kill !== generateCacheKey("build", "shell", ["kill 1234"], "PID 1234 · other"))
  const rootA = generateCacheKey("build", "shell", ["ls -la"], "", "ses_a")
  check("cache: other root session → other key (a chat allow is not reused elsewhere)", rootA !== generateCacheKey("build", "shell", ["ls -la"], "", "ses_b"), rootA)
  check("cache: same root session → same key", rootA === generateCacheKey("build", "shell", ["ls -la"], "", "ses_a"))
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

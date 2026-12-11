/**
 * Agentes ocultos de apex: el hook resuelve sus `ask` (allowlist → allow, resto → deny; un allow
 * no se toca), el modo de herramientas sale del modelo EFECTIVO (zen-safe solo con un modelo gratis
 * de OpenCode Zen), las reglas zen-safe no deniegan ninguna nativa, y la huella sigue al prompt efectivo.
 * Sin modelos, sin servidor: contexto falso. Ejecutar: bun test/hidden-agent.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"

const TMP = mkdtempSync(join(tmpdir(), "apex-hidden-agent-"))
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
// Los ensure y el hook necesitan un Scope (el del plugin en producción): aquí, uno efímero.
const runIn = (effect: unknown): Promise<unknown> => Effect.runPromise(Effect.scoped(effect as never) as never)

const HIDDEN = await import(`${APEX}/core/hidden-agent.ts`)
const NATIVE = await import(`${APEX}/core/native-tools.ts`)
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

interface FakeOptions {
  readonly agent?: { system?: string; model?: { providerID: string; id: string } }
  readonly listed?: readonly unknown[]
  readonly tools?: readonly string[]
}

/** Contexto mínimo: agente (get/transform/reload), catálogo, herramientas y el hook de permisos. */
function fakeHostContext(options: FakeOptions = {}) {
  const calls = { transform: 0, reload: 0 }
  const agents: Record<string, Record<string, unknown>> = {}
  const hooks: ((event: unknown) => Effect.Effect<void>)[] = []
  const editor = {
    update(id: string, fn: (agent: Record<string, unknown>) => void) {
      fn((agents[id] ??= {}))
    },
    get(id: string) {
      return agents[id]
    },
    list: () => [],
    default: () => undefined,
    remove: () => undefined,
  }
  const ctx = {
    agent: {
      get: () => Effect.succeed({ location: {}, data: { ...(options.agent ?? {}) } }),
      transform: (fn: (editor: unknown) => void) =>
        Effect.sync(() => {
          calls.transform++
          fn(editor)
        }),
      reload: () =>
        Effect.sync(() => {
          calls.reload++
        }),
    },
    model: { list: () => Effect.succeed({ data: options.listed ?? [] }) },
    tool: { list: () => Effect.succeed((options.tools ?? []).map((id) => ({ id }))) },
    permission: {
      hook: (_name: string, fn: (event: unknown) => Effect.Effect<void>) =>
        Effect.sync(() => {
          hooks.push(fn)
        }),
    },
  }
  return { ctx, calls, agents, hooks }
}

const wiki = { wikiDir: join(TMP, "wiki") }
const inside = join(TMP, "wiki", "entities", "User.md")
const outside = "/etc/passwd"

// ===========================================================================
console.log("\n## hook: asks de agentes ocultos")

{
  const { ctx, hooks } = fakeHostContext()
  await runIn(LIB.ensureLibrarianAgent(ctx as never, { wikiDir: wiki.wikiDir }) as never)
  await runIn(ADV.ensureAdvisorAgent(ctx as never, { decisive: true }) as never)
  await runIn(HIDDEN.registerHiddenAgentAsks(ctx as never) as never)
  const hook = hooks[0]!
  const run = (event: Record<string, unknown>) => {
    Effect.runSync(hook(event))
    return event
  }

  const readInside = run({ agent: "apex-librarian", action: "read", resources: [inside], effect: "ask" })
  check("librarian: read dentro de la wiki (ask) → allow", readInside.effect === "allow")

  const readOutside = run({ agent: "apex-librarian", action: "read", resources: [outside], effect: "ask" })
  check("librarian: read fuera de la wiki (ask) → deny", readOutside.effect === "deny")

  const shell = run({ agent: "apex-librarian", action: "shell", resources: ["ls"], effect: "ask" })
  check("librarian: shell (ask, no está en su allowlist) → deny", shell.effect === "deny")

  const stage = run({ agent: "apex-librarian", action: LIB.LIBRARIAN_STAGE_TOOL, resources: ["*"], effect: "ask" })
  check("librarian: su herramienta de decisión (ask) → allow", stage.effect === "allow")

  const advisorDecide = run({ agent: "apex-advisor", action: ADV.ADVISOR_TOOL_NAME, resources: ["*"], effect: "ask" })
  check("advisor: apex_advisor_decide (ask) → allow", advisorDecide.effect === "allow")

  const advisorShell = run({ agent: "apex-advisor", action: "shell", resources: ["rm -rf x"], effect: "ask" })
  check("advisor: shell (ask) → deny", advisorShell.effect === "deny")

  const allowLeft = run({ agent: "apex-librarian", action: "shell", resources: ["ls"], effect: "allow" })
  check("un allow (de apex o del usuario) no se toca", allowLeft.effect === "allow")

  const denyLeft = run({ agent: "apex-advisor", action: "read", resources: [inside], effect: "deny" })
  check("un deny no se toca", denyLeft.effect === "deny")

  const build = run({ agent: "build", action: "shell", resources: ["ls"], effect: "ask" })
  check("un agente que no es oculto de apex: ask intacto", build.effect === "ask")

  const noAgent = run({ action: "shell", resources: ["ls"], effect: "ask" })
  check("evento sin agente: ask intacto", noAgent.effect === "ask")
}

// ===========================================================================
console.log("\n## decisión pura")

{
  const allow = [{ action: "read", resource: (r: string) => r.startsWith("/w/") }, { action: "execute" }]
  check("sin recursos y con predicado → deny", HIDDEN.decideHiddenAsk(allow, "read", []).effect === "deny")
  check("todos los recursos cumplen → allow", HIDDEN.decideHiddenAsk(allow, "read", ["/w/a", "/w/b"]).effect === "allow")
  check("uno no cumple → deny", HIDDEN.decideHiddenAsk(allow, "read", ["/w/a", "/x"]).effect === "deny")
  check("acción sin predicado → allow", HIDDEN.decideHiddenAsk(allow, "execute", []).effect === "allow")
}

// ===========================================================================
console.log("\n## modo de herramientas: modelo efectivo")

const zenFree = [{ providerID: "opencode", id: "big-pickle", cost: { input: 0, output: 0 } }]
check("modelo gratis de Zen → zen-safe", HIDDEN.toolsetModeFor({ providerID: "opencode", id: "big-pickle" }, zenFree) === "zen-safe")
check(
  "modelo acp de pago → strip",
  HIDDEN.toolsetModeFor({ providerID: "acp", id: "haiku" }, [{ providerID: "acp", id: "haiku", cost: { input: 1, output: 5 } }]) === "strip",
)
check(
  "modelo acp sin coste cero → strip (solo Zen cuenta)",
  HIDDEN.toolsetModeFor({ providerID: "acp", id: "haiku" }, [{ providerID: "acp", id: "haiku", cost: { input: 0, output: 0 } }]) === "strip",
)
check("Zen sin precio conocido → strip", HIDDEN.toolsetModeFor({ providerID: "opencode", id: "x" }, [{ providerID: "opencode", id: "x" }]) === "strip")
check("sin modelo efectivo → strip", HIDDEN.toolsetModeFor(undefined, zenFree) === "strip")
check("modelo fuera del catálogo → strip", HIDDEN.toolsetModeFor({ providerID: "opencode", id: "gone" }, zenFree) === "strip")

// ===========================================================================
console.log("\n## reglas zen-safe: ninguna nativa denegada")

for (const [name, rules] of [
  ["bibliotecario", LIB.librarianPermissions(wiki, "zen-safe")],
  ["advisor", ADV.advisorPermissions("zen-safe")],
] as const) {
  const native = new Set<string>(NATIVE.NATIVE_TOOLS)
  const deniedNative = rules.filter((rule: { action: string; effect: string }) => rule.effect === "deny" && native.has(rule.action))
  check(`${name} zen-safe: ninguna nativa con deny`, deniedNative.length === 0, deniedNative.map((r: { action: string }) => r.action).join(","))
  const asked = new Set(rules.filter((rule: { effect: string }) => rule.effect === "ask").map((rule: { action: string }) => rule.action))
  check(`${name} zen-safe: cada nativa es ask`, NATIVE.NATIVE_TOOLS.every((tool: string) => asked.has(tool)))
  check(`${name} zen-safe: la base sigue siendo * deny primero`, rules[0].action === "*" && rules[0].effect === "deny")
}
check("strip no pone asks", LIB.librarianPermissions(wiki, "strip").every((rule: { effect: string }) => rule.effect !== "ask"))
check("advisor strip no pone asks", ADV.advisorPermissions("strip").every((rule: { effect: string }) => rule.effect !== "ask"))

// ===========================================================================
console.log("\n## deriva de la lista nativa")

check("constante sin duplicados", new Set(NATIVE.NATIVE_TOOLS).size === NATIVE.NATIVE_TOOLS.length)
check("la lista de OpenCode 2.4.5 cabe completa", NATIVE.nativeDrift([...NATIVE.NATIVE_TOOLS]).missingFromOpenCode.length === 0)
check("una nativa que OpenCode ya no lista se marca", NATIVE.nativeDrift(NATIVE.NATIVE_TOOLS.slice(1)).missingFromOpenCode.length === 1)

// ===========================================================================
console.log("\n## sync: modo y huella según el agente efectivo")

{
  // Huella: el prompt efectivo (merge nativo) manda; un cambio de system rota la huella.
  const first = fakeHostContext({ agent: { system: "NATIVE-LIBRARIAN" }, tools: NATIVE.NATIVE_TOOLS })
  await runIn(LIB.ensureLibrarianAgent(first.ctx as never, { wikiDir: wiki.wikiDir }) as never)
  await runIn(HIDDEN.syncHiddenAgent(first.ctx as never, "apex-librarian") as never)
  check("huella = prompt EFECTIVO (system nativo)", LIB.librarianPromptFingerprint() === ADV.promptFingerprint("NATIVE-LIBRARIAN"))

  const edited = fakeHostContext({ agent: { system: "NATIVE-LIBRARIAN-EDITED" } })
  await runIn(HIDDEN.syncHiddenAgent(edited.ctx as never, "apex-librarian") as never)
  check("una edición nativa cambia la huella (y así rota la sesión)", LIB.librarianPromptFingerprint() === ADV.promptFingerprint("NATIVE-LIBRARIAN-EDITED"))

  const noNative = fakeHostContext({ agent: {} })
  await runIn(HIDDEN.syncHiddenAgent(noNative.ctx as never, "apex-librarian") as never)
  check("sin system nativo, la huella sigue la de apex (no cambia)", LIB.librarianPromptFingerprint() === ADV.promptFingerprint("NATIVE-LIBRARIAN-EDITED"))
}

{
  // Modo: strip por defecto; un modelo gratis de Zen lo cambia a zen-safe (un reload) y repetir no recarga.
  const zen = fakeHostContext({
    agent: { model: { providerID: "opencode", id: "big-pickle" } },
    listed: zenFree,
    tools: NATIVE.NATIVE_TOOLS,
  })
  await runIn(ADV.ensureAdvisorAgent(zen.ctx as never, { decisive: true }) as never)
  await runIn(HIDDEN.syncHiddenAgent(zen.ctx as never, "apex-advisor") as never)
  check("modelo Zen gratis → modo zen-safe", HIDDEN.currentToolsetMode("apex-advisor") === "zen-safe")
  check("el cambio de modo llama a reload una vez", zen.calls.reload === 1, `reload=${zen.calls.reload}`)
  const rules = zen.agents["apex-advisor"]?.permissions as { action: string; effect: string }[] | undefined
  check("los permisos del agente pasan a zen-safe", rules?.some((rule) => rule.effect === "ask" && rule.action === "read") === true)
  await runIn(HIDDEN.syncHiddenAgent(zen.ctx as never, "apex-advisor") as never)
  check("sin cambio de modo: sin reload", zen.calls.reload === 1)
}

{
  // Un modelo acp de pago vuelve a strip (un reload más).
  const acp = fakeHostContext({
    agent: { model: { providerID: "acp", id: "haiku" } },
    listed: [{ providerID: "acp", id: "haiku", cost: { input: 1, output: 5 } }],
  })
  await runIn(HIDDEN.syncHiddenAgent(acp.ctx as never, "apex-advisor") as never)
  check("modelo acp de pago → vuelve a strip", HIDDEN.currentToolsetMode("apex-advisor") === "strip")
  check("la vuelta a strip llama a reload", acp.calls.reload === 1)
}

console.log(`\n${passed} ✓ ${failed} ✗`)
process.exit(failed > 0 ? 1 : 0)

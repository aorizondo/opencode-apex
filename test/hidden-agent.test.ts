/**
 * Agentes ocultos de apex: el hook resuelve sus `ask` (allowlist → allow, resto → deny, forzado → deny;
 * un allow no se toca); el modo de herramientas sigue al modelo de cada sesión (el advisor antes de
 * `switchModel`; el bibliotecario, el de su agente); dos instancias recargan una vez; la ruta con caché
 * no lee el agente; la huella sigue al prompt efectivo. Contexto falso, sin servidor.
 * Ejecutar: bun test/hidden-agent.test.ts
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"

const TMP = mkdtempSync(join(tmpdir(), "apex-hidden-agent-"))
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const HIDDEN = await import(`${APEX}/core/hidden-agent.ts`)
const NATIVE = await import(`${APEX}/core/native-tools.ts`)
const LIB = await import(`${APEX}/core/learn-librarian.ts`)
const ADV = await import(`${APEX}/core/advisor-agent.ts`)
const SESSION = await import(`${APEX}/core/advisor-session.ts`)
const FORCED = await import(`${APEX}/core/forced-ask.ts`)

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

const FREE = { providerID: "opencode", id: "big-pickle" }
const PAID = { providerID: "acp", id: "haiku" }
const LISTED = [
  { providerID: "opencode", id: "big-pickle", cost: { input: 0, output: 0 } },
  { providerID: "acp", id: "haiku", cost: { input: 1, output: 5 } },
]

interface FakeOptions {
  readonly agent?: { system?: string; model?: { providerID: string; id: string } }
  listed?: readonly unknown[]
  readonly tools?: readonly string[]
}

/** Contexto mínimo del host: agente (get/transform/reload), catálogo, herramientas, sesión y hook. */
function fakeHostContext(options: FakeOptions = {}) {
  const calls = { transform: 0, reload: 0, get: 0, list: 0, switches: [] as { model: unknown; mode: string }[] }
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
      get: () =>
        Effect.sync(() => {
          calls.get++
          return { location: {}, data: { ...(options.agent ?? {}) } }
        }),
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
    model: {
      list: () =>
        Effect.sync(() => {
          calls.list++
          return { data: options.listed ?? [] }
        }),
    },
    tool: { list: () => Effect.succeed((options.tools ?? []).map((id) => ({ id }))) },
    session: {
      switchModel: (input: { model: unknown }) =>
        Effect.sync(() => {
          calls.switches.push({ model: input.model, mode: HIDDEN.currentToolsetMode("apex-advisor") })
        }),
    },
    permission: {
      hook: (_name: string, fn: (event: unknown) => Effect.Effect<void>) =>
        Effect.sync(() => {
          hooks.push(fn)
        }),
    },
  }
  const setListed = (listed: readonly unknown[]) => {
    options.listed = listed
  }
  return { ctx, calls, agents, hooks, setListed }
}

const wiki = { wikiDir: join(TMP, "wiki") }
const inside = join(TMP, "wiki", "entities", "User.md")
const outside = "/etc/passwd"

// ===========================================================================
console.log("\n## hook: asks de agentes ocultos")

{
  const { ctx, hooks } = fakeHostContext({ agent: { system: "APEX" } })
  await Effect.runPromise(LIB.ensureLibrarianAgent(ctx as never, { wikiDir: wiki.wikiDir }) as never)
  await Effect.runPromise(ADV.ensureAdvisorAgent(ctx as never, { decisive: true }) as never)
  await Effect.runPromise(HIDDEN.registerHiddenAgentAsks(ctx as never) as never)
  const hook = hooks[0]!
  const run = (event: Record<string, unknown>) => {
    Effect.runSync(hook(event))
    return event
  }

  check("librarian: read dentro de la wiki (ask) → allow", run({ agent: "apex-librarian", action: "read", resources: [inside], effect: "ask" }).effect === "allow")
  check("librarian: read fuera de la wiki (ask) → deny", run({ agent: "apex-librarian", action: "read", resources: [outside], effect: "ask" }).effect === "deny")
  check("librarian: shell (ask) → deny", run({ agent: "apex-librarian", action: "shell", resources: ["ls"], effect: "ask" }).effect === "deny")
  check("librarian: su herramienta de decisión (ask) → allow", run({ agent: "apex-librarian", action: LIB.LIBRARIAN_STAGE_TOOL, resources: ["*"], effect: "ask" }).effect === "allow")
  check("advisor: apex_advisor_decide (ask) → allow", run({ agent: "apex-advisor", action: ADV.ADVISOR_TOOL_NAME, resources: ["*"], effect: "ask" }).effect === "allow")
  check("advisor: shell (ask) → deny", run({ agent: "apex-advisor", action: "shell", resources: ["rm -rf x"], effect: "ask" }).effect === "deny")
  check("un allow no se toca", run({ agent: "apex-librarian", action: "shell", resources: ["ls"], effect: "allow" }).effect === "allow")
  check("un deny no se toca", run({ agent: "apex-advisor", action: "read", resources: [inside], effect: "deny" }).effect === "deny")
  check("otro agente (no oculto de apex): ask intacto", run({ agent: "build", action: "shell", resources: ["ls"], effect: "ask" }).effect === "ask")
  check("evento sin agente: ask intacto", run({ action: "shell", resources: ["ls"], effect: "ask" }).effect === "ask")

  // Un ask forzado por una regla del guard nunca se vuelve allow, ni siquiera si la allowlist lo cubriría.
  const forcedRead = { agent: "apex-advisor", action: ADV.ADVISOR_TOOL_NAME, resources: ["*"], effect: "ask" }
  FORCED.markForcedAsk(forcedRead)
  check("ask forzado por el guard → deny (aunque esté en la allowlist)", run(forcedRead).effect === "deny")
  const forcedLibrarian = { agent: "apex-librarian", action: "read", resources: [inside], effect: "ask" }
  FORCED.markForcedAsk(forcedLibrarian)
  check("ask forzado del bibliotecario → deny", run(forcedLibrarian).effect === "deny")
}

// ===========================================================================
console.log("\n## decisión pura y modo por modelo")

{
  const allow = [{ action: "read", resource: (r: string) => r.startsWith("/w/") }, { action: "execute" }]
  check("sin recursos y con predicado → deny", HIDDEN.decideHiddenAsk(allow, "read", []).effect === "deny")
  check("todos los recursos cumplen → allow", HIDDEN.decideHiddenAsk(allow, "read", ["/w/a", "/w/b"]).effect === "allow")
  check("uno no cumple → deny", HIDDEN.decideHiddenAsk(allow, "read", ["/w/a", "/x"]).effect === "deny")
  check("acción sin predicado → allow", HIDDEN.decideHiddenAsk(allow, "execute", []).effect === "allow")
  check("modelo gratis de Zen → zen-safe", HIDDEN.toolsetModeFor(FREE, LISTED) === "zen-safe")
  check("modelo acp de pago → strip", HIDDEN.toolsetModeFor(PAID, LISTED) === "strip")
  check("acp con coste cero → strip (solo Zen cuenta)", HIDDEN.toolsetModeFor(PAID, [{ ...PAID, cost: { input: 0, output: 0 } }]) === "strip")
  check("Zen sin precio conocido → strip", HIDDEN.toolsetModeFor({ providerID: "opencode", id: "x" }, [{ providerID: "opencode", id: "x" }]) === "strip")
  check("sin modelo → strip", HIDDEN.toolsetModeFor(undefined, LISTED) === "strip")
  check("modelo fuera del catálogo → strip", HIDDEN.toolsetModeFor({ providerID: "opencode", id: "gone" }, LISTED) === "strip")
}

// ===========================================================================
console.log("\n## reglas zen-safe: ninguna nativa denegada")

for (const [name, rules] of [
  ["bibliotecario", LIB.librarianPermissions(wiki, "zen-safe")],
  ["advisor", ADV.advisorPermissions("zen-safe")],
] as const) {
  const native = new Set<string>(NATIVE.NATIVE_TOOLS)
  const denied = rules.filter((rule: { action: string; effect: string }) => rule.effect === "deny" && native.has(rule.action))
  check(`${name} zen-safe: ninguna nativa con deny`, denied.length === 0, denied.map((r: { action: string }) => r.action).join(","))
  const asked = new Set(rules.filter((rule: { effect: string }) => rule.effect === "ask").map((rule: { action: string }) => rule.action))
  check(`${name} zen-safe: cada nativa es ask`, NATIVE.NATIVE_TOOLS.every((tool: string) => asked.has(tool)))
  check(`${name} zen-safe: * deny primero`, rules[0].action === "*" && rules[0].effect === "deny")
}
check("bibliotecario strip sin asks", LIB.librarianPermissions(wiki, "strip").every((rule: { effect: string }) => rule.effect !== "ask"))
check("advisor strip sin asks", ADV.advisorPermissions("strip").every((rule: { effect: string }) => rule.effect !== "ask"))

// ===========================================================================
console.log("\n## deriva de la lista nativa")

check("constante sin duplicados", new Set(NATIVE.NATIVE_TOOLS).size === NATIVE.NATIVE_TOOLS.length)
check("la lista de OpenCode 2.4.5 cabe completa", NATIVE.nativeDrift([...NATIVE.NATIVE_TOOLS]).missingFromOpenCode.length === 0)
check("una nativa que OpenCode ya no lista se marca", NATIVE.nativeDrift(NATIVE.NATIVE_TOOLS.slice(1)).missingFromOpenCode.length === 1)

// ===========================================================================
console.log("\n## huella: prompt EFECTIVO (agente leído tras el merge)")

{
  const native = fakeHostContext({ agent: { system: "NATIVE-LIBRARIAN" } })
  await Effect.runPromise(LIB.ensureLibrarianAgent(native.ctx as never, { wikiDir: wiki.wikiDir }) as never)
  await HIDDEN.reconcileToolset(native.ctx as never, "apex-librarian")
  check("huella = system nativo", LIB.librarianPromptFingerprint() === ADV.promptFingerprint("NATIVE-LIBRARIAN"))

  const edited = fakeHostContext({ agent: { system: "NATIVE-LIBRARIAN-EDITED" } })
  await Effect.runPromise(LIB.ensureLibrarianAgent(edited.ctx as never, { wikiDir: wiki.wikiDir }) as never)
  await HIDDEN.reconcileToolset(edited.ctx as never, "apex-librarian")
  check("una edición nativa cambia la huella (rota la sesión)", LIB.librarianPromptFingerprint() === ADV.promptFingerprint("NATIVE-LIBRARIAN-EDITED"))

  // Producción: apex siempre escribe `system`; sin edición nativa, el efectivo es el de apex.
  const apexDefault = LIB.librarianSystemPrompt({ wikiDir: wiki.wikiDir })
  const plain = fakeHostContext({ agent: { system: apexDefault } })
  await Effect.runPromise(LIB.ensureLibrarianAgent(plain.ctx as never, { wikiDir: wiki.wikiDir }) as never)
  await HIDDEN.reconcileToolset(plain.ctx as never, "apex-librarian")
  check("sin edición nativa: la huella es la del prompt de apex", LIB.librarianPromptFingerprint() === ADV.promptFingerprint(apexDefault))
}

// ===========================================================================
console.log("\n## catálogo vacío: no se cachea, se reintenta")

{
  const empty = fakeHostContext({ agent: { system: "E", model: FREE }, listed: [] })
  await Effect.runPromise(LIB.ensureLibrarianAgent(empty.ctx as never, { wikiDir: wiki.wikiDir }) as never)
  await HIDDEN.reconcileToolset(empty.ctx as never, "apex-librarian")
  check("catálogo vacío: no cambia el modo ni recarga", HIDDEN.currentToolsetMode("apex-librarian") === "strip" && empty.calls.reload === 0)
  empty.setListed(LISTED)
  await HIDDEN.reconcileToolset(empty.ctx as never, "apex-librarian")
  check("catálogo llega después: se vuelve a leer y el modo es zen-safe", HIDDEN.currentToolsetMode("apex-librarian") === "zen-safe")
  check("catálogo llega después: el modelo se leyó otra vez (no quedó en caché vacía)", empty.calls.list === 2, `list=${empty.calls.list}`)
}

// ===========================================================================
console.log("\n## bibliotecario: modo por el modelo de su agente (no cambia de modelo)")

{
  const lib = fakeHostContext({ agent: { system: "L", model: FREE }, listed: LISTED })
  await Effect.runPromise(LIB.ensureLibrarianAgent(lib.ctx as never, { wikiDir: wiki.wikiDir }) as never)
  await HIDDEN.reconcileToolset(lib.ctx as never, "apex-librarian")
  check("modelo Zen gratis del agente → zen-safe", HIDDEN.currentToolsetMode("apex-librarian") === "zen-safe")
  // El modo ya era zen-safe al asegurar el agente (su transform lo lee): el permiso escrito coincide, no hay recarga.
  const written = lib.agents["apex-librarian"]?.permissions as { effect: string }[] | undefined
  check("el permiso escrito al asegurar ya es zen-safe", written?.some((rule) => rule.effect === "ask") === true)
  check("sin cambio respecto a lo escrito: sin recarga", lib.calls.reload === 0, `reload=${lib.calls.reload}`)
  await HIDDEN.reconcileToolset(lib.ctx as never, "apex-librarian")
  check("repetir sin cambio no recarga", lib.calls.reload === 0)
}

// ===========================================================================
console.log("\n## advisor: el modo sigue al modelo de la sesión, antes de switchModel")

{
  const ctx = fakeHostContext({ agent: { system: "A", model: PAID }, listed: LISTED })
  await Effect.runPromise(ADV.ensureAdvisorAgent(ctx.ctx as never, { decisive: true }) as never)
  const applied = new Map<string, string>()

  await SESSION.applyAdvisorModel(ctx.ctx as never, "ses_free", "opencode/big-pickle", applied)
  const toFree = ctx.calls.switches.at(-1)
  check("switch a Zen gratis: el modo ya era zen-safe ANTES del cambio", toFree?.mode === "zen-safe", String(toFree?.mode))
  check("switch a Zen gratis: un reload", ctx.calls.reload === 1, `reload=${ctx.calls.reload}`)

  await SESSION.applyAdvisorModel(ctx.ctx as never, "ses_paid", "acp/haiku", applied)
  check("otra sesión de pago mientras una gratis corre: sigue zen-safe", HIDDEN.currentToolsetMode("apex-advisor") === "zen-safe")

  await SESSION.applyAdvisorModel(ctx.ctx as never, "ses_free", "acp/haiku", applied)
  check("la gratis vuelve a pago: ninguna sesión gratis → strip", HIDDEN.currentToolsetMode("apex-advisor") === "strip")
  check("el vuelco a strip antes del cambio", ctx.calls.switches.at(-1)?.mode === "strip")
  check("dos recargas en total (ida y vuelta)", ctx.calls.reload === 2, `reload=${ctx.calls.reload}`)

  // Un cambio que falla deshace la nota: la sesión sigue en el modelo anterior.
  const failing = fakeHostContext({ agent: { system: "A", model: PAID }, listed: LISTED })
  failing.ctx.session.switchModel = () => Effect.die("switch failed") as never
  await Effect.runPromise(ADV.ensureAdvisorAgent(failing.ctx as never, { decisive: true }) as never)
  const ok = await SESSION.applyAdvisorModel(failing.ctx as never, "ses_fail", "opencode/big-pickle", new Map())
  check("switch fallido → false", ok === false)
  check("switch fallido → el modo vuelve a strip", HIDDEN.currentToolsetMode("apex-advisor") === "strip")
}

// ===========================================================================
console.log("\n## dos instancias: cada una recarga una vez al cambiar de modo")

{
  const a = fakeHostContext({ agent: { system: "A", model: PAID }, listed: LISTED })
  const b = fakeHostContext({ agent: { system: "A", model: PAID }, listed: LISTED })
  await Effect.runPromise(ADV.ensureAdvisorAgent(a.ctx as never, { decisive: true }) as never)
  await Effect.runPromise(ADV.ensureAdvisorAgent(b.ctx as never, { decisive: true }) as never)
  HIDDEN.noteHiddenSessionModel("apex-advisor", "ses_two", "opencode/big-pickle")
  await HIDDEN.reconcileToolset(a.ctx as never, "apex-advisor")
  await HIDDEN.reconcileToolset(b.ctx as never, "apex-advisor")
  check("instancia A recarga una vez", a.calls.reload === 1, `A=${a.calls.reload}`)
  check("instancia B recarga una vez", b.calls.reload === 1, `B=${b.calls.reload}`)
  await HIDDEN.reconcileToolset(a.ctx as never, "apex-advisor")
  await HIDDEN.reconcileToolset(b.ctx as never, "apex-advisor")
  check("sin más cambios no recargan más", a.calls.reload === 1 && b.calls.reload === 1)
  HIDDEN.restoreHiddenSessionModel("apex-advisor", "ses_two", undefined)
  await HIDDEN.reconcileToolset(a.ctx as never, "apex-advisor")
  check("vuelta a strip: A recarga una vez más", a.calls.reload === 2)
}

// ===========================================================================
console.log("\n## ruta con caché: sin agent.get ni model.list")

{
  const ctx = fakeHostContext({ agent: { system: "C", model: PAID }, listed: LISTED })
  await Effect.runPromise(ADV.ensureAdvisorAgent(ctx.ctx as never, { decisive: true }) as never)
  await HIDDEN.reconcileToolset(ctx.ctx as never, "apex-advisor")
  const get = ctx.calls.get
  const list = ctx.calls.list
  await HIDDEN.reconcileToolset(ctx.ctx as never, "apex-advisor")
  check("segunda sincronización: ningún agent.get", ctx.calls.get === get, `${ctx.calls.get - get} calls`)
  check("segunda sincronización: ningún model.list", ctx.calls.list === list, `${ctx.calls.list - list} calls`)
  HIDDEN.noteHiddenSessionModel("apex-advisor", "ses_cache", "opencode/big-pickle")
  await HIDDEN.reconcileToolset(ctx.ctx as never, "apex-advisor")
  check("cambio de modo: sigue sin agent.get ni model.list", ctx.calls.get === get && ctx.calls.list === list)
  check("cambio de modo: recarga", ctx.calls.reload >= 1)
  HIDDEN.restoreHiddenSessionModel("apex-advisor", "ses_cache", undefined)
}

// ===========================================================================
console.log("\n## notas de sesión: TTL, olvido, rotación y borrado")

const FREE_SPEC = "opencode/big-pickle"
{
  const ctx = fakeHostContext({ agent: { system: "S", model: PAID }, listed: LISTED })
  await Effect.runPromise(ADV.ensureAdvisorAgent(ctx.ctx as never, { decisive: true }) as never)
  HIDDEN.noteHiddenSessionModel("apex-advisor", "ses_stale", FREE_SPEC, Date.now() - HIDDEN.HIDDEN_SESSION_TTL_MS - 60_000)
  await HIDDEN.reconcileToolset(ctx.ctx as never, "apex-advisor")
  check("nota vencida (más de 30 min): no fuerza zen-safe", HIDDEN.currentToolsetMode("apex-advisor") === "strip")

  HIDDEN.noteHiddenSessionModel("apex-advisor", "ses_fresh", FREE_SPEC)
  await HIDDEN.reconcileToolset(ctx.ctx as never, "apex-advisor")
  check("nota fresca gratis: zen-safe", HIDDEN.currentToolsetMode("apex-advisor") === "zen-safe")
  HIDDEN.forgetHiddenSession("apex-advisor", "ses_fresh")
  await HIDDEN.reconcileToolset(ctx.ctx as never, "apex-advisor")
  check("nota olvidada: vuelve a strip (con reconciliación)", HIDDEN.currentToolsetMode("apex-advisor") === "strip")
}

{
  // Rotación, sesión borrada y sesión válida, contra el flujo real de getOrCreateAdvisorSession.
  const { getOrCreateAdvisorSession } = await import(`${APEX}/core/advisor-session.ts`)
  const { mkdtempSync: mk } = await import("node:fs")
  const { tmpdir: td } = await import("node:os")
  const { join: jn } = await import("node:path")
  const dir = mk(jn(td(), "apex-hidden-sess-"))
  const host = fakeHostContext({ agent: { system: "R", model: PAID }, listed: LISTED })
  const sessions: Record<string, { id: string; agent?: string; metadata?: Record<string, unknown> }> = {}
  const store: Record<string, unknown> = {}
  let seq = 0
  const rctx = {
    ...host.ctx,
    session: {
      ...host.ctx.session,
      get: ({ sessionID }: { sessionID: string }) => (sessions[sessionID] ? Effect.succeed(sessions[sessionID]) : Effect.fail(new Error("gone"))),
      create: (input: { agent?: string; metadata?: Record<string, unknown> }) => {
        const id = `ses_h_${++seq}`
        sessions[id] = { id, agent: input.agent, metadata: input.metadata }
        return Effect.succeed({ id })
      },
    },
    storage: {
      get: (key: string) => (key in store ? Effect.succeed(store[key]) : Effect.fail(new Error("none"))),
      set: (key: string, value: unknown) => {
        store[key] = value
        return Effect.succeed(undefined)
      },
    },
  }
  await Effect.runPromise(ADV.ensureAdvisorAgent(rctx as never, { decisive: true }) as never)

  // Rotación: el registro tiene otra huella → la vieja se olvida y el modo vuelve a strip.
  sessions["ses_h_old"] = { id: "ses_h_old", agent: "apex-advisor", metadata: { apexAdvisorLocation: dir } }
  store["apex:advisor:session:ses_rotH"] = { sessionID: "ses_h_old", promptHash: "STALE" }
  HIDDEN.noteHiddenSessionModel("apex-advisor", "ses_h_old", FREE_SPEC)
  await HIDDEN.reconcileToolset(rctx as never, "apex-advisor")
  check("antes de rotar: zen-safe por la sesión vieja", HIDDEN.currentToolsetMode("apex-advisor") === "zen-safe")
  const fresh = await getOrCreateAdvisorSession(rctx as never, "ses_rotH", dir)
  check("rotación: sesión nueva", fresh !== "ses_h_old")
  check("rotación: la nota de la vieja se olvidó y el modo vuelve a strip", HIDDEN.currentToolsetMode("apex-advisor") === "strip")

  // Borrada: el registro apunta a una sesión que ya no existe → se olvida su nota.
  store["apex:advisor:session:ses_delH"] = { sessionID: "ses_h_gone", promptHash: ADV.advisorPromptFingerprint() }
  HIDDEN.noteHiddenSessionModel("apex-advisor", "ses_h_gone", FREE_SPEC)
  await HIDDEN.reconcileToolset(rctx as never, "apex-advisor")
  check("antes de borrar: zen-safe por la sesión borrada", HIDDEN.currentToolsetMode("apex-advisor") === "zen-safe")
  await getOrCreateAdvisorSession(rctx as never, "ses_delH", dir)
  check("sesión borrada: su nota se olvida y el modo vuelve a strip", HIDDEN.currentToolsetMode("apex-advisor") === "strip")

  // Válida con la misma huella: se conserva su nota (no se olvida por reutilizarla).
  sessions["ses_h_keep"] = { id: "ses_h_keep", agent: "apex-advisor", metadata: { apexAdvisorLocation: dir } }
  store["apex:advisor:session:ses_keepH"] = { sessionID: "ses_h_keep", promptHash: ADV.advisorPromptFingerprint() }
  HIDDEN.noteHiddenSessionModel("apex-advisor", "ses_h_keep", FREE_SPEC)
  await HIDDEN.reconcileToolset(rctx as never, "apex-advisor")
  const kept = await getOrCreateAdvisorSession(rctx as never, "ses_keepH", dir)
  check("sesión válida: se reutiliza y conserva su nota", kept === "ses_h_keep" && HIDDEN.currentToolsetMode("apex-advisor") === "zen-safe")
  HIDDEN.forgetHiddenSession("apex-advisor", "ses_h_keep")
  await HIDDEN.reconcileToolset(rctx as never, "apex-advisor")
}

console.log(`\n${passed} ✓ ${failed} ✗`)
process.exit(failed > 0 ? 1 : 0)

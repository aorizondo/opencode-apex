/**
 * Guard: reglas por defecto para las herramientas de advisor, bibliotecario y agentes de trabajo.
 * (guard.ts, createDefaultGuardConfig; decide de core/guard.ts)
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const G = await import(`${APEX}/guard.ts`)
const CORE = await import(`${APEX}/core/guard.ts`)
const LIB = await import(`${APEX}/core/learn-librarian.ts`)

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

const config = G.createDefaultGuardConfig()
const paths = { projectDir: "/proj", home: "/home/x" }
const effectOf = (agent: string, action: string, incoming: "allow" | "ask" | "deny", resources: string[] = ["*"]) =>
  CORE.decide(config, { agent, action, resources, incoming }, paths).effect as string

console.log("\n## Advisor: herramientas de fase 2 y 3")

for (const tool of ["apex_advisor_answer", "apex_advisor_hint", "apex_advisor_card", "apex_advisor_decide"]) {
  check(`apex-advisor puede usar ${tool}`, effectOf("apex-advisor", tool, "ask") === "allow", tool)
}
check("apex-advisor no toca el workspace (bash denegado)", effectOf("apex-advisor", "bash", "allow") === "deny")
check("apex-advisor no edita (edit denegado)", effectOf("apex-advisor", "edit", "allow", ["/proj/a.ts"]) === "deny")

console.log("\n## Bibliotecario: solo deja su decisión en la cola")

check("apex-librarian puede usar apex_librarian_stage", effectOf("apex-librarian", "apex_librarian_stage", "ask") === "allow")
check("apex-librarian no escribe en ficheros", effectOf("apex-librarian", "edit", "allow", ["/proj/a.ts"]) === "deny")
check("apex-librarian no responde consultas", effectOf("apex-librarian", "apex_advisor_answer", "ask") === "deny")
check("apex-librarian ejecuta comandos de consulta (execute)", effectOf("apex-librarian", "execute", "ask") === "allow")
check("apex-librarian no ve swarm advice (deny)", effectOf("apex-librarian", "apex_swarm_advice", "allow") === "deny")
check("apex-advisor no ve swarm advice (deny)", effectOf("apex-advisor", "apex_swarm_advice", "allow") === "deny")

console.log("\n## Hidden agents: the built-in deny holds against a global allow (enforce)")

// OpenCode adds the global `permission` allows to every agent after the plugin's rules (config/plugin/agent.ts:70-71),
// so an incoming `allow` for a hidden agent can be a global `shell: allow` or `edit: allow`: the built-in deny must lower it.
check("incoming allow for apex-advisor bash ends as deny", effectOf("apex-advisor", "bash", "allow") === "deny")
check("incoming allow for apex-advisor shell ends as deny", effectOf("apex-advisor", "shell", "allow", ["rm -rf x"]) === "deny")
check("incoming allow for apex-librarian edit ends as deny", effectOf("apex-librarian", "edit", "allow", ["/proj/a.ts"]) === "deny")
check("incoming allow for apex-librarian webfetch ends as deny", effectOf("apex-librarian", "webfetch", "allow", ["https://example.com/x"]) === "deny")
check("incoming allow for apex-librarian read outside the wiki ends as deny", effectOf("apex-librarian", "read", "allow", ["/elsewhere/notes.md"]) === "deny")
check("an incoming ask is settled by the built-in allow", effectOf("apex-librarian", "read", "ask", [`${LIB.defaultWikiDir()}/x.md`]) === "allow")
check("a read under a custom wiki.dir is allowed", (() => {
  const custom = G.createDefaultGuardConfig("/srv/my-wiki")
  const at = (incoming: "allow" | "ask", file: string) =>
    CORE.decide(custom, { agent: "apex-librarian", action: "read", resources: [file], incoming, opaque: false }, paths).effect
  return at("allow", "/srv/my-wiki/entities/X.md") === "allow" && at("ask", "/srv/my-wiki/entities/X.md") === "allow" && at("allow", "/srv/other/x.md") === "deny"
})())
check("a person's guard.agents allow wins over the built-in deny (rules come after)", (() => {
  const mine = G.createDefaultGuardConfig()
  mine.agents = CORE.mergeGuardAgents(mine.agents, { "apex-librarian": [{ action: "read", resource: "/extra/**", effect: "allow" }] })
  const at = (file: string) => CORE.decide(mine, { agent: "apex-librarian", action: "read", resources: [file], incoming: "allow", opaque: false }, paths).effect
  return at("/extra/a.md") === "allow" && at("/elsewhere/a.md") === "deny"
})())
check("a guard rule written by the person still applies to an incoming allow", (() => {
  const mine = G.createDefaultGuardConfig()
  mine.agents = CORE.mergeGuardAgents(mine.agents, { "apex-librarian": [{ action: "read", resource: "/secret/**", effect: "deny" }] })
  return CORE.decide(mine, { agent: "apex-librarian", action: "read", resources: ["/secret/a"], incoming: "allow", opaque: false }, paths).effect === "deny"
})())

console.log("\n## Agentes de trabajo")

check("consultar al advisor: allow aunque el usuario lo pidiera con ask", effectOf("build", "apex_advisor_ask", "ask") === "allow")
check("leer una ficha: allow", effectOf("build", "apex_session_card", "ask") === "allow")
check("responder consultas: no es suyo (queda como venía)", effectOf("build", "apex_advisor_answer", "ask") === "ask")
check("dar pistas: no es suyo", effectOf("build", "apex_advisor_hint", "ask") === "ask")
// Regresión (oracle, 4): una regla de serie `allow` nunca levanta un `deny` de entrada.
check("las reglas de serie no levantan un deny del host (ficha)", effectOf("explore", "apex_session_card", "deny") === "deny")
check("las reglas de serie no levantan un deny del host (consulta)", effectOf("build", "apex_advisor_ask", "deny") === "deny")
check("las reglas de serie no levantan un deny del host (respuesta del advisor)", effectOf("apex-advisor", "apex_advisor_answer", "deny") === "deny")
check("una regla de la persona sí puede soltar un deny (su decisión)", (() => {
  const mine = G.createDefaultGuardConfig()
  mine.agents = CORE.mergeGuardAgents(mine.agents, { build: [{ action: "apex_advisor_ask", effect: "allow" }] })
  return CORE.decide(mine, { agent: "build", action: "apex_advisor_ask", resources: ["*"], incoming: "deny", opaque: false }, paths).effect === "allow"
})())

console.log("\n## Fusión de reglas por agente (oracle, 8)")

const defaults = { "apex-advisor": [{ action: "*", effect: "deny" }, { action: "apex_advisor_hint", effect: "allow" }], "*": [{ action: "apex_session_card", effect: "allow" }] }
const merged = CORE.mergeGuardAgents(defaults, { "apex-advisor": [{ action: "bash", effect: "allow" }] })
check("el agente de la persona conserva las reglas nuevas de serie", merged["apex-advisor"].some((r: { action: string }) => r.action === "apex_advisor_hint"))
check("la regla de la persona va después (prevalece)", merged["apex-advisor"].at(-1).action === "bash")
check("los agentes que la persona no toca quedan como estaban", merged["*"].length === 1)
check("sin configuración de usuario: igual que los defaults", JSON.stringify(CORE.mergeGuardAgents(defaults, undefined)) === JSON.stringify(defaults))

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

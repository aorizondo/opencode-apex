/**
 * Guard: reglas por defecto para las herramientas de advisor, bibliotecario y agentes de trabajo.
 * (guard.ts, createDefaultGuardConfig; decide de core/guard.ts)
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const G = await import(`${APEX}/guard.ts`)
const CORE = await import(`${APEX}/core/guard.ts`)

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

for (const tool of ["apex_advisor_answer", "apex_advisor_hint", "apex_advisor_card", "apex_advisor_propose", "apex_advisor_decide"]) {
  check(`apex-advisor puede usar ${tool}`, effectOf("apex-advisor", tool, "ask") === "allow", tool)
}
check("apex-advisor no toca el workspace (bash denegado)", effectOf("apex-advisor", "bash", "allow") === "deny")
check("apex-advisor no edita (edit denegado)", effectOf("apex-advisor", "edit", "allow", ["/proj/a.ts"]) === "deny")

console.log("\n## Bibliotecario: solo deja su decisión en la cola")

check("apex-librarian puede usar apex_librarian_stage", effectOf("apex-librarian", "apex_librarian_stage", "ask") === "allow")
check("apex-librarian no escribe en ficheros", effectOf("apex-librarian", "edit", "allow", ["/proj/a.ts"]) === "deny")
check("apex-librarian no responde consultas", effectOf("apex-librarian", "apex_advisor_answer", "ask") === "deny")
check("apex-librarian ejecuta comandos de consulta (execute)", effectOf("apex-librarian", "execute", "ask") === "allow")

console.log("\n## Agentes de trabajo")

check("consultar al advisor: allow aunque el usuario lo pidiera con ask", effectOf("build", "apex_advisor_ask", "ask") === "allow")
check("leer una ficha: allow", effectOf("build", "apex_session_card", "ask") === "allow")
check("responder consultas: no es suyo (queda como venía)", effectOf("build", "apex_advisor_answer", "ask") === "ask")
check("dar pistas: no es suyo", effectOf("build", "apex_advisor_hint", "ask") === "ask")
// Una regla `allow` del guard sustituye el efecto de entrada (decide): también levanta un `deny` del
// host. Es lo pedido para estas dos herramientas de solo lectura; queda señalado en el informe.
check("la regla allow de la ficha también levanta un deny del host (señalado)", effectOf("explore", "apex_session_card", "deny") === "allow")

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

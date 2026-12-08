/** Tests del filtro de mensajes solo-para-la-persona (core/hidden-messages.ts). */
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { dropHidden, HIDDEN_FLAG, sayHidden } = await import(`${APEX}/core/hidden-messages.ts`)

let passed = 0
let failed = 0
function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) passed++
  else {
    failed++
    console.error(`  ✗ ${name}`, extra ?? "")
    process.exitCode = 1
  }
  if (ok) console.log(`  ✓ ${name}`)
}

const msgs = [
  { metadata: { [HIDDEN_FLAG]: true } },
  { metadata: {} },
  {},
  { metadata: { [HIDDEN_FLAG]: true } },
  { metadata: { [HIDDEN_FLAG]: "true" } }, // solo el booleano true cuenta
]
const removed = dropHidden(msgs)
check("quita exactamente los marcados con true", removed === 2, removed)
check("deja el resto", msgs.length === 3)
check("sin marcados no toca nada", dropHidden([{ metadata: {} }, {}]) === 0)
check("lista vacía", dropHidden([]) === 0)
// sayHidden necesita un servidor de OpenCode para probarlo de verdad: aquí solo se comprueba la forma.
check("sayHidden existe y es función", typeof sayHidden === "function")

console.log(`\n${passed} ok, ${failed} fallos`)

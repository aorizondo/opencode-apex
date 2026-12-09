/** core/event-claim.ts y el turno del advisor con N instancias (core/advisor-session.ts, core/advisor-failover.ts). */
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { claimEvent, claimForInstance, eventKey, CLAIM_TTL_MS, CLAIM_MAX } = await import(`${APEX}/core/event-claim.ts`)
const { noteAdvisorAnswered, takeAdvisorAnswered } = await import(`${APEX}/core/advisor-session.ts`)
const { recordAdvisorFailure, recordAdvisorSuccess, advisorBreakerUntil } = await import(`${APEX}/core/advisor-failover.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`)
  }
}

console.log("## claimEvent")
check("la primera llamada con una clave reclama", claimEvent("t1|a", 1_000) === true)
check("la segunda con la misma clave no", claimEvent("t1|a", 1_001) === false)
check("otra clave sí reclama", claimEvent("t1|b", 1_001) === true)
check("dentro del plazo sigue reclamada", claimEvent("t1|a", 1_000 + CLAIM_TTL_MS - 1) === false)
check("pasado el plazo se puede reclamar otra vez", claimEvent("t1|a", 1_000 + CLAIM_TTL_MS) === true)

const base = Date.now()
const total = CLAIM_MAX + 10
for (let i = 0; i < total; i++) claimEvent(`cap|${i}`, base)
check("tope: la clave más reciente sigue reclamada", claimEvent(`cap|${total - 1}`, base) === false)
check("tope: la más antigua se olvidó y se puede reclamar", claimEvent("cap|0", base) === true)

console.log("\n## eventKey y claimForInstance")
const evt = { id: "evt_1", type: "session.execution.succeeded", data: { sessionID: "ses_a" } }
check("con id: ámbito|id", eventKey(evt, "scope") === "scope|evt_1")
const copyA = { type: "session.execution.failed", created: 42, data: { sessionID: "ses_b" }, durable: { seq: 7 } }
const copyB = { type: "session.execution.failed", created: 42, data: { sessionID: "ses_b" }, durable: { seq: 7 } }
const other = { type: "session.execution.failed", created: 43, data: { sessionID: "ses_b" }, durable: { seq: 8 } }
check("sin id: la misma clave en dos instancias", eventKey(copyA, "s") === eventKey(copyB, "s"))
check("sin id: eventos distintos, claves distintas", eventKey(copyA, "s") !== eventKey(other, "s"))
check("ámbitos distintos no se quitan el reclamo", claimForInstance(evt, "x-scope") && claimForInstance(evt, "y-scope"))
const skipped = { id: "evt_skip", type: "t" }
check("evento ajeno (skip): no reclama", claimForInstance(skipped, "s", { skip: true }) === false)
check("…y no le quita el reclamo a la dueña", claimForInstance(skipped, "s") === true)

console.log("\n## turno del advisor con N instancias")
const N = 5
const advisorID = "ses_advisor_claim_test"
const turn = { id: "evt_turn_claim", type: "session.execution.succeeded", data: { sessionID: advisorID } }

// Con reparto: una sola instancia trata el turno.
noteAdvisorAnswered(advisorID)
let successes = 0
let failures = 0
for (let i = 0; i < N; i++) {
  if (!claimForInstance(turn, "advisor.turn")) continue
  if (takeAdvisorAnswered(advisorID)) {
    recordAdvisorSuccess()
    successes++
  } else {
    recordAdvisorFailure("turno sin respuesta")
    failures++
  }
}
check("con reparto: exactamente un éxito", successes === 1)
check("con reparto: cero fallos registrados", failures === 0)
check("con reparto: el cortacircuitos sigue cerrado", advisorBreakerUntil() === undefined)

// Sin reparto (comportamiento anterior): cada instancia trata el turno. Referencia del fallo.
noteAdvisorAnswered(advisorID)
let ok = 0
let bad = 0
for (let i = 0; i < N; i++) {
  if (takeAdvisorAnswered(advisorID)) {
    recordAdvisorSuccess()
    ok++
  } else {
    recordAdvisorFailure("turno sin respuesta")
    bad++
  }
}
check("sin reparto: N-1 fallos falsos (el bug que se corrige)", ok === 1 && bad === N - 1)
recordAdvisorSuccess()

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

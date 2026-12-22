/** Bus interno de apex (core/bus.ts): lo que llega de OpenCode no guarda respuestas de formularios (core/event-privacy.ts). */
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { emit: busEmit, getRecentEvents, clearBuffer } = await import(`${APEX}/core/bus.ts`)
const { opencodeBusPayload } = await import(`${APEX}/core/event-privacy.ts`)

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

const SECRET = "sk-bus-secret-456"

console.log("## opencodeBusPayload")
{
  const payload = opencodeBusPayload("form.replied", { id: "f1", sessionID: "s1", answer: { secret: SECRET } })
  check("form.replied: sin answer", payload.answer === undefined)
  check("form.replied: conserva id y sessionID", payload.id === "f1" && payload.sessionID === "s1")
  check("form.replied: el secreto no queda en el payload", !JSON.stringify(payload).includes(SECRET))

  const plain = { sessionID: "s2", title: "hola" }
  const passthrough = opencodeBusPayload("session.updated", plain)
  check("evento sin secretos: pasa sin cambios", JSON.stringify(passthrough) === JSON.stringify(plain))
}

console.log("## busEmit del payload filtrado")
{
  clearBuffer()
  await busEmit("form.replied", opencodeBusPayload("form.replied", { id: "f2", answer: { secret: SECRET } }), "opencode")
  await busEmit("session.updated", opencodeBusPayload("session.updated", { sessionID: "s3" }), "opencode")
  const recent = getRecentEvents()
  check("getRecentEvents: el evento se guarda", recent.some((e: { type: string }) => e.type === "form.replied"))
  check("getRecentEvents: ningún secreto en el buffer", !JSON.stringify(recent).includes(SECRET))
  const plain = getRecentEvents("session.updated")
  check("getRecentEvents: evento sin secretos intacto", plain.length === 1 && (plain[0]!.payload as { sessionID?: string }).sessionID === "s3")
  clearBuffer()
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

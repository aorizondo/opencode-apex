/**
 * Pure helpers of the credential card (gui/cred-model.ts): claim status reading, claim staleness, card leaving
 * and the «gone» reply. Ejecutar: bun test/cred-model.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const model = await import(`${APEX}/gui/cred-model.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

console.log("\n[estado de la reclamación]")
check("granted se lee como granted", model.claimStatusOf({ status: "granted", token: "t" }) === "granted")
check("claimed / fallback / gone se leen tal cual", ["claimed", "fallback", "gone"].every((s) => model.claimStatusOf({ status: s }) === s))
check("una llamada fallida es error, aunque traiga status", model.claimStatusOf({ status: "granted" }, true) === "error")
check("sin respuesta o sin status es error", model.claimStatusOf(undefined) === "error" && model.claimStatusOf({}) === "error" && model.claimStatusOf([]) === "error")

console.log("\n[reclamación atascada]")
const t0 = 1_000_000
check("recién empezada: no está atascada", model.isClaimStale(t0, t0 + 1000) === false)
check("sin inicio (0): nunca", model.isClaimStale(0, t0 + 999_999) === false)
check("pasado el plazo más el margen: atascada", model.isClaimStale(t0, t0 + (model.CLAIM_TIMEOUT_SECONDS + model.SWEEP_SECONDS) * 1000 + 1) === true)
check("justo en el plazo: todavía no", model.isClaimStale(t0, t0 + model.CLAIM_TIMEOUT_SECONDS * 1000) === false)

console.log("\n[tarjeta que se va]")
check("sin contestar y sin verse la sesión: se devuelve", model.isCardLeft({ settled: false, answered: false }, false) === true)
check("sesión visible: se queda", model.isCardLeft({ settled: false, answered: false }, true) === false)
check("contestada: no se devuelve otra vez", model.isCardLeft({ settled: false, answered: true }, false) === false)
check("cerrada: no se devuelve otra vez", model.isCardLeft({ settled: true, answered: false }, false) === false)

console.log("\n[respuesta gone]")
check("gone cierra", model.isGoneReply({ status: "gone" }) === true)
check("accepted no cierra", model.isGoneReply({ status: "accepted" }) === false)
check("sin respuesta no cierra", model.isGoneReply(undefined) === false)

console.log("\n[respuesta a cancelar o contestar: cierra solo si el servidor la acepta]")
check("accepted cierra", model.replyClosesCard({ status: "accepted" }) === true)
check("cancelled cierra", model.replyClosesCard({ status: "cancelled" }) === true)
check("gone cierra", model.replyClosesCard({ status: "gone" }) === true)
check("error (llamada fallida) no cierra", model.replyClosesCard({ status: "error" }) === false)
check("refused no cierra", model.replyClosesCard({ status: "refused" }) === false)
check("invalid no cierra", model.replyClosesCard({ status: "invalid" }) === false)
check("sin respuesta no cierra", model.replyClosesCard(undefined) === false)

console.log("\n[la ventana muestra la sesión de la petición]")
const DIR = "/home/u/proj"
const route = (over: Record<string, unknown> = {}) => ({ kind: "session", sessionId: "ses_a", server: "sidecar", directory: DIR, ...over })
check("misma sesión y directorio: sí, aunque el servidor se llame distinto (sidecar vs local)", model.routeShowsSession(route(), "ses_a", DIR) === true)
check("otra sesión: no", model.routeShowsSession(route(), "ses_b", DIR) === false)
check("otro directorio: no", model.routeShowsSession(route(), "ses_a", "/home/u/other") === false)
check("barra final en el directorio: igual", model.routeShowsSession(route({ directory: `${DIR}/` }), "ses_a", DIR) === true)
check("sin directorio en un lado: basta la sesión", model.routeShowsSession(route({ directory: undefined }), "ses_a", DIR) === true && model.routeShowsSession(route(), "ses_a", undefined) === true)
check("ruta que no es de sesión: no", model.routeShowsSession({ kind: "home" }, "ses_a", DIR) === false)
check("petición sin sesión: no", model.routeShowsSession(route(), "", DIR) === false)

console.log("\n[peticiones ya retenidas o resueltas: no se encolan otra vez]")
const settledIDs = new Set(["req-done"])
check("una petición en pantalla o en cola no se encola otra vez", model.isHeldRequest("req-a", ["req-a", "req-b"], settledIDs) === true)
check("una petición ya resuelta (vista o contestada aquí) no se encola", model.isHeldRequest("req-done", [], settledIDs) === true)
check("una petición nueva sí se encola", model.isHeldRequest("req-c", ["req-a"], settledIDs) === false)
check("sin ID: no se encola", model.isHeldRequest("", [], settledIDs) === true)

console.log("\n[orden de los campos]")
const groups = model.fieldGroups([{ required: true }, {}, { required: true }, { required: false }])
check("obligatorios primero, luego opcionales, cada grupo en su orden", JSON.stringify(groups) === JSON.stringify({ required: [0, 2], optional: [1, 3] }), groups)
check("sin campos: los dos grupos vacíos", JSON.stringify(model.fieldGroups([])) === JSON.stringify({ required: [], optional: [] }))

console.log("\n[campo que recibe el foco]")
check("primer obligatorio vacío", model.focusIndexOf([{ required: true, value: "x" }, { required: true, value: "" }]) === 1)
check("un oneOf obligatorio vacío no cuenta", model.focusIndexOf([{ required: true, oneOf: ["a"] }, { required: true, value: "" }]) === 1)
check("todos rellenos: el primero", model.focusIndexOf([{ required: true, value: "x" }]) === 0)
check("sin campos: 0", model.focusIndexOf([]) === 0)

console.log("\n[diálogo o tarjeta]")
check("host con diálogo que abre: diálogo", model.surfaceOf(true, true) === "dialog")
check("host con diálogo que no abre: tarjeta", model.surfaceOf(true, false) === "card")
check("sin AddDialog o sin servicio: tarjeta", model.surfaceOf(false, true) === "card" && model.surfaceOf(false, false) === "card")

console.log("\n[teléfono abierto]")
check("phoneOpen true: aviso", model.phoneOpenOf({ phoneOpen: true }) === true)
check("phoneOpen ausente, false o texto: sin aviso", model.phoneOpenOf({}) === false && model.phoneOpenOf({ phoneOpen: false }) === false && model.phoneOpenOf({ phoneOpen: "true" }) === false && model.phoneOpenOf(undefined) === false)
check("texto del aviso", model.phoneOpenNote("en") === "A phone page is also open. Answering here closes it." && model.phoneOpenNote("es").startsWith("También"))

console.log("\n[Esc, X o clic fuera: ocultar, no cancelar]")
check("dismiss oculta y conserva la reclamación", model.dismissOutcome("dismiss") === "hide")
check("cancel (botón Cancelar) cancela", model.dismissOutcome("cancel") === "cancel")
check("una pregunta sin credencial usa su título, no un nombre vacío", model.stripLabelOf("", "es", "¿Destruir demo1?") === "¿Destruir demo1? · Abrir" && model.openedLineOf("dialog", "", "es", "¿Destruir demo1?") === "¿Destruir demo1? La pregunta está abierta en un diálogo." && model.openedLineOf("dialog", "api-key", "es", "x").includes("«api-key»"))
check("la tira dice el nombre y Open", model.stripLabelOf("api-key", "en") === "Credential request «api-key» · Open" && model.stripLabelOf("api-key", "es") === "Petición de credencial «api-key» · Abrir")

console.log("\n[refused: la ventana perdió la reclamación]")
check("refused es definitivo", model.isRefusedReply({ status: "refused" }) === true)
check("gone, accepted, error o sin respuesta no son refused", ["gone", "accepted", "error"].every((s) => model.isRefusedReply({ status: s }) === false) && model.isRefusedReply(undefined) === false)
check("refused no cuenta como respuesta que cierra por éxito", model.replyClosesCard({ status: "refused" }) === false)
check("el aviso de refused no lleva valores", !/[:=]/.test(model.refusedNotice("en")) && !/[:=]/.test(model.refusedNotice("es")))

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

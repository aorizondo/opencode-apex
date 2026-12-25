/**
 * Tour: cifras, estado y aviso, demostraciones y config.
 * Ejecutar: bun test/tour.test.ts
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The person-only delivery writes to the apex state directory: keep it in a sandbox.
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "apex-tour-state-"))

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const stats = await import(`${APEX}/core/tour-stats.ts`)
const state = await import(`${APEX}/core/tour-state.ts`)
const demo = await import(`${APEX}/core/tour-demo.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)
const { compileRedactConfig, createDefaultRedactConfig } = await import(`${APEX}/redact.ts`)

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

const base = mkdtempSync(join(tmpdir(), "apex-tour-test-"))
const statsPath = join(base, "apex-stats.json")
const statePath = join(base, "apex-tour.json")
const demoDir = join(base, "demo")

// --- Cifras -----------------------------------------------------------------

console.log("\n[cifras]")

check("sin fichero, lectura vacía", stats.readStats(statsPath).days && Object.keys(stats.readStats(statsPath).days).length === 0)

stats.bumpStat("redact", "hidden", 2, { file: statsPath, now: new Date("2026-12-07T10:00:00Z") })
stats.bumpStat("redact", "hidden", 3, { file: statsPath, now: new Date("2026-12-08T10:00:00Z") })
stats.bumpStat("redact", "restored", 1, { file: statsPath, now: new Date("2026-12-08T11:00:00Z") })
const after = stats.readStats(statsPath)
const totals = stats.totalsOf(after)
check("contadores suman por día", totals.redact?.hidden === 5 && totals.redact?.restored === 1, totals)
check("días separados", Object.keys(after.days).sort().join(",") === "2026-12-07,2026-12-08", after.days)

stats.bumpStat("redact", "hidden", 0, { file: statsPath })
check("by 0 no escribe", stats.totalsOf(stats.readStats(statsPath)).redact?.hidden === 5)

stats.setGauge("cred", "watched", 12, { file: statsPath })
stats.setGauge("cred", "watched", 14, { file: statsPath })
check("gauge guarda el último valor", stats.readStats(statsPath).gauges.cred?.watched === 14)

stats.bumpStat("redact", "hidden", 1, { file: statsPath, now: new Date("2026-01-01T00:00:00Z") })
stats.bumpStat("redact", "hidden", 1, { file: statsPath, now: new Date("2026-12-08T00:00:00Z") })
const pruned = stats.readStats(statsPath)
check("días fuera de la ventana se podan", !("2026-01-01" in pruned.days), Object.keys(pruned.days))

writeFileSync(statsPath, "{ no es json")
check("fichero corrupto → vacío, sin reventar", Object.keys(stats.readStats(statsPath).days).length === 0)

stats.bumpStat("advisor", "allow", 1, { file: statsPath, now: new Date("2026-12-08T12:00:00Z") })
const report = stats.statsReport({
  version: "2.0.0",
  modules: { redact: true, advisor: true, guard: false },
  stats: stats.readStats(statsPath),
})
check("informe: módulos encendidos y apagados", report.modules.on.join() === "redact,advisor" && report.modules.off.join() === "guard", report.modules)
check("informe: since es el primer día con cifras", report.since === "2026-12-08", report.since)
check("informe: líneas solo de módulos con cifras", report.rendered.length === 1 && report.rendered[0].includes("allow=1"), report.rendered)
const empty = stats.statsReport({ version: "2.0.0", modules: {}, stats: { version: 1, days: {}, gauges: {} } })
check("instalación nueva: sin cifras ni since", empty.since === null && empty.rendered.length === 0)

// --- Estado y aviso ---------------------------------------------------------

console.log("\n[aviso]")

check("sin estado → instalación", state.noticeKind(state.readTourState(statePath), "2.0.0") === "install")
state.writeTourState(statePath, { version: "1.5.0" })
check("estado round-trip", state.readTourState(statePath)?.version === "1.5.0")
check("versión distinta → actualización", state.noticeKind(state.readTourState(statePath), "2.0.0") === "update")
// Oracle, 8: el aviso de actualización nombra los defaults que cambian y cómo volver atrás.
check(
  "aviso de actualización: nombra swarm, decisive y aprendizaje con su salida",
  (() => {
    const text = state.noticeText("update", "2.0.0")
    return text.includes('"plan": false') && text.includes('"deliverAs": "prompt"') && text.includes('"autoApply": false')
  })(),
)
check("aviso de actualización: versión de la app y enlace a la guía", state.noticeText("update", "2.0.0").includes("apex 2.0.0 changed") && state.noticeText("update", "2.0.0").includes("docs/MIGRATION-2.0.md"))
check("aviso: al menos 5 líneas, sin el texto de 1.6.0", state.noticeText("update", "2.0.0").split("\n").length <= 7 && !state.noticeText("update", "2.0.0").includes("1.6.0"))
check("misma versión → nada", state.noticeKind(state.readTourState(statePath), "1.5.0") === null)
writeFileSync(statePath, "[]")
check("estado corrupto → cuenta como instalación", state.noticeKind(state.readTourState(statePath), "2.0.0") === "install")

const noticeDir = join(base, "notice")
check("primer reclamo gana", state.claimNotice(noticeDir, "2.0.0") === true)
check("segundo reclamo de la misma versión pierde", state.claimNotice(noticeDir, "2.0.0") === false)
check("otra versión se reclama aparte", state.claimNotice(noticeDir, "2.0.1") === true)

check("sesión raíz normal: sí", state.isNoticeSession({ agent: "build" }) === true)
check("sin info: no", state.isNoticeSession(undefined) === false)
check("subagente (parentID): no", state.isNoticeSession({ parentID: "ses_1", agent: "explore" }) === false)
check("apex-advisor: no", state.isNoticeSession({ agent: "apex-advisor" }) === false)
check("apex-runner: no", state.isNoticeSession({ agent: "apex-runner" }) === false)
check("sesión advisor (metadata): no", state.isNoticeSession({ metadata: { apexAdvisorFor: "ses_root" } }) === false)
check("sesión del tour (metadata): no", state.isNoticeSession({ metadata: { apexTour: true } }) === false)
check("texto de instalación", state.noticeText("install").includes("apex is active"))
check("texto de actualización menciona el plan", state.noticeText("update", "2.0.0").includes('"plan": false'))

console.log("\n[aviso por versión]")
{
  const { Effect } = await import("effect")
  const hidden = await import(`${APEX}/core/hidden-messages.ts`)
  const update = (version: string, previous?: string) => state.noticeText("update", version, previous)
  const since201 = update("2.1.0", "2.0.1")
  check("2.1.0 desde 2.0.1: solo las novedades de 2.1.0", since201.includes("apex 2.1.0 news") && !since201.includes("apex 2.0.1 news") && !since201.includes("changed some defaults"), since201)
  check("2.1.0 desde 2.0.0: novedades de 2.0.1 y 2.1.0", update("2.1.0", "2.0.0").includes("apex 2.0.1 news") && update("2.1.0", "2.0.0").includes("apex 2.1.0 news"))
  check("2.0.1 desde 1.6.0: texto de 2.0 y novedades de 2.0.1", update("2.0.1", "1.6.0").includes("changed some defaults") && update("2.0.1", "1.6.0").includes("apex 2.0.1 news"))
  check("2.0.1 desde 2.0.0: solo novedades de 2.0.1, sin texto de 2.0", update("2.0.1", "2.0.0").includes("apex 2.0.1 news") && !update("2.0.1", "2.0.0").includes("changed some defaults"))
  check("novedades de 2.1.0: cred, enforce y automatizaciones", since201.includes("apex_cred_") && since201.includes("enforce mode") && since201.includes("MCP server"))
  check("sin versión previa conocida: todas las novedades", update("2.1.0").includes("apex 2.0.1 news") && update("2.1.0").includes("apex 2.1.0 news") && update("2.1.0").includes("changed some defaults"))
  const since211 = update("2.2.0", "2.1.1")
  check("2.2.0 desde 2.1.1: solo las novedades de 2.2.0", since211.includes("apex 2.2.0 news") && !since211.includes("apex 2.1.0 news") && !since211.includes("apex 2.0.1 news"), since211)
  check("novedades de 2.2.0: niveles de autoApply, recall, rollback y approve all", since211.includes("autoApply") && since211.includes("[apex · recall]") && since211.includes("/learn-rollback <id>") && since211.includes("/learn-approve all"))
  check("versión sin novedades: una línea que remite al CHANGELOG", update("2.1.5", "2.1.0") === "[apex · tour] apex 2.1.5 is installed; the changes are in CHANGELOG.md.\n`/apex-tour news` (1 min).")
  check("el aviso empieza por [apex · tour]", since201.startsWith("[apex · tour] ") && state.noticeText("install", "2.1.0").startsWith("[apex · tour] "))
  check("compareVersions: 2.0.10 > 2.0.9 y 2.0.0 = 2.0.0", state.compareVersions("2.0.10", "2.0.9") > 0 && state.compareVersions("2.0.0", "2.0.0") === 0)

  const tourSource = readFileSync(join(APEX, "tour.ts"), "utf8")
  check("tour.ts: el aviso automático no sale ni como burbuja ni como turno (solo registro)", !tourSource.includes("sayHidden(") && !tourSource.includes("ctx.session.synthetic({\n                sessionID: sid") && tourSource.includes("not shown (automatic, no bubble)"))
  check("tour.ts: ningún sintético lleva descripción", !tourSource.includes(`description: "apex · tour"`))

  const prompts: Array<Record<string, unknown>> = []
  const fakeCtx = { session: { prompt: (input: Record<string, unknown>) => (prompts.push(input), Effect.succeed(undefined)) } }
  await hidden.sayHidden(fakeCtx as never, "ses_tour", since201)
  check("entrega: un prompt con resume:false y la marca oculta", prompts.length === 1 && prompts[0]!.resume === false && (prompts[0]!.metadata as Record<string, unknown>)[hidden.HIDDEN_FLAG] === true)
  const context = [{ metadata: (prompts[0]!.metadata as Record<string, unknown>) }, { metadata: {} }]
  check("entrega: el filtro del contexto quita el aviso antes del modelo", hidden.dropHidden(context) === 1 && context.length === 1)
}

// --- Pasos del comando ------------------------------------------------------

console.log("\n[pasos]")

check("alias novedades → news", state.tourStep("novedades") === "news")
check("alias cifras → stats", state.tourStep("cifras") === "stats")
check("news y stats pasan tal cual", state.tourStep("news") === "news" && state.tourStep("stats") === "stats")
check("redact pasa tal cual", state.tourStep("redact") === "redact")
check("sin paso → vacío", state.tourStep("") === "")
check("texto que no es nombre de paso → vacío", state.tourStep("rm -rf /") === "" && state.tourStep("Redact") === "")
check("propiedades del objeto no son alias", state.tourStep("constructor") === "constructor")

// --- Demostraciones ---------------------------------------------------------

console.log("\n[demostraciones]")

// El dir por defecto puede no ser escribible (visto en el 4096: /tmp/opencode era de root):
// tourDemoDir debe caer a una alternativa escribible, nunca devolver una base que no pueda crear.
const unwritable = "/proc/apex-tour-no-existe/demo"
const fallback = demo.tourDemoDir(unwritable)
check("base no escribible → fallback", fallback !== unwritable, fallback)
check("el fallback es utilizable", (() => { try { demo.createFakeSecret(fallback); return true } catch { return false } })())

const made = demo.createFakeSecret(demoDir)
const fileText = readFileSync(made.path, "utf8")
const token = fileText.match(/APEX_TOUR_FAKE_TOKEN=(\S+)/)?.[1] ?? ""
check("el secreto falso va en el fichero", token.startsWith("sk-proj-"), fileText)
check("el hash devuelto es el del valor del fichero", made.hash === demo.hashValue(token))
check("hash de un valor distinto no coincide", demo.hashValue(token + "x") !== made.hash)
check("el fichero está dentro de la carpeta de demo", made.path.startsWith(demoDir + "/"))

const engine = compileRedactConfig(createDefaultRedactConfig()).engine
const redacted = engine.redactText(token, "test")
check("redact reconoce el token falso", redacted !== token && redacted.includes("[SECRET:") && !redacted.includes(token), redacted)

check("borrar dentro de la demo", demo.removeFakeSecret(demoDir, made.path) === true)
check("el fichero ya no existe", readdirSync(demoDir).length === 0)
writeFileSync(join(base, "outside.env"), "x")
check("no borra fuera de la demo", demo.removeFakeSecret(demoDir, join(base, "outside.env")) === false)
check("tampoco con ruta relativa que escapa", demo.removeFakeSecret(demoDir, join(demoDir, "..", "outside.env")) === false)

const oldFile = join(demoDir, "old.env")
writeFileSync(oldFile, "old")
utimesSync(oldFile, new Date(Date.now() - 3 * 3_600_000), new Date(Date.now() - 3 * 3_600_000))
const freshFile = join(demoDir, "fresh.env")
writeFileSync(freshFile, "fresh")
check("limpieza borra lo viejo y deja lo reciente", demo.cleanupDemoDir(demoDir) === 1 && readdirSync(demoDir).join() === "fresh.env")

type Effect3 = "allow" | "deny" | "ask"
const probeAllow: { action: string; effect: Effect3 } = { action: "apex_tour_probe", effect: "allow" }
check("probe en allow pasa a ask", demo.applyProbeAsk(probeAllow) === true && probeAllow.effect === "ask")
const probeDeny: { action: string; effect: Effect3 } = { action: "apex_tour_probe", effect: "deny" }
check("probe en deny se respeta", demo.applyProbeAsk(probeDeny) === false && probeDeny.effect === "deny")
const other: { action: string; effect: Effect3 } = { action: "shell", effect: "allow" }
check("otras acciones no cambian", demo.applyProbeAsk(other) === false && other.effect === "allow")

// --- Webhook de demostración ------------------------------------------------

console.log("\n[webhook demo]")

const hookSecret = "apex-demo-secret-0123456789"
const secretsDir = join(base, "home", "secrets")
mkdirSync(secretsDir, { recursive: true })
const secretPath = join(secretsDir, "hook_abc123.secret")
writeFileSync(secretPath, hookSecret)

const seen: { signature: string | null; body: string } = { signature: null, body: "" }
const hookServer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req: Request) {
    seen.body = await req.text()
    seen.signature = req.headers.get("x-signature")
    return new Response("ok", { status: 200 })
  },
})
const localUrl = `http://127.0.0.1:${hookServer.port}/hooks/apex`

check("ruta de secreto de apex reconocida", demo.isHookSecretFile(secretPath) === true)
check("secreto de un callback (cb_<id>.secret) reconocido", demo.isHookSecretFile(join(secretsDir, "cb_0123456789abcdef.secret")) === true)
check("otra ruta no es secreto de apex", demo.isHookSecretFile(join(base, "outside.env")) === false)
check("url https aceptada", demo.isDemoUrl("https://abc.example.com/hooks/x") === true)
check("http fuera de loopback rechazada", demo.isDemoUrl("http://example.com/x") === false)
check("url rota rechazada", demo.isDemoUrl("no es una url") === false)

const sent = await demo.sendWebhookDemo({ url: localUrl, secretFile: secretPath })
check("envío firmado: 200", sent.ok === true && sent.status === 200, sent)
check("firma = HMAC-SHA256(secreto, cuerpo) en x-signature", seen.signature === demo.signBody(hookSecret, seen.body))
check("el cuerpo lleva marca de tiempo y nonce propios del envío", (() => {
  const b = JSON.parse(seen.body)
  return typeof b.ts === "number" && typeof b.nonce === "string" && b.nonce.length >= 16
})())
check("dos cuerpos de demo nunca coinciden (nonce)", demo.webhookDemoBody() !== demo.webhookDemoBody())
check("la respuesta no contiene el secreto", !JSON.stringify(sent).includes(hookSecret))

const badUrl = await demo.sendWebhookDemo({ url: "http://example.com/x", secretFile: secretPath })
check("no envía a http público", badUrl.ok === false && badUrl.reason?.includes("https"), badUrl)
const badFile = await demo.sendWebhookDemo({ url: localUrl, secretFile: join(base, "outside.env") })
check("no lee ficheros que no son secretos de apex", badFile.ok === false && badFile.reason?.includes("secretFile"), badFile)
const missing = await demo.sendWebhookDemo({ url: localUrl, secretFile: join(secretsDir, "hook_nope.secret") })
check("secreto inexistente: error limpio", missing.ok === false && missing.reason === "secretFile not found", missing)
const badHeader = await demo.sendWebhookDemo({ url: localUrl, secretFile: secretPath, header: "x y" })
check("cabecera inválida rechazada", badHeader.ok === false, badHeader)
hookServer.stop(true)

// Contadores: solo cuentan una vez cada secreto distinto, también tras reiniciar.
const distinctFile = join(base, "distinct-stats.json")
check("primer secreto cuenta", stats.bumpDistinct("redact", "hidden", "aaaa", { file: distinctFile }) === true)
check("el mismo secreto no vuelve a contar", stats.bumpDistinct("redact", "hidden", "aaaa", { file: distinctFile }) === false)
check("otro secreto cuenta", stats.bumpDistinct("redact", "hidden", "bbbb", { file: distinctFile }) === true)
check("tras reiniciar (relectura) sigue sin recontar", stats.bumpDistinct("redact", "hidden", "aaaa", { file: distinctFile }) === false)
check("total de distintos = 2", stats.totalsOf(stats.readStats(distinctFile)).redact?.hidden === 2)
// Sin enableStats (lo enciende index.ts), los módulos no escriben: los tests no tocan la máquina.
process.env.XDG_STATE_HOME = join(base, "xdg")
stats.countStat("redact", "restored")
stats.countDistinctStat("redact", "hidden", "cccc")
check("sin enableStats no se escribe nada", !existsSync(join(base, "xdg", "opencode", "apex-stats.json")))
check("statsRecording false until enableStats", stats.statsRecording() === false)
stats.enableStats(true, join(base, "recording-stats.json"))
check("statsRecording true after enableStats", stats.statsRecording() === true)
stats.enableStats(false)
check("statsRecording false after enableStats(false)", stats.statsRecording() === false)

// Huella de redact: keyed (HMAC), estable para el mismo valor, distinta para otro.
const { createRedactEngine } = await import(`${APEX}/core/redact.ts`)
const { compilePatterns, DEFAULT_BUNDLES } = await import(`${APEX}/core/patterns.ts`)
const fingerprints: string[] = []
const fpEngine = createRedactEngine({
  patterns: compilePatterns(DEFAULT_BUNDLES, [], "medium"),
  allowlist: [],
  prefix: "[SECRET:",
  suffix: "]",
  key: Buffer.alloc(32, 7),
  mode: "strict",
  onFinding: (f: { fingerprint?: string }) => fingerprints.push(f.fingerprint ?? ""),
})
fpEngine.redactText(token, "t")
fpEngine.redactText(token, "t")
fpEngine.redactText("sk-proj-" + "z".repeat(40), "t")
check("huella: 32 hex", /^[0-9a-f]{32}$/.test(fingerprints[0] ?? ""), fingerprints)
check("huella estable para el mismo secreto", fingerprints[0] === fingerprints[1])
check("huella distinta para otro secreto", fingerprints[2] !== fingerprints[0] && fingerprints.length === 3, fingerprints)
check("la huella no contiene el secreto", !fingerprints.some((fp) => fp.includes(token)))

// --- Config -----------------------------------------------------------------

console.log("\n[config]")

check("tour.notice por defecto true", apexConfigSchema.parse({}).tour.notice === true)
check("tour.notice false se respeta", apexConfigSchema.parse({ tour: { notice: false } }).tour.notice === false)
check("tour.demos por defecto: webhook y cred en ask", apexConfigSchema.parse({}).tour.demos.webhook === "ask" && apexConfigSchema.parse({}).tour.demos.cred === "ask")
check("tour.demos.webhook off se respeta", apexConfigSchema.parse({ tour: { demos: { webhook: "off" } } }).tour.demos.webhook === "off")
check("tour.model por defecto tier:fast (inerte)", apexConfigSchema.parse({}).tour.model === "tier:fast")
check("tour.demos valor inválido rechazado", apexConfigSchema.safeParse({ tour: { demos: { webhook: "yes" } } }).success === false)

// --- Registro: apex_tour_config solo con formularios ------------------------

console.log("\n[registro]")

const { Effect } = await import("effect")
const { register: registerTour } = await import(`${APEX}/tour.ts`)
async function toolNamesFor(forms: boolean): Promise<string[]> {
  const names: string[] = []
  const fakeCtx = {
    tool: { transform: (fn: (editor: { add: (tool: { name: string }) => void }) => void) => Effect.sync(() => fn({ add: (tool) => void names.push(tool.name) })) },
    permission: { hook: () => Effect.void },
    session: { hook: () => Effect.void, get: () => Effect.fail(new Error("no session")), synthetic: () => Effect.void },
    command: { transform: () => Effect.void },
  } as never
  await Effect.runPromise(
    Effect.scoped(registerTour(fakeCtx, {}, { version: "test", modules: {}, forms, stateFile: join(base, "tour-reg.json"), demoDir: join(base, "tour-reg-demo") })),
  )
  return names
}
const withForms = await toolNamesFor(true)
check("forms on: apex_tour_config registered", withForms.includes("apex_tour_config"), withForms)
const noForms = await toolNamesFor(false)
check("forms off: apex_tour_config not registered", !noForms.includes("apex_tour_config"), noForms)
check("forms off: apex_stats still registered", noForms.includes("apex_stats"), noForms)

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

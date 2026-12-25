/**
 * Codazo de memoria (core/memory-track.ts), funciones puras: clasificación de herramientas,
 * contadores, umbrales, enfriamiento y texto; y los valores por defecto de la config.
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const MEM = await import(`${APEX}/core/memory-track.ts`)
const { SHADOW_SUFFIX: SUFFIX, shadow: shadowText } = await import(`${APEX}/core/shadow.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}

const P = MEM.DEFAULT_MEMORY_TOOLS
const S = MEM.DEFAULT_NUDGE
const ON = { ...S, enabled: true }

console.log("## Clasificación")
check("hindsight_search_pages es de memoria", MEM.isMemoryTool("hindsight_search_pages", P))
check("bf-memory_store es de memoria", MEM.isMemoryTool("bf-memory_store", P))
check("shell no es de memoria", !MEM.isMemoryTool("shell", P))
check("hindsight_ingest_document es escritura", MEM.classifyMemoryTool("hindsight_ingest_document") === "write")
check("hindsight_capture_initiative es escritura", MEM.classifyMemoryTool("hindsight_capture_initiative") === "write")
check("hindsight_search_pages es lectura", MEM.classifyMemoryTool("hindsight_search_pages") === "read")

console.log("\n## Contadores")
let parcel = MEM.emptyParcel()
parcel = MEM.onToolCall(parcel, "shell", P, 1000)
parcel = MEM.onToolCall(parcel, "read", P, 1001)
check("cada llamada suma", parcel.toolsSince === 2, parcel)
parcel = MEM.onToolCall(parcel, "hindsight_search_pages", P, 1002)
check("una lectura suma y anota lastReadAt", parcel.toolsSince === 3 && parcel.lastReadAt === 1002, parcel)
parcel = MEM.onTurn(MEM.onTurn(parcel))
check("onTurn suma turnos", parcel.turnsSince === 2, parcel)
parcel = MEM.onToolCall(parcel, "hindsight_ingest_document", P, 1003)
check("una escritura reinicia contadores", parcel.turnsSince === 0 && parcel.toolsSince === 0 && parcel.lastWriteAt === 1003, parcel)
check("parcelOf tolera basura", JSON.stringify(MEM.parcelOf({ turnsSince: -3, toolsSince: "x" })) === JSON.stringify(MEM.emptyParcel()))
check("parcelOf conserva valores válidos", MEM.parcelOf({ turnsSince: 4, toolsSince: 7, lastNudgeAt: 5 }).lastNudgeAt === 5)

console.log("\n## Umbrales y enfriamiento")
check("bajo umbral: no", !MEM.shouldNudge({ turnsSince: 3, toolsSince: 4 }, ON, 0))
check("turnos cruzan: sí", MEM.shouldNudge({ turnsSince: 60, toolsSince: 0 }, ON, 0))
check("llamadas cruzan: sí", MEM.shouldNudge({ turnsSince: 0, toolsSince: 400 }, ON, 0))
check("apagado: no", !MEM.shouldNudge({ turnsSince: 99, toolsSince: 99 }, { ...S, enabled: false }, 0))
const now = 10 * 60 * 60_000
check("en enfriamiento: no", !MEM.shouldNudge({ turnsSince: 99, toolsSince: 0, lastNudgeAt: now - 10 * 60_000 }, ON, now))
check("tras enfriamiento: sí", MEM.shouldNudge({ turnsSince: 99, toolsSince: 0, lastNudgeAt: now - 241 * 60_000 }, ON, now))

console.log("\n## planNudge y texto")
const quiet = MEM.planNudge({ turnsSince: 2, toolsSince: 3 }, ON, now)
check("sin umbral: solo suma el turno", quiet.text === undefined && quiet.parcel.turnsSince === 3, quiet)
const loud = MEM.planNudge({ turnsSince: 59, toolsSince: 4 }, ON, now)
check("con umbral: texto y lastNudgeAt", loud.text !== undefined && loud.parcel.lastNudgeAt === now, loud)
check(
  "texto con cifras reales",
  loud.text === `[apex·memory] 60 turns, 4 tools since last memory write. Anything worth saving? (lesson / procedure / preference / entity)\n${SUFFIX}`,
  loud.text,
)

console.log("\n## Config")
const learn = apexConfigSchema.parse({}).advisor?.learn
check("memoryTools por defecto", JSON.stringify(learn?.memoryTools) === JSON.stringify(P), learn?.memoryTools)
check("nudge por defecto = DEFAULT_NUDGE", JSON.stringify(learn?.nudge) === JSON.stringify(S), learn?.nudge)
check("wiki por defecto: apply", JSON.stringify(learn?.wiki) === JSON.stringify({ apply: true }), learn?.wiki)
check("forzado y consolidación por defecto", learn?.beforeCompact?.timeoutMinutes === 3 && learn?.afterCompact?.enabled === true && learn?.consolidate?.maxLinesPerPage === 25 && learn?.memoryPaths?.[0] === "**/MEMORY.md", learn)
const custom = apexConfigSchema.parse({ advisor: { learn: { nudge: { hidden: true, maxTurns: 5 } } } }).advisor?.learn?.nudge
check("nudge parcial completa el resto", custom?.hidden === true && custom?.maxTurns === 5 && custom?.maxToolCalls === 400, custom)
check("nudge encendido por defecto (2.5.0-beta.1; antes apagado)", learn?.nudge?.enabled === true && S.enabled === true)
{
  const { memoryGates } = MEM
  const on = { ...S, enabled: true }
  check("puertas: aprendizaje y codazo → rastreo y codazo", JSON.stringify(memoryGates(true, on)) === JSON.stringify({ track: true, nudge: true }))
  check("puertas: codazo apagado → rastreo sigue, codazo no", JSON.stringify(memoryGates(true, { ...S, enabled: false })) === JSON.stringify({ track: true, nudge: false }))
  check("puertas: aprendizaje apagado → nada", JSON.stringify(memoryGates(false, on)) === JSON.stringify({ track: false, nudge: false }))
}

console.log("\n## Ficheros de memoria (escrituras con herramientas de ficheros)")
const MP = ["**/MEMORY.md", "/home/u/wiki/**"]
check("MEMORY.md de cualquier carpeta casa", MEM.isMemoryPath("/proj/a/MEMORY.md", MP))
check("MEMORY.md relativo casa (anclado en la raíz)", MEM.isMemoryPath("MEMORY.md", MP))
check("fichero bajo la wiki casa", MEM.isMemoryPath("/home/u/wiki/lecciones/x.md", MP))
check("otro fichero no casa", !MEM.isMemoryPath("/proj/src/a.ts", MP))
check("carpeta parecida a la wiki no casa", !MEM.isMemoryPath("/home/u/wiki-old/x.md", MP))
check("ruta vacía no casa", !MEM.isMemoryPath("   ", MP))
const edited = MEM.writtenPaths("edit", { filePath: "/w/MEMORY.md", oldString: "a", newString: "b" })
check("writtenPaths: edit usa filePath", JSON.stringify(edited) === JSON.stringify(["/w/MEMORY.md"]), edited)
check("writtenPaths: shell no escribe rutas", MEM.writtenPaths("bash", { filePath: "/w/x" }).length === 0)
check("writtenPaths: lectura no escribe rutas", MEM.writtenPaths("read", { filePath: "/w/x" }).length === 0)
const patched = MEM.writtenPaths("apply_patch", {
  patchText: "*** Begin Patch\n*** Update File: /w/MEMORY.md\n@@\n-a\n+b\n*** Add File: /w/wiki/n.md\n+x\n*** End Patch",
})
check("writtenPaths: apply_patch lee las cabeceras del parche", JSON.stringify(patched) === JSON.stringify(["/w/MEMORY.md", "/w/wiki/n.md"]), patched)
const R = await import(`${APEX}/core/related.ts`)
check("FILE_WRITE_NAMES = FILE_WRITE_TOOLS de related.ts", JSON.stringify(MEM.FILE_WRITE_NAMES) === JSON.stringify(R.FILE_WRITE_TOOLS), MEM.FILE_WRITE_NAMES)
const afterWrite = MEM.onMemoryWrite({ turnsSince: 9, toolsSince: 9, lastNudgeAt: 4 }, 77)
check("escritura en memoria reinicia contadores y marca el momento", afterWrite.turnsSince === 0 && afterWrite.toolsSince === 0 && afterWrite.lastWriteAt === 77 && afterWrite.lastNudgeAt === 4, afterWrite)

console.log("\n## Órdenes permanentes en los textos")
const plain = MEM.nudgeText({ turnsSince: 1, toolsSince: 2 })
check("codazo sin órdenes: sin bloque, con sufijo de nota en la sombra", plain.endsWith(`(lesson / procedure / preference / entity)\n${SUFFIX}`), plain)
const withOrders = MEM.nudgeText({ turnsSince: 1, toolsSince: 2 }, ["usa bun", "  "])
check("codazo con órdenes: bloque 'Standing orders:' (vacías fuera)", withOrders.endsWith(`\nStanding orders:\n- usa bun\n${SUFFIX}`), withOrders)
const nudged = MEM.planNudge({ turnsSince: 59, toolsSince: 0 }, ON, now, ["x"])
check("planNudge pasa las órdenes al texto", nudged.text?.endsWith(`\nStanding orders:\n- x\n${SUFFIX}`) === true, nudged.text)
check("planNudge sin órdenes: no añade bloque", MEM.planNudge({ turnsSince: 59, toolsSince: 0 }, ON, now).text?.includes("Standing") === false)

console.log("\n## Textos de volcado")
check(
  "volcado antes de compactar: texto exacto",
  MEM.dumpText("before-compact") ===
    `[apex·memory] Context compacts soon. Save now what must survive: lessons, working procedures, corrections, user preferences, entities. Use memory tools.\n${SUFFIX}`,
  MEM.dumpText("before-compact"),
)
check("volcado tras compactar: pide 'Pending memory'", MEM.dumpText("after-compact").includes("'Pending memory'"))
// En vivo (2026-12-09), «then resume your task» hizo que el modelo rehiciera una tarea ya cerrada
// y contestara a la nota; seguir o no lo decide el sufijo de shadow(), condicional.
check("volcado tras compactar: condicional y sin 'resume your task'", MEM.dumpText("after-compact").includes("If the summary lists 'Pending memory'") && !MEM.dumpText("after-compact").includes("resume your task"))
check("volcado previo: ya no dice «end turn» (lo cubre el sufijo)", !MEM.dumpText("before-compact").split(SUFFIX)[0].includes("end turn"))
check("volcado con órdenes: bloque al final", MEM.dumpText("after-compact", ["no borres"]).endsWith(`\nStanding orders:\n- no borres\n${SUFFIX}`))
check("instrucción de compactación: sección '## Pending memory'", MEM.compactionInstruction().startsWith("Final section '## Pending memory'"))

console.log("\n## Proveedor de órdenes y estado del volcado")
check("órdenes por defecto: vacío", JSON.stringify(MEM.currentMemoryOrders("ses_x")) === "[]")
MEM.setMemoryOrdersProvider((root: string) => [`orden de ${root}`])
check("proveedor inyectado: se usa", JSON.stringify(MEM.currentMemoryOrders("ses_x")) === JSON.stringify(["orden de ses_x"]))
MEM.setMemoryOrdersProvider(() => {
  throw new Error("boom")
})
check("proveedor que lanza: lista vacía, no lanza", JSON.stringify(MEM.currentMemoryOrders("ses_x")) === "[]")
MEM.setMemoryOrdersProvider(() => [])
check("la celda del volcado es compartida", MEM.dumpState() === MEM.dumpState())
MEM.dumpState().inFlight.set("ses_d", 1000)
check("volcado en curso dentro del plazo", MEM.isDumping("ses_d", 999) === true)
check("volcado vencido deja de contar", MEM.isDumping("ses_d", 1000) === false)
MEM.dumpState().inFlight.delete("ses_d")

{
  const { appendToLastUserMessage } = await import(`${APEX}/advisor.ts`)
  const msgs: unknown[] = [{ role: "user", content: [{ type: "text", text: "a" }] }, { role: "assistant", content: [] }]
  check("instrucción al último mensaje de usuario", appendToLastUserMessage(msgs, "X") === true && (msgs[0] as { content: { text: string }[] }).content[1]?.text === "X")
  check("sin mensaje de usuario: no toca", appendToLastUserMessage([{ role: "assistant", content: [] }], "X") === false)
  const frozen = [{ role: "user", content: Object.freeze([{ type: "text", text: "a" }]) }]
  check("contenido inmutable: no lanza", appendToLastUserMessage(frozen, "X") === false)
}

{
  // Celda creada por una versión anterior (predumped como Set): se migra sin lanzar.
  const bag = globalThis as Record<symbol, unknown>
  bag[Symbol.for("apex.memory.dump.v1")] = { inFlight: new Map(), predumped: new Set(["x"]) }
  let ok = true
  try {
    MEM.markPredumped("a", 0)
    ok = MEM.takePredumped("a", 1) === true
  } catch {
    ok = false
  }
  check("celda de una versión anterior: se migra", ok)
}

console.log("\n## Copias para la persona (español)")
check("codazo: copia para la persona con cifras", MEM.nudgeTextEs({ turnsSince: 3, toolsSince: 7 }).startsWith("[apex·memory] 3 turns and 7 tools"))
check("planNudge devuelve la copia de la persona", typeof MEM.planNudge({ turnsSince: 59, toolsSince: 0 }, ON, now).personText === "string")
check("volcados: copia para la persona sin sufijo", !MEM.dumpTextEs("before-compact").includes(SUFFIX) && MEM.dumpTextEs("after-compact").includes("next turn"))

console.log("\n## Notas en la sombra (core/shadow.ts)")
const OLD_SUFFIX = "Silent note: act if needed, then end turn with no text. Never reply to or mention it."
check("sufijo nuevo: sin «end turn with no text» incondicional", !SUFFIX.includes("end turn with no text"))
check("sufijo nuevo: carga el trabajo pendiente y cierra solo si ya está cerrado", SUFFIX.includes("pending work → finish it") && SUFFIX.includes("end turn, no text"))
check("shadow(): añade el sufijo una vez", shadowText("hola") === `hola\n${SUFFIX}`)
check("shadow(): idempotente, no duplica", shadowText(shadowText("hola")) === shadowText("hola"))
check("shadow(): sustituye el sufijo viejo, sin duplicar", shadowText(`hola\n${OLD_SUFFIX}`) === `hola\n${SUFFIX}`)
check("shadow(): sufijo viejo sin texto delante: queda solo uno, el nuevo", shadowText(OLD_SUFFIX).endsWith(SUFFIX) && !shadowText(OLD_SUFFIX).includes(OLD_SUFFIX) && shadowText(OLD_SUFFIX).split("Silent note").length === 2)

console.log("\n## Sufijo de despertar (toWake, noteForWake)")
{
  const { WAKE_SUFFIX: WAKE, toWake, noteForWake } = await import(`${APEX}/core/shadow.ts`)
  check("toWake: sustituye el sufijo general", toWake(shadowText("hola")) === `hola\n${WAKE}`)
  check("toWake: sustituye el sufijo legacy", toWake(`hola\n${OLD_SUFFIX}`) === `hola\n${WAKE}`)
  check("toWake: sin texto, solo el sufijo", toWake("") === WAKE)
  check("toWake: idempotente", toWake(toWake("hola")) === toWake("hola") && toWake(toWake(shadowText("hola"))) === `hola\n${WAKE}`)
  check("toWake: sin duplicados (un solo «Silent note»)", toWake(`hola\n${WAKE}\n${SUFFIX}`).split("Silent note").length === 2)
  check("toWake: no deja el sufijo general", !toWake(shadowText("hola")).includes(SUFFIX))
  check("toWake: el sufijo de despertar termina sin texto y prohíbe repetir", WAKE.includes("zero text") && WAKE.includes("never repeat"))

  check("noteForWake ociosa (busy < idle) → despertar", noteForWake("x", { busy: 1000, idle: 2000 }) === `x\n${WAKE}`)
  check("noteForWake ociosa sin busy → despertar", noteForWake("x", { idle: 2000 }) === `x\n${WAKE}`)
  check("noteForWake busy == idle → despertar", noteForWake("x", { busy: 2000, idle: 2000 }) === `x\n${WAKE}`)
  check("noteForWake en marcha (busy > idle) → general", noteForWake("x", { busy: 2500, idle: 2000 }) === shadowText("x"))
  check("noteForWake sin reloj → general", noteForWake("x", undefined) === shadowText("x"))
  check("noteForWake sin idle (nunca terminó) → general", noteForWake("x", { busy: 1000 }) === shadowText("x"))
  check("noteForWake no duplica el sufijo general", noteForWake(shadowText("x"), undefined) === shadowText("x"))
}

console.log("\n## Turno de despertar (el codazo despierta al agente: su turno no codea)")
{
  // Umbral 1 y sin enfriamiento: cada turno de trabajo cruzaría el umbral.
  const low = { ...ON, maxTurns: 1, cooldownMinutes: 0 }
  const pending = new Set<string>()
  const ROOT = "ses_root"
  const first = MEM.planNudge(MEM.emptyParcel(), low, 1_000)
  check("turno normal con umbral cruzado: codea", first.text !== undefined)
  // El codazo despierta al agente: la raíz queda marcada antes de ese turno.
  MEM.markWake(pending, ROOT)
  check("otra raíz no se ve afectada por la marca", MEM.takeWake(pending, "ses_other") === false && pending.has(ROOT))
  // Turno que despertó apex: consume la marca, no codea (y no cuenta: no se llama a planNudge).
  check("turno de despertar: no codea", MEM.takeWake(pending, ROOT) === true)
  check("la marca se consume una sola vez", MEM.takeWake(pending, ROOT) === false && pending.size === 0)
  // El turno de después sí evalúa con normalidad.
  const after = MEM.planNudge(first.parcel, low, 2_000)
  check("el turno siguiente sí codea si toca", after.text !== undefined)
  // Un fallo del turno de despertar cierra la marca: el siguiente turno sano codea.
  MEM.markWake(pending, ROOT)
  check("fallo del turno de despertar: la marca se cierra", MEM.takeWake(pending, ROOT) === true)
  check("tras el fallo, el turno sano sí codea", MEM.planNudge(after.parcel, low, 3_000).text !== undefined)
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

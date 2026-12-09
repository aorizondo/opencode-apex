/**
 * Codazo de memoria (core/memory-track.ts), funciones puras: clasificación de herramientas,
 * contadores, umbrales, enfriamiento y texto; y los valores por defecto de la config.
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const MEM = await import(`${APEX}/core/memory-track.ts`)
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
check("bajo umbral: no", !MEM.shouldNudge({ turnsSince: 3, toolsSince: 4 }, S, 0))
check("turnos cruzan: sí", MEM.shouldNudge({ turnsSince: 15, toolsSince: 0 }, S, 0))
check("llamadas cruzan: sí", MEM.shouldNudge({ turnsSince: 0, toolsSince: 20 }, S, 0))
check("apagado: no", !MEM.shouldNudge({ turnsSince: 99, toolsSince: 99 }, { ...S, enabled: false }, 0))
const now = 10 * 60 * 60_000
check("en enfriamiento: no", !MEM.shouldNudge({ turnsSince: 99, toolsSince: 0, lastNudgeAt: now - 10 * 60_000 }, S, now))
check("tras enfriamiento: sí", MEM.shouldNudge({ turnsSince: 99, toolsSince: 0, lastNudgeAt: now - 31 * 60_000 }, S, now))

console.log("\n## planNudge y texto")
const quiet = MEM.planNudge({ turnsSince: 2, toolsSince: 3 }, S, now)
check("sin umbral: solo suma el turno", quiet.text === undefined && quiet.parcel.turnsSince === 3, quiet)
const loud = MEM.planNudge({ turnsSince: 14, toolsSince: 4 }, S, now)
check("con umbral: texto y lastNudgeAt", loud.text !== undefined && loud.parcel.lastNudgeAt === now, loud)
check(
  "texto con cifras reales",
  loud.text === "[apex·memory] 15 turns, 4 tools since last memory write. Check: anything worth saving? (lesson / procedure / preference / entity)",
  loud.text,
)

console.log("\n## Config")
const learn = apexConfigSchema.parse({}).advisor?.learn
check("memoryTools por defecto", JSON.stringify(learn?.memoryTools) === JSON.stringify(P), learn?.memoryTools)
check("nudge por defecto = DEFAULT_NUDGE", JSON.stringify(learn?.nudge) === JSON.stringify(S), learn?.nudge)
check("wiki por defecto: apply", JSON.stringify(learn?.wiki) === JSON.stringify({ apply: true }), learn?.wiki)
check("forzado y consolidación por defecto", learn?.beforeCompact?.timeoutMinutes === 3 && learn?.afterCompact?.enabled === true && learn?.consolidate?.maxLinesPerPage === 25 && learn?.memoryPaths?.[0] === "**/MEMORY.md", learn)
const custom = apexConfigSchema.parse({ advisor: { learn: { nudge: { hidden: true, maxTurns: 5 } } } }).advisor?.learn?.nudge
check("nudge parcial completa el resto", custom?.hidden === true && custom?.maxTurns === 5 && custom?.maxToolCalls === 20, custom)

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

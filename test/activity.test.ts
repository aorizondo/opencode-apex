/**
 * `core/activity.ts` — filtro de la actividad del árbol y cursor del advisor.
 *
 * Lo que importa: el razonamiento no sale, las salidas de herramienta no salen, las
 * llamadas repetidas se agrupan, el redact se aplica, y el cursor deja pendiente lo que
 * no cabe en el presupuesto sin perderlo.
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const A = await import(`${APEX}/core/activity.ts`)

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

const messages = [
  { id: "m1", type: "user", payload: { text: "arregla el puerto 8080" } },
  {
    id: "m2",
    type: "assistant",
    content: [
      { type: "reasoning", text: "razonamiento interno que no debe salir" },
      { type: "text", text: "Listo, lo cambié." },
      { type: "tool", name: "bash", state: { status: "completed", input: { command: "ls" }, content: [{ type: "text", text: "SALIDA LARGA" }] } },
      { type: "tool", name: "bash", state: { status: "completed", input: { command: "ls" } } },
      { type: "tool", name: "edit", state: { status: "error", input: { file: "a.ts" }, error: { message: "boom\nsegunda línea" } } },
    ],
  },
  { id: "m3", type: "synthetic", payload: { text: "[apex · aviso]" } },
]

// ===========================================================================
console.log("\n## Filtro")

const items = A.activityItems(messages)
check("solo usuario y agente; sintéticos fuera", items.length === 2 && items[0].id === "m1" && items[1].id === "m2")
check("el usuario sale literal", items[0].lines[0] === "[usuario] arregla el puerto 8080")
const joined = items.flatMap((item: { lines: string[] }) => item.lines).join("\n")
check("el razonamiento no sale", !joined.includes("razonamiento interno"))
check("la salida de herramienta no sale", !joined.includes("SALIDA LARGA"))
check("el texto final del agente sale", joined.includes("[agente] Listo, lo cambié."))
check("llamadas repetidas se agrupan", joined.includes("[herramienta] bash {\"command\":\"ls\"} · completed ×2"))
check("error: primer renglón y estado", joined.includes("[herramienta] edit {\"file\":\"a.ts\"} · error · boom"))
check("el segundo renglón del error no sale", !joined.includes("segunda línea"))

const redacted = A.activityItems(messages, (text: string) => text.replaceAll("8080", "[REDACTED]"))
check("el redact se aplica a cada renglón", redacted[0].lines[0] === "[usuario] arregla el puerto [REDACTED]")

check("clip corta con puntos suspensivos", A.clip("a".repeat(20), 10) === `${"a".repeat(9)}…`)
check("clip deja lo corto tal cual", A.clip("hola  mundo", 50) === "hola mundo")
check(
  "herramienta sin argumentos ni error",
  A.toolLine({ name: "read", state: { status: "running" } }) === "[herramienta] read · running",
)

// ===========================================================================
console.log("\n## Cursor y presupuesto")

const small = Array.from({ length: 5 }, (_, i) => ({ id: String.fromCharCode(97 + i), lines: ["[usuario] " + "x".repeat(40)] }))
// Cada bloque cuesta 51 caracteres: dos caben en 110, tres no.

const first = A.takeActivity(items, undefined, 10_000)
check("primera vez: todo lo que cabe, cursor al último", first.cursor === "m2" && first.taken === 2 && first.pending === 0)

const next = A.takeActivity(items, "m1", 10_000)
check("con cursor: solo lo posterior", next.taken === 1 && next.cursor === "m2" && next.text.includes("[agente]"))

const none = A.takeActivity(items, "m2", 10_000)
check("nada nuevo: texto vacío y cursor igual", none.text === "" && none.taken === 0 && none.cursor === "m2")

const tail = A.takeActivity(small, "no-existe", 110)
check("cursor desconocido: lo más reciente que quepa", tail.cursor === "e" && tail.taken === 2 && tail.pending === 0)

const forward = A.takeActivity(small, "a", 110)
check(
  "con cursor y sin espacio: avanza hasta lo que cabe",
  forward.cursor === "c" && forward.taken === 2 && forward.pending === 2,
  JSON.stringify({ cursor: forward.cursor, taken: forward.taken, pending: forward.pending }),
)
const rest = A.takeActivity(small, forward.cursor, 110)
check("lo pendiente sale en la siguiente activación", rest.cursor === "e" && rest.taken === 2 && rest.pending === 0)

const bigItem = { id: "big", lines: ["x".repeat(500)] }
const solo = A.takeActivity([bigItem], undefined, 10)
check("un bloque mayor que el presupuesto se incluye igualmente", solo.cursor === "big" && solo.taken === 1)
const withBig = [{ id: "a", lines: ["[usuario] a"] }, bigItem, { id: "after", lines: ["[usuario] corto"] }]
const stepOne = A.takeActivity(withBig, "a", 10)
check("hacia delante, el bloque grande va solo y el cursor avanza", stepOne.cursor === "big" && stepOne.taken === 1 && stepOne.pending === 1)
const stepTwo = A.takeActivity(withBig, stepOne.cursor, 10)
check("el cursor no se atasca en el bloque grande", stepTwo.cursor === "after" && stepTwo.taken === 1 && stepTwo.pending === 0)

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

/**
 * Formulario del paso 8 del tour (core/tour-config-form.ts): borrador, lectura de la respuesta y
 * texto de la elección. Sin red ni registro: solo funciones puras.
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const C = await import(`${APEX}/core/tour-config-form.ts`)
const F = await import(`${APEX}/core/ui-forms.ts`)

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

const modules = { swarm: true, guard: false, idleCompact: false, redact: true }
const known = Object.keys(modules)

console.log("\n## Borrador")

const draft = C.tourConfigDraft(modules, true)
const [modulesField, modeField] = draft.fields
check("dos campos: módulos y modo del advisor", draft.fields.length === 2)
check("casillas por módulo, marcadas las encendidas", modulesField.type === "multiselect" && JSON.stringify(modulesField.default) === JSON.stringify(["swarm", "redact"]))
check("una opción por módulo", modulesField.options.length === known.length)
check("campo de módulos no obligatorio (desmarcar todo vale)", modulesField.required === false)
check("modo del advisor: elección única con decisive por defecto", modeField.type === "string" && modeField.default === "decisive" && modeField.options.length === 2)
check("borrador con decisive false marca annotate", C.tourConfigDraft(modules, false).fields[1].default === "annotate")
check("el tipo de formulario es de tour, no de aprendizaje", F.TOUR_CONFIG_KIND === "tour-config")

console.log("\n## Respuesta")

const ok = C.parseTourConfig({ [C.TOUR_MODULES_KEY]: ["swarm", "guard"], [C.TOUR_DECISIVE_KEY]: "annotate" }, known)
check("respuesta válida: módulos y modo", ok !== null && JSON.stringify(ok.modules) === JSON.stringify(["swarm", "guard"]) && ok.decisive === false)
const none = C.parseTourConfig({ [C.TOUR_DECISIVE_KEY]: "decisive" }, known)
check("módulos ausentes cuentan como ninguno", none !== null && none.modules.length === 0 && none.decisive === true)
check("sin respuesta (null o no objeto): inválida", C.parseTourConfig(null, known) === null && C.parseTourConfig("x", known) === null)
check("módulo desconocido: inválida", C.parseTourConfig({ [C.TOUR_MODULES_KEY]: ["nope"], [C.TOUR_DECISIVE_KEY]: "decisive" }, known) === null)
check("modo fuera de las opciones: inválida", C.parseTourConfig({ [C.TOUR_MODULES_KEY]: [], [C.TOUR_DECISIVE_KEY]: "maybe" }, known) === null)
check("módulos no lista de texto: inválida", C.parseTourConfig({ [C.TOUR_MODULES_KEY]: "swarm", [C.TOUR_DECISIVE_KEY]: "decisive" }, known) === null)
const dup = C.parseTourConfig({ [C.TOUR_MODULES_KEY]: ["swarm", "swarm"], [C.TOUR_DECISIVE_KEY]: "decisive" }, known)
check("repetidos se quitan", dup !== null && dup.modules.length === 1)

console.log("\n## Texto de la elección")

const notice = C.tourConfigNotice({ modules: ["swarm"], decisive: false }, known)
check("persona: dice que no se aplica nada", notice.person.includes("Nothing is applied yet"))
check("persona: lista lo encendido y el modo", notice.person.includes("modules on: swarm") && notice.person.includes("only annotates"))
check("modelo: lista apagados y pide aprobación", notice.model.includes("off: guard, idleCompact, redact") && notice.model.includes("after their approval"))
check("sin módulos encendidos: dice none", C.tourConfigNotice({ modules: [], decisive: true }, known).person.includes("modules on: none"))

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

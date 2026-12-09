/**
 * `core/memory-orders.ts` — órdenes permanentes: alta, baja, ámbitos (session / project / global),
 * validación, texto para el contexto y fichero corrupto.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const O = await import(`${APEX}/core/memory-orders.ts`)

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

const throws = (fn: () => unknown): boolean => {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

const dir = mkdtempSync(join(tmpdir(), "apex-orders-"))
try {
  console.log("\n## Alta")

  const s1 = O.addOrder(dir, { topic: "Procedimientos", instruction: "guárdalo como lección", scope: "session", rootID: "ses_A" }, 1000)
  const p1 = O.addOrder(dir, { topic: "Despliegues", instruction: "anota el dominio", scope: "project", project: "/work/app" }, 2000)
  const g1 = O.addOrder(dir, { topic: "Preferencias", instruction: "guarda cuando diga algo de estilo", scope: "global" }, 3000)
  check("ids distintos", new Set([s1.id, p1.id, g1.id]).size === 3)
  check("session guarda rootID y no project", s1.rootID === "ses_A" && s1.project === undefined)
  check("project guarda project y no rootID", p1.project === "/work/app" && p1.rootID === undefined)
  check("global no guarda ni rootID ni project", g1.rootID === undefined && g1.project === undefined)
  check("createdAt viene del parámetro", s1.createdAt === 1000 && p1.createdAt === 2000)
  check("orders.json existe en la carpeta", readFileSync(join(dir, "orders.json"), "utf8").includes(s1.id))

  check("session sin rootID lanza", throws(() => O.addOrder(dir, { topic: "t", instruction: "i", scope: "session" })))
  check("project sin project lanza", throws(() => O.addOrder(dir, { topic: "t", instruction: "i", scope: "project" })))
  check("topic vacío lanza", throws(() => O.addOrder(dir, { topic: "  ", instruction: "i", scope: "global" })))
  check("instruction vacía lanza", throws(() => O.addOrder(dir, { topic: "t", instruction: "", scope: "global" })))
  check("ámbito inválido lanza", throws(() => O.addOrder(dir, { topic: "t", instruction: "i", scope: "team" as never })))

  console.log("\n## Ámbitos")

  const other = O.addOrder(dir, { topic: "Otra sesión", instruction: "no la veas", scope: "session", rootID: "ses_B" })
  const otherProject = O.addOrder(dir, { topic: "Otro proyecto", instruction: "no lo veas", scope: "project", project: "/work/other" })

  const mine = O.ordersFor(dir, { rootID: "ses_A", project: "/work/app" }).map((o: { id: string }) => o.id)
  check("session A ve su orden de sesión", mine.includes(s1.id))
  check("no ve la orden de sesión de otra raíz", !mine.includes(other.id))
  check("ve la orden de su proyecto", mine.includes(p1.id))
  check("no ve la de otro proyecto", !mine.includes(otherProject.id))
  check("ve la global", mine.includes(g1.id))
  check("otra raíz en el mismo proyecto ve la de proyecto y no la de sesión A", (() => {
    const ids = O.ordersFor(dir, { rootID: "ses_C", project: "/work/app" }).map((o: { id: string }) => o.id)
    return ids.includes(p1.id) && ids.includes(g1.id) && !ids.includes(s1.id)
  })())
  check("sin project no aplican las de proyecto", !O.ordersFor(dir, { rootID: "ses_A" }).some((o: { id: string }) => o.id === p1.id))
  check("sin rootID no aplican las de sesión", !O.ordersFor(dir, { project: "/work/app" }).some((o: { id: string }) => o.id === s1.id))
  check("sin fichero: lista vacía de otra wiki", O.ordersFor(join(dir, "nada"), { rootID: "x", project: "y" }).length === 0)

  console.log("\n## Baja")

  check("quitar una orden existente devuelve true", O.removeOrder(dir, g1.id) === true)
  check("tras quitarla ya no aplica", !O.ordersFor(dir, { rootID: "ses_A", project: "/work/app" }).some((o: { id: string }) => o.id === g1.id))
  check("quitar una inexistente devuelve false", O.removeOrder(dir, "nope") === false)
  check("las demás siguen", O.ordersFor(dir, { rootID: "ses_A", project: "/work/app" }).length === 2)

  console.log("\n## Texto para el contexto")

  const text = O.ordersText(O.ordersFor(dir, { rootID: "ses_A", project: "/work/app" }))
  check("una línea por orden con «- topic: instruction»", text === "- Procedimientos: guárdalo como lección\n- Despliegues: anota el dominio", JSON.stringify(text))
  check("sin órdenes: cadena vacía", O.ordersText([]) === "")

  console.log("\n## Fichero corrupto")

  const clean = mkdtempSync(join(tmpdir(), "apex-orders-clean-"))
  try {
    const cleaned = O.addOrder(clean, { topic: " A\n  B ", instruction: "x\ny", scope: "global" })
    check("topic e instruction se limpian de saltos", cleaned.topic === "A B" && cleaned.instruction === "x y", JSON.stringify(cleaned))
  } finally {
    rmSync(clean, { recursive: true, force: true })
  }

  const bad = mkdtempSync(join(tmpdir(), "apex-orders-bad-"))
  try {
    writeFileSync(join(bad, "orders.json"), "{ no es json")
    check("consulta con fichero corrupto: lista vacía, no revienta", O.ordersFor(bad, { rootID: "a" }).length === 0)
    check("alta sobre fichero corrupto lanza y no lo pisa", throws(() => O.addOrder(bad, { topic: "t", instruction: "i", scope: "global" })) && readFileSync(join(bad, "orders.json"), "utf8") === "{ no es json")
  } finally {
    rmSync(bad, { recursive: true, force: true })
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

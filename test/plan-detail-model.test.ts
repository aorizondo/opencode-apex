/**
 * Detail reads of the Desktop plan panel (gui/plan-detail-model.ts): late answers never overwrite newer ones, and a plan
 * update during a read reads once more when it ends.
 * Ejecutar: bun test/plan-detail-model.test.ts
 */

import { DetailSlots } from "../gui/plan-detail-model.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

console.log("1. open, answer")
{
  const slots = new DetailSlots()
  const seq = slots.start("ses_a")
  check("abrir: estado cargando", slots.view("ses_a")?.state === "loading")
  check("respuesta del read vigente: se aplica", slots.finish("ses_a", seq, { state: "ready", markdown: "# x" }) === "none" && slots.view("ses_a")?.state === "ready")
  check("sin plan update: no hay segunda lectura", slots.updated("ses_a") === "read")
}

console.log("2. respuesta tardía de un read anterior")
{
  const slots = new DetailSlots()
  const first = slots.start("ses_a")
  const second = slots.start("ses_a")
  check("el segundo read tiene número mayor", second > first)
  check("la respuesta vieja no se aplica", slots.finish("ses_a", first, { state: "ready", markdown: "viejo" }) === "none" && slots.view("ses_a")?.state === "loading")
  slots.finish("ses_a", second, { state: "ready", markdown: "nuevo" })
  check("la respuesta nueva queda", JSON.stringify(slots.view("ses_a")) === JSON.stringify({ state: "ready", markdown: "nuevo" }))
  check("una respuesta vieja tardía no pisa la nueva", slots.finish("ses_a", first, { state: "failed" }) === "none" && slots.view("ses_a")?.state === "ready")
}

console.log("3. plan update durante un read")
{
  const slots = new DetailSlots()
  const seq = slots.start("ses_a")
  check("update con read en curso: espera (marca obsoleto)", slots.updated("ses_a") === "wait")
  check("al terminar el read: pide otro", slots.finish("ses_a", seq, { state: "ready", markdown: "x" }) === "again")
  const next = slots.start("ses_a")
  check("el segundo read limpia la marca", slots.finish("ses_a", next, { state: "ready", markdown: "y" }) === "none")
}

console.log("4. cerrar y actualizar")
{
  const slots = new DetailSlots()
  const seq = slots.start("ses_a")
  slots.close("ses_a")
  check("cerrado: la respuesta se descarta", slots.finish("ses_a", seq, { state: "ready", markdown: "x" }) === "none" && slots.view("ses_a") === undefined)
  check("cerrado: un update no hace nada", slots.updated("ses_a") === "none" && slots.isOpen("ses_a") === false)
  check("sesiones distintas son independientes", (() => {
    const s = new DetailSlots()
    const a = s.start("ses_a")
    s.start("ses_b")
    return s.finish("ses_a", a, { state: "failed" }) === "none" && s.view("ses_a")?.state === "failed" && s.view("ses_b")?.state === "loading"
  })())
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

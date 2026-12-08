/**
 * Aprendizaje: almacén de propuestas, registro, skills aprendidas, copias y vuelta atrás.
 * Directorio temporal (inyectable): nada toca el estado de OpenCode.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const S = await import(`${APEX}/core/learn-store.ts`)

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

const dir = mkdtempSync(join(tmpdir(), "apex-learn-store-"))
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0)

try {
  // =========================================================================
  console.log("\n## Cola de propuestas")

  check("cola vacía al principio", S.readProposals(dir).length === 0)
  const item = {
    id: "prop_1",
    rootID: "root_a",
    type: "skill",
    title: "Revisar migraciones",
    body: "Paso 1: dry-run.",
    evidence: "«siempre dry-run»",
    confidence: "high",
    flags: [],
    status: "queued",
    createdAt: NOW,
    updatedAt: NOW,
  }
  S.addProposals(dir, [item])
  check("añadida y leída", S.readProposals(dir).length === 1 && S.readProposals(dir)[0].title === "Revisar migraciones")

  const patched = S.patchProposal(dir, "prop_1", { status: "staged", staged: { action: "create" } }, NOW + 1)
  check("cambio de estado con hora de actualización", patched?.status === "staged" && patched.updatedAt === NOW + 1)
  check("cambio de una propuesta inexistente: nada", S.patchProposal(dir, "nope", { status: "rejected" }) === undefined)
  check("el cambio queda en disco", S.readProposals(dir)[0].status === "staged")

  // =========================================================================
  console.log("\n## Skills aprendidas, copia y vuelta atrás")

  const created = S.writeLearnedSkill(dir, { proposalID: "prop_1", id: "learned-revisar-migraciones", description: "Revisar migraciones antes de aplicar", body: "Paso 1: dry-run." }, NOW)
  check("skill nueva: se crea sin copia", created.created === true && created.backup === undefined && existsSync(created.path))
  const text = readFileSync(created.path, "utf8")
  check("frontmatter con name, description y learned", text.startsWith("---\nname: learned-revisar-migraciones\n") && text.includes("learned: true") && text.includes("Paso 1: dry-run."))

  const updated = S.writeLearnedSkill(dir, { proposalID: "prop_2", id: "learned-revisar-migraciones", description: "Revisar migraciones", body: "Paso 1: dry-run. Paso 2: aplicar." }, NOW + 5)
  check("skill existente: se actualiza con copia previa", updated.created === false && updated.backup !== undefined && existsSync(updated.backup!))
  check("la copia guarda la versión anterior", readFileSync(updated.backup!, "utf8").includes("Paso 1: dry-run.") && !readFileSync(updated.backup!, "utf8").includes("Paso 2"))

  let rejected = false
  try {
    S.writeLearnedSkill(dir, { proposalID: "x", id: "../fuera", description: "d", body: "b" }, NOW)
  } catch {
    rejected = true
  }
  check("id fuera del prefijo: no se escribe nada", rejected && !existsSync(join(dir, "fuera")))

  const ledger = S.readLedger(dir)
  check("registro: dos escrituras de skill", ledger.filter((e: { op: string }) => e.op === "skill-write").length === 2)

  const undo = S.rollbackSkill(dir, "last", NOW + 6)
  check("deshacer la última: se restaura la versión anterior", undo.ok === true && readFileSync(created.path, "utf8").includes("Paso 1: dry-run.") && !readFileSync(created.path, "utf8").includes("Paso 2"), undo.message)
  check("el registro anota la vuelta atrás", S.readLedger(dir).some((e: { op: string }) => e.op === "skill-rollback"))

  const undoAgain = S.rollbackSkill(dir, "last", NOW + 7)
  check("deshacer otra vez: borra la skill (era nueva)", undoAgain.ok === true && !existsSync(join(dir, "skills", "learned-revisar-migraciones")), undoAgain.message)
  check("nada más que deshacer", S.rollbackSkill(dir, "last").ok === false)

  S.writeLearnedSkill(dir, { proposalID: "prop_3", id: "learned-otra", description: "Otra", body: "Cuerpo." }, NOW + 8)
  const byID = S.rollbackSkill(dir, "learned-otra", NOW + 9)
  check("deshacer por id", byID.ok === true && !existsSync(join(dir, "skills", "learned-otra")))

  const loaded = (S.writeLearnedSkill(dir, { proposalID: "p", id: "learned-carga", description: "Carga", body: "Cuerpo de carga." }, NOW), S.loadLearnedSkills(dir))
  check(
    "las aprendidas se cargan con su nombre y contenido",
    loaded.length === 1 && loaded[0].id === "learned-carga" && loaded[0].description === "Carga" && loaded[0].content.trim() === "Cuerpo de carga.",
    JSON.stringify(loaded.map((s: { id: string }) => s.id)),
  )

  // =========================================================================
  console.log("\n## Sugerencias")

  const path = S.writeSuggestion(dir, "prop_9", "skill-curada", "# Cambio sugerido\n\nAñadir un paso.", NOW)
  check("sugerencia escrita fuera de las skills", existsSync(path) && path.includes("suggestions") && readFileSync(path, "utf8").includes("Añadir un paso."))
  check("la sugerencia anota en el registro", S.readLedger(dir).some((e: { op: string; proposalID?: string }) => e.op === "suggestion" && e.proposalID === "prop_9"))

  // =========================================================================
  console.log("\n## Registro dañado")

  writeFileSync(join(dir, "proposals.json"), "{no es json")
  check("cola corrupta: vacía, no revienta", S.readProposals(dir).length === 0)

  // Regresión (oracle, 9): una línea corrupta del registro no anula la vuelta atrás.
  const dir2 = mkdtempSync(join(tmpdir(), "apex-learn-ledger-"))
  try {
    S.writeLearnedSkill(dir2, { proposalID: "p1", id: "learned-ledger", description: "d", body: "b" }, NOW)
    const fs = await import("node:fs")
    fs.appendFileSync(join(dir2, "ledger.jsonl"), "{corta a medias\n")
    S.writeLearnedSkill(dir2, { proposalID: "p2", id: "learned-ledger-2", description: "d", body: "b" }, NOW + 1)
    check("registro con línea corrupta: las demás cuentan", S.readLedger(dir2).length === 2)
    const undo2 = S.rollbackSkill(dir2, "last", NOW + 2)
    check("vuelta atrás con una línea corrupta en medio", undo2.ok === true && undo2.skillID === "learned-ledger-2", undo2.message)
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
  check("directorio por defecto bajo apex/learn", S.learnDirectory("/x").endsWith("apex/learn") || S.learnDirectory("/x").endsWith("apex\\learn"))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

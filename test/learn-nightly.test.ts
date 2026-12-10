/**
 * Aprendizaje: pasada nocturna (uso de skills, estados stale/archived con reloj inyectado, fijado),
 * `/learn-promote` (nueva, existente sin --force, --force con copia previa), cron de cinco campos
 * y la pasada desactivada por defecto. Directorios temporales: nada toca el estado de OpenCode.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const S = await import(`${APEX}/core/learn-store.ts`)
const U = await import(`${APEX}/core/learn-usage.ts`)
const P = await import(`${APEX}/core/learn-promote.ts`)
const C = await import(`${APEX}/core/cron.ts`)
const L = await import(`${APEX}/learn.ts`)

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

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0)
const ID_OLD = "learned-revisar-migraciones"
const ID_NEW = "learned-dry-run"
const ID_PIN = "learned-fijada"

/** Crea una skill aprendida en disco con la fecha de escritura dada. */
function seedSkill(dir: string, id: string, mtimeMs: number, body = "Paso 1: dry-run."): string {
  const path = S.learnedSkillPath(dir, id)
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, `---\nname: ${id}\ndescription: ${id}\nlearned: true\n---\n${body}\n`)
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000)
  return path
}

const dir = mkdtempSync(join(tmpdir(), "apex-learn-nightly-"))
const outside = mkdtempSync(join(tmpdir(), "apex-learn-promote-"))

try {
  // =========================================================================
  console.log("\n## Cron de cinco campos")

  const nightly = C.parseCron("0 4 * * *")
  check("cron válido se analiza", nightly !== null)
  check("cron 04:00 local cumple", nightly !== null && C.cronMatches(nightly, new Date(2026, 11, 8, 4, 0, 0)))
  check("cron no cumple 04:01 ni 05:00", nightly !== null && !C.cronMatches(nightly, new Date(2026, 11, 8, 4, 1, 0)) && !C.cronMatches(nightly, new Date(2026, 11, 8, 5, 0, 0)))
  const everyQuarter = C.parseCron("*/15 * * * *")
  check("paso */15 cumple el minuto 45 y no el 7", everyQuarter !== null && C.cronMatches(everyQuarter, new Date(2026, 0, 1, 10, 45)) && !C.cronMatches(everyQuarter, new Date(2026, 0, 1, 10, 7)))
  const dayOrWeekday = C.parseCron("0 9 1 * 1")
  check("día del mes y día de la semana: basta uno (lunes 7 de dic, 9:00)", dayOrWeekday !== null && C.cronMatches(dayOrWeekday, new Date(2026, 11, 7, 9, 0)))
  check("día del mes y día de la semana: ni uno (miércoles 9 de dic, 9:00)", dayOrWeekday !== null && !C.cronMatches(dayOrWeekday, new Date(2026, 11, 9, 9, 0)))
  check("expresión inválida → null", C.parseCron("0 4 * *") === null && C.parseCron("61 4 * * *") === null && C.parseCron("0 4 * * x") === null && C.parseCron("") === null)

  // =========================================================================
  console.log("\n## Uso y umbrales (reloj inyectado)")

  seedSkill(dir, ID_OLD, NOW - 13 * DAY)
  seedSkill(dir, ID_NEW, NOW - 14 * DAY)
  seedSkill(dir, ID_PIN, NOW - 90 * DAY)
  U.recordSkillUse(dir, ID_OLD, NOW - 13 * DAY)
  U.recordSkillUse(dir, ID_OLD, NOW - 1 * DAY)
  const counted = U.readUsage(dir)[ID_OLD]
  check("uso: cuenta y último uso", counted?.uses === 2 && counted.lastUsedAt === NOW - 1 * DAY && counted.state === "active", JSON.stringify(counted))

  check("umbral: 14 días sin uso → stale", U.stateForIdle(NOW - 14 * DAY, NOW) === "stale")
  check("umbral: 30 días sin uso → archived", U.stateForIdle(NOW - 30 * DAY, NOW) === "archived")
  check("umbral: 29 días sin uso → stale", U.stateForIdle(NOW - 29 * DAY, NOW) === "stale")
  check("umbral: 13 días sin uso → active", U.stateForIdle(NOW - 13 * DAY, NOW) === "active")
  check("umbral: se pueden cambiar", U.stateForIdle(NOW - 5 * DAY, NOW, { staleDays: 3, archiveDays: 10 }) === "stale")

  // Fijada desde el principio: la pasada no la toca aunque tenga 90 días.
  U.setPinned(dir, ID_PIN, true, NOW)
  const pass1 = U.runUsagePass(dir, NOW)
  const changedIds = pass1.changed.map((change: { id: string }) => change.id)
  check("pasada: la sin uso 14 días pasa a stale", pass1.changed.some((change: { id: string; to: string }) => change.id === ID_NEW && change.to === "stale"), JSON.stringify(pass1.changed))
  check("pasada: la usada hace 1 día no cambia", !changedIds.includes(ID_OLD))
  check("pasada: la fijada se salta", !changedIds.includes(ID_PIN) && U.readUsage(dir)[ID_PIN]?.state === "active")

  const pass2 = U.runUsagePass(dir, NOW + 17 * DAY)
  check("pasada: a 30 días sin uso → archived", pass2.changed.some((change: { id: string; to: string }) => change.id === ID_NEW && change.to === "archived"), JSON.stringify(pass2.changed))
  check("archivada: sale de la carga (loadLearnedSkills la salta)", S.loadLearnedSkills(dir, U.archivedSkillIds(dir)).every((skill: { id: string }) => skill.id !== ID_NEW))
  check("archivada: sigue en disco, nunca se borra", existsSync(S.learnedSkillPath(dir, ID_NEW)))
  check("archivada: sin archivar, la carga sigue incluyéndola", S.loadLearnedSkills(dir).some((skill: { id: string }) => skill.id === ID_NEW))

  // Un uso de la skill archivada la devuelve al estado activo.
  U.recordSkillUse(dir, ID_NEW, NOW + 18 * DAY)
  check("uso tras archivar: vuelve a activa", U.readUsage(dir)[ID_NEW]?.state === "active")

  // Reescrita: la fecha de escritura cuenta como actividad.
  seedSkill(dir, ID_NEW, NOW + 20 * DAY)
  const edited = U.runUsagePass(dir, NOW + 21 * DAY)
  check("reescrita: no pasa a stale por la fecha antigua de uso", !edited.changed.some((change: { id: string }) => change.id === ID_NEW))

  // Sin ficheros de uso: la pasada no falla.
  const empty = mkdtempSync(join(tmpdir(), "apex-learn-empty-"))
  try {
    check("sin skills ni usage.json: pasada vacía", U.runUsagePass(empty, NOW).changed.length === 0)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }

  // =========================================================================
  console.log("\n## Fijado")

  U.setPinned(dir, ID_NEW, true, NOW + 30 * DAY)
  check("fijar una archivada: vuelve a activa y no se archiva", U.readUsage(dir)[ID_NEW]?.state === "active" && U.readUsage(dir)[ID_NEW]?.pinned === true)
  const pinnedPass = U.runUsagePass(dir, NOW + 90 * DAY)
  check("fijada: ninguna pasada posterior la cambia", !pinnedPass.changed.some((change: { id: string }) => change.id === ID_NEW))
  U.setPinned(dir, ID_NEW, false, NOW + 90 * DAY)
  check("desfijar: quita la protección (el estado queda hasta la pasada)", U.readUsage(dir)[ID_NEW]?.pinned === false)
  const unpinnedPass = U.runUsagePass(dir, NOW + 90 * DAY)
  check("desfijada y sin uso: la siguiente pasada la archiva", unpinnedPass.changed.some((change: { id: string; to: string }) => change.id === ID_NEW && change.to === "archived"))

  // =========================================================================
  console.log("\n## /learn-promote")

  const target = join(outside, "skills")
  const first = P.promoteSkill({ learnDir: dir, promoteDir: target, id: ID_OLD, force: false, now: NOW })
  check("nueva: se crea en <dir>/<id>/SKILL.md", first.ok === true && first.path === join(target, ID_OLD, "SKILL.md") && existsSync(first.path))
  check("nueva: sin copia previa", first.ok === true && first.created === true && first.backup === undefined)
  check("nueva: el contenido es el de la skill aprendida", first.ok === true && readFileSync(first.path, "utf8") === readFileSync(S.learnedSkillPath(dir, ID_OLD), "utf8"))
  check("nueva: queda en el registro como promote", S.readLedger(dir).some((entry: { op: string; skillID?: string }) => entry.op === "promote" && entry.skillID === ID_OLD))

  // El destino ya existe: no se toca sin --force, y la respuesta dice dónde está.
  const targetPath = join(target, ID_OLD, "SKILL.md")
  const before = readFileSync(targetPath, "utf8")
  writeFileSync(S.learnedSkillPath(dir, ID_OLD), readFileSync(S.learnedSkillPath(dir, ID_OLD), "utf8").replace("dry-run", "dry-run v2"))
  const exists = P.promoteSkill({ learnDir: dir, promoteDir: target, id: ID_OLD, force: false, now: NOW + 1 })
  check("existe sin --force: error, no se escribe", exists.ok === false && readFileSync(targetPath, "utf8") === before)
  check("existe sin --force: el error da la ruta destino", exists.ok === false && exists.path === targetPath, JSON.stringify(exists))

  // --force: copia previa y reemplazo.
  const forced = P.promoteSkill({ learnDir: dir, promoteDir: target, id: ID_OLD, force: true, now: NOW + 2 })
  check("--force: reemplaza y guarda la copia previa", forced.ok === true && forced.created === false && forced.backup !== undefined && existsSync(forced.backup))
  check("--force: la copia previa tiene el contenido anterior", forced.ok === true && forced.backup !== undefined && readFileSync(forced.backup, "utf8") === before)
  check("--force: el destino tiene la versión nueva", readFileSync(targetPath, "utf8").includes("dry-run v2"))

  check("id que no es de skill aprendida: error", P.promoteSkill({ learnDir: dir, promoteDir: target, id: "mi-skill", force: false, now: NOW }).ok === false)
  check("skill inexistente: error", P.promoteSkill({ learnDir: dir, promoteDir: target, id: "learned-no-existe", force: false, now: NOW }).ok === false)
  check("destino = la propia skill: error, no se pisa", P.promoteSkill({ learnDir: dir, promoteDir: join(dir, "skills"), id: ID_OLD, force: true, now: NOW }).ok === false)

  // =========================================================================
  console.log("\n## Controlador: pasada nocturna y comandos")

  const cdir = mkdtempSync(join(tmpdir(), "apex-learn-ctl-"))
  const cpromote = join(outside, "skills-ctl")
  try {
    const night = new Date(2026, 11, 8, 4, 0, 0).getTime()
    seedSkill(cdir, ID_OLD, night - 40 * DAY)
    const clock = { now: night }
    const deps = (extra: Record<string, unknown>) => ({
      settings: { enabled: true, afterIdleMinutes: 10, minUserTurns: 6, minToolCalls: 12 },
      dir: cdir,
      now: () => clock.now,
      reloadSkills: async () => {},
      consolidation: {},
      promoteDir: cpromote,
      ...extra,
    })

    // Apagada por defecto: sin `nightly` no hay pasada, aunque sea la hora del cron.
    const off = L.createLearnController(deps({}) as never)
    check("nightly apagado por defecto: a las 04:00 no hace nada", (await off.nightlyDue()) === null)
    check("nightly apagado: no cambia el estado de las skills", !U.readUsage(cdir)[ID_OLD] || U.readUsage(cdir)[ID_OLD]?.state !== "archived")

    // Encendida: una vez por minuto, y solo en el minuto del cron.
    const on = L.createLearnController(deps({ nightly: "0 4 * * *" }) as never)
    const ran = await on.nightlyDue()
    check("nightly encendido: a las 04:00 corre la pasada y archiva por edad", typeof ran === "string" && ran.includes("Nightly pass") && ran.includes("archived"), String(ran))
    check("nightly: la skill archivada sigue en disco", existsSync(S.learnedSkillPath(cdir, ID_OLD)) && U.readUsage(cdir)[ID_OLD]?.state === "archived")
    check("nightly: el mismo minuto no se repite", (await on.nightlyDue()) === null)
    clock.now = night + 60_000
    check("nightly: a las 04:01 no toca", (await on.nightlyDue()) === null)

    // Comandos: fijar, desfijar, promover (sin escribir fuera del destino).
    const controller = L.createLearnController(deps({}) as never)
    check("/learn-pin: id desconocido", /No learned skill/.test(await controller.pin("learned-no-existe", true)))
    check("/learn-pin: id válido", /pinned/.test(await controller.pin(ID_OLD, true)) && U.readUsage(cdir)[ID_OLD]?.pinned === true)
    check("/learn-unpin: id válido", /unpinned/.test(await controller.pin(ID_OLD, false)))
    check("/learn-promote: nueva, reporta el destino", (await controller.promote(ID_OLD)).includes(join(cpromote, ID_OLD, "SKILL.md")))
    check("/learn-promote sin --force: avisa y no pisa", /already exists/.test(await controller.promote(ID_OLD)))
    check("/learn-promote --force: reemplaza con copia previa", /replaced/.test(await controller.promote(`${ID_OLD} --force`)))
  } finally {
    rmSync(cdir, { recursive: true, force: true })
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

/**
 * Aprendizaje: almacén de propuestas, registro, skills aprendidas, copias y vuelta atrás.
 * Directorio temporal (inyectable): nada toca el estado de OpenCode.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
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
  // =========================================================================
  console.log("\n## 2.3: deshacer una escritura de entidad con un cambio posterior ajeno (sync)")

  {
    const W4 = await import(`${APEX}/core/wiki.ts`)
    // One wiki write of proposal prop_u1 on top of "Base"; `touch` simulates the sync writing the page afterwards.
    const scenario = (touch: boolean, legacy = false) => {
      const store = mkdtempSync(join(tmpdir(), "apex-learn-undo-"))
      const wiki = mkdtempSync(join(tmpdir(), "apex-wiki-undo-"))
      const page = join(wiki, "entities", "Ana.md")
      const when = new Date(2026, 11, 8, 10, 0)
      W4.upsertEntity(wiki, "Ana", "facts", "Base")
      const backupRel = W4.backupPage(wiki, "entities/Ana.md", when)
      const written = W4.upsertEntity(wiki, "Ana", "facts", "Propia", when, "agent")
      S.appendLedger(store, {
        ts: legacy ? Date.now() : NOW,
        op: "wiki",
        proposalID: "prop_u1",
        path: page,
        created: false,
        backup: join(wiki, backupRel),
        note: "Propia",
        source: "agent",
        bullet: written.bullet,
        ...(legacy ? {} : { writtenAt: statSync(page).mtimeMs }),
      })
      if (touch) {
        writeFileSync(page, `${readFileSync(page, "utf8")}- Ajena de sync\n`)
        const future = new Date(Date.now() + 60_000)
        utimesSync(page, future, future)
      }
      const undo = S.rollbackWiki(store, NOW)
      return { undo, text: readFileSync(page, "utf8") }
    }

    const touched = scenario(true)
    check(
      "página tocada después (sync): quita solo la viñeta de la propuesta",
      touched.undo.ok === true && /bullet removed/.test(touched.undo.message) && touched.text.includes("- Ajena de sync") && touched.text.includes("- Base") && !touched.text.includes("Propia"),
      `${touched.undo.message} | ${touched.text}`,
    )
    const untouched = scenario(false)
    check(
      "página sin cambios ajenos: restaura la copia previa entera (como antes)",
      untouched.undo.ok === true && /restored/.test(untouched.undo.message) && untouched.text.includes("- Base") && !untouched.text.includes("Propia"),
      `${untouched.undo.message} | ${untouched.text}`,
    )
    // Pre-2.3 ledger entries have no writtenAt: the entry's own timestamp tells whether something touched the page since.
    const legacyTouched = scenario(true, true)
    check(
      "entrada anterior a 2.3 (sin writtenAt) con la página tocada después: quita solo la viñeta",
      legacyTouched.undo.ok === true && /bullet removed/.test(legacyTouched.undo.message) && legacyTouched.text.includes("- Ajena de sync") && legacyTouched.text.includes("- Base") && !legacyTouched.text.includes("Propia"),
      `${legacyTouched.undo.message} | ${legacyTouched.text}`,
    )
    const legacyUntouched = scenario(false, true)
    check(
      "entrada anterior a 2.3 con la página sin tocar: restaura la copia entera",
      legacyUntouched.undo.ok === true && /restored/.test(legacyUntouched.undo.message) && legacyUntouched.text.includes("- Base") && !legacyUntouched.text.includes("Propia"),
      `${legacyUntouched.undo.message} | ${legacyUntouched.text}`,
    )
  }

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
  // =========================================================================
  console.log("\n## Log rollback (2.2): by proposal id, `last`, pre-2.2 entries")

  {
    const fs = await import("node:fs")
    const W = await import(`${APEX}/core/wiki.ts`)
    const store = mkdtempSync(join(tmpdir(), "apex-learn-logrb-"))
    const wikiDir = mkdtempSync(join(tmpdir(), "apex-wiki-logrb-"))
    try {
      const logFile = join(wikiDir, "log", "2026-12.md")
      // One entry from before 2.2 (no Source line), then three from 2.2.
      W.appendLog(wikiDir, "Entrada antigua\nSin origen.", new Date(2026, 11, 8, 9, 0))
      S.appendLedger(store, { ts: NOW, op: "wiki-log", proposalID: "prop_old", path: logFile, note: "Entrada antigua" })
      for (const [n, src] of [[1, "user"], [2, "agent"], [3, "approved"]] as const) {
        W.appendLog(wikiDir, `Lección ${n}\ncuerpo ${n}\n## falsa cabecera ${n}\nEvidence: x`, new Date(2026, 11, 8, 10, n), `${src} · prop_${n}`)
        S.appendLedger(store, { ts: NOW + n, op: "wiki-log", proposalID: `prop_${n}`, path: logFile, note: `Lección ${n}`, source: src })
      }
      const full = readFileSync(logFile, "utf8")
      check("2.2 entry: last line is the Source line", full.includes("Evidence: x\nSource: agent · prop_2\n"), full)
      check("body line «## …» is escaped, so it cannot fake an entry", full.includes("\\## falsa cabecera 2") && !/^## falsa/m.test(full))

      const byID = S.rollbackProposal(store, "prop_2", NOW + 10)
      const after = readFileSync(logFile, "utf8")
      check("by proposal id: exactly that entry is removed", byID.ok === true && !after.includes("Lección 2") && after.includes("Lección 1") && after.includes("Lección 3") && after.includes("Entrada antigua"), byID.message)
      const copies = fs.existsSync(join(store, "backups", "log")) ? fs.readdirSync(join(store, "backups", "log")) : []
      check("a copy of the log file is kept in backups/log/ first", copies.length === 1 && readFileSync(join(store, "backups", "log", copies[0]!, "2026-12.md"), "utf8") === full)
      check("the ledger records the undo", S.readLedger(store).some((e: { op: string; proposalID?: string }) => e.op === "wiki-log-rollback" && e.proposalID === "prop_2"))
      const twice = S.rollbackProposal(store, "prop_2", NOW + 11)
      check("the same entry is not undone twice", twice.ok === false && /already undone/.test(twice.message) && readFileSync(logFile, "utf8") === after, twice.message)
      check("unknown proposal id: nothing to undo", /nothing to undo/.test(S.rollbackProposal(store, "prop_zzz").message))

      const last = S.rollbackLast(store, NOW + 12)
      check("`last`: the newest undoable log entry (prop_3)", last.ok === true && !readFileSync(logFile, "utf8").includes("Lección 3") && readFileSync(logFile, "utf8").includes("Lección 1"), last.message)
      const wiki = S.rollbackWiki(store, NOW + 13)
      check("`wiki`: next one (prop_1)", wiki.ok === true && !readFileSync(logFile, "utf8").includes("Lección 1"), wiki.message)
      const legacy = S.rollbackWiki(store, NOW + 14)
      check("pre-2.2 entry: refused, says it predates 2.2 and must be edited by hand in log/", legacy.ok === false && /predates 2\.2/.test(legacy.message) && /by hand/.test(legacy.message) && /log\/2026-12\.md/.test(legacy.message), legacy.message)
      check("pre-2.2 entry: the file is untouched", readFileSync(logFile, "utf8").includes("Entrada antigua"))
      check("pre-2.2 entry by id: the same answer, no guess", /predates 2\.2/.test(S.rollbackProposal(store, "prop_old").message))
      check("a rollback of the log never leaves the wiki log folder", S.readLedger(store).filter((e: { op: string }) => e.op === "wiki-log-rollback").every((e: { path?: string }) => e.path === logFile))
    } finally {
      rmSync(store, { recursive: true, force: true })
      rmSync(wikiDir, { recursive: true, force: true })
    }
  }

  // =========================================================================
  console.log("\n## Entity rollback by proposal (2.2): later writes on the page survive")

  {
    const fs = await import("node:fs")
    const W = await import(`${APEX}/core/wiki.ts`)
    const store = mkdtempSync(join(tmpdir(), "apex-learn-entrb-"))
    const wikiDir = mkdtempSync(join(tmpdir(), "apex-wiki-entrb-"))
    try {
      // The write path of learn.ts writeEntityPage: backup of the page, upsert, ledger entry with the bullet and writtenAt (2.3).
      let tick = 0
      const write = (proposalID: string, name: string, text: string) => {
        const ts = NOW + 100 + tick++
        const file = join(wikiDir, "entities", `${name}.md`)
        const existed = existsSync(file)
        let backup: string | undefined
        if (existed) {
          backup = join(store, "backups-test", proposalID, `${name}.md`)
          fs.mkdirSync(join(backup, ".."), { recursive: true })
          fs.copyFileSync(file, backup)
        }
        const result = W.upsertEntity(wikiDir, name, "facts", text, new Date(ts), "agent")
        S.appendLedger(store, { ts, op: "wiki", proposalID, path: file, created: !existed, ...(backup ? { backup } : {}), note: text, source: "agent", bullet: result.bullet, writtenAt: fs.statSync(file).mtimeMs })
        return file
      }
      const page = write("prop_P1", "Xent", "Uno: primero")
      write("prop_P2", "Xent", "Dos: segundo")
      check("setup: both bullets on the page", readFileSync(page, "utf8").includes("- Uno: primero ⟨src:agent⟩") && readFileSync(page, "utf8").includes("- Dos: segundo ⟨src:agent⟩"))
      const ledgerBefore = S.readLedger(store).length

      const byID = S.rollbackProposal(store, "prop_P1", NOW + 200)
      const mid = readFileSync(page, "utf8")
      check("P1 is not the newest write: its bullet goes, P2's stays, the page stays", byID.ok === true && existsSync(page) && !mid.includes("Uno: primero") && mid.includes("- Dos: segundo ⟨src:agent⟩"), `${byID.message}\n${mid}`)
      check("a copy of the page was kept first", fs.existsSync(join(store, "backups", "entities", String(NOW + 200), "Xent.md")) && readFileSync(join(store, "backups", "entities", String(NOW + 200), "Xent.md"), "utf8").includes("Uno: primero"))
      const ops = S.readLedger(store).slice(ledgerBefore).map((e: { op: string }) => e.op)
      check("the ledger records a bullet rollback, not a page rollback", ops.length === 1 && ops[0] === "wiki-bullet-rollback", ops.join(","))
      const again = S.rollbackProposal(store, "prop_P1", NOW + 201)
      check("P1 is not undone twice", again.ok === false && /already undone/.test(again.message) && readFileSync(page, "utf8") === mid, again.message)

      const last = S.rollbackLast(store, NOW + 202)
      const fin = readFileSync(page, "utf8")
      check("`last` then undoes P2 (not P1 again): neither bullet is left, P1's does not come back", last.ok === true && !fin.includes("Dos: segundo") && !fin.includes("Uno: primero"), `${last.message}\n${fin}`)
      check("nothing more to undo", S.rollbackLast(store, NOW + 203).ok === false && S.rollbackWiki(store, NOW + 204).ok === false)

      // P1 is the newest write on its page: the page is restored as before (created → deleted).
      const solo = write("prop_S1", "Solo", "Unico: texto")
      const soloRb = S.rollbackProposal(store, "prop_S1", NOW + 210)
      check("newest write on its page: the page is deleted (was new)", soloRb.ok === true && !existsSync(solo) && /deleted/.test(soloRb.message), soloRb.message)
      const base = write("prop_B1", "Base", "Uno: base")
      write("prop_B2", "Base", "Dos: sobre base")
      const b2 = S.rollbackProposal(store, "prop_B2", NOW + 211)
      check("newest write on an existing page: restored to the previous copy", b2.ok === true && /restored/.test(b2.message) && readFileSync(base, "utf8").includes("Uno: base") && !readFileSync(base, "utf8").includes("Dos: sobre base"), b2.message)

      // The bullet is gone (edited by hand): say so, change nothing.
      const hand = write("prop_H1", "Mano", "Uno: a mano")
      write("prop_H2", "Mano", "Dos: a mano")
      writeFileSync(hand, readFileSync(hand, "utf8").replace("- Uno: a mano ⟨src:agent⟩\n", ""))
      const handBefore = readFileSync(hand, "utf8")
      const ledgerHand = S.readLedger(store).length
      const byHand = S.rollbackProposal(store, "prop_H1", NOW + 212)
      check("bullet not on the page: by hand, nothing changed", byHand.ok === false && /by hand/.test(byHand.message) && readFileSync(hand, "utf8") === handBefore && S.readLedger(store).length === ledgerHand, byHand.message)
    } finally {
      rmSync(store, { recursive: true, force: true })
      rmSync(wikiDir, { recursive: true, force: true })
    }
  }

  // =========================================================================
  console.log("\n## Rollback message: skipped pre-2.2 entries are capped at 5")

  {
    const W = await import(`${APEX}/core/wiki.ts`)
    const store = mkdtempSync(join(tmpdir(), "apex-learn-skipcap-"))
    const wikiDir = mkdtempSync(join(tmpdir(), "apex-wiki-skipcap-"))
    try {
      const logFile = join(wikiDir, "log", "2026-12.md")
      for (let n = 1; n <= 8; n++) {
        W.appendLog(wikiDir, `Vieja ${n}\nsin origen`, new Date(2026, 11, 8, 9, n))
        S.appendLedger(store, { ts: NOW + n, op: "wiki-log", proposalID: `prop_old${n}`, path: logFile, note: `Vieja ${n}` })
      }
      const res = S.rollbackWiki(store, NOW + 50)
      check("8 pre-2.2 entries: first 5 listed, then «… +3 more»", res.ok === false && (res.message.match(/predates 2\.2/g) ?? []).length === 5 && res.message.endsWith("… +3 more"), res.message)
    } finally {
      rmSync(store, { recursive: true, force: true })
      rmSync(wikiDir, { recursive: true, force: true })
    }
  }

  check("directorio por defecto bajo apex/learn", S.learnDirectory("/x").endsWith("apex/learn") || S.learnDirectory("/x").endsWith("apex\\learn"))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

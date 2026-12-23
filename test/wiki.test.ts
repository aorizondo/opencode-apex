/**
 * `core/wiki.ts` — log (append), páginas de entidad (upsert, secciones, sin duplicar, tope),
 * saneado de nombres, búsqueda, y copia previa + reescritura con rechazo de rutas.
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const W = await import(`${APEX}/core/wiki.ts`)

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

const dir = mkdtempSync(join(tmpdir(), "apex-wiki-"))
try {
  // Fecha fija en local: el formato no depende de la zona horaria del runner.
  const now = new Date(2026, 11, 9, 14, 5)

  console.log("\n## appendLog")

  const rel1 = W.appendLog(dir, "Primera lección\nDetalle de la lección", now)
  check("devuelve la ruta relativa del mes", rel1 === "log/2026-12.md", rel1)
  const logText = readFileSync(join(dir, "log", "2026-12.md"), "utf8")
  check("crea el log con cabecera", logText.startsWith("# Log 2026-12\n"))
  check("entrada con fecha y primera línea como título", logText.includes("## 2026-12-09 14:05 · Primera lección\nDetalle de la lección\n"))
  W.appendLog(dir, "Segunda", new Date(2026, 11, 10, 9, 0))
  const logAfter = readFileSync(join(dir, "log", "2026-12.md"), "utf8")
  check("segunda entrada se añade sin repetir cabecera", logAfter.split("# Log 2026-12").length === 2 && logAfter.includes("## 2026-12-10 09:00 · Segunda"))
  check("la primera entrada sigue intacta al añadir", logAfter.indexOf("Primera lección") < logAfter.indexOf("Segunda"))
  check("texto vacío lanza", throws(() => W.appendLog(dir, "   \n  ", now)))

  console.log("\n## Saneado de nombres")

  check("espacios pasan a guion", W.sanitizeName("Ana García") === "Ana-García", W.sanitizeName("Ana García"))
  const traversal = W.sanitizeName("../../etc/passwd")
  check("sin / ni .. tras saneado", !traversal.includes("/") && !traversal.includes(".."), traversal)
  const traversalPath = W.entityPath(dir, "../../../etc/passwd")
  check("la ruta de un intento ../ queda dentro de entities/", traversalPath.startsWith(join(dir, "entities") + "/"), traversalPath)
  check("entityPath termina en entities/<Name>.md", W.entityPath(dir, "Ana García").endsWith("entities/Ana-García.md"))
  check("nombre vacío tras saneado lanza", throws(() => W.sanitizeName("../..")))
  check("solo barras lanza", throws(() => W.sanitizeName("/ \\")))

  console.log("\n## upsertEntity")

  const created = W.upsertEntity(dir, "Ana García", "facts", "Vive en Madrid", now)
  check("crea la página", created.created === true && created.path === "entities/Ana-García.md", JSON.stringify(created))
  check("no marca duplicado al crear", created.duplicate === false)
  const pagePath = join(dir, "entities", "Ana-García.md")
  const page1 = readFileSync(pagePath, "utf8")
  check("la página trae título y las cuatro secciones", page1.includes("# Ana García") && ["facts", "prefers", "avoid", "links"].every((s) => page1.includes(`## ${s}`)))
  check("la línea queda bajo facts", page1.indexOf("- Vive en Madrid") > page1.indexOf("## facts") && page1.indexOf("- Vive en Madrid") < page1.indexOf("## prefers"))

  const pref = W.upsertEntity(dir, "Ana García", "prefers", "Respuestas cortas")
  const page2 = readFileSync(pagePath, "utf8")
  check("created false en página existente", pref.created === false)
  check("línea bajo prefers y no bajo facts", page2.indexOf("- Respuestas cortas") > page2.indexOf("## prefers") && page2.indexOf("- Respuestas cortas") < page2.indexOf("## avoid"))

  const dup = W.upsertEntity(dir, "Ana García", "facts", "Vive en Madrid")
  const page3 = readFileSync(pagePath, "utf8")
  check("línea exacta repetida: duplicate true", dup.duplicate === true)
  check("línea repetida no se escribe dos veces", page3.split("- Vive en Madrid").length === 2)
  check("repetida no toca la página", page3 === page2)

  const sameTextOtherSection = W.upsertEntity(dir, "Ana García", "avoid", "Vive en Madrid")
  check("misma línea en otra sección sí se añade", sameTextOtherSection.duplicate === false)

  check("sección no válida lanza", throws(() => W.upsertEntity(dir, "Ana García", "other", "x")))
  check("línea vacía lanza", throws(() => W.upsertEntity(dir, "Ana García", "facts", "  ")))

  const overDir = mkdtempSync(join(tmpdir(), "apex-wiki-cap-"))
  try {
    let last: { overCap: boolean; lines: number } = { overCap: false, lines: 0 }
    for (let i = 1; i <= 20; i++) last = W.upsertEntity(overDir, "Proyecto X", "facts", `Dato ${i}`)
    check("más de 25 líneas: overCap true", last.overCap === true, JSON.stringify(last))
    check("overCap no impide escribir (las 20 están)", readFileSync(join(overDir, "entities", "Proyecto-X.md"), "utf8").includes("- Dato 20"))
    check("lines cuenta la página completa", last.lines > 25)
  } finally {
    rmSync(overDir, { recursive: true, force: true })
  }

  console.log("\n## searchWiki")

  W.appendLog(dir, "Deploy de n8n con Easypanel\nReiniciar el contenedor tras cambiar el dominio", now)
  W.upsertEntity(dir, "Servicio n8n", "facts", "Corre en Easypanel")
  const hits = W.searchWiki(dir, "EASYPANEL")
  check("búsqueda sin distinguir mayúsculas", hits.length >= 2 && hits.every((h: { snippet: string }) => h.snippet.toLowerCase().includes("easypanel")), JSON.stringify(hits))
  check("resultados con ruta relativa", hits.every((h: { path: string }) => h.path.startsWith("entities/") || h.path.startsWith("log/")))
  const multi = W.searchWiki(dir, "n8n easypanel")
  check("todas las palabras: página con las dos", multi.some((h: { path: string }) => h.path === "entities/Servicio-n8n.md"))
  check("una palabra que no está en ningún fichero: nada", W.searchWiki(dir, "n8n kubernetes").length === 0)
  check("consulta vacía: nada", W.searchWiki(dir, "   ").length === 0)
  const expectedLine = readFileSync(join(dir, "log", "2026-12.md"), "utf8").split("\n").findIndex((l) => l.includes("Reiniciar")) + 1
  check("línea informa su número (1-based)", W.searchWiki(dir, "Reiniciar")[0]?.line === expectedLine, JSON.stringify(W.searchWiki(dir, "Reiniciar")))
  check("limit respetado", W.searchWiki(dir, "n8n", 1).length === 1)
  check("no lee fuera de la wiki", W.searchWiki(dir, "passwd").every((h: { path: string }) => !h.path.includes("..")))

  console.log("\n## backupPage y rewritePage")

  const before = readFileSync(pagePath, "utf8")
  const out = W.rewritePage(dir, "entities/Ana-García.md", "# Ana García\n\n## facts\n- Nuevo\n", new Date(2026, 11, 9, 15, 0, 0, 5))
  check("rewritePage devuelve ruta y copia previa", out.path === "entities/Ana-García.md" && out.backup !== null, JSON.stringify(out))
  check("la copia previa tiene el contenido anterior", out.backup !== null && readFileSync(join(dir, out.backup), "utf8") === before)
  check("la copia va bajo .history/", out.backup?.startsWith(".history/entities/Ana-García.md.") === true)
  check("el contenido nuevo queda escrito", readFileSync(pagePath, "utf8") === "# Ana García\n\n## facts\n- Nuevo\n")
  check("no queda ningún .tmp en la carpeta", readdirSync(join(dir, "entities")).every((f) => !f.endsWith(".tmp")))

  const fresh = W.rewritePage(dir, "entities/Nueva.md", "# Nueva\n", now)
  check("página nueva: sin copia previa", fresh.backup === null && existsSync(join(dir, "entities", "Nueva.md")))

  for (const bad of ["../secreto.md", "entities/../../secreto.md", "/etc/passwd", "C:/x.md", "other/x.md", "entities", "entities/sub/x.md", "entities/x.txt", "entities/../log/x.md"]) {
    check(`rechaza «${bad}»`, throws(() => W.rewritePage(dir, bad, "x", now)) && throws(() => W.backupPage(dir, bad, now)))
  }
  check("rechazo no deja nada fuera de la wiki", !existsSync(join(dir, "..", "secreto.md")))

  console.log("\n## writeAtomic")
  const atomic = join(dir, "log", "atomic.md")
  W.writeAtomic(atomic, "uno\n")
  W.writeAtomic(atomic, "dos\n")
  check("writeAtomic reemplaza el contenido", readFileSync(atomic, "utf8") === "dos\n")
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
{
  const { dropSecretPayload } = await import(`${APEX}/memory.ts`)
  check("memoria sin carga recuperable de secretos", dropSecretPayload("key [SECRET:anthropic-api-key:JxovA2sU_-x] ok") === "key [secret:anthropic-api-key] ok")
  check("texto sin marcadores intacto", dropSecretPayload("nada [x] aquí") === "nada [x] aquí")
}

{
  const W2 = await import(`${APEX}/core/wiki.ts`)
  check("redirección reconocida", W2.isRedirectPage("- merged into [[Easypanel]]\n") && W2.isRedirectPage("# x\n- merged into [[A B]].\n"))
  check("página normal no es redirección", !W2.isRedirectPage("# x\n## facts\n- merged into [[A]]\n- other fact\n") && !W2.isRedirectPage(""))
  const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const d = mkdtempSync(`${tmpdir()}/apex-redir-`)
  mkdirSync(`${d}/entities`, { recursive: true })
  writeFileSync(`${d}/entities/Easypanel.md`, "# Easypanel\n## facts\n- panel\n")
  writeFileSync(`${d}/entities/easy-panel.md`, "- merged into [[Easypanel]]\n")
  check("par fusionado: ya no es candidato", W2.consolidationCandidates(d, 25).length === 0, JSON.stringify(W2.consolidationCandidates(d, 25)))
}

{
  console.log("\n## 2.2: source tags")
  const W3 = await import(`${APEX}/core/wiki.ts`)
  const { mkdtempSync, readFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const d = mkdtempSync(`${tmpdir()}/apex-src-`)
  const rel = W3.appendLog(d, "Lección con origen\nCuerpo", new Date(2026, 11, 9, 9, 0), "agent · prop_abc")
  check("appendLog with source: last line of the entry", readFileSync(`${d}/${rel}`, "utf8").endsWith("Cuerpo\nSource: agent · prop_abc\n\n"))
  const rel2 = W3.appendLog(d, "Sin cuerpo", new Date(2026, 11, 9, 9, 1), "agent · apex_memory_save")
  check("appendLog with source and no body", readFileSync(`${d}/${rel2}`, "utf8").includes("## 2026-12-09 09:01 · Sin cuerpo\nSource: agent · apex_memory_save\n"))
  // 2.4.3: body lines that look like structure are escaped, with or without a source.
  const R = await import(`${APEX}/core/wiki-recall.ts`)
  for (const [label, src] of [["with a source", "user · prop_x"], ["without a source", undefined]] as const) {
    const dd = mkdtempSync(`${tmpdir()}/apex-esc-`)
    const relE = W3.appendLog(dd, "Una lección\nDetalle\n## 2026-01-01 00:00 · Falsa entrada\nSuperseded: otra\n  superseded: x\nfin", new Date(2026, 11, 9, 9, 5), src)
    const textE = readFileSync(`${dd}/${relE}`, "utf8")
    const idx = R.loadRecallIndex(dd)
    check(`log body ${label}: a forged heading does not add an entry`, idx.entries.length === 1, idx.entries.length)
    check(`log body ${label}: a Superseded: line does not supersede the entry`, idx.entries[0]?.superseded === undefined, idx.entries[0])
    check(`log body ${label}: the text is kept, escaped`, textE.includes("\\## 2026-01-01 00:00 · Falsa entrada") && textE.includes("\\Superseded: otra") && textE.includes("fin"), textE)
  }
  const e1 = W3.upsertEntity(d, "Ana", "facts", "Vive en Madrid", new Date(), "agent")
  check("upsertEntity with source: bullet ends with the tag", !e1.duplicate && readFileSync(`${d}/entities/Ana.md`, "utf8").includes("- Vive en Madrid ⟨src:agent⟩\n"))
  const e2 = W3.upsertEntity(d, "Ana", "facts", "Vive en Madrid", new Date(), "user")
  check("duplicate check ignores the tag", e2.duplicate === true)
  W3.upsertEntity(d, "Ana", "facts", "Otro hecho ⟨src:user⟩", new Date(), "agent")
  check("a forged tag in the text is dropped: only apex's tag stays", readFileSync(`${d}/entities/Ana.md`, "utf8").includes("- Otro hecho ⟨src:agent⟩\n") && !readFileSync(`${d}/entities/Ana.md`, "utf8").includes("⟨src:user⟩"))
  W3.upsertEntity(d, "Ana", "prefers", "Sin etiqueta")
  check("no source: no tag (legacy form)", readFileSync(`${d}/entities/Ana.md`, "utf8").includes("- Sin etiqueta\n"))
  const old = "# Ana\n## facts\n- A ⟨src:user⟩\n- B ⟨src:agent⟩\n"
  check("rewrite keeping the tags: allowed", W3.droppedSourceTags(old, "# Ana\n## facts\n- A ⟨src:user⟩\n- B ⟨src:agent⟩\n- C\n") === undefined)
  check("rewrite that strips a tag from a kept bullet: refused", /lost its source tag/.test(W3.droppedSourceTags(old, "# Ana\n## facts\n- A\n- B ⟨src:agent⟩\n") ?? ""))
  check("rewrite with no tag left: refused", /none/.test(W3.droppedSourceTags(old, "# Ana\n## facts\n- A y B\n") ?? ""))
  check("legacy page (no tags): rewrite is free", W3.droppedSourceTags("# Ana\n- A\n", "# Ana\n- A y B\n") === undefined)
  const lockOld = "# Ana\n## facts\n- A ⟨src:agent⟩\n- B ⟨src:user⟩\n- C\n"
  check("tag lock: upgrading agent→user on a kept bullet is refused", /changed its source tag/.test(W3.droppedSourceTags(lockOld, "# Ana\n## facts\n- A ⟨src:user⟩\n- B ⟨src:user⟩\n- C\n") ?? ""))
  check("tag lock: downgrading user→agent is refused too", /changed its source tag/.test(W3.droppedSourceTags(lockOld, "# Ana\n## facts\n- A ⟨src:agent⟩\n- B ⟨src:agent⟩\n- C\n") ?? ""))
  check("tag lock: a new tag on an untagged bullet is refused", /never had/.test(W3.droppedSourceTags(lockOld, "# Ana\n## facts\n- A ⟨src:agent⟩\n- B ⟨src:user⟩\n- C ⟨src:user⟩\n") ?? ""))
  check("tag lock: a new tag on a legacy page is refused", /never had/.test(W3.droppedSourceTags("# Ana\n- A\n", "# Ana\n- A ⟨src:user⟩\n") ?? ""))
  check("tag lock: identical tags and a reorder pass", W3.droppedSourceTags(lockOld, "# Ana\n## facts\n- C\n- B ⟨src:user⟩\n- A ⟨src:agent⟩\n") === undefined)
  check("logHasTitle looks back a month when asked", (() => {
    const w = mkdtempSync(`${tmpdir()}/apex-prev-`)
    W3.appendLog(w, "Del mes pasado\nx", new Date(2026, 10, 20, 9, 0))
    return !W3.logHasTitle(w, "del mes pasado", new Date(2026, 11, 5)) && W3.logHasTitle(w, "del mes pasado", new Date(2026, 11, 5), 1)
  })())
}

{
  console.log("\n## 2.3: withWikiLock (entre procesos)")
  const LW = await import(`${APEX}/core/wiki.ts`)
  const ld = mkdtempSync(join(tmpdir(), "apex-wiki-lock-"))
  try {
    const started = Date.now()
    const nested = LW.withWikiLock(ld, () => LW.withWikiLock(ld, () => LW.upsertEntity(ld, "Anidada", "facts", "Sin espera doble", new Date(), "agent").created))
    check("bloqueo reentrante: la sección anidada no espera", nested === true && Date.now() - started < 5_000, String(Date.now() - started))
    check("el bloqueo se suelta al salir", !existsSync(join(ld, ".wiki.lock")))

    // Varios procesos a la vez: cada upsert lee, cambia y escribe la misma página. Sin bloqueo se pierden líneas.
    const PROCS = 3
    const PER = 30
    const upsertCode = `(async () => { const W = await import(${JSON.stringify(`${APEX}/core/wiki.ts`)}); for (let i = 0; i < ${PER}; i++) W.upsertEntity(${JSON.stringify(ld)}, "Carrera", "facts", "Linea " + process.env.PROC + "-" + i, new Date(), "agent") })()`
    // Every child gets a hard timeout: a hang is killed and fails the check instead of blocking the suite.
    const CHILD_TIMEOUT_MS = 30_000
    const runChild = async (child: { exited: Promise<number>; kill(): void }) => {
      let killed = false
      const killer = setTimeout(() => {
        killed = true
        child.kill()
      }, CHILD_TIMEOUT_MS)
      const code = await child.exited
      clearTimeout(killer)
      return { code, killed }
    }
    const children = Array.from({ length: PROCS }, (_, p) =>
      Bun.spawn([process.execPath, "-e", upsertCode], { env: { ...process.env, PROC: String(p) }, stdout: "ignore", stderr: "pipe" }),
    )
    const results = await Promise.all(children.map(runChild))
    const carrera = readFileSync(join(ld, "entities", "Carrera.md"), "utf8")
    const written = carrera.split("\n").filter((line) => line.startsWith("- Linea ")).length
    check("procesos concurrentes con upsert: ninguna línea se pierde", results.every((r) => r.code === 0 && !r.killed) && written === PROCS * PER, `codes=${results.map((r) => r.code)} written=${written}`)

    // Cross-process append vs. locked rewrite. Both sides pause 1-5 ms between lock acquisitions so neither starves the other.
    const CHILD = 30
    const PARENT = 30
    const seed = LW.appendLog(ld, "Semilla", new Date(2026, 11, 9, 9, 0))
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const jitter = () => 1 + Math.floor(Math.random() * 5)
    const appendCode = `(async () => { const W = await import(${JSON.stringify(`${APEX}/core/wiki.ts`)}); const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); for (let i = 0; i < ${CHILD}; i++) { W.appendLog(${JSON.stringify(ld)}, "Hija " + i, new Date(2026, 11, 9, 10, 0)); pause(1 + Math.floor(Math.random() * 5)) } })()`
    const appender = Bun.spawn([process.execPath, "-e", appendCode], { stdout: "ignore", stderr: "pipe" })
    const appending = runChild(appender)
    let rewrites = 0
    for (let i = 0; i < PARENT; i++) {
      LW.withWikiLock(ld, () => LW.rewritePage(ld, seed, readFileSync(join(ld, seed), "utf8"), new Date(2026, 11, 9, 11, 0)))
      rewrites++
      await pause(jitter())
    }
    const appended = await appending
    const hijas = (readFileSync(join(ld, seed), "utf8").match(/· Hija \d+$/gm) ?? []).length
    check("append entre procesos con reescrituras por el bloqueo: ninguna entrada se pierde", appended.code === 0 && !appended.killed && hijas === CHILD && rewrites === PARENT, `exit=${appended.code} killed=${appended.killed} hijas=${hijas} rewrites=${rewrites}`)

    // In-process: appends and locked rewrites alternate; no append is lost.
    const IN = 30
    const inRel = LW.appendLog(ld, "Semilla interna", new Date(2026, 10, 9, 9, 0))
    for (let i = 0; i < IN; i++) {
      LW.appendLog(ld, "Interna " + i, new Date(2026, 10, 9, 10, 0))
      LW.withWikiLock(ld, () => LW.rewritePage(ld, inRel, readFileSync(join(ld, inRel), "utf8"), new Date(2026, 10, 9, 11, 0)))
    }
    const interna = (readFileSync(join(ld, inRel), "utf8").match(/· Interna \d+$/gm) ?? []).length
    check("alternancia en proceso (append y reescritura por el bloqueo): ninguna entrada se pierde", interna === IN, `interna=${interna}`)
  } finally {
    rmSync(ld, { recursive: true, force: true })
  }
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

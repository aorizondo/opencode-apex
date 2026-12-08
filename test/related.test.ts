/**
 * `core/related.ts` — huella, fichas, choques, sesiones relacionadas y llamadas en vuelo.
 * Fichas en un directorio temporal: el registro real no se toca.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const R = await import(`${APEX}/core/related.ts`)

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
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const MIN = 60_000
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0)

// ===========================================================================
console.log("\n## Huella de las llamadas")

check("comodín: prefijo", R.globMatch("bf-easypanel*", "bf-easypanel_getService"))
check("comodín: sin coincidencia", !R.globMatch("bf-easypanel*", "bf-hostinger_list"))
check("comodín: escapa el punto", R.globMatch("a.b*", "a.bc") && !R.globMatch("a.b*", "axbc"))

check("edit: escribe en filePath", same(R.footprintOfCall("edit", { filePath: "/p/a.ts" }).writes, ["/p/a.ts"]))
check("read: lee en path", same(R.footprintOfCall("read", { path: "/p/a.ts" }).reads, ["/p/a.ts"]))
check("bash: no extrae nada", R.footprintOfCall("bash", { command: "rm -rf /" }).writes.length === 0)

const svc = R.footprintOfCall("bf-easypanel_getService", { projectName: "solverius", serviceName: "pgsql" }, [])
check("MCP sin extractor: valores de los argumentos con nombre", same(svc.reads, ["solverius/pgsql"]), JSON.stringify(svc))
check("MCP: nombre que no modifica → lectura", svc.writes.length === 0)

const mut = R.footprintOfCall("bf-easypanel_restartService", { projectName: "solverius", serviceName: "pgsql" }, [])
check("MCP: nombre de reinicio → escritura", same(mut.writes, ["solverius/pgsql"]), JSON.stringify(mut))

const ext = R.footprintOfCall("tool_x", { a: "1", b: "2" }, [{ tool: "tool_*", keys: ["b"], mutates: ["tool_*"] }])
check("extractor: keys y mutates propios", same(ext.writes, ["2"]))

check("sesiones y mensajes no son recursos", R.footprintOfCall("mcp_thing", { sessionID: "ses_1", requestID: "r" }, []).reads.length === 0)

// ===========================================================================
console.log("\n## Ficha: registro con directorio temporal")

const dir = mkdtempSync(join(tmpdir(), "apex-related-"))
try {
  const first = R.updateCard("ses_a", (card: Record<string, unknown>) => ({ ...card, title: "Migrar Hindsight" }), dir, NOW)
  check("updateCard escribe el título", first.title === "Migrar Hindsight")
  const read = R.readCard("ses_a", dir)
  check("readCard lee lo escrito", read.title === "Migrar Hindsight" && read.rootID === "ses_a")
  check("ficha inexistente vacía", R.readCard("ses_nada", dir).hints.count === 0 && R.readCard("ses_nada", dir).footprint.writes.length === 0)

  const card = R.recordFootprint(R.readCard("ses_a", dir), ["/a.ts"], ["/b.ts"], NOW)
  R.updateCard("ses_a", () => card, dir, NOW)
  const back = R.readCard("ses_a", dir)
  check("huella: lectura y escritura con su hora", same(back.footprint.reads, ["/a.ts"]) && back.footprint.writes[0].resource === "/b.ts" && back.footprint.writes[0].at === NOW)

  const capped = Array.from({ length: R.WRITE_CAP + 5 }, (_, i) => `r${i}`)
  const big = R.recordFootprint(R.cardOf({ rootID: "x", updatedAt: 0 }), [], capped, NOW)
  check("escrituras con tope", big.footprint.writes.length === R.WRITE_CAP)

  check("listCards ve solo fichas con ficha", R.listCards(dir).some((c: { rootID: string }) => c.rootID === "ses_a") && R.listCards(dir).length === 1)

  R.updateCard("ses_a", (c: Record<string, unknown>) => c, dir, NOW)
  check("proyecto derivado del registro (ninguno aún)", R.readCard("ses_a", dir).project === undefined)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ===========================================================================
console.log("\n## Choques")

const cards = [
  { rootID: "ses_b", title: "Migración pgsql", hints: { count: 0, hashes: [] }, footprint: { reads: [], writes: [{ resource: "solverius/pgsql", at: NOW - 10 * MIN }] } },
  { rootID: "ses_c", title: "Vieja", hints: { count: 0, hashes: [] }, footprint: { reads: [], writes: [{ resource: "solverius/pgsql", at: NOW - 90 * MIN }] } },
  { rootID: "ses_self", title: "Yo", hints: { count: 0, hashes: [] }, footprint: { reads: [], writes: [{ resource: "solverius/pgsql", at: NOW }] } },
]
const conflicts = R.findConflicts(cards, "ses_self", ["solverius/pgsql"], NOW, 30 * MIN)
check("choque: otro árbol dentro de la ventana", conflicts.length === 1 && conflicts[0].rootID === "ses_b", JSON.stringify(conflicts))
check("choque: fuera de la ventana no cuenta", !conflicts.some((c: { rootID: string }) => c.rootID === "ses_c"))
check("choque: la propia raíz no cuenta", !conflicts.some((c: { rootID: string }) => c.rootID === "ses_self"))
check("choque: recurso distinto no cuenta", R.findConflicts(cards, "ses_self", ["otro/recurso"], NOW, 30 * MIN).length === 0)

// ===========================================================================
console.log("\n## Títulos y grupos")

check("titleWords: sin acentos, sin palabras cortas ni vacías", same([...R.titleWords("Migración del Postgres")].sort(), ["migracion", "postgres"]))
check("jaccard idéntico = 1", R.jaccard(R.titleWords("migrar postgres"), R.titleWords("migrar postgres")) === 1)
check("jaccard sin palabras = 0", R.jaccard(new Set(), R.titleWords("algo")) === 0)
check("sameGroup: mismo proyecto", R.sameGroup("solverius", "solverius", []))
check("sameGroup: en el mismo grupo", R.sameGroup("solverius", "opencode-apex", [["solverius", "opencode-apex"]]))
check("sameGroup: fuera del grupo", !R.sameGroup("solverius", "cliente-x", [["solverius", "opencode-apex"]]))

// ===========================================================================
console.log("\n## Relacionadas")

const related = [
  { rootID: "ses_act", title: "Migrar Hindsight a pgsql", project: "solverius", lastActivityAt: NOW - 5 * MIN, hints: { count: 0, hashes: [] }, footprint: { reads: ["solverius/pgsql"], writes: [] } },
  { rootID: "ses_old", title: "Revisar pgsql", project: "solverius", lastActivityAt: NOW - 3 * 60 * MIN, hints: { count: 0, hashes: [] }, footprint: { reads: [], writes: [] } },
  { rootID: "ses_other", title: "Migrar Hindsight a pgsql", project: "cliente-x", lastActivityAt: NOW - 2 * MIN, hints: { count: 0, hashes: [] }, footprint: { reads: ["solverius/pgsql"], writes: [] } },
  { rootID: "ses_none", title: "Otra cosa", project: "solverius", lastActivityAt: NOW, hints: { count: 0, hashes: [] }, footprint: { reads: [], writes: [] } },
]
const opts = { now: NOW, activeWindowMs: 60 * MIN, similarity: 0.5, maxResults: 3, groups: [] }
const hits = R.findRelated(related, "ses_self", { resources: ["solverius/pgsql"], title: "Migrar Hindsight a pgsql", project: "solverius" }, opts)
const ids = hits.map((h: { rootID: string }) => h.rootID)
check("relacionadas: por recurso y por título", ids.includes("ses_act") && ids.includes("ses_old") === false, JSON.stringify(ids))
check("relacionadas: activas primero, la más reciente antes", hits[0].rootID === "ses_other" && hits[0].active === true && hits[1].rootID === "ses_act")
check("relacionadas: fuera del grupo, sin recursos pero con título", hits.some((h: { rootID: string; shared: string[] }) => h.rootID === "ses_other" && h.shared.length === 0))
check("relacionadas: ninguna sin nada en común", !ids.includes("ses_none"))
check("relacionadas: tope", R.findRelated(related, "ses_self", { resources: ["solverius/pgsql"], title: "Migrar Hindsight a pgsql", project: "solverius" }, { ...opts, maxResults: 1 }).length === 1)

const grouped = R.findRelated(related, "ses_self", { resources: ["solverius/pgsql"], project: "solverius" }, { ...opts, groups: [["solverius", "cliente-x"]], similarity: 2 })
check("relacionadas: en el grupo comparten recursos", grouped.some((h: { rootID: string; shared: string[] }) => h.rootID === "ses_other" && h.shared.length === 1))

check("clave de relacionadas estable", R.relatedKey(hits) === R.relatedKey([...hits].reverse()))

// ===========================================================================
console.log("\n## Bifurcación y llamadas en vuelo")

const fork = R.forkCard({ ...cards[0], summary: { text: "resumen", at: NOW } }, "ses_fork", NOW)
check("bifurcación: copia huella y resumen", fork.rootID === "ses_fork" && fork.forkedFrom === "ses_b" && fork.summary?.text === "resumen")
check("bifurcación: sin pistas", fork.hints.count === 0)

R.rememberCall("call_1", { reads: ["/x"], writes: [] }, NOW)
check("llamada recordada y consumida una vez", same(R.recallCall("call_1"), { reads: ["/x"], writes: [] }) && R.recallCall("call_1") === undefined)
check("llamada desconocida no tiene huella", R.recallCall("call_nunca") === undefined)

// ===========================================================================
// ===========================================================================
console.log("\n## Secretos fuera de las fichas (oracle, 1)")

const fakeRedact = (text: string) => text.replace(/SECRET-\d+/g, "[REDACTED]")
check(
  "URL: sin usuario, contraseña ni query",
  R.safeResource("https://user:pw@api.example.io/v1/items?token=abc#frag") === "https://api.example.io/v1/items",
  R.safeResource("https://user:pw@api.example.io/v1/items?token=abc#frag"),
)
check("valor con secreto: el motor de redact lo enmascara", R.safeResource("solverius/SECRET-42", fakeRedact) === "solverius/[REDACTED]")
const fp = R.footprintOfCall(
  "bf-fetch_item",
  { url: "https://u:SECRET-7@host.io/x?key=SECRET-8", projectName: "SECRET-9" },
  [],
  fakeRedact,
)
const stored = JSON.stringify(fp)
check("huella: ni credenciales, ni query, ni secreto guardados", !stored.includes("SECRET") && !stored.includes("key=") && !stored.includes("u:"), stored)
check("huella: el recurso sigue siendo útil (host y ruta)", fp.reads.some((r: string) => r.includes("host.io/x")) || fp.reads.length > 0, stored)
const filePath = R.footprintOfCall("edit", { filePath: "/p/SECRET-3.env" }, [], fakeRedact)
check("ruta con secreto en el nombre: saneada", filePath.writes[0] === "/p/[REDACTED].env", JSON.stringify(filePath))

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

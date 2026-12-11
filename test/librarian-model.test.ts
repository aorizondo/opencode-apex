/**
 * `core/learn-librarian.ts` — modelo del bibliotecario por pase (applyLibrarianModel, librarianModelChoice).
 * Ejecutar: bun test/librarian-model.test.ts
 *
 * Sin modelos ni servidor: el contexto es falso y el estado de cuota, un fichero temporal.
 */

import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const L = await import(`${APEX}/core/learn-librarian.ts`)
const H = await import(`${APEX}/core/hidden-agent.ts`)
const M = await import(`${APEX}/core/model-tiers.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Contexto mínimo: sin agente cargado, `reconcileToolset` no hace nada; `switchModel` se graba o falla. */
const fakeCtx = (fail = false) => {
  const switches: Array<{ sessionID: string; model: { providerID: string; id: string } }> = []
  const ctx: any = {
    agent: { get: () => Effect.succeed(null) },
    model: { list: () => Effect.succeed({ data: [] }) },
    session: {
      switchModel: (input: any) =>
        fail ? Effect.die("switch failed") : Effect.sync(() => void switches.push(input)),
    },
  }
  return { ctx, switches }
}

const dir = mkdtempSync(join(tmpdir(), "apex-libmodel-"))
try {
  console.log("\n## Elección del modelo del bibliotecario")
  const now = Date.now()
  const candidates = ["alfa/uno", "beta/dos"]
  check("sin bloqueos: el primer candidato", L.librarianModelChoice(candidates, null, now) === "alfa/uno")

  const file = join(dir, "apex-swarm.json")
  M.writeState(file, M.withBlock({ tiers: {}, known: [] }, "alfa", now + 60_000))
  check(
    "proveedor bloqueado por cuota: el siguiente candidato",
    L.librarianModelChoice(candidates, M.readState(file, now), now) === "beta/dos",
  )
  M.writeState(file, M.withBlock(M.withBlock({ tiers: {}, known: [] }, "alfa", now + 60_000), "beta", now + 60_000))
  check(
    "todos bloqueados: el primero de la lista (como el advisor)",
    L.librarianModelChoice(candidates, M.readState(file, now), now) === "alfa/uno",
  )

  console.log("\n## applyLibrarianModel")
  const applied = new Map<string, string>()
  const ok = fakeCtx()
  check("modelo sin barra: no cambia nada", (await L.applyLibrarianModel(ok.ctx, "ses_l", "sinbarra", applied)) === false && ok.switches.length === 0)
  check("cambia la sesión al modelo pedido", (await L.applyLibrarianModel(ok.ctx, "ses_l", "alfa/uno", applied)) === true)
  check("el cambio va con providerID e id", same(ok.switches[0]?.model, { providerID: "alfa", id: "uno" }), ok.switches)
  check("la nota de la sesión guarda el modelo", H.hiddenSessionModel("apex-librarian", "ses_l") === "alfa/uno")
  await L.applyLibrarianModel(ok.ctx, "ses_l", "alfa/uno", applied)
  check("mismo modelo en el pase siguiente: no vuelve a cambiar", ok.switches.length === 1, ok.switches.length)
  await L.applyLibrarianModel(ok.ctx, "ses_l", "beta/dos", applied)
  check("otro modelo: cambia otra vez", ok.switches.length === 2 && same(ok.switches[1]?.model, { providerID: "beta", id: "dos" }))

  const bad = fakeCtx(true)
  const before = H.hiddenSessionModel("apex-librarian", "ses_fail")
  const failedOk = await L.applyLibrarianModel(bad.ctx, "ses_fail", "gamma/tres", new Map())
  check("fallo de switchModel: false", failedOk === false)
  check("fallo de switchModel: la nota vuelve a como estaba", H.hiddenSessionModel("apex-librarian", "ses_fail") === before, H.hiddenSessionModel("apex-librarian", "ses_fail"))

  console.log("\n## Nota de modelo de sesión oculta")
  H.noteHiddenSessionModel("apex-librarian", "ses_ttl", "delta/cuatro", now)
  check("nota vigente se lee", H.hiddenSessionModel("apex-librarian", "ses_ttl", now + 1000) === "delta/cuatro")
  check("nota vencida no se lee", H.hiddenSessionModel("apex-librarian", "ses_ttl", now + H.HIDDEN_SESSION_TTL_MS + 1) === undefined)
  check("sesión sin nota: undefined", H.hiddenSessionModel("apex-librarian", "ses_nunca") === undefined)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

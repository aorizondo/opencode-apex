/**
 * Copias de memoria (core/memory-fork.ts): entrega por config, cuerpos de petición, permiso dentro de
 * la copia, isUnwatchedSession, y el orden del flujo con E/S falsa (fetch y eventos simulados).
 * Ejecutar: bun test/memory-fork.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const F = await import(`${APEX}/core/memory-fork.ts`)
const ADV = await import(`${APEX}/core/advisor-session.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)
const { DEFAULT_MEMORY_TOOLS } = await import(`${APEX}/core/memory-track.ts`)
const { Effect } = await import("effect")
const SS = await import(`${APEX}/core/silent-sentinel.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}

console.log("## Entrega por config")
check("sin valor: session", F.noteRoute(undefined) === "session")
check("\"fork\": fork", F.noteRoute("fork") === "fork")
check("valor desconocido: session", F.noteRoute("x") === "session")
SS.resetSilentSentinel()
SS.markBridgeProvider("acp-test")
SS.noteSessionModel("ses_bridge", "acp-test")
SS.noteSessionModel("ses_other", "openai-test")
check("ruta efectiva: fork con puente acp → fork", (await F.effectiveRoute(undefined, "fork", "ses_bridge")) === "fork")
check("ruta efectiva: fork sin puente → session", (await F.effectiveRoute(undefined, "fork", "ses_other")) === "session")
check("ruta efectiva: fork con sesión desconocida → session", (await F.effectiveRoute(undefined, "fork", "ses_unknown")) === "session")
check("ruta efectiva: session con puente → session", (await F.effectiveRoute(undefined, "session", "ses_bridge")) === "session")
check("schema: default session", apexConfigSchema.parse({}).advisor?.learn?.deliver === "session", apexConfigSchema.parse({}).advisor?.learn)
check(
  "schema: acepta fork",
  apexConfigSchema.parse({ advisor: { learn: { deliver: "fork" } } }).advisor?.learn?.deliver === "fork",
)
let rejected = false
try {
  apexConfigSchema.parse({ advisor: { learn: { deliver: "otra" } } })
} catch {
  rejected = true
}
check("schema: rechaza otro valor", rejected)

console.log("\n## Cuerpos de petición")
const fork = F.forkRequest("ses_root")
check("fork: POST /api/session/{id}/fork con cuerpo {}", fork.method === "POST" && fork.path === "/api/session/ses_root/fork" && JSON.stringify(fork.body) === "{}", fork)
check("fork: el id se codifica", F.forkRequest("ses a/b").path === "/api/session/ses%20a%2Fb/fork", F.forkRequest("ses a/b"))
const tag = F.tagRequest("ses_child", "ses_root")
check(
  "tag: PATCH archived + metadata.apexMemoryFork",
  tag.method === "PATCH" &&
    tag.path === "/api/session/ses_child" &&
    JSON.stringify(tag.body) === JSON.stringify({ archived: true, metadata: { apexMemoryFork: "ses_root" } }),
  tag,
)
const drop = F.deleteRequest("ses_child")
check("delete: DELETE /api/session/{id}", drop.method === "DELETE" && drop.path === "/api/session/ses_child" && drop.body === undefined, drop)
const text = F.forkNoteText("NOTA")
check("nota: encabezado propio en inglés y luego la nota", text.startsWith(F.FORK_NOTE_HEAD) && text.endsWith("\n\nNOTA"), text)
check("encabezado: pide solo memoria, no tocar ficheros y zero text", F.FORK_NOTE_HEAD.includes("memory tools") && F.FORK_NOTE_HEAD.includes("touch files") && F.FORK_NOTE_HEAD.includes("zero text"))
check("encabezado: es una nota de apex (lo lee el filtro de centinela)", F.FORK_NOTE_HEAD.startsWith("Silent note:"))
const bridgeText = F.forkNoteText("NOTA", true)
check("raíz del puente: encabezado con U+200B, sin «zero text», con la nota al final", bridgeText.includes("​") && !bridgeText.includes("zero text") && bridgeText.includes("Apex notes only") && bridgeText.endsWith("\n\nNOTA"), bridgeText)
check("raíz normal: la nota no cambia", F.forkNoteText("NOTA", false) === text)

console.log("\n## Permiso dentro de la copia")
const P = DEFAULT_MEMORY_TOOLS
for (const action of ["hindsight_search_pages", "hindsight_ingest_document", "bf-memory_store", "read", "glob", "grep", "list", "execute"]) {
  check(`permitido: ${action}`, F.forkPermission(action, P) === "allow")
}
for (const action of ["edit", "write", "multiedit", "apply_patch", "bash", "shell", "task", "subagent", "apex_plan_update", "apex_advisor_decide", "webfetch"]) {
  check(`denegado: ${action}`, F.forkPermission(action, P) === "deny")
}

console.log("\n## Metadata de la copia (isUnwatchedSession)")
const ctxWith = (meta: Record<string, Record<string, unknown>>) =>
  ({ session: { get: ({ sessionID }: { sessionID: string }) => Effect.succeed({ metadata: meta[sessionID] }) } }) as never
const copyCtx = ctxWith({ ses_copy: { apexMemoryFork: "ses_root" }, ses_plain: {}, ses_tour: { apexTour: true } })
check("copia: no vigilada", (await ADV.isUnwatchedSession(copyCtx, "ses_copy")) === true)
check("sesión normal: vigilada", (await ADV.isUnwatchedSession(copyCtx, "ses_plain")) === false)
check("tour: sigue sin vigilar", (await ADV.isUnwatchedSession(copyCtx, "ses_tour")) === true)
check("memoryForkRoot: la raíz de la copia", (await F.memoryForkRoot(copyCtx, "ses_copy")) === "ses_root")
check("memoryForkRoot: sesión normal → undefined", (await F.memoryForkRoot(copyCtx, "ses_plain")) === undefined)

/** E/S falsa: registra cada llamada en orden. Las opciones fijan cada respuesta. */
function fakeIO(opts: {
  createOk?: boolean
  noId?: boolean
  /** Respuesta del fork con la forma plana `{ id }` (respaldo); por defecto el sobre `{ data: Session.Info }`. */
  plainId?: boolean
  patch?: "ok" | "fail" | "throw"
  sendOk?: boolean
  turn?: Promise<"succeeded" | "failed"> | "never"
  deleteOk?: boolean
  deleteThrows?: boolean
}) {
  const calls: string[] = []
  const logs: string[] = []
  const sent: string[] = []
  let t = 1_000_000
  const io = {
    request: async (method: string, path: string) => {
      calls.push(`${method} ${path}`)
      if (method === "POST") {
        if (opts.createOk === false) return { ok: false }
        // La forma real del servidor es el sobre { data: Session.Info }; el mock la sigue.
        if (opts.noId) return { ok: true, json: {} }
        return { ok: true, json: opts.plainId ? { id: "ses_child" } : { data: { id: "ses_child", title: "fork", parentID: "ses_root" } } }
      }
      if (method === "PATCH") {
        if (opts.patch === "throw") throw new Error("patch down")
        return { ok: opts.patch !== "fail" }
      }
      if (method === "DELETE") {
        if (opts.deleteThrows) throw new Error("delete down")
        return { ok: opts.deleteOk !== false }
      }
      return { ok: false }
    },
    watchTurn: (child: string) => {
      calls.push(`watch ${child}`)
      return {
        done: opts.turn === "never" || opts.turn === undefined ? new Promise<"succeeded" | "failed">(() => undefined) : opts.turn,
        cancel: () => void calls.push("cancel"),
      }
    },
    send: async (child: string, body: string) => {
      calls.push(`send ${child}`)
      sent.push(body)
      return opts.sendOk !== false
    },
    log: (level: string, line: string) => void logs.push(`${level} ${line}`),
    now: () => (t += 2000),
  }
  return { io, calls, logs, sent }
}

console.log("\n## Flujo con E/S falsa")
{
  const f = fakeIO({ turn: Promise.resolve("succeeded") })
  const out = await F.deliverViaFork(f.io, "ses_root", "NOTA", 1000)
  check("éxito: resultado succeeded", out === "succeeded", out)
  check(
    "éxito: orden POST → PATCH → watch → send → cancel → DELETE",
    JSON.stringify(f.calls) ===
      JSON.stringify([
        "POST /api/session/ses_root/fork",
        "PATCH /api/session/ses_child",
        "watch ses_child",
        "send ses_child",
        "cancel",
        "DELETE /api/session/ses_child",
      ]),
    f.calls,
  )
  check("éxito: la nota lleva el encabezado y la nota", f.sent.length === 1 && f.sent[0] === F.forkNoteText("NOTA"), f.sent)
  check("éxito: el log tiene duración", f.logs.some((l) => /\d+ s\)/.test(l)) && f.logs.some((l) => l.includes("deleted")), f.logs)
}
{
  const f = fakeIO({ turn: Promise.resolve("failed") })
  const out = await F.deliverViaFork(f.io, "ses_root", "NOTA", 1000)
  check("fallo del turno: failed y DELETE", out === "failed" && f.calls.at(-1) === "DELETE /api/session/ses_child", { out, calls: f.calls })
}
{
  const f = fakeIO({ turn: "never" })
  const out = await F.deliverViaFork(f.io, "ses_root", "NOTA", 10)
  check("plazo vencido: timeout, cancel y DELETE", out === "timeout" && f.calls.includes("cancel") && f.calls.at(-1) === "DELETE /api/session/ses_child", { out, calls: f.calls })
}
{
  const f = fakeIO({ sendOk: false, turn: "never" })
  const out = await F.deliverViaFork(f.io, "ses_root", "NOTA", 1000)
  check("send falla: error y DELETE igual", out === "error" && f.calls.at(-1) === "DELETE /api/session/ses_child", { out, calls: f.calls })
}
{
  const f = fakeIO({ patch: "fail", turn: "never" })
  const out = await F.deliverViaFork(f.io, "ses_root", "NOTA", 1000)
  check(
    "PATCH falla: error, sin watch ni send, y DELETE",
    out === "error" && !f.calls.some((c) => c.startsWith("send") || c.startsWith("watch")) && f.calls.at(-1) === "DELETE /api/session/ses_child",
    { out, calls: f.calls },
  )
}
{
  const f = fakeIO({ patch: "throw", turn: "never" })
  const out = await F.deliverViaFork(f.io, "ses_root", "NOTA", 1000)
  check("PATCH lanza: error y DELETE igual", out === "error" && f.calls.at(-1) === "DELETE /api/session/ses_child", { out, calls: f.calls })
}
{
  const f = fakeIO({ createOk: false })
  const out = await F.deliverViaFork(f.io, "ses_root", "NOTA", 1000)
  check("sin copia creada: error y nada que borrar", out === "error" && f.calls.length === 1, { out, calls: f.calls })
}
{
  const f = fakeIO({ noId: true })
  const out = await F.deliverViaFork(f.io, "ses_root", "NOTA", 1000)
  check("respuesta sin id: error y nada que borrar", out === "error" && f.calls.length === 1, { out, calls: f.calls })
}
{
  const f = fakeIO({ turn: Promise.resolve("succeeded"), deleteThrows: true })
  let threw = false
  let out: unknown
  try {
    out = await F.deliverViaFork(f.io, "ses_root", "NOTA", 1000)
  } catch {
    threw = true
  }
  check("DELETE lanza: no lanza y deja el aviso", !threw && out === "succeeded" && f.logs.some((l) => l.includes("could NOT be deleted")), { threw, out, logs: f.logs })
}

console.log("\n## Fin de turno (versión viva, eventos simulados)")
{
  const io = F.liveForkIO({} as never)
  const w = io.watchTurn("ses_w")
  F.settleForkTurn("ses_w", "session.execution.failed")
  check("evento failed resuelve la espera", (await w.done) === "failed")
  F.settleForkTurn("ses_w", "session.execution.succeeded")
  const ok = io.watchTurn("ses_ok")
  F.settleForkTurn("ses_ok", "session.execution.succeeded")
  check("evento succeeded resuelve la espera", (await ok.done) === "succeeded")
  const cut = io.watchTurn("ses_cut")
  F.settleForkTurn("ses_cut", "session.execution.interrupted")
  check("evento interrupted resuelve la espera como failed (no queda colgada)", (await cut.done) === "failed")
  const other = io.watchTurn("ses_other")
  F.settleForkTurn("ses_other", "session.execution.started")
  const pending = await Promise.race([other.done.then(() => "resolved"), new Promise((r) => setTimeout(() => r("pending"), 5))])
  check("otro tipo de evento no resuelve", pending === "pending", pending)
  other.cancel()
  const gone = io.watchTurn("ses_gone")
  gone.cancel()
  F.settleForkTurn("ses_gone", "session.execution.succeeded")
  const late = await Promise.race([gone.done.then(() => "resolved"), new Promise((r) => setTimeout(() => r("pending"), 5))])
  check("cancel quita la espera", late === "pending", late)
}

console.log("\n## Forma de la respuesta del fork (regresión: sobre { data } y forma plana)")
for (const [name, plainId] of [["sobre { data: Session.Info }", false], ["forma plana { id }", true]] as const) {
  const f = fakeIO({ turn: Promise.resolve("succeeded"), plainId })
  const out = await F.deliverViaFork(f.io, "ses_root", "NOTA", 1000)
  check(
    `${name}: se lee el id, se marca, se envía y se borra`,
    out === "succeeded" && f.calls[0] === "POST /api/session/ses_root/fork" && f.calls.includes("PATCH /api/session/ses_child")
      && f.calls.includes("send ses_child") && f.calls.at(-1) === "DELETE /api/session/ses_child",
    { out, calls: f.calls },
  )
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

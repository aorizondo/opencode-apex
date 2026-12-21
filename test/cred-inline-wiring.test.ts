/**
 * Inline credential view wiring (core/cred-ui.ts): the MCP App is published through the tool's progress once the
 * page exists, cleared (`mcpApp: null`) on every settle, and the native mobile form says so only when it was
 * published. The viewID travels only in the progress update's resource URI: never in events, forms, logs or notices.
 * Sin servidor: el canal, los formularios, las páginas y el progreso van inyectados.
 * Ejecutar: bun test/cred-inline-wiring.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createCredUi } = await import(`${APEX}/core/cred-ui.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

const SECRET = "s3cr3t-VALUE-inline-987"
const VIEW = "vw_TEST_inline_4f9"
const DIR = "/work/project"
const INLINE_LINE = "Or use the form above in the conversation."
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const TOKEN_FIELD = [{ key: "token", title: "Token", secret: true, required: true }]

type Draft = { title: string; metadata?: Record<string, unknown>; fields: Record<string, unknown>[] }

/** Páginas falsas: `viewID` se devuelve solo si se pasa. `order` anota el orden de create frente a progress. */
function fakePages(viewID: string | undefined, order: string[]) {
  const right = "48"
  return {
    async create(_spec: unknown) {
      order.push("create")
      return viewID === undefined
        ? { status: "ok" as const, id: "pg_1", url: "https://route.example/c/pg_1.secret" }
        : { status: "ok" as const, id: "pg_1", url: "https://route.example/c/pg_1.secret", viewID }
    },
    async verify(_id: string, word: string) {
      return word === right
    },
    async take(_id: string) {
      return { token: SECRET }
    },
    async deliver(_id: string, _items: unknown[]) {
      return true
    },
    async status(_id: string) {
      return "bound"
    },
    async close(_id: string) {},
  }
}

/** Canal de prueba: guarda cada llamada a una dep de salida (emit, settled, forms, cancel, notify) y el progreso. */
function makeCase(options: { viewID?: string; withProgress?: boolean; mobile?: Record<string, unknown>; timeoutMs?: number } = {}) {
  const order: string[] = []
  const progressCalls: Record<string, unknown>[] = []
  const progress = async (update: Record<string, unknown>) => {
    order.push("progress")
    progressCalls.push(update)
  }
  const emitted: { requestID: string }[] = []
  const settled: string[] = []
  const forms: { draft: Draft; sessionID: string; directory: string }[] = []
  const cancelled: unknown[] = []
  const notices: unknown[] = []
  const ui = createCredUi({
    fallbackMs: 20,
    mobile: { mode: "always", ...options.mobile },
    pages: fakePages(options.viewID, order),
  })
  ui.attach({
    emit: (event: { requestID: string }) => {
      emitted.push(event)
    },
    emitSettled: (requestID: string) => {
      settled.push(requestID)
    },
    openForm: async (input: { sessionID: string; directory: string; draft: Draft }) => {
      forms.push(input)
      return "frm_inline"
    },
    cancelForm: async (input: unknown) => {
      cancelled.push(input)
      return true
    },
    notify: async (input: unknown) => {
      notices.push(input)
    },
    clearNotice: async (requestID: string) => {
      notices.push({ clear: requestID })
    },
  })
  const pending = (timeoutMs = options.timeoutMs ?? 5000) =>
    ui.port.requestEntry({
      sessionID: "ses_1",
      directory: DIR,
      kind: "add",
      name: "github",
      fields: TOKEN_FIELD,
      timeoutMs,
      ...(options.withProgress === false ? {} : { progress }),
    })
  return { ui, order, progressCalls, emitted, settled, forms, cancelled, notices, pending }
}

const clearOf = (update: Record<string, unknown> | undefined) => !!update && "mcpApp" in update && update.mcpApp === null
const publishedOf = (update: Record<string, unknown> | undefined) =>
  JSON.stringify(update) === JSON.stringify({ mcpApp: { server: "apex", resourceUri: `ui://apex/cred/${VIEW}`, content: [] } })

console.log("\n[publicación: progress tras crear la página]")
{
  const c = makeCase({ viewID: VIEW })
  const p = c.pending()
  await wait(20)
  check("1. progress se llama una sola vez, con el mcpApp exacto", c.progressCalls.length === 1 && publishedOf(c.progressCalls[0]), c.progressCalls)
  check("1. progress va después de create", c.order.join() === "create,progress", c.order)
  const id = c.emitted.at(-1)?.requestID ?? ""
  const grant = c.ui.claim({ requestID: id }, DIR) as { token: string }
  c.ui.cancel({ requestID: id, token: grant.token }, DIR)
  await p
}

console.log("\n[limpieza al responder]")
{
  // 2. Submit.
  const c = makeCase({ viewID: VIEW })
  const p = c.pending()
  await wait(20)
  const id = c.emitted.at(-1)?.requestID ?? ""
  const grant = c.ui.claim({ requestID: id }, DIR) as { token: string }
  const sent = c.ui.submit({ requestID: id, token: grant.token, fields: { token: SECRET } }, DIR)
  const result = (await p) as { status: string }
  await wait(10)
  const last = c.progressCalls.at(-1)
  check("2. submit acepta y resuelve submitted", sent.status === "accepted" && result.status === "submitted", { sent, result })
  check("2. la limpieza final es mcpApp: null (no undefined)", c.progressCalls.length === 2 && clearOf(last), c.progressCalls)
  check("2. la limpieza va una sola vez", c.progressCalls.filter(clearOf).length === 1, c.progressCalls)
}
{
  // 3a. Cancel.
  const c = makeCase({ viewID: VIEW })
  const p = c.pending()
  await wait(20)
  const id = c.emitted.at(-1)?.requestID ?? ""
  const grant = c.ui.claim({ requestID: id }, DIR) as { token: string }
  c.ui.cancel({ requestID: id, token: grant.token }, DIR)
  const result = (await p) as { status: string }
  await wait(10)
  check("3a. cancelar resuelve cancelled y limpia con mcpApp: null", result.status === "cancelled" && c.progressCalls.length === 2 && clearOf(c.progressCalls.at(-1)), { result, calls: c.progressCalls })
}
{
  // 3b. Timeout (deadline).
  const c = makeCase({ viewID: VIEW, timeoutMs: 120 })
  const result = (await c.pending(120)) as { status: string }
  await wait(10)
  check("3b. el plazo resuelve timeout y limpia con mcpApp: null", result.status === "timeout" && c.progressCalls.length === 2 && clearOf(c.progressCalls.at(-1)), { result, calls: c.progressCalls })
}

console.log("\n[sin progress: ninguna llamada]")
{
  // 4a. Mobile off: nada que publicar.
  const c = makeCase({ viewID: VIEW, mobile: { enabled: false } })
  const result = (await c.pending()) as { status: string; reason?: string }
  await wait(10)
  check("4a. mobile off: cancelled no-ui, sin progress ni formulario", result.status === "cancelled" && result.reason === "no-ui" && c.progressCalls.length === 0 && c.forms.length === 0, { result, calls: c.progressCalls })
}
{
  // 4b. create sin viewID.
  const c = makeCase({})
  const p = c.pending()
  await wait(20)
  check("4b. sin viewID: ningún progress, sí formulario", c.progressCalls.length === 0 && c.forms.length === 1, { calls: c.progressCalls, forms: c.forms.length })
  const id = c.emitted.at(-1)?.requestID ?? ""
  const grant = c.ui.claim({ requestID: id }, DIR) as { token: string }
  c.ui.cancel({ requestID: id, token: grant.token }, DIR)
  await p
  await wait(10)
  check("4b. sin viewID: tampoco hay limpieza", c.progressCalls.length === 0, c.progressCalls)
}
{
  // 4c. Sin progress pasado: el viewID no tiene adónde ir, pero nada revienta.
  const c = makeCase({ viewID: VIEW, withProgress: false })
  const p = c.pending()
  await wait(20)
  check("4c. sin progress: ningún progress, formulario abierto", c.progressCalls.length === 0 && c.forms.length === 1, { calls: c.progressCalls, forms: c.forms.length })
  const id = c.emitted.at(-1)?.requestID ?? ""
  const grant = c.ui.claim({ requestID: id }, DIR) as { token: string }
  c.ui.cancel({ requestID: id, token: grant.token }, DIR)
  const result = (await p) as { status: string }
  check("4c. sin progress: la petición se cierra igual", result.status === "cancelled")
}

console.log("\n[formulario nativo: la línea inline solo si se publicó]")
{
  const withView = makeCase({ viewID: VIEW })
  const pa = withView.pending()
  await wait(20)
  const answerWith = withView.forms[0]?.draft.fields.find((field) => field.key === "answer")
  check("5. publicada: el formulario dice «Or use the form above»", String(answerWith?.description ?? "").includes(INLINE_LINE), answerWith)
  const idA = withView.emitted.at(-1)?.requestID ?? ""
  const grantA = withView.ui.claim({ requestID: idA }, DIR) as { token: string }
  withView.ui.cancel({ requestID: idA, token: grantA.token }, DIR)
  await pa

  const without = makeCase({})
  const pb = without.pending()
  await wait(20)
  const answerWithout = without.forms[0]?.draft.fields.find((field) => field.key === "answer")
  check("5. no publicada: el formulario no dice «Or use the form above»", !!answerWithout && !String(answerWithout.description ?? "").includes(INLINE_LINE), answerWithout)
  const idB = without.emitted.at(-1)?.requestID ?? ""
  const grantB = without.ui.claim({ requestID: idB }, DIR) as { token: string }
  without.ui.cancel({ requestID: idB, token: grantB.token }, DIR)
  await pb
}

console.log("\n[el viewID no sale por eventos, formularios, avisos ni logs]")
{
  const logs: string[] = []
  const original = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug }
  const capture = (...args: unknown[]) => {
    logs.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "))
  }
  console.log = capture
  console.error = capture
  console.warn = capture
  console.info = capture
  console.debug = capture
  try {
    const c = makeCase({ viewID: VIEW })
    const p = c.pending()
    await wait(20)
    const id = c.emitted.at(-1)?.requestID ?? ""
    const grant = c.ui.claim({ requestID: id }, DIR) as { token: string }
    c.ui.cancel({ requestID: id, token: grant.token }, DIR)
    await p
    await wait(10)

    const outputs = JSON.stringify({ emitted: c.emitted, settled: c.settled, forms: c.forms, cancelled: c.cancelled, notices: c.notices, logs })
    check("6. ninguna salida (eventos, settled, formularios, cancel, avisos, logs) contiene el viewID", !outputs.includes(VIEW), outputs.slice(0, 200))
    check("6. el viewID sí viaja por progress (control positivo)", JSON.stringify(c.progressCalls).includes(VIEW), c.progressCalls)
  } finally {
    console.log = original.log
    console.error = original.error
    console.warn = original.warn
    console.info = original.info
    console.debug = original.debug
  }
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

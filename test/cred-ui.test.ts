/**
 * Credential UI (core/cred-ui.ts, core/cred-mask.ts): claim race, token single use and binding,
 * no value or token on the event stream, the mobile channel (native forms + one-time page), validation
 * without values, TTLs, and the TUI masking buffer. Sin servidor: el canal, los formularios y las páginas van inyectados.
 * Ejecutar: bun test/cred-ui.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createCredUi } = await import(`${APEX}/core/cred-ui.ts`)
const { maskText, stepMask } = await import(`${APEX}/rpc-ui.ts`)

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

const SECRET = "s3cr3t-VALUE-xyz-123"
const DIR = "/work/project"
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type Draft = { title: string; metadata?: Record<string, unknown>; fields: Record<string, unknown>[] }

/**
 * Páginas falsas: `right` es el código que el daemon mostraría (aquí, fijo). El plugin no lo recibe:
 * `create` solo devuelve el ID y la URL.
 */
function fakePages(mode: "ok" | "no-tunnel" = "ok") {
  const calls: { op: string; arg?: unknown }[] = []
  let input: { labels: string[]; fields: unknown[]; kind: string } | undefined
  let right = ""
  let values: Record<string, string> | null = null
  let state = "bound"
  const port = {
    async create(spec: { labels: string[]; fields: unknown[]; kind: string }) {
      calls.push({ op: "create" })
      input = spec
      if (mode === "no-tunnel") return { status: "no-tunnel" as const }
      right = "48"
      return { status: "ok" as const, id: "pg_1", url: "https://route.example/c/pg_1.secret" }
    },
    async verify(_id: string, word: string) {
      calls.push({ op: "verify", arg: word })
      return word === right
    },
    async take(_id: string) {
      calls.push({ op: "take" })
      return values
    },
    async deliver(_id: string, items: unknown[]) {
      calls.push({ op: "deliver", arg: items })
      return true
    },
    async status(_id: string) {
      calls.push({ op: "status" })
      return state
    },
    async close(_id: string) {
      calls.push({ op: "close" })
    },
  }
  return {
    port,
    calls,
    get input() {
      return input
    },
    get right() {
      return right
    },
    setValues(next: Record<string, string> | null) {
      values = next
    },
    setState(next: string) {
      state = next
    },
  }
}

/** Canal de prueba: guarda lo que se emite, los formularios que se abren y los cierres. */
function makeUi(
  fallbackMs: number,
  formID: string | null = "frm_test",
  options: { mobile?: Record<string, unknown>; pages?: ReturnType<typeof fakePages> | null; viewers?: (sessionID: string, now: number) => unknown[] } = {},
) {
  const events: { requestID: string; directory?: string }[] = []
  const settled: string[] = []
  const forms: { draft: Draft }[] = []
  const cancelled: { formID: string; message: string }[] = []
  const pages = options.pages === undefined ? fakePages() : options.pages
  const ui = createCredUi({ fallbackMs, mobile: options.mobile as never, pages: pages?.port as never })
  ui.attach({
    emit: (event: { requestID: string; directory?: string }) => events.push(event),
    emitSettled: (requestID: string) => settled.push(requestID),
    openForm: async (input: { draft: Draft }) => {
      forms.push(input)
      return formID
    },
    cancelForm: async (input: { formID: string; message: string }) => {
      cancelled.push({ formID: input.formID, message: input.message })
      return true
    },
    viewers: options.viewers as never,
  })
  return { ui, events, forms, settled, cancelled, pages }
}

const entryInput = (fields: { key: string; title: string; secret: boolean; required?: boolean; value?: string }[], timeoutMs = 5000) => ({
  sessionID: "ses_1",
  directory: DIR,
  kind: "add" as const,
  name: "github",
  fields,
  timeoutMs,
})

const TOKEN_FIELD = [{ key: "token", title: "Token", secret: true, required: true }]

/** Toda campo de texto de un formulario de credenciales lleva opciones: la app no envía los que no las tienen. */
function everyStringHasOptions(draft: Draft): boolean {
  return draft.fields.every((field) => field.type !== "string" || (Array.isArray(field.options) && (field.options as unknown[]).length > 0))
}

console.log("\n[reclamación]")
{
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false } })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const first = ui.claim({ requestID: id }, DIR)
  const second = ui.claim({ requestID: id }, DIR)
  check("la primera reclamación gana y trae token", first.status === "granted" && typeof (first as { token?: string }).token === "string", first)
  check("la segunda reclamación también se concede, con el mismo token y campos", second.status === "granted" && (second as { token: string }).token === (first as { token: string }).token && JSON.stringify(second) === JSON.stringify(first), second)
  const token = (first as { token: string }).token
  check("el token son 32 bytes", Buffer.from(token, "base64url").length === 32)
  ui.cancel({ requestID: id, token }, DIR)
  check("cancelar cierra la petición", (await pending).status === "cancelled")
}

console.log("\n[reclamación múltiple: hasta 4 UIs con el mismo token]")
{
  // (a) Dos reclamantes; el submit de cualquiera con el token gana; el siguiente submit ya no sirve.
  const { ui, events, settled } = makeUi(1000, null, { mobile: { enabled: false } })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const desktop = ui.claim({ requestID: id }, DIR) as { token: string }
  const tui = ui.claim({ requestID: id }, DIR) as { token: string }
  check("(a) dos reclamaciones con el mismo token", desktop.token === tui.token && typeof desktop.token === "string")
  check("(a) el submit de la segunda UI con el token gana", ui.submit({ requestID: id, token: tui.token, fields: { token: SECRET } }, DIR).status === "accepted")
  const result = await pending
  check("(a) el port resuelve submitted con el valor", result.status === "submitted" && (result as { values: Record<string, string> }).values.token === SECRET, result)
  check("(a) el segundo submit (la otra UI) llega tarde: gone", ui.submit({ requestID: id, token: desktop.token, fields: { token: SECRET } }, DIR).status === "gone")
  check("(a) cred.settled cierra la petición en las dos UI", settled.filter((item) => item === id).length === 1)
  check("(a) nada pendiente", ui.size() === 0)
}
{
  // (b) Cancelar desde una de las UI cancela la petición para todas.
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false } })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const desktop = ui.claim({ requestID: id }, DIR) as { token: string }
  const tui = ui.claim({ requestID: id }, DIR) as { token: string }
  check("(b) cancelar con el token de una UI cancela", ui.cancel({ requestID: id, token: tui.token }, DIR).status === "cancelled")
  check("(b) la petición resuelve cancelled", (await pending).status === "cancelled")
  check("(b) la otra UI ya no puede enviar: gone", ui.submit({ requestID: id, token: desktop.token, fields: { token: SECRET } }, DIR).status === "gone")
}
{
  // (c) Hasta MAX_CLAIMS (4) reclamaciones; la quinta recibe claimed.
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false } })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const grants = [1, 2, 3, 4].map(() => ui.claim({ requestID: id }, DIR) as { status: string; token: string })
  check("(c) cuatro reclamaciones concedidas con el mismo token", grants.every((grant) => grant.status === "granted" && grant.token === grants[0]?.token))
  const fifth = ui.claim({ requestID: id }, DIR)
  check("(c) la quinta reclamación recibe claimed, sin token", fifth.status === "claimed" && !("token" in fifth), fifth)
  ui.cancel({ requestID: id, token: grants[0]?.token ?? "" }, DIR)
  check("(c) cancelar cierra la petición", (await pending).status === "cancelled")
}
{
  // (d) Con el formulario móvil abierto, una reclamación recibe fallback (sin token) aunque haya llegado el plazo.
  const { ui, events, forms } = makeUi(20, "frm_d", { pages: fakePages() })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  await wait(60)
  const claim = ui.claim({ requestID: id }, DIR)
  check("(d) con el formulario móvil abierto: fallback, sin token", forms.length === 1 && claim.status === "fallback" && !("token" in claim), claim)
  ui.formCancelled("frm_d")
  check("(d) el formulario cancelado cierra la petición", (await pending).status === "cancelled")
}
{
  // (e) Una reclamación a tiempo impide que el temporizador abra el canal móvil; más reclamaciones tras el plazo siguen concedidas.
  const { ui, events, forms, pages } = makeUi(20, "frm_e", { pages: fakePages() })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 300))
  const id = events.at(-1)?.requestID ?? ""
  const first = ui.claim({ requestID: id }, DIR)
  await wait(60)
  const later = ui.claim({ requestID: id }, DIR)
  check("(e) el temporizador no abre el canal móvil tras una reclamación", forms.length === 0 && pages?.calls.some((c) => c.op === "create") !== true)
  check("(e) una reclamación posterior al plazo sigue concedida", first.status === "granted" && later.status === "granted", [first, later])
  check("(e) sin formulario ni página, el plazo cierra la petición", (await pending).status === "timeout" && forms.length === 0)
}

console.log("\n[token: un solo uso y ligadura]")
{
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false } })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  check("otro directorio no ve la petición", ui.submit({ requestID: id, token: granted.token, fields: { token: "x" } }, "/other").status === "gone")
  check("un token falso se rechaza y no consume", ui.submit({ requestID: id, token: "AAAA", fields: { token: "x" } }, DIR).status === "refused" && ui.size() === 1)
  check("el token bueno acepta", ui.submit({ requestID: id, token: granted.token, fields: { token: SECRET } }, DIR).status === "accepted")
  check("un segundo submit con el mismo token ya no sirve", ui.submit({ requestID: id, token: granted.token, fields: { token: SECRET } }, DIR).status === "gone")
  const result = await pending
  check("el valor vuelve al llamador", result.status === "submitted" && (result as { values: Record<string, string> }).values.token === SECRET)
  check("al cerrar no queda nada pendiente", ui.size() === 0)
  check("un claim tardío no devuelve nada", ui.claim({ requestID: id }, DIR).status === "gone")
}

console.log("\n[eventos sin valores ni token]")
{
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false } })
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true, value: "prefill-VALUE-999" }]))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string; fields: { value?: string }[] }
  const emitted = JSON.stringify(events)
  check("el evento no lleva el prellenado", !emitted.includes("prefill-VALUE-999"))
  check("el evento no lleva el token", !emitted.includes(granted.token))
  check("el evento lleva la carpeta de la sesión (clave del claim)", events.at(-1)?.directory === DIR, events.at(-1))
  check("la respuesta del claim sí lleva el prellenado (solo a la UI que reclama)", granted.fields[0]?.value === "prefill-VALUE-999")
  ui.cancel({ requestID: id, token: granted.token }, DIR)
  await pending

  const shown = makeUi(1000, null, { mobile: { enabled: false } })
  const showing = shown.ui.port.showValues({
    sessionID: "ses_1",
    directory: DIR,
    items: [{ name: "github", field: "token", value: SECRET }],
    reason: "check the token",
    ttlMs: 5000,
  })
  const showID = shown.events.at(-1)?.requestID ?? ""
  // H1: show es una aprobación. La reclamación no trae valores; el valor sale solo en la respuesta del submit que aprueba.
  const showGrant = shown.ui.claim({ requestID: showID }, DIR) as unknown as { token: string; items: { value?: string }[]; options: { id: string }[] }
  check("show: la reclamación no trae valores", showGrant.items[0]?.value === undefined && !JSON.stringify(showGrant).includes(SECRET), showGrant)
  check("show: Deny es la primera opción", showGrant.options[0]?.id === "deny", showGrant.options)
  check("show: el evento no trae valores", !JSON.stringify(shown.events).includes(SECRET))
  const approved = shown.ui.submit({ requestID: showID, token: showGrant.token, fields: { option: "show" } }, DIR) as unknown as { status: string; items?: { value: string }[] }
  check("show: el submit que aprueba devuelve los valores", approved.status === "accepted" && approved.items?.[0]?.value === SECRET, approved)
  const outcome = await showing
  check("show: el port resuelve shown, sin valores", outcome.status === "shown" && !JSON.stringify(outcome).includes(SECRET), outcome)
}
{
  // Deny first: declining cancels and no value leaves in any reply.
  const declined = makeUi(1000, null, { mobile: { enabled: false } })
  const declining = declined.ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "deny", ttlMs: 5000 })
  const declinedID = declined.events.at(-1)?.requestID ?? ""
  const claimed = declined.ui.claim({ requestID: declinedID }, DIR) as unknown as { token: string }
  const denial = declined.ui.submit({ requestID: declinedID, token: claimed.token, fields: { option: "deny" } }, DIR) as unknown as { status: string; items?: unknown }
  check("show: Deny no devuelve valores", denial.items === undefined && !JSON.stringify(denial).includes(SECRET), denial)
  check("show: Deny cancela", (await declining).status === "cancelled")
}

console.log("\n[canal móvil: fallback]")
{
  // Entry: una página y un formulario con el enlace y el código. Nada de texto libre.
  const { ui, events, forms, pages } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true, value: "prefill-VALUE-999" }]))
  const id = events.at(-1)?.requestID ?? ""
  await wait(60)
  check("sin reclamación en el plazo se abre la página y un formulario", forms.length === 1 && pages?.calls.some((c) => c.op === "create") === true, forms.length)
  const draft = forms[0]?.draft as Draft
  check("el formulario de entrada: enlace (external) y código (string libre)", draft.fields[0]?.type === "external" && draft.fields[1]?.type === "string")
  check("el formulario no lleva el valor prellenado del secreto", !JSON.stringify(draft).includes("prefill-VALUE-999"))
  check("el campo del código: texto libre con patrón de dos dígitos, sin opciones", draft.fields[1]?.pattern === "^[0-9]{2}$" && draft.fields[1]?.custom === true && draft.fields[1]?.options === undefined)
  check("sin negativa: ninguna opción Cancel ni Deny en el formulario", !JSON.stringify(draft).includes('"Cancel"') && !JSON.stringify(draft).includes('"Deny"'))
  check("el formulario va marcado como de credenciales", draft.metadata?.apex === "cred")
  // Sin el ID de la petición: un UUID aleatorio puede contener el código de dos dígitos por azar.
  check("el código no sale en ningún evento ni en el formulario", !JSON.stringify(events).replaceAll(id, "").includes(pages?.right ?? "∅") && !JSON.stringify(draft).replaceAll(id, "").includes(pages?.right ?? "∅"))
  check("tras abrir el formulario, las reclamaciones se rechazan", ui.claim({ requestID: id }, DIR).status === "fallback")
  check("cancelar el formulario cancela la petición", ui.formCancelled("frm_test") === true)
  check("la petición termina en cancelled", (await pending).status === "cancelled")
  check("un formulario ajeno no se reclama", ui.formReplied("frm_other", {}) === false)
}
{
  // Aprobación: formulario nativo, la negativa primero, sin valor por defecto.
  const { ui, forms } = makeUi(20, "frm_ap", { pages: null })
  const pending = ui.port.askApproval({
    sessionID: "ses_1",
    directory: DIR,
    title: "Allow reveal",
    description: "github · read",
    options: [
      { id: "deny", label: "Deny" },
      { id: "once", label: "Allow one request" },
    ],
    writesCheckbox: true,
    timeoutMs: 5000,
  })
  await wait(60)
  const draft = forms[0]?.draft as Draft
  const option = draft.fields[0] as { options: { value: string }[]; default?: unknown; required?: boolean; custom?: boolean }
  check("aprobación: un formulario con una elección obligatoria", forms.length === 1 && option.required === true && option.custom === false)
  check("aprobación: la negativa va primero y no hay valor por defecto", option.options[0]?.value === "deny" && option.default === undefined)
  check("aprobación: la casilla de escrituras es boolean, por defecto false", draft.fields[1]?.type === "boolean" && draft.fields[1]?.default === false)
  check("aprobación: formulario de credenciales", draft.metadata?.apex === "cred")
  check("aprobación: cada campo de texto tiene opciones", everyStringHasOptions(draft))
  check("aprobación: respuesta válida con writes", ui.formReplied("frm_ap", { option: "once", writes: true }) === true)
  const answer = await pending
  check("aprobación: answered con la opción y writes", answer.status === "answered" && (answer as { option: string }).option === "once" && (answer as { writes?: boolean }).writes === true, answer)
}
{
  // Refusal first: una opción que no se ofreció se rechaza (cancelled), no se aprueba.
  const { ui } = makeUi(20, "frm_bad", { pages: null })
  const pending = ui.port.askApproval({ sessionID: "ses_1", directory: DIR, title: "t", description: "d", options: [{ id: "deny", label: "Deny" }], timeoutMs: 5000 })
  await wait(60)
  ui.formReplied("frm_bad", { option: "always" })
  check("aprobación: opción no ofrecida → cancelled", (await pending).status === "cancelled")
}
{
  // Proxy sin casilla de escritura: writes no se lee aunque venga.
  const { ui } = makeUi(20, "frm_nw", { pages: null })
  const pending = ui.port.askApproval({ sessionID: "ses_1", directory: DIR, title: "t", description: "d", options: [{ id: "once", label: "Once" }], timeoutMs: 5000 })
  await wait(60)
  ui.formReplied("frm_nw", { option: "once", writes: true })
  const answer = await pending
  check("aprobación sin casilla: writes queda en false", answer.status === "answered" && (answer as { writes?: boolean }).writes === false)
}

console.log("\n[canal móvil: código, página y valores]")
{
  // El código correcto entrega los valores; el plugin los toma del daemon una sola vez.
  const { ui, forms, pages } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  await wait(60)
  pages!.setValues({ token: SECRET })
  ui.formReplied("frm_test", { page: true, answer: pages!.right })
  const result = await pending
  check("código correcto: submitted con el valor", result.status === "submitted" && (result as { values: Record<string, string> }).values.token === SECRET, result)
  check("el formulario contestado no se cancela después", !pages!.calls.some((c) => c.op === "verify" && c.arg === undefined))
  check("la página se cierra al terminar", pages!.calls.some((c) => c.op === "close"))
  check("el valor no sale en el formulario", !JSON.stringify(forms).includes(SECRET))
}
{
  // `page` ausente o falso: cancelan sin valor (el código correcto no basta si no se tocó el enlace).
  for (const [name, answer] of [
    ["page ausente", { answer: "PLACEHOLDER" }],
    ["page falso", { page: false, answer: "PLACEHOLDER" }],
  ] as const) {
    const { ui, pages } = makeUi(20)
    const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
    await wait(60)
    pages!.setValues({ token: SECRET })
    const given = { ...answer, ...(answer.answer === "PLACEHOLDER" ? { answer: pages!.right } : {}) }
    ui.formReplied("frm_test", given)
    const result = await pending
    check(`${name}: cancelled sin valor`, result.status === "cancelled" && !JSON.stringify(result).includes(SECRET), result)
    check(`${name}: no se toma el valor de la página`, !pages!.calls.some((c) => c.op === "take"))
  }
}
{
  // Código mal formado: no llega al daemon, cuenta como intento y el formulario vuelve a salir. El tercero cancela.
  const { ui, pages, forms } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  await wait(60)
  for (const answer of ["zzz-not-offered", "12345"]) {
    ui.formReplied("frm_test", { page: true, answer })
    await wait(10)
  }
  check("mal formado: no se verifica en el daemon y el formulario vuelve a salir dos veces", forms.length === 3 && !pages!.calls.some((c) => c.op === "verify"), forms.length)
  check("mal formado: dos intentos dejan la petición abierta", ui.size() === 1)
  ui.formReplied("frm_test", { page: true, answer: "1234567" })
  await wait(10)
  check("mal formado: el tercer intento cancela la petición", (await pending).status === "cancelled")
  check("mal formado: el tercer intento cierra la página", pages!.calls.some((c) => c.op === "close"))
}
{
  // Código bien formado pero equivocado: el daemon lo rechaza y cuenta. Dos fallos y el correcto entregan el valor.
  const { ui, pages, forms } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  await wait(60)
  pages!.setValues({ token: SECRET })
  ui.formReplied("frm_test", { page: true, answer: "00" })
  await wait(10)
  check("equivocado: se verifica en el daemon y el formulario vuelve a salir", forms.length === 2 && pages!.calls.filter((c) => c.op === "verify").length === 1)
  check("equivocado: la petición sigue abierta", ui.size() === 1)
  ui.formReplied("frm_test", { page: true, answer: "11" })
  await wait(10)
  ui.formReplied("frm_test", { page: true, answer: pages!.right })
  const result = await pending
  check("dos fallos y luego el correcto: submitted con el valor", result.status === "submitted" && (result as { values: Record<string, string> }).values.token === SECRET, result)
  check("un formulario por intento, y el valor no sale en ninguno", forms.length === 3 && !JSON.stringify(forms).includes(SECRET))
}
{
  // Show por móvil: el código correcto entrega los valores a la página; el settle llega cuando la página los pide.
  const { ui, pages } = makeUi(20)
  const showing = ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "look", ttlMs: 5000 })
  await wait(60)
  check("show móvil: el formulario lleva la página y el código", pages!.input?.kind === "show" && pages!.input.labels[0] === "github · token")
  check("show móvil: la página no recibe valores al crearse", !JSON.stringify(pages!.input).includes(SECRET))
  ui.formReplied("frm_test", { page: true, answer: pages!.right })
  await wait(10)
  const delivered = pages!.calls.find((c) => c.op === "deliver")
  check("show móvil: los valores van a la página tras el código", JSON.stringify(delivered?.arg) === JSON.stringify([{ name: "github", field: "token", value: SECRET }]))
  pages!.setState("done")
  check("show móvil: la página los pidió y el resultado es shown", (await showing).status === "shown")
}
{
  // Show por móvil: código erróneo, nada se entrega.
  const { ui, pages } = makeUi(20)
  const showing = ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "look", ttlMs: 5000 })
  await wait(60)
  for (const answer of ["zzz-not-offered", "00", "11"]) {
    ui.formReplied("frm_test", { page: true, answer })
    await wait(10)
  }
  check("show móvil: tres códigos erróneos no entregan nada", (await showing).status === "cancelled" && !pages!.calls.some((c) => c.op === "deliver"))
}

console.log("\n[contienda y cierres]")
{
  // «fallback»: una reclamación a tiempo impide el canal móvil.
  const { ui, events, forms } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  await wait(60)
  check("una reclamación a tiempo impide el canal móvil", forms.length === 0)
  ui.cancel({ requestID: id, token: granted.token }, DIR)
  await pending
}
{
  // «always»: el formulario sale ya. Gana el formulario: la caja de escritorio recibe cred.settled.
  const { ui, events, forms, settled, cancelled } = makeUi(60_000, "frm_always", { mobile: { mode: "always" } })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  await wait(20)
  check("always: el formulario sale sin esperar", forms.length === 1)
  const granted = ui.claim({ requestID: id }, DIR)
  check("always: la UI también puede reclamar con el formulario abierto", granted.status === "granted")
  ui.formReplied("frm_always", { page: false, answer: "00" })
  check("always: la respuesta del formulario gana y cancela sin valor", (await pending).status === "cancelled")
  check("always: la caja recibe cred.settled", settled.includes(id))
  check("always: el formulario ya contestado no se cancela otra vez", cancelled.length === 0)
}
{
  // «always»: gana la caja: el formulario abierto se cancela con session.form.cancel.
  const { ui, events, cancelled, settled } = makeUi(60_000, "frm_lost", { mobile: { mode: "always" } })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  await wait(20)
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  ui.submit({ requestID: id, token: granted.token, fields: { token: SECRET } }, DIR)
  check("always: la caja gana y devuelve el valor", (await pending).status === "submitted")
  await wait(10)
  check("always: el formulario perdido se cancela", cancelled.length === 1 && cancelled[0]?.formID === "frm_lost")
  check("always: el cierre sale como cred.settled", settled.includes(id))
}
{
  // Plazo: el timeout cierra y cancela el formulario abierto.
  const { ui, cancelled } = makeUi(20, "frm_t", { pages: fakePages() })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 80))
  check("plazo: el resultado es timeout", (await pending).status === "timeout")
  await wait(10)
  check("plazo: el formulario se cancela", cancelled.some((c) => c.formID === "frm_t"))
}
{
  // Contested: la página cortada por otro navegador cancela la petición en el acto (sondeo).
  const { ui, pages } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  await wait(60)
  pages!.setState("contested")
  const result = await Promise.race([pending, wait(1800).then(() => "still pending")])
  check("contested: la petición se cancela sin esperar al plazo", typeof result === "object" && (result as { status: string }).status === "cancelled", result)
}

{
  // «always» sin túnel: el canal móvil no abre, pero la caja de escritorio sigue viva y contesta.
  const { ui, events, forms } = makeUi(20, null, { mobile: { mode: "always" }, pages: fakePages("no-tunnel") })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 300))
  const id = events.at(-1)?.requestID ?? ""
  await wait(40)
  const granted = ui.claim({ requestID: id }, DIR) as { status: string; token: string }
  check("always sin túnel: la caja puede reclamar", granted.status === "granted")
  ui.submit({ requestID: id, token: granted.token, fields: { token: SECRET } }, DIR)
  check("always sin túnel: la caja contesta y no hubo formulario", (await pending).status === "submitted" && forms.length === 0)
}

console.log("\n[descarga del plugin: closeAll]")
{
  // Con un formulario y una página abiertos, closeAll cancela todo y la llamada en espera se resuelve.
  const { ui, events, forms, settled, cancelled, pages } = makeUi(20, "frm_close")
  const entry = ui.port.requestEntry(entryInput(TOKEN_FIELD, 60_000))
  const approval = ui.port.askApproval({ sessionID: "ses_1", directory: DIR, title: "t", description: "d", options: [{ id: "deny", label: "Deny" }], timeoutMs: 60_000 })
  await wait(80)
  check("closeAll: hay formularios y páginas abiertos", forms.length === 2 && ui.size() === 2 && pages?.calls.some((c) => c.op === "create") === true)
  ui.closeAll()
  const [a, b] = await Promise.all([entry, approval])
  check("closeAll: las dos llamadas se resuelven como cancelled", a.status === "cancelled" && b.status === "cancelled", [a, b])
  await wait(10)
  check("closeAll: nada queda pendiente", ui.size() === 0)
  check("closeAll: los formularios abiertos se cancelan", cancelled.length === 2 && cancelled.every((c) => c.formID === "frm_close"))
  check("closeAll: la página se cierra", pages?.calls.some((c) => c.op === "close") === true)
  check("closeAll: cada petición emite cred.settled", events.every((event) => settled.includes(event.requestID)) && settled.length === 2)
  ui.closeAll()
  check("closeAll sin nada abierto no falla", ui.size() === 0)
}
{
  // Una petición que aún no abrió el canal móvil también se cancela, y el temporizador del canal no la reabre.
  const { ui, forms } = makeUi(50, "frm_early")
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 60_000))
  ui.closeAll()
  check("closeAll antes del fallback: cancelled", (await pending).status === "cancelled")
  await wait(120)
  check("closeAll antes del fallback: el canal móvil no se abre después", forms.length === 0)
}

console.log("\n[verificación y carrera con la caja]")
{
  // «always»: la caja niega mientras el daemon verifica el código. No se toma ni se entrega nada después.
  const pages = fakePages()
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => (release = resolve))
  const slow = {
    ...pages.port,
    async verify(id: string, word: string) {
      pages.calls.push({ op: "verify", arg: word })
      await gate
      return word === pages.right
    },
  }
  const { ui, events, settled } = makeUi(60_000, "frm_race", { mobile: { mode: "always" }, pages: { ...pages, port: slow } as never })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 60_000))
  const id = events.at(-1)?.requestID ?? ""
  await wait(20)
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  pages.setValues({ token: SECRET })
  ui.formReplied("frm_race", { page: true, answer: pages.right })
  await wait(10)
  ui.cancel({ requestID: id, token: granted.token }, DIR)
  release()
  check("carrera: gana la negativa de la caja", (await pending).status === "cancelled")
  await wait(20)
  check("carrera: tras verificar no se toma ningún valor", !pages.calls.some((c) => c.op === "take"))
  check("carrera: la caja recibió cred.settled", settled.includes(id))
}
{
  const pages = fakePages()
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => (release = resolve))
  const slow = {
    ...pages.port,
    async verify(id: string, word: string) {
      pages.calls.push({ op: "verify", arg: word })
      await gate
      return word === pages.right
    },
  }
  const { ui, events } = makeUi(60_000, "frm_race2", { mobile: { mode: "always" }, pages: { ...pages, port: slow } as never })
  const showing = ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "r", ttlMs: 60_000 })
  const id = events.at(-1)?.requestID ?? ""
  await wait(20)
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  ui.formReplied("frm_race2", { page: true, answer: pages.right })
  await wait(10)
  ui.submit({ requestID: id, token: granted.token, fields: { option: "deny" } }, DIR)
  release()
  check("carrera (show): gana la negativa de la caja", (await showing).status === "cancelled")
  await wait(20)
  check("carrera (show): tras verificar no se entrega nada a la página", !pages.calls.some((c) => c.op === "deliver"))
}

console.log("\n[móvil desactivado]")
{
  const { ui, forms, pages } = makeUi(20, "frm_off", { mobile: { enabled: false } })
  const entry = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const show = ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "x", ttlMs: 5000 })
  const approval = ui.port.askApproval({ sessionID: "ses_1", directory: DIR, title: "t", description: "d", options: [{ id: "deny", label: "Deny" }], timeoutMs: 5000 })
  const [a, b, c] = await Promise.all([entry, show, approval])
  check("móvil off: entrada → no-ui", a.status === "cancelled" && (a as { reason?: string }).reason === "no-ui", a)
  check("móvil off: show → no-ui", b.status === "cancelled" && (b as { reason?: string }).reason === "no-ui", b)
  check("móvil off: aprobación → no-ui", c.status === "cancelled" && (c as { reason?: string }).reason === "no-ui", c)
  check("móvil off: ningún formulario, ni de texto libre", forms.length === 0)
  check("móvil off: ninguna página", pages?.calls.length === 0 || pages === null)
}
{
  // Sin túnel: la entrada y el show por móvil dicen no-tunnel; las aprobaciones siguen con su formulario.
  const { ui, forms } = makeUi(20, "frm_nt", { pages: fakePages("no-tunnel") })
  const entry = await ui.port.requestEntry(entryInput(TOKEN_FIELD))
  check("sin túnel: entrada → no-tunnel, sin formulario", entry.status === "cancelled" && (entry as { reason?: string }).reason === "no-tunnel" && forms.length === 0, entry)
  const approval = ui.port.askApproval({ sessionID: "ses_1", directory: DIR, title: "t", description: "d", options: [{ id: "deny", label: "Deny" }], timeoutMs: 5000 })
  await wait(60)
  check("sin túnel: la aprobación sí abre su formulario", forms.length === 1)
  ui.formCancelled("frm_nt")
  check("sin túnel: la aprobación cancelada cierra", (await approval).status === "cancelled")
}
{
  // Sin canal de UI conectado: se cancela (cierre por defecto).
  const ui = createCredUi({ fallbackMs: 20 })
  const result = await ui.port.requestEntry(entryInput(TOKEN_FIELD))
  check("sin canal de UI conectado: se cancela (cierre por defecto)", result.status === "cancelled")
}

console.log("\n[no hay respuestas a formularios]")
{
  const { readFileSync } = await import("node:fs")
  const sources = ["core/cred-ui.ts", "core/ui-server.ts", "core/cred-tools.ts", "ui.ts", "cred.ts", "core/cred-pages-client.ts"]
  const offenders = sources.filter((file) => /\/form\/[^"'`]*\/reply/.test(readFileSync(`${APEX}/${file}`, "utf8")))
  check("ningún código responde a formularios (/form/…/reply)", offenders.length === 0, offenders)
}

console.log("\n[aviso al móvil: push al abrir el formulario, quitado al resolver]")
{
  const pushes: { op: "notify" | "clear"; requestID: string }[] = []
  const forms: { draft: Draft }[] = []
  let lastID = ""
  const ui = createCredUi({ fallbackMs: 20, pages: fakePages().port as never })
  ui.attach({
    emit: (event: { requestID: string }) => {
      lastID = event.requestID
    },
    emitSettled: () => undefined,
    openForm: async (input: { draft: Draft }) => {
      forms.push(input)
      return "frm_push"
    },
    cancelForm: async () => true,
    notify: async (input: { requestID: string }) => {
      pushes.push({ op: "notify", requestID: input.requestID })
    },
    clearNotice: async (requestID: string) => {
      pushes.push({ op: "clear", requestID })
    },
  })
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true }]))
  await wait(60)
  check("push: un aviso al abrir el formulario, con el ID de la petición", forms.length === 1 && pushes.length === 1 && pushes[0]?.op === "notify" && pushes[0]?.requestID === lastID, pushes)
  ui.formCancelled("frm_push")
  check("push: la respuesta resuelve la petición", (await pending).status === "cancelled")
  await wait(20)
  check("push: se quita una vez, con el mismo ID", pushes.length === 2 && pushes[1]?.op === "clear" && pushes[1]?.requestID === lastID, pushes)
}
{
  // Un push que falla (síncrono o no) no cambia la petición: el formulario sale y se puede cancelar.
  const forms: { draft: Draft }[] = []
  const ui = createCredUi({ fallbackMs: 20, pages: fakePages().port as never })
  ui.attach({
    emit: () => undefined,
    emitSettled: () => undefined,
    openForm: async (input: { draft: Draft }) => {
      forms.push(input)
      return "frm_bad"
    },
    cancelForm: async () => true,
    notify: () => {
      throw new Error("push API missing")
    },
    clearNotice: async () => {
      throw new Error("push API missing")
    },
  })
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true }]))
  await wait(60)
  check("push que falla: el formulario sale igual", forms.length === 1)
  check("push que falla: la petición se cancela con normalidad", ui.formCancelled("frm_bad") === true && (await pending).status === "cancelled")
}
{
  // El mínimo del campo llega a la página (la regla se valida allí al guardar).
  const { ui, pages } = makeUi(20)
  const secret = { key: "secret", title: "Secret", secret: true, required: true, minLength: 6 }
  const pending = ui.port.requestEntry(entryInput([secret]))
  await wait(60)
  check("el mínimo del campo llega a la página", (pages?.input?.fields[0] as { minLength?: number } | undefined)?.minLength === 6, pages?.input)
  ui.formCancelled("frm_test")
  check("el formulario cancelado cierra la petición con minLength", (await pending).status === "cancelled")
}

console.log("\n[validación al enviar: valor malo → invalid con el campo, la petición sigue abierta]")
{
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false } })
  const fields = [
    { key: "kind", title: "Kind", secret: false, required: true, value: "http-bearer", oneOf: ["http-bearer", "ssh"] },
    { key: "secret", title: "Secret", secret: true, required: true, minLength: 6 },
  ]
  const pending = ui.port.requestEntry(entryInput(fields))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  const badKind = ui.submit({ requestID: id, token: granted.token, fields: { kind: "bogus-type", secret: SECRET } }, DIR)
  check("tipo fuera de la lista: invalid con el nombre del campo, sin el valor", badKind.status === "invalid" && /^kind\b/.test(badKind.error ?? "") && !(badKind.error ?? "").includes("bogus-type"), badKind)
  check("tras el error la petición sigue abierta", ui.size() === 1)
  const shortSecret = ui.submit({ requestID: id, token: granted.token, fields: { kind: "ssh", secret: "abcd" } }, DIR)
  check("secreto corto: invalid con el nombre del campo, sin el valor", shortSecret.status === "invalid" && /^secret\b/.test(shortSecret.error ?? "") && !(shortSecret.error ?? "").includes("abcd"), shortSecret)
  check("tras el segundo error la petición sigue abierta", ui.size() === 1)
  check("valores válidos: aceptados", ui.submit({ requestID: id, token: granted.token, fields: { kind: "ssh", secret: SECRET } }, DIR).status === "accepted")
  const result = await pending
  check("el valor válido vuelve al llamador", result.status === "submitted" && (result as { values: Record<string, string> }).values.secret === SECRET)
}

console.log("\n[cred.release: devolver la reclamación sin cerrar la petición]")
{
  // Fallback: sin reclamación, el canal móvil abre. Con una reclamación devuelta, el temporizador vuelve a correr y lo abre.
  const { ui, events, forms, settled } = makeUi(20, "frm_rel", { pages: fakePages() })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 5000))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  await wait(60)
  check("(r1) reclamada: el temporizador no abre el canal móvil", forms.length === 0)
  const released = ui.release({ requestID: id, token: granted.token }, DIR)
  check("(r1) release devuelve released", released.status === "released", released)
  check("(r1) release no cierra la petición ni emite cred.settled", ui.size() === 1 && settled.length === 0)
  await wait(60)
  check("(r1) fallback: tras release el temporizador vuelve a correr y abre el formulario móvil", forms.length === 1, forms.length)
  check("(r1) con el formulario abierto, una reclamación recibe fallback", ui.claim({ requestID: id }, DIR).status === "fallback")
  ui.formCancelled("frm_rel")
  check("(r1) cancelar el formulario cierra la petición", (await pending).status === "cancelled")
}
{
  // Dos reclamantes: soltar uno no reactiva el temporizador (queda otro reclamante).
  const { ui, events, forms } = makeUi(20, "frm_two", { pages: fakePages() })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 5000))
  const id = events.at(-1)?.requestID ?? ""
  const first = ui.claim({ requestID: id }, DIR) as { token: string }
  ui.claim({ requestID: id }, DIR)
  ui.release({ requestID: id, token: first.token }, DIR)
  await wait(60)
  check("(r2) con otro reclamante aún, soltar uno no abre el canal móvil", forms.length === 0)
  ui.cancel({ requestID: id, token: first.token }, DIR)
  check("(r2) el otro reclamante sigue pudiendo cancelar", (await pending).status === "cancelled")
}
{
  // Mode always: el canal móvil ya está abierto desde el principio; soltar la reclamación no abre otro formulario.
  const { ui, events, forms } = makeUi(20, "frm_al", { mobile: { mode: "always" }, pages: fakePages() })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 5000))
  const id = events.at(-1)?.requestID ?? ""
  await wait(30)
  check("(r3) always: el formulario móvil se abre al empezar", forms.length === 1, forms.length)
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  const released = ui.release({ requestID: id, token: granted.token }, DIR)
  await wait(60)
  check("(r3) always: release devuelve released y no abre un segundo formulario", released.status === "released" && forms.length === 1, { released, forms: forms.length })
  ui.formCancelled("frm_al")
  check("(r3) always: cancelar el formulario cierra la petición", (await pending).status === "cancelled")
}
{
  // Token falso o sin reclamación: refused; no cambia nada.
  const { ui, events, settled } = makeUi(1000, null, { mobile: { enabled: false } })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  check("(r4) release sin reclamación: refused", ui.release({ requestID: id, token: "AAAA" }, DIR).status === "refused")
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  check("(r4) release con token falso: refused", ui.release({ requestID: id, token: "AAAA" }, DIR).status === "refused")
  check("(r4) release con otro directorio: gone", ui.release({ requestID: id, token: granted.token }, "/other").status === "gone")
  check("(r4) el token bueno sigue siendo válido para submit tras los rechazos", ui.submit({ requestID: id, token: granted.token, fields: { token: SECRET } }, DIR).status === "accepted")
  check("(r4) la petición se resolvió con submit, nada más", (await pending).status === "submitted" && settled.length === 1)
}
{
  // Reclamar de nuevo tras soltar: concedida, con el mismo token.
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false } })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  ui.release({ requestID: id, token: granted.token }, DIR)
  const again = ui.claim({ requestID: id }, DIR) as { status: string; token: string }
  check("(r5) tras soltar, reclamar de nuevo: granted con el mismo token", again.status === "granted" && again.token === granted.token, again)
  ui.cancel({ requestID: id, token: granted.token }, DIR)
  await pending
}
{
  // Tras contestar la petición, soltar: gone.
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false } })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  ui.cancel({ requestID: id, token: granted.token }, DIR)
  await pending
  check("(r6) release tras cerrar la petición: gone", ui.release({ requestID: id, token: granted.token }, DIR).status === "gone")
}
{
  // Mobile off, fallback: soltar no arma temporizador (no habría canal que abrir y el temporizador cancelaría).
  const { ui, events, forms } = makeUi(20, null, { mobile: { enabled: false } })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 300))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  ui.release({ requestID: id, token: granted.token }, DIR)
  await wait(60)
  check("(r7) mobile off: soltar no cancela la petición ni abre nada", ui.size() === 1 && forms.length === 0)
  check("(r7) sin reclamación, cancelar con el token soltado: refused", ui.cancel({ requestID: id, token: granted.token }, DIR).status === "refused")
  check("(r7) la petición sigue viva hasta el plazo", (await pending).status === "timeout")
}

console.log("\n[presencia: cuándo sale el canal móvil según las UI de la sesión]")
{
  // Ninguna UI ha reportado la sesión («desconocido»): el formulario sale tras el plazo, y una UI aún puede reclamar.
  const { ui, events, forms } = makeUi(20, "frm_none", { pages: fakePages(), viewers: () => [] })
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true }]))
  const id = events.at(-1)?.requestID ?? ""
  await wait(5)
  check("sin reporte de la sesión: el formulario móvil no sale antes del plazo", forms.length === 0, forms.length)
  await wait(60)
  check("sin reporte de la sesión: el formulario sale tras el plazo", forms.length === 1, forms.length)
  const granted = ui.claim({ requestID: id }, DIR)
  check("sin reporte de la sesión: una UI aún puede reclamar con el formulario abierto", granted.status === "granted")
  check("sin reporte de la sesión: la UI contesta y gana", ui.submit({ requestID: id, token: granted.token, fields: { token: "abc" } }, DIR).status === "accepted" && (await pending).status === "submitted")
}
{
  // UI con el foco en la sesión: nada antes del plazo; puede reclamar y contestar.
  const focused = () => [{ focused: true, activeAt: Date.now(), fresh: true }]
  const { ui, events, forms, settled } = makeUi(60, "frm_focus", { pages: fakePages(), viewers: focused })
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true }]))
  const id = events.at(-1)?.requestID ?? ""
  await wait(20)
  check("UI con el foco: no sale el formulario antes del plazo", forms.length === 0, forms.length)
  const granted = ui.claim({ requestID: id }, DIR)
  check("UI con el foco: puede reclamar y contestar", granted.status === "granted" && ui.submit({ requestID: id, token: granted.token, fields: { token: "abc" } }, DIR).status === "accepted")
  check("UI con el foco: la petición se entrega", (await pending).status === "submitted" && settled.includes(id))
}
{
  // UI con el foco que no contesta: el formulario sale tras el plazo, como antes.
  const focused = () => [{ focused: true, activeAt: Date.now(), fresh: true }]
  const { ui, forms } = makeUi(60, "frm_focus2", { pages: fakePages(), viewers: focused })
  void ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true }]))
  await wait(20)
  check("UI con el foco sin respuesta: el formulario aún no sale", forms.length === 0)
  await wait(120)
  check("UI con el foco sin respuesta: el formulario sale tras el plazo", forms.length === 1, forms.length)
}
{
  // Solo UI caducadas: el formulario sale ya, y una UI que vuelva aún puede reclamar (la primera respuesta gana).
  const stale = () => [{ focused: false, activeAt: 0, fresh: false }]
  const { ui, events, forms, cancelled } = makeUi(60_000, "frm_stale", { pages: fakePages(), viewers: stale })
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true }]))
  const id = events.at(-1)?.requestID ?? ""
  await wait(30)
  check("solo UI caducadas: el formulario móvil sale ya", forms.length === 1, forms.length)
  const granted = ui.claim({ requestID: id }, DIR)
  check("solo UI caducadas: una UI aún puede reclamar con el formulario abierto", granted.status === "granted")
  check("solo UI caducadas: la UI contesta y gana", ui.submit({ requestID: id, token: granted.token, fields: { token: "abc" } }, DIR).status === "accepted")
  check("solo UI caducadas: el formulario abierto se cancela", (await pending).status === "submitted" && cancelled.some((c) => c.formID === "frm_stale"))
}
{
  // UI sin foco y sin actividad en RECENT_MS (2 min): cuenta como caducada, sale ya.
  const idle = () => [{ focused: false, activeAt: Date.now() - 3 * 60_000, fresh: true }]
  const { ui, events, forms } = makeUi(60_000, "frm_idle", { pages: fakePages(), viewers: idle })
  void ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true }]))
  const id = events.at(-1)?.requestID ?? ""
  await wait(30)
  check("UI sin foco e inactiva: el formulario móvil sale ya", forms.length === 1, forms.length)
  check("UI sin foco e inactiva: puede reclamar", ui.claim({ requestID: id }, DIR).status === "granted")
}
{
  // UI sin foco pero con actividad reciente: cuenta como en uso, respeta el plazo.
  const recent = () => [{ focused: false, activeAt: Date.now() - 10_000, fresh: true }]
  const { ui, forms } = makeUi(60_000, "frm_recent", { pages: fakePages(), viewers: recent })
  void ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true }]))
  await wait(30)
  check("UI sin foco con actividad reciente: no sale antes del plazo", forms.length === 0, forms.length)
}
{
  // Sin reportes y una UI reclama y suelta: al soltar, el formulario móvil vuelve a salir tras el plazo.
  const { ui, events, forms, pages } = makeUi(20, "frm_release", { pages: fakePages(), viewers: () => [] })
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true }]))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR)
  check("sin reportes, reclamar y soltar: la UI reclama", granted.status === "granted")
  check("sin reportes, reclamar y soltar: suelta", ui.release({ requestID: id, token: granted.token }, DIR).status === "released")
  await wait(60)
  check("sin reportes, reclamar y soltar: el formulario móvil sale", forms.length === 1, forms.length)
  pages!.setValues({ token: "abc" })
  ui.formReplied("frm_release", { page: true, answer: pages!.right })
  const answered = await pending
  check("sin reportes, reclamar y soltar: se contesta por el móvil", answered.status === "submitted", answered)
}
{
  // Sin reportes y sin túnel (presencia conectada): no hay canal, así que la petición acaba en no-tunnel pronto, no al plazo.
  const { ui, events } = makeUi(20, null, { pages: fakePages("no-tunnel"), viewers: () => [] })
  const started = Date.now()
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true }], 5000))
  const id = events.at(-1)?.requestID ?? ""
  const result = (await pending) as { status: string; reason?: string }
  const elapsed = Date.now() - started
  check("sin reportes y sin túnel: acaba en no-tunnel", result.status === "cancelled" && result.reason === "no-tunnel", result)
  check("sin reportes y sin túnel: acaba pronto, no al plazo", elapsed < 1000, elapsed)
  check("sin reportes y sin túnel: ya no se puede reclamar", ui.claim({ requestID: id }, DIR).status === "gone")
}
{
  // Edición por móvil: un campo vacío marcado keepWhenEmpty conserva su valor; el resto, vacío tal cual.
  const fields = [
    { key: "token", title: "Token", secret: true, required: true },
    { key: "url", title: "URL", secret: false, value: "https://old.example", keepWhenEmpty: true },
    { key: "notes", title: "Notes", secret: false, value: "old notes" },
  ]
  const { ui, events, pages } = makeUi(20, "frm_keep", { pages: fakePages() })
  const pending = ui.port.requestEntry({ sessionID: "ses_1", directory: DIR, kind: "edit", name: "github", fields, timeoutMs: 5000 } as never)
  await wait(60)
  pages!.setValues({ token: "abc", url: "", notes: "" })
  ui.formReplied("frm_keep", { page: true, answer: pages!.right })
  const mobile = (await pending) as { status: string; values?: Record<string, string> }
  check("edición por móvil: el campo vacío keepWhenEmpty conserva su valor", mobile.status === "submitted" && mobile.values?.url === "https://old.example", mobile)
  check("edición por móvil: un campo sin keepWhenEmpty se queda vacío", mobile.values?.notes === "", mobile)

  const direct = ui.port.requestEntry({ sessionID: "ses_1", directory: DIR, kind: "edit", name: "github", fields, timeoutMs: 5000 } as never)
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR)
  ui.submit({ requestID: id, token: granted.token, fields: { token: "abc", url: "", notes: "" } }, DIR)
  const gui = (await direct) as { status: string; values?: Record<string, string> }
  check("la UI de escritorio no usa keepWhenEmpty: lo vacío sale vacío", gui.status === "submitted" && gui.values?.url === "", gui)
}

console.log("\n[campos de elección (oneOf): la reclamación los trae, y el valor se valida]")
{
  const KIND_OPTIONS = ["http-bearer", "http-basic", "api-key", "generic", "ssh", "database"]
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false } })
  const kindField = { key: "kind", title: "Kind", secret: false, required: true, value: "api-key", oneOf: KIND_OPTIONS }
  const pending = ui.port.requestEntry(entryInput([kindField, { key: "token", title: "Token", secret: true, required: true }]))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string; fields: { key: string; oneOf?: string[]; value?: string }[] }
  check("la reclamación trae oneOf del campo kind", JSON.stringify(granted.fields?.[0]?.oneOf) === JSON.stringify(KIND_OPTIONS), granted.fields?.[0])
  check("el campo sin oneOf no lo trae", granted.fields?.[1]?.oneOf === undefined, granted.fields?.[1])
  const eventFields = (events.at(-1) as { fields?: { oneOf?: string[] }[] } | undefined)?.fields
  check("el evento también trae oneOf", JSON.stringify(eventFields?.[0]?.oneOf) === JSON.stringify(KIND_OPTIONS), eventFields)
  const bad = await ui.submit({ requestID: id, token: granted.token, fields: { kind: "bearer", token: SECRET } }, DIR)
  check("un valor fuera de oneOf: invalid y el campo nombrado", bad.status === "invalid" && String((bad as { error?: string }).error ?? "").startsWith("kind"), bad)
  const good = await ui.submit({ requestID: id, token: granted.token, fields: { kind: "ssh", token: SECRET } }, DIR)
  check("un valor de oneOf: accepted", good.status === "accepted", good)
  void pending
}

console.log("\n[máscara de la TUI]")
{
  check("un • por carácter", maskText("abc") === "•••" && maskText("") === "")
  check("cuenta puntos de código, no bytes", maskText("ñ😀") === "••")
  check("tecla imprimible añade texto", stepMask("", { name: "a", sequence: "a" }).text === "a")
  check("pegado de texto imprimible entra entero", stepMask("x", { name: "", sequence: "pasted" }).text === "xpasted")
  check("retroceso borra un carácter", stepMask("ab", { name: "backspace" }).text === "a")
  check("Enter envía sin cambiar el texto", stepMask("ab", { name: "return" }).action === "submit")
  check("Escape cancela", stepMask("ab", { name: "escape" }).action === "cancel")
  check("Tab avanza y Shift+Tab retrocede", stepMask("", { name: "tab" }).action === "next" && stepMask("", { name: "tab", shift: true }).action === "prev")
  check("Ctrl no edita", stepMask("ab", { name: "v", ctrl: true, sequence: "\u0016" }).text === "ab")
  check("un salto de línea no entra", stepMask("ab", { name: "", sequence: "x\ny" }).action === "none")
  check("lo que se pinta no lleva texto plano", !/[a-z0-9]/i.test(maskText(stepMask("", { name: "", sequence: SECRET }).text)))
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

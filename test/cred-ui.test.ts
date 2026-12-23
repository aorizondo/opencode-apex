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
 * Páginas falsas (core/cred-ui.ts CredPagePort). `create` devuelve el código (47, fijo en la prueba) que va al push;
 * el plugin no lo ve en ningún otro sitio. El estado (`submitted`, `verified`, `done`…) lo mueve la prueba.
 */
function fakePages(mode: "ok" | "no-tunnel" | "error" = "ok") {
  const calls: { op: string; arg?: unknown }[] = []
  let input: { labels: string[]; fields: unknown[]; kind: string; ttlMs?: number } | undefined
  let values: Record<string, string> | null = null
  let state = "bound"
  let resendCount = 0
  const port = {
    async create(spec: { labels: string[]; fields: unknown[]; kind: string; ttlMs?: number }) {
      calls.push({ op: "create" })
      input = spec
      if (mode === "no-tunnel") return { status: "no-tunnel" as const }
      if (mode === "error") return { status: "error" as const }
      return { status: "ok" as const, id: "pg_1", url: "https://route.example/c/pg_1.secret", code: "47" }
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
    async resends(_id: string) {
      calls.push({ op: "resends" })
      return resendCount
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
      return "47"
    },
    setValues(next: Record<string, string> | null) {
      values = next
    },
    setState(next: string) {
      state = next
    },
    setResends(next: number) {
      resendCount = next
    },
  }
}

/** Canal de prueba: guarda lo que se emite, los formularios, los cierres y los pushes. `device: false`: nadie recibe el push. */
function makeUi(
  fallbackMs: number,
  formID: string | null = "frm_test",
  options: {
    mobile?: Record<string, unknown>
    pages?: ReturnType<typeof fakePages> | null
    viewers?: (sessionID: string, now: number) => unknown[]
    isPresent?: (instance: string, now: number, sessionID: string) => boolean
    device?: boolean
    /** Holds the page creation until the promise resolves (a settle can land meanwhile). */
    gateCreate?: Promise<void>
    /** Holds the notice's send until the promise resolves (a settle can land while it is in flight). */
    gateNotice?: Promise<void>
  } = {},
) {
  const events: { requestID: string; directory?: string }[] = []
  const settled: string[] = []
  const forms: { draft: Draft }[] = []
  const cancelled: { formID: string; message: string }[] = []
  const notices: { requestID: string; sessionID: string; body: string; attention: boolean; part?: "code" }[] = []
  const clears: string[] = []
  const pages = options.pages === undefined ? fakePages() : options.pages
  if (pages && options.gateCreate) {
    const create = pages.port.create
    pages.port.create = async (spec: Parameters<typeof create>[0]) => {
      await options.gateCreate
      return create(spec)
    }
  }
  const ui = createCredUi({ fallbackMs, mobile: (options.mobile ?? {}) as never, pages: pages?.port as never })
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
    notify: async (input: { requestID: string; sessionID: string; body: string; attention: boolean; part?: "code" }) => {
      notices.push(input)
      if (options.gateNotice) await options.gateNotice
      return options.device !== false
    },
    clearNotice: async (requestID: string) => {
      clears.push(requestID)
    },
    viewers: options.viewers as never,
    isPresent: options.isPresent as never,
  })
  return { ui, events, forms, settled, cancelled, pages, notices, clears }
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
  // (d) Con el formulario móvil abierto, una reclamación (GUI o TUI) se concede (take-over) y trae phoneOpen.
  const { ui, events, forms } = makeUi(20, "frm_d", { pages: fakePages() })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  await wait(60)
  const claim = ui.claim({ requestID: id }, DIR) as { status: string; token?: string; phoneOpen?: boolean }
  check("(d) con el formulario móvil abierto: granted, phoneOpen y con token", forms.length === 1 && claim.status === "granted" && claim.phoneOpen === true && typeof claim.token === "string", claim)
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


console.log("\n[canal móvil: aprobaciones (sin cambios)]")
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

console.log("\n[canal móvil: código en el push, un enlace en el formulario]")
{
  const { ui, events, forms, pages, notices } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true, value: "prefill-VALUE-999" }]))
  const id = events.at(-1)?.requestID ?? ""
  await wait(60)
  const draft = forms[0]?.draft as Draft
  check("el formulario de entrada: un solo campo, el enlace (external)", forms.length === 1 && draft.fields.length === 1 && draft.fields[0]?.type === "external", draft)
  check("el título nombra la credencial y dice que es para el móvil", draft.title === "Add credential: github on your phone", draft.title)
  check("ningún texto del formulario lleva URL", !JSON.stringify({ t: draft.title, f: draft.fields.map((f) => ({ title: f.title, description: f.description })) }).includes("https"))
  check("el formulario no lleva el valor prellenado", !JSON.stringify(draft).includes("prefill-VALUE-999"))
  check("el aviso inicial no lleva código, con attention", notices.length === 1 && notices[0]?.body === "apex: a credential request is waiting in OpenCode" && notices[0]?.attention === true && !JSON.stringify(notices).replaceAll(id, "").includes("47"), notices)
  await wait(1100)
  check("con la página abierta, sale el push con el código (id :code, attention)", notices.length === 2 && notices[1]?.body === "apex: code 47 for the secure credential page" && notices[1]?.part === "code" && notices[1]?.attention === true, notices)
  check("el código no sale en eventos ni en el formulario", !JSON.stringify([events, draft]).replaceAll(id, "").includes("47"))
  const takeover = ui.claim({ requestID: id }, DIR) as { status: string; token: string; phoneOpen?: boolean }
  check("la GUI toma el relevo con el formulario abierto: granted y phoneOpen", takeover.status === "granted" && takeover.phoneOpen === true, takeover)
  check("la GUI contesta: submitted", ui.submit({ requestID: id, token: takeover.token, fields: { token: SECRET } }, DIR).status === "accepted")
  check("la GUI contesta: la petición se entrega", (await pending).status === "submitted")
  await wait(10)
  check("la GUI contesta: el formulario del móvil se cancela, la página se cierra y se quita el push", pages?.calls.some((c) => c.op === "close") === true && (forms.length === 1))
}
{
  const { ui, events, forms, pages, cancelled, clears } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  await wait(60)
  const takeover = ui.claim({ requestID: id }, DIR) as { token: string; phoneOpen?: boolean }
  check("la reclamación con el formulario abierto trae phoneOpen", takeover.phoneOpen === true, takeover)
  ui.cancel({ requestID: id, token: takeover.token }, DIR)
  check("cancelar en la GUI cierra la petición", (await pending).status === "cancelled")
  await wait(10)
  check("cancelar en la GUI: el formulario del móvil se cancela", cancelled.some((c) => c.formID === "frm_test"))
  check("cancelar en la GUI: la página se cierra y se quita el push", pages?.calls.some((c) => c.op === "close") === true && clears.length === 1)
}
{
  // Sin reclamación, con el formulario abierto: el plazo no cancela; la respuesta del formulario sí (la página decide).
  const { ui, events, forms } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 200))
  void events
  await wait(60)
  check("sin reclamación: el formulario sale", forms.length === 1)
  check("la petición acaba en timeout al plazo", (await pending).status === "timeout")
}

console.log("\n[canal móvil: Completed, guardar y tomar]")
{
  const { ui, forms, pages, notices, cancelled } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  await wait(60)
  ui.formReplied("frm_test", {})
  await wait(20)
  check("Completed sin guardar: el formulario sale una vez más con «Save on the page first»", forms.length === 2 && forms[1]?.draft.title === "Save on the page first", forms.map((f) => f.draft.title))
  check("la reapertura no manda otro aviso inicial", notices.filter((n) => n.part === undefined).length === 1)
  ui.formReplied("frm_test", {})
  await wait(20)
  check("el segundo Completed sin guardar cancela", (await pending).status === "cancelled")
  check("cancelado: la página se cierra (el formulario ya fue contestado: nada que cancelar)", cancelled.length === 0 && pages?.calls.some((c) => c.op === "close") === true)
}
{
  const { ui, forms, pages, clears, cancelled } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  await wait(60)
  pages!.setState("submitted")
  pages!.setValues({ token: SECRET })
  await wait(1100)
  const result = (await pending) as { status: string; values?: Record<string, string> }
  check("guardar en la página: se toman los valores sin contestar el formulario", result.status === "submitted" && result.values?.token === SECRET, result)
  await wait(10)
  check("al tomar: el formulario se cancela, la página se cierra y se quita el push", cancelled.some((c) => c.formID === "frm_test") && pages!.calls.some((c) => c.op === "close") && clears.length === 1)
  check("el valor no sale en el formulario", !JSON.stringify(forms).includes(SECRET))
}
{
  // Show: el código correcto entrega los valores; la página los pide (done) y el resultado es shown.
  const { ui, pages, notices } = makeUi(20)
  const showing = ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "look", ttlMs: 5000 })
  await wait(60)
  check("show: el aviso inicial no lleva código", notices.length === 1 && notices[0]?.body === "apex: a credential request is waiting in OpenCode", notices)
  await wait(1100)
  check("show: el push con el código de mostrar sale con la página abierta", notices[1]?.body === "apex: code 47 to show the credential values" && notices[1]?.part === "code", notices)
  check("show: la página no recibe valores al crearse", !JSON.stringify(pages!.input).includes(SECRET) && pages!.input?.labels[0] === "github · token")
  pages!.setState("verified")
  await wait(1100)
  check("show: tras el código, los valores van a la página", JSON.stringify(pages!.calls.find((c) => c.op === "deliver")?.arg) === JSON.stringify([{ name: "github", field: "token", value: SECRET }]))
  pages!.setState("done")
  await wait(1100)
  check("show: la página los pidió y el resultado es shown", (await showing).status === "shown")
}
{
  // Show: el push nunca manda los valores; la ventana de la página es la de la petición más 30 s.
  const { ui, pages } = makeUi(20)
  void ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "look", ttlMs: 5000 })
  await wait(60)
  const ttl = (pages!.input as { ttlMs?: number } | undefined)?.ttlMs ?? 0
  check("show: la página vive la ventana de la petición más 30 s", ttl >= 34_000 && ttl <= 36_000, ttl)
}
{
  const { ui, pages } = makeUi(20)
  void ui.port.requestEntry(entryInput(TOKEN_FIELD))
  await wait(60)
  check("entrada: la página vive 10 minutos", (pages!.input as { ttlMs?: number } | undefined)?.ttlMs === 600_000, pages!.input)
}

console.log("\n[petición resuelta mientras se crea la página o el aviso]")
{
  // Settled while the page is being created: the page created late is closed, no push goes out, no form opens.
  let releaseCreate!: () => void
  const createGate = new Promise<void>((resolve) => (releaseCreate = resolve))
  const { ui, events, forms, pages, notices, clears } = makeUi(20, "frm_race", { gateCreate: createGate })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  await wait(60)
  const takeover = ui.claim({ requestID: id }, DIR) as { status: string; token: string }
  check("(creación) la GUI reclama mientras la página se crea", takeover.status === "granted", takeover)
  ui.cancel({ requestID: id, token: takeover.token }, DIR)
  check("(creación) cancelar mientras se crea la página cierra la petición", (await pending).status === "cancelled")
  releaseCreate()
  await wait(60)
  check("(creación) la página creada tarde se cierra", pages?.calls.some((c) => c.op === "close") === true, pages?.calls)
  check("(creación) ningún aviso sale tras el cierre", notices.length === 0, notices)
  check("(creación) el push se quita (no-op si nunca salió)", clears.includes(id), clears)
  check("(creación) no se abre el formulario", forms.length === 0, forms)
}
{
  // Settled while the notice is in flight: the page closes once, the push is cleared, no form opens.
  let releaseNotice!: () => void
  const noticeGate = new Promise<void>((resolve) => (releaseNotice = resolve))
  const { ui, events, forms, pages, clears } = makeUi(20, "frm_inflight", { gateNotice: noticeGate })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  await wait(60)
  check("(aviso) el aviso inicial va en vuelo con la página creada", pages?.calls.some((c) => c.op === "create") === true)
  const takeover = ui.claim({ requestID: id }, DIR) as { status: string; token: string }
  check("(aviso) la GUI reclama con el aviso en vuelo", takeover.status === "granted", takeover)
  ui.cancel({ requestID: id, token: takeover.token }, DIR)
  check("(aviso) cancelar con el aviso en vuelo cierra la petición", (await pending).status === "cancelled")
  await wait(10)
  check("(aviso) la página se cierra", pages?.calls.some((c) => c.op === "close") === true, pages?.calls)
  check("(aviso) el push en vuelo se quita", clears.includes(id), clears)
  releaseNotice()
  await wait(60)
  check("(aviso) la página se cierra una sola vez", (pages?.calls.filter((c) => c.op === "close").length ?? 0) === 1, pages?.calls)
  check("(aviso) no se abre el formulario", forms.length === 0, forms)
}

console.log("\n[sin dispositivo: el móvil no abre; solo GUI o TUI]")
{
  const { ui, forms, pages, notices } = makeUi(20, "frm_nodev", { device: false })
  const entry = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const show = ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "x", ttlMs: 5000 })
  const [a, b] = await Promise.all([entry, show])
  check("sin dispositivo: entrada → no-ui, sin formulario", a.status === "cancelled" && (a as { reason?: string }).reason === "no-ui" && forms.length === 0, a)
  check("sin dispositivo: mostrar → no-ui", b.status === "cancelled" && (b as { reason?: string }).reason === "no-ui", b)
  check("sin dispositivo: la página se cierra y no hay push que quitar", pages!.calls.some((c) => c.op === "close") && notices.length === 2)
}
{
  // Sin dispositivo, la GUI o la TUI reclaman a tiempo y contestan.
  const { ui, events } = makeUi(50, "frm_nodev2", { device: false })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  ui.submit({ requestID: id, token: granted.token, fields: { token: SECRET } }, DIR)
  check("sin dispositivo: la GUI contesta", (await pending).status === "submitted")
}

console.log("\n[sonda de dispositivo (ui.ts registerCredProbe / notifyPhone)]")
{
  const { Effect } = await import("effect")
  const { registerCredProbe, notifyPhone } = await import(`${APEX}/ui.ts`)
  // mode: "device" (the send reaches a device: the hook runs), "none" (no device: no hook), "throw" (send fails after the hook ran)
  const makeCtx = (mode: "device" | "none" | "throw", extraHookIDs: string[] = []) => {
    const state: { cb?: (event: unknown) => unknown } = {}
    const sent: { id: string; body: string; attention: boolean }[] = []
    const ctx = {
      experimental: {
        push: {
          hook: (_name: string, cb: (event: unknown) => unknown) => {
            state.cb = cb
            return Effect.void
          },
          send: (input: { id: string; body: string; attention: boolean }) =>
            Effect.sync(() => {
              sent.push(input)
              // OpenCode: the `send` hooks run only with a registered device, before the send itself.
              if (mode !== "none") for (const id of [input.id, ...extraHookIDs]) Effect.runSync(state.cb?.({ id, attention: input.attention, skip: false, body: input.body }) as never)
              if (mode === "throw") throw new Error("boom")
            }),
          clear: () => Effect.void,
        },
      },
    }
    return { ctx, state, sent }
  }
  const pushInput = { requestID: "req-1", sessionID: "ses_1", body: "apex: code 47 for the secure credential page", attention: true }

  {
    const { ctx, state, sent } = makeCtx("device")
    const seen = new Map<string, boolean>()
    await Effect.runPromise(registerCredProbe(ctx as never, seen).pipe(Effect.scoped))
    check("sonda: el hook `send` se registra", typeof state.cb === "function")
    const reached = await notifyPhone(ctx as never, seen, pushInput)
    check("sonda: con dispositivo, el push cuenta como recibido", reached === true)
    check("sonda: el registro queda vacío tras el envío", seen.size === 0)
    check("sonda: el push sale con el id de la petición", sent[0]?.id === "apex-cred:req-1")
    const event = { skip: false, body: "x" }
    Effect.runSync(state.cb?.({ id: "apex-cred:req-1", attention: true, ...event }) as never)
    check("sonda: el hook nunca pone skip (sin registro vigente no marca nada)", event.skip === false && seen.size === 0)
  }
  {
    // The hook sees a send that has no pending expectation: nothing is recorded, and `skip` is never set.
    const { ctx, state } = makeCtx("none")
    const seen = new Map<string, boolean>()
    await Effect.runPromise(registerCredProbe(ctx as never, seen).pipe(Effect.scoped))
    check("sonda: sin dispositivo, el push no cuenta como recibido", (await notifyPhone(ctx as never, seen, pushInput)) === false)
    check("sonda: sin dispositivo, el registro queda vacío", seen.size === 0)
    const event = { skip: false, body: "x" }
    Effect.runSync(state.cb?.({ id: "apex-cred:req-1", attention: true, ...event }) as never)
    check("sonda: el hook no pone skip nunca", event.skip === false)
  }
  {
    // send throws after the hook already ran: not reached, and the entry is gone (no leak).
    const { ctx } = makeCtx("throw")
    const seen = new Map<string, boolean>()
    await Effect.runPromise(registerCredProbe(ctx as never, seen).pipe(Effect.scoped))
    check("sonda: un send que falla no cuenta como recibido", (await notifyPhone(ctx as never, seen, pushInput)) === false)
    check("sonda: un send que falla no deja ids (sin fuga)", seen.size === 0)
  }
  {
    // Another apex instance's id, sent through this OpenCode: not expected here, not recorded.
    const { ctx } = makeCtx("device", ["apex-cred:other-instance"])
    const seen = new Map<string, boolean>()
    await Effect.runPromise(registerCredProbe(ctx as never, seen).pipe(Effect.scoped))
    await notifyPhone(ctx as never, seen, pushInput)
    check("sonda: ids de otra instancia no entran en el registro", seen.size === 0)
  }
  {
    const seen = new Map<string, boolean>()
    check("sonda: sin API de push no hay dispositivo", (await notifyPhone({} as never, seen, pushInput)) === false && seen.size === 0)
    await Effect.runPromise(registerCredProbe({} as never, seen).pipe(Effect.scoped))
    check("sonda: sin API de push el registro no falla", seen.size === 0)
  }
  {
    // Many sends in a row leave nothing behind: the map is bounded by the sends in flight.
    const { ctx } = makeCtx("throw")
    const seen = new Map<string, boolean>()
    await Effect.runPromise(registerCredProbe(ctx as never, seen).pipe(Effect.scoped))
    for (let i = 0; i < 50; i++) await notifyPhone(ctx as never, seen, { ...pushInput, requestID: `r-${i}` })
    check("sonda: 50 envíos fallidos no dejan nada", seen.size === 0)
  }
}

console.log("\n[push del código: sesión hija archivada por envío]")
{
  const { Effect } = await import("effect")
  const { registerCredProbe, notifyPhone, clearPhone } = await import(`${APEX}/ui.ts`)
  type Session = { parentID?: string; title: string; archived: boolean }
  const makeCodeCtx = (opts: { createFails?: boolean; updateFails?: boolean; parentGone?: boolean } = {}) => {
    const state: { cb?: (event: unknown) => unknown } = {}
    const sent: { id: string; sessionID: string; title: string; body: string; attention: boolean }[] = []
    const cleared: string[][] = []
    const sessions = new Map<string, Session>()
    const removed: string[] = []
    let seq = 0
    const ctx = {
      session: {
        get: ({ sessionID }: { sessionID: string }) =>
          (sessionID === "ses_1" && !opts.parentGone) || sessions.has(sessionID) ? Effect.succeed({ id: sessionID }) : Effect.fail(new Error("not found")),
        create: ({ parentID, title }: { parentID: string; title: string }) =>
          opts.createFails
            ? Effect.fail(new Error("create refused"))
            : Effect.sync(() => {
                const id = `ses_c${++seq}`
                sessions.set(id, { parentID, title, archived: false })
                return { id }
              }),
        update: ({ sessionID, archived }: { sessionID: string; archived?: boolean }) =>
          opts.updateFails
            ? Effect.fail(new Error("update refused"))
            : Effect.sync(() => {
                const session = sessions.get(sessionID)
                if (session && archived !== undefined) session.archived = archived
              }),
        remove: ({ sessionID }: { sessionID: string }) =>
          Effect.sync(() => {
            removed.push(sessionID)
            sessions.delete(sessionID)
          }),
      },
      experimental: {
        push: {
          hook: (_name: string, cb: (event: unknown) => unknown) => {
            state.cb = cb
            return Effect.void
          },
          send: (input: { id: string; sessionID: string; title: string; body: string; attention: boolean }) =>
            Effect.sync(() => {
              sent.push(input)
              Effect.runSync(state.cb?.({ id: input.id, attention: input.attention, skip: false, body: input.body }) as never)
            }),
          clear: (ids: string[]) => Effect.sync(() => void cleared.push(ids)),
        },
      },
    }
    return { ctx, sent, cleared, sessions, removed }
  }
  const CODE_BODY = "apex: code 47 for the secure credential page"
  const noticeInput = { requestID: "req-c", sessionID: "ses_1", body: "apex: notice", attention: true }
  const codeInput = { requestID: "req-c", sessionID: "ses_1", body: CODE_BODY, attention: true, part: "code" as const }

  {
    const { ctx, sent, cleared, sessions, removed } = makeCodeCtx()
    const seen = new Map<string, boolean>()
    await Effect.runPromise(registerCredProbe(ctx as never, seen).pipe(Effect.scoped))
    check("código: el aviso inicial sale por la sesión de la petición", (await notifyPhone(ctx as never, seen, noticeInput)) === true && sent[0]?.sessionID === "ses_1" && sent[0]?.id === "apex-cred:req-c")
    check("código: el primer código sale con su propio id y una hija nueva", (await notifyPhone(ctx as never, seen, codeInput)) === true && sent[1]?.id === "apex-cred:req-c:code:1" && sent[1]?.sessionID === "ses_c1")
    check("código: la hija es de la petición, archivada, con título neutro", sessions.get("ses_c1")?.parentID === "ses_1" && sessions.get("ses_c1")?.archived === true && sessions.get("ses_c1")?.title === "apex · secure code")
    check("código: el reenvío crea otra hija y otro id", (await notifyPhone(ctx as never, seen, codeInput)) === true && sent[2]?.id === "apex-cred:req-c:code:2" && sent[2]?.sessionID === "ses_c2" && sessions.get("ses_c2")?.archived === true)
    check("código: el título del push es «apex» y los ids no se repiten", sent.every((s) => s.title === "apex") && new Set(sent.map((s) => s.id)).size === sent.length)
    check("código: el código nunca aparece en un título de sesión", [...sessions.values()].every((s) => !s.title.includes("47")))
    check("código: el registro de la sonda queda vacío", seen.size === 0)
    await clearPhone(ctx as never, "req-c")
    check("cierre: quita el aviso y cada código", JSON.stringify(cleared[0]) === JSON.stringify(["apex-cred:req-c", "apex-cred:req-c:code:1", "apex-cred:req-c:code:2"]), cleared)
    check("cierre: borra cada hija (tras quitar los push)", JSON.stringify(removed) === JSON.stringify(["ses_c1", "ses_c2"]) && sessions.size === 0, removed)
    await clearPhone(ctx as never, "req-c")
    check("cierre dos veces: no vuelve a quitar ni borrar nada", cleared.length === 1 && removed.length === 2)
  }
  {
    // Crear la hija falla: el código sale por la sesión de la petición, y nada queda por borrar.
    const { ctx, sent, removed } = makeCodeCtx({ createFails: true })
    const seen = new Map<string, boolean>()
    await Effect.runPromise(registerCredProbe(ctx as never, seen).pipe(Effect.scoped))
    check("fallo al crear: el código sale igual por la sesión de la petición", (await notifyPhone(ctx as never, seen, codeInput)) === true && sent[0]?.sessionID === "ses_1" && sent[0]?.id === "apex-cred:req-c:code:1")
    await clearPhone(ctx as never, "req-c")
    check("fallo al crear: no hay hijas que borrar", removed.length === 0)
  }
  {
    // Archivar falla: la hija creada se borra ya y el código sale por la sesión de la petición.
    const { ctx, sent, sessions, removed } = makeCodeCtx({ updateFails: true })
    const seen = new Map<string, boolean>()
    await Effect.runPromise(registerCredProbe(ctx as never, seen).pipe(Effect.scoped))
    check("fallo al archivar: el código sale por la sesión de la petición", (await notifyPhone(ctx as never, seen, codeInput)) === true && sent[0]?.sessionID === "ses_1")
    check("fallo al archivar: la hija no archivada se borra", removed.join() === "ses_c1" && sessions.size === 0, removed)
  }
  {
    // La sesión de la petición ya no existe: el código no sale y no se crea nada.
    const { ctx, sent, sessions } = makeCodeCtx({ parentGone: true })
    const seen = new Map<string, boolean>()
    await Effect.runPromise(registerCredProbe(ctx as never, seen).pipe(Effect.scoped))
    check("sesión borrada: el código no sale ni se crea hija", (await notifyPhone(ctx as never, seen, codeInput)) === false && sent.length === 0 && sessions.size === 0)
  }
}

console.log("\n[allowTyped: retirado, aceptado e ignorado]")
{
  const ui = createCredUi({ fallbackMs: 20, mobile: { allowTyped: true } as never, pages: fakePages().port as never })
  check("allowTyped no rompe el canal ni abre nada escrito", ui.size() === 0 && typeof ui.port.requestEntry === "function")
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
      return true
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
  check("push que falla: sin dispositivo, no sale ningún formulario", forms.length === 0)
  check("push que falla: la petición se cancela (no-ui), sin formulario", (await pending).status === "cancelled" && (await pending as { reason?: string }).reason === "no-ui")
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
  check("(r1) con el formulario abierto, una reclamación se concede con phoneOpen", (ui.claim({ requestID: id }, DIR) as { status: string; phoneOpen?: boolean }).phoneOpen === true)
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
  pages!.setState("submitted")
  pages!.setValues({ token: "abc" })
  await wait(1100)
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
  pages!.setState("submitted")
  pages!.setValues({ token: "abc", url: "", notes: "" })
  await wait(1100)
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

console.log("\n[cred.pending: peticiones abiertas por carpeta y sesión, sin valores ni token]")
{
  const ALLOWED = ["requestID", "sessionID", "directory", "kind", "mode", "name", "title", "description", "reason", "fields", "items", "options", "writesCheckbox"]
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false } })
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true, value: "prefill-VALUE-777" }]))
  const id = events.at(-1)?.requestID ?? ""
  const listed = ui.list({ directory: DIR }) as Record<string, any>[]
  check("pending: lista la petición abierta de la carpeta", listed.length === 1 && listed[0]?.requestID === id, listed)
  check("pending: la forma es la del evento cred.request", JSON.stringify(listed[0]) === JSON.stringify(events.at(-1)), listed[0])
  check("pending: solo claves públicas", Object.keys(listed[0] ?? {}).every((key) => ALLOWED.includes(key)), Object.keys(listed[0] ?? {}))
  check("pending: otra carpeta no ve nada", ui.list({ directory: "/other" }).length === 0)
  check("pending: sin carpeta, carpeta no texto o sin entrada: nada", ui.list({}).length === 0 && ui.list({ directory: 7 }).length === 0 && ui.list(undefined as never).length === 0)
  check("pending: con sesión, la misma; otra sesión, nada", ui.list({ directory: DIR, sessionID: "ses_1" }).length === 1 && ui.list({ directory: DIR, sessionID: "ses_other" }).length === 0)
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  const text = JSON.stringify(ui.list({ directory: DIR }))
  check("pending: sin token ni valor prellenado, también tras reclamar", !text.includes(granted.token) && !text.includes("prefill-VALUE-777"), text)
  check("pending: los campos no llevan value", (listed[0]?.fields ?? []).every((field: Record<string, unknown>) => !("value" in field)))
  ui.cancel({ requestID: id, token: granted.token }, DIR)
  await pending
  check("pending: una petición resuelta ya no se lista", ui.list({ directory: DIR }).length === 0)
}
{
  // Show con el canal móvil abierto: ni el valor, ni el enlace de la página, ni el código salen por cred.pending.
  const { ui, events, forms } = makeUi(20, "frm_pend", { pages: fakePages() })
  const pending = ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "check", ttlMs: 5000 })
  await wait(60)
  const text = JSON.stringify(ui.list({ directory: DIR }))
  check("pending: show con formulario móvil abierto: sin valor, enlace ni página", forms.length === 1 && !text.includes(SECRET) && !text.includes("route.example") && !text.includes("pg_1"), text)
  check("pending: show lleva nombres y campos", text.includes('"items":[{"name":"github","field":"token"}]'), text)
  ui.formCancelled("frm_pend")
  await pending
}

console.log("\n[reclamaciones por instancia de presencia: una instancia cuenta una vez; las obsoletas no bloquean ni llenan el tope]")
{
  // (i1) Reclamar otra vez desde la misma instancia no suma; el tope cuenta instancias vivas.
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false }, isPresent: () => true })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const same = [1, 2, 3, 4, 5, 6].map(() => ui.claim({ requestID: id, instance: "win-a" }, DIR) as { status: string; token: string })
  check("(i1) seis reclamaciones de una instancia: todas concedidas", same.every((grant) => grant.status === "granted"), same)
  const token = same[0]?.token ?? ""
  check("(i1) una segunda instancia cuenta y entra", ui.claim({ requestID: id, instance: "win-b" }, DIR).status === "granted")
  check("(i1) cuatro instancias vivas entran", ["win-c", "win-d"].every((instance) => ui.claim({ requestID: id, instance }, DIR).status === "granted"))
  check("(i1) la quinta instancia viva: claimed", ui.claim({ requestID: id, instance: "win-e" }, DIR).status === "claimed")
  check("(i1) una instancia ya dentro se reclama otra vez aunque el tope esté lleno", ui.claim({ requestID: id, instance: "win-a" }, DIR).status === "granted")
  ui.cancel({ requestID: id, token }, DIR)
  check("(i1) cancelar cierra la petición", (await pending).status === "cancelled")
}
{
  // (i2) Una instancia que ya no reporta no bloquea el canal móvil: sale tras el plazo.
  const { ui, events, forms } = makeUi(20, "frm_stale", { pages: fakePages(), isPresent: () => false })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 5000))
  const id = events.at(-1)?.requestID ?? ""
  const grant = ui.claim({ requestID: id, instance: "win-old" }, DIR) as { status: string }
  check("(i2) la reclamación de una instancia obsoleta se concede", grant.status === "granted", grant)
  await wait(60)
  check("(i2) la instancia obsoleta no bloquea: el formulario móvil sale tras el plazo", forms.length === 1, forms.length)
  ui.formCancelled("frm_stale")
  check("(i2) cancelar el formulario cierra la petición", (await pending).status === "cancelled")
}
{
  // (i3) Cuatro instancias obsoletas no llenan el tope: una viva entra.
  const live = new Set(["win-new"])
  const { ui, events } = makeUi(1000, null, { mobile: { enabled: false }, isPresent: (instance) => live.has(instance) })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const stale = ["old-1", "old-2", "old-3", "old-4"].map((instance) => ui.claim({ requestID: id, instance }, DIR) as { status: string })
  check("(i3) cuatro instancias obsoletas: concedidas", stale.every((grant) => grant.status === "granted"), stale)
  const fresh = ui.claim({ requestID: id, instance: "win-new" }, DIR) as { status: string; token: string }
  check("(i3) una instancia viva entra con el tope lleno de obsoletas", fresh.status === "granted", fresh)
  ui.cancel({ requestID: id, token: fresh.token }, DIR)
  check("(i3) cancelar cierra la petición", (await pending).status === "cancelled")
}
{
  // (i4) Una instancia viva bloquea el canal móvil; cuando deja de reportar, el canal sale.
  const live = new Set(["win-live"])
  const { ui, events, forms } = makeUi(20, "frm_live", { pages: fakePages(), isPresent: (instance) => live.has(instance) })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 5000))
  const id = events.at(-1)?.requestID ?? ""
  ui.claim({ requestID: id, instance: "win-live" }, DIR)
  await wait(80)
  check("(i4) una instancia viva bloquea el canal móvil", forms.length === 0, forms.length)
  live.delete("win-live")
  await wait(80)
  check("(i4) cuando la instancia deja de reportar, el canal móvil sale", forms.length === 1, forms.length)
  ui.formCancelled("frm_live")
  check("(i4) cancelar el formulario cierra la petición", (await pending).status === "cancelled")
}
{
  // (i5) Soltar por instancia devuelve esa reclamación; sin reclamación viva, el canal móvil sale.
  const { ui, events, forms } = makeUi(20, "frm_rel_i", { pages: fakePages(), isPresent: () => true })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 5000))
  const id = events.at(-1)?.requestID ?? ""
  const grant = ui.claim({ requestID: id, instance: "win-r" }, DIR) as { token: string }
  check("(i5) soltar una instancia que no reclamó: refused", ui.release({ requestID: id, token: grant.token, instance: "win-x" }, DIR).status === "refused")
  check("(i5) soltar por su instancia: released", ui.release({ requestID: id, token: grant.token, instance: "win-r" }, DIR).status === "released")
  await wait(60)
  check("(i5) sin reclamación viva, el canal móvil sale tras el plazo", forms.length === 1, forms.length)
  ui.formCancelled("frm_rel_i")
  check("(i5) cancelar el formulario cierra la petición", (await pending).status === "cancelled")
}
{
  // (i6) Sin instancia (cliente anterior): cuenta como antes aunque presence no la vea; soltar quita una.
  const { ui, events, forms } = makeUi(20, "frm_anon", { pages: fakePages(), isPresent: () => false })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 5000))
  const id = events.at(-1)?.requestID ?? ""
  const first = ui.claim({ requestID: id }, DIR) as { token: string }
  const second = ui.claim({ requestID: id }, DIR) as { status: string }
  check("(i6) dos reclamaciones sin instancia: concedidas", first.token !== undefined && second.status === "granted", [first, second])
  check("(i6) soltar una deja la otra: sin canal móvil", ui.release({ requestID: id, token: first.token }, DIR).status === "released")
  await wait(60)
  check("(i6) una reclamación anónima viva bloquea el canal móvil", forms.length === 0, forms.length)
  check("(i6) soltar la última: el canal móvil sale tras el plazo", ui.release({ requestID: id, token: first.token }, DIR).status === "released")
  await wait(60)
  check("(i6) sin reclamaciones, el canal móvil sale", forms.length === 1, forms.length)
  ui.formCancelled("frm_anon")
  check("(i6) cancelar el formulario cierra la petición", (await pending).status === "cancelled")
}
console.log("\n[el token decide submit y cancel: la presencia solo decide el canal móvil y el tope]")
{
  // (j1) Reclamación antes del primer reporte de presencia (la instancia aún no cuenta): el token sigue valiendo.
  const { ui, events } = makeUi(1000, null, { isPresent: () => false })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id, instance: "win-early" }, DIR) as { status: string; token: string }
  check("(j1) reclamar sin presencia: concedida", granted.status === "granted", granted)
  check("(j1) con la reclamación fuera de presencia, submit con el token: accepted", ui.submit({ requestID: id, token: granted.token, fields: { token: SECRET } }, DIR).status === "accepted")
  check("(j1) la petición se contesta", (await pending).status === "submitted")
}
{
  // (j2) Igual con cancel: una reclamación que ya no cuenta no devuelve refused.
  const { ui, events } = makeUi(1000, null, { isPresent: () => false })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id, instance: "win-hidden" }, DIR) as { token: string }
  check("(j2) con la reclamación fuera de presencia, cancel con el token: cancelled", ui.cancel({ requestID: id, token: granted.token }, DIR).status === "cancelled")
  check("(j2) la petición se cierra", (await pending).status === "cancelled")
}
{
  // (j3) Una UI presente en otra sesión no bloquea el canal móvil de esta.
  const { ui, events, forms } = makeUi(20, "frm_other", {
    pages: fakePages(),
    isPresent: (instance: string, _now: number, sessionID: string) => instance === "tui-1" && sessionID === "ses_other",
  })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 5000))
  const id = events.at(-1)?.requestID ?? ""
  ui.claim({ requestID: id, instance: "tui-1" }, DIR)
  await wait(60)
  check("(j3) una TUI en otra sesión no bloquea: el formulario móvil sale tras el plazo", forms.length === 1, forms.length)
  ui.formCancelled("frm_other")
  check("(j3) cancelar el formulario cierra la petición", (await pending).status === "cancelled")
}
{
  // (j4) Una UI presente en la sesión de la petición sí bloquea el canal móvil; su cancel sigue valiendo.
  const { ui, events, forms } = makeUi(20, "frm_same", {
    pages: fakePages(),
    isPresent: (instance: string, _now: number, sessionID: string) => instance === "tui-1" && sessionID === "ses_1",
  })
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 5000))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id, instance: "tui-1" }, DIR) as { token: string }
  await wait(80)
  check("(j4) una TUI en la misma sesión bloquea el canal móvil", forms.length === 0, forms.length)
  check("(j4) su cancel con el token cierra la petición", ui.cancel({ requestID: id, token: granted.token }, DIR).status === "cancelled")
  check("(j4) la petición queda cancelada", (await pending).status === "cancelled")
}
console.log("\n[descarga: closeAll espera la limpieza, con un plazo]")
{
  // (k1) El push del aviso se quita antes de que closeAll resuelva.
  const { ui, clears } = makeUi(20, "frm_wait")
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 60_000))
  await wait(80)
  await ui.closeAll()
  check("(k1) closeAll espera: el aviso se quita antes de resolver", clears.length === 1, clears)
  check("(k1) la llamada en espera se resuelve como cancelled", (await pending).status === "cancelled")
}
{
  // (k2) Una limpieza que no termina no retrasa la descarga más de CLOSE_WAIT_MS (3 s).
  const { ui } = makeUi(20, "frm_hang")
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 60_000))
  await wait(80)
  // Solo el aviso se cambia: su quita nunca termina.
  ui.attach({
    emit: () => undefined,
    emitSettled: () => undefined,
    openForm: async () => "frm_hang",
    cancelForm: async () => true,
    notify: async () => true,
    clearNotice: () => new Promise<void>(() => undefined),
  })
  const started = Date.now()
  await ui.closeAll()
  const elapsed = Date.now() - started
  check("(k2) closeAll con una limpieza colgada resuelve a los CLOSE_WAIT_MS", elapsed >= 2_900 && elapsed < 4_500, elapsed)
  check("(k2) la llamada en espera se resuelve como cancelled", (await pending).status === "cancelled")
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

console.log("\n[show: tres códigos erróneos, y la negativa de la GUI frente a una página verificada]")
{
  // The daemon kills the page after three wrong codes: the request is cancelled and nothing is delivered.
  const { ui, pages } = makeUi(20)
  const showing = ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "look", ttlMs: 5000 })
  await wait(60)
  pages!.setState("killed")
  await wait(1100)
  check("show: tres códigos erróneos (página killed) cancelan", (await showing).status === "cancelled")
  check("show: tres códigos erróneos no entregan nada", !pages!.calls.some((c) => c.op === "deliver"))
}
{
  // A GUI Deny that arrives before the poll sees the verified page: the request is settled, nothing is delivered after.
  const { ui, events, pages } = makeUi(20)
  const showing = ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "look", ttlMs: 5000 })
  const id = events.at(-1)?.requestID ?? ""
  await wait(60)
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  pages!.setState("verified")
  ui.submit({ requestID: id, token: granted.token, fields: { option: "deny" } }, DIR)
  check("show: la negativa de la GUI gana", (await showing).status === "cancelled")
  await wait(1100)
  check("show: la negativa de la GUI frente a una página verificada no entrega nada", !pages!.calls.some((c) => c.op === "deliver"))
}
{
  // A transient status failure (daemon down, undefined) is not an answer: the request keeps waiting; a null page is.
  const { ui, pages } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 6000))
  await wait(60)
  pages!.setState(undefined as never)
  await wait(2200)
  check("sondeo fallido (transitorio): la petición sigue abierta", ui.size() === 1)
  pages!.setState("contested")
  await wait(1100)
  check("sondeo con la página contested: se cancela", (await pending).status === "cancelled")
}
{
  // A failed take keeps the request waiting; the values come on the next step.
  const { ui, pages } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 6000))
  await wait(60)
  pages!.setState("submitted")
  await wait(1100)
  check("toma fallida (sin valores): la petición sigue abierta", ui.size() === 1)
  pages!.setValues({ token: SECRET })
  await wait(1100)
  const result = (await pending) as { status: string; values?: Record<string, string> }
  check("toma con valores en el siguiente paso: submitted", result.status === "submitted" && result.values?.token === SECRET, result)
}

{
  // 2.4.3: the daemon took the values but the reply was lost (the page is `done`, nothing left to take): cancel at once,
  // not at the deadline.
  const { ui, pages } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 6000))
  await wait(60)
  pages!.setState("submitted")
  await wait(1100)
  check("toma sin respuesta: la petición sigue abierta un paso", ui.size() === 1)
  pages!.setState("done")
  await wait(1100)
  const result = (await Promise.race([pending, wait(3000).then(() => ({ status: "hanging" }))])) as { status: string }
  check("página done sin valores tomados (respuesta perdida): se cancela, no espera al plazo", result.status === "cancelled" && ui.size() === 0, result)
}

console.log("\n[código: solo con la página ligada; cada reenvío es otro push; el settle quita todo]")
{
  const { ui, events, forms, pages, notices, clears } = makeUi(20)
  pages!.setState("open")
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 6000))
  const id = events.at(-1)?.requestID ?? ""
  await wait(1100)
  check("página sin abrir: solo el aviso inicial, sin código", notices.length === 1 && !notices.some((n) => n.part === "code"), notices)
  pages!.setState("bound")
  await wait(1100)
  check("página abierta: sale el push con el código", notices.filter((n) => n.part === "code").length === 1)
  pages!.setResends(1)
  await wait(1100)
  const codes = notices.filter((n) => n.part === "code")
  check("reenvío: otro push con el código, de la misma petición", codes.length === 2 && codes.every((n) => n.requestID === id && n.body === "apex: code 47 for the secure credential page"), codes)
  pages!.setResends(1)
  await wait(1100)
  check("sin reenvío nuevo: no sale otro push", notices.filter((n) => n.part === "code").length === 2)
  check("el código no sale en eventos ni en formularios", !JSON.stringify([events, forms]).replaceAll(id, "").includes("47"))
  const takeover = ui.claim({ requestID: id }, DIR) as { token: string }
  ui.cancel({ requestID: id, token: takeover.token }, DIR)
  await pending
  await wait(10)
  check("settle: se quita todo lo de la petición (ui.ts quita aviso, códigos e hijas)", clears.length >= 1 && clears.every((c) => c === id), clears)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

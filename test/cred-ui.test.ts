/**
 * Credential UI (core/cred-ui.ts, core/cred-mask.ts): claim race, token single use and binding,
 * no value or token on the event stream, the mobile channel (native forms + one-time page), validation
 * without values, TTLs, and the TUI masking buffer. Sin servidor: el canal, los formularios y las páginas van inyectados.
 * Ejecutar: bun test/cred-ui.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createCredUi } = await import(`${APEX}/core/cred-ui.ts`)
const { CRED_WORDS, pickCredWords } = await import(`${APEX}/core/cred-words.ts`)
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
 * Páginas falsas: `right` es la palabra que el daemon mostraría (aquí, la primera de las ocho). El plugin no la
 * recibe: `create` solo devuelve el ID y la URL.
 */
function fakePages(mode: "ok" | "no-tunnel" = "ok") {
  const calls: { op: string; arg?: unknown }[] = []
  let input: { words: string[]; labels: string[]; fields: unknown[]; kind: string } | undefined
  let right = ""
  let values: Record<string, string> | null = null
  let state = "bound"
  const port = {
    async create(spec: { words: string[]; labels: string[]; fields: unknown[]; kind: string }) {
      calls.push({ op: "create" })
      input = spec
      if (mode === "no-tunnel") return { status: "no-tunnel" as const }
      right = spec.words[0] as string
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
function makeUi(fallbackMs: number, formID: string | null = "frm_test", options: { mobile?: Record<string, unknown>; pages?: ReturnType<typeof fakePages> | null } = {}) {
  const events: { requestID: string }[] = []
  const settled: string[] = []
  const forms: { draft: Draft }[] = []
  const cancelled: { formID: string; message: string }[] = []
  const pages = options.pages === undefined ? fakePages() : options.pages
  const ui = createCredUi({ fallbackMs, mobile: options.mobile as never, pages: pages?.port as never })
  ui.attach({
    emit: (event: { requestID: string }) => events.push(event),
    emitSettled: (requestID: string) => settled.push(requestID),
    openForm: async (input: { draft: Draft }) => {
      forms.push(input)
      return formID
    },
    cancelForm: async (input: { formID: string; message: string }) => {
      cancelled.push({ formID: input.formID, message: input.message })
      return true
    },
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
  check("la segunda recibe claimed, sin token", second.status === "claimed", second)
  const token = (first as { token: string }).token
  check("el token son 32 bytes", Buffer.from(token, "base64url").length === 32)
  ui.cancel({ requestID: id, token }, DIR)
  check("cancelar cierra la petición", (await pending).status === "cancelled")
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
  // Entry: una página y un formulario con el enlace y la palabra. Nada de texto libre.
  const { ui, events, forms, pages } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true, value: "prefill-VALUE-999" }]))
  const id = events.at(-1)?.requestID ?? ""
  await wait(60)
  check("sin reclamación en el plazo se abre la página y un formulario", forms.length === 1 && pages?.calls.some((c) => c.op === "create") === true, forms.length)
  const draft = forms[0]?.draft as Draft
  check("el formulario de entrada: enlace (external) y elección (string con opciones)", draft.fields[0]?.type === "external" && draft.fields[1]?.type === "string")
  check("el formulario no lleva el valor prellenado del secreto", !JSON.stringify(draft).includes("prefill-VALUE-999"))
  check("cada campo de texto del formulario tiene opciones", everyStringHasOptions(draft))
  check("la elección trae Cancel primero y 8 palabras distintas", (draft.fields[1]?.options as { value: string }[])[0]?.value === "cancel" && new Set((draft.fields[1]?.options as { value: string }[]).slice(1).map((o) => o.value)).size === 8)
  check("el formulario va marcado como de credenciales", draft.metadata?.apex === "cred")
  check("la palabra no sale en ningún evento", !JSON.stringify(events).includes(pages?.right ?? "∅"))
  check("tras abrir el formulario, las reclamaciones se rechazan", ui.claim({ requestID: id }, DIR).status === "fallback")
  check("sin palabra correcta el valor no sale", ui.formReplied("frm_test", { page: true, answer: "cancel" }) === true)
  check("la respuesta de cancelar termina en cancelled", (await pending).status === "cancelled")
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

console.log("\n[canal móvil: palabra, página y valores]")
{
  // La palabra correcta entrega los valores; el plugin los toma del daemon una sola vez.
  const { ui, forms, pages } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  await wait(60)
  pages!.setValues({ token: SECRET })
  ui.formReplied("frm_test", { page: true, answer: pages!.right })
  const result = await pending
  check("palabra correcta: submitted con el valor", result.status === "submitted" && (result as { values: Record<string, string> }).values.token === SECRET, result)
  check("el formulario contestado no se cancela después", !pages!.calls.some((c) => c.op === "verify" && c.arg === undefined))
  check("la página se cierra al terminar", pages!.calls.some((c) => c.op === "close"))
  check("el valor no sale en el formulario", !JSON.stringify(forms).includes(SECRET))
}
{
  // Deny, palabra errónea, `page` ausente o falso: cancelan sin valor.
  for (const [name, answer] of [
    ["Cancel", { page: true, answer: "cancel" }],
    ["palabra errónea", { page: true, answer: "zzz-not-offered" }],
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
  // Palabra errónea: la verificación falla (la página la mata en el daemon) y no hay valor.
  const { ui, pages } = makeUi(20)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  await wait(60)
  ui.formReplied("frm_test", { page: true, answer: "zzz-not-offered" })
  check("palabra errónea: se cancela sin verificar al daemon", (await pending).status === "cancelled" && !pages!.calls.some((c) => c.op === "verify"))
}
{
  // Show por móvil: la palabra correcta entrega los valores a la página; el settle llega cuando la página los pide.
  const { ui, pages } = makeUi(20)
  const showing = ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "look", ttlMs: 5000 })
  await wait(60)
  check("show móvil: el formulario lleva la página y la palabra", pages!.input?.kind === "show" && pages!.input.labels[0] === "github · token")
  check("show móvil: la página no recibe valores al crearse", !JSON.stringify(pages!.input).includes(SECRET))
  ui.formReplied("frm_test", { page: true, answer: pages!.right })
  await wait(10)
  const delivered = pages!.calls.find((c) => c.op === "deliver")
  check("show móvil: los valores van a la página tras la palabra", JSON.stringify(delivered?.arg) === JSON.stringify([{ name: "github", field: "token", value: SECRET }]))
  pages!.setState("done")
  check("show móvil: la página los pidió y el resultado es shown", (await showing).status === "shown")
}
{
  // Show por móvil: palabra errónea, nada se entrega.
  const { ui, pages } = makeUi(20)
  const showing = ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "look", ttlMs: 5000 })
  await wait(60)
  ui.formReplied("frm_test", { page: true, answer: "zzz-not-offered" })
  check("show móvil: palabra errónea no entrega nada", (await showing).status === "cancelled" && !pages!.calls.some((c) => c.op === "deliver"))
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
  ui.formReplied("frm_always", { page: true, answer: "zzz-not-offered" })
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
  // «always»: la caja niega mientras el daemon verifica la palabra. No se toma ni se entrega nada después.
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

console.log("\n[palabras]")
{
  const words = [...CRED_WORDS]
  check("al menos 200 palabras", words.length >= 200, words.length)
  check("palabras distintas", new Set(words).size === words.length)
  check("solo minúsculas de 3 a 8 letras, sin cancel ni deny", words.every((w) => /^[a-z]{3,8}$/.test(w) && w !== "cancel" && w !== "deny"))
  const picked = pickCredWords()
  check("ocho palabras distintas", picked.length === 8 && new Set(picked).size === 8)
  const same = pickCredWords(8, () => 0)
  check("el orden lo decide el azar (con un azar fijo, el primer grupo)", same.join(",") === CRED_WORDS.slice(0, 8).join(","))
}

console.log("\n[no hay respuestas a formularios]")
{
  const { readFileSync } = await import("node:fs")
  const sources = ["core/cred-ui.ts", "core/ui-server.ts", "core/cred-tools.ts", "ui.ts", "cred.ts", "core/cred-pages-client.ts"]
  const offenders = sources.filter((file) => /\/form\/[^"'`]*\/reply/.test(readFileSync(`${APEX}/${file}`, "utf8")))
  check("ningún código responde a formularios (/form/…/reply)", offenders.length === 0, offenders)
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

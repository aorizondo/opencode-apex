/**
 * Credential UI (core/cred-ui.ts, core/cred-mask.ts): claim race, token single use and binding,
 * no value or token on the event stream, native-form fallback, validation without values, TTLs,
 * and the TUI masking buffer. Sin servidor: el canal y el formulario van inyectados.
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

/** Canal de prueba: guarda lo que se emite y los formularios que se abren. */
function makeUi(fallbackMs: number, formID: string | null = "frm_test") {
  const events: { requestID: string }[] = []
  const forms: { draft: { fields: unknown[]; title: string } }[] = []
  const ui = createCredUi({ fallbackMs })
  ui.attach({
    emit: (event: { requestID: string }) => events.push(event),
    openForm: async (input: { draft: { fields: unknown[]; title: string } }) => {
      forms.push(input)
      return formID
    },
  })
  return { ui, events, forms }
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

console.log("\n[reclamación]")
{
  const { ui, events } = makeUi(1000)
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
  const { ui, events } = makeUi(1000)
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
  const { ui, events } = makeUi(1000)
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true, value: "prefill-VALUE-999" }]))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string; fields: { value?: string }[] }
  const emitted = JSON.stringify(events)
  check("el evento no lleva el prellenado", !emitted.includes("prefill-VALUE-999"))
  check("el evento no lleva el token", !emitted.includes(granted.token))
  check("la respuesta del claim sí lleva el prellenado (solo a la UI que reclama)", granted.fields[0]?.value === "prefill-VALUE-999")
  ui.cancel({ requestID: id, token: granted.token }, DIR)
  await pending

  const shown = makeUi(1000)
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
  const declined = makeUi(1000)
  const declining = declined.ui.port.showValues({ sessionID: "ses_1", directory: DIR, items: [{ name: "github", field: "token", value: SECRET }], reason: "deny", ttlMs: 5000 })
  const declinedID = declined.events.at(-1)?.requestID ?? ""
  const claimed = declined.ui.claim({ requestID: declinedID }, DIR) as unknown as { token: string }
  const denial = declined.ui.submit({ requestID: declinedID, token: claimed.token, fields: { option: "deny" } }, DIR) as unknown as { status: string; items?: unknown }
  check("show: Deny no devuelve valores", denial.items === undefined && !JSON.stringify(denial).includes(SECRET), denial)
  check("show: Deny cancela", (await declining).status === "cancelled")
}

console.log("\n[fallback nativo]")
{
  const { ui, events, forms } = makeUi(20, "frm_9")
  const pending = ui.port.requestEntry(entryInput([{ key: "token", title: "Token", secret: true, required: true, value: "prefill-VALUE-999" }]))
  const id = events.at(-1)?.requestID ?? ""
  await wait(60)
  check("sin reclamación en el plazo se abre un formulario", forms.length === 1)
  check("el formulario no lleva valores prellenados", !JSON.stringify(forms[0]?.draft).includes("prefill-VALUE-999"))
  check("tras abrir el formulario, las reclamaciones se rechazan", ui.claim({ requestID: id }, DIR).status === "fallback")
  check("el formulario contestado entrega el valor", ui.formReplied("frm_9", { token: SECRET }) === true)
  const result = await pending
  check("respuesta del formulario: submitted con el valor", result.status === "submitted" && (result as { values: Record<string, string> }).values.token === SECRET)
  check("un formulario ajeno no se reclama", ui.formReplied("frm_other", {}) === false)
}
{
  const { ui, events, forms } = makeUi(20, "frm_c")
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  await wait(60)
  check("una reclamación a tiempo impide el formulario", forms.length === 0)
  ui.cancel({ requestID: id, token: granted.token }, DIR)
  await pending
}
{
  const { ui, events } = makeUi(20, "frm_x")
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD))
  await wait(60)
  const id = events.at(-1)?.requestID ?? ""
  check("formulario cancelado: cierra cancelled", ui.formCancelled("frm_x") === true && (await pending).status === "cancelled")
  check("id sin petición no se reclama", ui.claim({ requestID: id }, DIR).status === "gone")
}

console.log("\n[validación sin valores]")
{
  const { ui, events } = makeUi(1000)
  const pending = ui.port.requestEntry(
    entryInput([
      { key: "user", title: "User", secret: false, required: true },
      { key: "token", title: "Token", secret: true, required: true },
    ]),
  )
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string }
  const notText = ui.submit({ requestID: id, token: granted.token, fields: { user: "bob", token: { v: SECRET } } }, DIR)
  check("un valor que no es texto se rechaza", notText.status === "invalid")
  check("el error no repite el valor", !JSON.stringify(notText).includes(SECRET))
  const missing = ui.submit({ requestID: id, token: granted.token, fields: { user: "bob" } }, DIR)
  check("campo obligatorio ausente: invalid, con el nombre del campo", missing.status === "invalid" && String(missing.error).includes("token"))
  check("un error no consume el token", ui.size() === 1)
  check("un submit sin objeto de campos se rechaza", ui.submit({ requestID: id, token: granted.token, fields: "x" }, DIR).status === "invalid")
  ui.cancel({ requestID: id, token: granted.token }, DIR)
  await pending
}

console.log("\n[plazos y limpieza]")
{
  const { ui, events } = makeUi(1000)
  const pending = ui.port.requestEntry(entryInput(TOKEN_FIELD, 20))
  const id = events.at(-1)?.requestID ?? ""
  ui.claim({ requestID: id }, DIR)
  check("entrada: el plazo del llamador cierra en timeout", (await pending).status === "timeout")
  check("en timeout no queda nada en memoria", ui.size() === 0 && ui.claim({ requestID: id }, DIR).status === "gone")
}
{
  const { ui, events } = makeUi(1000)
  const showing = ui.port.showValues({
    sessionID: "ses_1",
    directory: DIR,
    items: [{ name: "github", field: "token", value: SECRET }],
    reason: "ttl",
    ttlMs: 30,
  })
  const id = events.at(-1)?.requestID ?? ""
  const reply = ui.claim({ requestID: id }, DIR) as { items: { value?: string }[] }
  check("show: la reclamación no trae valor (ni siquiera a la primera UI)", reply.items[0]?.value === undefined)
  check("show TTL: vence en timeout y se limpia", (await showing).status === "timeout" && ui.size() === 0)
  check("show TTL: un claim tras vencer no devuelve el valor", ui.claim({ requestID: id }, DIR).status === "gone")
}
{
  const { ui, events, forms } = makeUi(20)
  const showing = ui.port.showValues({
    sessionID: "ses_1",
    directory: DIR,
    items: [{ name: "github", field: "token", value: SECRET }],
    reason: "nobody",
    ttlMs: 5000,
  })
  const outcome = await showing
  check("show sin UI: cancela con motivo no-ui", outcome.status === "cancelled" && outcome.reason === "no-ui")
  check("show sin UI: nunca abre formulario (publicaría valores)", forms.length === 0)
  check("show sin UI: el valor no sale por ningún evento", !JSON.stringify(events).includes(SECRET))
}
{
  const ui = createCredUi({ fallbackMs: 20 })
  const result = await ui.port.requestEntry(entryInput(TOKEN_FIELD))
  check("sin canal de UI conectado: se cancela (cierre por defecto)", result.status === "cancelled")
}

console.log("\n[aprobación]")
{
  const { ui, events } = makeUi(1000)
  const pending = ui.port.askApproval({
    sessionID: "ses_1",
    directory: DIR,
    title: "Allow reveal",
    description: "github · read",
    options: [
      { id: "once", label: "Once" },
      { id: "deny", label: "Deny" },
    ],
    writesCheckbox: true,
    timeoutMs: 5000,
  })
  const id = events.at(-1)?.requestID ?? ""
  const granted = ui.claim({ requestID: id }, DIR) as { token: string; options: unknown[] }
  check("aprobación: la UI recibe las opciones", granted.options.length === 2)
  check("aprobación: opción desconocida se rechaza", ui.submit({ requestID: id, token: granted.token, fields: { option: "always" } }, DIR).status === "invalid")
  check("aprobación: respuesta válida con writes", ui.submit({ requestID: id, token: granted.token, fields: { option: "once", writes: true } }, DIR).status === "accepted")
  const answer = await pending
  check("aprobación: answered con la opción y writes", answer.status === "answered" && (answer as { option: string }).option === "once" && (answer as { writes?: boolean }).writes === true)
}
{
  // Owner decision: approvals are answered on every use in the GUI or TUI, never in a native form (chat).
  const { ui, events, forms } = makeUi(20)
  const outcome = await ui.port.askApproval({
    sessionID: "ses_1",
    directory: DIR,
    title: "Allow reveal",
    description: "github · read",
    options: [{ id: "once", label: "Once" }],
    timeoutMs: 5000,
  })
  check("aprobación sin UI: cancela con motivo no-ui", outcome.status === "cancelled" && outcome.reason === "no-ui", outcome)
  check("aprobación sin UI: nunca abre formulario (chat)", forms.length === 0)
  check("aprobación sin UI: la petición no queda pendiente", ui.size() === 0 && events.length === 1)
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

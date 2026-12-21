/**
 * Herramientas apex_cred_* (core/cred-tools.ts) con puertos falsos: aprobaciones solo de la persona,
 * revelar devuelve un marcador (revelación total, avisada), mostrar no devuelve valores, editar la URL
 * o el secreto y borrar revocan los proxies, los puertos sin conectar fallan con "not wired".
 * Ejecutar: bun test/cred-tools.test.ts
 */

import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { credToolSpecs, unsupportedProxy, authOf } = await import(`${APEX}/core/cred-tools.ts`)
const { CredFile, realPathOf } = await import(`${APEX}/core/cred-store.ts`)
const { createCredStore, setCredMarkerSource } = await import(`${APEX}/core/cred.ts`)
const { createRedactEngine } = await import(`${APEX}/core/redact.ts`)
const { UNWIRED_UI, UNWIRED_PROXY, syncKdbxToStore } = await import(`${APEX}/cred.ts`)
const { openKdbxStore } = await import(`${APEX}/core/kdbx.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

const KEY = Buffer.alloc(32, 5)
const dir = mkdtempSync(join(tmpdir(), "apex-tools-"))
const PASS = "tools-pass"
const path = join(dir, "tools.kdbx")

/** Puertos falsos: registran cada llamada; las respuestas se programan por prueba. */
function fakes() {
  const calls: Array<{ port: string; input: any }> = []
  const answers: { entry?: any; show?: any; approval?: any[] } = {}
  const ui = {
    requestEntry: async (input: any) => {
      calls.push({ port: "ui.requestEntry", input })
      return answers.entry ?? { status: "cancelled" }
    },
    showValues: async (input: any) => {
      calls.push({ port: "ui.showValues", input })
      return answers.show ?? { status: "shown" }
    },
    askApproval: async (input: any) => {
      calls.push({ port: "ui.askApproval", input })
      return (answers.approval ?? []).shift() ?? { status: "cancelled" }
    },
  }
  const proxy = {
    open: async (input: any) => {
      calls.push({ port: "proxy.open", input })
      return { id: "p1", url: "http://127.0.0.1:4000/abc", expiresAt: input.grant.expiresAt }
    },
    list: async (directory: string) => {
      calls.push({ port: "proxy.list", input: { directory } })
      // Metadata only: list() never carries a URL (the port returns the base URL from open() only).
      return [{ id: "p1", name: "api", origin: "https://api.example.com", writes: false, requests: 0 }]
    },
    close: async (input: any) => {
      calls.push({ port: "proxy.close", input })
      return { closed: 1 }
    },
    revoke: async (input: any) => {
      calls.push({ port: "proxy.revoke", input })
      return { closed: 1 }
    },
  }
  return { calls, answers, ui, proxy }
}

function build(ui: any, proxy: any, file: any, _store?: unknown) {

  const store = sharedStore
  const specs = credToolSpecs({ store, file, ui, proxy, directory: "/work/project", minLength: 6, approval: { minutes: 15, uses: 0 } })
  const byName = new Map<string, any>(specs.map((s: any) => [s.name, s]))
  const run = async (name: string, raw: unknown) => (await Effect.runPromise(byName.get(name).execute(raw, { sessionID: "ses_1" }) as any) as any).output as any
  return { run, names: [...byName.keys()] }
}

const entry = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  username: "svc",
  password: `${name}-secret-value-1`,
  url: "https://api.example.com/v1",
  notes: "",
  fields: {},
  protectedFields: [] as string[],
  kind: "http-bearer",
  ...extra,
})

const file = new CredFile({ path, password: PASS, createIfMissing: true, group: "credential-use", watch: false })
await file.write((kdbx: any) => {
  kdbx.set(entry("api"))
  kdbx.set(entry("ssh-box", { url: "ssh://box.example.com", kind: "ssh" }))
  kdbx.set(entry("tokenized", { fields: { token: "tok_protected_123456" }, protectedFields: ["token"], kind: "generic" }))
  kdbx.set(entry("editme"))
  kdbx.set(entry("nourl", { url: "" }))
})
// Una sola store poblada desde el fichero, como en el arranque: el scrub de la UI usa sus literales.
const sharedStore = createCredStore({ key: KEY, minLength: 6 })
await file.read((kdbx: any) => syncKdbxToStore(kdbx, sharedStore))

try {
  console.log("\n1. Nombres de herramientas y listado público")
  {
    const f = fakes()
    const tools = build(f.ui, f.proxy, file, sharedStore)
    check("nueve herramientas apex_cred_*", tools.names.join() === "apex_cred_list,apex_cred_add,apex_cred_edit,apex_cred_remove,apex_cred_reveal,apex_cred_show,apex_cred_proxy_open,apex_cred_proxy_list,apex_cred_proxy_close", tools.names)
    const out = await tools.run("apex_cred_list", {})
    check("list: nombres y host, sin secretos", out.ok && out.credentials.length === 5 && !JSON.stringify(out).includes("api-secret-value-1"), out)
  }

  console.log("\n1b. Proxies: URL = base del puerto + ruta de la credencial; list solo la muestra en su sesión")
  {
    const f = fakes()
    const tools = build(f.ui, f.proxy, file, sharedStore)
    f.answers.approval = [{ status: "answered", option: "time", writes: false }]
    const opened = await tools.run("apex_cred_proxy_open", { credential: "api" })
    check("open: la URL que ve el modelo lleva la ruta del servicio (/v1)", opened.ok && opened.proxy.url === "http://127.0.0.1:4000/abc/v1", opened.proxy)
    const mine = await tools.run("apex_cred_proxy_list", {})
    check("list en la misma sesión: muestra la URL", mine.proxies[0]?.url === "http://127.0.0.1:4000/abc/v1", mine.proxies)
    const specs = credToolSpecs({ store: sharedStore, file, ui: f.ui, proxy: f.proxy, directory: "/work/project", minLength: 6, approval: { minutes: 15, uses: 0 } })
    const listSpec = specs.find((x: any) => x.name === "apex_cred_proxy_list") as any
    const other = await Effect.runPromise(listSpec.execute({}, { sessionID: "ses_other" })) as any
    check("list desde otra sesión: sin URL, con aviso", other.output.proxies[0]?.url === undefined && /another session/.test(other.output.proxies[0]?.urlNote ?? ""), other.output.proxies)
    const closed = await tools.run("apex_cred_proxy_close", { credential: "api" })
    const after = await tools.run("apex_cred_proxy_list", {})
    check("tras cerrar, la URL ya no se muestra", closed.ok && after.proxies[0]?.url === undefined)
  }

  console.log("\n1c. Sin UI conectada: no-ui se traduce en un rechazo claro")
  {
    const f = fakes()
    const tools = build(f.ui, f.proxy, file, sharedStore)
    f.answers.show = { status: "cancelled", reason: "no-ui" }
    const shown = await tools.run("apex_cred_show", { items: [{ name: "api" }], reason: "copy" })
    check("show con no-ui: no ok, pide abrir Desktop o la TUI", !shown.ok && shown.noUi === true && /Desktop or TUI/.test(shown.message), shown)
    f.answers.approval = [{ status: "cancelled", reason: "no-ui" }]
    const revealed = await tools.run("apex_cred_reveal", { name: "api", reason: "x" })
    check("reveal con no-ui: no ok, sin valor", !revealed.ok && revealed.noUi === true && !JSON.stringify(revealed).includes("api-secret-value-1"), revealed)
  }

  console.log("\n1d. Lo que llega a la UI: título, descripción y motivo sin valores")
  {
    const f = fakes()
    const tools = build(f.ui, f.proxy, file, sharedStore)
    f.answers.approval = [{ status: "answered", option: "deny" }]
    await tools.run("apex_cred_reveal", { name: "api", reason: "because api-secret-value-1 is needed" })
    const call = f.calls.filter((c) => c.port === "ui.askApproval").at(-1)?.input
    check("el motivo del modelo no llega con el valor", call && !JSON.stringify(call).includes("api-secret-value-1"), call?.description)
    check("el motivo sigue llegando (sin el valor)", /because/.test(call?.description ?? ""), call?.description)
  }

  console.log("\n2. Altas (add): la persona escribe; sin nombre repetido; sin secreto corto")
  {
    const f = fakes()
    const tools = build(f.ui, f.proxy, file, sharedStore)
    const dup = await tools.run("apex_cred_add", { name: "api" })
    check("nombre existente: refusado antes de preguntar", !dup.ok && f.calls.length === 0, dup)
    f.answers.entry = { status: "submitted", values: { name: "gh", kind: "http-bearer", secret: "ghp-new-secret-42", url: "https://api.github.com", username: "", header: "", notes: "" } }
    const added = await tools.run("apex_cred_add", { kind: "http-bearer" })
    check("alta: la persona envía valores; se guarda", added.ok && added.action === "added" && added.credential.name === "gh", added)
    check("el resultado no trae el secreto", !JSON.stringify(added).includes("ghp-new-secret-42"))
    const askedSecretField = f.calls[0]?.input.fields.find((x: any) => x.key === "secret")
    check("el formulario marca el secreto como secreto", askedSecretField?.secret === true)
    const askedKindField = f.calls[0]?.input.fields.find((x: any) => x.key === "kind")
    check(
      "el formulario pide kind como elección: título Kind y las seis opciones",
      askedKindField?.title === "Kind" && JSON.stringify(askedKindField?.oneOf) === JSON.stringify(["http-bearer", "http-basic", "api-key", "generic", "ssh", "database"]),
      askedKindField,
    )
    f.answers.entry = { status: "submitted", values: { name: "short", kind: "generic", secret: "123" } }
    const short = await tools.run("apex_cred_add", { name: "short" })
    check("secreto corto: refusado, nada guardado", !short.ok && /at least 6/.test(short.message), short)
    f.answers.entry = { status: "cancelled" }
    const cancelled = await tools.run("apex_cred_add", { name: "nope" })
    check("cancelar el formulario no guarda", !cancelled.ok && cancelled.cancelled === true)
    const proposed = await tools.run("apex_cred_add", { name: "prop", secret: "proposed-secret-9" })
    check("un secreto propuesto va prefilled al formulario", f.calls.at(-1)?.input.fields.find((x: any) => x.key === "secret")?.value === "proposed-secret-9" && !proposed.ok)
    check("alta: ningún campo usa keepWhenEmpty", !f.calls.at(-1)?.input.fields.some((x: any) => x.keepWhenEmpty !== undefined))
  }

  console.log("\n3. Ediciones: URL, nombre y secreto revocan proxies; las notas no")
  {
    const f = fakes()
    const tools = build(f.ui, f.proxy, file, sharedStore)
    const uuidOf = await file.read((kdbx: any) => kdbx.get("editme").uuid)
    f.answers.entry = { status: "submitted", values: { name: "editme", kind: "http-bearer", url: "https://api.example.com/v2", secret: "", username: "svc", header: "", notes: "" } }
    const urlChange = await tools.run("apex_cred_edit", { name: "editme" })
    check("cambio de URL: ok", urlChange.ok, urlChange)
    check("cambio de URL: proxy.revoke con (realpath, uuid)", f.calls.some((c) => c.port === "proxy.revoke" && c.input.entryUuid === uuidOf && c.input.kdbxRealpath === realPathOf(path)), f.calls.map((c) => c.port))
    const kept = await file.read((kdbx: any) => kdbx.get("editme").password)
    check("secreto vacío: se conserva el actual", kept === "editme-secret-value-1", kept)

    f.calls.length = 0
    f.answers.entry = { status: "submitted", values: { name: "editme", kind: "http-bearer", url: "https://api.example.com/v2", secret: "", username: "svc", header: "", notes: "solo notas" } }
    await tools.run("apex_cred_edit", { name: "editme" })
    check("solo notas: no revoca", !f.calls.some((c) => c.port === "proxy.revoke"))

    f.calls.length = 0
    f.answers.entry = { status: "submitted", values: { name: "editme-renamed", kind: "http-bearer", url: "https://api.example.com/v2", secret: "", username: "svc", header: "", notes: "solo notas" } }
    const renamed = await tools.run("apex_cred_edit", { name: "editme" })
    check("renombrar: revoca y la entrada conserva su uuid", renamed.ok && f.calls.some((c) => c.port === "proxy.revoke") && (await file.read((kdbx: any) => kdbx.find(uuidOf)?.name)) === "editme-renamed")

    f.calls.length = 0
    f.answers.entry = { status: "submitted", values: { name: "editme-renamed", kind: "http-bearer", url: "https://api.example.com/v2", secret: "api-new-secret-77", username: "svc", header: "", notes: "solo notas" } }
    await tools.run("apex_cred_edit", { name: "editme-renamed" })
    check("secreto nuevo: revoca", f.calls.some((c) => c.port === "proxy.revoke"))
    check("el formulario de edición no muestra el secreto actual", !JSON.stringify(f.calls[0]?.input.fields).includes("editme-secret-value-1"))
    const editFields: any[] = f.calls[0]?.input.fields ?? []
    const keptFields = editFields.filter((x) => ["url", "username", "header", "notes"].includes(x.key))
    check("edición: url, usuario, cabecera y notas conservan el valor si llegan vacíos", keptFields.length === 4 && keptFields.every((x) => x.keepWhenEmpty === true), keptFields)
    check("edición: el secreto y el nombre no usan keepWhenEmpty", editFields.filter((x) => x.key === "secret" || x.key === "name").every((x) => x.keepWhenEmpty === undefined))
  }

  console.log("\n4. Borrar: aprobación de la persona; si no, nada")
  {
    const f = fakes()
    const store = sharedStore
    const tools = build(f.ui, f.proxy, file, store)
    f.answers.approval = [{ status: "answered", option: "keep" }]
    const kept = await tools.run("apex_cred_remove", { name: "ssh-box" })
    check("no aprobado: se conserva", !kept.ok && kept.kept === "ssh-box", kept)
    check("la aprobación va a la persona (askApproval)", f.calls.at(-1)?.port === "ui.askApproval" && f.calls.at(-1)?.input.options.some((o: any) => o.id === "delete"))
    f.answers.approval = [{ status: "answered", option: "delete" }]
    const removed = await tools.run("apex_cred_remove", { name: "ssh-box" })
    check("aprobado: se borra", removed.ok && removed.action === "removed", removed)
    check("…y se revocan sus proxies", f.calls.some((c) => c.port === "proxy.revoke"))
    check("…y ya no está en el fichero", !(await file.read((kdbx: any) => kdbx.get("ssh-box"))))
    void store
  }

  console.log("\n5. Revelar: persona, una vez, marcador (revelación total)")
  {
    setCredMarkerSource({ key: KEY, prefix: "[SECRET:", suffix: "]" })
    const f = fakes()
    const store = sharedStore
    const tools = build(f.ui, f.proxy, file, store)
    const noReason = await tools.run("apex_cred_reveal", { name: "tokenized", reason: "" })
    check("sin motivo: refusado y sin preguntar", !noReason.ok && f.calls.length === 0, noReason)
    f.answers.approval = [{ status: "answered", option: "deny" }]
    const denied = await tools.run("apex_cred_reveal", { name: "tokenized", reason: "need it" })
    check("denegado: sin valor", denied.denied === true && !JSON.stringify(denied).includes("tokenized-secret-value-1"))
    f.answers.approval = [{ status: "answered", option: "once" }]
    const shown = await tools.run("apex_cred_reveal", { name: "api", reason: "curl flag" })
    check("aprobado: devuelve un marcador [SECRET:…]", shown.ok && /\[SECRET:api:/.test(shown.marker), shown)
    check("el texto de la herramienta no trae el valor en claro", !JSON.stringify(shown).includes("api-secret-value-1"))
    check("la descripción dice revelación total", /FULL DISCLOSURE/.test(JSON.stringify((tools as any).names.length && credToolSpecs({ store, file, ui: f.ui, proxy: f.proxy, directory: "/x", minLength: 6, approval: { minutes: 15, uses: 0 } }).find((s: any) => s.name === "apex_cred_reveal")?.description)))
    const engine = createRedactEngine({ patterns: () => store.patterns(), allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict" })
    check("el marcador se restaura en los argumentos de una herramienta", engine.restoreText(shown.marker) === "api-secret-value-1")
    const askedOptions = f.calls.filter((c) => c.port === "ui.askApproval").at(-1)?.input.options.map((o: any) => o.id)
    check("reveal: 'denegar' primero, luego 'una vez' (sin concesión duradera)", askedOptions.join() === "deny,once", askedOptions)
    check("reveal registró el valor para redactarlo (any length)", !engine.redactText("x api-secret-value-1 y", "t").includes("api-secret-value-1"))
    setCredMarkerSource(null)
    const f2 = fakes()
    f2.answers.approval = [{ status: "answered", option: "once" }]
    const noRedaction = await build(f2.ui, f2.proxy, file, sharedStore).run("apex_cred_reveal", { name: "api", reason: "x" })
    check("sin redacción activa: reveal se niega y no devuelve el valor", !noRedaction.ok && !JSON.stringify(noRedaction).includes("api-secret-value-1"), noRedaction)
  }

  console.log("\n6. Mostrar: la persona ve valores; el modelo solo recibe cuentas")
  {
    const f = fakes()
    const tools = build(f.ui, f.proxy, file, sharedStore)
    f.answers.show = { status: "shown" }
    const out = await tools.run("apex_cred_show", { items: [{ name: "api" }, { name: "ghost" }, { name: "tokenized", field: "token" }], reason: "copy it" })
    check("ok con contadores y faltantes", out.ok && out.count === 2 && out.missing.join() === "ghost", out)
    check("la respuesta no trae valores", !JSON.stringify(out).includes("api-secret-value-1") && !JSON.stringify(out).includes("tok_protected_123456"))
    const shownCall = f.calls.find((c) => c.port === "ui.showValues")
    check("los valores van a la persona (showValues)", shownCall?.input.items.some((i: any) => i.value === "api-secret-value-1") === true && shownCall?.input.ttlMs === 5 * 60_000)
    const none = await tools.run("apex_cred_show", { items: [{ name: "ghost" }], reason: "x" })
    check("ningún elemento existe: error, nada que mostrar", !none.ok && /None of these/.test(none.message), none)
    const noReason = await tools.run("apex_cred_show", { items: [{ name: "api" }], reason: "" })
    check("sin motivo: refusado", !noReason.ok)
    f.answers.show = { status: "cancelled" }
    const cancelled = await tools.run("apex_cred_show", { items: [{ name: "api" }], reason: "x" })
    check("cancelado por la persona: no se muestra", !cancelled.ok && cancelled.cancelled === true)
  }

  console.log("\n7. Proxies: aprobación solo de la persona; lectura o escritura según lo que marque")
  {
    const f = fakes()
    const tools = build(f.ui, f.proxy, file, sharedStore)
    const noUrl = await tools.run("apex_cred_proxy_open", { credential: "nourl" })
    check("una entrada sin URL: refusado sin preguntar", !noUrl.ok && /no URL/.test(noUrl.message) && f.calls.length === 0, noUrl)
    const sshBox = await tools.run("apex_cred_proxy_open", { credential: "ssh-box" })
    check("(control) una entrada ssh no tiene proxy", !sshBox.ok && /ssh/.test(sshBox.message))
    f.answers.approval = [{ status: "answered", option: "time", writes: false }]
    const opened = await tools.run("apex_cred_proxy_open", { credential: "api", writes: true })
    check("la persona pregunta con casilla de escritura", f.calls.find((c) => c.port === "ui.askApproval")?.input.writesCheckbox === true)
    check("sin marcar escritura: el proxy es de solo lectura", opened.ok && opened.writes === false && f.calls.find((c) => c.port === "proxy.open")?.input.grant.writes === false)
    check("tiempo: la concesión lleva expiresAt en ~15 min", Math.abs((f.calls.find((c) => c.port === "proxy.open")?.input.grant.expiresAt ?? 0) - (Date.now() + 15 * 60_000)) < 5_000)
    const open = f.calls.find((c) => c.port === "proxy.open")?.input
    check("el secreto va al puerto del proxy, con la autenticación del tipo", open?.auth.scheme === "bearer" && open?.auth.secret === "api-secret-value-1" && open?.origin === "https://api.example.com" && open?.entryUuid, open?.auth)
    check("la respuesta no trae el secreto", !JSON.stringify(opened).includes("api-secret-value-1"))
    f.answers.approval = [{ status: "answered", option: "deny" }]
    const denied = await tools.run("apex_cred_proxy_open", { credential: "api" })
    check("denegado: no se abre", !denied.ok && denied.denied === true && f.calls.filter((c) => c.port === "proxy.open").length === 1)
    f.answers.approval = [{ status: "answered", option: "uses", writes: true }]
    const writing = await tools.run("apex_cred_proxy_open", { credential: "api", writes: true })
    check("escrituras marcadas: el grant lleva writes y usos", writing.writes === true && f.calls.filter((c) => c.port === "proxy.open").at(-1)?.input.grant.uses === 20)
    const listed = await tools.run("apex_cred_proxy_list", {})
    check("list pasa por el puerto del directorio", listed.ok && f.calls.some((c) => c.port === "proxy.list" && c.input.directory === "/work/project"))
    const closed = await tools.run("apex_cred_proxy_close", { credential: "api" })
    check("close pasa por el puerto", closed.ok && f.calls.some((c) => c.port === "proxy.close"))
  }

  console.log("\n8. Puertos sin conectar: fallan con un mensaje claro, sin dar nada por permitido")
  {
    const tools = build(UNWIRED_UI, UNWIRED_PROXY, file, sharedStore)
    const reveal = await tools.run("apex_cred_reveal", { name: "api", reason: "x" })
    check("reveal sin UI: 'UI not wired'", !reveal.ok && /UI not wired/.test(reveal.message), reveal)
    const add = await tools.run("apex_cred_add", { name: "zz" })
    check("add sin UI: falla", !add.ok && /UI not wired/.test(add.message), add)
    const f = fakes()
    f.answers.approval = [{ status: "answered", option: "time" }]
    const noProxy = await build(f.ui, UNWIRED_PROXY, file, sharedStore).run("apex_cred_proxy_open", { credential: "api" })
    check("proxy sin conectar: 'proxy not wired'", !noProxy.ok && /proxy not wired/.test(noProxy.message), noProxy)
    const revokeNoop = await UNWIRED_PROXY.revoke({ kdbxRealpath: "x", entryUuid: "y" })
    check("revocar sin proxy no falla", revokeNoop.closed === 0)
  }

  console.log("\n9. Sin fichero configurado: todas las herramientas lo dicen")
  {
    const f = fakes()
    const tools = build(f.ui, f.proxy, null, sharedStore)
    const out = await tools.run("apex_cred_list", {})
    check("list sin KDBX: mensaje claro", !out.ok && /cred\.kdbx\.enabled/.test(out.message), out)
  }

  console.log("\n10. Forma de la autenticación y de los proxies")
  {
    check("bearer por defecto", authOf({ ...entry("a"), kind: "http-bearer", fields: {}, protectedFields: [] } as any).scheme === "bearer")
    check("basic: usuario y contraseña", (() => { const a: any = authOf({ ...entry("b"), kind: "http-basic", username: "u" } as any); return a.scheme === "basic" && a.username === "u" })())
    check("api-key: cabecera por defecto x-api-key", (() => { const a: any = authOf({ ...entry("c"), kind: "api-key", fields: {} } as any); return a.scheme === "header" && a.header === "x-api-key" })())
    check("ssh y database no tienen proxy", /ssh/.test(String(unsupportedProxy({ ...entry("s"), kind: "ssh" } as any))))
    check("una URL no http no tiene proxy", /http\(s\)/.test(String(unsupportedProxy({ ...entry("t"), url: "ftp://x.example.com", kind: "generic" } as any))))
  }

  console.log("\n11. El índice de redacción se alimenta del fichero (syncKdbxToStore)")
  {
    const store = sharedStore
    await file.read((kdbx: any) => syncKdbxToStore(kdbx, store))
    check("las entradas del fichero quedan indexadas", store.list().includes("api") && store.list().includes("tokenized"), store.list())
    void openKdbxStore
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)

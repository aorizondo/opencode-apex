/**
 * Páginas de un solo uso de credenciales (daemon/cred-pages.ts): formato del secreto, caducidad, ligadura
 * de la primera GET y cookie, segundo navegador, cabeceras, CSRF y Origin, límites, código erróneo, toma
 * única y borrado. Listener real en 127.0.0.1; el host (`<ruta>.<túnel>`) va en la cabecera Host.
 * Ejecutar: bun test/cred-pages.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createServer, request: httpRequest } = await import("node:http")
const { CredPages, credPagesRoute, parsePageSpec, parseSave, checkFields, renderPage, pageHeaders, PAGE_COOKIE, PAGE_LISTENER_PER_MINUTE, PAGE_MAX_CODE_TRIES, PAGE_MAX_REBINDS, PAGE_MAX_REQUESTS, PAGE_MISSES_PER_MINUTE, PAGE_STATUS_PER_MINUTE } = await import(
  `${APEX}/daemon/cred-pages.ts`
)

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

const ROUTE = "abc123route"
const HOST = `${ROUTE}.tunnel.example`
const SECRET_VALUE = "entry-VALUE-xyz-7788"

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string }

/** Petición HTTP real al listener (Node http: permite fijar Host, Origin y cookies a mano). */
function call(port: number, options: { method?: string; path: string; headers?: Record<string, string>; body?: string; host?: string }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, method: options.method ?? "GET", path: options.path, headers: { host: options.host ?? HOST, ...(options.headers ?? {}) } },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers as Reply["headers"], body: Buffer.concat(chunks).toString("utf8") }),
        )
        response.on("error", () => resolve({ status: 0, headers: {}, body: "" }))
      },
    )
    request.on("error", () => resolve({ status: 0, headers: {}, body: "" }))
    if (options.body !== undefined) request.write(options.body)
    request.end()
  })
}

function clock(start = 1_000_000) {
  let now = start
  return { now: () => now, advance: (ms: number) => (now += ms) }
}

const FIELDS = [
  { key: "name", title: "Name", secret: false, required: true, value: "github" },
  { key: "secret", title: "Secret", secret: true, required: true },
]

function entrySpec(ttlMs = 600_000) {
  return { kind: "entry" as const, title: "Add credential: github", labels: [], fields: FIELDS, showSeconds: 60, ttlMs, route: ROUTE }
}

function showSpec(ttlMs = 600_000) {
  return { kind: "show" as const, title: "Show credential values", labels: ["github · password"], fields: [], showSeconds: 60, ttlMs, route: ROUTE }
}

/** Arranca un listener con `pages` y devuelve su puerto y el cierre. */
async function listen(pages: InstanceType<typeof CredPages>): Promise<{ port: number; close: () => void; arrived: () => number }> {
  let arrived = 0
  const server = createServer((request, response) => {
    arrived++
    pages.handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  return { port: (server.address() as { port: number }).port, close: () => server.close(), arrived: () => arrived }
}

/** Partes de la ruta `/c/<id>.<secreto>` que devuelve create. */
function parts(path: string): { id: string; secret: string } {
  const [id = "", secret = ""] = path.replace(/^\/c\//, "").split(".")
  return { id, secret }
}

/** El código correcto se lee del HTML de la página (solo en la prueba: el daemon no se lo da a nadie más). */
function rightCodeOf(html: string): string {
  return /<p class="code" id="code">([^<]+)<\/p>/.exec(html)?.[1] ?? ""
}

/** Un código de dos dígitos distinto del correcto. */
function wrongCodeFor(right: string): string {
  return right === "00" ? "01" : "00"
}

/**
 * POST con el cuerpo en dos trozos. Cuando el servidor ya ha recibido la petición (su manejador corre y lee el
 * cuerpo), corre `during`; luego llega el resto. Así la página cambia con el cuerpo a medio leer.
 */
function slowSave(server: { port: number; arrived: () => number }, path: string, headers: Record<string, string>, body: string, during: () => Promise<void>): Promise<Reply> {
  const half = Math.floor(body.length / 2)
  const before = server.arrived()
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port: server.port, method: "POST", path, headers: { host: HOST, "content-length": String(Buffer.byteLength(body)), ...headers } },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers as Reply["headers"], body: Buffer.concat(chunks).toString("utf8") }))
        response.on("error", reject)
      },
    )
    request.on("error", reject)
    request.write(body.slice(0, half))
    request.flushHeaders()
    const waitArrival = async (): Promise<void> => {
      for (let i = 0; i < 400 && server.arrived() === before; i++) await new Promise((r) => setTimeout(r, 5))
      if (server.arrived() === before) throw new Error("el servidor no recibió el guardado")
    }
    void waitArrival()
      .then(() => during())
      .then(() => request.end(body.slice(half)))
      .catch(reject)
  })
}

console.log("\n[formato del secreto y caducidad]")
{
  const pages = new CredPages()
  const first = pages.create(entrySpec())
  const second = pages.create(entrySpec())
  const { id, secret } = parts(first.path)
  check("id de 12 bytes en base64url (16 caracteres)", id.length === 16 && /^[A-Za-z0-9_-]+$/.test(id))
  check("secreto de 32 bytes en base64url (43 caracteres)", secret.length === 43 && Buffer.from(secret, "base64url").length === 32)
  check("dos páginas nunca comparten secreto", parts(first.path).secret !== parts(second.path).secret && first.id !== second.id)
  check("la ruta lleva el ID y el secreto", first.path === `/c/${id}.${secret}`)
  check("el número de páginas vivas", pages.count() === 2 && pages.routes().length === 2)
}
{
  const time = clock()
  const pages = new CredPages({ now: time.now })
  const created = pages.create(entrySpec(1_000))
  check("viva antes de caducar", pages.status(parts(created.path).id) === "open")
  time.advance(1_001)
  check("caducada: no existe (null)", pages.status(parts(created.path).id) === null)
  check("barrido quita las caducadas", pages.sweep() === 0 && pages.count() === 0)
}

console.log("\n[ligadura: primera GET y cookie]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  check("la primera GET sirve la página", first.status === 200 && first.body.includes("<!doctype html>"), first.status)
  const setCookie = String(first.headers["set-cookie"] ?? "")
  check("la cookie es __Host-, Secure, HttpOnly, SameSite=Strict, Path=/", setCookie.startsWith(`${PAGE_COOKIE}=`) && /Path=\//.test(setCookie) && /Secure/.test(setCookie) && /HttpOnly/.test(setCookie) && /SameSite=Strict/.test(setCookie))
  const cookie = setCookie.split(";")[0]?.split("=").slice(1).join("=") ?? ""
  check("el estado pasa a bound", pages.status(parts(created.path).id) === "bound")
  const reload = await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=${cookie}` } })
  check("el mismo navegador puede recargar", reload.status === 200)
  const other = await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=otro` } })
  check("otro navegador antes de guardar: 200 (vuelve a ligar la página)", other.status === 200, other.status)
  check("otro navegador antes de guardar: la página sigue bound", pages.status(parts(created.path).id) === "bound")
  server.close()
}
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  await call(server.port, { path: created.path })
  const stranger = await call(server.port, { path: `${created.path}/status` })
  check("sin cookie tras bind: 409 reopened y sigue bound", stranger.status === 409 && JSON.parse(stranger.body).error === "reopened" && pages.status(parts(created.path).id) === "bound", stranger)
  server.close()
}
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  const wrong = await call(server.port, { path: `/c/${parts(created.path).id}.${"A".repeat(43)}` })
  check("secreto incorrecto: 404 (sin pistas)", wrong.status === 404)
  const wrongHost = await call(server.port, { path: created.path, host: `other.${HOST}` })
  check("host de otra ruta: 404", wrongHost.status === 404)
  const noPage = await call(server.port, { path: "/c/nopagenopage1234.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" })
  check("página inexistente: 404", noPage.status === 404)
  const elsewhere = await call(server.port, { path: "/" })
  check("otras rutas: 404", elsewhere.status === 404)
  server.close()
}

console.log("\n[nueva apertura antes de guardar]")
{
  // (a) Segunda GET antes de guardar: cookie y CSRF nuevos. La cookie vieja recibe 409 sin cambiar el estado; la nueva guarda.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  const oldValue = /__Host-apex_cred=([^;]+)/.exec(String(first.headers["set-cookie"]))?.[1] ?? ""
  const oldCookie = `${PAGE_COOKIE}=${oldValue}`
  const oldCsrf = /name="apex-csrf" content="([^"]+)"/.exec(first.body)?.[1] ?? ""
  const second = await call(server.port, { path: created.path })
  const newValue = /__Host-apex_cred=([^;]+)/.exec(String(second.headers["set-cookie"]))?.[1] ?? ""
  const newCookie = `${PAGE_COOKIE}=${newValue}`
  const newCsrf = /name="apex-csrf" content="([^"]+)"/.exec(second.body)?.[1] ?? ""
  check("(a) segunda GET antes de guardar: 200 con cookie nueva", second.status === 200 && newValue.length > 0 && newValue !== oldValue, second.status)
  check("(a) CSRF nuevo", newCsrf.length > 0 && newCsrf !== oldCsrf)
  check("(a) la página sigue bound", pages.status(id) === "bound")
  const staleStatus = await call(server.port, { path: `${created.path}/status`, headers: { cookie: oldCookie } })
  check("(a) status con la cookie vieja: 409 reopened", staleStatus.status === 409 && JSON.parse(staleStatus.body).error === "reopened", staleStatus)
  const body = JSON.stringify({ fields: { name: "github", secret: SECRET_VALUE } })
  const stale = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: { "content-type": "application/json", cookie: oldCookie, "x-apex-csrf": oldCsrf, origin: `https://${HOST}` }, body })
  check("(a) POST con la cookie vieja: 409 reopened", stale.status === 409 && JSON.parse(stale.body).error === "reopened", stale)
  check("(a) los 409 no cambian el estado ni guardan nada", pages.status(id) === "bound" && pages.take(id) === null)
  const saved = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: { "content-type": "application/json", cookie: newCookie, "x-apex-csrf": newCsrf, origin: `https://${HOST}` }, body })
  check("(a) POST con la cookie nueva: 200 y submitted", saved.status === 200 && pages.status(id) === "submitted", saved.status)
  server.close()
}
{
  // (b) Cada nueva apertura trae un código distinto del anterior; el código viejo ya no es el correcto.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  const firstWord = rightCodeOf(first.body)
  const second = await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=otro` } })
  const secondWord = rightCodeOf(second.body)
  check("(b) el código tras la nueva apertura es distinto del anterior", secondWord !== "" && secondWord !== firstWord, { firstWord, secondWord })
  check("(b) el código anterior no verifica y cuenta como intento (la página sigue bound)", pages.verify(id, firstWord) === false && pages.status(id) === "bound")
  server.close()
}
{
  let previous = ""
  let allDiffer = true
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  for (let i = 0; i < PAGE_MAX_REBINDS; i++) {
    const page = await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=otro-${i}` } })
    const word = rightCodeOf(page.body)
    if (page.status !== 200 || word === "" || word === previous) allDiffer = false
    previous = word
  }
  check("(b) cinco nuevas aperturas seguidas: cada código distinto del anterior", allDiffer)
  server.close()
}
{
  // (e) Todos los códigos que una página muestra a lo largo de sus aperturas son distintos entre sí, no solo de los
  // vecinos. Con 200 páginas, un código que repitiera al de dos aperturas antes saldría con probabilidad alta.
  const time = clock()
  const pages = new CredPages({ now: time.now })
  const server = await listen(pages)
  let repeated = 0
  let allTwoDigits = true
  for (let p = 0; p < 200; p++) {
    const created = pages.create(entrySpec(10_000_000))
    const codes: string[] = [rightCodeOf((await call(server.port, { path: created.path })).body)]
    for (let i = 0; i < PAGE_MAX_REBINDS; i++) codes.push(rightCodeOf((await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=otro-${i}` } })).body))
    if (codes.some((code) => !/^[0-9]{2}$/.test(code))) allTwoDigits = false
    if (new Set(codes).size !== codes.length) repeated++
    time.advance(60_001)
  }
  check("(e) seis códigos de una página (cinco nuevas aperturas) son distintos entre sí, en 200 páginas", repeated === 0 && allTwoDigits, { repeated })
  server.close()
}
{
  // (c) Tras PAGE_MAX_REBINDS nuevas aperturas, la siguiente contesta: 410 y contested.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  await call(server.port, { path: created.path })
  const statuses: number[] = []
  for (let i = 0; i < PAGE_MAX_REBINDS + 1; i++) statuses.push((await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=otro-${i}` } })).status)
  check("(c) cinco nuevas aperturas sirven y la sexta contesta (410)", statuses.slice(0, -1).every((s) => s === 200) && statuses.at(-1) === 410, statuses)
  check("(c) tras la sexta, la página queda contested", pages.status(id) === "contested")
  server.close()
}
{
  // (d) Después de guardar, otro navegador contesta (410) y la página queda contested.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(first.headers["set-cookie"]))?.[1] ?? ""}`
  const csrf = /name="apex-csrf" content="([^"]+)"/.exec(first.body)?.[1] ?? ""
  const body = JSON.stringify({ fields: { name: "github", secret: SECRET_VALUE } })
  const saved = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: { "content-type": "application/json", cookie, "x-apex-csrf": csrf, origin: `https://${HOST}` }, body })
  check("(d) guardar: 200 y submitted", saved.status === 200 && pages.status(id) === "submitted", saved.status)
  const other = await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=otro` } })
  check("(d) tras guardar, otro navegador: 410", other.status === 410, other.status)
  check("(d) tras guardar, la página queda contested", pages.status(id) === "contested")
  server.close()
}

console.log("\n[cabeceras de seguridad]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const headers = page.headers
  check("Cache-Control: no-store", headers["cache-control"] === "no-store")
  check("Referrer-Policy: no-referrer", headers["referrer-policy"] === "no-referrer")
  check("X-Content-Type-Options: nosniff", headers["x-content-type-options"] === "nosniff")
  check("X-Frame-Options: DENY", headers["x-frame-options"] === "DENY")
  const csp = String(headers["content-security-policy"] ?? "")
  check("CSP: default-src 'none', connect-src 'self', frame-ancestors 'none', base-uri 'none', form-action 'none'", ["default-src 'none'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"].every((part) => csp.includes(part)), csp)
  const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1] ?? ""
  check("el script lleva el nonce de la CSP", nonce.length > 0 && page.body.includes(`<script nonce="${nonce}">`))
  check("la página no tiene scripts sin nonce", !/<script(?! nonce=)/.test(page.body))
  check("pageHeaders sin nonce no abre scripts", !String(pageHeaders()["content-security-policy"]).includes("script-src"))
  server.close()
}

console.log("\n[entrada: guardar, código y toma única]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id, secret } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  const csrf = /name="apex-csrf" content="([^"]+)"/.exec(page.body)?.[1] ?? ""
  const right = rightCodeOf(page.body)
  check("el código correcto está en la página y tiene dos dígitos", /^[0-9]{2}$/.test(right), right)
  check("el código correcto no sale en la respuesta de create", !JSON.stringify(created).includes(right))
  check("los campos secretos son contraseñas enmascaradas", /type="password"/.test(page.body) && /autocomplete="off"/.test(page.body) && /spellcheck="false"/.test(page.body))
  const json = { "content-type": "application/json", cookie, "x-apex-csrf": csrf, origin: `https://${HOST}` }
  const body = JSON.stringify({ fields: { name: "github", secret: SECRET_VALUE } })
  const saved = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: json, body })
  check("guardar con cookie, CSRF y Origin: 200", saved.status === 200, saved.status)
  check("guardar: la página pasa a submitted", pages.status(id) === "submitted")
  check("la respuesta de guardar no repite el valor", !saved.body.includes(SECRET_VALUE))
  check("el plugin no ve valores antes de verificar", pages.take(id) === null)
  check("verificar el código correcto", pages.verify(id, right) === true)
  const values = pages.take(id)
  check("tomar: el valor guardado", values?.secret === SECRET_VALUE && values?.name === "github")
  check("tomar otra vez: nada", pages.take(id) === null)
  check("tras tomar: done y sin valores", pages.status(id) === "done")
  server.close()
}

console.log("\n[POST: CSRF, Origin, tipo y tamaño]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  const csrf = /name="apex-csrf" content="([^"]+)"/.exec(page.body)?.[1] ?? ""
  const body = JSON.stringify({ fields: { name: "a", secret: "b" } })
  const base = { "content-type": "application/json", cookie, origin: `https://${HOST}` }
  check("POST sin CSRF: 403", (await call(server.port, { method: "POST", path: `${created.path}/save`, headers: base, body })).status === 403)
  check("POST con Origin ajeno: 403", (await call(server.port, { method: "POST", path: `${created.path}/save`, headers: { ...base, "x-apex-csrf": csrf, origin: "https://evil.example" }, body })).status === 403)
  check("POST sin tipo JSON: 415", (await call(server.port, { method: "POST", path: `${created.path}/save`, headers: { ...base, "content-type": "text/plain", "x-apex-csrf": csrf }, body })).status === 415)
  const noCookie = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: { ...base, cookie: "", "x-apex-csrf": csrf }, body })
  check("POST sin cookie antes de guardar: 409 reopened, sin contest", noCookie.status === 409 && JSON.parse(noCookie.body).error === "reopened" && pages.status(parts(created.path).id) === "bound", noCookie)
  const pagesOk = new CredPages()
  const created2 = pagesOk.create(entrySpec())
  const server2 = await listen(pagesOk)
  const page2 = await call(server2.port, { path: created2.path })
  const cookie2 = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page2.headers["set-cookie"]))?.[1] ?? ""}`
  const csrf2 = /name="apex-csrf" content="([^"]+)"/.exec(page2.body)?.[1] ?? ""
  const ok = { "content-type": "application/json", cookie: cookie2, "x-apex-csrf": csrf2, origin: `https://${HOST}` }
  check("POST con campo desconocido: 400", (await call(server2.port, { method: "POST", path: `${created2.path}/save`, headers: ok, body: JSON.stringify({ fields: { extra: "x" } }) })).status === 400)
  check("POST demasiado grande: 413", (await call(server2.port, { method: "POST", path: `${created2.path}/save`, headers: ok, body: JSON.stringify({ fields: { secret: "x".repeat(20_000) } }) })).status === 413)
  server.close()
  server2.close()
}

console.log("\n[guardar: reglas de campo, 422 sin guardar]")
{
  const pages = new CredPages()
  const fields = [
    { key: "name", title: "Name", secret: false, required: true, value: "github" },
    { key: "secret", title: "Secret", secret: true, required: true, minLength: 6 },
  ]
  const created = pages.create({ ...entrySpec(), fields })
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  const csrf = /name="apex-csrf" content="([^"]+)"/.exec(page.body)?.[1] ?? ""
  const right = rightCodeOf(page.body)
  const json = { "content-type": "application/json", cookie, "x-apex-csrf": csrf, origin: `https://${HOST}` }
  const short = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: json, body: JSON.stringify({ fields: { name: "github", secret: "abcd" } }) })
  const shortBody = JSON.parse(short.body) as { error: string; field: string; message: string }
  check("secreto corto: 422 invalid con el campo", short.status === 422 && shortBody.error === "invalid" && shortBody.field === "secret", short)
  check("el mensaje no repite el valor", shortBody.message === "Secret must be at least 6 characters." && !short.body.includes("abcd"), short.body)
  check("secreto corto: nada guardado y la página sigue bound", pages.status(id) === "bound" && pages.take(id) === null)
  const empty = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: json, body: JSON.stringify({ fields: { name: "", secret: "abcdef" } }) })
  check("nombre vacío (obligatorio): 422 con el campo", empty.status === 422 && JSON.parse(empty.body).field === "name", empty)
  const saved = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: json, body: JSON.stringify({ fields: { name: "github", secret: "abcdef" } }) })
  check("tras el error, un valor válido: 200 y submitted", saved.status === 200 && pages.status(id) === "submitted", saved.status)
  check("verificar y tomar: el valor válido", pages.verify(id, right) === true && pages.take(id)?.secret === "abcdef")
  server.close()
}

console.log("\n[reglas de campo: checkFields y validación de minLength]")
{
  const secret = { key: "s", title: "Secret", secret: true, required: true, minLength: 6 }
  check("checkFields: corto → mensaje con el título y el mínimo", checkFields({ s: "abc" }, [secret])?.message === "Secret must be at least 6 characters.")
  check("checkFields: justo al mínimo pasa", checkFields({ s: "abcdef" }, [secret]) === null)
  check("checkFields: vacío y no obligatorio pasa (un secreto que se deja igual)", checkFields({ s: "" }, [{ ...secret, required: false }]) === null)
  check("parsePageSpec: minLength fuera de 1..512: null", parsePageSpec({ kind: "entry", title: "t", fields: [{ key: "s", title: "S", secret: true, required: true, minLength: 0 }], ttlMs: 5000 }) === null)
  const kind = { key: "k", title: "Kind", secret: false, required: true, oneOf: ["http-bearer", "ssh"] }
  check("checkFields: oneOf fuera de la lista → mensaje con el campo, sin el valor", checkFields({ k: "bogus-type" }, [kind])?.field === "k" && !JSON.stringify(checkFields({ k: "bogus-type" }, [kind])).includes("bogus-type"))
  check("checkFields: oneOf en la lista pasa", checkFields({ k: "ssh" }, [kind]) === null)
  check("checkFields: oneOf vacío y no obligatorio pasa", checkFields({ k: "" }, [{ ...kind, required: false }]) === null)
  check("parsePageSpec: oneOf vacío: null", parsePageSpec({ kind: "entry", title: "t", fields: [{ key: "k", title: "K", secret: false, required: true, oneOf: [] }], ttlMs: 5000 }) === null)
  check("parsePageSpec: más de 32 opciones: null", parsePageSpec({ kind: "entry", title: "t", fields: [{ key: "k", title: "K", secret: false, required: true, oneOf: Array.from({ length: 33 }, (_, i) => `v${i}`) }], ttlMs: 5000 }) === null)
}

console.log("\n[guardar: valores permitidos (oneOf), 422 sin guardar]")
{
  const pages = new CredPages()
  const fields = [
    { key: "kind", title: "Kind", secret: false, required: true, value: "http-bearer", oneOf: ["http-bearer", "ssh"] },
    { key: "secret", title: "Secret", secret: true, required: true, minLength: 6 },
  ]
  const created = pages.create({ ...entrySpec(), fields })
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  const csrf = /name="apex-csrf" content="([^"]+)"/.exec(page.body)?.[1] ?? ""
  const json = { "content-type": "application/json", cookie, "x-apex-csrf": csrf, origin: `https://${HOST}` }
  const bad = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: json, body: JSON.stringify({ fields: { kind: "bogus-type", secret: "abcdef" } }) })
  check("tipo fuera de la lista: 422 con el campo kind, sin el valor", bad.status === 422 && JSON.parse(bad.body).field === "kind" && !bad.body.includes("bogus-type"), bad)
  check("tipo fuera de la lista: nada guardado y la página sigue bound", pages.status(id) === "bound" && pages.take(id) === null)
  const saved = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: json, body: JSON.stringify({ fields: { kind: "ssh", secret: "abcdef" } }) })
  check("tipo permitido tras el error: 200", saved.status === 200 && pages.status(id) === "submitted", saved.status)
  server.close()
}

console.log("\n[límites]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  let last = 0
  for (let i = 0; i < PAGE_MAX_REQUESTS + 2; i++) last = (await call(server.port, { path: `${created.path}/data`, headers: { cookie } })).status
  check("20 peticiones por página: después, 429", last === 429, last)
  server.close()
}
{
  // Listener: 30 peticiones por minuto sin la cookie vigente (todas cuentan); la 31.ª recibe 429. El minuto siguiente vuelve a servir.
  const time = clock()
  const pages = new CredPages({ now: time.now })
  const created = pages.create(entrySpec(10_000_000))
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const statuses: number[] = [page.status]
  for (let i = 0; i < PAGE_LISTENER_PER_MINUTE; i++) statuses.push((await call(server.port, { path: `${created.path}/status` })).status)
  check("listener: la petición 31 de un minuto (sin cookie) es 429", statuses.at(-1) === 429 && statuses[0] === 200 && statuses.slice(1, -1).every((s) => s === 409), statuses)
  time.advance(60_001)
  check("listener: el minuto siguiente vuelve a servir", (await call(server.port, { path: `${created.path}/status` })).status === 409)
  server.close()
}
{
  // Sondeo propio: con la cookie vigente, `status` tiene su cupo (PAGE_STATUS_PER_MINUTE); el resto no cuenta en el listener.
  const time = clock()
  const pages = new CredPages({ now: time.now })
  const created = pages.create(showSpec(10_000_000))
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  const polls: number[] = []
  for (let i = 0; i < PAGE_STATUS_PER_MINUTE; i++) polls.push((await call(server.port, { path: `${created.path}/status`, headers: { cookie } })).status)
  check("sondeo propio: los primeros PAGE_STATUS_PER_MINUTE pasan", polls.every((s) => s === 200), polls)
  const over = (await call(server.port, { path: `${created.path}/status`, headers: { cookie } })).status
  check("sondeo propio: el siguiente del minuto es 429", over === 429, over)
  const dataWhileBusy = (await call(server.port, { path: `${created.path}/data`, headers: { cookie } })).status
  check("sondeo propio agotado: /data no contesta 429 (410, aún sin entrega)", dataWhileBusy === 410, dataWhileBusy)
  time.advance(60_001)
  check("sondeo propio: el minuto siguiente vuelve a servir", (await call(server.port, { path: `${created.path}/status`, headers: { cookie } })).status === 200)
  server.close()
}
{
  // Un atacante con el enlace, sin cookie, agota el listener; la página viva sigue sondeando y pide sus datos.
  const pages = new CredPages()
  const created = pages.create(showSpec(10_000_000))
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  const right = rightCodeOf(page.body)
  const flood: number[] = []
  for (let i = 0; i < PAGE_LISTENER_PER_MINUTE + 5; i++) flood.push((await call(server.port, { path: `${created.path}/status` })).status)
  check("atacante sin cookie: el listener contesta 429", flood.includes(429), flood)
  let polled = 0
  for (let i = 0; i < 10; i++) if ((await call(server.port, { path: `${created.path}/status`, headers: { cookie } })).status === 200) polled++
  check("con el listener agotado, los sondeos propios siguen (200)", polled === 10, polled)
  pages.verify(id, right)
  pages.deliver(id, [{ name: "github", field: "password", value: SECRET_VALUE }])
  const data = await call(server.port, { path: `${created.path}/data`, headers: { cookie } })
  check("bound status polls no hacen /data 429: los datos salen", data.status === 200 && data.body.includes(SECRET_VALUE), data.status)
  server.close()
}
{
  // Las peticiones sin la cookie vigente no gastan el cupo de la página: la página conserva sus 20.
  const pages = new CredPages()
  const created = pages.create(entrySpec(10_000_000))
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  const strangers: number[] = []
  for (let i = 0; i < PAGE_LISTENER_PER_MINUTE - 1; i++) strangers.push((await call(server.port, { path: `${created.path}/data` })).status)
  check("sin cookie vigente: 409 y ningún 429 (el listener aún cabe)", strangers.every((s) => s === 409), strangers)
  const own = (await call(server.port, { path: `${created.path}/data`, headers: { cookie } })).status
  check("tras esas peticiones, la página propia no está en 429", own === 410, own)
  server.close()
}

{
  // Los 404 (escáner) tienen su propio cupo: no bloquean una página viva.
  const pages = new CredPages()
  const created = pages.create(entrySpec(10_000_000))
  const server = await listen(pages)
  let last = 0
  for (let i = 0; i < PAGE_MISSES_PER_MINUTE + 1; i++) last = (await call(server.port, { path: "/nada" })).status
  check("404: el cupo propio se agota con 429", last === 429, last)
  check("404: una página viva sigue sirviendo", (await call(server.port, { path: created.path })).status === 200)
  server.close()
}

console.log("\n[código erróneo: hasta tres intentos]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const right = rightCodeOf(page.body)
  const wrong = wrongCodeFor(right)
  check("el código de la página tiene dos dígitos", /^[0-9]{2}$/.test(right), right)
  check("el límite de intentos son tres", PAGE_MAX_CODE_TRIES === 3)
  check("un código erróneo no verifica y no mata la página", pages.verify(id, wrong) === false && pages.status(id) === "bound")
  check("el segundo fallo tampoco la mata", pages.verify(id, wrong) === false && pages.status(id) === "bound")
  check("el tercer fallo mata la página", pages.verify(id, wrong) === false && pages.status(id) === "killed")
  check("después, ni el código correcto sirve", pages.verify(id, right) === false)
  check("después no se toma nada", pages.take(id) === null)
  server.close()
}
{
  // Dos fallos y luego el correcto: la página sigue viva y verifica.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const right = rightCodeOf(page.body)
  const wrong = wrongCodeFor(right)
  pages.verify(id, wrong)
  pages.verify(id, wrong)
  check("dos fallos y luego el correcto verifica", pages.verify(id, right) === true && pages.status(id) === "verified")
  server.close()
}
{
  // Sin bind (nadie abrió la página), verify falla sin matar: no hay nada que matar todavía.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  check("verify antes de abrir la página: falla", pages.verify(parts(created.path).id, "alpha") === false)
}

console.log("\n[guardar: la página cambia mientras llega el cuerpo]")
{
  // (f) Otra apertura liga la página mientras el cuerpo llega: el guardado se rechaza (409) y no deja valores.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(first.headers["set-cookie"]))?.[1] ?? ""}`
  const csrf = /name="apex-csrf" content="([^"]+)"/.exec(first.body)?.[1] ?? ""
  const headers = { "content-type": "application/json", cookie, "x-apex-csrf": csrf, origin: `https://${HOST}` }
  const body = JSON.stringify({ fields: { name: "github", secret: SECRET_VALUE } })
  let rebound = ""
  const saved = await slowSave(server, `${created.path}/save`, headers, body, async () => {
    rebound = (await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=otro` } })).body
  })
  check("(f) guardar con la página religada durante la lectura: 409 reopened", saved.status === 409 && JSON.parse(saved.body).error === "reopened", saved)
  const current = rightCodeOf(rebound)
  check("(f) ese guardado no deja valores ni cambia el estado", pages.status(id) === "bound" && pages.verify(id, current) === true && pages.take(id) === null, { state: pages.status(id) })
  server.close()
}
{
  // (g) La página se corta (tres códigos erróneos) mientras llega el cuerpo: el guardado contesta 410 y no la revive.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(first.headers["set-cookie"]))?.[1] ?? ""}`
  const csrf = /name="apex-csrf" content="([^"]+)"/.exec(first.body)?.[1] ?? ""
  const right = rightCodeOf(first.body)
  const headers = { "content-type": "application/json", cookie, "x-apex-csrf": csrf, origin: `https://${HOST}` }
  const body = JSON.stringify({ fields: { name: "github", secret: SECRET_VALUE } })
  const saved = await slowSave(server, `${created.path}/save`, headers, body, async () => {
    for (let i = 0; i < PAGE_MAX_CODE_TRIES; i++) pages.verify(id, wrongCodeFor(right))
  })
  check("(g) guardar con la página muerta durante la lectura: 410", saved.status === 410, saved.status)
  check("(g) la página queda killed, no submitted", pages.status(id) === "killed")
  server.close()
}

console.log("\n[show: entrega y una sola lectura]")
{
  const pages = new CredPages()
  const created = pages.create(showSpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  const right = rightCodeOf(page.body)
  check("show: la página no trae valores", !page.body.includes(SECRET_VALUE))
  check("show: sin entrega, los datos no salen", (await call(server.port, { path: `${created.path}/data`, headers: { cookie } })).status === 410)
  const waiting = await call(server.port, { path: `${created.path}/status`, headers: { cookie } })
  check("show: el estado mientras espera el código", JSON.parse(waiting.body).state === "bound", waiting.body)
  check("show: el código correcto verifica", pages.verify(id, right) === true)
  check("show: entregar los valores", pages.deliver(id, [{ name: "github", field: "password", value: SECRET_VALUE }]) === true)
  const delivered = await call(server.port, { path: `${created.path}/status`, headers: { cookie } })
  check("show: estado delivered", JSON.parse(delivered.body).state === "delivered")
  const data = await call(server.port, { path: `${created.path}/data`, headers: { cookie } })
  check("show: los datos salen una vez", data.status === 200 && data.body.includes(SECRET_VALUE))
  check("show: la respuesta borra el sitio (Clear-Site-Data)", String(data.headers["clear-site-data"] ?? "").includes("storage"))
  const again = await call(server.port, { path: `${created.path}/data`, headers: { cookie } })
  check("show: la segunda lectura no da nada (página terminal: 404)", again.status === 404 && !again.body.includes(SECRET_VALUE))
  check("show: la página queda done", pages.status(id) === "done")
  server.close()
}

console.log("\n[páginas terminales, precarga y cabeceras nuevas]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const prefetch = await call(server.port, { path: created.path, headers: { "sec-purpose": "prefetch" } })
  check("precarga: no sirve la página", prefetch.status === 404)
  check("precarga: no liga la página", pages.status(id) === "open")
  const prefetchOld = await call(server.port, { path: created.path, headers: { purpose: "prefetch" } })
  check("precarga (Purpose): tampoco liga", prefetchOld.status === 404 && pages.status(id) === "open")
  const real = await call(server.port, { path: created.path })
  check("la apertura real sí liga", real.status === 200 && pages.status(id) === "bound")
  check("HSTS y COOP en la respuesta", String(real.headers["strict-transport-security"] ?? "").startsWith("max-age=") && real.headers["cross-origin-opener-policy"] === "same-origin")
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(real.headers["set-cookie"]))?.[1] ?? ""}`
  const realCode = rightCodeOf(real.body)
  for (let i = 0; i < PAGE_MAX_CODE_TRIES; i++) pages.verify(id, wrongCodeFor(realCode))
  check("tres códigos erróneos matan la página", pages.status(id) === "killed")
  const dead = await call(server.port, { path: created.path, headers: { cookie } })
  check("página terminal: 404 aunque el secreto y la cookie sean los buenos", dead.status === 404)
  server.close()
}
{
  // El secreto en ceros de una página terminal nunca coincide: ni con 43 «A».
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const opened = await call(server.port, { path: created.path })
  const realCode = rightCodeOf(opened.body)
  for (let i = 0; i < PAGE_MAX_CODE_TRIES; i++) pages.verify(id, wrongCodeFor(realCode))
  const zeros = await call(server.port, { path: `/c/${id}.${Buffer.alloc(32).toString("base64url")}` })
  check("secreto en ceros no abre una página terminal", zeros.status === 404)
  server.close()
}

console.log("\n[rutas de control /v1/credpages]")
{
  const pages = new CredPages()
  const log: string[] = []
  let hostname: string | null = null
  let connected = true
  let routeSeq = 0
  const env = {
    hostname: async () => hostname,
    pickRoute: () => `route${++routeSeq}`,
    sync: async () => {
      log.push(`sync:${pages.routes().join(",")}`)
    },
    connected: () => connected,
  }
  const spec = { kind: "entry", title: "Add credential: ctl", labels: [], fields: FIELDS, showSeconds: 60, ttlMs: 60_000 }
  const none = await credPagesRoute(pages, env, "POST", "/v1/credpages", spec)
  check("sin hostname: create responde no-tunnel y no crea nada", none.status === 200 && (none.body as { status: string }).status === "no-tunnel" && pages.count() === 0 && log.length === 0, none)
  const invalid = await credPagesRoute(pages, env, "POST", "/v1/credpages", { kind: "reveal" })
  check("cuerpo inválido: 400", invalid.status === 400)

  hostname = "dev.tunnel.example"
  connected = false
  const offline = await credPagesRoute(pages, env, "POST", "/v1/credpages", spec)
  check("hostname pero sin conexión: no-tunnel y la página no queda viva", (offline.body as { status: string }).status === "no-tunnel" && pages.count() === 0 && pages.routes().length === 0, offline)

  connected = true
  const made = await credPagesRoute(pages, env, "POST", "/v1/credpages", spec)
  const body = made.body as { status: string; id: string; url: string }
  check("create: 201 con ID y URL https del túnel", made.status === 201 && body.status === "ok" && body.url.startsWith("https://route2.dev.tunnel.example/c/"), made)
  check("create: la ruta entra en la tabla y el túnel se sincroniza", pages.routes().includes("route2") && log.at(-1)?.includes("route2") === true, log)
  check("create: la respuesta solo trae estado, ID y URL", Object.keys(made.body as object).sort().join(",") === "id,status,url", made.body)
  const status0 = await credPagesRoute(pages, env, "GET", `/v1/credpages/${body.id}`, {})
  check("status: open", (status0.body as { state: string }).state === "open")
  const early = await credPagesRoute(pages, env, "POST", `/v1/credpages/${body.id}/verify`, { code: "alpha" })
  check("verify antes de abrir la página: ok=false", (early.body as { ok: boolean }).ok === false)
  // Una página nueva, esta vez abierta por un navegador, para recorrer verify/take.
  const second = await credPagesRoute(pages, env, "POST", "/v1/credpages", spec)
  const id2 = (second.body as { id: string }).id
  const route2 = pages.routes().at(-1) ?? ""
  const server = await listen(pages)
  const path2 = new URL((second.body as { url: string }).url).pathname
  const opened = await call(server.port, { path: path2, host: `${route2}.dev.tunnel.example` })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(opened.headers["set-cookie"]))?.[1] ?? ""}`
  const csrf = /name="apex-csrf" content="([^"]+)"/.exec(opened.body)?.[1] ?? ""
  const right = rightCodeOf(opened.body)
  await call(server.port, { method: "POST", path: `${path2}/save`, host: `${route2}.dev.tunnel.example`, headers: { "content-type": "application/json", cookie, "x-apex-csrf": csrf, origin: `https://${route2}.dev.tunnel.example` }, body: JSON.stringify({ fields: { name: "ctl", secret: SECRET_VALUE } }) })
  const wrong = await credPagesRoute(pages, env, "POST", `/v1/credpages/${id2}/take`, {})
  check("take sin verificar: sin valores", (wrong.body as { values: unknown }).values === null)
  const okWord = await credPagesRoute(pages, env, "POST", `/v1/credpages/${id2}/verify`, { code: right })
  check("verify: el código correcto", (okWord.body as { ok: boolean }).ok === true)
  const taken = await credPagesRoute(pages, env, "POST", `/v1/credpages/${id2}/take`, {})
  check("take: los valores, una sola vez", (taken.body as { values: Record<string, string> }).values?.secret === SECRET_VALUE)
  const again = await credPagesRoute(pages, env, "POST", `/v1/credpages/${id2}/take`, {})
  check("take otra vez: nada", (again.body as { values: unknown }).values === null)
  server.close()

  // Show: deliver, y un cuerpo roto se rechaza.
  const shown = await credPagesRoute(pages, env, "POST", "/v1/credpages", { ...spec, kind: "show", fields: [], labels: ["a · b"] })
  const showID = (shown.body as { id: string }).id
  const badItems = await credPagesRoute(pages, env, "POST", `/v1/credpages/${showID}/deliver`, { items: [{ name: 1 }] })
  check("deliver con items inválidos: 400", badItems.status === 400)
  const early2 = await credPagesRoute(pages, env, "POST", `/v1/credpages/${showID}/deliver`, { items: [{ name: "a", field: "b", value: "c" }] })
  check("deliver antes de verificar: ok=false", (early2.body as { ok: boolean }).ok === false)

  // Close: la ruta sale de la tabla y el túnel se sincroniza.
  const routesBefore = pages.routes().length
  log.length = 0
  const closed = await credPagesRoute(pages, env, "POST", `/v1/credpages/${showID}/close`, {})
  check("close: la página y su ruta salen de la tabla", (closed.body as { closed: boolean }).closed === true && pages.routes().length === routesBefore - 1)
  check("close: el túnel se sincroniza sin la ruta", log.length === 1 && !log[0]!.includes(`route${routeSeq}`), log)
  const gone = await credPagesRoute(pages, env, "GET", `/v1/credpages/${showID}`, {})
  check("status de una página cerrada: null", (gone.body as { state: unknown }).state === null)
  const unknown = await credPagesRoute(pages, env, "GET", "/v1/other", {})
  check("ruta desconocida: 404", unknown.status === 404)
}

console.log("\n[cierre y borrado]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  check("cerrar: existe", pages.close(id) === true)
  check("cerrar: ya no existe", pages.status(id) === null && pages.count() === 0 && pages.routes().length === 0)
  check("cerrar dos veces: nada", pages.close(id) === false)
}
{
  const pages = new CredPages()
  pages.create(entrySpec())
  pages.create(showSpec())
  pages.closeAll()
  check("closeAll deja cero páginas", pages.count() === 0)
}

console.log("\n[nada persiste; el código correcto no sale del daemon]")
{
  const source = await Bun.file(`${APEX}/daemon/cred-pages.ts`).text()
  check("el módulo no toca el disco (sin node:fs)", !/from "node:fs"|require\("fs"\)/.test(source))
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  check("create solo devuelve ID, ruta y viewID", Object.keys(created).sort().join(",") === "id,path,viewID")
}

console.log("\n[validación del cuerpo de create]")
{
  check("una página válida", parsePageSpec({ kind: "entry", title: "t", labels: [], fields: [{ key: "k", title: "T", secret: true, required: true }], showSeconds: 60, ttlMs: 5000 }) !== null)
  check("kind desconocido: null", parsePageSpec({ kind: "reveal", title: "t", ttlMs: 5000 }) === null)
  check("título vacío: null", parsePageSpec({ kind: "entry", title: "", ttlMs: 5000 }) === null)
  check("un valor prellenado en un secreto: null", parsePageSpec({ kind: "entry", title: "t", fields: [{ key: "s", title: "S", secret: true, required: true, value: "x" }], ttlMs: 5000 }) === null)
  check("el guardado solo acepta campos conocidos", parseSave(JSON.stringify({ fields: { k: "v" } }), [{ key: "k", title: "K", secret: true, required: true }])?.k === "v")
  check("el guardado rechaza campos ajenos", parseSave(JSON.stringify({ fields: { x: "v" } }), [{ key: "k", title: "K", secret: true, required: true }]) === null)
  check("el guardado rechaza JSON roto", parseSave("{", []) === null)
}

console.log("\n[HTML]")
{
  const html = renderPage(
    { kind: "entry", title: "<script>x</script>", code: "48", labels: [], fields: [{ key: "k", title: "Key", secret: true, required: true }], csrf: "tok", showSeconds: 60 },
    "nonce1",
  )
  check("los títulos se escapan", !html.includes("<script>x</script>") && html.includes("&lt;script&gt;"))
  check("el código va en grande", html.includes('<p class="code" id="code">48</p>'))
  check("la página pide escribir el código en la app", html.includes("Type this code in the OpenCode app, after you save:"))
  check("el script avisa de una página reabierta (409)", html.includes("This page was opened again. Use the page you opened last."))
  const reopenedBody = html.slice(html.indexOf("function reopened()"), html.indexOf('if (kind === "entry")'))
  check("una pestaña reabierta (409) vacía su código", reopenedBody.includes("hideCode()") && html.includes('document.getElementById("code").textContent = ""'), reopenedBody)
  check("el guardado en 409 usa reopened() (vacía el código)", html.includes("if (res.status === 409) reopened();"))
  check("la página de entrada también sondea status (una pestaña reabierta se entera)", html.includes('fetch(base + "/status"') && html.includes("setInterval(function"))
  check("un 429 del sondeo no cierra la página", /res\.status === 429\) return;/.test(html))
  const pagePoll = html.slice(html.indexOf("poller = setInterval"))
  check("el sondeo acepta submitted (entrada guardada) y no cierra la página", pagePoll.includes('body.state !== "submitted"'))
}

console.log("\n[desplegable oneOf]")
{
  const kinds = ["api-key", "password", "oauth-token"]
  const html = renderPage(
    {
      kind: "entry",
      title: "t",
      code: "48",
      labels: [],
      fields: [{ key: "kind", title: "Kind", secret: false, required: true, value: "password", oneOf: kinds }],
      csrf: "tok",
      showSeconds: 60,
    },
    "nonce2",
  )
  const select = /<select [^>]*data-field="kind"[^>]*>([\s\S]*?)<\/select>/.exec(html)
  const options = [...(select?.[1] ?? "").matchAll(/<option value="([^"]*)"( selected)?>/g)]
  check("oneOf: un select con todas las opciones", select !== null && options.map((o) => o[1]).join(",") === kinds.join(","), options.map((o) => o[1]))
  check("oneOf: el valor por defecto va seleccionado", options.filter((o) => o[2] !== undefined).map((o) => o[1]).join(",") === "password", options.map((o) => o[0]))
  check("oneOf: no hay input para el campo", !/<input[^>]*data-field="kind"/.test(html))

  const hostile = renderPage(
    {
      kind: "entry",
      title: "t",
      code: "48",
      labels: [],
      fields: [{ key: "kind", title: "Kind", secret: false, required: false, oneOf: ["<script>alert(1)</script>"] }],
      csrf: "tok",
      showSeconds: 60,
    },
    "nonce3",
  )
  check("oneOf: una opción con <script> se escapa", !hostile.includes("<script>alert(1)</script>") && hostile.includes('<option value="&lt;script&gt;alert(1)&lt;/script&gt;">'))
}


console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

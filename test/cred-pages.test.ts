/**
 * Páginas de un solo uso de credenciales (daemon/cred-pages.ts): formato del secreto, caducidad, ligadura
 * de la primera GET y cookie, segundo navegador (410 y contested), cabeceras, CSRF y Origin, código de dos
 * dígitos (3 intentos, el último mata la página), toma única, entrega de un show y borrado. Listener real en
 * 127.0.0.1; el host (`<ruta>.<túnel>`) va en la cabecera Host.
 * Ejecutar: bun test/cred-pages.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createServer, request: httpRequest } = await import("node:http")
const { CredPages, credPagesRoute, parsePageSpec, parseSave, checkFields, renderPage, pageHeaders, PAGE_COOKIE, PAGE_MAX_CODE_TRIES, PAGE_MAX_REQUESTS, PAGE_LISTENER_PER_MINUTE, PAGE_STATUS_PER_MINUTE, PAGE_MISSES_PER_MINUTE } = await import(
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
  return new Promise((resolve) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, method: options.method ?? "GET", path: options.path, headers: { host: options.host ?? HOST, ...(options.headers ?? {}) } },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers as Reply["headers"], body: Buffer.concat(chunks).toString("utf8") }))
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

/** Arranca un listener con `pages` y devuelve su puerto, el cierre y cuántas peticiones llegaron. */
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

/**
 * POST con el cuerpo en dos trozos. Cuando el servidor ya recibió la petición, corre `during` (la página cambia con el
 * cuerpo a medio leer); luego llega el resto.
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

/** Partes de la ruta `/c/<id>.<secreto>` que devuelve create. */
function parts(path: string): { id: string; secret: string } {
  const [id = "", secret = ""] = path.replace(/^\/c\//, "").split(".")
  return { id, secret }
}

/** La cookie de la ligadura, de la cabecera Set-Cookie de la primera GET. */
function cookieOf(reply: Reply): string {
  const header = String(reply.headers["set-cookie"] ?? "")
  return new RegExp(`${PAGE_COOKIE}=([^;]+)`).exec(header)?.[1] ?? ""
}

/** El CSRF de la página (meta apex-csrf). */
function csrfOf(html: string): string {
  return /<meta name="apex-csrf" content="([^"]+)">/.exec(html)?.[1] ?? ""
}

/** Un código de dos dígitos distinto del correcto. */
function wrongCodeFor(right: string): string {
  return right === "00" ? "01" : "00"
}

/** POST de «Guardar» o «Mostrar» con la cookie, el CSRF y el Origin de la página. */
function save(port: number, path: string, cookie: string, csrf: string, body: unknown): Promise<Reply> {
  return call(port, {
    method: "POST",
    path: `${path}/save`,
    headers: { "content-type": "application/json", origin: `https://${HOST}`, "x-apex-csrf": csrf, cookie: `${PAGE_COOKIE}=${cookie}` },
    body: JSON.stringify(body),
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

console.log("\n[código de dos dígitos: solo en la creación]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  check("el código son dos dígitos", /^[0-9]{2}$/.test(created.code), created.code)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  check("la página no contiene el código (ni como valor ni como texto)", !page.body.includes(`>${created.code}<`) && !page.body.includes(`value="${created.code}"`) && !/<p class="code"/.test(page.body))
  check("la página pide el código (campo id=code)", page.body.includes('id="code"'))
  server.close()
}

console.log("\n[ligadura: primera GET, cookie y segundo navegador]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  check("la primera GET sirve la página", first.status === 200 && first.body.includes("<!doctype html>"), first.status)
  const setCookie = String(first.headers["set-cookie"] ?? "")
  check("la cookie es __Host-, Secure, HttpOnly, SameSite=Strict, Path=/", setCookie.startsWith(`${PAGE_COOKIE}=`) && /Secure/.test(setCookie) && /HttpOnly/.test(setCookie) && /SameSite=Strict/.test(setCookie) && /Path=\//.test(setCookie), setCookie)
  check("el estado pasa a bound", pages.status(parts(created.path).id) === "bound")
  const again = await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=${cookieOf(first)}` } })
  check("el mismo navegador puede recargar", again.status === 200, again.status)
  const other = await call(server.port, { path: created.path })
  check("otro navegador (sin cookie): 410 y la página pasa a contested", other.status === 410 && pages.status(parts(created.path).id) === "contested", other.status)
  const stale = await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=${cookieOf(first)}` } })
  check("después de contested nada sale (410, incluso con la cookie)", stale.status === 410 || stale.status === 404, stale.status)
  server.close()
}
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  const prefetch = await call(server.port, { path: created.path, headers: { purpose: "prefetch" } })
  check("una precarga no liga la página (404)", prefetch.status === 404 && pages.status(parts(created.path).id) === "open")
  const early = await call(server.port, { path: `${created.path}/status` })
  check("antes de la primera GET, status es 404", early.status === 404)
  server.close()
}

console.log("\n[entrada: código, tres intentos y toma al guardar]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  const cookie = cookieOf(first)
  const csrf = csrfOf(first.body)
  const wrong = wrongCodeFor(created.code)
  const bad1 = await save(server.port, created.path, cookie, csrf, { code: wrong, fields: { name: "github", secret: "abcdef" } })
  check("código mal escrito: 403 con los intentos que quedan", bad1.status === 403 && JSON.parse(bad1.body).remaining === PAGE_MAX_CODE_TRIES - 1, bad1)
  check("un fallo no mata la página", pages.status(id) === "bound")
  const bad2 = await save(server.port, created.path, cookie, csrf, { code: wrong, fields: { name: "github", secret: "abcdef" } })
  check("segundo fallo: sigue bound", bad2.status === 403 && pages.status(id) === "bound")
  const bad3 = await save(server.port, created.path, cookie, csrf, { code: wrong, fields: { name: "github", secret: "abcdef" } })
  check("el tercer fallo mata la página (410, killed)", bad3.status === 410 && pages.status(id) === "killed", bad3.status)
  check("después ni el código correcto sirve (terminal: no 200)", (await save(server.port, created.path, cookie, csrf, { code: created.code, fields: {} })).status !== 200)
  server.close()
}
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  const cookie = cookieOf(first)
  const csrf = csrfOf(first.body)
  const wrong = wrongCodeFor(created.code)
  await save(server.port, created.path, cookie, csrf, { code: wrong, fields: {} })
  await save(server.port, created.path, cookie, csrf, { code: wrong, fields: {} })
  const right = await save(server.port, created.path, cookie, csrf, { code: created.code, fields: { name: "github", secret: SECRET_VALUE } })
  check("dos fallos y luego el correcto: 200 y submitted", right.status === 200 && pages.status(id) === "submitted", right.status)
  check("take devuelve los valores una vez", pages.take(id)?.secret === SECRET_VALUE && pages.take(id) === null)
  check("después de tomar, la página está done", pages.status(id) === "done")
  server.close()
}
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  const cookie = cookieOf(first)
  const csrf = csrfOf(first.body)
  const missing = await save(server.port, created.path, cookie, csrf, { code: created.code, fields: { name: "github" } })
  check("campo obligatorio vacío: 422, la página sigue bound (sin contar como código malo)", missing.status === 422 && pages.status(parts(created.path).id) === "bound", missing.status)
  const origin = await call(server.port, {
    method: "POST",
    path: `${created.path}/save`,
    headers: { "content-type": "application/json", origin: "https://evil.example", "x-apex-csrf": csrf, cookie: `${PAGE_COOKIE}=${cookie}` },
    body: JSON.stringify({ code: created.code, fields: {} }),
  })
  check("Origin distinto: 403", origin.status === 403)
  server.close()
}

console.log("\n[mostrar: código, entrega y una sola lectura]")
{
  const pages = new CredPages()
  const created = pages.create(showSpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  const cookie = cookieOf(first)
  const csrf = csrfOf(first.body)
  const data = await call(server.port, { path: `${created.path}/data`, headers: { cookie: `${PAGE_COOKIE}=${cookie}` } })
  check("sin entrega, /data es 410", data.status === 410)
  const wrong = await save(server.port, created.path, cookie, csrf, { code: wrongCodeFor(created.code) })
  check("show: código mal escrito 403", wrong.status === 403 && pages.status(id) === "bound")
  const right = await save(server.port, created.path, cookie, csrf, { code: created.code })
  check("show: código correcto verifica (verified)", right.status === 200 && pages.status(id) === "verified", right.status)
  check("show: entregar los valores", pages.deliver(id, [{ name: "github", field: "password", value: SECRET_VALUE }]) === true && pages.status(id) === "delivered")
  const got = await call(server.port, { path: `${created.path}/data`, headers: { cookie: `${PAGE_COOKIE}=${cookie}` } })
  check("show: /data entrega los valores una vez", got.status === 200 && got.body.includes(SECRET_VALUE) && pages.status(id) === "done", got.status)
  const again = await call(server.port, { path: `${created.path}/data`, headers: { cookie: `${PAGE_COOKIE}=${cookie}` } })
  check("show: la segunda lectura no sale (terminal)", again.status !== 200 && !again.body.includes(SECRET_VALUE))
  server.close()
}
{
  const pages = new CredPages()
  const created = pages.create(showSpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  const cookie = cookieOf(first)
  const csrf = csrfOf(first.body)
  for (let i = 0; i < PAGE_MAX_CODE_TRIES; i++) await save(server.port, created.path, cookie, csrf, { code: wrongCodeFor(created.code) })
  check("show: tres códigos malos cancelan (killed)", pages.status(id) === "killed")
  server.close()
}

console.log("\n[guardar sin ligadura y lecturas tras cerrar]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const noCookie = await save(server.port, created.path, "x", "x", { code: created.code, fields: {} })
  check("guardar antes de la primera GET: 404, nada cambia", noCookie.status === 404 && pages.status(id) === "open")
  pages.close(id)
  check("close: la página ya no existe", pages.status(id) === null)
  const after = await call(server.port, { path: created.path })
  check("cerrada: 404", after.status === 404)
  server.close()
}

console.log("\n[reglas de campo y análisis]")
{
  const fields = [
    { key: "name", title: "Name", secret: false, required: true },
    { key: "secret", title: "Secret", secret: true, required: true, minLength: 6 },
  ]
  check("parseSave: código y campos", JSON.stringify(parseSave(JSON.stringify({ code: "47", fields: { name: "a", secret: "b" } }), fields)) === JSON.stringify({ code: "47", fields: { name: "a", secret: "b" } }))
  check("parseSave: código de una cifra es inválido", parseSave(JSON.stringify({ code: "4", fields: { name: "a", secret: "b" } }), fields) === null)
  check("parseSave: campo desconocido es inválido", parseSave(JSON.stringify({ code: "47", fields: { other: "a" } }), fields) === null)
  check("checkFields: minLength", checkFields({ name: "a", secret: "123" }, fields)?.field === "secret")
  check("checkFields: obligatorio vacío", checkFields({ name: "", secret: "123456" }, fields)?.field === "name")
  check("parsePageSpec: entrada válida", parsePageSpec({ kind: "entry", title: "Add", labels: [], fields: [], ttlMs: 600_000 }) !== null)
  check("parsePageSpec: tipo desconocido es inválido", parsePageSpec({ kind: "page", title: "x", labels: [], fields: [], ttlMs: 1000 }) === null)
}

console.log("\n[cabeceras y HTML]")
{
  const headers = pageHeaders("nonce1")
  check("cabeceras de seguridad", headers["cache-control"] === "no-store" && /frame-ancestors 'none'/.test(headers["content-security-policy"] ?? ""))
  const html = renderPage({ kind: "entry", title: "Add credential: github", labels: [], fields: FIELDS, csrf: "c", showSeconds: 60 }, "nonce1")
  check("la página del formulario tiene el campo del código", html.includes('id="code"') && html.includes('maxlength="2"'))
  check("los campos secretos son contraseñas enmascaradas", /type="password"/.test(html) && /autocomplete="off"/.test(html))
}

console.log("\n[rutas de control: /v1/credpages]")
{
  const pages = new CredPages()
  const env = { hostname: async () => "tunnel.example", pickRoute: () => ROUTE, sync: async () => undefined, connected: () => true }
  const created = (await credPagesRoute(pages, env, "POST", "/v1/credpages", { ...entrySpec(), kind: "entry" })) as { status: number; body: { id: string; url: string; code: string } }
  check("create: 201 con id, url y código", created.status === 201 && /^[0-9]{2}$/.test(created.body.code) && created.body.url.startsWith(`https://${ROUTE}.tunnel.example/c/`), created.body)
  const id = created.body.id
  const state = (await credPagesRoute(pages, env, "GET", `/v1/credpages/${id}`, {})) as { body: { state: string } }
  check("status: open", state.body.state === "open")
  const noTunnel = await credPagesRoute(pages, { ...env, hostname: async () => null }, "POST", "/v1/credpages", { ...entrySpec() })
  check("sin túnel: no-tunnel y no crea página", (noTunnel.body as { status: string }).status === "no-tunnel" && pages.count() === 1)
  const badRoute = await credPagesRoute(pages, env, "POST", "/v1/credpages", { kind: "page" })
  check("spec inválida: 400", badRoute.status === 400)
  const close = (await credPagesRoute(pages, env, "POST", `/v1/credpages/${id}/close`, {})) as { body: { closed: boolean } }
  check("close: cierra la página", close.body.closed === true && pages.count() === 0)
}

console.log("\n[404 iguales: secreto, host, id y ruta ajenos]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const wrong = await call(server.port, { path: `/c/${id}.${"A".repeat(43)}` })
  const wrongHost = await call(server.port, { path: created.path, host: `other.${HOST}` })
  const unknown = await call(server.port, { path: "/c/nopagenopage1234.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" })
  const other = await call(server.port, { path: "/" })
  check("secreto, host, id y ruta ajenos: todos 404", [wrong, wrongHost, unknown, other].every((r) => r.status === 404))
  check("los 404 son idénticos (mismo cuerpo)", [wrong, wrongHost, unknown, other].every((r) => r.body === wrong.body))
  server.close()
}

console.log("\n[cabeceras de seguridad y script]")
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
  check("HSTS presente", String(headers["strict-transport-security"] ?? "").startsWith("max-age="))
  check("COOP same-origin", headers["cross-origin-opener-policy"] === "same-origin")
  const csp = String(headers["content-security-policy"] ?? "")
  check("CSP: cada parte", ["default-src 'none'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"].every((part) => csp.includes(part)), csp)
  const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1] ?? ""
  check("el script lleva el nonce de la CSP", nonce.length > 0 && page.body.includes(`<script nonce="${nonce}">`))
  check("la página no tiene scripts sin nonce", !/<script(?! nonce=)/.test(page.body))
  check("pageHeaders sin nonce no abre scripts", !String(pageHeaders()["content-security-policy"]).includes("script-src"))
  server.close()
}

console.log("\n[CSRF, cookie tras la ligadura y páginas terminales]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = cookieOf(page)
  const csrf = csrfOf(page.body)
  const body = JSON.stringify({ code: created.code, fields: { name: "github", secret: SECRET_VALUE } })
  const noCsrf = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: { "content-type": "application/json", cookie: `${PAGE_COOKIE}=${cookie}`, origin: `https://${HOST}` }, body })
  check("POST sin token CSRF: 403", noCsrf.status === 403, noCsrf.status)
  check("POST sin token CSRF no cambia la página", pages.status(id) === "bound")
  server.close()
}
{
  // Tras la ligadura, cualquier llamada sin la cookie (o con otra) es otro navegador: 410 y contested.
  for (const label of ["POST sin cookie", "POST con otra cookie", "status sin cookie", "status con otra cookie"]) {
    const pages = new CredPages()
    const created = pages.create(entrySpec())
    const { id } = parts(created.path)
    const server = await listen(pages)
    const page = await call(server.port, { path: created.path })
    const csrf = csrfOf(page.body)
    const body = JSON.stringify({ code: created.code, fields: { name: "github", secret: SECRET_VALUE } })
    const headers: Record<string, string> = { "content-type": "application/json", "x-apex-csrf": csrf, origin: `https://${HOST}` }
    if (label.includes("otra")) headers.cookie = `${PAGE_COOKIE}=otra`
    const reply = label.startsWith("POST")
      ? await call(server.port, { method: "POST", path: `${created.path}/save`, headers, body })
      : await call(server.port, { path: `${created.path}/status`, headers })
    check(`${label} tras la ligadura: 410 y contested`, reply.status === 410 && pages.status(id) === "contested", reply.status)
    server.close()
  }
}
{
  // Página terminal (done): 404 aunque el secreto y la cookie sean los buenos.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = cookieOf(page)
  const csrf = csrfOf(page.body)
  await save(server.port, created.path, cookie, csrf, { code: created.code, fields: { name: "github", secret: SECRET_VALUE } })
  pages.take(id)
  const after = await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=${cookie}` } })
  check("página done: 404 aunque secreto y cookie sean buenos", after.status === 404, after.status)
  check("página done: ningún valor en la respuesta", !after.body.includes(SECRET_VALUE))
  server.close()
}
{
  // Página killed: 404 aunque secreto y cookie sean buenos.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = cookieOf(page)
  const csrf = csrfOf(page.body)
  for (let i = 0; i < PAGE_MAX_CODE_TRIES; i++) await save(server.port, created.path, cookie, csrf, { code: wrongCodeFor(created.code), fields: {} })
  const dead = await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=${cookie}` } })
  check("página killed: 404 aunque secreto y cookie sean buenos", dead.status === 404, dead.status)
  server.close()
}
{
  // La página se cierra mientras llega el cuerpo: 410, nunca submitted.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = cookieOf(page)
  const csrf = csrfOf(page.body)
  const headers = { "content-type": "application/json", cookie: `${PAGE_COOKIE}=${cookie}`, "x-apex-csrf": csrf, origin: `https://${HOST}` }
  const body = JSON.stringify({ code: created.code, fields: { name: "github", secret: SECRET_VALUE } })
  const saved = await slowSave(server, `${created.path}/save`, headers, body, async () => {
    pages.close(id)
  })
  check("cerrada mientras llega el cuerpo: 410", saved.status === 410, saved.status)
  check("cerrada mientras llega el cuerpo: nunca submitted ni valores", pages.status(id) === null && pages.take(id) === null)
  server.close()
}
{
  // La página se mata (tres códigos malos) mientras llega el cuerpo de un guardado: 410 y killed, no submitted.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = cookieOf(page)
  const csrf = csrfOf(page.body)
  const headers = { "content-type": "application/json", cookie: `${PAGE_COOKIE}=${cookie}`, "x-apex-csrf": csrf, origin: `https://${HOST}` }
  const body = JSON.stringify({ code: created.code, fields: { name: "github", secret: SECRET_VALUE } })
  const saved = await slowSave(server, `${created.path}/save`, headers, body, async () => {
    for (let i = 0; i < PAGE_MAX_CODE_TRIES; i++) await save(server.port, created.path, cookie, csrf, { code: wrongCodeFor(created.code), fields: {} })
  })
  check("muerta mientras llega el cuerpo: 410", saved.status === 410, saved.status)
  check("muerta mientras llega el cuerpo: killed, no submitted", pages.status(id) === "killed" && pages.take(id) === null)
  server.close()
}

console.log("\n[ninguna respuesta repite un valor]")
{
  const pages = new CredPages()
  const minFields = [
    { key: "name", title: "Name", secret: false, required: true, value: "github" },
    { key: "secret", title: "Secret", secret: true, required: true, minLength: 6 },
  ]
  const created = pages.create({ ...entrySpec(), fields: minFields })
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = cookieOf(page)
  const csrf = csrfOf(page.body)
  const short = await save(server.port, created.path, cookie, csrf, { code: created.code, fields: { name: "github", secret: "abcd" } })
  check("422 de campo corto: el mensaje no repite el valor", short.status === 422 && !short.body.includes("abcd"), short.body)
  const good = await save(server.port, created.path, cookie, csrf, { code: created.code, fields: { name: "github", secret: SECRET_VALUE } })
  check("respuesta de guardar: no repite el valor", good.status === 200 && !good.body.includes(SECRET_VALUE), good.body)
  server.close()
}

console.log("\n[take y deliver fuera de orden]")
{
  const pages = new CredPages()
  const entry = pages.create(entrySpec())
  check("take antes de submitted: null", pages.take(parts(entry.path).id) === null)
  const shown = pages.create(showSpec())
  check("deliver antes de verified: false", pages.deliver(parts(shown.path).id, [{ name: "a", field: "b", value: SECRET_VALUE }]) === false)
}

console.log("\n[límites, tipos y reglas del listener]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = cookieOf(page)
  const csrf = csrfOf(page.body)
  const json = { "content-type": "application/json", cookie: `${PAGE_COOKIE}=${cookie}`, "x-apex-csrf": csrf, origin: `https://${HOST}` }
  check("POST sin JSON: 415", (await call(server.port, { method: "POST", path: `${created.path}/save`, headers: { ...json, "content-type": "text/plain" }, body: "{}" })).status === 415)
  check("POST demasiado grande: 413", (await call(server.port, { method: "POST", path: `${created.path}/save`, headers: json, body: JSON.stringify({ code: created.code, fields: { name: "github", secret: "x".repeat(20_000) } }) })).status === 413)
  check("POST con campo desconocido: 400", (await call(server.port, { method: "POST", path: `${created.path}/save`, headers: json, body: JSON.stringify({ code: created.code, fields: { extra: "x" } }) })).status === 400)
  server.close()
}
{
  const pages = new CredPages()
  const created = pages.create(entrySpec(10_000_000))
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${cookieOf(page)}`
  let last = 0
  for (let i = 0; i < PAGE_MAX_REQUESTS + 2; i++) last = (await call(server.port, { path: `${created.path}/data`, headers: { cookie } })).status
  check("20 peticiones por página: después, 429", last === 429, last)
  server.close()
}
{
  // Listener: 30 peticiones por minuto sin cookie vigente; la 31.ª es 429. El minuto siguiente vuelve a servir.
  const time = clock()
  const pages = new CredPages({ now: time.now })
  const created = pages.create(entrySpec(10_000_000))
  const server = await listen(pages)
  // Sin la primera GET la página sigue «open»: cada petición sin cookie cuenta en el listener.
  const statuses: number[] = []
  for (let i = 0; i < PAGE_LISTENER_PER_MINUTE; i++) statuses.push((await call(server.port, { path: `${created.path}/status` })).status)
  const over = (await call(server.port, { path: `${created.path}/status` })).status
  check("listener: 30 sin cookie (ninguna 429) y la 31.ª 429", statuses.every((s) => s !== 429) && over === 429, { statuses, over })
  time.advance(60_001)
  check("listener: el minuto siguiente vuelve a servir", (await call(server.port, { path: `${created.path}/status` })).status !== 429)
  server.close()
}
{
  // Sondeo propio: con la cookie vigente, `status` tiene su cupo; /data no se ve afectado por ese cupo.
  const time = clock()
  const pages = new CredPages({ now: time.now })
  const created = pages.create(showSpec(10_000_000))
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${cookieOf(page)}`
  const polls: number[] = []
  for (let i = 0; i < PAGE_STATUS_PER_MINUTE; i++) polls.push((await call(server.port, { path: `${created.path}/status`, headers: { cookie } })).status)
  check("sondeo propio: los primeros PAGE_STATUS_PER_MINUTE pasan", polls.every((s) => s === 200), polls)
  check("sondeo propio: el siguiente del minuto es 429", (await call(server.port, { path: `${created.path}/status`, headers: { cookie } })).status === 429)
  time.advance(60_001)
  check("sondeo propio: el minuto siguiente vuelve a servir", (await call(server.port, { path: `${created.path}/status`, headers: { cookie } })).status === 200)
  server.close()
}
{
  // 404 (escáner): cupo propio; una página viva sigue sirviendo.
  const pages = new CredPages()
  const created = pages.create(entrySpec(10_000_000))
  const server = await listen(pages)
  let last = 0
  for (let i = 0; i < PAGE_MISSES_PER_MINUTE + 1; i++) last = (await call(server.port, { path: "/nada" })).status
  check("404: el cupo propio se agota con 429", last === 429, last)
  check("404: una página viva sigue sirviendo", (await call(server.port, { path: created.path })).status === 200)
  server.close()
}

console.log("\n[show: una sola lectura, Clear-Site-Data y precarga]")
{
  const pages = new CredPages()
  const created = pages.create(showSpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${cookieOf(page)}`
  const csrf = csrfOf(page.body)
  await save(server.port, created.path, cookieOf(page), csrf, { code: created.code })
  pages.deliver(id, [{ name: "github", field: "password", value: SECRET_VALUE }])
  const data = await call(server.port, { path: `${created.path}/data`, headers: { cookie } })
  check("show: los datos salen una vez", data.status === 200 && data.body.includes(SECRET_VALUE))
  check("show: la respuesta trae Clear-Site-Data", String(data.headers["clear-site-data"] ?? "").includes("storage"))
  const again = await call(server.port, { path: `${created.path}/data`, headers: { cookie } })
  check("show: la segunda lectura no da nada", again.status !== 200 && !again.body.includes(SECRET_VALUE))
  server.close()
}
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const prefetch = await call(server.port, { path: created.path, headers: { "sec-purpose": "prefetch" } })
  const prefetchOld = await call(server.port, { path: created.path, headers: { purpose: "prefetch" } })
  check("precarga (Sec-Purpose y Purpose): no sirve y no liga", prefetch.status === 404 && prefetchOld.status === 404 && pages.status(id) === "open")
  server.close()
}

console.log("\n[control: sin conexión, cierre y disco]")
{
  const pages = new CredPages()
  const log: string[] = []
  const env = { hostname: async () => "dev.tunnel.example", pickRoute: () => "route1", sync: async () => void log.push("sync"), connected: () => false }
  const offline = await credPagesRoute(pages, env, "POST", "/v1/credpages", { ...entrySpec() })
  check("sin conexión con hostname: no-tunnel, nada vivo", (offline.body as { status: string }).status === "no-tunnel" && pages.count() === 0 && pages.routes().length === 0)
  const made = await credPagesRoute(pages, { ...env, connected: () => true }, "POST", "/v1/credpages", { ...entrySpec() })
  check("create: la respuesta trae exactamente id, status, url y code", Object.keys(made.body as object).sort().join(",") === "code,id,status,url", made.body)
  pages.closeAll()
  check("closeAll deja cero páginas", pages.count() === 0)
  const source = await Bun.file(`${APEX}/daemon/cred-pages.ts`).text()
  check("el módulo no toca el disco (sin node:fs)", !/from "node:fs"|require\("fs"\)/.test(source))
}

console.log("\n[validación de la spec, escape del HTML]")
{
  check("parsePageSpec rechaza un secreto con valor prellenado", parsePageSpec({ kind: "entry", title: "t", fields: [{ key: "s", title: "S", secret: true, required: true, value: "x" }], ttlMs: 5000 }) === null)
  const hostile = renderPage({ kind: "entry", title: "<script>x</script>", labels: [], fields: [{ key: "k", title: "Key", secret: false, required: false, oneOf: ["<script>alert(1)</script>"] }], csrf: "tok", showSeconds: 60 }, "nonce9")
  check("el título se escapa", !hostile.includes("<script>x</script>") && hostile.includes("&lt;script&gt;x&lt;/script&gt;"))
  check("una opción oneOf se escapa", !hostile.includes("<script>alert(1)</script>") && hostile.includes('<option value="&lt;script&gt;alert(1)&lt;/script&gt;">'))
}

console.log("\n[script de la página: el guardado correcto no se lee como cerrada]")
{
  const html = renderPage({ kind: "entry", title: "t", labels: [], fields: FIELDS, csrf: "tok", showSeconds: 60 }, "nonce7")
  check("sin manejo del 409 «reopened» (el daemon ya no lo manda)", !html.includes("reopened") && !html.includes("409"))
  const saved = html.slice(html.indexOf('send({ code: codeInput.value, fields: fields }'), html.indexOf('say("Saved.'))
  check("tras guardar con éxito se deja de sondear antes de escribir «Saved»", saved.includes("stopPolling();"))
  check("el sondeo sigue mirando done/closed/404 para las páginas que no se guardaron", html.includes('body.state === "done" || body.state === "closed"'))
}

console.log("\n[reenvío del código: cookie, CSRF y Origin; tope de 3 y 15 s entre dos]")
{
  const clk = clock()
  const pages = new CredPages({ now: clk.now })
  const created = pages.create(entrySpec())
  const id = parts(created.path).id
  const server = await listen(pages)
  check("opened es false antes de la primera GET", pages.info(id)?.opened === false)
  const first = await call(server.port, { path: created.path })
  const cookie = cookieOf(first)
  const csrf = csrfOf(first.body)
  check("opened es true tras la primera GET, con resends 0", pages.info(id)?.opened === true && pages.info(id)?.resends === 0)
  const resend = (headers: Record<string, string>) => call(server.port, { method: "POST", path: `${created.path}/resend`, headers })
  const good = { origin: `https://${HOST}`, "x-apex-csrf": csrf, cookie: `${PAGE_COOKIE}=${cookie}` }
  check("reenvío sin CSRF: 403", (await resend({ origin: `https://${HOST}`, cookie: `${PAGE_COOKIE}=${cookie}` })).status === 403)
  check("reenvío con otro Origin: 403", (await resend({ ...good, origin: "https://evil.example" })).status === 403)
  const r1 = await resend(good)
  check("primer reenvío: 200 con 2 restantes, sin el código", r1.status === 200 && JSON.parse(r1.body).left === 2 && !r1.body.includes(created.code), r1)
  const r2 = await resend(good)
  check("otro reenvío a los 0 s: 429 (15 s entre dos)", r2.status === 429, r2.status)
  clk.advance(15_000)
  check("a los 15 s: 200 con 1 restante", (await resend(good)).status === 200)
  clk.advance(15_000)
  const r4 = await resend(good)
  check("a los 30 s: 200 con 0 restantes", r4.status === 200 && JSON.parse(r4.body).left === 0, r4)
  clk.advance(15_000)
  check("cuarto reenvío: 429 (tope de 3)", (await resend(good)).status === 429)
  check("la página cuenta 3 reenvíos y sigue bound", pages.info(id)?.resends === 3 && pages.status(id) === "bound")
  const html = (await call(server.port, { path: created.path, headers: { cookie: `${PAGE_COOKIE}=${cookie}` } })).body
  check("el botón dice cuántos quedan (0)", html.includes('id="resend" disabled') && html.includes("Send the code again (0 left)"))
  check("el texto del teléfono está en la página", html.includes("We sent a 2-digit code to your phone's notifications. Pull down the notification shade to read it. Don't tap the notification: that opens OpenCode and removes it."))
  check("el código se pide por la notificación", html.includes("Code from the notification (2 digits)") && html.includes("type the code from the notification on your phone"))
  check("ya no se dice «the OpenCode app» para el código", !html.includes("Code shown in the OpenCode app") && !html.includes("type the code from the OpenCode app"))
  const two = pages.create(entrySpec())
  const twoServer = await listen(pages)
  const bound = await call(twoServer.port, { path: two.path })
  const alien = await call(twoServer.port, { method: "POST", path: `${two.path}/resend`, headers: { origin: `https://${HOST}`, "x-apex-csrf": csrfOf(bound.body) } })
  check("reenvío sin la cookie de la ligadura: 410 y contested", alien.status === 410 && pages.status(parts(two.path).id) === "contested", alien.status)
  twoServer.close()
  server.close()
}
{
  const pages = new CredPages()
  const created = pages.create(showSpec())
  const server = await listen(pages)
  const first = await call(server.port, { path: created.path })
  const reply = await call(server.port, { method: "POST", path: `${created.path}/resend`, headers: { origin: `https://${HOST}`, "x-apex-csrf": csrfOf(first.body), cookie: `${PAGE_COOKIE}=${cookieOf(first)}` } })
  check("show: también puede reenviar el código (200)", reply.status === 200 && JSON.parse(reply.body).left === 2, reply)
  check("show: el código se pide por la notificación", first.body.includes("Code from the notification (2 digits)") && first.body.includes("Type the code from the notification on your phone to show the values."))
  check("show: ya no se dice «the OpenCode app»", !first.body.includes("OpenCode app (2 digits)") && !first.body.includes("the code from the OpenCode app"))
  server.close()
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

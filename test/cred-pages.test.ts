/**
 * Páginas de un solo uso de credenciales (daemon/cred-pages.ts): formato del secreto, caducidad, ligadura
 * de la primera GET y cookie, segundo navegador, cabeceras, CSRF y Origin, límites, palabra errónea, toma
 * única y borrado. Listener real en 127.0.0.1; el host (`<ruta>.<túnel>`) va en la cabecera Host.
 * Ejecutar: bun test/cred-pages.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createServer, request: httpRequest } = await import("node:http")
const { CredPages, credPagesRoute, parsePageSpec, parseSave, renderPage, pageHeaders, PAGE_COOKIE, PAGE_LISTENER_PER_MINUTE, PAGE_MAX_REQUESTS, PAGE_MISSES_PER_MINUTE } = await import(
  `${APEX}/daemon/cred-pages.ts`
)
const { CRED_WORDS } = await import(`${APEX}/core/cred-words.ts`)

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

function entrySpec(words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"], ttlMs = 600_000) {
  return { kind: "entry" as const, title: "Add credential: github", words, labels: [], fields: FIELDS, showSeconds: 60, ttlMs, route: ROUTE }
}

function showSpec(words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"], ttlMs = 600_000) {
  return { kind: "show" as const, title: "Show credential values", words, labels: ["github · password"], fields: [], showSeconds: 60, ttlMs, route: ROUTE }
}

/** Arranca un listener con `pages` y devuelve su puerto y el cierre. */
async function listen(pages: InstanceType<typeof CredPages>): Promise<{ port: number; close: () => void }> {
  const server = createServer((request, response) => {
    pages.handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  return { port: (server.address() as { port: number }).port, close: () => server.close() }
}

/** Partes de la ruta `/c/<id>.<secreto>` que devuelve create. */
function parts(path: string): { id: string; secret: string } {
  const [id = "", secret = ""] = path.replace(/^\/c\//, "").split(".")
  return { id, secret }
}

/** Lo que `create` deja en la página: la palabra correcta se lee de su HTML (solo en la prueba). */
function rightWordOf(html: string): string {
  return /<p class="word" id="word">([^<]+)<\/p>/.exec(html)?.[1] ?? ""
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
  const created = pages.create(entrySpec(undefined, 1_000))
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
  check("otro navegador: 410", other.status === 410)
  check("otro navegador: la página queda contested", pages.status(parts(created.path).id) === null || pages.status(parts(created.path).id) === "contested")
  server.close()
}
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  await call(server.port, { path: created.path })
  const stranger = await call(server.port, { path: `${created.path}/status` })
  check("sin cookie tras bind: 410 y contested", stranger.status === 410 && pages.status(parts(created.path).id) === "contested")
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

console.log("\n[entrada: guardar, palabra y toma única]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const { id, secret } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  const csrf = /name="apex-csrf" content="([^"]+)"/.exec(page.body)?.[1] ?? ""
  const right = rightWordOf(page.body)
  check("la palabra correcta está en la página y es una de las ocho", ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"].includes(right))
  check("la palabra correcta no sale en la respuesta de create", !JSON.stringify(created).includes(right))
  check("los campos secretos son contraseñas enmascaradas", /type="password"/.test(page.body) && /autocomplete="off"/.test(page.body) && /spellcheck="false"/.test(page.body))
  const json = { "content-type": "application/json", cookie, "x-apex-csrf": csrf, origin: `https://${HOST}` }
  const body = JSON.stringify({ fields: { name: "github", secret: SECRET_VALUE } })
  const saved = await call(server.port, { method: "POST", path: `${created.path}/save`, headers: json, body })
  check("guardar con cookie, CSRF y Origin: 200", saved.status === 200, saved.status)
  check("guardar: la página pasa a submitted", pages.status(id) === "submitted")
  check("la respuesta de guardar no repite el valor", !saved.body.includes(SECRET_VALUE))
  check("el plugin no ve valores antes de verificar", pages.take(id) === null)
  check("verificar la palabra correcta", pages.verify(id, right) === true)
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
  check("POST sin cookie: contested (410)", (await call(server.port, { method: "POST", path: `${created.path}/save`, headers: { ...base, cookie: "", "x-apex-csrf": csrf }, body })).status === 410)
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
  // Listener: 30 peticiones por minuto a una página viva; la 31.ª recibe 429. El minuto siguiente vuelve a servir.
  const time = clock()
  const pages = new CredPages({ now: time.now })
  const created = pages.create(entrySpec(undefined, 10_000_000))
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  const statuses: number[] = [page.status]
  for (let i = 0; i < PAGE_LISTENER_PER_MINUTE; i++) statuses.push((await call(server.port, { path: `${created.path}/status`, headers: { cookie } })).status)
  check("listener: la petición 31 de un minuto es 429", statuses.at(-1) === 429 && statuses.slice(0, -1).every((s) => s === 200), statuses)
  time.advance(60_001)
  check("listener: el minuto siguiente vuelve a servir", (await call(server.port, { path: `${created.path}/status`, headers: { cookie } })).status === 200)
  server.close()
}
{
  // Los 404 (escáner) tienen su propio cupo: no bloquean una página viva.
  const pages = new CredPages()
  const created = pages.create(entrySpec(undefined, 10_000_000))
  const server = await listen(pages)
  let last = 0
  for (let i = 0; i < PAGE_MISSES_PER_MINUTE + 1; i++) last = (await call(server.port, { path: "/nada" })).status
  check("404: el cupo propio se agota con 429", last === 429, last)
  check("404: una página viva sigue sirviendo", (await call(server.port, { path: created.path })).status === 200)
  server.close()
}

console.log("\n[palabra errónea]")
{
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  const server = await listen(pages)
  await call(server.port, { path: created.path })
  const { id } = parts(created.path)
  check("sin palabra correcta: verify falla", pages.verify(id, "zzz-not-offered") === false)
  check("palabra errónea mata la página", pages.status(id) === "killed")
  check("después no se toma nada", pages.take(id) === null)
  server.close()
}
{
  // Sin bind (nadie abrió la página), verify falla sin matar: no hay nada que matar todavía.
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  check("verify antes de abrir la página: falla", pages.verify(parts(created.path).id, "alpha") === false)
}

console.log("\n[show: entrega y una sola lectura]")
{
  const pages = new CredPages()
  const created = pages.create(showSpec())
  const { id } = parts(created.path)
  const server = await listen(pages)
  const page = await call(server.port, { path: created.path })
  const cookie = `${PAGE_COOKIE}=${/__Host-apex_cred=([^;]+)/.exec(String(page.headers["set-cookie"]))?.[1] ?? ""}`
  const right = rightWordOf(page.body)
  check("show: la página no trae valores", !page.body.includes(SECRET_VALUE))
  check("show: sin entrega, los datos no salen", (await call(server.port, { path: `${created.path}/data`, headers: { cookie } })).status === 410)
  const waiting = await call(server.port, { path: `${created.path}/status`, headers: { cookie } })
  check("show: el estado mientras espera la palabra", JSON.parse(waiting.body).state === "bound", waiting.body)
  check("show: la palabra correcta verifica", pages.verify(id, right) === true)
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
  check("palabra errónea mata la página", pages.verify(id, "zzz-not-offered") === false && pages.status(id) === "killed")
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
  await call(server.port, { path: created.path })
  pages.verify(id, "zzz-not-offered")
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
  const spec = { kind: "entry", title: "Add credential: ctl", words: ["alpha", "bravo", "charlie", "delta"], labels: [], fields: FIELDS, showSeconds: 60, ttlMs: 60_000 }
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
  check("create: la respuesta no lleva la palabra correcta", !/alpha|bravo|charlie|delta/.test(JSON.stringify(made.body)))
  const status0 = await credPagesRoute(pages, env, "GET", `/v1/credpages/${body.id}`, {})
  check("status: open", (status0.body as { state: string }).state === "open")
  const early = await credPagesRoute(pages, env, "POST", `/v1/credpages/${body.id}/verify`, { word: "alpha" })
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
  const right = rightWordOf(opened.body)
  await call(server.port, { method: "POST", path: `${path2}/save`, host: `${route2}.dev.tunnel.example`, headers: { "content-type": "application/json", cookie, "x-apex-csrf": csrf, origin: `https://${route2}.dev.tunnel.example` }, body: JSON.stringify({ fields: { name: "ctl", secret: SECRET_VALUE } }) })
  const wrong = await credPagesRoute(pages, env, "POST", `/v1/credpages/${id2}/take`, {})
  check("take sin verificar: sin valores", (wrong.body as { values: unknown }).values === null)
  const okWord = await credPagesRoute(pages, env, "POST", `/v1/credpages/${id2}/verify`, { word: right })
  check("verify: la palabra correcta", (okWord.body as { ok: boolean }).ok === true)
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

console.log("\n[nada persiste; la palabra correcta no sale del daemon]")
{
  const source = await Bun.file(`${APEX}/daemon/cred-pages.ts`).text()
  check("el módulo no toca el disco (sin node:fs)", !/from "node:fs"|require\("fs"\)/.test(source))
  const pages = new CredPages()
  const created = pages.create(entrySpec())
  check("create solo devuelve ID y ruta", Object.keys(created).sort().join(",") === "id,path")
  check("la ruta no lleva la palabra", !["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"].some((w) => created.path.includes(w)))
}

console.log("\n[validación del cuerpo de create]")
{
  check("una página válida", parsePageSpec({ kind: "entry", title: "t", words: ["a1", "b2"], labels: [], fields: [{ key: "k", title: "T", secret: true, required: true }], showSeconds: 60, ttlMs: 5000 }) !== null)
  check("kind desconocido: null", parsePageSpec({ kind: "reveal", title: "t", words: ["a1", "b2"], ttlMs: 5000 }) === null)
  check("menos de dos palabras: null", parsePageSpec({ kind: "entry", title: "t", words: ["a1"], ttlMs: 5000 }) === null)
  check("un valor prellenado en un secreto: null", parsePageSpec({ kind: "entry", title: "t", words: ["a1", "b2"], fields: [{ key: "s", title: "S", secret: true, required: true, value: "x" }], ttlMs: 5000 }) === null)
  check("el guardado solo acepta campos conocidos", parseSave(JSON.stringify({ fields: { k: "v" } }), [{ key: "k", title: "K", secret: true, required: true }])?.k === "v")
  check("el guardado rechaza campos ajenos", parseSave(JSON.stringify({ fields: { x: "v" } }), [{ key: "k", title: "K", secret: true, required: true }]) === null)
  check("el guardado rechaza JSON roto", parseSave("{", []) === null)
}

console.log("\n[HTML]")
{
  const html = renderPage(
    { kind: "entry", title: "<script>x</script>", right: "alpha", labels: [], fields: [{ key: "k", title: "Key", secret: true, required: true }], csrf: "tok", showSeconds: 60 },
    "nonce1",
  )
  check("los títulos se escapan", !html.includes("<script>x</script>") && html.includes("&lt;script&gt;"))
  check("la palabra va en grande", html.includes('class="word"'))
}

console.log("\n[palabras: ocho distintas en orden aleatorio]")
{
  check("las palabras de la lista son distintas", new Set(CRED_WORDS).size === CRED_WORDS.length)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

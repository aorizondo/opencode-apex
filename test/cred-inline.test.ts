/**
 * Vista inline de credenciales (Android): `/i/<pageID>/save|status` y `POST /v1/credpages/mint` (daemon/cred-pages.ts),
 * y la vista MCP `ui://apex/cred/<viewID>` (mcp/cred-app.ts). Listener real en 127.0.0.1; el host (`<ruta>.<túnel>`)
 * va en la cabecera Host. Ejecutar: bun test/cred-inline.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createServer, request: httpRequest } = await import("node:http")
const { randomBytes } = await import("node:crypto")
const { CredPages, credPagesRoute, PAGE_INLINE_BAD_PER_MINUTE, PAGE_INLINE_MINTS, PAGE_INLINE_TOKENS } = await import(`${APEX}/daemon/cred-pages.ts`)
const { credContent, renderCredView, isCredUri } = await import(`${APEX}/mcp/cred-app.ts`)

type Pages = InstanceType<typeof CredPages>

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

const ROUTE = "inlineroute"
const HOST = `${ROUTE}.tunnel.example`
const ORIGIN = `https://${HOST}`

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string }

/** Petición HTTP real al listener (Node http: fija Host, Origin y cabeceras a mano). */
function call(port: number, options: { method?: string; path: string; headers?: Record<string, string>; body?: string; host?: string }): Promise<Reply> {
  return new Promise((resolve) => {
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

const FIELDS = [
  { key: "name", title: "Name", secret: false, required: true, value: "github" },
  { key: "secret", title: "Secret", secret: true, required: true },
]

function entrySpec() {
  return { kind: "entry" as const, title: "Add credential: github", labels: [], fields: FIELDS, showSeconds: 60, ttlMs: 600_000, route: ROUTE }
}

/** Arranca un listener con `pages` (solo el manejador de páginas, como daemon/main.ts). */
async function listen(pages: Pages): Promise<{ port: number; close: () => void }> {
  const server = createServer((request, response) => {
    pages.handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  return { port, close: () => server.close() }
}

const pages = new CredPages()
const created = pages.create(entrySpec())
const pageID = created.id
const viewID = created.viewID
const uri = `ui://apex/cred/${viewID}`
const server = await listen(pages)
const port = server.port
const post = (path: string, body: string, headers: Record<string, string> = {}) =>
  call(port, { method: "POST", path, headers: { origin: "null", "content-type": "text/plain", ...headers }, body })
const saveBody = (token: string, fields: Record<string, string>) => JSON.stringify({ token, fields })

console.log("mint")
const m1 = pages.mint(viewID)
if (m1.status !== "ok") throw new Error(`mint failed: ${m1.status}`)
check("mint returns title and fields", m1.title === entrySpec().title && m1.fields.length === 2)
check("mint fields carry no values", m1.fields.every((field: object) => !("value" in field)))
check("mint token is 43 base64url chars", /^[A-Za-z0-9_-]{43}$/.test(m1.token))
check("mint id is the page id", m1.id === pageID)
check("isCredUri accepts cred views only", isCredUri(uri) && !isCredUri("ui://apex/plan"))
{
  // The proposed option of a non-secret choice field (Kind) survives the mint; nothing else does.
  const choice = new CredPages()
  const spec = {
    ...entrySpec(),
    fields: [
      { key: "kind", title: "Kind", secret: false, required: true, value: "ssh", oneOf: ["http-bearer", "ssh"] },
      { key: "bogus", title: "Bogus", secret: false, required: false, value: "nope", oneOf: ["a", "b"] },
      { key: "url", title: "URL", secret: false, required: false, value: "https://x.example" },
      { key: "secret", title: "Secret", secret: true, required: true },
    ],
  }
  const made = choice.create(spec)
  const m = choice.mint(made.viewID)
  if (m.status !== "ok") throw new Error(`choice mint failed: ${m.status}`)
  const byKey = Object.fromEntries(m.fields.map((field: { key: string }) => [field.key, field])) as Record<string, { value?: string }>
  check("mint keeps the proposed Kind option", byKey.kind?.value === "ssh", byKey.kind)
  check("mint drops a proposed option outside oneOf", !("value" in (byKey.bogus ?? {})), byKey.bogus)
  check("mint drops plain non-secret values", !("value" in (byKey.url ?? {})), byKey.url)
  check("mint never carries a secret value", !("value" in (byKey.secret ?? {})), byKey.secret)
  choice.close(made.id)
}

const status1 = await post(`/i/${pageID}/status`, JSON.stringify({ token: m1.token }))
check("status while open answers open (view keeps polling)", status1.status === 200 && JSON.parse(status1.body).state === "open", status1)

console.log("two live tokens (a re-render does not close the open view)")
const m2 = pages.mint(viewID)
if (m2.status !== "ok") throw new Error(`second mint failed: ${m2.status}`)
const live1 = await post(`/i/${pageID}/status`, JSON.stringify({ token: m1.token }))
const live2 = await post(`/i/${pageID}/status`, JSON.stringify({ token: m2.token }))
check("two mints: both tokens answer status", live1.status === 200 && live2.status === 200, [live1, live2])

console.log("unknown and invalid tokens")
const unknown = await post(`/i/AAAAAAAAAAAAAAAA/save`, saveBody(m2.token, { name: "github", secret: "x" }))
check("unknown page id → 404", unknown.status === 404)
const wrong = await post(`/i/${pageID}/save`, saveBody(randomBytes(32).toString("base64url"), { name: "github", secret: "x" }))
check("wrong token (valid shape) → 404", wrong.status === 404)
const short = await post(`/i/${pageID}/save`, saveBody("abc", { name: "github", secret: "x" }))
check("short token → 404", short.status === 404)

console.log("origin and method rules")
const noOrigin = await call(port, { method: "POST", path: `/i/${pageID}/save`, headers: { "content-type": "text/plain" }, body: saveBody(m2.token, { name: "github", secret: "x" }) })
check("Origin absent → 403", noOrigin.status === 403, noOrigin)
const httpsOrigin = await post(`/i/${pageID}/save`, saveBody(m2.token, { name: "github", secret: "x" }), { origin: ORIGIN })
check("Origin not null → 403", httpsOrigin.status === 403, httpsOrigin)
const preflight = await call(port, { method: "OPTIONS", path: `/i/${pageID}/save`, headers: { origin: "null" } })
check("OPTIONS → 405", preflight.status === 405, preflight)

console.log("save returns the code once")
const view = renderCredView(m2)
const save = await post(`/i/${pageID}/save`, saveBody(m2.token, { name: "github", secret: "s3cret-value" }))
check("save → 200", save.status === 200, save)
const code = save.status === 200 ? String(JSON.parse(save.body).code) : ""
check("save returns a two-digit code", /^\d{2}$/.test(code), code)
check("save response has CORS null and no cookie", save.headers["access-control-allow-origin"] === "null" && save.headers["set-cookie"] === undefined)
check("save response is no-store", save.headers["cache-control"] === "no-store")
check("code is not in the view HTML", !new RegExp(`>\\s*${code}\\s*<`).test(view) && !view.includes("s3cret-value"))
const again = await post(`/i/${pageID}/save`, saveBody(m1.token, { name: "github", secret: "again" }))
check("the other live token after a save → 409 saved", again.status === 409 && JSON.parse(again.body).error === "saved", again)
const after = await post(`/i/${pageID}/status`, JSON.stringify({ token: m2.token }))
check("status after save answers submitted", after.status === 200 && JSON.parse(after.body).state === "submitted", after)
const refused = pages.mint(viewID)
check("mint after save is refused", refused.status === "saved", refused)

console.log("MCP view content")
const reply = { status: "ok", pageID, origin: ORIGIN, token: m2.token, title: m2.title, fields: m2.fields }
const content = credContent(uri, reply) as { contents: Array<{ text: string; _meta: { ui: { csp: Record<string, string[]> } } }> }
const csp = content.contents[0]?._meta.ui.csp ?? {}
check("CSP connectDomains is exactly the page origin", JSON.stringify(csp.connectDomains) === JSON.stringify([ORIGIN]), csp)
check("CSP has no other domains", JSON.stringify([csp.resourceDomains, csp.frameDomains, csp.baseUriDomains]) === JSON.stringify([[], [], []]))
const closed = credContent(uri, { status: "not-found" }) as { contents: Array<{ text: string; _meta: { ui: { csp: Record<string, string[]> } } }> }
check("read after settle (not-found) → closed view with empty CSP", closed.contents[0]?.text.includes("Closed") === true && (closed.contents[0]?._meta.ui.csp.connectDomains ?? [1]).length === 0)

console.log("settle")
const verified = pages.verify(pageID, code)
check("native form verifies the code", verified === true)
const values = pages.take(pageID)
check("take returns the saved values", values !== null && values.secret === "s3cret-value", values)
const status2 = await post(`/i/${pageID}/status`, JSON.stringify({ token: m2.token }))
check("status after settle → 410", status2.status === 410, status2)
check("token zeroed after settle", pages.inlineTokenHeld(pageID) === false)

console.log("route and cap")
const routed = await credPagesRoute(
  pages,
  { hostname: async () => "tunnel.example", pickRoute: () => ROUTE, sync: async () => {}, connected: () => true },
  "POST",
  "/v1/credpages/mint",
  { viewID: "AAAAAAAAAAAAAAAAAAAAAA" },
)
check("mint route: unknown view → not-found", routed.status === 200 && (routed.body as { status: string }).status === "not-found", routed)
const capPage = pages.create(entrySpec())
let capped = ""
let minted = 0
for (let index = 0; index < PAGE_INLINE_MINTS + 1; index++) {
  const attempt = pages.mint(capPage.viewID)
  if (attempt.status !== "ok") {
    capped = attempt.status
    break
  }
  minted++
}
check("mints stop at PAGE_INLINE_MINTS", capped === "cap" && minted === PAGE_INLINE_MINTS, { capped, minted })
const capBound = await call(port, { method: "GET", path: capPage.path })
const capRebind = await call(port, { method: "GET", path: capPage.path, headers: { cookie: "__Host-apex_cred=otro" } })
check("/c/ still opens and reopens after the mint cap", capBound.status === 200 && capRebind.status === 200, [capBound.status, capRebind.status])

console.log("fourth mint retires the first")
{
  const four = pages.create(entrySpec())
  const minting = [1, 2, 3, 4].map(() => pages.mint(four.viewID))
  const tokens = minting.map((attempt) => (attempt.status === "ok" ? attempt.token : ""))
  check("four mints all ok", minting.every((attempt) => attempt.status === "ok"), minting.map((attempt) => attempt.status))
  const first = await post(`/i/${four.id}/status`, JSON.stringify({ token: tokens[0] }))
  check("first token after the fourth mint → 409 reopened", first.status === 409 && JSON.parse(first.body).error === "reopened", first)
  const rest = await Promise.all(tokens.slice(1).map((token) => post(`/i/${four.id}/status`, JSON.stringify({ token }))))
  check(`tokens 2-${PAGE_INLINE_TOKENS + 1} still answer status`, rest.every((reply) => reply.status === 200), rest.map((reply) => reply.status))
}

console.log("bad inline tokens do not rate-limit /c/")
{
  const bad = pages.create(entrySpec())
  const statuses: number[] = []
  for (let index = 0; index < 50; index++) {
    statuses.push((await post(`/i/${bad.id}/status`, JSON.stringify({ token: randomBytes(32).toString("base64url") }))).status)
  }
  check(`50 bad tokens: ${PAGE_INLINE_BAD_PER_MINUTE} → 404, then 429`, statuses.filter((s) => s === 404).length === PAGE_INLINE_BAD_PER_MINUTE && statuses.filter((s) => s === 429).length === 50 - PAGE_INLINE_BAD_PER_MINUTE, statuses)
  const opened = await call(port, { method: "GET", path: bad.path })
  check("/c/ still opens after 50 bad inline tokens", opened.status === 200, opened.status)
}

console.log("verified without values: mint refuses what save refuses")
{
  const bindPage = pages.create(entrySpec())
  const bindGet = await call(port, { method: "GET", path: bindPage.path })
  const shown = /id="code">(\d{2})</.exec(bindGet.body)?.[1] ?? ""
  check("the phone page shows the code after the first GET", bindGet.status === 200 && shown !== "", bindGet.status)
  const beforeVerify = pages.mint(bindPage.viewID)
  check("bound page without values: mint ok", beforeVerify.status === "ok", beforeVerify)
  check("verify the code: page is verified without values", pages.verify(bindPage.id, shown) === true)
  if (beforeVerify.status === "ok") {
    const late = await post(`/i/${bindPage.id}/save`, saveBody(beforeVerify.token, { name: "github", secret: "late-value" }))
    check("verified without values: save → 409", late.status === 409, late)
  }
  const lateMint = pages.mint(bindPage.viewID)
  check("verified without values: mint → saved (as save)", lateMint.status === "saved", lateMint)
}

server.close()
console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed === 0 ? 0 : 1)

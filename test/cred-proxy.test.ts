/**
 * Proxies de credenciales del daemon: el módulo (daemon/cred-proxy.ts) contra un origen local,
 * el cliente del plugin (core/cred-proxy-client.ts) y el daemon real en un directorio temporal.
 * Sin red: el origen es un servidor local, y el túnel apunta a una API inalcanzable.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { connect as netConnect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { CredProxies, CredError, credRoute, parseOpen, scrub, authFor } = await import(`${APEX}/daemon/cred-proxy.ts`)
const { daemonPaths } = await import(`${APEX}/daemon/shared.ts`)
const { DaemonError, ensureDaemon } = await import(`${APEX}/core/daemon-client.ts`)
const { credProxyPort } = await import(`${APEX}/core/cred-proxy-client.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Secreto con caracteres que cambian de forma al codificarse ($ / + " y espacio). */
const SECRET = 'sk-Ab3$x/y+z"Q9 k'
const SHORT = "abc"

/** Formas del secreto calculadas aquí, sin usar el módulo que se prueba. */
function forms(secret: string): string[] {
  const bytes = Buffer.from(secret, "utf8")
  const base64 = bytes.toString("base64")
  const url = bytes.toString("base64url")
  const padded = url + "=".repeat((4 - (url.length % 4)) % 4)
  return [
    secret,
    base64,
    base64.replace(/=+$/, ""),
    padded,
    url,
    encodeURIComponent(secret),
    JSON.stringify(secret).slice(1, -1),
    bytes.toString("hex"),
    bytes.toString("hex").toUpperCase(),
  ]
}

// ============================================================================
// Origen local: registra lo que recibe y devuelve secretos en todas sus formas
// ============================================================================

interface Seen {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  body: string
}
const seen: Seen[] = []
const upstream = createServer((request, response) => {
  const chunks: Buffer[] = []
  request.on("data", (chunk: Buffer) => chunks.push(chunk))
  request.on("end", () => {
    const url = request.url ?? "/"
    seen.push({ method: request.method ?? "", url, headers: request.headers, body: Buffer.concat(chunks).toString("utf8") })
    if (url.startsWith("/leak")) {
      const body = forms(SECRET).join(" ")
      response.writeHead(200, {
        "content-type": "text/plain",
        "x-leak": SECRET,
        "x-leak-hex": Buffer.from(SECRET).toString("hex").toUpperCase(),
      })
      response.end(body)
      return
    }
    if (url.startsWith("/redirect")) {
      response.writeHead(302, { location: "/elsewhere" })
      response.end()
      return
    }
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ method: request.method, url }))
  })
})
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()))
const ORIGIN = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`

const NOW = Date.now()
const base = {
  directory: "/work/a",
  kdbxRealpath: "/home/u/creds.kdbx",
  entryUuid: "uuid-1",
  name: "api",
  origin: ORIGIN,
  auth: { scheme: "bearer", secret: SECRET },
}
const proxies = new CredProxies()
/** Abre un proxy con el mismo formato que llega por la API de control. */
function open(patch: Record<string, unknown> = {}) {
  return proxies.open(parseOpen({ ...base, grant: { writes: false, uses: 1000 }, ...patch }, Date.now()))
}
const portOf = (url: string) => Number(new URL(url).port)

/**
 * Petición cruda: permite Host, método y ruta que fetch no dejaría enviar. Va por un socket: el cliente http de
 * Bun trata una ruta `//host/...` como URL absoluta y conecta a ese host, así que la petición nunca llega al proxy.
 */
function raw(port: number, path: string, method = "GET", headers: Record<string, string> = {}, body?: Buffer) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sent = Object.keys(headers).map((name) => name.toLowerCase())
    const lines = [
      `${method} ${path} HTTP/1.1`,
      ...(sent.includes("host") ? [] : [`Host: 127.0.0.1:${port}`]),
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      "Connection: close",
      ...(body ? [`Content-Length: ${body.length}`] : []),
    ]
    const socket = netConnect(port, "127.0.0.1", () => {
      socket.write(`${lines.join("\r\n")}\r\n\r\n`)
      if (body) socket.write(body)
    })
    const chunks: Buffer[] = []
    let done = false
    const finish = () => {
      if (done) return
      done = true
      const [head = "", ...rest] = Buffer.concat(chunks).toString("utf8").split("\r\n\r\n")
      resolve({ status: Number(head.split(" ")[1]), text: rest.join("\r\n\r\n") })
      socket.destroy()
    }
    // Bun no cierra el socket tras una respuesta asíncrona aunque la petición sea Connection: close: la
    // respuesta se da por completa con su Content-Length, como haría cualquier cliente HTTP.
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      const split = bytes.indexOf("\r\n\r\n")
      if (split < 0) return
      const length = /content-length: *(\d+)/i.exec(bytes.subarray(0, split).toString("latin1"))
      if (length && bytes.length - (split + 4) >= Number(length[1])) finish()
    })
    socket.on("end", finish)
    socket.on("error", reject)
  })
}

console.log("cred-proxy: validación de la entrada")
{
  const reject = (body: Record<string, unknown>) => {
    try {
      parseOpen(body, NOW)
      return null
    } catch (error) {
      return error instanceof CredError ? (error as { status: number }).status : "other"
    }
  }
  check("sin límite de uso ni de tiempo → 400", reject({ ...base, grant: { writes: false } }) === 400)
  check("origen con ruta → 400", reject({ ...base, origin: `${ORIGIN}/v1`, grant: { writes: false, uses: 1 } }) === 400)
  check("esquema no http → 400", reject({ ...base, origin: "ftp://x.example", grant: { writes: false, uses: 1 } }) === 400)
  check("uses 0 → 400", reject({ ...base, grant: { writes: false, uses: 0 } }) === 400)
  check("writes que no es booleano → 400", reject({ ...base, grant: { writes: "yes", uses: 1 } }) === 400)
  check("ruta de kdbx relativa → 400", reject({ ...base, kdbxRealpath: "creds.kdbx", grant: { writes: false, uses: 1 } }) === 400)
  check("header que es hop-by-hop → 400", reject({ ...base, auth: { scheme: "header", header: "cookie", secret: SECRET }, grant: { writes: false, uses: 1 } }) === 400)
  check("secreto vacío → 400", reject({ ...base, auth: { scheme: "bearer", secret: "" }, grant: { writes: false, uses: 1 } }) === 400)
  const bad = await credRoute(proxies, "POST", "/v1/cred/proxies", new URLSearchParams(), {
    ...base,
    auth: { scheme: "nope", secret: SECRET },
    grant: { writes: false, uses: 1 },
  })
  check("error de validación no repite el secreto", bad.status === 400 && !JSON.stringify(bad.body).includes(SECRET), bad)
  const put = await credRoute(proxies, "PUT", "/v1/cred/proxies/px_1", new URLSearchParams(), { grant: { writes: true, uses: 99 } })
  check("PUT sobre un proxy → 404 (no hay endpoint que lo amplíe)", put.status === 404)
}

console.log("cred-proxy: prefijo, host y origen")
{
  const p = await open({ grant: { writes: false, uses: 100 } })
  const port = portOf(p.url)
  const prefix = new URL(p.url).pathname.slice(1)
  check("prefijo de 24 bytes en base64url", Buffer.from(prefix, "base64url").length === 24 && prefix.length === 32, prefix)
  check("sin prefijo → 404", (await fetch(`http://127.0.0.1:${port}/echo`)).status === 404)
  // Last character swapped for a different one: a fixed "x" equals the real prefix 1 time in 64.
  const near = `${prefix.slice(0, -1)}${prefix.endsWith("x") ? "y" : "x"}`
  check("prefijo casi igual → 404", (await fetch(`http://127.0.0.1:${port}/${near}/echo`)).status === 404)
  check("prefijo correcto → 200", (await fetch(`${p.url}/echo`)).status === 200)
  check("Host evil → 403", (await raw(port, `/${prefix}/echo`, "GET", { host: `evil.example:${port}` })).status === 403)
  check("Host con otro puerto → 403", (await raw(port, `/${prefix}/echo`, "GET", { host: "127.0.0.1:1" })).status === 403)
  check("Host localhost:<puerto> → 200", (await raw(port, `/${prefix}/echo`, "GET", { host: `localhost:${port}` })).status === 200)
  check("Origin → 403", (await raw(port, `/${prefix}/echo`, "GET", { origin: "http://evil.example" })).status === 403)
  check("Sec-Fetch-Site cross-site → 403", (await raw(port, `/${prefix}/echo`, "GET", { "sec-fetch-site": "cross-site" })).status === 403)
  check("forma absoluta → 400", (await raw(port, `http://evil.example/${prefix}/echo`)).status === 400)
  check("ruta que empieza por // → 400", (await raw(port, `//evil.example/${prefix}/echo`)).status === 400)
  check("ruta que sale del prefijo con .. → 404", (await raw(port, `/${prefix}/../../etc`)).status === 404)
}

console.log("cred-proxy: permisos de solo lectura y escritura")
{
  const readOnly = await open({ name: "ro", grant: { writes: false, uses: 100 }, directory: "/work/ro" })
  check("solo lectura: GET ok", (await fetch(`${readOnly.url}/echo`)).status === 200)
  check("solo lectura: DELETE → 403", (await fetch(`${readOnly.url}/echo`, { method: "DELETE" })).status === 403)
  check("solo lectura: POST → 403", (await fetch(`${readOnly.url}/echo`, { method: "POST", body: "x" })).status === 403)

  const writable = await open({ name: "rw", grant: { writes: true, uses: 100 }, directory: "/work/rw" })
  const before = seen.length
  check("con writes: DELETE ok", (await fetch(`${writable.url}/echo`, { method: "DELETE" })).status === 200)
  check("con writes: el origen recibió DELETE", seen.length === before + 1 && seen[seen.length - 1]!.method === "DELETE")
  check("TRACE refused aunque haya writes", (await raw(portOf(writable.url), `/${new URL(writable.url).pathname.slice(1)}/echo`, "TRACE")).status === 405)
  check("método desconocido con writes → 403", (await raw(portOf(writable.url), `/${new URL(writable.url).pathname.slice(1)}/echo`, "PROPFIND")).status === 403)

  const payload = Buffer.from("hello body")
  check("POST con cuerpo llega al origen", (await fetch(`${writable.url}/echo`, { method: "POST", body: payload })).status === 200 && seen[seen.length - 1]!.body === "hello body")
}

console.log("cred-proxy: cabeceras de entrada y autenticación")
{
  const basic = await open({ name: "basic", auth: { scheme: "basic", username: "bob", secret: SECRET }, grant: { writes: false, uses: 10 }, directory: "/work/basic" })
  const sent = seen.length
  await fetch(`${basic.url}/echo`, {
    headers: { authorization: "Bearer evil", cookie: "session=1", "x-http-method-override": "DELETE", "x-api-key": "other" },
  })
  const headers = seen[sent]!.headers
  check("autenticación básica del proxy, no la entrante", headers.authorization === `Basic ${Buffer.from(`bob:${SECRET}`).toString("base64")}`, headers.authorization)
  check("cookie entrante no llega al origen", headers.cookie === undefined)
  check("override de método no llega al origen", headers["x-http-method-override"] === undefined)
  const header = await open({ name: "hdr", auth: { scheme: "header", secret: SECRET }, grant: { writes: false, uses: 10 }, directory: "/work/hdr" })
  const before = seen.length
  await fetch(`${header.url}/echo`, { headers: { "x-api-key": "other" } })
  check("cabecera por defecto x-api-key lleva el secreto", seen[before]!.headers["x-api-key"] === SECRET)
  check("authFor: bearer", authFor({ scheme: "bearer", secret: "t" }).headers.authorization === "Bearer t")
}

console.log("cred-proxy: recuento de usos, devolución y caducidad")
{
  const counted = await open({ name: "counted", grant: { writes: false, uses: 2 }, directory: "/work/counted" })
  check("1.ª petición ok", (await fetch(`${counted.url}/echo`)).status === 200)
  check("2.ª petición ok", (await fetch(`${counted.url}/echo`)).status === 200)
  check("3.ª petición → 403 (agotado)", (await fetch(`${counted.url}/echo`)).status === 403)
  check("agotado sale de list", proxies.list("/work/counted").length === 0)

  // Origen inalcanzable: el uso se devuelve.
  const dead = await open({ name: "dead", origin: "http://127.0.0.1:1", grant: { writes: false, uses: 2 }, directory: "/work/dead" })
  check("origen caído → 502", (await fetch(`${dead.url}/echo`)).status === 502)
  check("origen caído → 502 otra vez", (await fetch(`${dead.url}/echo`)).status === 502)
  const left = proxies.list("/work/dead")[0]
  check("usos devueltos tras error de red (2 restantes)", left?.usesLeft === 2, left)

  const expiring = await open({ name: "expiring", grant: { writes: false, expiresAt: Date.now() + 150 }, directory: "/work/exp" })
  check("expiry: dentro de plazo → 200", (await fetch(`${expiring.url}/echo`)).status === 200)
  await sleep(250)
  check("expiry: caducado → 403", (await fetch(`${expiring.url}/echo`)).status === 403)
  const sweepTarget = await open({ name: "sweep", grant: { writes: false, expiresAt: Date.now() + 50 }, directory: "/work/sweep" })
  await sleep(120)
  check("sweep cierra los caducados", proxies.sweep() >= 1 && proxies.list("/work/sweep").length === 0 && sweepTarget.id.startsWith("px_"))
}

console.log("cred-proxy: redacción en respuestas")
{
  const leaky = await open({ name: "leaky", grant: { writes: false, uses: 10 }, directory: "/work/leak" })
  const reply = await fetch(`${leaky.url}/leak`)
  const text = await reply.text()
  const leaked = forms(SECRET).filter((form) => text.includes(form))
  check("ninguna forma codificada del secreto llega al agente", leaked.length === 0, leaked)
  check("el cuerpo marca la redacción", text.includes("[REDACTED]"))
  const headerValue = reply.headers.get("x-leak") ?? ""
  check("cabeceras de respuesta redactadas", !headerValue.includes(SECRET) && headerValue.includes("[REDACTED]"), headerValue)
  check("cabecera hex redactada", !(reply.headers.get("x-leak-hex") ?? "").includes("SECRET"))
  check("scrub: secreto corto también", scrub("abc def abc", [SHORT]) === "[REDACTED] def [REDACTED]")
  check("scrub: la forma más larga primero", scrub("abcdef", ["ab", "abcdef"]) === "[REDACTED]")
}

console.log("cred-proxy: revocación, list y close por directorio")
{
  const shared = { kdbxRealpath: "/home/u/shared.kdbx", entryUuid: "uuid-shared" }
  const a = await open({ ...shared, name: "shared", directory: "/work/x", origin: ORIGIN })
  const b = await open({ ...shared, name: "shared", directory: "/work/y", origin: ORIGIN })
  check("list de otro directorio no ve el proxy", proxies.list("/work/z").length === 0)
  check("close desde otro directorio → 0", proxies.close({ directory: "/work/z", id: proxies.list("/work/x")[0]!.id }) === 0)
  check("revoke cierra en todos los directorios", proxies.revoke(shared) === 2)
  const dropped = await Promise.allSettled([fetch(`${a.url}/echo`), fetch(`${b.url}/echo`)])
  check("tras revocar, los proxies no responden", dropped.every((result) => result.status === "rejected"))

  const scoped = await open({ name: "scoped", directory: "/work/s1", grant: { writes: false, uses: 5 } })
  const id = scoped.id
  check("close por id de otro directorio no cierra", proxies.close({ directory: "/work/s2", id }) === 0 && proxies.list("/work/s1").length === 1)
  check("close por id en su directorio cierra", proxies.close({ directory: "/work/s1", id }) === 1)

  // list no da URLs: ni la URL ni el prefijo, solo metadatos.
  const meta = await open({ name: "meta", directory: "/work/meta", grant: { writes: false, uses: 4 } })
  const prefix = new URL(meta.url).pathname.slice(1)
  const listedMeta = proxies.list("/work/meta")
  check("list: solo metadatos, sin url", listedMeta.length === 1 && !("url" in listedMeta[0]!) && listedMeta[0]!.usesLeft === 4, listedMeta)
  check("list: no contiene el prefijo", !JSON.stringify(listedMeta).includes(prefix))
  proxies.closeAll()
}

console.log("cred-proxy: CONNECT y registro de puertos protegidos")
{
  const { isProtectedPort, registerProtectedPort, unregisterProtectedPort } = await import(`${APEX}/daemon/ports.ts`)
  const p = await open({ name: "connect", directory: "/work/connect", grant: { writes: true, uses: 10 } })
  const port = portOf(p.url)
  check("el puerto del proxy está protegido mientras vive", isProtectedPort(port))
  const reply = await new Promise<string>((resolve, reject) => {
    const socket = netConnect(port, "127.0.0.1", () => socket.write(`CONNECT 127.0.0.1:${ORIGIN.split(":").pop()} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`))
    let data = ""
    socket.on("data", (chunk: Buffer) => (data += chunk.toString("utf8")))
    socket.on("end", () => resolve(data))
    socket.on("close", () => resolve(data))
    socket.on("error", reject)
    setTimeout(() => {
      socket.destroy()
      resolve(data)
    }, 2000)
  })
  check("CONNECT → 405 aunque haya writes", reply.startsWith("HTTP/1.1 405"), reply.slice(0, 60))
  check("CONNECT no abre nada hacia el origen", seen.every((entry) => entry.method !== "CONNECT"))
  proxies.close({ directory: "/work/connect", id: p.id })
  check("cerrado el proxy, su puerto deja de estar protegido", !isProtectedPort(port))

  registerProtectedPort(61234, "test page")
  check("página registrada: puerto protegido", isProtectedPort(61234))
  unregisterProtectedPort(61234)
  check("página desregistrada: puerto libre", !isProtectedPort(61234))
  let rangeError = false
  try {
    registerProtectedPort(0, "bad")
  } catch (error) {
    rangeError = error instanceof RangeError
  }
  check("puerto 0 → RangeError", rangeError)
}

console.log("cred-proxy: límites de tamaño")
{
  const big = await open({ name: "big", grant: { writes: true, uses: 3 }, directory: "/work/big" })
  const left = proxies.list("/work/big")[0]!.usesLeft
  const reply = await fetch(`${big.url}/echo`, { method: "POST", body: Buffer.alloc(21 * 1024 * 1024) })
  check("cuerpo > 20 MB → 413", reply.status === 413)
  check("el cuerpo rechazado no gasta uso", proxies.list("/work/big")[0]!.usesLeft === left)
}

console.log("daemon: API de control, túnel y ninguna ampliación de permisos")
{
  process.env.APEX_DAEMON_SWEEP_MS = "300"
  const home = mkdtempSync(join(tmpdir(), "apex-cred-proxy-"))
  const paths = daemonPaths(join(home, "state"))
  const daemon = await ensureDaemon({ version: "2.1.0", spawn: true, paths })
  if (!daemon) throw new Error("daemon did not start")
  const call = async (method: string, path: string, body?: unknown) => {
    try {
      return { status: 200, body: (await daemon.request(method, path, body)) as Record<string, unknown> }
    } catch (error) {
      return { status: (error as InstanceType<typeof DaemonError>).status ?? 0, body: (error as Error).message }
    }
  }
  try {
    const state = await call("GET", "/v1/state")
    const ports = (state.body as { ports: { control: number; hooks: number } }).ports
    check("estado: el daemon responde y no tiene proxies", (state.body as { proxies: number }).proxies === 0)

    const opened = await call("POST", "/v1/cred/proxies", {
      ...base,
      directory: "/work/d",
      name: "daemon-api",
      grant: { writes: false, uses: 5 },
    })
    const proxyUrl = (opened.body as { url: string }).url
    const proxyPort = portOf(proxyUrl)
    check("open por la API de control → 201", opened.status === 200 && typeof proxyUrl === "string")
    const listed = JSON.stringify(await call("GET", "/v1/cred/proxies?directory=%2Fwork%2Fd"))
    const daemonPrefix = new URL(proxyUrl).pathname.slice(1)
    check("list no devuelve el secreto", !listed.includes(SECRET) && listed.includes("daemon-api"))
    check("list no devuelve URL ni prefijo", !listed.includes(daemonPrefix) && !listed.includes('"url"'), listed)

    const refusedProxy = await call("POST", "/v1/tunnels", { port: proxyPort })
    check("túnel: un puerto de proxy → 400", refusedProxy.status === 400, refusedProxy)
    const refusedHooks = await call("POST", "/v1/tunnels", { port: ports.hooks })
    check("túnel: el listener de webhooks → 400", refusedHooks.status === 400, refusedHooks)
    const refusedControl = await call("POST", "/v1/tunnels", { port: ports.control })
    check("túnel: el puerto de control → 400", refusedControl.status === 400, refusedControl)
    const mcpInfo = (await call("GET", "/v1/mcp")).body as { port?: number }
    const refusedMcp = await call("POST", "/v1/tunnels", { port: mcpInfo.port })
    check("túnel: el puerto del MCP de eventos → 400", refusedMcp.status === 400, refusedMcp)

    const id = (opened.body as { id: string }).id
    const widen = [
      await call("PATCH", `/v1/cred/proxies/${id}`, { grant: { writes: true, uses: 999 } }),
      await call("PUT", `/v1/cred/proxies/${id}`, { grant: { writes: true, uses: 999 } }),
      await call("POST", `/v1/cred/proxies/${id}/grant`, { writes: true, uses: 999 }),
      await call("POST", `/v1/cred/proxies/${id}/extend`, { minutes: 999 }),
    ]
    check("ningún endpoint amplía el permiso (todo 404)", widen.every((reply) => reply.status === 404), widen.map((reply) => reply.status))
    const noLimit = await call("POST", "/v1/cred/proxies", { ...base, directory: "/work/d", name: "nolimit", grant: { writes: true } })
    check("un permiso sin límite no se puede crear", noLimit.status === 400)
    const stillReadOnly = (await call("GET", "/v1/cred/proxies?directory=%2Fwork%2Fd")).body as { proxies: { id: string; writes: boolean; usesLeft: number }[] }
    const entry = stillReadOnly.proxies.find((item) => item.id === id)
    check("el permiso sigue igual tras los intentos", entry?.writes === false && entry?.usesLeft === 5, entry)
    check("y DELETE sigue sin pasar", (await fetch(`${proxyUrl}/echo`, { method: "DELETE" })).status === 403)

    const unauth = await fetch(`http://127.0.0.1:${ports.control}/v1/cred/proxies?directory=%2Fwork%2Fd`)
    check("control sin token → 401", unauth.status === 401)

    const revoked = await call("POST", "/v1/cred/revoke", { kdbxRealpath: base.kdbxRealpath, entryUuid: base.entryUuid })
    check("revoke por API cierra el proxy", (revoked.body as { closed: number }).closed === 1, revoked)
    check("tras revocar, el proxy no responde", await fetch(`${proxyUrl}/echo`).then(() => false, () => true))

    // Cliente del plugin contra el mismo daemon.
    const port = credProxyPort({ version: "2.1.0", paths })
    const viaClient = await port.open({
      ...base,
      directory: "/work/client",
      name: "client",
      grant: { writes: false, uses: 3 },
    })
    check("cliente: open devuelve url y usos", typeof viaClient.url === "string" && viaClient.usesLeft === 3, viaClient)
    const reply = await fetch(`${viaClient.url}/echo`)
    check("cliente: la petición pasa por el proxy", reply.status === 200)
    const clientList = await port.list("/work/client")
    check("cliente: list ve su proxy, sin secreto ni url", clientList.length === 1 && !JSON.stringify(clientList).includes(SECRET) && !("url" in clientList[0]), clientList)
    check("cliente: list de otro directorio vacío", (await port.list("/work/other")).length === 0)
    check("cliente: close por id", (await port.close({ directory: "/work/client", id: viaClient.id })).closed === 1)
    const bad = await port.open({ ...base, directory: "", name: "x", grant: { writes: false, uses: 1 } }).catch((error: Error) => error)
    check("cliente: error del daemon (4xx) sin secreto", bad instanceof Error && !bad.message.includes(SECRET), bad instanceof Error ? bad.message : bad)
  } finally {
    await daemon.request("POST", "/v1/shutdown", {}).catch(() => undefined)
    await sleep(400)
    rmSync(home, { recursive: true, force: true })
  }
}

upstream.close()
console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)

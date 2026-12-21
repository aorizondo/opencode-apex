/**
 * Servidor MCP `apex` de verdad, como proceso por stdio (mcp/apex-events.ts), contra un servidor
 * de OpenCode falso (feed `GET /api/event` con SSE, RPC `POST /api/rpc/apex/redact`) y un daemon
 * falso (`GET /v1/callbacks/stream`). Cubre: Basic auth, filtro por proyecto, redacción por RPC,
 * reconexión del feed con el hueco marcado, callbacks por referencia, cursores de otro arranque y
 * que el proceso sale cuando cierran su stdin. Sin OpenCode real ni red externa.
 */

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { parseFrames, callbackTarget } = await import(`${APEX}/mcp/feed.ts`)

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

const PASSWORD = "pw-for-test-only"
const SECRET = "sk-feed-secret"
const DIR = "/proj/a"
const enc = new TextEncoder()
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
const basic = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`

function sse(parts: string[], hold: boolean) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(enc.encode(part))
        if (!hold) controller.close()
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}

// --- Piezas puras del lector SSE ----------------------------------------------
{
  const one = parseFrames('data: {"a":1}\n\ndata: {"b":2}\n\ndata: {"c"')
  check("marcos SSE completos", one.frames.length === 2 && (one.frames[0] as { a: number }).a === 1)
  check("resto parcial se conserva", one.rest === 'data: {"c"')
  const crlf = parseFrames('data: {"x":1}\r\n\r\n')
  check("CRLF tolerado", crlf.frames.length === 1)
  const junk = parseFrames("data: no-json\n\n: comment\n\n")
  check("marcos que no son JSON se saltan", junk.frames.length === 0)
  const target = callbackTarget("/nonexistent-apex-home", "/proj/a", 7)
  check("sin daemon.json no hay destino", target === null)
}

// --- Servidores falsos ---------------------------------------------------------
const redactCalls: Array<{ url: string; body: any }> = []
let feedConnections = 0
const sessionLookups: string[] = []
const authFailures: string[] = []
const callbackAuth: string[] = []

const opencode = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (request.headers.get("authorization") !== basic) {
      authFailures.push(url.pathname)
      return new Response("unauthorized", { status: 401 })
    }
    if (url.pathname === "/api/event") {
      feedConnections++
      const connection = feedConnections
      // La primera conexión: eventos de este proyecto, de otra sesión, de otro directorio; luego se corta.
      if (connection === 1) {
        // Espera a que la prueba registre sus streams: sin ellos, los eventos no tienen destino.
        await new Promise((resolve) => setTimeout(resolve, 1500))
        return sse(
          [
            frame({ id: "e1", type: "session.idle", location: { directory: DIR }, data: { sessionID: "s1" } }),
            frame({ id: "e2", type: "session.idle", location: { directory: DIR }, data: { sessionID: "s2" } }),
            frame({ id: "e3", type: "session.idle", location: { directory: "/proj/b" }, data: { sessionID: "s1" } }),
            frame({ id: "e4", type: "session.text.delta", location: { directory: DIR }, data: { sessionID: "s1", text: SECRET } }),
            // Sin location: se localiza su sesión con GET /api/session/:id (ses_loc es de este proyecto; ses_other, no).
            frame({ id: "e6", type: "session.execution.succeeded", data: { sessionID: "ses_loc" } }),
            frame({ id: "e7", type: "session.execution.succeeded", data: { sessionID: "ses_other" } }),
          ],
          false,
        )
      }
      // La segunda: tras la reconexión, un evento que debe llegar con truncated.
      await new Promise((resolve) => setTimeout(resolve, 200))
      return sse([frame({ id: "e5", type: "session.idle", location: { directory: DIR }, data: { sessionID: "s1" } })], true)
    }
    if (url.pathname.startsWith("/api/session/")) {
      const sid = decodeURIComponent(url.pathname.slice("/api/session/".length))
      sessionLookups.push(sid)
      const directory = sid === "ses_loc" ? DIR : sid === "ses_other" ? "/proj/b" : null
      if (!directory) return new Response("not found", { status: 404 })
      return Response.json({ data: { id: sid, location: { directory } } })
    }
    if (url.pathname === "/api/rpc/apex/redact") {
      const body = (await request.json()) as { input: { events: Array<{ id: string; type: string; data: unknown }> } }
      redactCalls.push({ url: request.url, body })
      const events = body.input.events.map((event) => ({
        id: event.id,
        data: JSON.parse(JSON.stringify(event.data).replaceAll(SECRET, "[SECRET:key]")),
        truncated: false,
      }))
      // Igual que el RPC real de OpenCode: la salida va envuelta en `output`.
      return Response.json({ output: { events } })
    }
    return new Response("not found", { status: 404 })
  },
})

const daemonHome = mkdtempSync(join(tmpdir(), "apex-s4mcp-home-"))
// El daemon no empuja hasta que la prueba registra su stream (sin stream, un callback no tiene destino).
let releaseCallbacks = () => {}
const callbacksReleased = new Promise<void>((resolve) => (releaseCallbacks = resolve))
const daemon = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    callbackAuth.push(request.headers.get("authorization") ?? "")
    if (url.pathname !== "/v1/callbacks/stream") return new Response("nope", { status: 404 })
    await callbacksReleased
    return sse(
      [
        frame({ seq: 41, callback: "cb_1", name: "hooks", messageID: "m1", method: "POST", size: 4, receivedAt: "2026-12-11T00:00:00Z" }),
      ],
      true,
    )
  },
})
writeFileSync(
  join(daemonHome, "daemon.json"),
  JSON.stringify({ pid: process.pid, port: daemon.port, token: "daemon-token-test", version: "2.1.0", startedAt: Date.now() }),
  { mode: 0o600 },
)

// --- La child por stdio --------------------------------------------------------
const script = join(APEX, "mcp", "apex-events.ts")
const child = Bun.spawn([process.execPath, script], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "pipe",
  env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCODE_"))),
    BUN_BE_BUN: "1",
    APEX_DIRECTORY: DIR,
    APEX_HOME: daemonHome,
    APEX_SERVER_URL: `http://127.0.0.1:${opencode.port}`,
    APEX_SERVER_PASSWORD_ENV: "APEX_S4_TEST_PASSWORD",
    APEX_S4_TEST_PASSWORD: PASSWORD,
  },
})

const messages: Array<Record<string, any>> = []
const stderr: string[] = []
;(async () => {
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim()) messages.push(JSON.parse(line))
    }
  }
})()
;(async () => {
  const reader = child.stderr.getReader()
  const decoder = new TextDecoder()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    stderr.push(decoder.decode(value))
  }
})()

const send = (message: Record<string, unknown>) => {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  child.stdin.flush()
}

async function until(predicate: () => boolean, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return predicate()
}
const delivered = (name?: string) =>
  messages.filter((m) => m.method === "notifications/events/event" && (name === undefined || m.params.name === name)).map((m) => m.params)

async function main() {
  console.log("\n1. Protocolo por stdio y suscripción")
  send({ id: 1, method: "server/discover", params: {} })
  check("discover responde", await until(() => messages.some((m) => m.id === 1 && m.result)))
  check("sin suscripciones: ni feed ni callbacks conectados", feedConnections === 0 && callbackAuth.length === 0, { feedConnections, callbackAuth })
  send({ id: 2, method: "events/list", params: {} })
  check("events/list con cuatro tipos", await until(() => messages.some((m) => m.id === 2 && m.result?.events?.length === 4)))
  send({
    id: 3,
    method: "events/stream",
    params: { name: "opencode.event", arguments: { type: "session.idle", sessionID: "s1" }, cursor: null },
  })
  check("active llega", await until(() => messages.some((m) => m.method === "notifications/events/active")))
  send({ id: 4, method: "events/stream", params: { name: "callback.received", arguments: {}, cursor: null } })
  send({ id: 8, method: "events/stream", params: { name: "opencode.event", arguments: { type: "session.execution.succeeded" }, cursor: null } })
  send({ id: 5, method: "events/stream", params: { name: "opencode.event", arguments: { type: "*" }, cursor: null } })
  check("bare * rechazado por la child", await until(() => messages.some((m) => m.id === 5 && m.error?.code === -32602)))
  send({ id: 6, method: "events/stream", params: { name: "apex.event", arguments: {}, cursor: "OLDEPOCH.12" } })
  check("cursor de otro arranque: truncated", await until(() => messages.some((m) => m.id === undefined && m.method === "notifications/events/active" && m.params._meta["io.modelcontextprotocol/subscriptionId"] === 6 && m.params.truncated === true)))

  console.log("\n2. Feed: filtro, redacción por RPC y Basic auth")
  check("session.idle de s1 en este proyecto llega", await until(() => delivered("opencode.event").some((p) => p.data.data.sessionID === "s1" && p.data.type === "session.idle" && p.data.truncated === undefined)), delivered("opencode.event"))
  check("no llega s2 ni otro proyecto", delivered("opencode.event").filter((p) => p.data.type === "session.idle").every((p) => p.data.data.sessionID === "s1"))
  check("sesión sin location: se localiza por HTTP (con auth) y entra solo si es de este proyecto", sessionLookups.includes("ses_loc") && sessionLookups.includes("ses_other") && delivered("opencode.event").filter((p) => p.data.type === "session.execution.succeeded").map((p) => p.data.data.sessionID).join() === "ses_loc", delivered("opencode.event").filter((p) => p.data.type === "session.execution.succeeded"))
  check("el delta de texto no casa con el stream exacto", !JSON.stringify(delivered()).includes(SECRET))
  check("redacción por RPC en la propia location", redactCalls.some((c) => c.url.includes("/api/rpc/apex/redact?location%5Bdirectory%5D=%2Fproj%2Fa")), redactCalls.map((c) => c.url))
  check("ninguna conexión sin Basic auth", authFailures.length === 0, authFailures)

  console.log("\n3. Reconexión: el hueco marca el siguiente evento como truncated")
  check("tras el corte se reconecta", await until(() => feedConnections >= 2, 9000), feedConnections)
  check("el evento tras reconectar lleva truncated", await until(() => delivered("opencode.event").some((p) => p.data.truncated === true)), delivered("opencode.event"))

  console.log("\n4. Callbacks: solo referencia, con el token del daemon")
  send({ id: 7, method: "events/stream", params: { name: "callback.received", arguments: { callback: "hooks" }, cursor: null } })
  await new Promise((resolve) => setTimeout(resolve, 300))
  releaseCallbacks()
  check("callback.received llega como referencia", await until(() => delivered("callback.received").some((p) => p.data.messageID === "m1")), delivered("callback.received"))
  const ref = delivered("callback.received")[0]
  check("por nombre: casa el callback llamado hooks", ref?.data.callback === "cb_1" && ref?.data.name === "hooks", ref?.data)
  check("solo {callback, name, messageID, method, size, receivedAt}", ref !== undefined && Object.keys(ref.data).sort().join() === "callback,messageID,method,name,receivedAt,size", ref?.data)
  check("el daemon recibe el Bearer del daemon.json", callbackAuth.some((h) => h === "Bearer daemon-token-test"), callbackAuth.slice(0, 2))

  console.log("\n5. Salida: al cerrar stdin el proceso termina con 0")
  child.stdin.end()
  const code = await Promise.race([child.exited, new Promise<number>((resolve) => setTimeout(() => resolve(-1), 6000))])
  check("exit 0 al cerrar stdin", code === 0, { code, stderr: stderr.join("").slice(-400) })
}

try {
  await main()
} finally {
  try {
    child.kill()
  } catch {}
  opencode.stop(true)
  daemon.stop(true)
}
console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)

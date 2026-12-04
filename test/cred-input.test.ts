/**
 * Tools cred_* del servidor MCP del daemon (daemon/cred-input.ts): un cliente MCP oficial en
 * 2026-07-28 contesta los formularios (elicitation en input_required) y se comprueba lo que
 * queda en un .kdbx temporal y lo que vuelve al que llamó (nunca el secreto). Al final, el
 * daemon real: /v1/cred y la tool por su servidor MCP.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createEventsServer, mcpPath } = await import(`${APEX}/daemon/mcp.ts`)
const { openKdbxStore } = await import(`${APEX}/core/kdbx.ts`)
const { mcpConfig } = await import(`${APEX}/endpoints.ts`)
const { daemonPaths } = await import(`${APEX}/daemon/shared.ts`)
const { ensureDaemon } = await import(`${APEX}/core/daemon-client.ts`)
const { isBareName } = await import(`${APEX}/cred.ts`)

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

type Answer = { action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean | string[]> }
type Asked = { message: string; requestedSchema: { properties: Record<string, any>; required?: string[] } }

/** Cliente como el de OpenCode: era moderna fijada y formularios; contesta con la cola `answers`. */
async function connect(url: string, token: string) {
  const answers: Answer[] = []
  const asked: Asked[] = []
  const client = new Client(
    { name: "test", version: "1" },
    { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } } as never,
  )
  client.setRequestHandler("elicitation/create", async (request: any) => {
    asked.push(request.params)
    return answers.shift() ?? { action: "cancel" }
  })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[]; structuredContent?: any }
  return { client, answers, asked, call }
}

const SECRET = "sk-very-secret-value-123"
const work = mkdtempSync(join(tmpdir(), "apex-cred-input-"))
const target = { path: join(work, "creds.kdbx"), password: "test-master-pass", group: "apex", createIfMissing: true, minLength: 6 }
const read = async () => openKdbxStore({ path: target.path, password: target.password })

console.log("/cred add: cuándo va por formulario")
check("sin nada → formulario", isBareName(""))
check("solo el nombre → formulario", isBareName("github"))
check("nombre=valor → clásico", !isBareName("github=abc123456"))
check("nombre valor → clásico", !isBareName("github abc123456"))
check("URI → clásico", !isBareName("ssh://user:pass@host:22"))
check("con flags → clásico", !isBareName("github --from-env GH_TOKEN"))

console.log("tools cred_* (servidor en proceso)")
const TOKEN = "t".repeat(48)
const DIR = "/proyecto/demo"
const OTHER = "/proyecto/sin-kdbx"
const events = createEventsServer({
  version: "test",
  token: TOKEN,
  credTarget: (directory: string) => (directory === DIR ? target : undefined),
})
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (request) => events.fetch(request) })
const base = `http://127.0.0.1:${server.port}`
try {
  const mcp = await connect(`${base}${mcpPath(DIR)}`, TOKEN)
  const listed = await mcp.client.listTools()
  check("tools/list: las cuatro cred_*", listed.tools.map((t) => t.name).sort().join() === "cred_add,cred_edit,cred_list,cred_remove", listed.tools.map((t) => t.name))
  check("anuncia tools y Events a la vez", Boolean(mcp.client.getServerCapabilities()?.tools) && Boolean(mcp.client.getServerCapabilities()?.extensions))

  const empty = await mcp.call("cred_list")
  check("cred_list vacío (crea el .kdbx)", !empty.isError && empty.structuredContent?.credentials?.length === 0, empty)

  // Alta: secreto corto → se vuelve a preguntar; luego bien.
  mcp.answers.push(
    { action: "accept", content: { name: "github", kind: "api-key", secret: "abc" } },
    { action: "accept", content: { name: "github", kind: "api-key", secret: SECRET, username: "octo", url: "https://api.github.com", header: "x-api-key" } },
  )
  const added = await mcp.call("cred_add")
  const addText = JSON.stringify(added)
  check("cred_add guarda tras repreguntar", !added.isError && added.structuredContent?.action === "added", added)
  check("…preguntó dos veces, la segunda con el motivo", mcp.asked.length === 2 && /at least 6/.test(mcp.asked[1]!.message), mcp.asked.map((a) => a.message))
  check("…el formulario pide el nombre (no venía)", mcp.asked[0]!.requestedSchema.required?.includes("name") === true)
  check("el resultado NO lleva el secreto", !addText.includes(SECRET))
  check("…sí los metadatos públicos", added.structuredContent?.credential?.username === "octo" && added.structuredContent?.credential?.host === "api.github.com", added.structuredContent)
  let file = await read()
  const stored = file.get("github")
  check("en el .kdbx: secreto, tipo y cabecera", stored?.password === SECRET && stored?.kind === "api-key" && stored?.fields.header === "x-api-key", stored)

  // Alta con nombre dado: el formulario no lo pide; duplicado → error sin preguntar.
  const asked = mcp.asked.length
  const dup = await mcp.call("cred_add", { name: "github" })
  check("cred_add de un nombre existente → error sin formulario", dup.isError === true && mcp.asked.length === asked, dup)
  mcp.answers.push({ action: "cancel" })
  const cancelled = await mcp.call("cred_add", { name: "nuevo", kind: "ssh" })
  check("cancelar → no es error y no guarda", !cancelled.isError && cancelled.structuredContent?.cancelled === true, cancelled)
  const lastAsk = mcp.asked.at(-1)!
  check("…el formulario no pedía nombre y proponía el tipo", !("name" in lastAsk.requestedSchema.properties) && lastAsk.requestedSchema.properties.kind.default === "ssh", lastAsk)
  file = await read()
  check("…y nada en el .kdbx", file.get("nuevo") === undefined)

  // Sugerencias del agente → valores por defecto; al repreguntar se conserva lo escrito, no el secreto.
  mcp.answers.push(
    { action: "accept", content: { kind: "api-key", secret: "short", username: "u-typed", url: "https://x.example.com", header: "x-key" } },
    { action: "accept", content: { kind: "api-key", secret: "long-enough-secret", username: "u-typed", url: "https://x.example.com", header: "x-key" } },
  )
  const before = mcp.asked.length
  const suggested = await mcp.call("cred_add", { name: "sugerida", kind: "api-key", username: "u-agent", url: "https://x.example.com", header: "x-key" })
  const [first, second] = mcp.asked.slice(before)
  const props = first?.requestedSchema.properties ?? {}
  check(
    "las sugerencias del agente rellenan el formulario",
    props.username?.default === "u-agent" && props.url?.default === "https://x.example.com" && props.header?.default === "x-key" && props.kind?.default === "api-key",
    props,
  )
  check("al repreguntar conserva lo escrito…", second?.requestedSchema.properties.username?.default === "u-typed", second?.requestedSchema.properties)
  check("…pero nunca el secreto", second !== undefined && !JSON.stringify(second).includes("short") && second.requestedSchema.properties.secret.default === undefined)
  check("y guarda con lo de la segunda ronda", !suggested.isError && (await read()).get("sugerida")?.username === "u-typed", suggested)

  // Edición: secreto vacío conserva; cambia usuario y renombra.
  mcp.answers.push({ action: "accept", content: { name: "gh", kind: "api-key", secret: "", username: "octocat", url: "https://api.github.com", header: "x-api-key" } })
  const edited = await mcp.call("cred_edit", { name: "github" })
  const editForm = mcp.asked.at(-1)!
  check("el formulario de edición trae los datos públicos", editForm.requestedSchema.properties.username.default === "octo" && editForm.requestedSchema.properties.name.default === "github", editForm.requestedSchema.properties)
  check("…y nunca el secreto", !JSON.stringify(editForm).includes(SECRET))
  check("cred_edit renombra y cambia el usuario", !edited.isError && edited.structuredContent?.credential?.name === "gh" && edited.structuredContent?.credential?.username === "octocat", edited)
  file = await read()
  check("…conserva el secreto y borra el nombre viejo", file.get("gh")?.password === SECRET && file.get("github") === undefined, file.entries().map((e: any) => e.name))
  const missing = await mcp.call("cred_edit", { name: "no-existe" })
  check("cred_edit de algo que no existe → error", missing.isError === true)

  // Borrado: sin confirmar se conserva; confirmando se borra.
  mcp.answers.push({ action: "accept", content: { confirm: false } })
  const kept = await mcp.call("cred_remove", { name: "gh" })
  check("cred_remove sin confirmar → se conserva", !kept.isError && kept.structuredContent?.kept === "gh" && (await read()).get("gh") !== undefined, kept)
  mcp.answers.push({ action: "accept", content: { confirm: true } })
  const removed = await mcp.call("cred_remove", { name: "gh" })
  check("cred_remove confirmado → borrado", !removed.isError && (await read()).get("gh") === undefined, removed)

  // Un proyecto sin KDBX entregado: error que explica qué activar.
  const other = await connect(`${base}${mcpPath(OTHER)}`, TOKEN)
  const unconfigured = await other.call("cred_list")
  check("sin KDBX en ese proyecto → error que dice cómo activarlo", unconfigured.isError === true && /cred\.kdbx\.enabled/.test(unconfigured.content[0]!.text), unconfigured)

  // requestState manipulado: lo rechaza el SDK antes del handler.
  const forged = await mcp.client
    .request(
      { method: "tools/call", params: { name: "cred_remove", arguments: { name: "x" }, requestState: "v1.abc.def", inputResponses: { confirm: { action: "accept", content: { confirm: true } } } } } as never,
      undefined as never,
    )
    .then(() => "accepted", (error: { code?: number }) => error.code)
  check("requestState falsificado → -32602", forged === -32602, forged)

  await mcp.client.close()
  await other.client.close()
} catch (error) {
  check(`sin excepciones: ${String((error as Error).stack ?? error)}`, false)
} finally {
  server.stop(true)
  await events.close()
}

console.log("daemon (proceso real)")
const home = mkdtempSync(join(tmpdir(), "apex-cred-daemon-"))
process.env.XDG_DATA_HOME = join(home, "xdg-data")
process.env.OPENTUNNEL_API = "http://127.0.0.1:9"
const paths = daemonPaths(join(home, "state"))
type DaemonClient = { request: <T = any>(method: string, path: string, body?: unknown) => Promise<T> }
let daemon: DaemonClient | null = null
try {
  daemon = await (ensureDaemon as (options: unknown) => Promise<DaemonClient | null>)({ version: "0.9.0", spawn: true, paths })
  const bad = await daemon!.request("POST", "/v1/cred", { directory: DIR, target: { path: target.path } }).then(() => false, () => true)
  check("/v1/cred sin clave → 400", bad)
  await daemon!.request("POST", "/v1/cred", { directory: DIR, target })
  const state = await daemon!.request<{ mcp: { cred: string[] } }>("GET", "/v1/state")
  check("/v1/state lista el proyecto, sin la clave", state.mcp.cred.join() === DIR && !JSON.stringify(state).includes(target.password), state.mcp)
  const info = await daemon!.request<{ port: number; token: string }>("GET", "/v1/mcp")
  const mcp = await connect(mcpConfig(info, DIR).url, info.token)
  mcp.answers.push({ action: "accept", content: { secret: "daemon-secret-456" } })
  const added = await mcp.call("cred_add", { name: "via-daemon" })
  check("cred_add por el daemon real escribe el .kdbx", !added.isError && (await read()).get("via-daemon")?.password === "daemon-secret-456", added)
  await daemon!.request("POST", "/v1/cred", { directory: DIR, target: null })
  const off = await mcp.call("cred_list")
  check("target null → el proyecto deja de tener formularios", off.isError === true)
  await mcp.client.close()
} catch (error) {
  check(`daemon sin excepciones: ${String((error as Error).stack ?? error)}`, false)
} finally {
  await daemon?.request("POST", "/v1/shutdown", {}).catch(() => undefined)
  rmSync(work, { recursive: true, force: true })
}

console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)

/**
 * Servidor MCP `apex` en la config de OpenCode (endpoints.ts): entrada `local` por stdio con la
 * REFERENCIA al password (nunca su valor), no se registra con workspace, una entrada `apex`
 * puesta a mano manda, y sin recarga ni sondeo del daemon. Con un ctx falso: no toca OpenCode.
 */

import { readFileSync, rmSync } from "node:fs"
import { Effect } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { mcpEntry, shouldRegisterMcp, registerAutomationsBridge, EVENTS_SCRIPT, MCP_SERVER } = await import(`${APEX}/endpoints.ts`)
const { daemonPaths } = await import(`${APEX}/daemon/shared.ts`)
const { mkdtempSync, writeFileSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const { join } = await import("node:path")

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

const PASSWORD_VALUE = "live-password-must-not-appear"
const endpointEnv = (password: Record<string, unknown> | null) => ({
  baseUrl: "http://127.0.0.1:4096",
  source: "argv",
  publicUrl: null,
  publicUrlSource: null,
  directory: "/proj/a",
  auth: { scheme: "basic", username: "opencode", password },
  rpc: {},
  publicRpc: null,
})

interface FakeEditor {
  entries: Map<string, unknown>
  get: (name: string) => unknown
  set: (name: string, value: unknown) => void
}

function fakeCtx(options: { workspaceID?: string; transform?: boolean }) {
  const editor: FakeEditor = {
    entries: new Map<string, unknown>(),
    get: (name: string) => editor.entries.get(name),
    set: (name: string, value: unknown) => void editor.entries.set(name, value),
  }
  let transformed = 0
  const mcp =
    options.transform === false
      ? undefined
      : {
          transform: (fn: (editor: FakeEditor) => void) =>
            Effect.sync(() => {
              transformed++
              fn(editor)
            }),
        }
  const ctx = { location: { directory: "/proj/a", ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) }, mcp: mcp ? { ...mcp, reload: () => Effect.void } : mcp }
  return { ctx, editor, transformed: () => transformed }
}

async function main() {
  console.log("\n1. Entrada local por stdio")
  const env = mcpEntry({
    directory: "/proj/a",
    home: "/home/u/.local/state/opencode-apex",
    endpoint: endpointEnv({ kind: "env", env: "OPENCODE_SERVER_PASSWORD", shell: "printenv OPENCODE_SERVER_PASSWORD" }),
    execPath: "/usr/bin/opencode",
    script: "/pkg/mcp/apex-events.ts",
  })
  check("type local", env.type === "local")
  check("command: binario + script", JSON.stringify(env.command) === JSON.stringify(["/usr/bin/opencode", "/pkg/mcp/apex-events.ts"]))
  check("BUN_BE_BUN, directorio y home", env.environment.BUN_BE_BUN === "1" && env.environment.APEX_DIRECTORY === "/proj/a" && env.environment.APEX_HOME === "/home/u/.local/state/opencode-apex")
  check("URL del servidor", env.environment.APEX_SERVER_URL === "http://127.0.0.1:4096")
  check("password por referencia (nombre de variable)", env.environment.APEX_SERVER_PASSWORD_ENV === "OPENCODE_SERVER_PASSWORD" && env.environment.APEX_SERVER_PASSWORD_FILE === undefined)
  const file = mcpEntry({
    directory: "/proj/a",
    home: "/h",
    endpoint: endpointEnv({ kind: "file", file: "/state/opencode/service.json", field: "password", shell: "sed" }),
    execPath: "/x",
    script: "/s.ts",
  })
  check("password por referencia (fichero + campo)", file.environment.APEX_SERVER_PASSWORD_FILE === "/state/opencode/service.json" && file.environment.APEX_SERVER_PASSWORD_FIELD === "password")
  check("ningún valor de password en la config", !JSON.stringify([env, file]).includes(PASSWORD_VALUE))
  check("el script por defecto existe en el paquete", EVENTS_SCRIPT.endsWith("/mcp/apex-events.ts") && readFileSync(EVENTS_SCRIPT, "utf8").length > 0)
  check("nombre del servidor sigue siendo apex", MCP_SERVER === "apex")

  console.log("\n2. Workspace: no se registra")
  check("sin workspace: sí", shouldRegisterMcp({}) === true)
  check("workspace vacío (null): sí", shouldRegisterMcp({ workspaceID: null }) === true)
  check("con workspace: no", shouldRegisterMcp({ workspaceID: "ws_1" }) === false)

  console.log("\n3. Transform: alta, entrada del usuario y sin OpenCode nuevo")
  const endpoint = () => endpointEnv(null) as never
  // Fallback (events.bridge: "process"): the stdio entry, as before 2.4.42. The daemon bridge is tested in bridge.test.ts and bridge-link.test.ts.
  const link = (forced: "daemon" | "process" = "process") => ({
    version: "test",
    sources: ["opencode", "external"],
    forced,
    notify: () => undefined,
    ensure: async () => null,
    register: async () => undefined,
  })
  {
    const { ctx, editor, transformed } = fakeCtx({})
    await Effect.runPromise(Effect.scoped(registerAutomationsBridge(ctx, endpoint, link()) as never))
    check("transform aplicado una vez", transformed() === 1)
    const entry = editor.get("apex") as { type: string } | undefined
    check("entrada apex local", entry?.type === "local", entry)
  }
  {
    const { ctx, editor } = fakeCtx({})
    editor.set("apex", { type: "remote", url: "http://mine" })
    await Effect.runPromise(Effect.scoped(registerAutomationsBridge(ctx, endpoint, link()) as never))
    check("una entrada apex del usuario manda", (editor.get("apex") as { type: string }).type === "remote")
  }
  {
    const { ctx, editor, transformed } = fakeCtx({ workspaceID: "ws_1" })
    await Effect.runPromise(Effect.scoped(registerAutomationsBridge(ctx, endpoint, link()) as never))
    check("workspace: ni transform ni entrada", transformed() === 0 && editor.get("apex") === undefined)
  }
  {
    const { ctx, editor } = fakeCtx({ transform: false })
    await Effect.runPromise(Effect.scoped(registerAutomationsBridge(ctx, endpoint, link()) as never))
    check("sin ctx.mcp.transform: nada, sin fallo", editor.get("apex") === undefined)
  }
  {
    // P9: with the person's own `apex` server the daemon is neither started nor watched, also on a machine where it never ran.
    const home = mkdtempSync(join(tmpdir(), "apex-own-"))
    const before = process.env.APEX_DAEMON_HOME
    process.env.APEX_DAEMON_HOME = home
    try {
      let starts = 0
      const counted = { ...link("daemon"), ensure: async () => (starts++, null) }
      const mine = fakeCtx({})
      mine.editor.set("apex", { type: "remote", url: "http://mine" })
      await Effect.runPromise(Effect.scoped(Effect.andThen(registerAutomationsBridge(mine.ctx, endpoint, counted) as never, Effect.sleep("30 millis"))) as never)
      check("con una entrada apex del usuario no se arranca ni se vigila el daemon (primera vez en la máquina)", starts === 0 && (mine.editor.get("apex") as { url?: string }).url === "http://mine", starts)
      writeFileSync(join(home, "mcp.json"), JSON.stringify({ port: 4711, token: "t".repeat(40) }))
      writeFileSync(join(home, "bridge.json"), JSON.stringify({ key: "q".repeat(64) }))
      await Effect.runPromise(Effect.scoped(Effect.andThen(registerAutomationsBridge(mine.ctx, endpoint, counted) as never, Effect.sleep("30 millis"))) as never)
      check("ni en las cargas siguientes", starts === 0, starts)
      const free = fakeCtx({})
      await Effect.runPromise(Effect.scoped(Effect.andThen(registerAutomationsBridge(free.ctx, endpoint, counted) as never, Effect.sleep("30 millis"))) as never)
      check("sin ella, entrada remota y vigilancia", (free.editor.get("apex") as { type?: string })?.type === "remote" && starts >= 1, starts)
    } finally {
      if (before === undefined) delete process.env.APEX_DAEMON_HOME
      else process.env.APEX_DAEMON_HOME = before
      rmSync(home, { recursive: true, force: true })
    }
  }
  {
    const source = readFileSync(`${APEX}/endpoints.ts`, "utf8")
    check("apex_daemon stop dice que el puente lo relanza (P8)", /stop → restarts by itself in about 10 s while an open project uses the automations bridge/.test(source))
    check("la entrada remota sale de core/bridge-link.ts, no de endpoints.ts", !source.includes('type: "remote"'))
    check("sin el servidor de OpenCode de otro proyecto en el entorno del respaldo", !JSON.stringify(mcpEntry({ directory: "/p", home: "/h", endpoint: endpointEnv(null), sources: ["opencode"] })).includes("/proj/b"))
    check("el respaldo lleva events.sources en el entorno", mcpEntry({ directory: "/p", home: "/h", endpoint: endpointEnv(null) as never, sources: ["opencode", "plugins"] }).environment.APEX_EVENT_SOURCES === "opencode,plugins")
  }
}

await main()
console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed ? 1 : 0)

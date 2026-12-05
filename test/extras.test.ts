/**
 * Módulo extras: qué servidores MCP se inyectan, con qué entorno, y que los del usuario mandan.
 * Ejecutar: bun test/extras.test.ts
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import { homedir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { planExtras, register, CREDENTIAL_USE_SERVER, AST_GREP_SERVER } = await import(`${APEX}/extras.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)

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

const parse = (raw: Record<string, unknown>) => apexConfigSchema.parse(raw)
const credOf = (config: any, enabled = true) => ({ ...config.cred, enabled })

console.log("\n1. Por defecto")
{
  const config = parse({})
  const plan = planExtras(config.extras, credOf(config))
  check("sin KDBX ni presets: nada que inyectar", Object.keys(plan.servers).length === 0, plan)
  check("sin avisos", plan.warnings.length === 0, plan.warnings)
}

console.log("\n2. credential-use con cred.kdbx (auto)")
{
  const config = parse({ cred: { kdbx: { enabled: true, path: "~/vault/x.kdbx", password: "env:MY_KDBX_PW", group: "apex" } } })
  const plan = planExtras(config.extras, credOf(config))
  const server = plan.servers[CREDENTIAL_USE_SERVER]
  const env = server?.environment ?? {}
  check("auto: se activa con cred.kdbx", server?.type === "local", plan)
  check("npx con el paquete @0", JSON.stringify(server?.command) === JSON.stringify(["npx", "-y", "credential-use-mcp@0"]), server?.command)
  check("mismo fichero, con ~ expandido", env.CREDUSE_KDBX_PATH === `${homedir()}/vault/x.kdbx`, env.CREDUSE_KDBX_PATH)
  check("la contraseña va por referencia (nombre de la variable)", env.CREDUSE_KDBX_PASSWORD_ENV === "MY_KDBX_PW" && env.CREDUSE_KDBX_PASSWORD === undefined, env)
  check("grupo, minLength y creación", env.CREDUSE_KDBX_GROUP === "apex" && env.CREDUSE_MIN_SECRET_LENGTH === "6" && env.CREDUSE_KDBX_CREATE === "true", env)
  check("modo y acceso por defecto", env.CREDUSE_SECRET_INPUT === "form" && env.CREDUSE_URL_ACCESS === "loopback", env)
  check("más margen de arranque para npx", (server?.timeout as any)?.startup >= 60_000, server?.timeout)
  check("modules.cred=false: auto no lo activa", !planExtras(config.extras, credOf(config, false)).servers[CREDENTIAL_USE_SERVER])
}

console.log("\n3. Variantes de credential-use")
{
  const file = parse({
    cred: { kdbx: { enabled: true, password: "file:~/.kdbx-pass", keyFile: "~/k.key" } },
    extras: { credentialUse: { secretInput: "url", urlAccess: "both", approvalMinutes: 5, approvalUses: 3, environment: { CREDUSE_URL_ACCESS: "opentunnel", EXTRA: "1" } } },
  })
  const env = planExtras(file.extras, credOf(file)).servers[CREDENTIAL_USE_SERVER]?.environment ?? {}
  check("file: → CREDUSE_KDBX_PASSWORD_FILE expandido", env.CREDUSE_KDBX_PASSWORD_FILE === `${homedir()}/.kdbx-pass`, env)
  check("keyFile → CREDUSE_KDBX_KEYFILE", env.CREDUSE_KDBX_KEYFILE === `${homedir()}/k.key`, env)
  check("ajustes de la config", env.CREDUSE_SECRET_INPUT === "url" && env.CREDUSE_APPROVAL_MINUTES === "5" && env.CREDUSE_APPROVAL_USES === "3", env)
  check("environment manda sobre lo derivado", env.CREDUSE_URL_ACCESS === "opentunnel" && env.EXTRA === "1", env)

  const literal = parse({ cred: { kdbx: { enabled: true, password: "plain-pass" } } })
  const plan = planExtras(literal.extras, credOf(literal))
  check("contraseña literal: se pasa y avisa", plan.servers[CREDENTIAL_USE_SERVER]?.environment?.CREDUSE_KDBX_PASSWORD === "plain-pass" && plan.warnings.some((w: string) => /literal/.test(w)), plan.warnings)

  const forced = parse({ extras: { credentialUse: { enabled: true } } })
  const alone = planExtras(forced.extras, credOf(forced))
  const aloneEnv = alone.servers[CREDENTIAL_USE_SERVER]?.environment ?? {}
  check("enabled sin cred.kdbx: se inyecta sin variables KDBX", alone.servers[CREDENTIAL_USE_SERVER] && aloneEnv.CREDUSE_KDBX_PATH === undefined, alone)
  check("…y avisa de que apex no redactará esos secretos", alone.warnings.some((w: string) => /redact/.test(w)), alone.warnings)

  const off = parse({ cred: { kdbx: { enabled: true } }, extras: { credentialUse: { enabled: false } } })
  check("enabled:false gana a auto", !planExtras(off.extras, credOf(off)).servers[CREDENTIAL_USE_SERVER])
}

console.log("\n4. ast-grep y servidores propios")
{
  const config = parse({
    extras: {
      astGrep: { enabled: true, root: "~/src" },
      mcp: {
        docs: { type: "remote", url: "https://mcp.example.com/mcp", headers: { a: "b" } },
        [AST_GREP_SERVER]: { type: "local", command: ["my-ast-grep"] },
      },
    },
  })
  const plan = planExtras(config.extras, credOf(config))
  check("mcp.<nombre> se pasa tal cual (claves extra incluidas)", (plan.servers.docs as any)?.url === "https://mcp.example.com/mcp" && (plan.servers.docs as any)?.headers?.a === "b", plan.servers.docs)
  check("mcp.<nombre> sustituye al preset del mismo nombre, con aviso", JSON.stringify(plan.servers[AST_GREP_SERVER]?.command) === '["my-ast-grep"]' && plan.warnings.length === 1, plan)

  const preset = planExtras(parse({ extras: { astGrep: { enabled: true, root: "~/src" } } }).extras, null)
  const server = preset.servers[AST_GREP_SERVER]
  check("preset ast-grep: npx ast-grep-edit-mcp@0", JSON.stringify(server?.command) === JSON.stringify(["npx", "-y", "ast-grep-edit-mcp@0"]), server)
  check("root → AST_GREP_ROOT expandido", server?.environment?.AST_GREP_ROOT === `${homedir()}/src`, server?.environment)
  check("tipo de mcp inválido: la config no valida", !apexConfigSchema.safeParse({ extras: { mcp: { x: { type: "sse" } } } }).success)
}

console.log("\n5. register: inyecta con ctx.mcp.transform y respeta lo del usuario")
{
  const config = parse({ cred: { kdbx: { enabled: true } }, extras: { astGrep: { enabled: true } } })
  const runWith = async (existing: Record<string, unknown>) => {
    const servers: Record<string, unknown> = { ...existing }
    const ctx: any = {
      mcp: {
        transform: (fn: (editor: any) => void) =>
          Effect.sync(() =>
            fn({
              get: (name: string) => servers[name],
              set: (name: string, value: unknown) => {
                servers[name] = value
              },
            }),
          ),
      },
    }
    await Effect.runPromise(Effect.scoped(register(ctx, { extras: config.extras, cred: credOf(config) }) as Effect.Effect<void, never, Scope.Scope>))
    return servers
  }
  const added = await runWith({})
  check("añade credential-use y ast-grep", Object.keys(added).sort().join() === "ast-grep,credential-use", Object.keys(added))
  const mine = { type: "local", command: ["mine"] }
  const kept = await runWith({ [CREDENTIAL_USE_SERVER]: mine })
  check("el servidor del usuario con el mismo nombre no se toca", kept[CREDENTIAL_USE_SERVER] === mine && !!kept[AST_GREP_SERVER])
  const noTransform = await Effect.runPromise(Effect.scoped(register({} as any, { extras: config.extras, cred: credOf(config) }) as Effect.Effect<void, never, Scope.Scope>)).then(() => true, () => false)
  check("OpenCode sin ctx.mcp.transform: avisa y sigue", noTransform)
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
